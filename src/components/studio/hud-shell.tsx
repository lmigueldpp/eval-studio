'use client';

import type { StudioInitialData, StudioView } from '@/lib/studio/types';
import { BiometricVitals } from './biometric-vitals';
import { LiveRowStream } from './live-row-stream';
import { CommandPalette, DatasetIntakeModal } from './overlays';
import { PipelineGraph } from './pipeline-graph';
import { StudioProvider, useStudio } from './studio-provider';

const DOCK_VIEWS: ReadonlyArray<{ id: StudioView; code: string; label: string }> = [
  { id: 'pipeline', code: '01', label: 'PIPELINE' },
  { id: 'queue', code: '02', label: 'QUEUE' },
  { id: 'rubric', code: '03', label: 'RUBRIC' },
  { id: 'audit', code: '04', label: 'AUDIT' },
];

function SecondaryTelemetrySummary() {
  const { state, actions, meta } = useStudio();
  const metrics = state.runDetail?.metrics;
  const escalatedRows = state.runDetail?.results.filter((r) => r.routingStatus === 'needs_review') ?? [];

  if (state.activeView === 'queue') {
    return (
      <section aria-label="HITL queue telemetry summary" className="flex-1 min-h-0 border border-[#1F1F23] bg-[#111113] rounded-[2px] p-4 flex flex-col gap-3 overflow-y-auto studio-scroll">
        <div className="flex items-center justify-between border-b border-[#1F1F23] pb-2.5">
          <div>
            <h2 className="font-mono text-[11px] font-semibold tracking-[0.08em] uppercase text-[#FFFFFF]">02 // HITL REVIEW QUEUE TELEMETRY</h2>
            <p className="mt-1 text-[12px] text-[#A1A1AA]">Pending escalations awaiting human verdict (interactive triage lands in Milestone 3C).</p>
          </div>
          <span className="px-2 py-1 border border-[#2E2E32] bg-[#0A0A0B] rounded-[2px] font-mono text-[11px] text-[#FFFFFF] tabular">{meta.pendingReviewCount} PENDING</span>
        </div>
        {escalatedRows.length === 0 ? (
          <div className="p-6 border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] font-mono text-[11px] text-[#A1A1AA] text-center">NO PENDING ESCALATIONS IN ACTIVE RUN</div>
        ) : (
          <div className="divide-y divide-[#1F1F23] border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px]">
            {escalatedRows.map((row) => (
              <div key={row.rowId} className="px-3 py-2 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-mono text-[11px] text-[#FFFFFF] tabular">{row.externalRowId} · SCORE {row.totalScore.toFixed(2)} · CONF {row.confidence.toFixed(2)}</div>
                  <div className="text-[12px] text-[#A1A1AA] truncate">{row.inputText}</div>
                </div>
                <button type="button" onClick={() => { actions.selectRow(row.rowId); actions.setActiveView('pipeline'); }} className="px-2 py-1 border border-[#2E2E32] bg-[#18181B] hover:border-[#52525B] rounded-[2px] font-mono text-[9px] uppercase text-[#EDEDEF] shrink-0">VIEW PATH</button>
              </div>
            ))}
          </div>
        )}
      </section>
    );
  }

  if (state.activeView === 'rubric') {
    const rubric = meta.activeRubric;
    return (
      <section aria-label="Rubric telemetry summary" className="flex-1 min-h-0 border border-[#1F1F23] bg-[#111113] rounded-[2px] p-4 flex flex-col gap-3 overflow-y-auto studio-scroll">
        <div className="flex items-center justify-between border-b border-[#1F1F23] pb-2.5">
          <div>
            <h2 className="font-mono text-[11px] font-semibold tracking-[0.08em] uppercase text-[#FFFFFF]">03 // RUBRIC &amp; CONFIDENCE GATE TELEMETRY</h2>
            <p className="mt-1 text-[12px] text-[#A1A1AA]">{rubric ? `${rubric.name} · v${rubric.version} (interactive builder & run comparison land in Milestone 3C)` : 'No rubric configured'}</p>
          </div>
          {rubric && <span className="px-2 py-1 border border-[#2E2E32] bg-[#0A0A0B] rounded-[2px] font-mono text-[11px] text-[#FFFFFF] tabular">PASS {rubric.passThreshold.toFixed(2)} · GATE {rubric.confidenceThreshold.toFixed(2)}</span>}
        </div>
        {rubric && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {rubric.criteria.map((c) => (
              <div key={c.key} className="border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] p-3">
                <div className="flex items-center justify-between font-mono text-[11px] text-[#FFFFFF]"><span>{c.name}</span><span className="tabular">{Math.round(c.weight * 100)}%</span></div>
                <p className="mt-1 text-[12px] text-[#A1A1AA]">{c.description}</p>
              </div>
            ))}
          </div>
        )}
      </section>
    );
  }

  return (
    <section aria-label="Audit ledger telemetry summary" className="flex-1 min-h-0 border border-[#1F1F23] bg-[#111113] rounded-[2px] p-4 flex flex-col gap-3 overflow-y-auto studio-scroll">
      <div className="flex items-center justify-between border-b border-[#1F1F23] pb-2.5">
        <div>
          <h2 className="font-mono text-[11px] font-semibold tracking-[0.08em] uppercase text-[#FFFFFF]">04 // IMMUTABLE AUDIT LEDGER TELEMETRY</h2>
          <p className="mt-1 text-[12px] text-[#A1A1AA]">Append-only SQLite audit log and run history (full explorer &amp; exports land in Milestone 3C).</p>
        </div>
        <span className="px-2 py-1 border border-[#2E2E32] bg-[#0A0A0B] rounded-[2px] font-mono text-[11px] text-[#FFFFFF] tabular">{state.auditCount} EVENTS</span>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {[
          ['TOTAL RUNS', String(state.runs.length)],
          ['ACTIVE PASS RATE', metrics ? `${Math.round(metrics.passRate * 100)}%` : '—'],
          ['GOLD ROWS', String(meta.activeDataset?.goldCount ?? 0)],
        ].map(([label, val]) => (
          <div key={label} className="border border-[#1F1F23] bg-[#0A0A0B] p-3 rounded-[2px]">
            <div className="font-mono text-[10px] uppercase text-[#A1A1AA]">{label}</div>
            <div className="mt-1 text-[22px] font-light text-[#FFFFFF] tabular">{val}</div>
          </div>
        ))}
      </div>
      {state.runs.length > 0 && (
        <div className="divide-y divide-[#1F1F23] border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px]">
          {state.runs.slice(0, 8).map((run) => (
            <button key={run.id} type="button" onClick={() => { void actions.selectRun(run.id); actions.setActiveView('pipeline'); }} className="w-full px-3 py-2 flex items-center justify-between text-left hover:bg-[#18181B] font-mono text-[11px]">
              <span className="text-[#FFFFFF] tabular">RUN-{String(run.id).padStart(3, '0')} · {run.mode.toUpperCase()} · {run.datasetName}</span>
              <span className="text-[#A1A1AA] tabular">{run.passedCount}/{run.totalRows} PASS · {run.escalatedCount} ESC</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

function HudShell() {
  const { state, actions, meta } = useStudio();
  const runCode = state.activeRunId ? `RUN-${String(state.activeRunId).padStart(3, '0')}` : 'RUN-000';

  return (
    <div className="min-h-screen lg:h-screen lg:overflow-hidden flex flex-col bg-[#050505] text-[#EDEDEF]">
      <header className="h-[42px] shrink-0 border-b border-[#1F1F23] bg-[#050505] px-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0 font-mono text-[11px] tracking-[0.06em]">
          <h1 className="font-bold tracking-[0.09em] text-[#FFFFFF] shrink-0">EVAL.STUDIO</h1>
          <span aria-hidden="true" className="text-[#A1A1AA]">/</span>
          <span className="text-[#EDEDEF] tabular hidden sm:inline shrink-0">{runCode} · {state.mode.toUpperCase()}</span>
          <select aria-label="Select active dataset" value={state.selectedDatasetId ?? ''} onChange={(e) => actions.setSelectedDatasetId(Number(e.target.value))} className="h-[26px] w-auto min-w-[220px] max-w-[300px] pl-2 pr-6 border border-[#2E2E32] bg-[#0A0A0B] hover:border-[#52525B] rounded-[2px] font-mono text-[10px] text-[#EDEDEF] truncate">
            {state.datasets.length === 0 ? <option value="">0 ROWS · UNSEEDED</option> : state.datasets.map((ds) => <option key={ds.id} value={ds.id}>{ds.name} ({ds.rowCount} ROWS)</option>)}
          </select>
          <button type="button" onClick={() => actions.setIntakeOpen(true)} className="h-[26px] px-2 border border-[#2E2E32] bg-[#0A0A0B] hover:border-[#52525B] rounded-[2px] font-mono text-[10px] uppercase tracking-[0.05em] text-[#EDEDEF] shrink-0">+ INTAKE</button>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div aria-live="polite" className="sr-only">{state.liveStatusMessage}</div>
          <div role="group" aria-label="Evaluator mode" className="inline-flex border border-[#2E2E32] bg-[#0A0A0B] rounded-[2px] p-0.5 h-[28px]">
            {(['demo', 'gemini'] as const).map((m) => (
              <button key={m} type="button" aria-pressed={state.mode === m} onClick={() => actions.setMode(m)} className={`px-2 font-mono text-[10px] uppercase tracking-[0.06em] rounded-[2px] ${state.mode === m ? 'bg-[#18181B] text-[#FFFFFF] border border-[#52525B]' : 'text-[#A1A1AA] hover:text-[#EDEDEF]'}`}>{m}</button>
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
        {state.activeView === 'pipeline' ? (
          <>
            <BiometricVitals />
            <div className="flex-1 min-h-0 flex flex-col lg:flex-row gap-3"><LiveRowStream /><PipelineGraph /></div>
          </>
        ) : (
          <SecondaryTelemetrySummary />
        )}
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
