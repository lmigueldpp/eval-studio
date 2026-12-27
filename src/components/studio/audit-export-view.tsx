'use client';

import { useEffect, useState } from 'react';
import { fetchAuditEvents, getAuditExportUrl, getGoldExportUrl } from '@/lib/api-client';
import { formatUtcTimestamp } from '@/lib/studio/formatters';
import type { StudioAuditEvent } from '@/lib/studio/types';
import { useStudio } from './studio-provider';

type ActorFilter = 'all' | 'system' | 'judge' | 'human';

const ACTOR_BADGE: Record<StudioAuditEvent['actorType'], string> = {
  system: 'border-[#2E2E32] bg-[#0A0A0B] text-[#A1A1AA]',
  judge: 'border-[#52525B] bg-[#18181B] text-[#EDEDEF]',
  human: 'border-[#FFFFFF] bg-[#FFFFFF] text-[#050505] font-bold',
};

function summarizePayload(payload: Record<string, unknown>): string {
  const entries = Object.entries(payload);
  if (entries.length === 0) return '—';
  const parts = entries.slice(0, 4).map(([key, val]) => {
    const str = typeof val === 'string' ? val : JSON.stringify(val);
    const clipped = str.length > 36 ? `${str.slice(0, 33)}...` : str;
    return `${key}: ${clipped}`;
  });
  return parts.join(' · ');
}

