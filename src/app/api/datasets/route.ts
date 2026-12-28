import { z } from 'zod';
import { getDb } from '@/lib/db/client';
import { seedEnterpriseRag } from '@/lib/seed/enterprise-rag';
import { handleRouteError, jsonOk, parseJsonBody } from '@/lib/studio/http';
import { createDatasetFromUpload, listDatasets } from '@/lib/studio/queries';

export const dynamic = 'force-dynamic';

const SeedActionSchema = z.object({ action: z.literal('seed') }).strict();

export async function GET() {
  try {
    const db = await getDb();
    return jsonOk({ datasets: await listDatasets(db) });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(request: Request) {
  try {
    const body = await parseJsonBody(request);
    const db = await getDb();
    if (SeedActionSchema.safeParse(body).success) {
      const seeded = await seedEnterpriseRag(db);
      return jsonOk({ seeded, datasets: await listDatasets(db) }, 200);
    }
    const dataset = await createDatasetFromUpload(db, body);
    return jsonOk({ dataset }, 201);
  } catch (err) {
    return handleRouteError(err);
  }
}
