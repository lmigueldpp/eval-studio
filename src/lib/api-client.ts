import type { EvalMode } from '@/lib/eval/types';
import type {
  AuditFilterParams,
  CreateRubricInput,
  StudioAuditEvent,
  StudioDataset,
  StudioResultRow,
  StudioRubric,
  StudioRunComparison,
  StudioRunDetail,
  StudioRunSummary,
  SubmitReviewInput,
} from './studio/types';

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
    if ((err instanceof DOMException && err.name === 'AbortError') || init?.signal?.aborted) {
      throw err;
    }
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

export const fetchRunDetail = (runId: number, signal?: AbortSignal) =>
  apiRequest<StudioRunDetail>(`/api/runs/${runId}`, signal ? { signal } : undefined);

export interface StepEvalRunResult {
  runId: number;
  status: 'running' | 'completed' | 'failed';
  completed: boolean;
  batchProcessed: number;
  processedRows: number;
  totalRows: number;
  passedCount: number;
  escalatedCount: number;
  remainingRows: number;
}

export const startEvalRun = (payload: {
  datasetId: number; rubricId: number; mode: EvalMode; paceMs?: number; chunked?: boolean;
}) =>
  apiRequest<{
    run: {
      runId: number;
      mode: EvalMode;
      modelName: string;
      totalRows: number;
      status: 'running';
      chunked?: boolean;
    };
  }>('/api/runs', { method: 'POST', body: JSON.stringify(payload) });

export const stepEvalRun = (
  runId: number,
  options?: { batchSize?: number },
  signal?: AbortSignal,
) =>
  apiRequest<{ step: StepEvalRunResult }>(`/api/runs/${runId}/step`, {
    method: 'POST',
    body: JSON.stringify(options?.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
    ...(signal ? { signal } : {}),
  });

export const fetchRubrics = () => apiRequest<{ rubrics: StudioRubric[] }>('/api/rubrics');

export const createRubricVersion = (input: CreateRubricInput) =>
  apiRequest<{ rubric: StudioRubric }>('/api/rubrics', {
    method: 'POST',
    body: JSON.stringify(input),
  });

export const submitHumanReview = (input: SubmitReviewInput) =>
  apiRequest<{ result: StudioResultRow; metrics: StudioRunDetail['metrics'] }>('/api/reviews', {
    method: 'POST',
    body: JSON.stringify(input),
  });

export const compareEvalRuns = (baselineId: number, candidateId: number, signal?: AbortSignal) => {
  const params = new URLSearchParams({
    baselineId: String(baselineId),
    candidateId: String(candidateId),
  });
  return apiRequest<StudioRunComparison>(
    `/api/runs/compare?${params.toString()}`,
    signal ? { signal } : undefined,
  );
};

export const fetchAuditEvents = (filters: AuditFilterParams = {}, signal?: AbortSignal) => {
  const params = new URLSearchParams();
  if (filters.runId !== undefined) params.set('runId', String(filters.runId));
  if (filters.actorType) params.set('actorType', filters.actorType);
  if (filters.eventType?.trim()) params.set('eventType', filters.eventType.trim());
  if (filters.externalRowId?.trim()) params.set('externalRowId', filters.externalRowId.trim());
  if (filters.limit !== undefined) params.set('limit', String(filters.limit));
  const qs = params.toString();
  return apiRequest<{ events: StudioAuditEvent[]; total: number }>(
    qs ? `/api/audit?${qs}` : '/api/audit',
    signal ? { signal } : undefined,
  );
};

export const getGoldExportUrl = (format: 'jsonl' | 'csv', datasetId?: number): string => {
  const params = new URLSearchParams({ format });
  if (datasetId !== undefined) params.set('datasetId', String(datasetId));
  return `/api/exports/gold?${params.toString()}`;
};

export const getAuditExportUrl = (runId?: number): string => {
  if (runId === undefined) return '/api/exports/audit';
  return `/api/exports/audit?${new URLSearchParams({ runId: String(runId) }).toString()}`;
};
