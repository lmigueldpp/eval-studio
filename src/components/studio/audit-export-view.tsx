'use client';

import { useEffect, useState } from 'react';
import { Download, Search, SelectField } from '@/components/ui-primitives';
import { fetchAuditEvents, getAuditExportUrl, getGoldExportUrl } from '@/lib/api-client';
import { formatUtcTimestamp } from '@/lib/studio/formatters';
import type { StudioAuditEvent } from '@/lib/studio/types';
import { useStudio } from './studio-provider';

type ActorFilter = 'all' | 'system' | 'judge' | 'human';

const ACTOR_BADGE: Record<StudioAuditEvent['actorType'], string> = {
  system: 'border-border-interactive bg-well text-text-secondary',
  judge: 'border-border-active bg-surface-2 text-text-primary',
  human: 'border-text-peak bg-text-peak text-void font-bold',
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
    <section aria-label="Immutable audit trail and exports" className="flex-1 min-h-0 border border-border-subtle bg-surface-1 rounded-ctrl flex flex-col overflow-hidden">
      <div className="min-h-[36px] px-3 py-1.5 border-b border-border-subtle bg-well flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2">
          <h2 className="font-mono text-[12px] font-semibold uppercase tracking-wide text-text-peak">04 // IMMUTABLE AUDIT LEDGER &amp; EXPORTS</h2>
          <span className="px-1.5 py-0.5 border border-border-interactive bg-surface-1 rounded-ctrl font-mono text-[10px] leading-none text-text-primary tabular">
            GOLD {meta.activeDataset?.goldCount ?? 0} · EVENTS {events.length}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <a
            href={goldJsonlUrl}
            download
            title="Primary dataset deliverable: verified Gold Dataset in JSONL"
            className="h-[28px] px-2.5 bg-text-peak text-void hover:bg-text-primary active:brightness-95 rounded-ctrl font-mono text-[10px] font-bold uppercase tracking-label inline-flex items-center gap-1.5 transition-colors"
          >
            <Download className="w-3.5 h-3.5" />
            <span>EXPORT GOLD (JSONL)</span>
          </a>
          <a
            href={goldCsvUrl}
            download
            title="Formula-neutralized Gold Dataset in CSV"
            className="h-[28px] px-2.5 border border-border-active bg-surface-2 hover:border-text-peak active:brightness-95 rounded-ctrl font-mono text-[10px] uppercase tracking-label text-text-peak inline-flex items-center gap-1.5 transition-colors"
          >
            <Download className="w-3.5 h-3.5" />
            <span>EXPORT GOLD (CSV)</span>
          </a>
          <a
            href={auditJsonUrl}
            download
            title="Immutable audit report in JSON"
            className="h-[28px] px-2.5 border border-border-active bg-surface-2 hover:border-text-peak active:brightness-95 rounded-ctrl font-mono text-[10px] uppercase tracking-label text-text-peak inline-flex items-center gap-1.5 transition-colors"
          >
            <Download className="w-3.5 h-3.5" />
            <span>EXPORT AUDIT REPORT (JSON)</span>
          </a>
        </div>
      </div>

      <div className="min-h-[36px] px-3 py-1.5 border-b border-border-subtle bg-well flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <SelectField
            aria-label="Filter audit events by run"
            value={runFilter === 'all' ? 'all' : String(runFilter)}
            onChange={(e) => setRunFilter(e.target.value === 'all' ? 'all' : Number(e.target.value))}
            className="tabular"
          >
            <option value="all">ALL RUNS</option>
            {state.runs.map((r) => (
              <option key={r.id} value={r.id}>RUN-{String(r.id).padStart(3, '0')} · {r.mode.toUpperCase()}</option>
            ))}
          </SelectField>

          <div role="group" aria-label="Filter audit events by actor" className="inline-flex border border-border-interactive bg-void rounded-ctrl p-0.5 h-[28px]">
            {(['all', 'system', 'judge', 'human'] as const).map((actor) => (
              <button
                key={actor}
                type="button"
                aria-pressed={actorFilter === actor}
                onClick={() => setActorFilter(actor)}
                className={`px-2 rounded-ctrl font-mono text-[10px] uppercase tracking-label transition-colors ${
                  actorFilter === actor ? 'bg-surface-2 border border-border-active text-text-peak' : 'border border-transparent text-text-secondary hover:text-text-primary'
                }`}
              >
                {actor}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            <div className="relative flex items-center">
              <Search className="w-3.5 h-3.5 text-text-muted pointer-events-none absolute left-2 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                aria-label="Filter audit events by row ID"
                value={rowIdFilter}
                onChange={(e) => setRowIdFilter(e.target.value)}
                placeholder="ROW-010"
                className="w-[132px] h-[28px] pl-7 pr-2.5 border border-border-interactive bg-void rounded-ctrl font-mono text-[11px] text-text-peak placeholder:text-text-muted"
              />
            </div>
            {rowIdFilter.length > 0 && (
              <button
                type="button"
                title="Clear row ID filter"
                onClick={() => setRowIdFilter('')}
                className="h-[24px] px-2 border border-border-interactive bg-void hover:border-border-active rounded-ctrl font-mono text-[10px] uppercase tracking-label text-text-secondary transition-colors"
              >
                CLEAR
              </button>
            )}
          </div>
        </div>

        <button
          type="button"
          disabled={loading}
          aria-busy={loading}
          title="Refresh audit events"
          onClick={() => setRefreshTick((t) => t + 1)}
          className="h-[28px] px-2.5 border border-border-interactive bg-surface-1 hover:border-border-active active:bg-surface-2 rounded-ctrl font-mono text-[10px] uppercase tracking-label text-text-primary disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
        >
          {loading ? 'REFRESHING...' : 'REFRESH'}
        </button>
      </div>

      {error && (
        <div role="alert" className="px-3 py-2 border-b border-text-peak bg-surface-2 font-mono text-[11px] text-text-peak">
          ◆ {error}
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-auto studio-scroll">
        <table className="w-full border-collapse text-left">
          <thead className="sticky top-0 bg-well border-b border-border-subtle font-mono text-[10px] uppercase tracking-wide text-text-secondary">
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
          <tbody className="divide-y divide-border-subtle font-mono text-[11px]">
            {loading ? (
              <tr>
                <td colSpan={7} className="py-8 px-3 text-center text-text-secondary">LOADING AUDIT LEDGER...</td>
              </tr>
            ) : events.length === 0 ? (
              <tr>
                <td colSpan={7} className="py-8 px-3 text-center text-text-secondary">NO AUDIT EVENTS MATCH CURRENT FILTERS</td>
              </tr>
            ) : (
              events.map((ev) => (
                <tr key={ev.id} className="hover:bg-surface-hover transition-colors">
                  <td className="py-2 px-3 text-text-peak tabular whitespace-nowrap">AUD-{String(ev.id).padStart(4, '0')}</td>
                  <td className="py-2 px-3 text-text-secondary tabular whitespace-nowrap">{formatUtcTimestamp(ev.createdAt)}</td>
                  <td className="py-2 px-3 whitespace-nowrap">
                    <span className={`px-1.5 py-0.5 border rounded-ctrl text-[10px] leading-none uppercase ${ACTOR_BADGE[ev.actorType]}`}>{ev.actorType}</span>
                  </td>
                  <td className="py-2 px-3 text-text-primary whitespace-nowrap">{ev.eventType}</td>
                  <td className="py-2 px-3 text-text-peak tabular whitespace-nowrap">{ev.externalRowId ?? (ev.rowId ? `#${ev.rowId}` : '—')}</td>
                  <td className="py-2 px-3 text-text-secondary whitespace-nowrap">
                    {ev.previousStatus || ev.newStatus ? `${ev.previousStatus ?? '—'} → ${ev.newStatus ?? '—'}` : '—'}
                  </td>
                  <td className="py-2 px-3 text-text-secondary max-w-[360px] truncate">{summarizePayload(ev.payload)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
