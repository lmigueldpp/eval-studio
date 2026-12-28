import { getDb } from '@/lib/db/client';
import { handleRouteError, jsonOk, parsePositiveIntParam } from '@/lib/studio/http';
import { getRunDetail } from '@/lib/studio/queries';

export const dynamic = 'force-dynamic';

export async function GET(
  _request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  try {
    const { runId: rawRunId } = await context.params;
    const runId = parsePositiveIntParam(rawRunId, 'runId');
    const db = await getDb();
    return jsonOk(await getRunDetail(db, runId));
  } catch (err) {
    return handleRouteError(err);
  }
}
