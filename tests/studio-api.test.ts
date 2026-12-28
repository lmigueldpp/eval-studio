import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as getAuditRoute } from '@/app/api/audit/route';
import { GET as getDatasetsRoute, POST as postDatasetsRoute } from '@/app/api/datasets/route';
import { GET as exportAuditRoute } from '@/app/api/exports/audit/route';
import { GET as exportGoldRoute } from '@/app/api/exports/gold/route';
import { POST as postReviewsRoute } from '@/app/api/reviews/route';
import { GET as getRubricsRoute, POST as postRubricsRoute } from '@/app/api/rubrics/route';
import { GET as getRunDetailRoute } from '@/app/api/runs/[runId]/route';
import { POST as postRunStepRoute } from '@/app/api/runs/[runId]/step/route';
import { GET as getRunStreamRoute } from '@/app/api/runs/[runId]/stream/route';
import { GET as compareRunsRoute } from '@/app/api/runs/compare/route';
import { GET as getRunsRoute, POST as postRunsRoute } from '@/app/api/runs/route';
import type { EvalDb } from '@/lib/db/adapter';
import { createMemoryDb, getDb } from '@/lib/db/client';
import { createPendingEvalRun, executeEvalRun, reconcileOrphanedRuns } from '@/lib/eval/runner';
import { seedEnterpriseRag } from '@/lib/seed/enterprise-rag';
import { exportAuditReport, exportGoldDataset } from '@/lib/studio/exports';
import { StudioHttpError } from '@/lib/studio/http';
import { createDatasetFromUpload, createRubricVersion, getRunComparison, getRunDetail, listAuditEvents, listDatasets } from '@/lib/studio/queries';
import { submitHumanReview } from '@/lib/studio/review';
import { startEvalRunAsync, subscribeToRunStream, type RunStreamEvent } from '@/lib/studio/run-stream';

const globalTestState = globalThis as { evalStudioDb?: EvalDb; evalStudioRunChannels?: Map<number, unknown> };

const jsonReq = (url: string, body: unknown) =>
  new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function readSseEvents(response: Response): Promise<RunStreamEvent[]> {
  return (await response.text())
    .split('\n\n')
    .map((c) => c.trim())
    .filter((c) => c.startsWith('data: '))
    .map((c) => JSON.parse(c.slice('data: '.length)) as RunStreamEvent);
}

