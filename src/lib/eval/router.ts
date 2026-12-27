import type { RoutingStatus } from './types';

export interface RoutingInput {
  deterministicPassed: boolean;
  judgeRawValid: boolean;
  totalScore: number;
  confidence: number;
  passThreshold: number;
  confidenceThreshold: number;
  autoRejectHighConfidence: boolean;
}

type RoutingReason =
  | 'deterministic_failure'
  | 'judge_invalid'
  | 'low_confidence'
  | 'auto_approved'
  | 'high_confidence_reject'
  | 'below_pass_threshold';

interface RoutingDecision {
  routingStatus: RoutingStatus;
  reason: RoutingReason;
}

export function routeEvaluation(input: RoutingInput): RoutingDecision {
  if (!input.deterministicPassed) {
    return { routingStatus: 'needs_review', reason: 'deterministic_failure' };
  }
  if (
    !input.judgeRawValid ||
    !Number.isFinite(input.totalScore) ||
    !Number.isFinite(input.confidence) ||
    !Number.isFinite(input.passThreshold) ||
    !Number.isFinite(input.confidenceThreshold)
  ) {
    return { routingStatus: 'needs_review', reason: 'judge_invalid' };
  }
  if (input.confidence < input.confidenceThreshold) {
    return { routingStatus: 'needs_review', reason: 'low_confidence' };
  }
  if (input.totalScore >= input.passThreshold) {
    return { routingStatus: 'auto_approved', reason: 'auto_approved' };
  }
  return input.autoRejectHighConfidence
    ? { routingStatus: 'auto_rejected', reason: 'high_confidence_reject' }
    : { routingStatus: 'needs_review', reason: 'below_pass_threshold' };
}
