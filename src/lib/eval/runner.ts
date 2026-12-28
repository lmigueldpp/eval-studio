import type { BatchStatement, EvalDb } from '@/lib/db/adapter';
import { evaluateWithDemoJudge } from './demo-judge';
import { runDeterministicChecks } from './deterministic';
import { DEFAULT_GEMINI_MODEL, evaluateWithGeminiJudge, type GeminiGenerateContentFn } from './gemini-judge';
import { parseJudgeJsonString } from './judge-schema';
import { routeEvaluation } from './router';
import {
  parseRubricRow,
  type CriterionScore,
  type DeterministicCheckResult,
  type EvalMode,
  type EvalRowInput,
  type PipelineStageEvent,
  type RoutingStatus,
} from './types';

interface ExecuteEvalRunOptions {
  datasetId: number;
  rubricId: number;
  mode: EvalMode;
  modelName?: string;
  apiKey?: string;
  generateContent?: GeminiGenerateContentFn;
  onEvent?: (event: PipelineStageEvent) => void;
  existingRunId?: number;
  paceMs?: number;
}

interface CreatePendingEvalRunOptions {
  datasetId: number;
  rubricId: number;
  mode: EvalMode;
  modelName?: string;
}

export async function createPendingEvalRun(
  db: EvalDb,
  options: CreatePendingEvalRunOptions,
): Promise<{ runId: number; totalRows: number; modelName: string }> {
  const dataset = await db.get<{ id: number }>(`SELECT id FROM datasets WHERE id = ?`, [options.datasetId]);
  if (!dataset) throw new Error(`Dataset ${options.datasetId} not found`);

  const rawRubric = await db.get(`SELECT * FROM rubrics WHERE id = ?`, [options.rubricId]);
  if (!rawRubric) throw new Error(`Rubric ${options.rubricId} not found`);
  parseRubricRow(rawRubric);

  const countRow = await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM dataset_rows WHERE dataset_id = ?`,
    [options.datasetId],
  );
  const totalRows = countRow?.count ?? 0;
  if (totalRows === 0) throw new Error(`Dataset ${options.datasetId} has no rows to evaluate`);

  const modelName = options.modelName ?? (options.mode === 'demo' ? 'demo-evaluator-v1' : DEFAULT_GEMINI_MODEL);
  const insertedRun = await db.get<{ id: number }>(
    `INSERT INTO eval_runs (dataset_id, rubric_id, mode, model_name, status, total_rows, passed_count, escalated_count)
     VALUES (?, ?, ?, ?, 'running', ?, 0, 0)
     RETURNING id`,
    [options.datasetId, options.rubricId, options.mode, modelName, totalRows],
  );
  if (!insertedRun) throw new Error('Failed to create pending eval run');
  const runId = insertedRun.id;

  await db.batch([
    {
      sql: `INSERT INTO audit_events (run_id, result_id, row_id, actor_type, event_type, previous_status, new_status, payload_json)
            VALUES (?, NULL, NULL, 'system', 'run_started', NULL, 'running', ?)`,
      params: [
        runId,
        JSON.stringify({
          datasetId: options.datasetId,
          rubricId: options.rubricId,
          mode: options.mode,
          modelName,
          totalRows,
        }),
      ],
    },
  ]);

  return { runId, totalRows, modelName };
}

async function queryRunCounts(db: EvalDb, runId: number): Promise<{ passed_count: number; escalated_count: number }> {
  const row = await db.get<{ passed_count: number; escalated_count: number }>(
    `SELECT
       COALESCE(SUM(CASE WHEN routing_status = 'auto_approved' OR human_verdict IN ('approved', 'edited') THEN 1 ELSE 0 END), 0) AS passed_count,
       COALESCE(SUM(CASE WHEN routing_status = 'needs_review' OR human_verdict IS NOT NULL THEN 1 ELSE 0 END), 0) AS escalated_count
     FROM eval_results
     WHERE run_id = ?`,
    [runId],
  );
  return row ?? { passed_count: 0, escalated_count: 0 };
}

export async function reconcileOrphanedRuns(
  db: EvalDb,
  options?: { minAgeMs?: number },
): Promise<number[]> {
  const minAgeMs = options?.minAgeMs ?? (db.dialect === 'd1' ? 5 * 60 * 1000 : 0);
  const cutoffIso = minAgeMs > 0 ? new Date(Date.now() - minAgeMs).toISOString() : null;
  const orphaned = cutoffIso
    ? await db.all<{ id: number }>(
        `SELECT id FROM eval_runs
         WHERE status = 'running'
           AND COALESCE(
             (SELECT MAX(created_at) FROM eval_results WHERE run_id = eval_runs.id),
             created_at
           ) <= ?
         ORDER BY id ASC`,
        [cutoffIso],
      )
    : await db.all<{ id: number }>(`SELECT id FROM eval_runs WHERE status = 'running' ORDER BY id ASC`);
  if (orphaned.length === 0) return [];

  const reconciledIds: number[] = [];
  for (const run of orphaned) {
    const counts = await queryRunCounts(db, run.id);
    const updateRes = await db.run(
      `UPDATE eval_runs
       SET
         status = 'failed',
         passed_count = (SELECT COALESCE(SUM(CASE WHEN routing_status = 'auto_approved' OR human_verdict IN ('approved', 'edited') THEN 1 ELSE 0 END), 0) FROM eval_results WHERE run_id = ?),
         escalated_count = (SELECT COALESCE(SUM(CASE WHEN routing_status = 'needs_review' OR human_verdict IS NOT NULL THEN 1 ELSE 0 END), 0) FROM eval_results WHERE run_id = ?),
         completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND status = 'running'`,
      [run.id, run.id, run.id],
    );
    if (updateRes.changes > 0) {
      await db.batch([
        {
          sql: `INSERT INTO audit_events (run_id, result_id, row_id, actor_type, event_type, previous_status, new_status, payload_json)
                VALUES (?, NULL, NULL, 'system', 'run_failed', 'running', 'failed', ?)`,
          params: [
            run.id,
            JSON.stringify({
              error: 'Run interrupted before completion (reconciled on startup)',
              passedCount: counts.passed_count,
              escalatedCount: counts.escalated_count,
            }),
          ],
        },
      ]);
      reconciledIds.push(run.id);
    }
  }
  return reconciledIds;
}

interface EvalRunRowResult {
  resultId: number;
  rowId: number;
  externalRowId: string;
  deterministicPassed: boolean;
  deterministicFailures: DeterministicCheckResult['failures'];
  criterionScores: CriterionScore[];
  totalScore: number;
  confidence: number;
  judgeRationale: string;
  judgeRawValid: boolean;
  routingStatus: RoutingStatus;
}

interface EvalRunSummary {
  runId: number;
  datasetId: number;
  rubricId: number;
  mode: EvalMode;
  modelName: string;
  status: 'completed';
  totalRows: number;
  passedCount: number;
  escalatedCount: number;
  autoApprovedCount: number;
  autoRejectedCount: number;
  needsReviewCount: number;
  results: EvalRunRowResult[];
}

interface DatasetRowRecord {
  id: number;
  external_row_id: string;
  input_text: string;
  context_text: string;
  model_output: string;
  reference_answer: string | null;
  metadata_json: string | null;
}

const nowIso = () => new Date().toISOString();
const GEMINI_CONCURRENCY = 4;

export async function executeEvalRun(
  db: EvalDb,
  options: ExecuteEvalRunOptions,
): Promise<EvalRunSummary> {
  const modelName = options.modelName ?? (options.mode === 'demo' ? 'demo-evaluator-v1' : DEFAULT_GEMINI_MODEL);
  const paceMs =
    options.paceMs !== undefined && Number.isFinite(options.paceMs)
      ? Math.min(2000, Math.max(0, Math.trunc(options.paceMs)))
      : 0;

  const emit = (event: PipelineStageEvent): void => {
    try {
      options.onEvent?.(event);
    } catch {
      // Listener errors (e.g., closed SSE stream) must never abort or fail an eval run.
    }
  };

  let runId: number;
  if (options.existingRunId !== undefined) {
    const existing = await db.get<{ id: number; status: 'running' | 'completed' | 'failed' }>(
      `SELECT id, status FROM eval_runs WHERE id = ?`,
      [options.existingRunId],
    );
    if (!existing) throw new Error(`Eval run ${options.existingRunId} not found`);
    if (existing.status !== 'running') {
      throw new Error(`Eval run ${options.existingRunId} cannot be executed because its status is "${existing.status}"`);
    }
    const existingResultCount = await db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM eval_results WHERE run_id = ?`,
      [options.existingRunId],
    );
    const count = existingResultCount?.count ?? 0;
    if (count > 0) {
      throw new Error(`Eval run ${options.existingRunId} already has ${count} recorded results`);
    }
    runId = existing.id;
  } else {
    const pending = await createPendingEvalRun(db, {
      datasetId: options.datasetId,
      rubricId: options.rubricId,
      mode: options.mode,
      modelName,
    });
    runId = pending.runId;
  }

  const emitRow = (
    row: EvalRowInput,
    stage: Extract<PipelineStageEvent, { type: 'row_stage' }>['stage'],
    status: Extract<PipelineStageEvent, { type: 'row_stage' }>['status'],
    extra?: Partial<Omit<Extract<PipelineStageEvent, { type: 'row_stage' }>, 'type' | 'runId' | 'rowId' | 'externalRowId' | 'stage' | 'status' | 'timestamp'>>,
  ) => emit({ type: 'row_stage', runId, rowId: row.id, externalRowId: row.externalRowId, stage, status, timestamp: nowIso(), ...extra });

  const results: EvalRunRowResult[] = [];
  let autoApprovedCount = 0;
  let autoRejectedCount = 0;
  let needsReviewCount = 0;

  try {
    const dataset = await db.get<{ id: number }>(`SELECT id FROM datasets WHERE id = ?`, [options.datasetId]);
    if (!dataset) throw new Error(`Dataset ${options.datasetId} not found`);

    const rawRubric = await db.get(`SELECT * FROM rubrics WHERE id = ?`, [options.rubricId]);
    if (!rawRubric) throw new Error(`Rubric ${options.rubricId} not found`);
    const rubric = parseRubricRow(rawRubric);

    const rowRecords = await db.all<DatasetRowRecord>(
      `SELECT id, external_row_id, input_text, context_text, model_output, reference_answer, metadata_json
       FROM dataset_rows WHERE dataset_id = ? ORDER BY id ASC`,
      [options.datasetId],
    );
    if (rowRecords.length === 0) throw new Error(`Dataset ${options.datasetId} has no rows to evaluate`);

    emit({
      type: 'run_started',
      runId,
      datasetId: options.datasetId,
      rubricId: options.rubricId,
      mode: options.mode,
      modelName,
      totalRows: rowRecords.length,
      timestamp: nowIso(),
    });

    const evaluateSingleRow = async (
      rec: DatasetRowRecord,
      isAborted: () => boolean,
    ): Promise<EvalRunRowResult | undefined> => {
      if (isAborted()) return undefined;
      const rowInput: EvalRowInput = {
        id: rec.id,
        externalRowId: rec.external_row_id,
        inputText: rec.input_text,
        contextText: rec.context_text,
        modelOutput: rec.model_output,
        referenceAnswer: rec.reference_answer,
        metadataJson: rec.metadata_json,
      };
      emitRow(rowInput, 'intake', 'completed');

      const det = runDeterministicChecks(rowInput, rubric.deterministicRules);
      emitRow(rowInput, 'deterministic', det.passed ? 'passed' : 'failed', {
        detail: det.passed ? 'All deterministic checks passed' : det.failures.map((f) => f.rule).join(', '),
      });

      const judgeCall =
        options.mode === 'demo'
          ? { ok: true as const, rawText: evaluateWithDemoJudge(rowInput, rubric.criteria, det) }
          : await evaluateWithGeminiJudge(rowInput, rubric.criteria, {
              apiKey: options.apiKey,
              model: modelName,
              generateContent: options.generateContent,
            });
      if (isAborted()) return undefined;

      const parsed = judgeCall.ok ? parseJudgeJsonString(judgeCall.rawText, rubric.criteria) : null;
      const judgeRawValid = Boolean(parsed?.ok);
      const criterionScores = parsed?.ok ? parsed.value.criterionScores : [];
      const totalScore = parsed?.ok ? parsed.value.totalScore : 0;
      const confidence = parsed?.ok ? parsed.value.confidence : 0;
      const judgeRationale = parsed ? (parsed.ok ? parsed.value.rationale : parsed.error) : judgeCall.ok ? '' : judgeCall.error;

      emitRow(rowInput, 'judge', judgeRawValid ? 'passed' : 'failed', { totalScore, confidence, detail: judgeRationale });

      const decision = routeEvaluation({
        deterministicPassed: det.passed,
        judgeRawValid,
        totalScore,
        confidence,
        passThreshold: rubric.passThreshold,
        confidenceThreshold: rubric.confidenceThreshold,
        autoRejectHighConfidence: rubric.autoRejectHighConfidence,
      });

      emitRow(rowInput, 'confidence_gate', det.passed && judgeRawValid && confidence >= rubric.confidenceThreshold ? 'passed' : 'escalated', { confidence });
      emitRow(rowInput, 'routed', decision.routingStatus === 'auto_approved' ? 'passed' : decision.routingStatus === 'needs_review' ? 'escalated' : 'failed', {
        routingStatus: decision.routingStatus,
        totalScore,
        confidence,
        detail: decision.reason,
      });

      const rowBatch: BatchStatement[] = [
        {
          sql: `INSERT INTO eval_results (
                  run_id, row_id, deterministic_passed, deterministic_failures_json,
                  criterion_scores_json, total_score, confidence, judge_rationale,
                  judge_raw_valid, routing_status, human_verdict, human_rationale, reviewed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
          params: [
            runId,
            rowInput.id,
            det.passed ? 1 : 0,
            JSON.stringify(det.failures),
            JSON.stringify(criterionScores),
            totalScore,
            confidence,
            judgeRationale,
            judgeRawValid ? 1 : 0,
            decision.routingStatus,
          ],
        },
      ];

      if (decision.routingStatus === 'auto_approved') {
        rowBatch.push({
          sql: `UPDATE dataset_rows
                SET is_gold = 1, gold_answer = COALESCE(gold_answer, ?), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                WHERE id = ? AND (is_gold = 0 OR gold_answer IS NULL)`,
          params: [rowInput.modelOutput, rowInput.id],
        });
      }

      rowBatch.push({
        sql: `INSERT INTO audit_events (run_id, result_id, row_id, actor_type, event_type, previous_status, new_status, payload_json)
              VALUES (?, (SELECT id FROM eval_results WHERE run_id = ? AND row_id = ?), ?, 'judge', 'row_evaluated', NULL, ?, ?)`,
        params: [
          runId,
          runId,
          rowInput.id,
          rowInput.id,
          decision.routingStatus,
          JSON.stringify({
            externalRowId: rowInput.externalRowId,
            deterministicPassed: det.passed,
            judgeRawValid,
            totalScore,
            confidence,
            reason: decision.reason,
          }),
        ],
      });

      if (isAborted()) return undefined;
      await db.batch(rowBatch);
      const insertedResult = await db.get<{ id: number }>(
        `SELECT id FROM eval_results WHERE run_id = ? AND row_id = ?`,
        [runId, rowInput.id],
      );
      const resultId = insertedResult?.id ?? 0;

      emitRow(rowInput, 'audit', 'completed', { routingStatus: decision.routingStatus });
      if (paceMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, paceMs));
      }

      return {
        resultId,
        rowId: rowInput.id,
        externalRowId: rowInput.externalRowId,
        deterministicPassed: det.passed,
        deterministicFailures: det.failures,
        criterionScores,
        totalScore,
        confidence,
        judgeRationale,
        judgeRawValid,
        routingStatus: decision.routingStatus,
      };
    };

    const concurrency = options.mode === 'gemini' ? Math.min(GEMINI_CONCURRENCY, rowRecords.length) : 1;
    const orderedResults: Array<EvalRunRowResult | undefined> = new Array(rowRecords.length);
    let nextIndex = 0;
    let aborted = false;
    let firstError: unknown = null;

    const worker = async () => {
      while (!aborted) {
        const idx = nextIndex++;
        if (idx >= rowRecords.length) break;
        try {
          const rowResult = await evaluateSingleRow(rowRecords[idx]!, () => aborted);
          if (!aborted && rowResult) {
            orderedResults[idx] = rowResult;
          }
        } catch (err) {
          if (!aborted) {
            aborted = true;
            firstError = err;
          }
          break;
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (firstError !== null) throw firstError;

    for (const res of orderedResults) {
      if (!res) continue;
      if (res.routingStatus === 'auto_approved') autoApprovedCount++;
      else if (res.routingStatus === 'auto_rejected') autoRejectedCount++;
      else needsReviewCount++;
      results.push(res);
    }

    const counts = await queryRunCounts(db, runId);
    await db.batch([
      {
        sql: `UPDATE eval_runs
              SET
                status = 'completed',
                passed_count = (SELECT COALESCE(SUM(CASE WHEN routing_status = 'auto_approved' OR human_verdict IN ('approved', 'edited') THEN 1 ELSE 0 END), 0) FROM eval_results WHERE run_id = ?),
                escalated_count = (SELECT COALESCE(SUM(CASE WHEN routing_status = 'needs_review' OR human_verdict IS NOT NULL THEN 1 ELSE 0 END), 0) FROM eval_results WHERE run_id = ?),
                completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
              WHERE id = ?`,
        params: [runId, runId, runId],
      },
      {
        sql: `INSERT INTO audit_events (run_id, result_id, row_id, actor_type, event_type, previous_status, new_status, payload_json)
              VALUES (?, NULL, NULL, 'system', 'run_completed', 'running', 'completed', ?)`,
        params: [
          runId,
          JSON.stringify({
            totalRows: rowRecords.length,
            passedCount: counts.passed_count,
            escalatedCount: counts.escalated_count,
            autoRejectedCount,
          }),
        ],
      },
    ]);

    emit({
      type: 'run_completed',
      runId,
      totalRows: rowRecords.length,
      passedCount: counts.passed_count,
      escalatedCount: counts.escalated_count,
      timestamp: nowIso(),
    });

    return {
      runId,
      datasetId: options.datasetId,
      rubricId: options.rubricId,
      mode: options.mode,
      modelName,
      status: 'completed',
      totalRows: rowRecords.length,
      passedCount: counts.passed_count,
      escalatedCount: counts.escalated_count,
      autoApprovedCount,
      autoRejectedCount,
      needsReviewCount,
      results,
    };
  } catch (err) {
    const counts = await queryRunCounts(db, runId).catch(() => ({ passed_count: 0, escalated_count: 0 }));
    await db.batch([
      {
        sql: `UPDATE eval_runs
              SET
                status = 'failed',
                passed_count = (SELECT COALESCE(SUM(CASE WHEN routing_status = 'auto_approved' OR human_verdict IN ('approved', 'edited') THEN 1 ELSE 0 END), 0) FROM eval_results WHERE run_id = ?),
                escalated_count = (SELECT COALESCE(SUM(CASE WHEN routing_status = 'needs_review' OR human_verdict IS NOT NULL THEN 1 ELSE 0 END), 0) FROM eval_results WHERE run_id = ?),
                completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
              WHERE id = ?`,
        params: [runId, runId, runId],
      },
      {
        sql: `INSERT INTO audit_events (run_id, result_id, row_id, actor_type, event_type, previous_status, new_status, payload_json)
              VALUES (?, NULL, NULL, 'system', 'run_failed', 'running', 'failed', ?)`,
        params: [
          runId,
          JSON.stringify({
            error: err instanceof Error ? err.message : 'Run failed',
            passedCount: counts.passed_count,
            escalatedCount: counts.escalated_count,
          }),
        ],
      },
    ]).catch(() => {});
    throw err;
  }
}
