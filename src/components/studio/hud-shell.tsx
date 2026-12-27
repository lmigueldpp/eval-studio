'use client';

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
    <div className="min-h-screen lg:h-screen lg:overflow-hidden flex flex-col bg-[#050505] text-[#EDEDEF]">
      <header className="h-[42px] shrink-0 border-b border-[#1F1F23] bg-[#050505] px-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0 flex-1 font-mono text-[11px] tracking-[0.06em]">
          <h1 className="font-bold tracking-[0.09em] text-[#FFFFFF] shrink-0">EVAL.STUDIO</h1>
          <span aria-hidden="true" className="text-[#A1A1AA] shrink-0">/</span>
          {state.runs.length > 0 ? (
            <div className="relative hidden sm:inline-flex flex-nowrap items-center shrink-0">
              <select
                aria-label="Select active evaluation run"
                value={state.activeRunId ?? ''}
                onChange={(e) => void actions.selectRunById(Number(e.target.value))}
                className="appearance-none h-[26px] min-w-[148px] pl-2 pr-6 border border-[#2E2E32] bg-[#0A0A0B] hover:border-[#52525B] rounded-[2px] font-mono text-[10px] leading-none text-[#EDEDEF] tabular whitespace-nowrap"
              >
                {activeRunMissingFromList && state.runDetail && (
                  <option value={state.runDetail.run.id}>RUN-{String(state.runDetail.run.id).padStart(3, '0')} · {loadedRunMode} · v{state.runDetail.rubric.version}</option>
                )}
                {state.runs.map((r) => (
                  <option key={r.id} value={r.id}>RUN-{String(r.id).padStart(3, '0')} · {r.mode.toUpperCase()} · v{r.rubricVersion}</option>
                ))}
              </select>
              <svg aria-hidden="true" viewBox="0 0 10 6" className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 w-2.5 h-1.5 text-[#A1A1AA]" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                <path d="M1 1.25 5 4.75 9 1.25" />
              </svg>
            </div>
          ) : (
            <span className="text-[#EDEDEF] tabular hidden sm:inline shrink-0 whitespace-nowrap">{runCode} · {loadedRunMode}</span>
          )}
          <div className="relative inline-flex flex-nowrap items-center min-w-0 max-w-[280px]">
            <select
              aria-label="Select active dataset"
              disabled={state.isRunning}
              value={state.selectedDatasetId ?? ''}
              onChange={(e) => actions.setSelectedDatasetId(Number(e.target.value))}
              className="appearance-none h-[26px] w-full min-w-0 pl-2 pr-6 border border-[#2E2E32] bg-[#0A0A0B] hover:border-[#52525B] rounded-[2px] font-mono text-[10px] leading-none text-[#EDEDEF] truncate whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {state.datasets.length === 0 ? <option value="">0 ROWS · UNSEEDED</option> : state.datasets.map((ds) => <option key={ds.id} value={ds.id}>{ds.name} ({ds.rowCount} ROWS)</option>)}
            </select>
            <svg aria-hidden="true" viewBox="0 0 10 6" className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 w-2.5 h-1.5 text-[#A1A1AA]" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <path d="M1 1.25 5 4.75 9 1.25" />
            </svg>
          </div>
          <button type="button" onClick={() => actions.setIntakeOpen(true)} className="h-[26px] px-2 border border-[#2E2E32] bg-[#0A0A0B] hover:border-[#52525B] rounded-[2px] font-mono text-[10px] uppercase tracking-[0.05em] text-[#EDEDEF] shrink-0 whitespace-nowrap">+ INTAKE</button>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div aria-live="polite" className="sr-only">{state.liveStatusMessage}</div>
          <div role="group" aria-label="Evaluator mode" className="inline-flex border border-[#2E2E32] bg-[#0A0A0B] rounded-[2px] p-0.5 h-[28px]">
            {(['demo', 'gemini'] as const).map((m) => (
              <button key={m} type="button" disabled={state.isRunning} aria-pressed={state.mode === m} onClick={() => actions.setMode(m)} className={`px-2 font-mono text-[10px] uppercase tracking-[0.06em] rounded-[2px] disabled:opacity-50 disabled:cursor-not-allowed ${state.mode === m ? 'bg-[#18181B] text-[#FFFFFF] border border-[#52525B]' : 'text-[#A1A1AA] hover:text-[#EDEDEF]'}`}>{m}</button>
            ))}
          </div>
          <button type="button" onClick={() => actions.setCommandPaletteOpen(true)} aria-label="Open command palette" className="h-[28px] px-2 border border-[#2E2E32] bg-[#0A0A0B] hover:border-[#52525B] rounded-[2px] font-mono text-[10px] text-[#EDEDEF] hidden sm:inline-flex items-center">⌘K</button>
          <button type="button" disabled={state.isRunning} onClick={() => void actions.startRun()} className="h-[28px] px-3 bg-[#FFFFFF] text-[#050505] hover:bg-[#EDEDEF] rounded-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.07em] disabled:opacity-60">{state.isRunning ? 'STREAMING...' : 'RUN EVAL'}</button>
        </div>
      </header>

      {state.errorMessage && (
        <div role="alert" className="px-3 py-1.5 border-b border-[#FFFFFF] bg-[#18181B] flex items-center justify-between gap-2 font-mono text-[11px] text-[#FFFFFF]">
          <span>◆ {state.errorMessage}</span>
          <button type="button" onClick={actions.clearError} aria-label="Dismiss error" className="px-1.5 py-0.5 border border-[#52525B] rounded-[2px] text-[9px] uppercase">DISMISS</button>
        </div>
      )}

      <main className="flex-1 min-h-0 p-3 flex flex-col gap-3 overflow-y-auto lg:overflow-hidden">
        {state.activeView === 'pipeline' && (
          <>
            <BiometricVitals />
            <div className="flex-1 min-h-0 flex flex-col lg:flex-row gap-3"><LiveRowStream /><PipelineGraph /></div>
          </>
        )}
        {state.activeView === 'queue' && <ReviewQueueView />}
        {state.activeView === 'rubric' && <RubricRunsView />}
        {state.activeView === 'audit' && <AuditExportView />}
      </main>

      <nav aria-label="Studio views" className="h-[52px] shrink-0 border-t border-[#1F1F23] bg-[#050505] px-3 flex items-center justify-center">
        <div className="inline-flex items-center gap-1 p-1 border border-[#2E2E32] bg-[#0A0A0B] rounded-[2px]">
          {DOCK_VIEWS.map((view) => {
            const active = state.activeView === view.id;
            return (
              <button key={view.id} type="button" aria-current={active ? 'page' : undefined} onClick={() => actions.setActiveView(view.id)} className={`h-[30px] px-2.5 rounded-[2px] font-mono text-[10px] tracking-[0.07em] uppercase inline-flex items-center gap-1.5 transition-colors ${active ? 'bg-[#18181B] border border-[#52525B] text-[#FFFFFF]' : 'border border-transparent text-[#A1A1AA] hover:text-[#EDEDEF]'}`}>
                <span>{active ? `[${view.code}]` : view.code}</span>
                <span>{view.label}</span>
                {view.id === 'queue' && meta.pendingReviewCount > 0 && <span className="px-1 py-0.5 border border-[#52525B] bg-[#050505] rounded-[2px] text-[9px] text-[#FFFFFF] tabular">{meta.pendingReviewCount}</span>}
              </button>
            );
          })}
          <span aria-hidden="true" className="hidden md:inline-flex items-center gap-1.5 pl-2 ml-1 border-l border-[#1F1F23] font-mono text-[9px] tracking-[0.06em] text-[#A1A1AA]">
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
