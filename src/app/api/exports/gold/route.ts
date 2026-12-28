import { getDb } from '@/lib/db/client';
import { exportGoldDataset } from '@/lib/studio/exports';
import { handleRouteError, parsePositiveIntParam, StudioHttpError } from '@/lib/studio/http';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const rawFormat = searchParams.get('format') ?? 'jsonl';
    if (rawFormat !== 'jsonl' && rawFormat !== 'csv') {
      throw new StudioHttpError(400, 'Invalid format: expected "jsonl" or "csv"');
    }

    const rawDatasetId = searchParams.get('datasetId');
    const datasetId =
      rawDatasetId !== null && rawDatasetId.trim().length > 0
        ? parsePositiveIntParam(rawDatasetId, 'datasetId')
        : undefined;

    const db = await getDb();
    const payload = await exportGoldDataset(db, { format: rawFormat, datasetId });
    const filename = datasetId !== undefined ? `gold-dataset-${datasetId}.${rawFormat}` : `gold-dataset.${rawFormat}`;
    const contentType = rawFormat === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8';

    return new Response(payload, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
