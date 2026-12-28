import type { BatchStatement, EvalDb } from '@/lib/db/adapter';
import { evaluateWithDemoJudge } from './demo-judge';
import { runDeterministicChecks } from './deterministic';
import {
  DEFAULT_GEMINI_MODEL,
  evaluateWithGeminiJudge,
  resolveGeminiApiKey,
  type GeminiGenerateContentFn,
} from './gemini-judge';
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

type ParsedRubric = ReturnType<typeof parseRubricRow>;

export class RunNotFoundError extends Error {
  readonly status = 404;
  readonly code = 'RUN_NOT_FOUND';

  constructor(runId: number) {
    super(`Eval run ${runId} not found`);
    this.name = 'RunNotFoundError';
  }
}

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

export interface StepEvalRunOptions {
  runId: number;
  batchSize?: number;
  apiKey?: string;
  paceMs?: number;
  generateContent?: GeminiGenerateContentFn;
  onEvent?: (event: PipelineStageEvent) => void;
}

export interface StepEvalRunResult {
  runId: number;
  status: 'running' | 'completed' | 'failed';
  completed: boolean;
  batchProcessed: number;
  processedRows: number;
  totalRows: number;
  passedCount: number;
  escalatedCount: number;
  remainingRows: number;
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

async function queryRunCounts(
  db: EvalDb,
  runId: number,
): Promise<{ passed_count: number; escalated_count: number; auto_rejected_count: number; processed_rows: number }> {
  const row = await db.get<{
    passed_count: number;
    escalated_count: number;
    auto_rejected_count: number;
    processed_rows: number;
  }>(
    `SELECT
       COUNT(*) AS processed_rows,
       COALESCE(SUM(CASE WHEN routing_status = 'auto_approved' OR human_verdict IN ('approved', 'edited') THEN 1 ELSE 0 END), 0) AS passed_count,
       COALESCE(SUM(CASE WHEN routing_status = 'needs_review' OR human_verdict IS NOT NULL THEN 1 ELSE 0 END), 0) AS escalated_count,
       COALESCE(SUM(CASE WHEN routing_status = 'auto_rejected' THEN 1 ELSE 0 END), 0) AS auto_rejected_count
     FROM eval_results
     WHERE run_id = ?`,
    [runId],
  );
  return row ?? { passed_count: 0, escalated_count: 0, auto_rejected_count: 0, processed_rows: 0 };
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

type EventEmitter = (event: PipelineStageEvent) => void;
type RowStageExtra = Partial<
  Omit<
    Extract<PipelineStageEvent, { type: 'row_stage' }>,
    'type' | 'runId' | 'rowId' | 'externalRowId' | 'stage' | 'status' | 'timestamp'
  >
>;

function clampPaceMs(paceMs?: number): number {
  if (paceMs === undefined || !Number.isFinite(paceMs)) return 0;
  return Math.min(2000, Math.max(0, Math.trunc(paceMs)));
}

function clampBatchSize(batchSize?: number): number {
  if (batchSize === undefined || !Number.isFinite(batchSize)) return 20;
  return Math.max(1, Math.min(50, Math.floor(batchSize)));
}

function createSafeEmitter(onEvent?: (event: PipelineStageEvent) => void): EventEmitter {
  return (event: PipelineStageEvent): void => {
    try {
      onEvent?.(event);
    } catch {
      // Listener errors (e.g., closed SSE stream) must never abort or fail an eval run.
    }
  };
}

function emitRowStage(
  emit: EventEmitter,
  runId: number,
  row: EvalRowInput,
  stage: Extract<PipelineStageEvent, { type: 'row_stage' }>['stage'],
  status: Extract<PipelineStageEvent, { type: 'row_stage' }>['status'],
  extra?: RowStageExtra,
): void {
  emit({
    type: 'row_stage',
    runId,
    rowId: row.id,
    externalRowId: row.externalRowId,
    stage,
    status,
    timestamp: nowIso(),
    ...extra,
  });
}

async function evaluateAndPersistRow(
  db: EvalDb,
  params: {
    runId: number;
    rec: DatasetRowRecord;
    rubric: ParsedRubric;
    mode: EvalMode;
    modelName: string;
    apiKey?: string;
    generateContent?: GeminiGenerateContentFn;
    paceMs: number;
    emit: EventEmitter;
    isAborted: () => boolean;
  },
): Promise<EvalRunRowResult | undefined> {
  if (params.isAborted()) return undefined;
  const { runId, rec, rubric, mode, modelName, apiKey, generateContent, paceMs, emit, isAborted } = params;

  const rowInput: EvalRowInput = {
    id: rec.id,
    externalRowId: rec.external_row_id,
    inputText: rec.input_text,
    contextText: rec.context_text,
    modelOutput: rec.model_output,
    referenceAnswer: rec.reference_answer,
    metadataJson: rec.metadata_json,
  };
  emitRowStage(emit, runId, rowInput, 'intake', 'completed');

  const det = runDeterministicChecks(rowInput, rubric.deterministicRules);
  emitRowStage(emit, runId, rowInput, 'deterministic', det.passed ? 'passed' : 'failed', {
    detail: det.passed ? 'All deterministic checks passed' : det.failures.map((f) => f.rule).join(', '),
  });

  const judgeCall =
    mode === 'demo'
      ? { ok: true as const, rawText: evaluateWithDemoJudge(rowInput, rubric.criteria, det) }
      : await evaluateWithGeminiJudge(rowInput, rubric.criteria, {
          apiKey,
          model: modelName,
          generateContent,
        });
  if (isAborted()) return undefined;

  const parsed = judgeCall.ok ? parseJudgeJsonString(judgeCall.rawText, rubric.criteria) : null;
  const judgeRawValid = Boolean(parsed?.ok);
  const criterionScores = parsed?.ok ? parsed.value.criterionScores : [];
  const totalScore = parsed?.ok ? parsed.value.totalScore : 0;
  const confidence = parsed?.ok ? parsed.value.confidence : 0;
  const judgeRationale = parsed ? (parsed.ok ? parsed.value.rationale : parsed.error) : judgeCall.ok ? '' : judgeCall.error;

  emitRowStage(emit, runId, rowInput, 'judge', judgeRawValid ? 'passed' : 'failed', {
    totalScore,
    confidence,
    detail: judgeRationale,
  });

  const decision = routeEvaluation({
    deterministicPassed: det.passed,
    judgeRawValid,
    totalScore,
    confidence,
    passThreshold: rubric.passThreshold,
    confidenceThreshold: rubric.confidenceThreshold,
    autoRejectHighConfidence: rubric.autoRejectHighConfidence,
  });

  emitRowStage(
    emit,
    runId,
    rowInput,
    'confidence_gate',
    det.passed && judgeRawValid && confidence >= rubric.confidenceThreshold ? 'passed' : 'escalated',
    { confidence },
  );
  emitRowStage(
    emit,
    runId,
    rowInput,
    'routed',
    decision.routingStatus === 'auto_approved' ? 'passed' : decision.routingStatus === 'needs_review' ? 'escalated' : 'failed',
    {
      routingStatus: decision.routingStatus,
      totalScore,
      confidence,
      detail: decision.reason,
    },
  );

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

  emitRowStage(emit, runId, rowInput, 'audit', 'completed', { routingStatus: decision.routingStatus });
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
}

async function runRowBatchWithConcurrency(
  db: EvalDb,
  rowRecords: readonly DatasetRowRecord[],
  options: {
    runId: number;
    rubric: ParsedRubric;
    mode: EvalMode;
    modelName: string;
    apiKey?: string;
    generateContent?: GeminiGenerateContentFn;
    paceMs: number;
    emit: EventEmitter;
  },
): Promise<EvalRunRowResult[]> {
  if (rowRecords.length === 0) return [];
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
        const rowResult = await evaluateAndPersistRow(db, {
          runId: options.runId,
          rec: rowRecords[idx]!,
          rubric: options.rubric,
          mode: options.mode,
          modelName: options.modelName,
          apiKey: options.apiKey,
          generateContent: options.generateContent,
          paceMs: options.paceMs,
          emit: options.emit,
          isAborted: () => aborted,
        });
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
  return orderedResults.filter((res): res is EvalRunRowResult => res !== undefined);
}

async function transitionRunningRunStatus(
  db: EvalDb,
  runId: number,
  targetStatus: 'completed' | 'failed',
  eventType: 'run_completed' | 'run_failed',
  payload: Record<string, unknown>,
): Promise<boolean> {
  const updateRes = await db.run(
    `UPDATE eval_runs
     SET
       status = ?,
       passed_count = (SELECT COALESCE(SUM(CASE WHEN routing_status = 'auto_approved' OR human_verdict IN ('approved', 'edited') THEN 1 ELSE 0 END), 0) FROM eval_results WHERE run_id = ?),
       escalated_count = (SELECT COALESCE(SUM(CASE WHEN routing_status = 'needs_review' OR human_verdict IS NOT NULL THEN 1 ELSE 0 END), 0) FROM eval_results WHERE run_id = ?),
       completed_at = COALESCE(completed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     WHERE id = ? AND status = 'running'`,
    [targetStatus, runId, runId, runId],
  );
  if (updateRes.changes === 0) return false;
  await db.batch([
    {
      sql: `INSERT INTO audit_events (run_id, result_id, row_id, actor_type, event_type, previous_status, new_status, payload_json)
            VALUES (?, NULL, NULL, 'system', ?, 'running', ?, ?)`,
      params: [runId, eventType, targetStatus, JSON.stringify(payload)],
    },
  ]);
  return true;
}

async function finalizeRunCompleted(
  db: EvalDb,
  runId: number,
  totalRows: number,
  counts: { passed_count: number; escalated_count: number; auto_rejected_count: number },
  emit: EventEmitter,
): Promise<void> {
  const transitioned = await transitionRunningRunStatus(db, runId, 'completed', 'run_completed', {
    totalRows,
    passedCount: counts.passed_count,
    escalatedCount: counts.escalated_count,
    autoRejectedCount: counts.auto_rejected_count,
  });
  if (!transitioned) return;

  emit({
    type: 'run_completed',
    runId,
    totalRows,
    passedCount: counts.passed_count,
    escalatedCount: counts.escalated_count,
    timestamp: nowIso(),
  });
}

async function finalizeRunFailed(db: EvalDb, runId: number, err: unknown): Promise<void> {
  const counts = await queryRunCounts(db, runId).catch(() => ({
    passed_count: 0,
    escalated_count: 0,
    auto_rejected_count: 0,
    processed_rows: 0,
  }));
  await transitionRunningRunStatus(db, runId, 'failed', 'run_failed', {
    error: err instanceof Error ? err.message : 'Run failed',
    passedCount: counts.passed_count,
    escalatedCount: counts.escalated_count,
  }).catch(() => {});
}

export async function stepEvalRun(
  db: EvalDb,
  options: StepEvalRunOptions,
): Promise<StepEvalRunResult> {
  const batchSize = clampBatchSize(options.batchSize);
  const paceMs = clampPaceMs(options.paceMs);
  const emit = createSafeEmitter(options.onEvent);

  const run = await db.get<{
    id: number;
    dataset_id: number;
    rubric_id: number;
    mode: EvalMode;
    model_name: string;
    status: 'running' | 'completed' | 'failed';
    total_rows: number;
  }>(
    `SELECT id, dataset_id, rubric_id, mode, model_name, status, total_rows
     FROM eval_runs WHERE id = ?`,
    [options.runId],
  );
  if (!run) throw new RunNotFoundError(options.runId);

  if (run.status === 'completed' || run.status === 'failed') {
    const counts = await queryRunCounts(db, run.id);
    return {
      runId: run.id,
      status: run.status,
      completed: run.status === 'completed',
      batchProcessed: 0,
      processedRows: counts.processed_rows,
      totalRows: run.total_rows,
      passedCount: counts.passed_count,
      escalatedCount: counts.escalated_count,
      remainingRows: Math.max(0, run.total_rows - counts.processed_rows),
    };
  }

  try {
    const rawRubric = await db.get(`SELECT * FROM rubrics WHERE id = ?`, [run.rubric_id]);
    if (!rawRubric) throw new Error(`Rubric ${run.rubric_id} not found`);
    const rubric = parseRubricRow(rawRubric);

    const batchRows = await db.all<DatasetRowRecord>(
      `SELECT dr.id, dr.external_row_id, dr.input_text, dr.context_text, dr.model_output, dr.reference_answer, dr.metadata_json
       FROM dataset_rows dr
       WHERE dr.dataset_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM eval_results er
           WHERE er.run_id = ? AND er.row_id = dr.id
         )
       ORDER BY dr.id ASC
       LIMIT ?`,
      [run.dataset_id, run.id, batchSize],
    );

    const apiKey = batchRows.length > 0 && run.mode === 'gemini' ? await resolveGeminiApiKey(options.apiKey) : options.apiKey;
    const batchResults = await runRowBatchWithConcurrency(db, batchRows, {
      runId: run.id,
      rubric,
      mode: run.mode,
      modelName: run.model_name,
      apiKey,
      generateContent: options.generateContent,
      paceMs,
      emit,
    });

    const counts = await queryRunCounts(db, run.id);
    if (counts.processed_rows >= run.total_rows) {
      await finalizeRunCompleted(db, run.id, run.total_rows, counts, emit);
      return {
        runId: run.id,
        status: 'completed',
        completed: true,
        batchProcessed: batchResults.length,
        processedRows: counts.processed_rows,
        totalRows: run.total_rows,
        passedCount: counts.passed_count,
        escalatedCount: counts.escalated_count,
        remainingRows: 0,
      };
    }

    await db.run(
      `UPDATE eval_runs SET passed_count = ?, escalated_count = ? WHERE id = ?`,
      [counts.passed_count, counts.escalated_count, run.id],
    );

    return {
      runId: run.id,
      status: 'running',
      completed: false,
      batchProcessed: batchResults.length,
      processedRows: counts.processed_rows,
      totalRows: run.total_rows,
      passedCount: counts.passed_count,
      escalatedCount: counts.escalated_count,
      remainingRows: Math.max(0, run.total_rows - counts.processed_rows),
    };
  } catch (err) {
    await finalizeRunFailed(db, run.id, err);
    throw err;
  }
}

export async function executeEvalRun(
  db: EvalDb,
  options: ExecuteEvalRunOptions,
): Promise<EvalRunSummary> {
  const modelName = options.modelName ?? (options.mode === 'demo' ? 'demo-evaluator-v1' : DEFAULT_GEMINI_MODEL);
  const paceMs = clampPaceMs(options.paceMs);
  const emit = createSafeEmitter(options.onEvent);

  let runId: number;
  if (options.existingRunId !== undefined) {
    const existing = await db.get<{ id: number; status: 'running' | 'completed' | 'failed' }>(
      `SELECT id, status FROM eval_runs WHERE id = ?`,
      [options.existingRunId],
    );
    if (!existing) throw new RunNotFoundError(options.existingRunId);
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

    const results = await runRowBatchWithConcurrency(db, rowRecords, {
      runId,
      rubric,
      mode: options.mode,
      modelName,
      apiKey: options.apiKey,
      generateContent: options.generateContent,
      paceMs,
      emit,
    });

    for (const res of results) {
      if (res.routingStatus === 'auto_approved') autoApprovedCount++;
      else if (res.routingStatus === 'auto_rejected') autoRejectedCount++;
      else needsReviewCount++;
    }

    const counts = await queryRunCounts(db, runId);
    await finalizeRunCompleted(db, runId, rowRecords.length, counts, emit);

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
    await finalizeRunFailed(db, runId, err);
    throw err;
  }
}
