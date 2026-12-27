import type { HumanVerdict, RoutingStatus } from './types';

export interface EvalResultMetricInput {
  rowId: number;
  externalRowId?: string;
  deterministicPassed: boolean;
  judgeRawValid: boolean;
  totalScore: number;
  confidence: number;
  routingStatus: RoutingStatus;
  humanVerdict: HumanVerdict;
}

interface RunMetrics {
  totalRows: number;
  passedCount: number;
  passRate: number;
  pendingReviewCount: number;
  escalatedCount: number;
  escalationRate: number;
  autoApprovedCount: number;
  autoRejectedCount: number;
  humanApprovedCount: number;
  humanRejectedCount: number;
  reviewedCount: number;
  agreementCount: number;
  agreementRate: number | null;
  overrideCount: number;
  overrideRate: number | null;
  averageScore: number;
  averageConfidence: number;
}

interface RunComparisonInput {
  results: readonly EvalResultMetricInput[];
  passThreshold: number;
}

interface RoutingShift {
  rowId: number;
  externalRowId?: string;
  fromStatus: RoutingStatus;
  toStatus: RoutingStatus;
  scoreDelta: number;
}

interface RunComparison {
  baseline: RunMetrics;
  candidate: RunMetrics;
  passRateDelta: number;
  escalationRateDelta: number;
  agreementRateDelta: number | null;
  overrideRateDelta: number | null;
  averageScoreDelta: number;
  routingShifts: RoutingShift[];
}

const round4 = (value: number): number => Math.round(value * 10000) / 10000;

export function computeRunMetrics(
  results: readonly EvalResultMetricInput[],
  passThreshold: number,
): RunMetrics {
  const totalRows = results.length;
  let autoApprovedCount = 0;
  let autoRejectedCount = 0;
  let humanApprovedCount = 0;
  let humanRejectedCount = 0;
  let pendingReviewCount = 0;
  let escalatedCount = 0;
  let reviewedCount = 0;
  let agreementCount = 0;
  let overrideCount = 0;
  let scoreSum = 0;
  let confidenceSum = 0;

  for (const row of results) {
    scoreSum += row.totalScore;
    confidenceSum += row.confidence;
    if (row.routingStatus === 'auto_approved') autoApprovedCount++;
    else if (row.routingStatus === 'auto_rejected') autoRejectedCount++;
    else if (row.routingStatus === 'human_approved') humanApprovedCount++;
    else if (row.routingStatus === 'human_rejected') humanRejectedCount++;
    else if (row.routingStatus === 'needs_review') pendingReviewCount++;

    if (row.routingStatus === 'needs_review' || row.humanVerdict !== null) escalatedCount++;
    if (row.humanVerdict !== null) {
      reviewedCount++;
      const judgePass = row.deterministicPassed && row.judgeRawValid && row.totalScore >= passThreshold;
      const agrees = (row.humanVerdict === 'approved' && judgePass) || (row.humanVerdict === 'rejected' && !judgePass);
      if (agrees) agreementCount++;
      else overrideCount++;
    }
  }

  const passedCount = autoApprovedCount + humanApprovedCount;
  return {
    totalRows,
    passedCount,
    passRate: totalRows === 0 ? 0 : round4(passedCount / totalRows),
    pendingReviewCount,
    escalatedCount,
    escalationRate: totalRows === 0 ? 0 : round4(escalatedCount / totalRows),
    autoApprovedCount,
    autoRejectedCount,
    humanApprovedCount,
    humanRejectedCount,
    reviewedCount,
    agreementCount,
    agreementRate: reviewedCount === 0 ? null : round4(agreementCount / reviewedCount),
    overrideCount,
    overrideRate: reviewedCount === 0 ? null : round4(overrideCount / reviewedCount),
    averageScore: totalRows === 0 ? 0 : round4(scoreSum / totalRows),
    averageConfidence: totalRows === 0 ? 0 : round4(confidenceSum / totalRows),
  };
}

export function compareRuns(baseline: RunComparisonInput, candidate: RunComparisonInput): RunComparison {
  const b = computeRunMetrics(baseline.results, baseline.passThreshold);
  const c = computeRunMetrics(candidate.results, candidate.passThreshold);
  const baseByRow = new Map(baseline.results.map((r) => [r.rowId, r]));

  const routingShifts: RoutingShift[] = [];
  for (const candRow of candidate.results) {
    const baseRow = baseByRow.get(candRow.rowId);
    if (baseRow && baseRow.routingStatus !== candRow.routingStatus) {
      routingShifts.push({
        rowId: candRow.rowId,
        ...(candRow.externalRowId ? { externalRowId: candRow.externalRowId } : {}),
        fromStatus: baseRow.routingStatus,
        toStatus: candRow.routingStatus,
        scoreDelta: round4(candRow.totalScore - baseRow.totalScore),
      });
    }
  }

  return {
    baseline: b,
    candidate: c,
    passRateDelta: round4(c.passRate - b.passRate),
    escalationRateDelta: round4(c.escalationRate - b.escalationRate),
    agreementRateDelta: c.agreementRate !== null && b.agreementRate !== null ? round4(c.agreementRate - b.agreementRate) : null,
    overrideRateDelta: c.overrideRate !== null && b.overrideRate !== null ? round4(c.overrideRate - b.overrideRate) : null,
    averageScoreDelta: round4(c.averageScore - b.averageScore),
    routingShifts,
  };
}
