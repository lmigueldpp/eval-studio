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
