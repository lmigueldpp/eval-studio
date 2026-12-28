import { z } from 'zod';
import { getDb } from '@/lib/db/client';
import { RunNotFoundError, stepEvalRun } from '@/lib/eval/runner';
import { handleRouteError, jsonOk, parsePositiveIntParam, StudioHttpError } from '@/lib/studio/http';

export const dynamic = 'force-dynamic';

const StepRunSchema = z.object({
  batchSize: z.number().int().min(1).max(50).optional().default(20),
});

async function parseOptionalJsonBody(request: Request): Promise<unknown> {
  const raw = await request.text();
  if (raw.trim().length === 0) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new StudioHttpError(400, 'Invalid JSON request body');
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  try {
    const { runId: rawRunId } = await context.params;
    const runId = parsePositiveIntParam(rawRunId, 'runId');
    const body = await parseOptionalJsonBody(request);
    const parsed = StepRunSchema.parse(body);
    const db = await getDb();
    const step = await stepEvalRun(db, { runId, batchSize: parsed.batchSize });
    return jsonOk({ step });
  } catch (err) {
    if (err instanceof RunNotFoundError) {
      return handleRouteError(new StudioHttpError(404, err.message));
    }
    return handleRouteError(err);
  }
}
