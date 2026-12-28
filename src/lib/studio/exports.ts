import type { EvalDb } from '@/lib/db/adapter';
import { StudioHttpError } from './http';
import { getRunDetail, listRubrics, listRuns } from './queries';

interface GoldExportRow {
  external_row_id: string;
  input_text: string;
  context_text: string;
  gold_answer: string | null;
  model_output: string;
  reference_answer: string | null;
  metadata_json: string | null;
}

function escapeCsvCell(value: string): string {
  const safeValue = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(safeValue)) {
    return `"${safeValue.replace(/"/g, '""')}"`;
  }
  return safeValue;
}

function parseMetadataField(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const decoded: unknown = JSON.parse(raw);
    return typeof decoded === 'object' && decoded !== null && !Array.isArray(decoded)
      ? (decoded as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function exportGoldDataset(
  db: EvalDb,
  options: { format: 'jsonl' | 'csv'; datasetId?: number },
): Promise<string> {
  if (options.datasetId !== undefined) {
    const dataset = await db.get<{ id: number }>(`SELECT id FROM datasets WHERE id = ?`, [options.datasetId]);
    if (!dataset) {
      throw new StudioHttpError(404, `Dataset ${options.datasetId} not found`);
    }
  }

  const rows =
    options.datasetId !== undefined
      ? await db.all<GoldExportRow>(
          `SELECT external_row_id, input_text, context_text, gold_answer, model_output, reference_answer, metadata_json
           FROM dataset_rows
           WHERE is_gold = 1 AND dataset_id = ?
           ORDER BY id ASC`,
          [options.datasetId],
        )
      : await db.all<GoldExportRow>(
          `SELECT external_row_id, input_text, context_text, gold_answer, model_output, reference_answer, metadata_json
           FROM dataset_rows
           WHERE is_gold = 1
           ORDER BY id ASC`,
        );

  if (options.format === 'jsonl') {
    return rows
      .map((r) =>
        JSON.stringify({
          external_row_id: r.external_row_id,
          input_text: r.input_text,
          context_text: r.context_text,
          gold_answer: r.gold_answer ?? r.model_output,
          reference_answer: r.reference_answer,
          metadata: parseMetadataField(r.metadata_json),
        }),
      )
      .join('\n');
  }

  const headers = ['external_row_id', 'input_text', 'context_text', 'gold_answer', 'reference_answer', 'metadata'];
  const lines = [headers.join(',')];
  for (const r of rows) {
    const cells = [
      r.external_row_id,
      r.input_text,
      r.context_text,
      r.gold_answer ?? r.model_output,
      r.reference_answer ?? '',
      r.metadata_json ?? '',
    ];
    lines.push(cells.map(escapeCsvCell).join(','));
  }
  return lines.join('\r\n');
}

interface RawExportAuditRow {
  id: number;
  run_id: number | null;
  result_id: number | null;
  row_id: number | null;
  external_row_id: string | null;
  actor_type: 'system' | 'judge' | 'human';
  event_type: string;
  previous_status: string | null;
  new_status: string | null;
  payload_json: string;
  created_at: string;
}

async function queryAllAuditEventsAsc(db: EvalDb, runId?: number) {
  const rows =
    runId !== undefined
      ? await db.all<RawExportAuditRow>(
          `SELECT ae.id, ae.run_id, ae.result_id, ae.row_id, dr.external_row_id,
             ae.actor_type, ae.event_type, ae.previous_status, ae.new_status, ae.payload_json, ae.created_at
           FROM audit_events ae LEFT JOIN dataset_rows dr ON dr.id = ae.row_id
           WHERE ae.run_id = ? ORDER BY ae.id ASC`,
          [runId],
        )
      : await db.all<RawExportAuditRow>(
          `SELECT ae.id, ae.run_id, ae.result_id, ae.row_id, dr.external_row_id,
             ae.actor_type, ae.event_type, ae.previous_status, ae.new_status, ae.payload_json, ae.created_at
           FROM audit_events ae LEFT JOIN dataset_rows dr ON dr.id = ae.row_id
           ORDER BY ae.id ASC`,
        );

  return rows.map((r) => ({
    id: r.id,
    runId: r.run_id,
    resultId: r.result_id,
    rowId: r.row_id,
    externalRowId: r.external_row_id,
    actorType: r.actor_type,
    eventType: r.event_type,
    previousStatus: r.previous_status,
    newStatus: r.new_status,
    payload: parseMetadataField(r.payload_json) ?? {},
    createdAt: r.created_at,
  }));
}

export async function exportAuditReport(db: EvalDb, runId?: number) {
  const exportedAt = new Date().toISOString();

  if (runId !== undefined) {
    const [detail, auditEvents] = await Promise.all([
      getRunDetail(db, runId),
      queryAllAuditEventsAsc(db, runId),
    ]);
    return {
      exportedAt,
      run: detail.run,
      rubric: detail.rubric,
      metrics: detail.metrics,
      results: detail.results,
      auditEvents,
    };
  }

  const [runs, rubrics, auditEvents] = await Promise.all([
    listRuns(db),
    listRubrics(db),
    queryAllAuditEventsAsc(db),
  ]);

  return {
    exportedAt,
    runs,
    rubrics,
    auditEvents,
  };
}
