import type Database from 'better-sqlite3';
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

export function createPendingEvalRun(
  db: Database.Database,
  options: CreatePendingEvalRunOptions,
): { runId: number; totalRows: number; modelName: string } {
  const dataset = db.prepare(`SELECT id FROM datasets WHERE id = ?`).get(options.datasetId) as { id: number } | undefined;
  if (!dataset) throw new Error(`Dataset ${options.datasetId} not found`);

  const rawRubric = db.prepare(`SELECT * FROM rubrics WHERE id = ?`).get(options.rubricId);
  if (!rawRubric) throw new Error(`Rubric ${options.rubricId} not found`);
  parseRubricRow(rawRubric);

  const countRow = db
    .prepare(`SELECT COUNT(*) AS count FROM dataset_rows WHERE dataset_id = ?`)
    .get(options.datasetId) as { count: number };
  if (countRow.count === 0) throw new Error(`Dataset ${options.datasetId} has no rows to evaluate`);

  const modelName = options.modelName ?? (options.mode === 'demo' ? 'demo-evaluator-v1' : DEFAULT_GEMINI_MODEL);
  const runId = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO eval_runs (dataset_id, rubric_id, mode, model_name, status, total_rows, passed_count, escalated_count)
         VALUES (?, ?, ?, ?, 'running', ?, 0, 0)`,
      )
      .run(options.datasetId, options.rubricId, options.mode, modelName, countRow.count);
    const createdRunId = Number(info.lastInsertRowid);
    db.prepare(
      `INSERT INTO audit_events (run_id, result_id, row_id, actor_type, event_type, previous_status, new_status, payload_json)
       VALUES (?, NULL, NULL, 'system', 'run_started', NULL, 'running', ?)`,
    ).run(
      createdRunId,
      JSON.stringify({ datasetId: options.datasetId, rubricId: options.rubricId, mode: options.mode, modelName, totalRows: countRow.count }),
    );
    return createdRunId;
  }).immediate();

  return { runId, totalRows: countRow.count, modelName };
}

function queryRunCounts(db: Database.Database, runId: number): { passed_count: number; escalated_count: number } {
  return db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN routing_status = 'auto_approved' OR human_verdict IN ('approved', 'edited') THEN 1 ELSE 0 END), 0) AS passed_count,
         COALESCE(SUM(CASE WHEN routing_status = 'needs_review' OR human_verdict IS NOT NULL THEN 1 ELSE 0 END), 0) AS escalated_count
       FROM eval_results
       WHERE run_id = ?`,
    )
    .get(runId) as { passed_count: number; escalated_count: number };
}

