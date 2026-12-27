import type { EvalMode } from '@/lib/eval/types';
import type { StudioDataset, StudioRunDetail, StudioRunSummary } from './studio/types';

export class ApiClientError extends Error {
  readonly status: number;
  readonly details?: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.details = details;
  }
}

export async function apiRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (typeof init?.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch(url, { ...init, headers });
  } catch (err) {
    throw new ApiClientError(0, err instanceof Error ? err.message : 'Network request failed');
  }

  const rawText = await response.text();
  let parsed: unknown = null;
  if (rawText.length > 0) {
    try { parsed = JSON.parse(rawText); } catch { parsed = null; }
  }

  if (!response.ok) {
    const payload = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as { error?: unknown; details?: unknown })
      : null;
    const message = payload && typeof payload.error === 'string' && payload.error.trim()
      ? payload.error
      : `Request failed with HTTP ${response.status}`;
    throw new ApiClientError(response.status, message, payload?.details);
  }
  if (parsed === null) throw new ApiClientError(response.status, 'Expected JSON response body');
  return parsed as T;
}

export const fetchDatasets = () => apiRequest<{ datasets: StudioDataset[] }>('/api/datasets');

export const seedDefaultDataset = () =>
  apiRequest<{ datasets: StudioDataset[] }>('/api/datasets', {
    method: 'POST',
    body: JSON.stringify({ action: 'seed' }),
  });

export const uploadDataset = (payload: {
  name: string; description?: string; format: 'csv' | 'jsonl'; content: string;
}) => apiRequest<{ dataset: StudioDataset }>('/api/datasets', { method: 'POST', body: JSON.stringify(payload) });

export const fetchRuns = () => apiRequest<{ runs: StudioRunSummary[] }>('/api/runs');

export const fetchRunDetail = (runId: number) => apiRequest<StudioRunDetail>(`/api/runs/${runId}`);

export const startEvalRun = (payload: {
  datasetId: number; rubricId: number; mode: EvalMode; paceMs?: number;
}) =>
  apiRequest<{
    run: { runId: number; mode: EvalMode; modelName: string; totalRows: number; status: 'running' };
  }>('/api/runs', { method: 'POST', body: JSON.stringify(payload) });