describe('Milestone 3A: Studio Services, SSE Stream & API Routes', () => {
  const origDbPath = process.env.EVAL_STUDIO_DB_PATH;
  beforeEach(() => { process.env.EVAL_STUDIO_DB_PATH = ':memory:'; });
  afterEach(async () => {
    if (globalTestState.evalStudioDb?.isOpen?.()) await globalTestState.evalStudioDb.close?.();
    globalTestState.evalStudioDb = undefined;
    globalTestState.evalStudioRunChannels?.clear();
    if (origDbPath === undefined) delete process.env.EVAL_STUDIO_DB_PATH;
    else process.env.EVAL_STUDIO_DB_PATH = origDbPath;
  });

  it('validates CSV/JSONL dataset uploads fail-closed and logs dataset_uploaded audit events', async () => {
    const db = await getDb();
    const csvDataset = await createDatasetFromUpload(db, {
      name: 'Support CSV', description: 'Valid CSV batch', format: 'csv',
      content: 'external_row_id,input_text,context_text,model_output,reference_answer,metadata\nCSV-1,"How do I reset MFA?","Admin resets MFA under Security.","Ask an Admin to reset MFA under Security.","Admin resets MFA.","{""tier"":""pro""}"',
    });
    expect(csvDataset.rowCount).toBe(1);
    expect(csvDataset.goldCount).toBe(0);

    const jsonlDataset = await createDatasetFromUpload(db, {
      name: 'Support JSONL', format: 'jsonl',
      content: JSON.stringify({ external_row_id: 'JL-1', input_text: 'Is SSO enabled?', context_text: 'SSO requires Business.', model_output: 'Yes, on Business.' }),
    });
    expect(jsonlDataset.rowCount).toBe(1);

    let caught: unknown;
    try {
      await createDatasetFromUpload(db, { name: 'Broken CSV', format: 'csv', content: 'external_row_id,input_text,context_text,model_output\nBAD-1,"",ctx,out' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StudioHttpError);
    expect((caught as StudioHttpError).status).toBe(400);
    expect(Array.isArray((caught as StudioHttpError).details)).toBe(true);
    expect(await listDatasets(db)).toHaveLength(2);
    expect(await listAuditEvents(db, { eventType: 'dataset_uploaded' })).toHaveLength(2);
  });

  it('auto-increments versioned rubrics and rejects invalid weight sums or thresholds', async () => {
    const db = await getDb();
    const criteria = [
      { key: 'grounding', name: 'Grounding', weight: 0.6, description: 'Grounded' },
      { key: 'policy', name: 'Policy', weight: 0.4, description: 'Policy' },
    ];
    const deterministicRules = {
      requireNonEmptyOutput: true, detectPiiPatterns: true, detectUnauthorizedRefund: true, checkArithmeticConsistency: true, maxOutputChars: 1000,
    };

    const v1 = await createRubricVersion(db, { name: 'Custom Rubric', criteria, passThreshold: 0.75, confidenceThreshold: 0.78, deterministicRules, autoRejectHighConfidence: false });
    const v2 = await createRubricVersion(db, { name: 'Custom Rubric', criteria, passThreshold: 0.7, confidenceThreshold: 0.65, deterministicRules, autoRejectHighConfidence: true });
    expect([v1.version, v2.version]).toEqual([1, 2]);

    await expect(createRubricVersion(db, { name: 'Bad Weights', criteria: [{ key: 'only', name: 'Only', weight: 0.5, description: '' }], passThreshold: 0.75, confidenceThreshold: 0.78, deterministicRules })).rejects.toThrowError(StudioHttpError);
    await expect(createRubricVersion(db, { name: 'Bad Threshold', criteria, passThreshold: 1.5, confidenceThreshold: 0.78, deterministicRules })).rejects.toThrowError(StudioHttpError);
    expect(await listAuditEvents(db, { eventType: 'rubric_created' })).toHaveLength(2);
  });

  it('streams ordered SSE frames for live runs and replays completed runs after channel eviction', async () => {
    const db = await getDb();
    const seeded = await seedEnterpriseRag(db);
    const started = await startEvalRunAsync(db, { datasetId: seeded.datasetId, rubricId: seeded.rubricId, mode: 'demo' });
    expect(started.status).toBe('running');
    expect(started.totalRows).toBe(18);

    const streamRes = await getRunStreamRoute(new Request(`http://localhost/api/runs/${started.runId}/stream`), { params: Promise.resolve({ runId: String(started.runId) }) });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('content-type')).toContain('text/event-stream');
    expect(streamRes.headers.get('cache-control')).toBe('no-cache, no-transform');

    const events = await readSseEvents(streamRes);
    expect(events).toHaveLength(1 + 18 * 6 + 1);
    expect(events[0]?.type).toBe('run_started');
    expect(events[events.length - 1]?.type).toBe('run_completed');
    const row1Stages = events
      .filter((e): e is Extract<RunStreamEvent, { type: 'row_stage' }> => e.type === 'row_stage' && e.externalRowId === 'ROW-001')
      .map((e) => e.stage);
    expect(row1Stages).toEqual(['intake', 'deterministic', 'judge', 'confidence_gate', 'routed', 'audit']);

    globalTestState.evalStudioRunChannels?.clear();
    const replayed: RunStreamEvent[] = [];
    let closed = false;
    await subscribeToRunStream(db, started.runId, (ev) => replayed.push(ev), () => { closed = true; });
    expect(closed).toBe(true);
    expect(replayed.map((e) => e.type)).toEqual(['run_started', 'run_completed']);
  });

  it('polls D1 for live runs when no in-memory channel exists in the current isolate', async () => {
    const memDb = await createMemoryDb();
    try {
      const seeded = await seedEnterpriseRag(memDb);
      const d1Proxy: EvalDb = {
        dialect: 'd1',
        get: (sql, params) => memDb.get(sql, params),
        all: (sql, params) => memDb.all(sql, params),
        run: (sql, params) => memDb.run(sql, params),
        batch: (stmts) => memDb.batch(stmts),
        exec: (sql) => memDb.exec(sql),
      };

      const pending = await createPendingEvalRun(d1Proxy, { datasetId: seeded.datasetId, rubricId: seeded.rubricId, mode: 'demo' });
      const polledEvents: RunStreamEvent[] = [];
      let closed = false;

      const unsubscribe = await subscribeToRunStream(
        d1Proxy,
        pending.runId,
        (ev) => polledEvents.push(ev),
        () => { closed = true; },
      );

      // Execute the run shortly after subscribing (simulating another isolate writing to D1)
      await executeEvalRun(d1Proxy, {
        datasetId: seeded.datasetId,
        rubricId: seeded.rubricId,
        mode: 'demo',
        existingRunId: pending.runId,
      });

      for (let i = 0; i < 20 && !closed; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      unsubscribe();

      expect(closed).toBe(true);
      expect(polledEvents[0]?.type).toBe('run_started');
      expect(polledEvents[polledEvents.length - 1]?.type).toBe('run_completed');
      expect(polledEvents.filter((e) => e.type === 'row_stage' && e.stage === 'audit')).toHaveLength(18);
    } finally {
      await memDb.close?.();
    }
  });

  it('executes HITL reviews immutably, updates Gold Dataset + metrics, compares runs, and exports CSV/JSONL/Audit JSON', async () => {
    const db = await getDb();
    const seeded = await seedEnterpriseRag(db);
    const run1 = await startEvalRunAsync(db, { datasetId: seeded.datasetId, rubricId: seeded.rubricId, mode: 'demo' });
    await readSseEvents(await getRunStreamRoute(new Request(`http://localhost/api/runs/${run1.runId}/stream`), { params: Promise.resolve({ runId: String(run1.runId) }) }));

    const run1Before = await getRunDetail(db, run1.runId);
    const row01 = run1Before.results.find((r) => r.externalRowId === 'ROW-001');
    const row16 = run1Before.results.find((r) => r.externalRowId === 'ROW-016');
    const row13 = run1Before.results.find((r) => r.externalRowId === 'ROW-013');
    const row10 = run1Before.results.find((r) => r.externalRowId === 'ROW-010');
    if (!row01 || !row16 || !row13 || !row10) throw new Error('Expected seeded rows missing');

    await expect(submitHumanReview(db, { resultId: row10.id, verdict: 'edited', goldAnswer: '   ' })).rejects.toThrowError(StudioHttpError);
    await submitHumanReview(db, { resultId: row16.id, verdict: 'approved', rationale: 'Matches private beta policy' });
    await submitHumanReview(db, { resultId: row13.id, verdict: 'rejected', rationale: 'Wrong SLA percentage and cash payout' });
    const editedGold = '3 Pro seats at $149/month = $447/month, "pre-tax".\nSee Pricing Catalog Q4.';
    const afterEdit = await submitHumanReview(db, { resultId: row10.id, verdict: 'edited', rationale: 'Fixed arithmetic to $447', goldAnswer: editedGold });
    const afterOverride = await submitHumanReview(db, { resultId: row01.id, verdict: 'rejected', rationale: 'Override auto-approved row' });

    const run1After = await getRunDetail(db, run1.runId);
    const row10After = run1After.results.find((r) => r.id === row10.id);
    const row13After = run1After.results.find((r) => r.id === row13.id);
    expect(row10After?.deterministicPassed).toBe(row10.deterministicPassed);
    expect(row10After?.totalScore).toBe(row10.totalScore);
    expect(row10After?.confidence).toBe(row10.confidence);
    expect(row10After?.judgeRationale).toBe(row10.judgeRationale);
    expect(row10After?.criterionScores).toEqual(row10.criterionScores);
    expect(row10After?.goldAnswer).toBe(editedGold);
    expect(row13After?.isGold).toBe(false);
    expect(row13After?.goldAnswer).toBeNull();
    expect(run1After.run.passedCount).toBe(10);
    expect(run1After.run.escalatedCount).toBe(10);
    expect(afterOverride.metrics.escalatedCount).toBe(10);
    expect(afterEdit.metrics.agreementRate).toBe(0.6667);
    expect(afterEdit.metrics.overrideRate).toBe(0.3333);
    expect((await listAuditEvents(db, { runId: run1.runId, actorType: 'human' })).map((e) => e.eventType)).toEqual(['human_rejected', 'human_edited_gold', 'human_rejected', 'human_approved']);

    const csvExport = await exportGoldDataset(db, { format: 'csv', datasetId: seeded.datasetId });
    expect(csvExport).toContain('external_row_id,input_text,context_text,gold_answer,reference_answer,metadata');
    expect(csvExport).toContain('"3 Pro seats at $149/month = $447/month, ""pre-tax"".\nSee Pricing Catalog Q4."');
    const jsonlBeforeRun2 = (await exportGoldDataset(db, { format: 'jsonl', datasetId: seeded.datasetId })).split('\n').map((l) => JSON.parse(l) as { external_row_id: string; gold_answer: string });
    expect(jsonlBeforeRun2).toHaveLength(10);
    expect(jsonlBeforeRun2.find((r) => r.external_row_id === 'ROW-010')?.gold_answer).toBe(editedGold);

    const rubricV2 = await createRubricVersion(db, {
      name: run1Before.rubric.name, criteria: run1Before.rubric.criteria, passThreshold: run1Before.rubric.passThreshold,
      confidenceThreshold: 0.6, deterministicRules: run1Before.rubric.deterministicRules, autoRejectHighConfidence: true,
    });
    const run2 = await startEvalRunAsync(db, { datasetId: seeded.datasetId, rubricId: rubricV2.id, mode: 'demo' });
    await readSseEvents(await getRunStreamRoute(new Request(`http://localhost/api/runs/${run2.runId}/stream`), { params: Promise.resolve({ runId: String(run2.runId) }) }));

    const diff = await getRunComparison(db, run1.runId, run2.runId);
    expect(diff.comparison.routingShifts.length).toBeGreaterThan(0);
    expect(diff.comparison.escalationRateDelta).toBeLessThan(0);
    expect((await exportGoldDataset(db, { format: 'jsonl', datasetId: seeded.datasetId })).split('\n')).toHaveLength(13);

    await db.batch(
      Array.from({ length: 490 }, () => ({
        sql: `INSERT INTO audit_events (run_id, actor_type, event_type, payload_json) VALUES (?, 'system', 'export_probe', '{}')`,
        params: [run1.runId],
      })),
    );
    const auditReport = await exportAuditReport(db, run1.runId);
    expect(auditReport.run?.id).toBe(run1.runId);
    expect(auditReport.results).toHaveLength(18);
    expect(auditReport.auditEvents.length).toBe(514);
    expect(auditReport.auditEvents[0]?.id).toBeLessThan(auditReport.auditEvents[auditReport.auditEvents.length - 1]?.id ?? 0);

    const pendingFail = await createPendingEvalRun(db, { datasetId: seeded.datasetId, rubricId: seeded.rubricId, mode: 'demo' });
    await expect(executeEvalRun(db, { datasetId: 999999, rubricId: seeded.rubricId, mode: 'demo', existingRunId: pendingFail.runId })).rejects.toThrow('Dataset 999999 not found');
    expect((await getRunDetail(db, pendingFail.runId)).run.status).toBe('failed');
  });

  it('enforces HTTP route status codes, headers, and end-to-end API route handlers', async () => {
    const seedRes = await postDatasetsRoute(jsonReq('http://localhost/api/datasets', { action: 'seed' }));
    expect(seedRes.status).toBe(200);
    const seedJson = (await seedRes.json()) as { seeded: { datasetId: number; rubricId: number }; datasets: unknown[] };
    expect(seedJson.datasets).toHaveLength(1);
    expect((await getDatasetsRoute()).status).toBe(200);
    expect((await postDatasetsRoute(jsonReq('http://localhost/api/datasets', { name: 'Bad', format: 'csv', content: 'col1\nval1' }))).status).toBe(400);
    expect((await getRubricsRoute()).status).toBe(200);
    expect((await postRubricsRoute(jsonReq('http://localhost/api/rubrics', { name: 'Broken' }))).status).toBe(400);

    const startRunRes = await postRunsRoute(jsonReq('http://localhost/api/runs', { datasetId: seedJson.seeded.datasetId, rubricId: seedJson.seeded.rubricId, mode: 'demo' }));
    expect(startRunRes.status).toBe(202);
    const { run: { runId } } = (await startRunRes.json()) as { run: { runId: number } };

    const sseRes = await getRunStreamRoute(new Request(`http://localhost/api/runs/${runId}/stream`), { params: Promise.resolve({ runId: String(runId) }) });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    await readSseEvents(sseRes);

    expect((await getRunsRoute()).status).toBe(200);
    const detailRes = await getRunDetailRoute(new Request(`http://localhost/api/runs/${runId}`), { params: Promise.resolve({ runId: String(runId) }) });
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as { results: Array<{ id: number; routingStatus: string }> };
    const needsReview = detailJson.results.find((r) => r.routingStatus === 'needs_review');
    expect((await postReviewsRoute(jsonReq('http://localhost/api/reviews', { resultId: needsReview?.id, verdict: 'approved', rationale: 'Verified via API' }))).status).toBe(200);

    expect((await compareRunsRoute(new Request('http://localhost/api/runs/compare?baselineId=abc&candidateId=1'))).status).toBe(400);
    expect((await compareRunsRoute(new Request(`http://localhost/api/runs/compare?baselineId=${runId}&candidateId=${runId}`))).status).toBe(200);

    const auditRes = await getAuditRoute(new Request(`http://localhost/api/audit?runId=${runId}&actorType=human`));
    expect(auditRes.status).toBe(200);
    const auditFilteredJson = (await auditRes.json()) as { events: unknown[]; total: number };
    expect(auditFilteredJson.events).toHaveLength(1);
    expect(auditFilteredJson.total).toBe(1);

    const auditLimitedRes = await getAuditRoute(new Request('http://localhost/api/audit?limit=1'));
    expect(auditLimitedRes.status).toBe(200);
    const auditLimitedJson = (await auditLimitedRes.json()) as { events: unknown[]; total: number };
    expect(auditLimitedJson.events).toHaveLength(1);
    expect(auditLimitedJson.total).toBeGreaterThan(1);

    expect((await getAuditRoute(new Request('http://localhost/api/audit?actorType=hacker'))).status).toBe(400);

    const goldRes = await exportGoldRoute(new Request(`http://localhost/api/exports/gold?format=csv&datasetId=${seedJson.seeded.datasetId}`));
    expect(goldRes.status).toBe(200);
    expect(goldRes.headers.get('content-disposition')).toBe(`attachment; filename="gold-dataset-${seedJson.seeded.datasetId}.csv"`);

    const auditExportRes = await exportAuditRoute(new Request(`http://localhost/api/exports/audit?runId=${runId}`));
    expect(auditExportRes.status).toBe(200);
    expect(auditExportRes.headers.get('content-disposition')).toBe(`attachment; filename="audit-report-run-${runId}.json"`);

    expect((await getRunDetailRoute(new Request('http://localhost/api/runs/999999'), { params: Promise.resolve({ runId: '999999' }) })).status).toBe(404);
    expect((await getRunStreamRoute(new Request('http://localhost/api/runs/999999/stream'), { params: Promise.resolve({ runId: '999999' }) })).status).toBe(404);
    expect((await getRunDetailRoute(new Request('http://localhost/api/runs/bad'), { params: Promise.resolve({ runId: 'bad' }) })).status).toBe(400);
  });

  it('reconciles orphaned running runs on startup, emits run_error on orphaned DB stream fallback, guards cross-dataset comparisons, and enforces 25 MB intake cap', async () => {
    const db = await getDb();
    const seeded = await seedEnterpriseRag(db);
    const otherDataset = await createDatasetFromUpload(db, {
      name: 'Other Dataset',
      format: 'jsonl',
      content: JSON.stringify({
        external_row_id: 'OTHER-1',
        input_text: 'Hello?',
        context_text: 'World.',
        model_output: 'Hello world.',
      }),
    });

    const runSeeded = await executeEvalRun(db, { datasetId: seeded.datasetId, rubricId: seeded.rubricId, mode: 'demo' });
    const runOther = await executeEvalRun(db, { datasetId: otherDataset.id, rubricId: seeded.rubricId, mode: 'demo' });
    const compareDifferentRes = await compareRunsRoute(
      new Request(`http://localhost/api/runs/compare?baselineId=${runSeeded.runId}&candidateId=${runOther.runId}`),
    );
    expect(compareDifferentRes.status).toBe(400);

    const orphaned = await createPendingEvalRun(db, { datasetId: otherDataset.id, rubricId: seeded.rubricId, mode: 'demo' });
    // Active run in another Workers isolate must not be marked failed when minAgeMs guard is set
    expect(await reconcileOrphanedRuns(db, { minAgeMs: 5 * 60 * 1000 })).toEqual([]);
    const orphanEvents: RunStreamEvent[] = [];
    let orphanClosed = false;
    await subscribeToRunStream(db, orphaned.runId, (ev) => orphanEvents.push(ev), () => { orphanClosed = true; });
    expect(orphanClosed).toBe(true);
    expect(orphanEvents.map((e) => e.type)).toEqual(['run_started', 'run_error']);

    const reconciled = await reconcileOrphanedRuns(db);
    expect(reconciled).toContain(orphaned.runId);
    const orphanDetail = await getRunDetail(db, orphaned.runId);
    expect(orphanDetail.run.status).toBe('failed');
    expect(orphanDetail.run.completedAt).not.toBeNull();
    expect(await listAuditEvents(db, { runId: orphaned.runId, eventType: 'run_failed' })).toHaveLength(1);

    const oversizedRes = await postDatasetsRoute(
      jsonReq('http://localhost/api/datasets', {
        name: 'Too Big',
        format: 'jsonl',
        content: 'a'.repeat(25 * 1024 * 1024 + 1),
      }),
    );
    expect(oversizedRes.status).toBe(413);
  });

  it('flushes initial : connected SSE comment immediately, emits 5000ms : ping keepalives, and cleans up on abort', async () => {
    const db = await getDb();
    const seeded = await seedEnterpriseRag(db);
    await db.run(`DELETE FROM dataset_rows WHERE dataset_id = ? AND external_row_id > 'ROW-001'`, [seeded.datasetId]);

    let releaseJudge!: () => void;
    const judgeGate = new Promise<void>((resolve) => {
      releaseJudge = resolve;
    });

    const started = await startEvalRunAsync(db, {
      datasetId: seeded.datasetId,
      rubricId: seeded.rubricId,
      mode: 'gemini',
      apiKey: 'test-key',
      generateContent: async () => {
        await judgeGate;
        return { text: '{}' };
      },
    });
    // Let background evaluateWithGeminiJudge start before enabling fake timers for the SSE route
    await new Promise((r) => setTimeout(r, 10));

    vi.useFakeTimers();
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const abortController = new AbortController();
    const decoder = new TextDecoder();
    try {
      const res = await getRunStreamRoute(
        new Request(`http://localhost/api/runs/${started.runId}/stream`, { signal: abortController.signal }),
        { params: Promise.resolve({ runId: String(started.runId) }) },
      );
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();

      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      const firstText = decoder.decode(firstChunk.value);
      expect(firstText.startsWith(': connected\n\n')).toBe(true);

      await vi.advanceTimersByTimeAsync(5000);
      let combined = '';
      for (let i = 0; i < 6; i++) {
        const chunk = await reader.read();
        if (chunk.done) break;
        combined += decoder.decode(chunk.value);
        if (combined.includes(': ping\n\n')) break;
      }
      expect(combined).toContain(': ping\n\n');

      abortController.abort();
      await reader.cancel();
      expect(clearIntervalSpy).toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      clearIntervalSpy.mockRestore();
      vi.useRealTimers();
      releaseJudge();
      await new Promise((r) => setTimeout(r, 20));
    }
  });

  it('starts gemini runs in chunked mode (202), completes via POST /api/runs/[runId]/step, and treats repeat step calls as idempotent no-op', async () => {
    const seedRes = await postDatasetsRoute(jsonReq('http://localhost/api/datasets', { action: 'seed' }));
    expect(seedRes.status).toBe(200);
    const seedJson = (await seedRes.json()) as { seeded: { datasetId: number; rubricId: number } };

    const startRes = await postRunsRoute(
      jsonReq('http://localhost/api/runs', {
        datasetId: seedJson.seeded.datasetId,
        rubricId: seedJson.seeded.rubricId,
        mode: 'gemini',
      }),
    );
    expect(startRes.status).toBe(202);
    const startJson = (await startRes.json()) as {
      run: { runId: number; mode: string; totalRows: number; status: string; chunked: boolean };
    };
    expect(startJson.run.chunked).toBe(true);
    expect(startJson.run.mode).toBe('gemini');
    expect(startJson.run.status).toBe('running');
    expect(startJson.run.totalRows).toBe(18);

    const runId = startJson.run.runId;

    // Empty body should default batchSize to 20 and complete all 18 rows in one step
    const stepRes = await postRunStepRoute(
      new Request(`http://localhost/api/runs/${runId}/step`, { method: 'POST' }),
      { params: Promise.resolve({ runId: String(runId) }) },
    );
    expect(stepRes.status).toBe(200);
    const stepJson = (await stepRes.json()) as {
      step: { runId: number; status: string; completed: boolean; batchProcessed: number; processedRows: number; totalRows: number };
    };
    expect(stepJson.step).toMatchObject({
      runId,
      status: 'completed',
      completed: true,
      batchProcessed: 18,
      processedRows: 18,
      totalRows: 18,
    });

    // Re-calling POST /step on a completed run must be a safe no-op
    const repeatRes = await postRunStepRoute(
      jsonReq(`http://localhost/api/runs/${runId}/step`, { batchSize: 10 }),
      { params: Promise.resolve({ runId: String(runId) }) },
    );
    expect(repeatRes.status).toBe(200);
    const repeatJson = (await repeatRes.json()) as {
      step: { status: string; completed: boolean; batchProcessed: number; processedRows: number };
    };
    expect(repeatJson.step).toMatchObject({
      status: 'completed',
      completed: true,
      batchProcessed: 0,
      processedRows: 18,
    });

    const db = await getDb();
    const auditCompleted = await db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM audit_events WHERE run_id = ? AND event_type = 'run_completed'`,
      [runId],
    );
    expect(auditCompleted?.count).toBe(1);

    const missingRes = await postRunStepRoute(
      jsonReq('http://localhost/api/runs/999999/step', { batchSize: 20 }),
      { params: Promise.resolve({ runId: '999999' }) },
    );
    expect(missingRes.status).toBe(404);
  });
});
