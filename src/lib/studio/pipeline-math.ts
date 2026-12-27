import type { HumanVerdict, RoutingStatus } from '@/lib/eval/types';

interface Point2D { x: number; y: number; }
export interface CubicBezierEdge { id: string; p0: Point2D; p1: Point2D; p2: Point2D; p3: Point2D; }
export interface BezierLUT { edgeId: string; lengths: Float64Array; points: Point2D[]; totalLength: number; }

const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

function evalCubicBezier(edge: CubicBezierEdge, u: number): Point2D {
  const inv = 1 - u;
  const b0 = inv * inv * inv;
  const b1 = 3 * inv * inv * u;
  const b2 = 3 * inv * u * u;
  const b3 = u * u * u;
  return {
    x: b0 * edge.p0.x + b1 * edge.p1.x + b2 * edge.p2.x + b3 * edge.p3.x,
    y: b0 * edge.p0.y + b1 * edge.p1.y + b2 * edge.p2.y + b3 * edge.p3.y,
  };
}

export function buildBezierLUT(edge: CubicBezierEdge, steps = 160): BezierLUT {
  const safeSteps = Math.max(1, Math.trunc(steps));
  const points: Point2D[] = new Array(safeSteps + 1);
  const lengths = new Float64Array(safeSteps + 1);
  let prev = evalCubicBezier(edge, 0);
  points[0] = prev;
  lengths[0] = 0;

  let cumulative = 0;
  for (let i = 1; i <= safeSteps; i++) {
    const pt = evalCubicBezier(edge, i / safeSteps);
    cumulative += Math.hypot(pt.x - prev.x, pt.y - prev.y);
    points[i] = pt;
    lengths[i] = cumulative;
    prev = pt;
  }
  return { edgeId: edge.id, lengths, points, totalLength: cumulative };
}

export function sampleBezierLUT(lut: BezierLUT, t: number): Point2D {
  const count = lut.points.length;
  if (count === 0) return { x: 0, y: 0 };
  const clamped = clamp01(t);
  if (clamped === 0 || lut.totalLength <= 0) return lut.points[0] ?? { x: 0, y: 0 };
  if (clamped === 1) return lut.points[count - 1] ?? { x: 0, y: 0 };

  const target = clamped * lut.totalLength;
  let lo = 0;
  let hi = count - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if ((lut.lengths[mid] ?? 0) <= target) lo = mid;
    else hi = mid;
  }
  const startLen = lut.lengths[lo] ?? 0;
  const segLen = (lut.lengths[hi] ?? startLen) - startLen;
  const alpha = segLen > 0 ? (target - startLen) / segLen : 0;
  const p0 = lut.points[lo] ?? { x: 0, y: 0 };
  const p1 = lut.points[hi] ?? p0;
  return { x: p0.x + (p1.x - p0.x) * alpha, y: p0.y + (p1.y - p0.y) * alpha };
}

export function easeInOutQuint(t: number): number {
  const c = clamp01(t);
  return c < 0.5 ? 16 * c * c * c * c * c : 1 - Math.pow(-2 * c + 2, 5) / 2;
}

export function lerpDecay(current: number, target: number, dt: number, rate = 14): number {
  if (!Number.isFinite(dt) || dt <= 0) return current;
  return current + (target - current) * (1 - Math.exp(-Math.max(0, rate) * dt));
}

export function getRowEdgePath(row: {
  deterministicPassed: boolean; judgeRawValid: boolean; routingStatus: RoutingStatus; humanVerdict?: HumanVerdict;
}): string[] {
  if (!row.deterministicPassed) {
    const path = ['intake->deterministic', 'deterministic->hitl'];
    if (row.routingStatus === 'human_approved') path.push('hitl->gold');
    path.push('hitl->audit');
    return path;
  }
  if (!row.judgeRawValid) {
    const path = ['intake->deterministic', 'deterministic->judge', 'judge->gate', 'gate->hitl'];
    if (row.routingStatus === 'human_approved') path.push('hitl->gold');
    path.push('hitl->audit');
    return path;
  }
  if (row.routingStatus === 'auto_approved') {
    return ['intake->deterministic', 'deterministic->judge', 'judge->gate', 'gate->autopass', 'autopass->gold', 'autopass->audit'];
  }
  if (row.routingStatus === 'auto_rejected') {
    return ['intake->deterministic', 'deterministic->judge', 'judge->gate', 'gate->audit'];
  }
  const path = ['intake->deterministic', 'deterministic->judge', 'judge->gate', 'gate->hitl'];
  if (row.routingStatus === 'human_approved') path.push('hitl->gold');
  path.push('hitl->audit');
  return path;
}
