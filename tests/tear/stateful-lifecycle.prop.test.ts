import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect } from 'vitest';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/vitest';
import { GET as getRunStream } from '@/app/api/runs/[runId]/stream/route';
import { createDbClient } from '@/lib/db/client';
import { computeRunMetrics, type EvalResultMetricInput } from '@/lib/eval/metrics';
import { createPendingEvalRun, executeEvalRun } from '@/lib/eval/runner';
import type { HumanVerdict, RoutingStatus } from '@/lib/eval/types';
import { seedEnterpriseRag } from '@/lib/seed/enterprise-rag';
import { exportGoldDataset } from '@/lib/studio/exports';
import { submitHumanReview } from '@/lib/studio/review';
import { startEvalRunAsync, subscribeToRunStream } from '@/lib/studio/run-stream';

function createSmallTestDb(rowCount: number) {
  const db = createDbClient(':memory:');
  const { datasetId: seedDatasetId, rubricId } = seedEnterpriseRag(db);
  if (rowCount === 18) {
    return { db, datasetId: seedDatasetId, rubricId };
  }
  const dsRes = db
    .prepare(`INSERT INTO datasets (name, description, source_type, row_count) VALUES ('small-pbt', '', 'jsonl', ?)`)
    .run(rowCount);
  const datasetId = Number(dsRes.lastInsertRowid);
  const seedRows = db
    .prepare(
      `SELECT external_row_id, input_text, context_text, model_output, reference_answer, metadata_json
       FROM dataset_rows WHERE dataset_id = ? ORDER BY id ASC`,
    )
    .all(seedDatasetId) as Array<{
    external_row_id: string;
    input_text: string;
    context_text: string;
    model_output: string;
    reference_answer: string | null;
    metadata_json: string | null;
  }>;

  const insert = db.prepare(
    `INSERT INTO dataset_rows (dataset_id, external_row_id, input_text, context_text, model_output, reference_answer, metadata_json, is_gold, gold_answer)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)`,
  );
  // Ensure a mix of clean pass (index 0) and deterministic failure (index 9) so reviews always have targets
  const picks = [seedRows[0]!, seedRows[9]!, seedRows[15]!, seedRows[1]!];
  for (let i = 0; i < rowCount; i++) {
    const src = picks[i % picks.length]!;
    insert.run(
      datasetId,
      `PBT-ROW-${i + 1}`,
      src.input_text,
      src.context_text,
      src.model_output,
      src.reference_answer,
      src.metadata_json,
    );
  }
  return { db, datasetId, rubricId };
}

function getDbRunMetrics(db: ReturnType<typeof createDbClient>, runId: number, rubricId: number) {
  const rubric = db.prepare(`SELECT pass_threshold FROM rubrics WHERE id = ?`).get(rubricId) as { pass_threshold: number };
  const rows = db
    .prepare(
      `SELECT row_id, deterministic_passed, judge_raw_valid, total_score, confidence, routing_status, human_verdict
       FROM eval_results WHERE run_id = ? ORDER BY id ASC`,
    )
    .all(runId) as Array<{
    row_id: number;
    deterministic_passed: number;
    judge_raw_valid: number;
    total_score: number;
    confidence: number;
    routing_status: RoutingStatus;
    human_verdict: HumanVerdict;
  }>;
  const inputs: EvalResultMetricInput[] = rows.map((r) => ({
    rowId: r.row_id,
    deterministicPassed: r.deterministic_passed === 1,
    judgeRawValid: r.judge_raw_valid === 1,
    totalScore: r.total_score,
    confidence: r.confidence,
    routingStatus: r.routing_status,
    humanVerdict: r.human_verdict,
  }));
  return computeRunMetrics(inputs, rubric.pass_threshold);
}

