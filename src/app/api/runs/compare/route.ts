import { getDb } from '@/lib/db/client';
import { handleRouteError, jsonOk, parsePositiveIntParam } from '@/lib/studio/http';
import { getRunComparison } from '@/lib/studio/queries';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const baselineId = parsePositiveIntParam(searchParams.get('baselineId'), 'baselineId');
    const candidateId = parsePositiveIntParam(searchParams.get('candidateId'), 'candidateId');
    return jsonOk(getRunComparison(getDb(), baselineId, candidateId));
  } catch (err) {
    return handleRouteError(err);
  }
}
