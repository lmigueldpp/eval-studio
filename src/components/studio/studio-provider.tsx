'use client';

import { createContext, use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  apiRequest,
  createRubricVersion,
  fetchDatasets,
  fetchRubrics,
  fetchRunDetail,
  fetchRuns,
  seedDefaultDataset,
  startEvalRun,
  stepEvalRun,
  submitHumanReview,
  uploadDataset,
} from '@/lib/api-client';
import type { EvalMode, PipelineStageEvent } from '@/lib/eval/types';
import { isEditableTarget } from '@/lib/studio/formatters';
import type {
  CreateRubricInput,
  RowRangeFilter,
  RowStatusFilter,
  StudioDataset,
  StudioInitialData,
  StudioResultRow,
  StudioRubric,
  StudioRunDetail,
  StudioRunSummary,
  StudioView,
  SubmitReviewInput,
} from '@/lib/studio/types';

interface PacketSignal { seq: number; edgeId: string; externalRowId: string; tone: 'pass' | 'esc' | 'fail'; }
type RunStreamPayload = PipelineStageEvent | { type: 'run_error'; runId: number; error: string; timestamp: string };

interface StudioContextValue {
  state: {
    activeView: StudioView; datasets: StudioDataset[]; rubrics: StudioRubric[]; runs: StudioRunSummary[];
    selectedDatasetId: number | null; selectedRubricId: number | null; activeRunId: number | null;
    runDetail: StudioRunDetail | null; mode: EvalMode; selectedRowId: number | null;
    statusFilter: RowStatusFilter; rangeFilter: RowRangeFilter; streamCollapsed: boolean;
    isRunning: boolean; liveStatusMessage: string; activeStage: string | null;
    packetSignals: PacketSignal[]; auditCount: number; errorMessage: string | null;
    commandPaletteOpen: boolean; intakeOpen: boolean;
  };
  actions: {
    setActiveView: (view: StudioView) => void; setMode: (mode: EvalMode) => void;
    setSelectedDatasetId: (datasetId: number) => void; setSelectedRubricId: (rubricId: number) => void;
    selectRunById: (runId: number) => Promise<void>;
    selectRow: (rowId: number | null) => void; setStatusFilter: (filter: RowStatusFilter) => void;
    setRangeFilter: (range: RowRangeFilter) => void; toggleStreamCollapsed: () => void;
    setCommandPaletteOpen: (open: boolean) => void; setIntakeOpen: (open: boolean) => void;
    clearError: () => void; startRun: (overrideRubricId?: number) => Promise<void>; seedDataset: () => Promise<void>;
    submitDatasetUpload: (payload: { name: string; description?: string; format: 'csv' | 'jsonl'; content: string }) => Promise<StudioDataset>;
    submitReview: (input: SubmitReviewInput) => Promise<StudioResultRow>;
    createRubric: (input: CreateRubricInput, andRun?: boolean) => Promise<StudioRubric>;
  };
  meta: { activeDataset: StudioDataset | null; activeRubric: StudioRubric | null; selectedRow: StudioResultRow | null; pendingReviewCount: number; };
}

const StudioContext = createContext<StudioContextValue | null>(null);

function resolveStageEdge(ev: Extract<PipelineStageEvent, { type: 'row_stage' }>): { edgeId: string | null; tone: 'pass' | 'esc' | 'fail' } {
  const tone: 'pass' | 'esc' | 'fail' = ev.status === 'failed' ? 'fail' : ev.status === 'escalated' ? 'esc' : 'pass';
  if (ev.stage === 'intake') return { edgeId: 'intake->deterministic', tone };
  if (ev.stage === 'deterministic') return { edgeId: ev.status === 'failed' ? 'deterministic->hitl' : 'deterministic->judge', tone };
  if (ev.stage === 'judge') return { edgeId: 'judge->gate', tone };
  if (ev.stage === 'confidence_gate') return { edgeId: ev.status === 'escalated' ? 'gate->hitl' : 'gate->autopass', tone };
  if (ev.stage === 'routed') {
    return { edgeId: ev.routingStatus === 'auto_approved' ? 'autopass->gold' : ev.routingStatus === 'auto_rejected' ? 'gate->audit' : 'hitl->audit', tone: ev.routingStatus === 'auto_approved' ? 'pass' : ev.routingStatus === 'auto_rejected' ? 'fail' : 'esc' };
  }
  if (ev.stage === 'audit') {
    return {
      edgeId: ev.routingStatus === 'auto_approved' ? 'autopass->audit' : ev.routingStatus === 'auto_rejected' ? 'gate->audit' : 'hitl->audit',
      tone,
    };
  }
  return { edgeId: null, tone };
}

