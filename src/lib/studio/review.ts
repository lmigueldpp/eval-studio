import { z } from 'zod';
import type { BatchStatement, EvalDb } from '@/lib/db/adapter';
import type { RoutingStatus } from '@/lib/eval/types';
import { StudioHttpError } from './http';
import { getRunDetail } from './queries';

const HumanReviewInputSchema = z.object({
  resultId: z.number().int().positive('resultId must be a positive integer'),
  verdict: z.enum(['approved', 'rejected', 'edited']),
  rationale: z.string().optional(),
  goldAnswer: z.string().optional(),
});

interface ExistingResultRow {
  id: number;
  run_id: number;
  row_id: number;
  routing_status: RoutingStatus;
  external_row_id: string;
}

export async function submitHumanReview(db: EvalDb, input: unknown) {
  const parsed = HumanReviewInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new StudioHttpError(400, 'Invalid human review payload', parsed.error.issues);
  }

  const { resultId, verdict, rationale, goldAnswer } = parsed.data;
  const trimmedGoldAnswer = goldAnswer?.trim() ?? '';
  if (verdict === 'edited' && trimmedGoldAnswer.length === 0) {
    throw new StudioHttpError(400, 'goldAnswer is required when verdict is "edited"');
  }
  const trimmedRationale = rationale?.trim() ? rationale.trim() : null;

  const existing = await db.get<ExistingResultRow>(
    `SELECT res.id, res.run_id, res.row_id, res.routing_status, dr.external_row_id
     FROM eval_results res
     JOIN dataset_rows dr ON dr.id = res.row_id
     WHERE res.id = ?`,
    [resultId],
  );

  if (!existing) {
    throw new StudioHttpError(404, `Eval result ${resultId} not found`);
  }

  const newRoutingStatus: RoutingStatus = verdict === 'rejected' ? 'human_rejected' : 'human_approved';
  const nowIso = new Date().toISOString();

  const goldUpdateStatement: BatchStatement =
    verdict === 'approved'
      ? {
          sql: `UPDATE dataset_rows
                SET is_gold = 1, gold_answer = model_output, updated_at = ?
                WHERE id = ?`,
          params: [nowIso, existing.row_id],
        }
      : verdict === 'edited'
        ? {
            sql: `UPDATE dataset_rows
                  SET is_gold = 1, gold_answer = ?, updated_at = ?
                  WHERE id = ?`,
            params: [trimmedGoldAnswer, nowIso, existing.row_id],
          }
        : {
            sql: `UPDATE dataset_rows
                  SET is_gold = 0, gold_answer = NULL, updated_at = ?
                  WHERE id = ?`,
            params: [nowIso, existing.row_id],
          };

  const eventType =
    verdict === 'approved' ? 'human_approved' : verdict === 'rejected' ? 'human_rejected' : 'human_edited_gold';

  await db.batch([
    {
      sql: `UPDATE eval_results
            SET routing_status = ?, human_verdict = ?, human_rationale = ?, reviewed_at = ?
            WHERE id = ?`,
      params: [newRoutingStatus, verdict, trimmedRationale, nowIso, resultId],
    },
    goldUpdateStatement,
    {
      sql: `UPDATE eval_runs
            SET
              passed_count = (
                SELECT COALESCE(SUM(CASE WHEN routing_status = 'auto_approved' OR human_verdict IN ('approved', 'edited') THEN 1 ELSE 0 END), 0)
                FROM eval_results
                WHERE run_id = ?
              ),
              escalated_count = (
                SELECT COALESCE(SUM(CASE WHEN routing_status = 'needs_review' OR human_verdict IS NOT NULL THEN 1 ELSE 0 END), 0)
                FROM eval_results
                WHERE run_id = ?
              )
            WHERE id = ?`,
      params: [existing.run_id, existing.run_id, existing.run_id],
    },
    {
      sql: `INSERT INTO audit_events (
              run_id, result_id, row_id, actor_type, event_type,
              previous_status, new_status, payload_json
            ) VALUES (?, ?, ?, 'human', ?, ?, ?, ?)`,
      params: [
        existing.run_id,
        resultId,
        existing.row_id,
        eventType,
        existing.routing_status,
        newRoutingStatus,
        JSON.stringify({
          externalRowId: existing.external_row_id,
          verdict,
          rationale: trimmedRationale,
          ...(verdict === 'edited' ? { goldAnswer: trimmedGoldAnswer } : {}),
        }),
      ],
    },
  ]);

  const detail = await getRunDetail(db, existing.run_id);
  const updatedResult = detail.results.find((r) => r.id === resultId);
  if (!updatedResult) {
    throw new StudioHttpError(404, `Eval result ${resultId} not found`);
  }

  return {
    result: updatedResult,
    metrics: detail.metrics,
  };
}
