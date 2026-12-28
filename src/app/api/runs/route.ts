import { z } from 'zod';
import { getDb } from '@/lib/db/client';
import { resolveGeminiApiKey } from '@/lib/eval/gemini-judge';
import { handleRouteError, jsonOk, parseJsonBody } from '@/lib/studio/http';
import { listRuns } from '@/lib/studio/queries';
import { startChunkedEvalRun, startEvalRunAsync } from '@/lib/studio/run-stream';

export const dynamic = 'force-dynamic';

const StartRunSchema = z.object({
  datasetId: z.number().int().positive('datasetId must be a positive integer'),
  rubricId: z.number().int().positive('rubricId must be a positive integer'),
  mode: z.enum(['demo', 'gemini']).optional().default('demo'),
  modelName: z.string().trim().min(1).optional(),
  paceMs: z.number().int().min(0).max(2000).optional(),
  chunked: z.boolean().optional(),
});

export async function GET() {
  try {
    const db = await getDb();
    return jsonOk({ runs: await listRuns(db) });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(request: Request) {
  try {
    const body = await parseJsonBody(request);
    const parsed = StartRunSchema.parse(body);
    const db = await getDb();
    const useChunked = parsed.chunked ?? (db.dialect === 'd1' || parsed.mode === 'gemini');
    if (useChunked) {
      const run = await startChunkedEvalRun(db, parsed);
      return jsonOk({ run }, 202);
    }
    const apiKey = parsed.mode === 'gemini' ? await resolveGeminiApiKey() : undefined;
    const run = await startEvalRunAsync(db, { ...parsed, apiKey });
    return jsonOk({ run: { ...run, chunked: false } }, 202);
  } catch (err) {
    return handleRouteError(err);
  }
}