const POLL_INTERVAL_MS = 1200;
const RUN_SAFETY_TIMEOUT_MS = 90_000;

function isActiveRunStatus(status: string | undefined): boolean {
  return status === 'running' || status === 'pending';
}

export function StudioProvider({ initialData, children }: { initialData: StudioInitialData; children: ReactNode }) {
  const initialActiveRun =
    initialData.initialRunDetail && isActiveRunStatus(initialData.initialRunDetail.run.status)
      ? initialData.initialRunDetail.run
      : null;

  const [activeView, setActiveView] = useState<StudioView>('pipeline');
  const [datasets, setDatasets] = useState<StudioDataset[]>(initialData.datasets);
  const [rubrics, setRubrics] = useState<StudioRubric[]>(initialData.rubrics);
  const [runs, setRuns] = useState<StudioRunSummary[]>(initialData.runs);
  const [selectedDatasetId, setSelectedDatasetId] = useState<number | null>(initialData.initialRunDetail?.run.datasetId ?? initialData.datasets[0]?.id ?? null);
  const [selectedRubricId, setSelectedRubricId] = useState<number | null>(initialData.initialRunDetail?.run.rubricId ?? initialData.rubrics[0]?.id ?? null);
  const [activeRunId, setActiveRunId] = useState<number | null>(initialData.initialRunDetail?.run.id ?? initialData.runs[0]?.id ?? null);
  const [runDetail, setRunDetail] = useState<StudioRunDetail | null>(initialData.initialRunDetail);
  const [mode, setMode] = useState<EvalMode>(initialData.initialRunDetail?.run.mode ?? 'demo');
  const [selectedRowId, setSelectedRowId] = useState<number | null>(null);
  const [statusFilter, setStatusFilter] = useState<RowStatusFilter>('all');
  const [rangeFilter, setRangeFilter] = useState<RowRangeFilter>('all');
  const [streamCollapsed, setStreamCollapsed] = useState(false);
  const [isRunning, setIsRunning] = useState(Boolean(initialActiveRun));
  const [streamRunId, setStreamRunId] = useState<number | null>(initialActiveRun ? initialActiveRun.id : null);
  const [liveStatusMessage, setLiveStatusMessage] = useState(
    initialActiveRun
      ? `EVALUATING ${initialData.initialRunDetail!.results.length}/${initialActiveRun.totalRows} ROWS...`
      : initialData.initialRunDetail
        ? `RUN-${String(initialData.initialRunDetail.run.id).padStart(3, '0')} READY`
        : 'READY TO RUN EVALUATION',
  );
  const [activeStage, setActiveStage] = useState<string | null>(null);
  const [packetSignals, setPacketSignals] = useState<PacketSignal[]>([]);
  const [auditCount, setAuditCount] = useState(initialData.auditCount);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [intakeOpen, setIntakeOpen] = useState(false);

  const seqRef = useRef(0);
  const selectSeqRef = useRef(0);
  const isRunningRef = useRef(Boolean(initialActiveRun));
  const activeRunIdRef = useRef<number | null>(activeRunId);
  const streamRunIdRef = useRef<number | null>(streamRunId);
  const lastProgressAtRef = useRef<number>(Date.now());
  const chunkedRunIdRef = useRef<number | null>(null);
  const chunkedAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const keyStateRef = useRef({ commandPaletteOpen, intakeOpen });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      chunkedAbortRef.current?.abort();
    };
  }, []);

  useLayoutEffect(() => {
    keyStateRef.current = { commandPaletteOpen, intakeOpen };
  }, [commandPaletteOpen, intakeOpen]);

  useLayoutEffect(() => {
    activeRunIdRef.current = activeRunId;
  }, [activeRunId]);

  useLayoutEffect(() => {
    streamRunIdRef.current = streamRunId;
  }, [streamRunId]);

  const fetchAuthoritativeAuditTotal = useCallback(async (): Promise<number | null> => {
    const res = await apiRequest<{ events: unknown[]; total?: number }>('/api/audit?limit=1');
    return typeof res.total === 'number' ? res.total : null;
  }, []);

  const syncAfterRun = useCallback(async (targetRunId: number) => {
    try {
      const [detail, runsRes, datasetsRes, auditTotal] = await Promise.all([
        fetchRunDetail(targetRunId),
        fetchRuns(),
        fetchDatasets(),
        fetchAuthoritativeAuditTotal(),
      ]);
      setRuns(runsRes.runs);
      setDatasets(datasetsRes.datasets);
      if (auditTotal !== null) setAuditCount(auditTotal);
      if (activeRunIdRef.current === targetRunId) {
        setRunDetail(detail);
        setActiveRunId(detail.run.id);
        setSelectedRowId((prev) => (prev !== null && detail.results.some((r) => r.rowId === prev) ? prev : null));
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to refresh run telemetry');
    }
  }, [fetchAuthoritativeAuditTotal]);

  useEffect(() => {
    if (streamRunId === null) return;
    let disposed = false;
    let errorRetries = 0;
    let sseHealthy = true;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let safetyTimer: ReturnType<typeof setTimeout> | undefined;
    let pollAbort: AbortController | null = null;
    let lastPolledCount = -1;
    let lastPolledStatus = '';
    let es: EventSource | null = null;
    const isChunkedRun = chunkedRunIdRef.current === streamRunId;
    lastProgressAtRef.current = Date.now();

    const stopTracking = (clearStage: boolean) => {
      if (disposed) return;
      disposed = true;
      if (pollTimer !== undefined) {
        clearTimeout(pollTimer);
        pollTimer = undefined;
      }
      if (safetyTimer !== undefined) {
        clearTimeout(safetyTimer);
        safetyTimer = undefined;
      }
      pollAbort?.abort();
      pollAbort = null;
      es?.close();
      es = null;
      isRunningRef.current = false;
      setIsRunning(false);
      setStreamRunId(null);
      streamRunIdRef.current = null;
      if (clearStage && activeRunIdRef.current === streamRunId) {
        setActiveStage(null);
      }
    };

    const scheduleSafetyCheck = () => {
      if (disposed) return;
      if (safetyTimer !== undefined) clearTimeout(safetyTimer);
      const elapsed = Date.now() - lastProgressAtRef.current;
      const remaining = Math.max(1000, RUN_SAFETY_TIMEOUT_MS - elapsed);
      safetyTimer = setTimeout(() => {
        if (disposed) return;
        if (Date.now() - lastProgressAtRef.current < RUN_SAFETY_TIMEOUT_MS) {
          scheduleSafetyCheck();
          return;
        }
        const viewingStreamRun = activeRunIdRef.current === streamRunId;
        if (chunkedRunIdRef.current === streamRunId) {
          chunkedAbortRef.current?.abort();
          chunkedRunIdRef.current = null;
        }
        stopTracking(true);
        setErrorMessage(`RUN-${String(streamRunId).padStart(3, '0')} timed out waiting for completion after 90s of inactivity.`);
        if (viewingStreamRun) {
          setLiveStatusMessage(`RUN-${String(streamRunId).padStart(3, '0')} TIMED OUT`);
        }
        void fetchRunDetail(streamRunId)
          .then((detail) => {
            if (activeRunIdRef.current === streamRunId) {
              setRunDetail(detail);
            }
          })
          .catch(() => {});
      }, remaining);
    };

    scheduleSafetyCheck();

    if (isChunkedRun) {
      return () => {
        disposed = true;
        if (safetyTimer !== undefined) clearTimeout(safetyTimer);
      };
    }

    const schedulePoll = (delayMs = POLL_INTERVAL_MS) => {
      if (disposed) return;
      if (pollTimer !== undefined) clearTimeout(pollTimer);
      pollTimer = setTimeout(() => {
        void pollOnce();
      }, delayMs);
    };

    const pollOnce = async () => {
      if (disposed) return;
      pollAbort?.abort();
      const controller = new AbortController();
      pollAbort = controller;
      try {
        const detail = await fetchRunDetail(streamRunId, controller.signal);
        if (disposed || controller.signal.aborted) return;

        const viewingStreamRun = activeRunIdRef.current === streamRunId;
        const rowCountChanged = detail.results.length !== lastPolledCount;
        const statusChanged = detail.run.status !== lastPolledStatus;
        if (rowCountChanged || statusChanged) {
          lastProgressAtRef.current = Date.now();
        }
        lastPolledCount = detail.results.length;
        lastPolledStatus = detail.run.status;

        if (viewingStreamRun && (rowCountChanged || statusChanged)) {
          setRunDetail(detail);
          setSelectedRowId((prev) => (prev !== null && detail.results.some((r) => r.rowId === prev) ? prev : null));
          if (isActiveRunStatus(detail.run.status) && (!sseHealthy || detail.results.length > 0)) {
            setLiveStatusMessage(`EVALUATING ${detail.results.length}/${detail.run.totalRows} ROWS...`);
          }
        }

        if (detail.run.status === 'completed') {
          stopTracking(true);
          if (viewingStreamRun) {
            setLiveStatusMessage(`RUN-${String(detail.run.id).padStart(3, '0')} COMPLETE · ${detail.run.passedCount}/${detail.run.totalRows} PASS · ${detail.run.escalatedCount} ESC`);
          }
          void syncAfterRun(streamRunId);
          return;
        }

        if (detail.run.status === 'failed') {
          stopTracking(true);
          setErrorMessage(`Evaluation run RUN-${String(detail.run.id).padStart(3, '0')} failed`);
          if (viewingStreamRun) {
            setLiveStatusMessage(`RUN-${String(detail.run.id).padStart(3, '0')} FAILED`);
          }
          void syncAfterRun(streamRunId);
          return;
        }
      } catch (err) {
        if (disposed || (err instanceof DOMException && err.name === 'AbortError')) return;
        // Tolerate transient poll errors and keep retrying until terminal status or inactivity timeout
      }
      schedulePoll(POLL_INTERVAL_MS);
    };

    schedulePoll(POLL_INTERVAL_MS);

    es = new EventSource(`/api/runs/${streamRunId}/stream`, { withCredentials: true });
    es.onopen = () => {
      errorRetries = 0;
      sseHealthy = true;
    };
    es.onmessage = (msg) => {
      if (disposed) return;
      errorRetries = 0;
      sseHealthy = true;
      let parsed: RunStreamPayload;
      try { parsed = JSON.parse(msg.data) as RunStreamPayload; } catch { return; }
      const viewingStreamRun = activeRunIdRef.current === streamRunId;
      if (parsed.type === 'run_started') {
        lastProgressAtRef.current = Date.now();
        if (viewingStreamRun) {
          setLiveStatusMessage(`RUN-${String(parsed.runId).padStart(3, '0')} STREAMING ${parsed.totalRows} ROWS`);
        }
      } else if (parsed.type === 'row_stage') {
        lastProgressAtRef.current = Date.now();
        if (parsed.stage === 'audit') setAuditCount((c) => c + 1);
        if (!viewingStreamRun) return;
        setActiveStage(parsed.stage);
        if (parsed.stage === 'audit') {
          setLiveStatusMessage(`${parsed.externalRowId} SETTLED (${parsed.routingStatus ?? parsed.status})`);
        }
        const resolved = resolveStageEdge(parsed);
        if (resolved.edgeId) {
          const seq = ++seqRef.current;
          setPacketSignals((prev) => [...prev.slice(-28), { seq, edgeId: resolved.edgeId as string, externalRowId: parsed.externalRowId, tone: resolved.tone }]);
        }
      } else if (parsed.type === 'run_completed') {
        stopTracking(true);
        if (viewingStreamRun) {
          setLiveStatusMessage(`RUN-${String(parsed.runId).padStart(3, '0')} COMPLETE · ${parsed.passedCount}/${parsed.totalRows} PASS · ${parsed.escalatedCount} ESC`);
        }
        void syncAfterRun(parsed.runId);
      } else if (parsed.type === 'run_error') {
        stopTracking(true);
        setErrorMessage(parsed.error);
        if (viewingStreamRun) {
          setLiveStatusMessage(`RUN-${String(parsed.runId).padStart(3, '0')} FAILED`);
        }
        void syncAfterRun(parsed.runId);
      }
    };
    es.onerror = () => {
      if (disposed || !es) return;
      if (es.readyState === EventSource.CONNECTING && errorRetries < 2) {
        errorRetries += 1;
        return;
      }
      // Keep tracking active; close broken SSE and rely on the 1200ms poller until terminal status.
      sseHealthy = false;
      es.close();
      es = null;
      schedulePoll(200);
    };
    return () => {
      disposed = true;
      if (pollTimer !== undefined) clearTimeout(pollTimer);
      if (safetyTimer !== undefined) clearTimeout(safetyTimer);
      pollAbort?.abort();
      es?.close();
    };
  }, [streamRunId, syncAfterRun]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault(); setCommandPaletteOpen((open) => !open); setIntakeOpen(false); return;
      }
      if (event.key === 'Escape') {
        if (keyStateRef.current.commandPaletteOpen) setCommandPaletteOpen(false);
        else if (keyStateRef.current.intakeOpen) setIntakeOpen(false);
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || keyStateRef.current.commandPaletteOpen || keyStateRef.current.intakeOpen || isEditableTarget(event.target)) return;
      const viewMap: Record<string, StudioView> = { '1': 'pipeline', '2': 'queue', '3': 'rubric', '4': 'audit' };
      const targetView = viewMap[event.key];
      if (targetView) setActiveView(targetView);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const selectRunById = useCallback(async (runId: number) => {
    const seq = ++selectSeqRef.current;
    const previousActiveRunId = activeRunIdRef.current;
    activeRunIdRef.current = runId;
    setErrorMessage(null);
    if (runId !== streamRunIdRef.current) {
      setActiveStage(null);
      setPacketSignals([]);
    }
    try {
      const detail = await fetchRunDetail(runId);
      if (seq !== selectSeqRef.current) return;
      activeRunIdRef.current = detail.run.id;
      setRunDetail(detail);
      setActiveRunId(detail.run.id);
      setSelectedRowId(null);
      setRangeFilter('all');
      setLiveStatusMessage(`RUN-${String(detail.run.id).padStart(3, '0')} LOADED`);
    } catch (err) {
      if (seq !== selectSeqRef.current) return;
      activeRunIdRef.current = previousActiveRunId;
      setErrorMessage(err instanceof Error ? err.message : 'Unable to load evaluation run');
    }
  }, []);

  const selectRow = useCallback((rowId: number | null) => setSelectedRowId((prev) => (prev === rowId ? null : rowId)), []);
  const toggleStreamCollapsed = useCallback(() => setStreamCollapsed((prev) => !prev), []);
  const clearError = useCallback(() => setErrorMessage(null), []);

  const startRun = useCallback(async (overrideRubricId?: number) => {
    if (isRunningRef.current) return;
    const datasetId = selectedDatasetId ?? datasets[0]?.id;
    const rubricId = overrideRubricId ?? selectedRubricId ?? rubrics[0]?.id;
    if (!datasetId || !rubricId) { setErrorMessage('Select or seed a dataset and rubric before running an evaluation.'); return; }
    isRunningRef.current = true;
    selectSeqRef.current += 1;
    setErrorMessage(null);
    setIsRunning(true);
    setLiveStatusMessage(`STARTING ${mode.toUpperCase()} RUN...`);
    try {
      const { run } = await startEvalRun({ datasetId, rubricId, mode, paceMs: mode === 'demo' ? 85 : 0 });
      const datasetObj = datasets.find((d) => d.id === datasetId);
      const rubricObj = rubrics.find((r) => r.id === rubricId);
      activeRunIdRef.current = run.runId;
      streamRunIdRef.current = run.runId;
      setActiveStage(null);
      setPacketSignals([]);
      setSelectedRowId(null);
      setActiveRunId(run.runId);
      if (rubricObj) {
        setRunDetail({
          run: {
            id: run.runId,
            datasetId,
            datasetName: datasetObj?.name ?? 'Dataset',
            rubricId,
            rubricName: rubricObj.name,
            rubricVersion: rubricObj.version,
            mode: run.mode,
            modelName: run.modelName,
            status: run.status,
            totalRows: run.totalRows,
            passedCount: 0,
            escalatedCount: 0,
            createdAt: new Date().toISOString(),
            completedAt: null,
          },
          rubric: rubricObj,
          metrics: {
            totalRows: run.totalRows,
            passedCount: 0,
            passRate: 0,
            pendingReviewCount: 0,
            escalatedCount: 0,
            escalationRate: 0,
            autoApprovedCount: 0,
            autoRejectedCount: 0,
            humanApprovedCount: 0,
            humanRejectedCount: 0,
            reviewedCount: 0,
            agreementCount: 0,
            agreementRate: null,
            overrideCount: 0,
            overrideRate: null,
            averageScore: 0,
            averageConfidence: 0,
          },
          results: [],
        });
      } else {
        setRunDetail(null);
      }

      if (run.chunked) {
        chunkedRunIdRef.current = run.runId;
        lastProgressAtRef.current = Date.now();
        setStreamRunId(run.runId);
        const controller = new AbortController();
        chunkedAbortRef.current?.abort();
        chunkedAbortRef.current = controller;

        try {
          while (
            mountedRef.current &&
            !controller.signal.aborted &&
            streamRunIdRef.current === run.runId
          ) {
            lastProgressAtRef.current = Date.now();
            const { step } = await stepEvalRun(run.runId, { batchSize: 20 }, controller.signal);
            lastProgressAtRef.current = Date.now();

            if (!mountedRef.current || controller.signal.aborted) return;

            if (activeRunIdRef.current === run.runId) {
              try {
                const detail = await fetchRunDetail(run.runId, controller.signal);
                if (mountedRef.current && !controller.signal.aborted && activeRunIdRef.current === run.runId) {
                  setRunDetail(detail);
                  setSelectedRowId((prev) => (prev !== null && detail.results.some((r) => r.rowId === prev) ? prev : null));
                }
              } catch (detailErr) {
                if (detailErr instanceof DOMException && detailErr.name === 'AbortError') return;
              }
            }

            if (step.status === 'completed' || step.status === 'failed' || step.completed) {
              if (step.status === 'failed') {
                setErrorMessage(`Evaluation run RUN-${String(run.runId).padStart(3, '0')} failed`);
                if (activeRunIdRef.current === run.runId) {
                  setLiveStatusMessage(`RUN-${String(run.runId).padStart(3, '0')} FAILED`);
                }
              } else if (activeRunIdRef.current === run.runId) {
                setLiveStatusMessage(
                  `RUN-${String(run.runId).padStart(3, '0')} COMPLETE · ${step.passedCount}/${step.totalRows} PASS · ${step.escalatedCount} ESC`,
                );
              }
              await syncAfterRun(run.runId);
              break;
            }

            if (activeRunIdRef.current === run.runId) {
              setLiveStatusMessage(`EVALUATING ${step.processedRows}/${step.totalRows} ROWS...`);
            }
          }
        } catch (stepErr) {
          if (stepErr instanceof DOMException && stepErr.name === 'AbortError') return;
          await syncAfterRun(run.runId);
          setErrorMessage(stepErr instanceof Error ? stepErr.message : 'Evaluation step failed');
          if (activeRunIdRef.current === run.runId) {
            setLiveStatusMessage(`RUN-${String(run.runId).padStart(3, '0')} FAILED`);
          }
        } finally {
          if (chunkedAbortRef.current === controller) chunkedAbortRef.current = null;
          if (chunkedRunIdRef.current === run.runId) chunkedRunIdRef.current = null;
          if (mountedRef.current) {
            isRunningRef.current = false;
            setIsRunning(false);
            setStreamRunId(null);
            streamRunIdRef.current = null;
            setActiveStage(null);
          }
        }
        return;
      }

      chunkedRunIdRef.current = null;
      lastProgressAtRef.current = Date.now();
      setStreamRunId(run.runId);
    } catch (err) {
      isRunningRef.current = false;
      setIsRunning(false);
      setActiveStage(null);
      setLiveStatusMessage('RUN FAILED TO START');
      setErrorMessage(err instanceof Error ? err.message : 'Failed to start evaluation run');
    }
  }, [datasets, mode, rubrics, selectedDatasetId, selectedRubricId, syncAfterRun]);

  const seedDataset = useCallback(async () => {
    setErrorMessage(null);
    try {
      const [{ datasets: nextDatasets }, rubricsRes, runsRes, auditTotal] = await Promise.all([
        seedDefaultDataset(),
        fetchRubrics(),
        fetchRuns(),
        fetchAuthoritativeAuditTotal(),
      ]);
      setDatasets(nextDatasets);
      setRubrics(rubricsRes.rubrics);
      setRuns(runsRes.runs);
      if (auditTotal !== null) setAuditCount(auditTotal);
      if (nextDatasets[0]) setSelectedDatasetId(nextDatasets[0].id);
      if (rubricsRes.rubrics[0]) setSelectedRubricId((prev) => prev ?? rubricsRes.rubrics[0]?.id ?? null);
      setLiveStatusMessage('18-ROW ENTERPRISE DATASET READY');
    } catch (err) { setErrorMessage(err instanceof Error ? err.message : 'Failed to seed dataset'); }
  }, [fetchAuthoritativeAuditTotal]);

  const submitDatasetUpload = useCallback(async (payload: { name: string; description?: string; format: 'csv' | 'jsonl'; content: string }) => {
    const { dataset } = await uploadDataset(payload);
    const [{ datasets: nextDatasets }, auditTotal] = await Promise.all([
      fetchDatasets(),
      fetchAuthoritativeAuditTotal(),
    ]);
    setDatasets(nextDatasets);
    setSelectedDatasetId(dataset.id);
    if (auditTotal !== null) setAuditCount(auditTotal);
    else setAuditCount((c) => c + 1);
    setLiveStatusMessage(`DATASET "${dataset.name.toUpperCase()}" (${dataset.rowCount} ROWS) READY`);
    return dataset;
  }, [fetchAuthoritativeAuditTotal]);

  const submitReview = useCallback(async (input: SubmitReviewInput) => {
    setErrorMessage(null);
    try {
      const res = await submitHumanReview(input);
      await syncAfterRun(res.result.runId);
      setLiveStatusMessage(`${res.result.externalRowId} REVIEWED (${res.result.routingStatus.toUpperCase()})`);
      return res.result;
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to submit human review');
      throw err;
    }
  }, [syncAfterRun]);

  const createRubric = useCallback(async (input: CreateRubricInput, andRun = false) => {
    setErrorMessage(null);
    const { rubric } = await createRubricVersion(input);
    const [{ rubrics: nextRubrics }, auditTotal] = await Promise.all([
      fetchRubrics(),
      fetchAuthoritativeAuditTotal(),
    ]);
    setRubrics(nextRubrics);
    setSelectedRubricId(rubric.id);
    if (auditTotal !== null) setAuditCount(auditTotal);
    else setAuditCount((c) => c + 1);
    setLiveStatusMessage(`RUBRIC ${rubric.name.toUpperCase()} V${rubric.version} SAVED`);
    if (andRun) {
      setActiveView('pipeline');
      await startRun(rubric.id);
    }
    return rubric;
  }, [fetchAuthoritativeAuditTotal, startRun]);

  const state = useMemo(() => ({
    activeView, datasets, rubrics, runs, selectedDatasetId, selectedRubricId, activeRunId, runDetail, mode, selectedRowId, statusFilter, rangeFilter, streamCollapsed, isRunning, liveStatusMessage, activeStage, packetSignals, auditCount, errorMessage, commandPaletteOpen, intakeOpen,
  }), [activeView, datasets, rubrics, runs, selectedDatasetId, selectedRubricId, activeRunId, runDetail, mode, selectedRowId, statusFilter, rangeFilter, streamCollapsed, isRunning, liveStatusMessage, activeStage, packetSignals, auditCount, errorMessage, commandPaletteOpen, intakeOpen]);

  const actions = useMemo(() => ({
    setActiveView, setMode, setSelectedDatasetId, setSelectedRubricId, selectRunById, selectRow, setStatusFilter, setRangeFilter, toggleStreamCollapsed, setCommandPaletteOpen, setIntakeOpen, clearError, startRun, seedDataset, submitDatasetUpload, submitReview, createRubric,
  }), [selectRunById, selectRow, toggleStreamCollapsed, clearError, startRun, seedDataset, submitDatasetUpload, submitReview, createRubric]);

  const meta = useMemo(() => ({
    activeDataset: datasets.find((d) => d.id === selectedDatasetId) ?? datasets[0] ?? null,
    activeRubric: rubrics.find((r) => r.id === selectedRubricId) ?? rubrics[0] ?? null,
    selectedRow: selectedRowId !== null ? (runDetail?.results.find((r) => r.rowId === selectedRowId) ?? null) : null,
    pendingReviewCount: runDetail?.metrics.pendingReviewCount ?? 0,
  }), [datasets, rubrics, runDetail, selectedDatasetId, selectedRowId, selectedRubricId]);

  const value = useMemo<StudioContextValue>(() => ({ state, actions, meta }), [state, actions, meta]);
  return <StudioContext value={value}>{children}</StudioContext>;
}

export function useStudio(): StudioContextValue {
  const ctx = use(StudioContext);
  if (!ctx) throw new Error('useStudio must be used inside <StudioProvider>');
  return ctx;
}
