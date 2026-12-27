import { getDb } from '@/lib/db/client';
import { handleRouteError, jsonOk, parseJsonBody } from '@/lib/studio/http';
import { submitHumanReview } from '@/lib/studio/review';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const body = await parseJsonBody(request);
    return jsonOk(submitHumanReview(getDb(), body));
  } catch (err) {
    return handleRouteError(err);
  }
}
