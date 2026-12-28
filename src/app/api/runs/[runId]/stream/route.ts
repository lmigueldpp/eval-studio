import { getDb } from '@/lib/db/client';
import { handleRouteError, parsePositiveIntParam } from '@/lib/studio/http';
import { prepareRunStreamSubscription } from '@/lib/studio/run-stream';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  try {
    const { runId: rawRunId } = await context.params;
    const runId = parsePositiveIntParam(rawRunId, 'runId');
    const db = await getDb();
    const attach = await prepareRunStreamSubscription(db, runId);
    const encoder = new TextEncoder();

    let unsubscribe = () => {};
    let closed = false;
    let cleanup = () => {};
    let pingInterval: ReturnType<typeof setInterval> | undefined;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const closeStream = () => {
          if (closed) return;
          closed = true;
          if (pingInterval !== undefined) {
            clearInterval(pingInterval);
            pingInterval = undefined;
          }
          request.signal.removeEventListener('abort', closeStream);
          unsubscribe();
          try {
            controller.close();
          } catch {
            // Stream already closed
          }
        };
        cleanup = closeStream;

        if (request.signal.aborted) {
          closeStream();
          return;
        }

        request.signal.addEventListener('abort', closeStream, { once: true });

        // Flush initial comment immediately so Cloudflare proxies send headers without buffering
        try {
          controller.enqueue(encoder.encode(': connected\n\n'));
        } catch {
          closeStream();
          return;
        }

        pingInterval = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(': ping\n\n'));
          } catch {
            closeStream();
          }
        }, 5000);

        unsubscribe = attach(
          (event) => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
            } catch {
              closeStream();
            }
          },
          closeStream,
        );

        if (closed) {
          unsubscribe();
        } else if (request.signal.aborted) {
          closeStream();
        }
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
