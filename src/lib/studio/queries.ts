import { z } from 'zod';
import type { EvalDb } from '@/lib/db/adapter';
import { compareRuns, computeRunMetrics, type EvalResultMetricInput } from '@/lib/eval/metrics';
import {
  DeterministicRulesConfigSchema,
  parseRubricRow,
  RubricCriterionSchema,
  type CriterionScore,
  type DeterministicFailure,
  type EvalMode,
  type HumanVerdict,
  type RoutingStatus,
} from '@/lib/eval/types';
import { MAX_DATASET_BYTES, parseDatasetInput } from '@/lib/intake/parser';
import { StudioHttpError } from './http';

const DatasetUploadSchema = z.object({
  name: z.string().trim().min(1, 'Dataset name is required'),
  description: z.string().trim().optional().default(''),
  format: z.enum(['csv', 'jsonl']),
  content: z.string().min(1, 'Dataset content is required'),
});

const RubricCreateSchema = z
  .object({
    name: z.string().trim().min(1, 'Rubric name is required'),
    criteria: z.array(RubricCriterionSchema).min(1, 'At least one criterion is required'),
    passThreshold: z.number().finite().min(0).max(1),
    confidenceThreshold: z.number().finite().min(0).max(1),
    deterministicRules: DeterministicRulesConfigSchema,
    autoRejectHighConfidence: z.boolean().optional().default(false),
  })
  .superRefine((val, ctx) => {
    const keys = new Set<string>();
    let weightSum = 0;
    for (const c of val.criteria) {
      if (keys.has(c.key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['criteria'], message: `Duplicate criterion key "${c.key}"` });
      keys.add(c.key);
      weightSum += c.weight;
    }
    if (Math.abs(weightSum - 1.0) > 0.001) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['criteria'], message: `Criterion weights must sum to 1.0 (got ${weightSum.toFixed(4)})` });
    }
  });

const DeterministicFailuresJsonSchema = z.array(
  z.object({
    rule: z.enum(['requireNonEmptyOutput', 'maxOutputChars', 'detectPiiPatterns', 'detectUnauthorizedRefund', 'checkArithmeticConsistency', 'bannedPhrases']),
    message: z.string(),
  }),
);
const CriterionScoresJsonSchema = z.array(z.object({ key: z.string(), score: z.number(), rationale: z.string() }));

interface DatasetListRow {
  id: number; name: string; description: string; source_type: 'seed' | 'csv' | 'jsonl';
  created_at: string; row_count: number; gold_count: number;
}
interface RubricRecord extends ReturnType<typeof parseRubricRow> { createdAt: string; }
interface RawRunJoinRow {
  id: number; dataset_id: number; dataset_name: string; rubric_id: number; rubric_name: string;
  rubric_version: number; pass_threshold: number; mode: EvalMode; model_name: string;
  status: 'running' | 'completed' | 'failed'; total_rows: number; passed_count: number;
  escalated_count: number; created_at: string; completed_at: string | null;
}
interface RawResultJoinRow {
  id: number; run_id: number; row_id: number; external_row_id: string; input_text: string;
  context_text: string; model_output: string; reference_answer: string | null; is_gold: number;
  gold_answer: string | null; deterministic_passed: number; deterministic_failures_json: string;
  criterion_scores_json: string; total_score: number; confidence: number; judge_rationale: string;
  judge_raw_valid: number; routing_status: RoutingStatus; human_verdict: HumanVerdict;
  human_rationale: string | null; reviewed_at: string | null; created_at: string;
}
interface RawAuditRow {
  id: number; run_id: number | null; result_id: number | null; row_id: number | null;
  external_row_id: string | null; actor_type: 'system' | 'judge' | 'human'; event_type: string;
  previous_status: string | null; new_status: string | null; payload_json: string; created_at: string;
}
interface RunResultDetail extends EvalResultMetricInput {
  id: number; runId: number; externalRowId: string; inputText: string; contextText: string;
  modelOutput: string; referenceAnswer: string | null; isGold: boolean; goldAnswer: string | null;
  deterministicFailures: DeterministicFailure[]; criterionScores: CriterionScore[];
  judgeRationale: string; humanRationale: string | null; reviewedAt: string | null; createdAt: string;
}

