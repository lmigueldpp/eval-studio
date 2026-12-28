import type { RoutingStatus } from '@/lib/eval/types';
import type { StudioResultRow } from '@/lib/studio/types';

interface RowBadgeSpec {
  glyph: string;
  label: string;
  className: string;
  labelClassName?: string;
}

const STATUS_BADGE: Record<RoutingStatus, RowBadgeSpec> = {
  auto_approved: { glyph: '■', label: 'PASS', className: 'border border-border-interactive bg-well text-text-secondary' },
  human_approved: { glyph: '■', label: 'APPR', className: 'border border-border-active bg-surface-2 text-text-peak' },
  needs_review: { glyph: '◐', label: 'ESC', className: 'status-tag-esc text-text-primary' },
  auto_rejected: { glyph: '◆', label: 'FAIL', className: 'border border-text-peak bg-text-peak text-void font-bold' },
  human_rejected: { glyph: '×', label: 'REJ', className: 'border border-border-interactive bg-well text-text-secondary', labelClassName: 'line-through' },
};

/** Returns true when a row failed deterministic checks and escalated to needs_review. */
export function isDeterministicFail(row: StudioResultRow): boolean {
  return !row.deterministicPassed && row.routingStatus === 'needs_review';
}

/** Resolves the monochrome status badge specification for a studio result row. */
export function getRowBadge(row: StudioResultRow): RowBadgeSpec {
  return isDeterministicFail(row) ? STATUS_BADGE.auto_rejected : STATUS_BADGE[row.routingStatus];
}

/** Returns true when an event target is inside an editable form control or contenteditable element. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));
}

/**
 * Normalizes positive criterion weights to sum to 1.0000,
 * adjusting the final entry so the returned array sums cleanly to 1.0.
 */
export function normalizeCriterionWeights(weights: readonly number[]): number[] {
  if (weights.length === 0) return [];
  const safe = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const total = safe.reduce((acc, w) => acc + w, 0);

  if (total <= 0) {
    const even = Math.round((1 / weights.length) * 10000) / 10000;
    const out = Array.from({ length: weights.length - 1 }, () => even);
    const prefix = out.reduce((acc, w) => acc + w, 0);
    out.push(Math.round((1 - prefix) * 10000) / 10000);
    return out;
  }

  const out: number[] = [];
  let prefixSum = 0;
  for (let i = 0; i < safe.length - 1; i++) {
    const rounded = Math.round(((safe[i] ?? 0) / total) * 10000) / 10000;
    out.push(rounded);
    prefixSum += rounded;
  }
  out.push(Math.round((1 - prefixSum) * 10000) / 10000);
  return out;
}

/**
 * Formats ISO-8601 or SQLite UTC timestamps explicitly as `YYYY-MM-DD HH:MM:SSZ`.
 * Bare `YYYY-MM-DD` strings are parsed explicitly as UTC midnight to avoid local timezone day shifts.
 */
export function formatUtcTimestamp(iso: string): string {
  const trimmed = iso.trim();
  if (!trimmed) return '—';

  const bareDateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  const normalized = bareDateMatch
    ? `${bareDateMatch[1]}-${bareDateMatch[2]}-${bareDateMatch[3]}T00:00:00Z`
    : /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed) && !trimmed.endsWith('Z')
      ? `${trimmed.replace(' ', 'T')}Z`
      : trimmed;

  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return trimmed;

  const pad2 = (n: number): string => String(n).padStart(2, '0');
  const yyyy = parsed.getUTCFullYear();
  const mm = pad2(parsed.getUTCMonth() + 1);
  const dd = pad2(parsed.getUTCDate());
  const hh = pad2(parsed.getUTCHours());
  const min = pad2(parsed.getUTCMinutes());
  const ss = pad2(parsed.getUTCSeconds());
  return `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss}Z`;
}

/**
 * Formats a signed numeric delta (`+11.1%`, `-5.6%`, `0.0%`, `+0.05`, or `—` when null).
 */
export function formatSignedDelta(delta: number | null, suffix: '%' | ''): string {
  if (delta === null || !Number.isFinite(delta)) return '—';
  if (suffix === '%') {
    const scaled = Math.round(delta * 1000) / 10;
    const clean = Math.abs(scaled) < 1e-9 ? 0 : scaled;
    const prefix = clean > 0 ? '+' : '';
    return `${prefix}${clean.toFixed(1)}%`;
  }
  const rounded = Math.round(delta * 100) / 100;
  const clean = Math.abs(rounded) < 1e-9 ? 0 : rounded;
  const prefix = clean > 0 ? '+' : '';
  return `${prefix}${clean.toFixed(2)}`;
}
