'use client';

import type { RoutingStatus } from '@/lib/eval/types';
import type { RowRangeFilter, RowStatusFilter, StudioResultRow } from '@/lib/studio/types';
import { useStudio } from './studio-provider';

const STATUS_BADGE: Record<RoutingStatus, { glyph: string; label: string; className: string }> = {
  auto_approved: { glyph: '■', label: 'PASS', className: 'border border-[#2A2A2E] bg-[#0A0A0B] text-[#A1A1AA]' },
  human_approved: { glyph: '■', label: 'APPR', className: 'border border-[#52525B] bg-[#18181B] text-[#FFFFFF]' },
  needs_review: { glyph: '◐', label: 'ESC', className: 'status-tag-esc text-[#EDEDEF]' },
  auto_rejected: { glyph: '◆', label: 'FAIL', className: 'border border-[#FFFFFF] bg-[#FFFFFF] text-[#050505] font-bold' },
  human_rejected: { glyph: '×', label: 'REJ', className: 'border border-[#2E2E32] bg-[#0A0A0B] text-[#A1A1AA] line-through' },
};

const isDeterministicFail = (row: StudioResultRow): boolean =>
  !row.deterministicPassed && row.routingStatus === 'needs_review';

const getRowBadge = (row: StudioResultRow) =>
  isDeterministicFail(row) ? STATUS_BADGE.auto_rejected : STATUS_BADGE[row.routingStatus];

const matchesStatus = (row: StudioResultRow, f: RowStatusFilter): boolean =>
  f === 'all' ||
  (f === 'pass' && (row.routingStatus === 'auto_approved' || row.routingStatus === 'human_approved')) ||
  (f === 'esc' && row.routingStatus === 'needs_review' && row.deterministicPassed) ||
  (f === 'fail' && (isDeterministicFail(row) || row.routingStatus === 'auto_rejected' || row.routingStatus === 'human_rejected'));

const matchesRange = (idx: number, range: RowRangeFilter): boolean =>
  range === 'all' || (range === '1-10' ? idx < 10 : idx >= 10);