const RUN_JOIN_SELECT = `SELECT er.id, er.dataset_id, d.name AS dataset_name, er.rubric_id, r.name AS rubric_name,
  r.version AS rubric_version, r.pass_threshold, er.mode, er.model_name, er.status, er.total_rows,
  er.passed_count, er.escalated_count, er.created_at, er.completed_at
  FROM eval_runs er JOIN datasets d ON d.id = er.dataset_id JOIN rubrics r ON r.id = er.rubric_id`;

function parseJsonSafe<T>(raw: string, schema: z.ZodType<T>, fallback: T): T {
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : fallback;
  } catch {
    return fallback;
  }
}

function parsePayloadObject(raw: string): Record<string, unknown> {
  try {
    const decoded: unknown = JSON.parse(raw);
    return typeof decoded === 'object' && decoded !== null && !Array.isArray(decoded)
      ? (decoded as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

const mapRunRow = (row: RawRunJoinRow) => ({
  id: row.id, datasetId: row.dataset_id, datasetName: row.dataset_name,
  rubricId: row.rubric_id, rubricName: row.rubric_name, rubricVersion: row.rubric_version,
  mode: row.mode, modelName: row.model_name, status: row.status, totalRows: row.total_rows,
  passedCount: row.passed_count, escalatedCount: row.escalated_count,
  createdAt: row.created_at, completedAt: row.completed_at,
});

export async function listDatasets(db: EvalDb) {
  const rows = await db.all<DatasetListRow>(
    `SELECT d.id, d.name, d.description, d.source_type, d.created_at, COUNT(dr.id) AS row_count,
       COALESCE(SUM(CASE WHEN dr.is_gold = 1 THEN 1 ELSE 0 END), 0) AS gold_count
     FROM datasets d LEFT JOIN dataset_rows dr ON dr.dataset_id = d.id
     GROUP BY d.id ORDER BY d.id DESC`,
  );
  return rows.map((r) => ({
    id: r.id, name: r.name, description: r.description, sourceType: r.source_type,
    rowCount: r.row_count, goldCount: r.gold_count, createdAt: r.created_at,
  }));
}

export async function createDatasetFromUpload(db: EvalDb, input: unknown) {
  const parsedBody = DatasetUploadSchema.safeParse(input);
  if (!parsedBody.success) throw new StudioHttpError(400, 'Invalid dataset upload payload', parsedBody.error.issues);

  const { name, description, format, content } = parsedBody.data;
  if (new TextEncoder().encode(content).byteLength > MAX_DATASET_BYTES) {
    throw new StudioHttpError(413, 'Dataset content exceeds the 25 MB upload limit');
  }
  const parseResult = parseDatasetInput(content, format);
  if (!parseResult.ok) throw new StudioHttpError(400, 'Dataset validation failed', parseResult.errors);

  const created = await db.get<{
    id: number; name: string; description: string; source_type: 'csv' | 'jsonl'; row_count: number; created_at: string;
  }>(
    `INSERT INTO datasets (name, description, source_type, row_count) VALUES (?, ?, ?, ?)
     RETURNING id, name, description, source_type, row_count, created_at`,
    [name, description, format, parseResult.rows.length],
  );
  if (!created) throw new Error('Failed to insert dataset record');

  try {
    await db.batch([
      ...parseResult.rows.map((row) => ({
        sql: `INSERT INTO dataset_rows (dataset_id, external_row_id, input_text, context_text, model_output, reference_answer, metadata_json, is_gold, gold_answer)
              VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)`,
        params: [
          created.id,
          row.external_row_id,
          row.input_text,
          row.context_text,
          row.model_output,
          row.reference_answer ?? null,
          row.metadata ? JSON.stringify(row.metadata) : null,
        ],
      })),
      {
        sql: `INSERT INTO audit_events (run_id, result_id, row_id, actor_type, event_type, previous_status, new_status, payload_json)
              VALUES (NULL, NULL, NULL, 'system', 'dataset_uploaded', NULL, 'ready', ?)`,
        params: [JSON.stringify({ datasetId: created.id, name, format, rowCount: parseResult.rows.length })],
      },
    ]);
  } catch (err) {
    await db.run(`DELETE FROM datasets WHERE id = ?`, [created.id]).catch(() => {});
    throw err;
  }

  return {
    id: created.id, name: created.name, description: created.description,
    sourceType: created.source_type, rowCount: created.row_count, goldCount: 0, createdAt: created.created_at,
  };
}

export async function listRubrics(db: EvalDb): Promise<RubricRecord[]> {
  const rows = await db.all<Record<string, unknown> & { created_at: string }>(`SELECT * FROM rubrics ORDER BY id DESC`);
  return rows.map((row) => ({ ...parseRubricRow(row), createdAt: row.created_at }));
}

export async function createRubricVersion(db: EvalDb, input: unknown): Promise<RubricRecord> {
  const parsed = RubricCreateSchema.safeParse(input);
  if (!parsed.success) throw new StudioHttpError(400, 'Invalid rubric configuration', parsed.error.issues);
  const data = parsed.data;

  const createdRow = await db.get<Record<string, unknown> & { id: number; version: number; created_at: string }>(
    `INSERT INTO rubrics (name, version, criteria_json, pass_threshold, confidence_threshold, deterministic_rules_json, auto_reject_high_confidence)
     VALUES (?, (SELECT COALESCE(MAX(version), 0) + 1 FROM rubrics WHERE name = ?), ?, ?, ?, ?, ?)
     RETURNING *`,
    [
      data.name,
      data.name,
      JSON.stringify(data.criteria),
      data.passThreshold,
      data.confidenceThreshold,
      JSON.stringify(data.deterministicRules),
      data.autoRejectHighConfidence ? 1 : 0,
    ],
  );
  if (!createdRow) throw new Error('Failed to create rubric version');

  await db.run(
    `INSERT INTO audit_events (run_id, result_id, row_id, actor_type, event_type, previous_status, new_status, payload_json)
     VALUES (NULL, NULL, NULL, 'system', 'rubric_created', NULL, 'active', ?)`,
    [
      JSON.stringify({
        rubricId: createdRow.id,
        name: data.name,
        version: createdRow.version,
        passThreshold: data.passThreshold,
        confidenceThreshold: data.confidenceThreshold,
        autoRejectHighConfidence: data.autoRejectHighConfidence,
      }),
    ],
  );

  return { ...parseRubricRow(createdRow), createdAt: createdRow.created_at };
}

export async function listRuns(db: EvalDb) {
  const runs = await db.all<RawRunJoinRow>(`${RUN_JOIN_SELECT} ORDER BY er.id DESC`);
  const resultRows = await db.all<{
    run_id: number; row_id: number; deterministic_passed: number; judge_raw_valid: number;
    total_score: number; confidence: number; routing_status: RoutingStatus; human_verdict: HumanVerdict;
  }>(
    `SELECT run_id, row_id, deterministic_passed, judge_raw_valid, total_score, confidence, routing_status, human_verdict FROM eval_results ORDER BY id ASC`,
  );

  const byRunId = new Map<number, EvalResultMetricInput[]>();
  for (const r of resultRows) {
    const list = byRunId.get(r.run_id) ?? [];
    list.push({
      rowId: r.row_id, deterministicPassed: r.deterministic_passed === 1, judgeRawValid: r.judge_raw_valid === 1,
      totalScore: r.total_score, confidence: r.confidence, routingStatus: r.routing_status, humanVerdict: r.human_verdict,
    });
    byRunId.set(r.run_id, list);
  }
  return runs.map((run) => ({ ...mapRunRow(run), metrics: computeRunMetrics(byRunId.get(run.id) ?? [], run.pass_threshold) }));
}

export async function getRunDetail(db: EvalDb, runId: number) {
  const runRow = await db.get<RawRunJoinRow>(`${RUN_JOIN_SELECT} WHERE er.id = ?`, [runId]);
  if (!runRow) throw new StudioHttpError(404, `Eval run ${runId} not found`);

  const rawRubric = await db.get<Record<string, unknown> & { created_at: string }>(`SELECT * FROM rubrics WHERE id = ?`, [runRow.rubric_id]);
  if (!rawRubric) throw new StudioHttpError(404, `Rubric ${runRow.rubric_id} not found`);
  const rubric: RubricRecord = { ...parseRubricRow(rawRubric), createdAt: rawRubric.created_at };

  const rawResults = await db.all<RawResultJoinRow>(
    `SELECT res.id, res.run_id, res.row_id, dr.external_row_id, dr.input_text, dr.context_text, dr.model_output,
       dr.reference_answer, dr.is_gold, dr.gold_answer, res.deterministic_passed, res.deterministic_failures_json,
       res.criterion_scores_json, res.total_score, res.confidence, res.judge_rationale, res.judge_raw_valid,
       res.routing_status, res.human_verdict, res.human_rationale, res.reviewed_at, res.created_at
     FROM eval_results res JOIN dataset_rows dr ON dr.id = res.row_id WHERE res.run_id = ? ORDER BY res.id ASC`,
    [runId],
  );

  const results: RunResultDetail[] = rawResults.map((r) => ({
    id: r.id, runId: r.run_id, rowId: r.row_id, externalRowId: r.external_row_id,
    inputText: r.input_text, contextText: r.context_text, modelOutput: r.model_output,
    referenceAnswer: r.reference_answer, isGold: r.is_gold === 1, goldAnswer: r.gold_answer,
    deterministicPassed: r.deterministic_passed === 1,
    deterministicFailures: parseJsonSafe(r.deterministic_failures_json, DeterministicFailuresJsonSchema, []),
    criterionScores: parseJsonSafe(r.criterion_scores_json, CriterionScoresJsonSchema, []),
    totalScore: r.total_score, confidence: r.confidence, judgeRationale: r.judge_rationale,
    judgeRawValid: r.judge_raw_valid === 1, routingStatus: r.routing_status,
    humanVerdict: r.human_verdict, humanRationale: r.human_rationale, reviewedAt: r.reviewed_at, createdAt: r.created_at,
  }));

  return { run: mapRunRow(runRow), rubric, metrics: computeRunMetrics(results, rubric.passThreshold), results };
}

export async function getRunComparison(db: EvalDb, baselineRunId: number, candidateRunId: number) {
  const [baseline, candidate] = await Promise.all([
    getRunDetail(db, baselineRunId),
    getRunDetail(db, candidateRunId),
  ]);
  if (baseline.run.datasetId !== candidate.run.datasetId) {
    throw new StudioHttpError(
      400,
      `Cannot compare runs from different datasets (baseline dataset ${baseline.run.datasetId} vs candidate dataset ${candidate.run.datasetId})`,
    );
  }
  return {
    baseline: { ...baseline.run, rubric: baseline.rubric },
    candidate: { ...candidate.run, rubric: candidate.rubric },
    comparison: compareRuns(
      { results: baseline.results, passThreshold: baseline.rubric.passThreshold },
      { results: candidate.results, passThreshold: candidate.rubric.passThreshold },
    ),
  };
}

interface AuditEventFilters {
  runId?: number;
  actorType?: 'system' | 'judge' | 'human';
  eventType?: string;
  externalRowId?: string;
  limit?: number;
}

function buildAuditWhereClause(filters: Omit<AuditEventFilters, 'limit'>) {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (filters.runId !== undefined) { clauses.push('ae.run_id = ?'); params.push(filters.runId); }
  if (filters.actorType !== undefined) { clauses.push('ae.actor_type = ?'); params.push(filters.actorType); }
  if (filters.eventType?.trim()) { clauses.push('ae.event_type = ?'); params.push(filters.eventType.trim()); }
  if (filters.externalRowId?.trim()) { clauses.push('dr.external_row_id = ?'); params.push(filters.externalRowId.trim()); }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return { whereSql, params };
}

export async function countAuditEvents(
  db: EvalDb,
  filters: Omit<AuditEventFilters, 'limit'> = {},
): Promise<number> {
  const { whereSql, params } = buildAuditWhereClause(filters);
  const row = await db.get<{ total: number }>(
    `SELECT COUNT(*) AS total FROM audit_events ae LEFT JOIN dataset_rows dr ON dr.id = ae.row_id ${whereSql}`,
    params,
  );
  return row?.total ?? 0;
}

export async function listAuditEvents(
  db: EvalDb,
  filters: AuditEventFilters = {},
) {
  const { whereSql, params } = buildAuditWhereClause(filters);
  params.push(Math.min(500, Math.max(1, Math.trunc(filters.limit ?? 200))));
  const rows = await db.all<RawAuditRow>(
    `SELECT ae.id, ae.run_id, ae.result_id, ae.row_id, dr.external_row_id, ae.actor_type, ae.event_type,
       ae.previous_status, ae.new_status, ae.payload_json, ae.created_at
     FROM audit_events ae LEFT JOIN dataset_rows dr ON dr.id = ae.row_id ${whereSql} ORDER BY ae.id DESC LIMIT ?`,
    params,
  );

  return rows.map((r) => ({
    id: r.id, runId: r.run_id, resultId: r.result_id, rowId: r.row_id, externalRowId: r.external_row_id,
    actorType: r.actor_type, eventType: r.event_type, previousStatus: r.previous_status,
    newStatus: r.new_status, payload: parsePayloadObject(r.payload_json), createdAt: r.created_at,
  }));
}
