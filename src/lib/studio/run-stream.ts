import type { EvalDb } from '@/lib/db/adapter';
import { resolveGeminiApiKey, type GeminiGenerateContentFn } from '@/lib/eval/gemini-judge';
import { createPendingEvalRun, executeEvalRun } from '@/lib/eval/runner';
import type { EvalMode, PipelineStageEvent, RoutingStatus } from '@/lib/eval/types';
import { StudioHttpError } from './http';

export type RunStreamEvent =
  | PipelineStageEvent
  | { type: 'run_error'; runId: number; error: string; timestamp: string };

interface RunStreamChannel {
  runId: number;
  events: RunStreamEvent[];
  done: boolean;
  finishedAt?: number;
  listeners: Set<(event: RunStreamEvent) => void>;
  closeListeners: Set<() => void>;
}

const MAX_FINISHED_CHANNELS = 50;
const FINISHED_CHANNEL_TTL_MS = 10 * 60 * 1000;
const DB_POLL_INTERVAL_MS = 350;
const DB_POLL_MAX_DURATION_MS = 5 * 60 * 1000;

const globalForStream = globalThis as { evalStudioRunChannels?: Map<number, RunStreamChannel> };

function getChannels(): Map<number, RunStreamChannel> {
  if (!globalForStream.evalStudioRunChannels) globalForStream.evalStudioRunChannels = new Map();
  return globalForStream.evalStudioRunChannels;
}

function pruneFinishedChannels(channels: Map<number, RunStreamChannel>): void {
  const now = Date.now();
  const finished: Array<[number, number]> = [];
  for (const [id, ch] of channels.entries()) {
    if (!ch.done || ch.finishedAt === undefined) continue;
    if (now - ch.finishedAt > FINISHED_CHANNEL_TTL_MS) channels.delete(id);
    else finished.push([id, ch.finishedAt]);
  }
  if (finished.length > MAX_FINISHED_CHANNELS) {
    finished.sort((a, b) => a[1] - b[1]);
    for (const [id] of finished.slice(0, finished.length - MAX_FINISHED_CHANNELS)) channels.delete(id);
  }
}

async function registerBackgroundTask(promise: Promise<unknown>): Promise<void> {
  if ((globalThis as Record<symbol, unknown>)[Symbol.for('__cloudflare-context__')]) {
    try {
      const { getCloudflareContext } = await import('@opennextjs/cloudflare');
      const ctx = await getCloudflareContext({ async: true });
      ctx?.ctx?.waitUntil?.(promise);
    } catch {
      // Ignore outside Workers runtime
    }
  }
}