export function LiveRowStream() {
  const { state, actions, meta } = useStudio();
  const results = state.runDetail?.results ?? [];
  const threshold = state.runDetail?.rubric.confidenceThreshold ?? meta.activeRubric?.confidenceThreshold ?? 0.78;
  const thresholdPct = Math.round(Math.min(1, Math.max(0, threshold)) * 100);
  const filtered = results.filter((row, idx) => matchesStatus(row, state.statusFilter) && matchesRange(idx, state.rangeFilter));
  const tailRangeLabel = results.length > 18 ? `11–${results.length}` : '11–18';

  if (state.streamCollapsed) {
    return (
      <aside aria-label="Live row stream collapsed" className="lg:w-[44px] border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] flex lg:flex-col items-center justify-between p-2 shrink-0">
        <button type="button" onClick={actions.toggleStreamCollapsed} aria-expanded={false} aria-label="Expand live row stream" className="px-1.5 py-1 border border-[#2E2E32] bg-[#111113] hover:border-[#52525B] rounded-[2px] font-mono text-[10px] text-[#EDEDEF]">»</button>
        <span className="font-mono text-[10px] tracking-[0.08em] uppercase text-[#A1A1AA] lg:[writing-mode:vertical-rl] lg:rotate-180 tabular">ROWS ({results.length})</span>
        <span className="font-mono text-[10px] text-[#A1A1AA] tabular">{filtered.length}</span>
      </aside>
    );
  }

  return (
    <aside aria-label="Live row stream" className="w-full lg:w-[310px] border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] flex flex-col min-h-[260px] lg:min-h-0 shrink-0">
      <div className="h-[32px] px-2.5 border-b border-[#1F1F23] bg-[#111113] flex items-center justify-between shrink-0">
        <span className="font-mono text-[10px] font-semibold tracking-[0.08em] uppercase text-[#A1A1AA]">LIVE ROW STREAM ({filtered.length}/{results.length})</span>
        <button type="button" onClick={actions.toggleStreamCollapsed} aria-expanded={true} aria-label="Collapse live row stream" className="px-1.5 py-0.5 border border-[#2E2E32] bg-[#0A0A0B] hover:border-[#52525B] rounded-[2px] font-mono text-[10px] text-[#EDEDEF]">«</button>
      </div>

      <div className="h-[32px] px-2 border-b border-[#1F1F23] bg-[#0A0A0B] flex items-center justify-between gap-1 shrink-0">
        <div role="group" aria-label="Status filter" className="flex items-center gap-0.5">
          {(['all', 'pass', 'esc', 'fail'] as const).map((key) => (
            <button key={key} type="button" aria-pressed={state.statusFilter === key} onClick={() => actions.setStatusFilter(key)} className={`px-1.5 py-0.5 rounded-[2px] font-mono text-[9px] uppercase tracking-[0.05em] border ${state.statusFilter === key ? 'border-[#52525B] bg-[#18181B] text-[#FFFFFF]' : 'border-transparent text-[#A1A1AA] hover:text-[#EDEDEF] hover:border-[#2E2E32]'}`}>{key}</button>
          ))}
        </div>
        <div role="group" aria-label="Row range jump" className="flex items-center gap-0.5">
          {(['1-10', '11-18', 'all'] as const).map((range) => (
            <button key={range} type="button" aria-pressed={state.rangeFilter === range} onClick={() => actions.setRangeFilter(range)} className={`px-1.5 py-0.5 rounded-[2px] font-mono text-[9px] uppercase tracking-[0.04em] border tabular ${state.rangeFilter === range ? 'border-[#52525B] bg-[#18181B] text-[#FFFFFF]' : 'border-transparent text-[#A1A1AA] hover:text-[#EDEDEF] hover:border-[#2E2E32]'}`}>
              {range === '1-10' ? '1–10' : range === '11-18' ? tailRangeLabel : 'ALL'}
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto studio-scroll divide-y divide-[#1F1F23]">
        {filtered.length === 0 ? (
          <div className="p-4 font-mono text-[11px] text-[#A1A1AA] text-center">{results.length === 0 ? 'NO EVALUATION RESULTS YET — CLICK RUN EVAL' : 'NO ROWS MATCH FILTER'}</div>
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
                aria-label={`Isolate ${row.externalRowId}, score ${row.totalScore.toFixed(2)}, status ${badge.label}`}
                onClick={() => actions.selectRow(row.rowId)}
                className={`w-full h-[34px] px-2.5 flex items-center gap-2 text-left transition-colors hover:bg-[#141417] data-[selected=true]:bg-[#18181B] ${hasFailRail ? 'border-l-2 border-l-[#FFFFFF]' : ''}`}
              >
                <span className="font-mono text-[10px] text-[#FFFFFF] tabular shrink-0 w-[52px]">{row.externalRowId}</span>
                <span className="text-[11px] text-[#A1A1AA] truncate flex-1 min-w-0">{row.inputText}</span>
                <div aria-hidden="true" className="relative w-[34px] h-[5px] bg-[#18181B] border border-[#2E2E32] shrink-0">
                  <div className="h-full bg-[#EDEDEF]" style={{ width: `${confPct}%` }} />
                  <span className="absolute top-[-1px] bottom-[-1px] w-[1px] bg-[#FFFFFF]" style={{ left: `${thresholdPct}%` }} />
                </div>
                <span className="font-mono text-[10px] text-[#EDEDEF] tabular shrink-0 w-[28px] text-right">{row.totalScore.toFixed(2)}</span>
                <span className={`inline-flex items-center justify-center gap-1 px-1 py-0.5 rounded-[2px] font-mono text-[9px] leading-none tracking-[0.04em] shrink-0 w-[48px] ${badge.className}`}>
                  <span aria-hidden="true">{badge.glyph}</span>
                  <span>{badge.label}</span>
                </span>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}
