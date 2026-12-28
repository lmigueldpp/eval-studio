'use client';

import { useMemo } from 'react';
import { PanelLeftClose, PanelLeftOpen } from '@/components/ui-primitives';
import { getRowBadge, isDeterministicFail } from '@/lib/studio/formatters';
import type { RowStatusFilter, StudioResultRow } from '@/lib/studio/types';
import { useStudio } from './studio-provider';

const matchesStatus = (row: StudioResultRow, f: RowStatusFilter): boolean =>
  f === 'all' ||
  (f === 'pass' && (row.routingStatus === 'auto_approved' || row.routingStatus === 'human_approved')) ||
  (f === 'esc' && row.routingStatus === 'needs_review' && row.deterministicPassed) ||
  (f === 'fail' && (isDeterministicFail(row) || row.routingStatus === 'auto_rejected' || row.routingStatus === 'human_rejected'));

interface RangeChunk {
  key: string;
  label: string;
  start: number;
  end: number;
}

export function LiveRowStream() {
  const { state, actions, meta } = useStudio();
  const results = useMemo(() => state.runDetail?.results ?? [], [state.runDetail?.results]);
  const threshold = state.runDetail?.rubric.confidenceThreshold ?? meta.activeRubric?.confidenceThreshold ?? 0.78;
  const thresholdPct = Math.round(Math.min(1, Math.max(0, threshold)) * 100);

  const rangeChunks = useMemo<RangeChunk[]>(() => {
    const chunks: RangeChunk[] = [];
    for (let start = 0; start < results.length; start += 10) {
      const end = Math.min(results.length, start + 10);
      chunks.push({ key: `${start + 1}-${end}`, label: `${start + 1}–${end}`, start, end });
    }
    return chunks.length > 1 ? chunks : [];
  }, [results.length]);

  const activeRangeKey = rangeChunks.some((c) => c.key === state.rangeFilter) ? state.rangeFilter : 'all';

  const filtered = useMemo(() => {
    const activeChunk = activeRangeKey === 'all' ? null : (rangeChunks.find((c) => c.key === activeRangeKey) ?? null);
    return results.filter((row, idx) => {
      if (!matchesStatus(row, state.statusFilter)) return false;
      if (!activeChunk) return true;
      return idx >= activeChunk.start && idx < activeChunk.end;
    });
  }, [results, state.statusFilter, activeRangeKey, rangeChunks]);

  if (state.streamCollapsed) {
    return (
      <aside aria-label="Live row stream collapsed" className="lg:w-[44px] border border-border-subtle bg-well rounded-ctrl flex lg:flex-col items-center justify-between p-2 shrink-0">
        <button
          type="button"
          onClick={actions.toggleStreamCollapsed}
          aria-expanded={false}
          aria-label="Expand live row stream"
          title="Expand live row stream"
          className="h-[24px] w-[24px] inline-flex items-center justify-center border border-border-interactive bg-surface-1 hover:border-border-active active:bg-surface-2 rounded-ctrl text-text-primary transition-colors"
        >
          <PanelLeftOpen className="w-3.5 h-3.5" />
        </button>
        <span className="font-mono text-[10px] tracking-wide uppercase text-text-secondary lg:[writing-mode:vertical-rl] lg:rotate-180 tabular">
          ROWS ({results.length})
        </span>
        <span className="font-mono text-[10px] text-text-muted tabular">{filtered.length}</span>
      </aside>
    );
  }

  return (
    <aside aria-label="Live row stream" className="w-full lg:w-[376px] border border-border-subtle bg-well rounded-ctrl flex flex-col min-h-[260px] lg:min-h-0 shrink-0">
      <div className="h-[36px] px-3 border-b border-border-subtle bg-surface-1 flex items-center justify-between shrink-0">
        <h2 className="font-mono text-[12px] font-semibold tracking-wide uppercase text-text-primary tabular">
          LIVE ROW STREAM ({filtered.length}/{results.length})
        </h2>
        <button
          type="button"
          onClick={actions.toggleStreamCollapsed}
          aria-expanded={true}
          aria-label="Collapse live row stream"
          title="Collapse live row stream"
          className="h-[24px] px-2 inline-flex items-center justify-center border border-border-interactive bg-well hover:border-border-active active:bg-surface-2 rounded-ctrl text-text-primary transition-colors"
        >
          <PanelLeftClose className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="min-h-[32px] px-2 py-1 border-b border-border-subtle bg-well flex flex-wrap items-center justify-between gap-1.5 shrink-0">
        <div role="group" aria-label="Status filter" className="flex items-center gap-0.5">
          {(['all', 'pass', 'esc', 'fail'] as const).map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={state.statusFilter === key}
              onClick={() => actions.setStatusFilter(key)}
              className={`h-[24px] px-2 rounded-ctrl font-mono text-[10px] uppercase tracking-label border transition-colors ${
                state.statusFilter === key
                  ? 'border-border-active bg-surface-2 text-text-peak'
                  : 'border-transparent text-text-secondary hover:text-text-primary hover:border-border-interactive'
              }`}
            >
              {key}
            </button>
          ))}
        </div>
        <div role="group" aria-label="Row range jump" className="flex items-center gap-0.5">
          {rangeChunks.map((chunk) => (
            <button
              key={chunk.key}
              type="button"
              aria-pressed={activeRangeKey === chunk.key}
              onClick={() => actions.setRangeFilter(chunk.key)}
              className={`h-[24px] px-2 rounded-ctrl font-mono text-[10px] uppercase tracking-label border tabular transition-colors ${
                activeRangeKey === chunk.key
                  ? 'border-border-active bg-surface-2 text-text-peak'
                  : 'border-transparent text-text-secondary hover:text-text-primary hover:border-border-interactive'
              }`}
            >
              {chunk.label}
            </button>
          ))}
          <button
            type="button"
            aria-pressed={activeRangeKey === 'all'}
            onClick={() => actions.setRangeFilter('all')}
            className={`h-[24px] px-2 rounded-ctrl font-mono text-[10px] uppercase tracking-label border tabular transition-colors ${
              activeRangeKey === 'all'
                ? 'border-border-active bg-surface-2 text-text-peak'
                : 'border-transparent text-text-secondary hover:text-text-primary hover:border-border-interactive'
            }`}
          >
            ALL
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto studio-scroll divide-y divide-border-subtle">
        {filtered.length === 0 ? (
          <div className="p-4 font-mono text-[11px] text-text-secondary text-center">
            {results.length === 0
              ? (state.isRunning ? 'STREAMING EVALUATION ROWS...' : 'NO EVALUATION RESULTS YET · CLICK RUN EVAL')
              : 'NO ROWS MATCH FILTER'}
          </div>
        ) : (
          filtered.map((row) => {
            const isSelected = state.selectedRowId === row.rowId, badge = getRowBadge(row);
            const hasFailRail = isDeterministicFail(row) || row.routingStatus === 'auto_rejected';
            const confPct = Math.round(Math.min(1, Math.max(0, row.confidence)) * 100);
            return (
              <button
                key={row.rowId}
                type="button"
                data-selected={isSelected}
                aria-pressed={isSelected}
                aria-label={`Isolate ${row.externalRowId}, score ${row.totalScore.toFixed(2)}, confidence ${confPct}%, status ${badge.label}`}
                title={`${row.externalRowId} · Score ${row.totalScore.toFixed(2)} · Confidence ${confPct}% (gate ${thresholdPct}%) · Click to isolate path`}
                onClick={() => actions.selectRow(row.rowId)}
                className="relative w-full h-[36px] shrink-0 px-2 flex items-center text-left cursor-pointer transition-colors border border-transparent hover:bg-surface-hover hover:border-border-interactive data-[selected=true]:bg-surface-2 data-[selected=true]:border-border-active"
              >
                {hasFailRail && (
                  <span aria-hidden="true" className="absolute left-0 inset-y-0 w-[2px] bg-text-peak pointer-events-none" />
                )}
                <span className="flex items-center gap-2 w-full h-full min-w-0 overflow-hidden">
                  <span
                    title={row.externalRowId}
                    className="font-mono text-[11px] text-text-peak tabular shrink-0 w-[96px] whitespace-nowrap truncate"
                  >
                    {row.externalRowId}
                  </span>
                  <span className="text-[11px] text-text-secondary truncate flex-1 min-w-0">{row.inputText}</span>
                  <div
                    title={`Confidence: ${confPct}% (gate ${thresholdPct}%)`}
                    className="flex items-center gap-1 shrink-0"
                  >
                    <div aria-hidden="true" className="relative w-[28px] h-[5px] bg-surface-2 border border-border-interactive">
                      <div className="h-full bg-text-primary" style={{ width: `${confPct}%` }} />
                      <span className="absolute top-[-1px] bottom-[-1px] w-[1px] bg-text-peak" style={{ left: `${thresholdPct}%` }} />
                    </div>
                    <span className="font-mono text-[10px] text-text-muted tabular w-[28px] text-right">{confPct}%</span>
                  </div>
                  <span
                    title={`Rubric Total Score: ${row.totalScore.toFixed(2)}`}
                    className="font-mono text-[11px] font-medium text-text-peak tabular shrink-0 w-[32px] text-right"
                  >
                    {row.totalScore.toFixed(2)}
                  </span>
                  <span className={`inline-flex items-center justify-center gap-1 px-1.5 py-0.5 rounded-ctrl font-mono text-[10px] leading-none tracking-label shrink-0 w-[56px] ${badge.className}`}>
                    <span aria-hidden="true">{badge.glyph}</span>
                    <span className={badge.labelClassName}>{badge.label}</span>
                  </span>
                </span>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}
