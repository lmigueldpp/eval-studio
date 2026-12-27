import type Database from 'better-sqlite3';
import type { GeminiGenerateContentFn } from '@/lib/eval/gemini-judge';
import { createPendingEvalRun, executeEvalRun } from '@/lib/eval/runner';
import type { EvalMode, PipelineStageEvent } from '@/lib/eval/types';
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

export function startEvalRunAsync(
  db: Database.Database,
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
  if (!db.prepare(`SELECT id FROM datasets WHERE id = ?`).get(options.datasetId)) {
    throw new StudioHttpError(404, `Dataset ${options.datasetId} not found`);
  }
  if (!db.prepare(`SELECT id FROM rubrics WHERE id = ?`).get(options.rubricId)) {
    throw new StudioHttpError(404, `Rubric ${options.rubricId} not found`);
  }
  const { count } = db.prepare(`SELECT COUNT(*) AS count FROM dataset_rows WHERE dataset_id = ?`).get(options.datasetId) as { count: number };
  if (count === 0) throw new StudioHttpError(400, `Dataset ${options.datasetId} has no rows to evaluate`);

  const channels = getChannels();
  pruneFinishedChannels(channels);
  const pending = createPendingEvalRun(db, options);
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

  void Promise.resolve()
    .then(() => executeEvalRun(db, { ...options, modelName: pending.modelName, existingRunId: pending.runId, onEvent: broadcast }))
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

  return { runId: pending.runId, mode: options.mode, modelName: pending.modelName, totalRows: pending.totalRows, status: 'running' as const };
}

export function subscribeToRunStream(
  db: Database.Database,
  runId: number,
  onEvent: (event: RunStreamEvent) => void,
  onClose: () => void,
): () => void {
  const channels = getChannels();
  pruneFinishedChannels(channels);
  const channel = channels.get(runId);
  if (channel) {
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
  }

  const stored = db.prepare(
    `SELECT id, dataset_id, rubric_id, mode, model_name, status, total_rows, passed_count, escalated_count, created_at, completed_at
     FROM eval_runs WHERE id = ?`,
  ).get(runId) as {
    id: number; dataset_id: number; rubric_id: number; mode: EvalMode; model_name: string;
    status: 'running' | 'completed' | 'failed'; total_rows: number; passed_count: number;
    escalated_count: number; created_at: string; completed_at: string | null;
  } | undefined;
  if (!stored) throw new StudioHttpError(404, `Eval run ${runId} not found`);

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
    } else if (stored.status === 'running') {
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
}
