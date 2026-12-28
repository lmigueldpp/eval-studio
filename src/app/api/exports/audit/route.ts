import { getDb } from '@/lib/db/client';
import { exportAuditReport } from '@/lib/studio/exports';
import { handleRouteError, parsePositiveIntParam } from '@/lib/studio/http';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const rawRunId = searchParams.get('runId');
    const runId =
      rawRunId !== null && rawRunId.trim().length > 0 ? parsePositiveIntParam(rawRunId, 'runId') : undefined;

    const db = await getDb();
    const report = await exportAuditReport(db, runId);
    const filename = runId !== undefined ? `audit-report-run-${runId}.json` : 'audit-report.json';

    return new Response(JSON.stringify(report, null, 2), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
