import { getDb } from '@/lib/db/client';
import { handleRouteError, jsonOk, parseJsonBody } from '@/lib/studio/http';
import { submitHumanReview } from '@/lib/studio/review';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const body = await parseJsonBody(request);
    const db = await getDb();
    return jsonOk(await submitHumanReview(db, body));
  } catch (err) {
    return handleRouteError(err);
  }
}