export function AuditExportView() {
  const { state, meta } = useStudio();
  const [runFilter, setRunFilter] = useState<'all' | number>('all');
  const [actorFilter, setActorFilter] = useState<ActorFilter>('all');
  const [rowIdFilter, setRowIdFilter] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);
  const [events, setEvents] = useState<StudioAuditEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const selectedRunId = runFilter === 'all' ? undefined : runFilter;
  const trimmedRowId = rowIdFilter.trim();

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void fetchAuditEvents(
      {
        runId: selectedRunId,
        actorType: actorFilter === 'all' ? undefined : actorFilter,
        externalRowId: trimmedRowId || undefined,
        limit: 200,
      },
      controller.signal,
    )
      .then((res) => {
        if (!controller.signal.aborted) {
          setEvents(res.events);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Failed to load audit events');
        setLoading(false);
      });
    return () => controller.abort();
  }, [selectedRunId, actorFilter, trimmedRowId, refreshTick]);

  const goldJsonlUrl = getGoldExportUrl('jsonl', state.selectedDatasetId ?? undefined);
  const goldCsvUrl = getGoldExportUrl('csv', state.selectedDatasetId ?? undefined);
  const auditJsonUrl = getAuditExportUrl(selectedRunId);

  return (
    <section aria-label="Immutable audit trail and exports" className="flex-1 min-h-0 border border-[#1F1F23] bg-[#111113] rounded-[2px] flex flex-col overflow-hidden">
      <div className="min-h-[42px] px-3 py-2 border-b border-[#1F1F23] bg-[#0A0A0B] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2.5">
          <h2 className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-[#FFFFFF]">04 // IMMUTABLE AUDIT LEDGER &amp; EXPORTS</h2>
          <span className="px-1.5 py-0.5 border border-[#2E2E32] bg-[#111113] rounded-[2px] font-mono text-[9px] text-[#EDEDEF] tabular">
            GOLD {meta.activeDataset?.goldCount ?? 0} · EVENTS {events.length}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <a href={goldJsonlUrl} download className="h-[28px] px-2.5 border border-[#52525B] bg-[#18181B] hover:border-[#FFFFFF] rounded-[2px] font-mono text-[10px] uppercase tracking-[0.05em] text-[#FFFFFF] inline-flex items-center">
            EXPORT GOLD (JSONL)
          </a>
          <a href={goldCsvUrl} download className="h-[28px] px-2.5 border border-[#52525B] bg-[#18181B] hover:border-[#FFFFFF] rounded-[2px] font-mono text-[10px] uppercase tracking-[0.05em] text-[#FFFFFF] inline-flex items-center">
            EXPORT GOLD (CSV)
          </a>
          <a href={auditJsonUrl} download className="h-[28px] px-2.5 bg-[#FFFFFF] text-[#050505] hover:bg-[#EDEDEF] rounded-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.05em] inline-flex items-center">
            EXPORT AUDIT REPORT (JSON)
          </a>
        </div>
      </div>

      <div className="min-h-[38px] px-3 py-1.5 border-b border-[#1F1F23] bg-[#0A0A0B] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Filter audit events by run"
            value={runFilter === 'all' ? 'all' : String(runFilter)}
            onChange={(e) => setRunFilter(e.target.value === 'all' ? 'all' : Number(e.target.value))}
            className="h-[28px] pl-2 pr-6 border border-[#2E2E32] bg-[#050505] rounded-[2px] font-mono text-[10px] text-[#EDEDEF] tabular"
          >
            <option value="all">ALL RUNS</option>
            {state.runs.map((r) => (
              <option key={r.id} value={r.id}>RUN-{String(r.id).padStart(3, '0')} · {r.mode.toUpperCase()}</option>
            ))}
          </select>

          <div role="group" aria-label="Filter audit events by actor" className="inline-flex border border-[#2E2E32] bg-[#050505] rounded-[2px] p-0.5 h-[28px]">
            {(['all', 'system', 'judge', 'human'] as const).map((actor) => (
              <button
                key={actor}
                type="button"
                aria-pressed={actorFilter === actor}
                onClick={() => setActorFilter(actor)}
                className={`px-2 rounded-[2px] font-mono text-[9px] uppercase tracking-[0.06em] ${actorFilter === actor ? 'bg-[#18181B] border border-[#52525B] text-[#FFFFFF]' : 'border border-transparent text-[#A1A1AA] hover:text-[#EDEDEF]'}`}
              >
                {actor}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1">
            <input
              type="text"
              aria-label="Filter audit events by row ID"
              value={rowIdFilter}
              onChange={(e) => setRowIdFilter(e.target.value)}
              placeholder="ROW-010"
              className="w-[120px] h-[28px] px-2 border border-[#2E2E32] bg-[#050505] rounded-[2px] font-mono text-[10px] text-[#FFFFFF] placeholder:text-[#A1A1AA]"
            />
            {rowIdFilter.length > 0 && (
              <button type="button" onClick={() => setRowIdFilter('')} className="h-[28px] px-2 border border-[#2E2E32] bg-[#050505] hover:border-[#52525B] rounded-[2px] font-mono text-[9px] uppercase text-[#A1A1AA]">
                CLEAR
              </button>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={() => setRefreshTick((t) => t + 1)}
          className="h-[28px] px-2.5 border border-[#2E2E32] bg-[#111113] hover:border-[#52525B] rounded-[2px] font-mono text-[10px] uppercase tracking-[0.05em] text-[#EDEDEF]"
        >
          REFRESH
        </button>
      </div>

      {error && (
        <div role="alert" className="px-3 py-2 border-b border-[#FFFFFF] bg-[#18181B] font-mono text-[11px] text-[#FFFFFF]">
          ◆ {error}
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-auto studio-scroll">
        <table className="w-full border-collapse text-left">
          <thead className="sticky top-0 bg-[#0A0A0B] border-b border-[#1F1F23] font-mono text-[9px] uppercase tracking-[0.08em] text-[#A1A1AA]">
            <tr>
              <th className="py-2 px-3">AUD-ID</th>
              <th className="py-2 px-3">UTC TIME</th>
              <th className="py-2 px-3">ACTOR</th>
              <th className="py-2 px-3">EVENT</th>
              <th className="py-2 px-3">ROW</th>
              <th className="py-2 px-3">TRANSITION</th>
              <th className="py-2 px-3">PAYLOAD SUMMARY</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#1F1F23] font-mono text-[10px]">
            {loading ? (
              <tr>
                <td colSpan={7} className="py-8 px-3 text-center text-[#A1A1AA]">LOADING AUDIT LEDGER...</td>
              </tr>
            ) : events.length === 0 ? (
              <tr>
                <td colSpan={7} className="py-8 px-3 text-center text-[#A1A1AA]">NO AUDIT EVENTS MATCH CURRENT FILTERS</td>
              </tr>
            ) : (
              events.map((ev) => (
                <tr key={ev.id} className="hover:bg-[#141417]">
                  <td className="py-2 px-3 text-[#FFFFFF] tabular whitespace-nowrap">AUD-{String(ev.id).padStart(4, '0')}</td>
                  <td className="py-2 px-3 text-[#A1A1AA] tabular whitespace-nowrap">{formatUtcTimestamp(ev.createdAt)}</td>
                  <td className="py-2 px-3 whitespace-nowrap">
                    <span className={`px-1.5 py-0.5 border rounded-[2px] text-[9px] uppercase ${ACTOR_BADGE[ev.actorType]}`}>{ev.actorType}</span>
                  </td>
                  <td className="py-2 px-3 text-[#EDEDEF] whitespace-nowrap">{ev.eventType}</td>
                  <td className="py-2 px-3 text-[#FFFFFF] tabular whitespace-nowrap">{ev.externalRowId ?? (ev.rowId ? `#${ev.rowId}` : '—')}</td>
                  <td className="py-2 px-3 text-[#A1A1AA] whitespace-nowrap">
                    {ev.previousStatus || ev.newStatus ? `${ev.previousStatus ?? '—'} → ${ev.newStatus ?? '—'}` : '—'}
                  </td>
                  <td className="py-2 px-3 text-[#A1A1AA] max-w-[360px] truncate">{summarizePayload(ev.payload)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