export function reconcileOrphanedRuns(db: Database.Database): number[] {
  return db.transaction(() => {
    const orphaned = db
      .prepare(`SELECT id FROM eval_runs WHERE status = 'running' ORDER BY id ASC`)
      .all() as Array<{ id: number }>;

    if (orphaned.length === 0) return [];

    const updateRun = db.prepare(
      `UPDATE eval_runs
       SET status = 'failed', passed_count = ?, escalated_count = ?, completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND status = 'running'`,
    );
    const insertFailAudit = db.prepare(
      `INSERT INTO audit_events (run_id, result_id, row_id, actor_type, event_type, previous_status, new_status, payload_json)
       VALUES (?, NULL, NULL, 'system', 'run_failed', 'running', 'failed', ?)`,
    );

    const reconciledIds: number[] = [];
    for (const run of orphaned) {
      const counts = queryRunCounts(db, run.id);
      const info = updateRun.run(counts.passed_count, counts.escalated_count, run.id);
      if (info.changes > 0) {
        insertFailAudit.run(
          run.id,
          JSON.stringify({
            error: 'Run interrupted before completion (reconciled on startup)',
            passedCount: counts.passed_count,
            escalatedCount: counts.escalated_count,
          }),
        );
        reconciledIds.push(run.id);
      }
    }
    return reconciledIds;
  }).immediate();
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

export async function executeEvalRun(
  db: Database.Database,
  options: ExecuteEvalRunOptions,
): Promise<EvalRunSummary> {
  const modelName = options.modelName ?? (options.mode === 'demo' ? 'demo-evaluator-v1' : DEFAULT_GEMINI_MODEL);
  const paceMs =
    options.paceMs !== undefined && Number.isFinite(options.paceMs)
      ? Math.min(2000, Math.max(0, Math.trunc(options.paceMs)))
      : 0;
  const insertAudit = db.prepare(
    `INSERT INTO audit_events (run_id, result_id, row_id, actor_type, event_type, previous_status, new_status, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertResult = db.prepare(
    `INSERT INTO eval_results (
       run_id, row_id, deterministic_passed, deterministic_failures_json,
       criterion_scores_json, total_score, confidence, judge_rationale,
       judge_raw_valid, routing_status, human_verdict, human_rationale, reviewed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
  );
  const promoteGold = db.prepare(
    `UPDATE dataset_rows
     SET is_gold = 1, gold_answer = COALESCE(gold_answer, ?), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = ? AND (is_gold = 0 OR gold_answer IS NULL)`,
  );

  const emit = (event: PipelineStageEvent): void => {
    try {
      options.onEvent?.(event);
    } catch {
      // Listener errors (e.g., closed SSE stream) must never abort or fail an eval run.
    }
  };

  let runId: number;
  if (options.existingRunId !== undefined) {
    const existing = db
      .prepare(`SELECT id, status FROM eval_runs WHERE id = ?`)
      .get(options.existingRunId) as { id: number; status: 'running' | 'completed' | 'failed' } | undefined;
    if (!existing) throw new Error(`Eval run ${options.existingRunId} not found`);
    if (existing.status !== 'running') {
      throw new Error(`Eval run ${options.existingRunId} cannot be executed because its status is "${existing.status}"`);
    }
    const existingResultCount = db
      .prepare(`SELECT COUNT(*) AS count FROM eval_results WHERE run_id = ?`)
      .get(options.existingRunId) as { count: number };
    if (existingResultCount.count > 0) {
      throw new Error(`Eval run ${options.existingRunId} already has ${existingResultCount.count} recorded results`);
    }
    runId = existing.id;
  } else {
    runId = createPendingEvalRun(db, {
      datasetId: options.datasetId,
      rubricId: options.rubricId,
      mode: options.mode,
      modelName,
    }).runId;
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
    const dataset = db.prepare(`SELECT id FROM datasets WHERE id = ?`).get(options.datasetId) as { id: number } | undefined;
    if (!dataset) throw new Error(`Dataset ${options.datasetId} not found`);

    const rawRubric = db.prepare(`SELECT * FROM rubrics WHERE id = ?`).get(options.rubricId);
    if (!rawRubric) throw new Error(`Rubric ${options.rubricId} not found`);
    const rubric = parseRubricRow(rawRubric);

    const rowRecords = db
      .prepare(
        `SELECT id, external_row_id, input_text, context_text, model_output, reference_answer, metadata_json
         FROM dataset_rows WHERE dataset_id = ? ORDER BY id ASC`,
      )
      .all(options.datasetId) as DatasetRowRecord[];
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
    for (const rec of rowRecords) {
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

      const resultId = db.transaction(() => {
        const res = insertResult.run(
          runId, rowInput.id, det.passed ? 1 : 0, JSON.stringify(det.failures),
          JSON.stringify(criterionScores), totalScore, confidence, judgeRationale,
          judgeRawValid ? 1 : 0, decision.routingStatus,
        );
        const createdResultId = Number(res.lastInsertRowid);
        if (decision.routingStatus === 'auto_approved') promoteGold.run(rowInput.modelOutput, rowInput.id);
        insertAudit.run(
          runId, createdResultId, rowInput.id, 'judge', 'row_evaluated', null, decision.routingStatus,
          JSON.stringify({ externalRowId: rowInput.externalRowId, deterministicPassed: det.passed, judgeRawValid, totalScore, confidence, reason: decision.reason }),
        );
        return createdResultId;
      })();

      emitRow(rowInput, 'audit', 'completed', { routingStatus: decision.routingStatus });
      if (paceMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, paceMs));
      }

      if (decision.routingStatus === 'auto_approved') autoApprovedCount++;
      else if (decision.routingStatus === 'auto_rejected') autoRejectedCount++;
      else needsReviewCount++;

      results.push({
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
      });
    }

    const { passed_count: passedCount, escalated_count: escalatedCount } = db.transaction(() => {
      const counts = queryRunCounts(db, runId);
      db.prepare(`UPDATE eval_runs SET status = 'completed', passed_count = ?, escalated_count = ?, completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`)
        .run(counts.passed_count, counts.escalated_count, runId);
      insertAudit.run(
        runId,
        null,
        null,
        'system',
        'run_completed',
        'running',
        'completed',
        JSON.stringify({ totalRows: rowRecords.length, passedCount: counts.passed_count, escalatedCount: counts.escalated_count, autoRejectedCount }),
      );
      return counts;
    }).immediate();

    emit({ type: 'run_completed', runId, totalRows: rowRecords.length, passedCount, escalatedCount, timestamp: nowIso() });

    return {
      runId, datasetId: options.datasetId, rubricId: options.rubricId, mode: options.mode, modelName,
      status: 'completed', totalRows: rowRecords.length, passedCount, escalatedCount,
      autoApprovedCount, autoRejectedCount, needsReviewCount, results,
    };
  } catch (err) {
    db.transaction(() => {
      const counts = queryRunCounts(db, runId);
      db.prepare(`UPDATE eval_runs SET status = 'failed', passed_count = ?, escalated_count = ?, completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`)
        .run(counts.passed_count, counts.escalated_count, runId);
      insertAudit.run(
        runId,
        null,
        null,
        'system',
        'run_failed',
        'running',
        'failed',
        JSON.stringify({ error: err instanceof Error ? err.message : 'Run failed', passedCount: counts.passed_count, escalatedCount: counts.escalated_count }),
      );
    }).immediate();
    throw err;
  }
}