describe('stateful lifecycle invariants (PBT)', () => {
  propTest(
    'interleaved mid-run human review + run completion keeps eval_runs counts consistent with computeRunMetrics',
    property(
      gen.int(2, 4),
      gen.constantFrom<'approved' | 'rejected' | 'edited'>('approved', 'rejected', 'edited'),
      async (rowCount, verdict, cx) => {
        cx.collect(`${rowCount}:${verdict}`);
        const { db, datasetId, rubricId } = createSmallTestDb(rowCount);
        try {
          let reviewedMidRun = false;
          const summary = await executeEvalRun(db, {
            datasetId,
            rubricId,
            mode: 'demo',
            onEvent: (event) => {
              if (
                !reviewedMidRun &&
                event.type === 'row_stage' &&
                event.stage === 'audit'
              ) {
                const inserted = db
                  .prepare(`SELECT id FROM eval_results WHERE run_id = ? AND row_id = ?`)
                  .get(event.runId, event.rowId) as { id: number } | undefined;
                if (inserted) {
                  reviewedMidRun = true;
                  submitHumanReview(db, {
                    resultId: inserted.id,
                    verdict,
                    rationale: 'Mid-run review',
                    ...(verdict === 'edited' ? { goldAnswer: 'Mid-run edited gold' } : {}),
                  });
                }
              }
            },
          });

          const runRow = db
            .prepare(`SELECT status, passed_count, escalated_count FROM eval_runs WHERE id = ?`)
            .get(summary.runId) as { status: string; passed_count: number; escalated_count: number };
          const metrics = getDbRunMetrics(db, summary.runId, rubricId);

          expect(runRow.status).toBe('completed');
          expect(runRow.passed_count).toBe(metrics.passedCount);
          expect(runRow.escalated_count).toBe(metrics.escalatedCount);
        } finally {
          db.close();
        }
      },
    )
      .example([2, 'approved'])
      .withOptions({ maxRuns: 15 }),
  );

  propTest(
    'edited -> approved verdict sequence updates dataset_rows.gold_answer to model_output',
    property(
      gen.constantFrom('Edited gold text v1', 'Custom correction A', 'Manual override'),
      gen.int(0, 2),
      async (editedGold, targetIdx, cx) => {
        cx.collect(`idx=${targetIdx}`);
        const { db, datasetId, rubricId } = createSmallTestDb(3);
        try {
          const summary = await executeEvalRun(db, { datasetId, rubricId, mode: 'demo' });
          const target = summary.results[targetIdx]!;

          submitHumanReview(db, {
            resultId: target.resultId,
            verdict: 'edited',
            goldAnswer: editedGold,
            rationale: 'First edit',
          });
          submitHumanReview(db, {
            resultId: target.resultId,
            verdict: 'approved',
            rationale: 'Now approve original model output',
          });

          const row = db
            .prepare(`SELECT is_gold, gold_answer, model_output FROM dataset_rows WHERE id = ?`)
            .get(target.rowId) as { is_gold: number; gold_answer: string | null; model_output: string };

          expect(row.is_gold).toBe(1);
          expect(row.gold_answer).toBe(row.model_output);

          const goldJsonl = exportGoldDataset(db, { format: 'jsonl', datasetId });
          expect(goldJsonl).not.toContain(editedGold);
        } finally {
          db.close();
        }
      },
    )
      .example(['Edited gold text v1', 0])
      .withOptions({ maxRuns: 15 }),
  );

  propTest(
    're-invoking executeEvalRun with a completed existingRunId must not corrupt status to failed',
    property(
      gen.int(2, 3),
      async (rowCount, cx) => {
        cx.collect(`rows=${rowCount}`);
        const { db, datasetId, rubricId } = createSmallTestDb(rowCount);
        try {
          const pending = createPendingEvalRun(db, { datasetId, rubricId, mode: 'demo' });
          await executeEvalRun(db, { datasetId, rubricId, mode: 'demo', existingRunId: pending.runId });

          try {
            await executeEvalRun(db, { datasetId, rubricId, mode: 'demo', existingRunId: pending.runId });
          } catch {
            // Rejecting duplicate execution is acceptable, corrupting persisted status is not
          }

          const runRow = db
            .prepare(`SELECT status, passed_count, escalated_count FROM eval_runs WHERE id = ?`)
            .get(pending.runId) as { status: string; passed_count: number; escalated_count: number };

          expect(runRow.status).toBe('completed');
        } finally {
          db.close();
        }
      },
    )
      .example([2])
      .withOptions({ maxRuns: 10 }),
  );

  propTest(
    'SSE subscribeToRunStream mid-replay abort/close leaves 0 leaked listeners on the channel',
    property(
      gen.int(1, 3),
      async (abortAfterEvents, cx) => {
        cx.collect(`abortAfter=${abortAfterEvents}`);
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-studio-pbt-'));
        const dbPath = path.join(tmpDir, 'stream.db');
        const prevEnv = process.env.EVAL_STUDIO_DB_PATH;
        const g = globalThis as {
          evalStudioDb?: ReturnType<typeof createDbClient>;
          evalStudioRunChannels?: Map<
            number,
            {
              events: unknown[];
              done: boolean;
              listeners: Set<unknown>;
              closeListeners: Set<unknown>;
            }
          >;
        };
        if (g.evalStudioDb?.open) g.evalStudioDb.close();
        g.evalStudioDb = undefined;
        process.env.EVAL_STUDIO_DB_PATH = dbPath;

        const db = createDbClient(dbPath);
        try {
          const { datasetId, rubricId } = seedEnterpriseRag(db);
          const dsRes = db
            .prepare(`INSERT INTO datasets (name, description, source_type, row_count) VALUES ('sse-pbt', '', 'jsonl', 3)`)
            .run();
          const localDatasetId = Number(dsRes.lastInsertRowid);
          const rows = db
            .prepare(`SELECT external_row_id, input_text, context_text, model_output, reference_answer, metadata_json FROM dataset_rows WHERE dataset_id = ? ORDER BY id ASC LIMIT 3`)
            .all(datasetId) as Array<{
            external_row_id: string;
            input_text: string;
            context_text: string;
            model_output: string;
            reference_answer: string | null;
            metadata_json: string | null;
          }>;
          const ins = db.prepare(
            `INSERT INTO dataset_rows (dataset_id, external_row_id, input_text, context_text, model_output, reference_answer, metadata_json, is_gold, gold_answer)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)`,
          );
          rows.forEach((r, i) =>
            ins.run(localDatasetId, `SSE-${i}`, r.input_text, r.context_text, r.model_output, r.reference_answer, r.metadata_json),
          );

          const started = startEvalRunAsync(db, {
            datasetId: localDatasetId,
            rubricId,
            mode: 'demo',
            paceMs: 40,
          });

          // Wait until replay buffer has at least abortAfterEvents while run is still active
          for (let attempt = 0; attempt < 20; attempt++) {
            const ch = g.evalStudioRunChannels?.get(started.runId);
            if (ch && ch.events.length >= abortAfterEvents && !ch.done) break;
            await new Promise((r) => setTimeout(r, 5));
          }

          const ch = g.evalStudioRunChannels?.get(started.runId);
          if (ch && !ch.done) {
            // Exercise exact route.ts close-mid-replay subscriber lifecycle
            let unsub = () => {};
            let closed = false;
            const closeStream = () => {
              if (closed) return;
              closed = true;
              unsub();
            };
            let seen = 0;
            unsub = subscribeToRunStream(
              db,
              started.runId,
              () => {
                if (closed) return;
                seen++;
                if (seen >= abortAfterEvents) {
                  closeStream();
                }
              },
              closeStream,
            );
            if (closed) {
              unsub();
            }

            // Also verify throwing onEvent during replay never registers listeners
            let thrownSeen = 0;
            subscribeToRunStream(
              db,
              started.runId,
              () => {
                thrownSeen++;
                if (thrownSeen >= abortAfterEvents) {
                  throw new Error('Subscriber closed mid-replay');
                }
              },
              () => {},
            );

            // Also verify GET /api/runs/[runId]/stream abort cleanup
            const ac = new AbortController();
            const req = new Request(`http://localhost/api/runs/${started.runId}/stream`, { signal: ac.signal });
            const res = await getRunStream(req, { params: Promise.resolve({ runId: String(started.runId) }) });
            expect(res.status).toBe(200);
            ac.abort();
            await res.body?.cancel();

            expect(ch.listeners.size).toBe(0);
            expect(ch.closeListeners.size).toBe(0);
          }

          // Wait for background run to finish before closing DB
          for (let wait = 0; wait < 60; wait++) {
            const chDone = g.evalStudioRunChannels?.get(started.runId)?.done;
            if (chDone) break;
            await new Promise((r) => setTimeout(r, 15));
          }
        } finally {
          const cached = (globalThis as { evalStudioDb?: ReturnType<typeof createDbClient> }).evalStudioDb;
          if (cached?.open) cached.close();
          g.evalStudioDb = undefined;
          db.close();
          if (prevEnv === undefined) delete process.env.EVAL_STUDIO_DB_PATH;
          else process.env.EVAL_STUDIO_DB_PATH = prevEnv;
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
    )
      .example([1])
      .withOptions({ maxRuns: 5 }),
  );
});
