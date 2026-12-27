import { getDb } from '@/lib/db/client';
import { handleRouteError, jsonOk, parseJsonBody } from '@/lib/studio/http';
import { createRubricVersion, listRubrics } from '@/lib/studio/queries';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    return jsonOk({ rubrics: listRubrics(getDb()) });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(request: Request) {
  try {
    const body = await parseJsonBody(request);
    const rubric = createRubricVersion(getDb(), body);
    return jsonOk({ rubric }, 201);
  } catch (err) {
    return handleRouteError(err);
  }
}
