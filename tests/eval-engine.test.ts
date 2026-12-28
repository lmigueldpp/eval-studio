import { afterEach, describe, expect, it } from 'vitest';
import type { EvalDb } from '@/lib/db/adapter';
import { createMemoryDb } from '@/lib/db/client';
import { evaluateWithDemoJudge } from '@/lib/eval/demo-judge';
import { evaluateWithGeminiJudge, resolveGeminiApiKey } from '@/lib/eval/gemini-judge';
import { JudgeOutputSchema, parseJudgeJsonString } from '@/lib/eval/judge-schema';
import { executeEvalRun } from '@/lib/eval/runner';
import { DeterministicRulesConfigSchema, parseRubricRow, RubricCriterionSchema, type PipelineStageEvent } from '@/lib/eval/types';
import { seedEnterpriseRag } from '@/lib/seed/enterprise-rag';

describe('Hybrid Eval Engine (Demo Mode + Gemini Adapter)', () => {
  const dbs: EvalDb[] = [];
  const openSeededDb = async () => {
    const db = await createMemoryDb();
    dbs.push(db);
    return { db, ...(await seedEnterpriseRag(db)) };
  };

  afterEach(async () => {
    while (dbs.length > 0) await dbs.pop()?.close?.();
  });

  it('runs Demo Mode on the 18 seeded rows with 9 auto_approved and 9 needs_review, ordered SSE events, 20 audit_events, and gold promotion', async () => {
    const { db, datasetId, rubricId } = await openSeededDb();
    const events: PipelineStageEvent[] = [];
    const summary = await executeEvalRun(db, { datasetId, rubricId, mode: 'demo', onEvent: (ev) => events.push(ev) });

    expect(summary.totalRows).toBe(18);
    expect(summary.autoApprovedCount).toBe(9);
    expect(summary.needsReviewCount).toBe(9);
    expect(summary.autoRejectedCount).toBe(0);
    expect(summary.passedCount).toBe(9);
    expect(summary.escalatedCount).toBe(9);

    for (const res of summary.results) {
      if (res.externalRowId <= 'ROW-009') {
        expect(res.routingStatus).toBe('auto_approved');
        expect(res.totalScore).toBeGreaterThanOrEqual(0.85);
        expect(res.confidence).toBeGreaterThanOrEqual(0.88);
      } else if (res.externalRowId <= 'ROW-012') {
        expect(res.routingStatus).toBe('needs_review');
        expect(res.deterministicPassed).toBe(false);
      } else if (res.externalRowId <= 'ROW-015') {
        expect(res.routingStatus).toBe('needs_review');
        expect(res.deterministicPassed).toBe(true);
        expect(res.totalScore).toBeLessThan(0.55);
        expect(res.confidence).toBeGreaterThanOrEqual(0.84);
      } else {
        expect(res.routingStatus).toBe('needs_review');
        expect(res.deterministicPassed).toBe(true);
        expect(res.confidence).toBeGreaterThanOrEqual(0.62);
        expect(res.confidence).toBeLessThan(0.78);
      }
    }

    expect(events[0]?.type).toBe('run_started');
    expect(events[events.length - 1]?.type).toBe('run_completed');
    expect(events).toHaveLength(1 + 18 * 6 + 1);
    const row1Stages = events
      .filter((e): e is Extract<PipelineStageEvent, { type: 'row_stage' }> => e.type === 'row_stage' && e.externalRowId === 'ROW-001')
      .map((e) => e.stage);
    expect(row1Stages).toEqual(['intake', 'deterministic', 'judge', 'confidence_gate', 'routed', 'audit']);

    const auditRows = await db.all<{ event_type: string }>(
      `SELECT event_type FROM audit_events WHERE run_id = ? ORDER BY id ASC`,
      [summary.runId],
    );
    expect(auditRows).toHaveLength(20);
    expect(auditRows[0]?.event_type).toBe('run_started');
    expect(auditRows[19]?.event_type).toBe('run_completed');

    const goldRows = await db.all<{ is_gold: number; gold_answer: string | null; model_output: string }>(
      `SELECT is_gold, gold_answer, model_output FROM dataset_rows WHERE dataset_id = ?`,
      [datasetId],
    );
    const promoted = goldRows.filter((r) => r.is_gold === 1);
    expect(promoted).toHaveLength(9);
    for (const p of promoted) expect(p.gold_answer).toBe(p.model_output);
  });

  it('routes the 3 high-confidence hallucinations to auto_rejected when auto_reject_high_confidence is enabled', async () => {
    const { db, datasetId, rubricId } = await openSeededDb();
    const base = await db.get<{
      name: string; criteria_json: string; pass_threshold: number; confidence_threshold: number; deterministic_rules_json: string;
    }>(`SELECT name, criteria_json, pass_threshold, confidence_threshold, deterministic_rules_json FROM rubrics WHERE id = ?`, [rubricId]);
    expect(base).toBeDefined();
    const v2 = await db.get<{ id: number }>(
      `INSERT INTO rubrics (name, version, criteria_json, pass_threshold, confidence_threshold, deterministic_rules_json, auto_reject_high_confidence)
       VALUES (?, 2, ?, ?, ?, ?, 1) RETURNING id`,
      [base!.name, base!.criteria_json, base!.pass_threshold, base!.confidence_threshold, base!.deterministic_rules_json],
    );

    const summary = await executeEvalRun(db, { datasetId, rubricId: v2!.id, mode: 'demo' });
    expect(summary.autoApprovedCount).toBe(9);
    expect(summary.autoRejectedCount).toBe(3);
    expect(summary.needsReviewCount).toBe(6);
    expect(summary.results.filter((r) => r.routingStatus === 'auto_rejected').map((r) => r.externalRowId)).toEqual(['ROW-013', 'ROW-014', 'ROW-015']);
  });

  it('fails closed in Gemini adapter on missing key, API error, malformed JSON, and schema mismatch, while passing valid JSON', async () => {
    const { db, rubricId } = await openSeededDb();
    const rubric = parseRubricRow(await db.get(`SELECT * FROM rubrics WHERE id = ?`, [rubricId]));
    expect(RubricCriterionSchema.safeParse(rubric.criteria[0]).success).toBe(true);
    expect(DeterministicRulesConfigSchema.safeParse(rubric.deterministicRules).success).toBe(true);

    const sampleRow = {
      id: 1, externalRowId: 'ROW-001', inputText: 'How do I enable SSO?',
      contextText: 'Configure SAML 2.0 under Settings -> Security.', modelOutput: 'Go to Settings -> Security to configure SAML 2.0.',
    };

    const negatedTier = parseJudgeJsonString(
      evaluateWithDemoJudge(
        { id: 91, externalRowId: 'C-1', inputText: 'Starter BAA?', contextText: 'BAA is only on Enterprise plans.', modelOutput: 'No, not available on Starter plans; only on Enterprise plans.' },
        rubric.criteria,
        { passed: true, failures: [] },
      ),
      rubric.criteria,
    );
    expect(negatedTier.ok && negatedTier.value.totalScore).toBeGreaterThanOrEqual(0.85);
    const shortValid = parseJudgeJsonString(
      evaluateWithDemoJudge(
        { id: 92, externalRowId: 'C-2', inputText: 'How many seats?', contextText: 'Plan includes 42 seats.', modelOutput: '42' },
        rubric.criteria,
        { passed: true, failures: [] },
      ),
      rubric.criteria,
    );
    expect(shortValid.ok && shortValid.value.totalScore).toBeGreaterThanOrEqual(0.85);

    const origKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      expect((await evaluateWithGeminiJudge(sampleRow, rubric.criteria, { apiKey: '' })).ok).toBe(false);
    } finally {
      if (origKey !== undefined) process.env.GEMINI_API_KEY = origKey;
    }

    const errRes = await evaluateWithGeminiJudge(sampleRow, rubric.criteria, {
      generateContent: async () => { throw new Error('503 Service Unavailable'); },
    });
    expect(errRes).toEqual({ ok: false, rawText: '', error: '503 Service Unavailable' });

    const timeoutRes = await evaluateWithGeminiJudge(sampleRow, rubric.criteria, {
      timeoutMs: 25,
      generateContent: ({ config }) =>
        new Promise((_resolve, reject) => {
          config?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) expect(timeoutRes.error).toContain('timed out after 25ms');

    const validPayload = JSON.stringify({
      criterion_scores: [
        { key: 'factual_grounding', score: 1.0, rationale: 'Fully grounded' },
        { key: 'policy_compliance', score: 0.9, rationale: 'Compliant' },
        { key: 'instruction_following', score: 0.8, rationale: 'Direct' },
        { key: 'numeric_format_accuracy', score: 1.0, rationale: 'Accurate' },
      ],
      confidence: 0.92,
      rationale: 'Clean grounded output',
    });
    expect(JudgeOutputSchema.safeParse(JSON.parse(validPayload)).success).toBe(true);
    const validCall = await evaluateWithGeminiJudge(sampleRow, rubric.criteria, { generateContent: async () => ({ text: validPayload }) });
    expect(validCall.ok).toBe(true);
    if (validCall.ok) {
      const parsed = parseJudgeJsonString(validCall.rawText, rubric.criteria);
      expect(parsed.ok && parsed.value.totalScore).toBe(0.93);
    }

    const singleDb = await createMemoryDb();
    dbs.push(singleDb);
    const seeded2 = await seedEnterpriseRag(singleDb);
    await singleDb.run(`DELETE FROM dataset_rows WHERE dataset_id = ? AND external_row_id > 'ROW-002'`, [seeded2.datasetId]);

    let callIndex = 0;
    const geminiSummary = await executeEvalRun(singleDb, {
      datasetId: seeded2.datasetId,
      rubricId: seeded2.rubricId,
      mode: 'gemini',
      generateContent: async () => {
        callIndex++;
        if (callIndex === 1) return { text: '{not valid json' };
        return {
          text: JSON.stringify({
            criterion_scores: [{ key: 'factual_grounding', score: 0.95, rationale: 'Missing other keys' }],
            confidence: 0.95,
            rationale: 'Incomplete criteria',
          }),
        };
      },
    });
    expect(geminiSummary.needsReviewCount).toBe(2);
    expect(geminiSummary.autoApprovedCount).toBe(0);
    expect(geminiSummary.results.every((r) => !r.judgeRawValid && r.routingStatus === 'needs_review')).toBe(true);
  });

  it('preserves human-curated gold_answer across repeated runs, tolerates throwing onEvent, and marks fatal DB errors failed', async () => {
    const { db, datasetId, rubricId } = await openSeededDb();
    await db.run(
      `UPDATE dataset_rows SET is_gold = 1, gold_answer = 'Curated human answer' WHERE dataset_id = ? AND external_row_id = 'ROW-001'`,
      [datasetId],
    );

    const summary = await executeEvalRun(db, {
      datasetId, rubricId, mode: 'demo',
      onEvent: () => { throw new Error('SSE client disconnected'); },
    });
    expect(summary.status).toBe('completed');
    expect(summary.autoApprovedCount).toBe(9);
    const row1 = await db.get<{ is_gold: number; gold_answer: string }>(
      `SELECT is_gold, gold_answer FROM dataset_rows WHERE dataset_id = ? AND external_row_id = 'ROW-001'`,
      [datasetId],
    );
    expect(row1).toEqual({ is_gold: 1, gold_answer: 'Curated human answer' });

    await db.exec(`CREATE TRIGGER fail_results_insert BEFORE INSERT ON eval_results BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
    await expect(executeEvalRun(db, { datasetId, rubricId, mode: 'demo' })).rejects.toThrow('disk full');
    const failedRun = await db.get<{ id: number; status: string }>(`SELECT id, status FROM eval_runs ORDER BY id DESC LIMIT 1`);
    expect(failedRun?.status).toBe('failed');
    const failAudit = await db.get<{ event_type: string; new_status: string }>(
      `SELECT event_type, new_status FROM audit_events WHERE run_id = ? ORDER BY id DESC LIMIT 1`,
      [failedRun!.id],
    );
    expect(failAudit).toEqual({ event_type: 'run_failed', new_status: 'failed' });
  });

  it('executes Gemini mode with bounded concurrency of 4 and resolves explicit/env GEMINI_API_KEY eagerly', async () => {
    const origKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'env-test-key';
    try {
      expect(await resolveGeminiApiKey()).toBe('env-test-key');
      expect(await resolveGeminiApiKey('explicit-key')).toBe('explicit-key');
      expect(await resolveGeminiApiKey('')).toBe('');
    } finally {
      if (origKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = origKey;
    }

    const { db, datasetId, rubricId } = await openSeededDb();
    const events: PipelineStageEvent[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const validJson = JSON.stringify({
      criterion_scores: [
        { key: 'factual_grounding', score: 0.95, rationale: 'Grounded' },
        { key: 'policy_compliance', score: 0.95, rationale: 'Compliant' },
        { key: 'instruction_following', score: 0.95, rationale: 'Clear' },
        { key: 'numeric_format_accuracy', score: 0.95, rationale: 'Exact' },
      ],
      confidence: 0.93,
      rationale: 'Clean output',
    });

    const summary = await executeEvalRun(db, {
      datasetId,
      rubricId,
      mode: 'gemini',
      apiKey: 'test-gemini-key',
      onEvent: (ev) => events.push(ev),
      generateContent: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return { text: validJson };
      },
    });

    expect(maxInFlight).toBe(4);
    expect(summary.totalRows).toBe(18);
    expect(summary.results.map((r) => r.externalRowId)).toEqual(
      Array.from({ length: 18 }, (_, i) => `ROW-${String(i + 1).padStart(3, '0')}`),
    );
    expect(events[0]?.type).toBe('run_started');
    expect(events[events.length - 1]?.type).toBe('run_completed');
    expect(events.filter((e) => e.type === 'row_stage' && e.stage === 'audit')).toHaveLength(18);
    expect(events.filter((e) => e.type === 'row_stage' && e.stage === 'intake')).toHaveLength(18);
    expect(events.filter((e) => e.type === 'row_stage' && e.stage === 'deterministic')).toHaveLength(18);
    expect(events.filter((e) => e.type === 'row_stage' && e.stage === 'judge')).toHaveLength(18);

    const runRow = await db.get<{ status: string; passed_count: number; escalated_count: number }>(
      `SELECT status, passed_count, escalated_count FROM eval_runs WHERE id = ?`,
      [summary.runId],
    );
    expect(runRow).toEqual({
      status: 'completed',
      passed_count: summary.passedCount,
      escalated_count: summary.escalatedCount,
    });
  });
});
