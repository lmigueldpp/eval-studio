import { describe, expect } from 'vitest';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/vitest';
import type { HumanVerdict, RoutingStatus } from '@/lib/eval/types';
import { buildBezierLUT, easeInOutQuint, getRowEdgePath, sampleBezierLUT } from '@/lib/studio/pipeline-math';

const coordGen = gen.int(-500, 500);
const pointGen = gen.record({ x: coordGen, y: coordGen });

const tGen = gen.oneOf(
  gen.float64({ min: -2, max: 2, allowNan: true, allowInfinity: true }),
  gen.constantFrom(-1, -0.001, 0, 0.25, 0.5, 0.75, 1, 1.001, 2, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
);

describe('pipeline-math invariants (PBT)', () => {
  propTest(
    'buildBezierLUT produces finite monotonic arc lengths anchored at p0 and p3',
    property(
      pointGen,
      pointGen,
      pointGen,
      pointGen,
      gen.int(1, 40),
      (p0, p1, p2, p3, steps, cx) => {
        const degenerate = p0.x === p3.x && p0.y === p3.y && p1.x === p0.x && p2.x === p0.x;
        cx.collect(degenerate ? 'degenerate' : 'non-degenerate');

        const lut = buildBezierLUT({ id: 'edge', p0, p1, p2, p3 }, steps);
        expect(lut.points).toHaveLength(steps + 1);
        expect(lut.lengths).toHaveLength(steps + 1);
        expect(lut.lengths[0]).toBe(0);
        expect(lut.points[0]).toEqual(p0);
        expect(lut.points[steps]).toEqual(p3);
        expect(Number.isFinite(lut.totalLength)).toBe(true);
        expect(lut.totalLength).toBeGreaterThanOrEqual(0);

        for (let i = 0; i <= steps; i++) {
          const pt = lut.points[i]!;
          expect(Number.isFinite(pt.x)).toBe(true);
          expect(Number.isFinite(pt.y)).toBe(true);
          expect(Number.isFinite(lut.lengths[i]!)).toBe(true);
          if (i > 0) {
            expect(lut.lengths[i]!).toBeGreaterThanOrEqual(lut.lengths[i - 1]!);
          }
        }
        expect(lut.lengths[steps]).toBe(lut.totalLength);
      },
    ),
  );

  propTest(
    'sampleBezierLUT always returns finite points and clamps finite boundary t <= 0 and t >= 1',
    property(
      pointGen,
      pointGen,
      pointGen,
      pointGen,
      tGen,
      (p0, p1, p2, p3, t, cx) => {
        if (!Number.isFinite(t)) cx.collect('non-finite-t');
        else if (t <= 0) cx.collect('t<=0');
        else if (t >= 1) cx.collect('t>=1');
        else cx.collect('0<t<1');

        const lut = buildBezierLUT({ id: 'edge', p0, p1, p2, p3 }, 24);
        const sampled = sampleBezierLUT(lut, t);

        expect(Number.isFinite(sampled.x)).toBe(true);
        expect(Number.isFinite(sampled.y)).toBe(true);

        if (Number.isFinite(t) && t <= 0) {
          expect(sampled).toEqual(p0);
        } else if (Number.isFinite(t) && t >= 1) {
          expect(sampled).toEqual(p3);
        }
      },
    )
      .cover('non-finite-t', 5)
      .cover('t<=0', 5)
      .cover('t>=1', 5)
      .cover('0<t<1', 10),
  );

  propTest(
    'easeInOutQuint is finite, bounded in [0, 1], monotonic on [0, 1], and clamps finite endpoints',
    property(tGen, gen.float64({ min: 0, max: 1 }), gen.float64({ min: 0, max: 1 }), (t, a, b, cx) => {
      cx.collect(Number.isFinite(t) ? 'finite' : 'non-finite');
      const y = easeInOutQuint(t);
      expect(Number.isFinite(y)).toBe(true);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(1);

      if (Number.isFinite(t) && t <= 0) expect(y).toBe(0);
      if (Number.isFinite(t) && t >= 1) expect(y).toBe(1);

      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      expect(easeInOutQuint(hi)).toBeGreaterThanOrEqual(easeInOutQuint(lo));
    }),
  );

  propTest(
    'getRowEdgePath returns valid non-empty acyclic paths across all routing states',
    property(
      gen.bool(),
      gen.bool(),
      gen.constantFrom<RoutingStatus>(
        'auto_approved',
        'auto_rejected',
        'needs_review',
        'human_approved',
        'human_rejected',
      ),
      gen.constantFrom<HumanVerdict>(null, 'approved', 'rejected', 'edited'),
      (deterministicPassed, judgeRawValid, routingStatus, humanVerdict, cx) => {
        cx.collect(`${deterministicPassed ? 'detPass' : 'detFail'}:${routingStatus}`);
        const path = getRowEdgePath({
          deterministicPassed,
          judgeRawValid,
          routingStatus,
          humanVerdict,
        });

        expect(path.length).toBeGreaterThanOrEqual(3);
        expect(path[0]).toBe('intake->deterministic');
        expect(new Set(path).size).toBe(path.length);
        expect(['hitl->audit', 'autopass->audit', 'gate->audit']).toContain(path[path.length - 1]);

        if (!deterministicPassed) {
          expect(path).toContain('deterministic->hitl');
          expect(path).not.toContain('deterministic->judge');
        }
        if (deterministicPassed && !judgeRawValid) {
          expect(path).toContain('gate->hitl');
          expect(path).not.toContain('autopass->gold');
        }
        if (deterministicPassed && judgeRawValid && routingStatus === 'auto_approved') {
          expect(path).toContain('autopass->gold');
        }
        if (routingStatus === 'human_approved') {
          expect(path).toContain('hitl->gold');
        }
      },
    ),
  );
});
