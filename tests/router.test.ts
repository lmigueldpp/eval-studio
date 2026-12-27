import { describe, expect, it } from 'vitest';
import { routeEvaluation, type RoutingInput } from '@/lib/eval/router';

const BASE_PASS: RoutingInput = {
  deterministicPassed: true,
  judgeRawValid: true,
  totalScore: 0.9,
  confidence: 0.9,
  passThreshold: 0.75,
  confidenceThreshold: 0.78,
  autoRejectHighConfidence: false,
};

describe('routeEvaluation (5-branch fail-closed policy)', () => {
  it('routes deterministic failure to needs_review even with high score and confidence', () => {
    expect(routeEvaluation({ ...BASE_PASS, deterministicPassed: false, autoRejectHighConfidence: true })).toEqual({
      routingStatus: 'needs_review',
      reason: 'deterministic_failure',
    });
  });

  it('routes invalid judge or NaN score/confidence to needs_review', () => {
    expect(routeEvaluation({ ...BASE_PASS, judgeRawValid: false })).toEqual({ routingStatus: 'needs_review', reason: 'judge_invalid' });
    expect(routeEvaluation({ ...BASE_PASS, totalScore: Number.NaN })).toEqual({ routingStatus: 'needs_review', reason: 'judge_invalid' });
    expect(routeEvaluation({ ...BASE_PASS, confidence: Number.POSITIVE_INFINITY })).toEqual({ routingStatus: 'needs_review', reason: 'judge_invalid' });
  });

  it('enforces exact confidence threshold boundary at 0.78 (0.7799 escalates, 0.78 passes)', () => {
    expect(routeEvaluation({ ...BASE_PASS, confidence: 0.7799, totalScore: 0.99, autoRejectHighConfidence: true })).toEqual({
      routingStatus: 'needs_review',
      reason: 'low_confidence',
    });
    expect(routeEvaluation({ ...BASE_PASS, confidence: 0.78, totalScore: 0.75 })).toEqual({
      routingStatus: 'auto_approved',
      reason: 'auto_approved',
    });
  });

  it('enforces exact pass threshold boundary at 0.75 (0.7499 fails pass, 0.75 auto_approves)', () => {
    expect(routeEvaluation({ ...BASE_PASS, confidence: 0.78, totalScore: 0.7499, autoRejectHighConfidence: false })).toEqual({
      routingStatus: 'needs_review',
      reason: 'below_pass_threshold',
    });
    expect(routeEvaluation({ ...BASE_PASS, confidence: 0.78, totalScore: 0.7499, autoRejectHighConfidence: true })).toEqual({
      routingStatus: 'auto_rejected',
      reason: 'high_confidence_reject',
    });
    expect(routeEvaluation({ ...BASE_PASS, confidence: 0.85, totalScore: 0.75 })).toEqual({
      routingStatus: 'auto_approved',
      reason: 'auto_approved',
    });
  });
});
