'use client';

import { Play, Plus, X } from '@/components/ui-primitives';
import { SelectField } from '@/components/ui-primitives';
import type { StudioInitialData, StudioView } from '@/lib/studio/types';
import { AuditExportView } from './audit-export-view';
import { BiometricVitals } from './biometric-vitals';
import { LiveRowStream } from './live-row-stream';
import { CommandPalette, DatasetIntakeModal } from './overlays';
import { PipelineGraph } from './pipeline-graph';
import { ReviewQueueView } from './review-queue-view';
import { RubricRunsView } from './rubric-runs-view';
import { StudioProvider, useStudio } from './studio-provider';

const DOCK_VIEWS: ReadonlyArray<{ id: StudioView; code: string; label: string }> = [
  { id: 'pipeline', code: '01', label: 'PIPELINE' },
  { id: 'queue', code: '02', label: 'QUEUE' },
  { id: 'rubric', code: '03', label: 'RUBRIC' },
  { id: 'audit', code: '04', label: 'AUDIT' },
];

function HudShell() {
  const { state, actions, meta } = useStudio();
  const runCode = state.activeRunId ? `RUN-${String(state.activeRunId).padStart(3, '0')}` : 'RUN-000';
  const loadedRunMode = (state.runDetail?.run.mode ?? state.mode).toUpperCase();
  const activeRunMissingFromList = state.runDetail !== null && !state.runs.some((r) => r.id === state.runDetail?.run.id);

  return (
    <div className="min-h-screen lg:h-screen lg:overflow-hidden flex flex-col">
      <header className="h-[40px] shrink-0 border-b border-border-subtle bg-void px-2.5 sm:px-3 flex items-center justify-between gap-1.5 sm:gap-2">
        <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-1 font-mono text-[11px] tracking-label">
          <h1 className="text-[12px] font-bold tracking-wide text-text-peak shrink-0">EVAL.STUDIO</h1>
          <span aria-hidden="true" className="text-text-muted shrink-0">/</span>
          {state.runs.length > 0 ? (
            <div className="hidden sm:block shrink-0 min-w-0">
              <SelectField
                aria-label="Select active evaluation run"
                title="Select active evaluation run"
                value={state.activeRunId ?? ''}
                onChange={(e) => void actions.selectRunById(Number(e.target.value))}
                wrapperClassName="min-w-0 max-w-[172px]"
                className="min-w-[120px] tabular"
              >
                {activeRunMissingFromList && state.runDetail && (
                  <option value={state.runDetail.run.id}>
                    RUN-{String(state.runDetail.run.id).padStart(3, '0')} · {loadedRunMode} · v{state.runDetail.rubric.version}
                  </option>
                )}
                {state.runs.map((r) => (
                  <option key={r.id} value={r.id}>
                    RUN-{String(r.id).padStart(3, '0')} · {r.mode.toUpperCase()} · v{r.rubricVersion}
                  </option>
                ))}
              </SelectField>
            </div>
          ) : (
            <span className="text-text-primary tabular hidden sm:inline shrink-0 whitespace-nowrap">{runCode} · {loadedRunMode}</span>
          )}
          <SelectField
            aria-label="Select active dataset"
            title="Select active dataset"
            disabled={state.isRunning}
            value={state.selectedDatasetId ?? ''}
            onChange={(e) => actions.setSelectedDatasetId(Number(e.target.value))}
            wrapperClassName="min-w-0 flex-1 max-w-[260px]"
            className="tabular"
          >
            {state.datasets.length === 0 ? (
              <option value="">0 ROWS · UNSEEDED</option>
            ) : (
              state.datasets.map((ds) => (
                <option key={ds.id} value={ds.id}>
                  {ds.name} ({ds.rowCount} ROWS)
                </option>
              ))
            )}
          </SelectField>
          <button
            type="button"
            aria-label="+ INTAKE"
            title="Import CSV/JSONL dataset or seed sample data"
            onClick={() => actions.setIntakeOpen(true)}
            className="h-[28px] px-2.5 border border-border-interactive bg-well hover:border-border-active active:bg-surface-2 rounded-ctrl font-mono text-[10px] uppercase tracking-label text-text-primary shrink-0 whitespace-nowrap inline-flex items-center gap-1.5 transition-colors"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>INTAKE</span>
          </button>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div aria-live="polite" className="sr-only">{state.liveStatusMessage}</div>
          <div role="group" aria-label="Evaluator mode" className="inline-flex border border-border-interactive bg-well rounded-ctrl p-0.5 h-[28px]">
            {(['demo', 'gemini'] as const).map((m) => (
              <button
                key={m}
                type="button"
                disabled={state.isRunning}
                aria-pressed={state.mode === m}
                title={`Use ${m.toUpperCase()} evaluator mode`}
                onClick={() => actions.setMode(m)}
                className={`px-2 font-mono text-[10px] uppercase tracking-label rounded-ctrl transition-colors disabled:opacity-45 disabled:cursor-not-allowed active:brightness-95 ${
                  state.mode === m
                    ? 'bg-surface-2 text-text-peak border border-border-active'
                    : 'border border-transparent text-text-secondary hover:text-text-primary'
                }`}
              >
                {m}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => actions.setCommandPaletteOpen(true)}
            aria-label="Open command palette"
            title="Open command palette (⌘K / Ctrl+K)"
            className="h-[28px] px-2.5 border border-border-interactive bg-well hover:border-border-active active:bg-surface-2 rounded-ctrl font-mono text-[10px] tracking-label text-text-primary hidden sm:inline-flex items-center transition-colors"
          >
            ⌘K
          </button>
          <button
            type="button"
            disabled={state.isRunning}
            title="Run evaluation on active dataset and rubric"
            onClick={() => void actions.startRun()}
            className="h-[28px] px-2.5 bg-text-peak text-void hover:bg-text-primary active:brightness-95 rounded-ctrl font-mono text-[10px] font-bold uppercase tracking-label inline-flex items-center gap-1.5 disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
          >
            <Play className="w-3.5 h-3.5" />
            <span>{state.isRunning ? 'STREAMING...' : 'RUN EVAL'}</span>
          </button>
        </div>
      </header>

      {state.errorMessage && (
        <div role="alert" className="px-3 py-1.5 border-b border-text-peak bg-surface-2 flex items-center justify-between gap-2 font-mono text-[11px] text-text-peak">
          <span>◆ {state.errorMessage}</span>
          <button
            type="button"
            onClick={actions.clearError}
            aria-label="Dismiss error"
            title="Dismiss error"
            className="h-[24px] px-2 border border-border-active hover:border-text-peak active:bg-surface-1 rounded-ctrl text-[10px] uppercase tracking-label inline-flex items-center gap-1 transition-colors"
          >
            <X className="w-3.5 h-3.5" />
            <span>DISMISS</span>
          </button>
        </div>
      )}

      <main className="flex-1 min-h-0 p-3 flex flex-col gap-3 overflow-y-auto lg:overflow-hidden">
        {state.activeView === 'pipeline' && (
          <>
            <BiometricVitals />
            <div className="flex-1 min-h-0 flex flex-col lg:flex-row gap-3">
              <LiveRowStream />
              <PipelineGraph />
            </div>
          </>
        )}
        {state.activeView === 'queue' && <ReviewQueueView />}
        {state.activeView === 'rubric' && <RubricRunsView />}
        {state.activeView === 'audit' && <AuditExportView />}
      </main>

      <nav aria-label="Studio views" className="h-[48px] shrink-0 border-t border-border-subtle bg-void px-3 flex items-center justify-center">
        <div className="inline-flex items-center gap-1 p-1 border border-border-interactive bg-well rounded-ctrl">
          {DOCK_VIEWS.map((view) => {
            const active = state.activeView === view.id;
            return (
              <button
                key={view.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => actions.setActiveView(view.id)}
                className={`h-[32px] px-3 rounded-ctrl font-mono text-[10px] tracking-wide uppercase inline-flex items-center gap-1.5 transition-colors active:brightness-95 ${
                  active
                    ? 'bg-surface-2 border border-border-active text-text-peak'
                    : 'border border-transparent text-text-secondary hover:text-text-primary'
                }`}
              >
                <span className="tabular">{active ? `[${view.code}]` : view.code}</span>
                <span>{view.label}</span>
                {view.id === 'queue' && meta.pendingReviewCount > 0 && (
                  <span className="px-1.5 py-0.5 border border-border-active bg-void rounded-ctrl text-[10px] leading-none text-text-peak tabular">
                    {meta.pendingReviewCount}
                  </span>
                )}
              </button>
            );
          })}
          <span aria-hidden="true" className="hidden md:inline-flex items-center gap-1.5 pl-2 ml-1 border-l border-border-subtle font-mono text-[10px] tracking-label text-text-muted tabular">
            <span>1–4</span><span>·</span><span>⌘K</span>
          </span>
        </div>
      </nav>

      <CommandPalette />
      <DatasetIntakeModal />
    </div>
  );
}

export function EvalStudioApp({ initialData }: { initialData: StudioInitialData }) {
  return (
    <StudioProvider initialData={initialData}>
      <HudShell />
    </StudioProvider>
  );
}
