import { z } from 'zod';
import { getDb } from '@/lib/db/client';
import { handleRouteError, jsonOk, parsePositiveIntParam, StudioHttpError } from '@/lib/studio/http';
import { listAuditEvents } from '@/lib/studio/queries';

export const dynamic = 'force-dynamic';

const ActorTypeSchema = z.enum(['system', 'judge', 'human']);

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const rawRunId = searchParams.get('runId');
    const rawActorType = searchParams.get('actorType');
    const rawEventType = searchParams.get('eventType');
    const rawExternalRowId = searchParams.get('externalRowId');
    const rawLimit = searchParams.get('limit');

    let actorType: 'system' | 'judge' | 'human' | undefined;
    if (rawActorType !== null && rawActorType.trim().length > 0) {
      const parsedActor = ActorTypeSchema.safeParse(rawActorType.trim());
      if (!parsedActor.success) {
        throw new StudioHttpError(400, 'Invalid actorType: expected system, judge, or human');
      }
      actorType = parsedActor.data;
    }

    const events = listAuditEvents(getDb(), {
      runId: rawRunId !== null && rawRunId.trim().length > 0 ? parsePositiveIntParam(rawRunId, 'runId') : undefined,
      actorType,
      eventType: rawEventType ?? undefined,
      externalRowId: rawExternalRowId ?? undefined,
      limit: rawLimit !== null && rawLimit.trim().length > 0 ? parsePositiveIntParam(rawLimit, 'limit') : undefined,
    });

    return jsonOk({ events });
  } catch (err) {
    return handleRouteError(err);
  }
}