async function assertRunInputs(
  db: EvalDb,
  datasetId: number,
  rubricId: number,
): Promise<void> {
  if (!(await db.get(`SELECT id FROM datasets WHERE id = ?`, [datasetId]))) {
    throw new StudioHttpError(404, `Dataset ${datasetId} not found`);
  }
  if (!(await db.get(`SELECT id FROM rubrics WHERE id = ?`, [rubricId]))) {
    throw new StudioHttpError(404, `Rubric ${rubricId} not found`);
  }
  const countRow = await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM dataset_rows WHERE dataset_id = ?`,
    [datasetId],
  );
  if ((countRow?.count ?? 0) === 0) {
    throw new StudioHttpError(400, `Dataset ${datasetId} has no rows to evaluate`);
  }
}

export async function startChunkedEvalRun(
  db: EvalDb,
  options: {
    datasetId: number;
    rubricId: number;
    mode: EvalMode;
    modelName?: string;
    apiKey?: string;
  },
) {
  await assertRunInputs(db, options.datasetId, options.rubricId);
  if (options.mode === 'gemini') {
    await resolveGeminiApiKey(options.apiKey);
  }
  const pending = await createPendingEvalRun(db, options);
  return {
    runId: pending.runId,
    mode: options.mode,
    modelName: pending.modelName,
    totalRows: pending.totalRows,
    status: 'running' as const,
    chunked: true as const,
  };
}

export async function startEvalRunAsync(
  db: EvalDb,
  options: {
    datasetId: number;
    rubricId: number;
    mode: EvalMode;
    modelName?: string;
    apiKey?: string;
    paceMs?: number;
    generateContent?: GeminiGenerateContentFn;
  },
) {
  await assertRunInputs(db, options.datasetId, options.rubricId);

  const channels = getChannels();
  pruneFinishedChannels(channels);
  const apiKey = options.mode === 'gemini' ? await resolveGeminiApiKey(options.apiKey) : options.apiKey;
  const pending = await createPendingEvalRun(db, options);
  const channel: RunStreamChannel = {
    runId: pending.runId, events: [], done: false, listeners: new Set(), closeListeners: new Set(),
  };
  channels.set(pending.runId, channel);

  const broadcast = (event: RunStreamEvent) => {
    channel.events.push(event);
    for (const listener of channel.listeners) {
      try { listener(event); } catch { /* Ignore closed subscriber */ }
    }
  };

  const runPromise = Promise.resolve()
    .then(() => executeEvalRun(db, { ...options, apiKey, modelName: pending.modelName, existingRunId: pending.runId, onEvent: broadcast }))
    .catch((err) => {
      broadcast({ type: 'run_error', runId: pending.runId, error: err instanceof Error ? err.message : 'Evaluation run failed', timestamp: new Date().toISOString() });
    })
    .finally(() => {
      channel.done = true;
      channel.finishedAt = Date.now();
      for (const close of channel.closeListeners) {
        try { close(); } catch { /* Ignore closed subscriber */ }
      }
      channel.listeners.clear();
      channel.closeListeners.clear();
      pruneFinishedChannels(getChannels());
    });

  await registerBackgroundTask(runPromise);

  return { runId: pending.runId, mode: options.mode, modelName: pending.modelName, totalRows: pending.totalRows, status: 'running' as const };
}

interface StoredRunRow {
  id: number;
  dataset_id: number;
  rubric_id: number;
  mode: EvalMode;
  model_name: string;
  status: 'running' | 'completed' | 'failed';
  total_rows: number;
  passed_count: number;
  escalated_count: number;
  created_at: string;
  completed_at: string | null;
}

interface PolledResultRow {
  row_id: number;
  external_row_id: string;
  deterministic_passed: number;
  judge_raw_valid: number;
  total_score: number;
  confidence: number;
  routing_status: RoutingStatus;
  created_at: string;
}

export type StreamAttachFn = (
  onEvent: (event: RunStreamEvent) => void,
  onClose: () => void,
) => () => void;

export async function prepareRunStreamSubscription(
  db: EvalDb,
  runId: number,
): Promise<StreamAttachFn> {
  const channels = getChannels();
  pruneFinishedChannels(channels);
  const channel = channels.get(runId);

  if (channel) {
    return (onEvent, onClose) => {
      let replayedCleanly = true;
      try {
        for (const event of channel.events) {
          onEvent(event);
        }
      } catch {
        replayedCleanly = false;
      }
      if (!replayedCleanly || channel.done) {
        try {
          onClose();
        } catch {
          // Ignore closed subscriber errors
        }
        return () => {};
      }
      channel.listeners.add(onEvent);
      channel.closeListeners.add(onClose);
      return () => {
        channel.listeners.delete(onEvent);
        channel.closeListeners.delete(onClose);
      };
    };
  }

  const stored = await db.get<StoredRunRow>(
    `SELECT id, dataset_id, rubric_id, mode, model_name, status, total_rows, passed_count, escalated_count, created_at, completed_at
     FROM eval_runs WHERE id = ?`,
    [runId],
  );
  if (!stored) throw new StudioHttpError(404, `Eval run ${runId} not found`);

  const isActiveRun = stored.status === 'running' || (stored.status as string) === 'pending';

  // In Cloudflare Workers (D1), a live run may be executing in another isolate without a local channel;
  // poll D1 until it completes or fails. On local SQLite, an active run without a channel is orphaned.
  if (db.dialect === 'd1' && isActiveRun) {
    return (onEvent, onClose) => {
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const emittedRowIds = new Set<number>();
      const startedAt = Date.now();

      const closeSafely = () => {
        if (stopped) return;
        stopped = true;
        if (timer !== undefined) clearTimeout(timer);
        try {
          onClose();
        } catch {
          // Ignore closed subscriber errors
        }
      };

      const emitSafely = (event: RunStreamEvent): boolean => {
        if (stopped) return false;
        try {
          onEvent(event);
          return true;
        } catch {
          closeSafely();
          return false;
        }
      };

      emitSafely({
        type: 'run_started',
        runId: stored.id,
        datasetId: stored.dataset_id,
        rubricId: stored.rubric_id,
        mode: stored.mode,
        modelName: stored.model_name,
        totalRows: stored.total_rows,
        timestamp: stored.created_at,
      });

      const pollOnce = async () => {
        if (stopped) return;
        try {
          const rows = await db.all<PolledResultRow>(
            `SELECT res.row_id, dr.external_row_id, res.deterministic_passed, res.judge_raw_valid,
                    res.total_score, res.confidence, res.routing_status, res.created_at
             FROM eval_results res
             JOIN dataset_rows dr ON dr.id = res.row_id
             WHERE res.run_id = ?
             ORDER BY res.id ASC`,
            [runId],
          );

          for (const row of rows) {
            if (stopped) return;
            if (emittedRowIds.has(row.row_id)) continue;
            emittedRowIds.add(row.row_id);
            const routedStatus =
              row.routing_status === 'auto_approved'
                ? 'passed'
                : row.routing_status === 'needs_review'
                  ? 'escalated'
                  : 'failed';
            if (
              !emitSafely({
                type: 'row_stage',
                runId,
                rowId: row.row_id,
                externalRowId: row.external_row_id,
                stage: 'routed',
                status: routedStatus,
                routingStatus: row.routing_status,
                totalScore: row.total_score,
                confidence: row.confidence,
                timestamp: row.created_at,
              })
            ) {
              return;
            }
            if (
              !emitSafely({
                type: 'row_stage',
                runId,
                rowId: row.row_id,
                externalRowId: row.external_row_id,
                stage: 'audit',
                status: 'completed',
                routingStatus: row.routing_status,
                timestamp: row.created_at,
              })
            ) {
              return;
            }
          }

          const current = await db.get<StoredRunRow>(
            `SELECT id, dataset_id, rubric_id, mode, model_name, status, total_rows, passed_count, escalated_count, created_at, completed_at
             FROM eval_runs WHERE id = ?`,
            [runId],
          );
          if (!current) {
            emitSafely({
              type: 'run_error',
              runId,
              error: `Eval run ${runId} not found`,
              timestamp: new Date().toISOString(),
            });
            closeSafely();
            return;
          }
          if (current.status === 'completed') {
            emitSafely({
              type: 'run_completed',
              runId: current.id,
              totalRows: current.total_rows,
              passedCount: current.passed_count,
              escalatedCount: current.escalated_count,
              timestamp: current.completed_at ?? current.created_at,
            });
            closeSafely();
            return;
          }
          if (current.status === 'failed') {
            emitSafely({
              type: 'run_error',
              runId: current.id,
              error: 'Evaluation run failed',
              timestamp: current.completed_at ?? current.created_at,
            });
            closeSafely();
            return;
          }
          if (Date.now() - startedAt >= DB_POLL_MAX_DURATION_MS) {
            emitSafely({
              type: 'run_error',
              runId: current.id,
              error: 'Evaluation stream timed out waiting for completion',
              timestamp: new Date().toISOString(),
            });
            closeSafely();
            return;
          }
        } catch (err) {
          emitSafely({
            type: 'run_error',
            runId,
            error: err instanceof Error ? err.message : 'Stream polling failed',
            timestamp: new Date().toISOString(),
          });
          closeSafely();
          return;
        }

        if (!stopped) {
          timer = setTimeout(() => {
            void pollOnce();
          }, DB_POLL_INTERVAL_MS);
        }
      };

      timer = setTimeout(() => {
        void pollOnce();
      }, DB_POLL_INTERVAL_MS);

      return () => {
        stopped = true;
        if (timer !== undefined) clearTimeout(timer);
      };
    };
  }

  return (onEvent, onClose) => {
    try {
      onEvent({
        type: 'run_started', runId: stored.id, datasetId: stored.dataset_id, rubricId: stored.rubric_id,
        mode: stored.mode, modelName: stored.model_name, totalRows: stored.total_rows, timestamp: stored.created_at,
      });
      if (stored.status === 'completed') {
        onEvent({
          type: 'run_completed', runId: stored.id, totalRows: stored.total_rows,
          passedCount: stored.passed_count, escalatedCount: stored.escalated_count, timestamp: stored.completed_at ?? stored.created_at,
        });
      } else if (stored.status === 'failed') {
        onEvent({ type: 'run_error', runId: stored.id, error: 'Evaluation run failed', timestamp: stored.completed_at ?? stored.created_at });
      } else if (isActiveRun) {
        onEvent({
          type: 'run_error',
          runId: stored.id,
          error: 'Evaluation run is no longer active in this server process',
          timestamp: new Date().toISOString(),
        });
      }
    } catch {
      // Ignore closed subscriber errors during DB fallback replay
    }
    try {
      onClose();
    } catch {
      // Ignore closed subscriber errors
    }
    return () => {};
  };
}

export async function subscribeToRunStream(
  db: EvalDb,
  runId: number,
  onEvent: (event: RunStreamEvent) => void,
  onClose: () => void,
): Promise<() => void> {
  const attach = await prepareRunStreamSubscription(db, runId);
  return attach(onEvent, onClose);
}
