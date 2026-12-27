import { describe, expect, it } from 'vitest';
import { compareRuns, computeRunMetrics, type EvalResultMetricInput } from '@/lib/eval/metrics';

const r = (
  rowId: number,
  routingStatus: EvalResultMetricInput['routingStatus'],
  humanVerdict: EvalResultMetricInput['humanVerdict'],
  totalScore = 0.85,
  deterministicPassed = true,
  confidence = 0.88,
  externalRowId?: string,
): EvalResultMetricInput => ({
  rowId,
  ...(externalRowId ? { externalRowId } : {}),
  deterministicPassed,
  judgeRawValid: true,
  totalScore,
  confidence,
  routingStatus,
  humanVerdict,
});

describe('computeRunMetrics and compareRuns', () => {
  it('returns zeroed metrics and null agreement/override rates for an empty run', () => {
    expect(computeRunMetrics([], 0.75)).toEqual({
      totalRows: 0, passedCount: 0, passRate: 0, pendingReviewCount: 0, escalatedCount: 0, escalationRate: 0,
      autoApprovedCount: 0, autoRejectedCount: 0, humanApprovedCount: 0, humanRejectedCount: 0,
      reviewedCount: 0, agreementCount: 0, agreementRate: null, overrideCount: 0, overrideRate: null,
      averageScore: 0, averageConfidence: 0,
    });
  });

  it('returns null agreement and override rates when 0 rows are reviewed', () => {
    const metrics = computeRunMetrics(
      [r(1, 'auto_approved', null, 0.92, true, 0.9, 'ROW-001'), r(2, 'needs_review', null, 0.8, true, 0.68, 'ROW-002')],
      0.75,
    );
    expect(metrics.totalRows).toBe(2);
    expect(metrics.passedCount).toBe(1);
    expect(metrics.passRate).toBe(0.5);
    expect(metrics.pendingReviewCount).toBe(1);
    expect(metrics.escalatedCount).toBe(1);
    expect(metrics.escalationRate).toBe(0.5);
    expect(metrics.reviewedCount).toBe(0);
    expect(metrics.agreementRate).toBeNull();
    expect(metrics.overrideRate).toBeNull();
  });

  it('computes agreement and override rates across human approvals, rejections, and golden edits', () => {
    const metrics = computeRunMetrics(
      [
        r(1, 'human_approved', 'approved', 0.82, true, 0.7),   // agrees (judge pass)
        r(2, 'human_rejected', 'rejected', 0.85, false, 0.92), // agrees (det fail => judge fail)
        r(3, 'human_approved', 'approved', 0.6, true, 0.88),   // override
        r(4, 'human_approved', 'edited', 0.8, true, 0.72),     // override (edited)
        r(5, 'auto_approved', null, 0.94, true, 0.93),         // unreviewed
      ],
      0.75,
    );
    expect(metrics.totalRows).toBe(5);
    expect(metrics.passedCount).toBe(4);
    expect(metrics.passRate).toBe(0.8);
    expect(metrics.escalatedCount).toBe(4);
    expect(metrics.pendingReviewCount).toBe(0);
    expect(metrics.escalationRate).toBe(0.8);
    expect(metrics.reviewedCount).toBe(4);
    expect(metrics.agreementCount).toBe(2);
    expect(metrics.overrideCount).toBe(2);
    expect(metrics.agreementRate).toBe(0.5);
    expect(metrics.overrideRate).toBe(0.5);
  });

  it('computes Run v1 vs Run v2 deltas and per-row routing shifts', () => {
    const v1 = [
      r(1, 'auto_approved', null, 0.9, true, 0.9, 'ROW-001'),
      r(2, 'needs_review', 'rejected', 0.45, true, 0.89, 'ROW-002'),
    ];
    const v2 = [
      r(1, 'auto_approved', null, 0.92, true, 0.91, 'ROW-001'),
      r(2, 'auto_rejected', null, 0.45, true, 0.89, 'ROW-002'),
    ];
    const diff = compareRuns({ results: v1, passThreshold: 0.75 }, { results: v2, passThreshold: 0.75 });
    expect(diff.passRateDelta).toBe(0);
    expect(diff.escalationRateDelta).toBe(-0.5);
    expect(diff.agreementRateDelta).toBeNull();
    expect(diff.overrideRateDelta).toBeNull();
    expect(diff.averageScoreDelta).toBe(0.01);
    expect(diff.routingShifts).toEqual([
      { rowId: 2, externalRowId: 'ROW-002', fromStatus: 'needs_review', toStatus: 'auto_rejected', scoreDelta: 0 },
    ]);
  });
});
