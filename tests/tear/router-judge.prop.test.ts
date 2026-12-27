import { describe, expect } from 'vitest';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/vitest';
import { parseJudgeJsonString } from '@/lib/eval/judge-schema';
import { computeRunMetrics } from '@/lib/eval/metrics';
import { routeEvaluation } from '@/lib/eval/router';
import type { HumanVerdict, RoutingStatus, RubricCriterion } from '@/lib/eval/types';

const RUBRIC_CRITERIA: readonly RubricCriterion[] = [
  { key: 'factual', name: 'Factual', weight: 0.5, description: 'Grounded' },
  { key: 'policy', name: 'Policy', weight: 0.3, description: 'Compliant' },
  { key: 'format', name: 'Format', weight: 0.2, description: 'Clear' },
];

const unitScoreGen = gen.oneOf(
  gen.float64({ min: 0, max: 1 }),
  gen.constantFrom(0, 0.5, 0.7499, 0.75, 0.7799, 0.78, 1),
);

const maybeBadNumberGen = gen.oneOf(
  unitScoreGen,
  gen.float64({ min: -2, max: 2, allowNan: true, allowInfinity: true }),
  gen.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.01, 1.01),
);

const rawJudgePayloadGen = gen.oneOf(
  // Valid payload
  gen.record({
    scores: gen.tuple(unitScoreGen, unitScoreGen, unitScoreGen),
    confidence: unitScoreGen,
    rationale: gen.constantFrom('Grounded response.', 'Minor caveat.'),
  }).map(({ scores, confidence, rationale }) =>
    JSON.stringify({
      criterion_scores: RUBRIC_CRITERIA.map((c, idx) => ({
        key: c.key,
        score: scores[idx],
        rationale: 'ok',
      })),
      confidence,
      rationale,
    }),
  ),
  // Malformed JSON / empty / primitive
  gen.constantFrom('', '   ', '{not-json', 'null', '[]', '42', '{"criterion_scores":[]}'),
  // Duplicate keys
  gen.record({ s1: unitScoreGen, s2: unitScoreGen, conf: unitScoreGen }).map(({ s1, s2, conf }) =>
    JSON.stringify({
      criterion_scores: [
        { key: 'factual', score: s1, rationale: 'a' },
        { key: 'factual', score: s2, rationale: 'b' },
        { key: 'policy', score: s1, rationale: 'c' },
      ],
      confidence: conf,
      rationale: 'dup',
    }),
  ),
  // Missing key or unknown key
  gen.constantFrom(
    JSON.stringify({
      criterion_scores: [
        { key: 'factual', score: 0.9, rationale: 'a' },
        { key: 'policy', score: 0.9, rationale: 'b' },
      ],
      confidence: 0.9,
      rationale: 'missing format',
    }),
    JSON.stringify({
      criterion_scores: [
        { key: 'factual', score: 0.9, rationale: 'a' },
        { key: 'policy', score: 0.9, rationale: 'b' },
        { key: 'unknown', score: 0.9, rationale: 'c' },
      ],
      confidence: 0.9,
      rationale: 'unknown key',
    }),
  ),
  // Out-of-range or NaN serialized values
  gen.constantFrom(-0.1, 1.1, 'NaN', null).map((bad) =>
    JSON.stringify({
      criterion_scores: [
        { key: 'factual', score: bad, rationale: 'a' },
        { key: 'policy', score: 0.8, rationale: 'b' },
        { key: 'format', score: 0.8, rationale: 'c' },
      ],
      confidence: 0.9,
      rationale: 'bad score',
    }),
  ),
);

describe('router, judge schema, and metrics invariants (PBT)', () => {
  propTest(
    'parseJudgeJsonString enforces strict schema, key set, and [0, 1] bounds',
    property(rawJudgePayloadGen, (rawText, cx) => {
      const parsed = parseJudgeJsonString(rawText, RUBRIC_CRITERIA);
      cx.collect(parsed.ok ? 'judge-valid' : 'judge-invalid');

      if (parsed.ok) {
        expect(parsed.value.criterionScores).toHaveLength(RUBRIC_CRITERIA.length);
        expect(parsed.value.criterionScores.map((c) => c.key)).toEqual(RUBRIC_CRITERIA.map((c) => c.key));
        expect(Number.isFinite(parsed.value.totalScore)).toBe(true);
        expect(parsed.value.totalScore).toBeGreaterThanOrEqual(0);
        expect(parsed.value.totalScore).toBeLessThanOrEqual(1);
        expect(Number.isFinite(parsed.value.confidence)).toBe(true);
        expect(parsed.value.confidence).toBeGreaterThanOrEqual(0);
        expect(parsed.value.confidence).toBeLessThanOrEqual(1);
      } else {
        expect(parsed.error.trim().length).toBeGreaterThan(0);
      }
    })
      .cover('judge-valid', 10)
      .cover('judge-invalid', 30),
  );

  propTest(
    'routeEvaluation never fails open to auto_approved across arbitrary inputs',
    property(
      gen.bool(),
      gen.bool(),
      maybeBadNumberGen,
      maybeBadNumberGen,
      unitScoreGen,
      unitScoreGen,
      gen.bool(),
      (
        deterministicPassed,
        judgeRawValid,
        totalScore,
        confidence,
        passThreshold,
        confidenceThreshold,
        autoRejectHighConfidence,
        cx,
      ) => {
        const decision = routeEvaluation({
          deterministicPassed,
          judgeRawValid,
          totalScore,
          confidence,
          passThreshold,
          confidenceThreshold,
          autoRejectHighConfidence,
        });

        cx.collect(decision.routingStatus);

        const mustNotAutoApprove =
          !deterministicPassed ||
          !judgeRawValid ||
          !Number.isFinite(totalScore) ||
          !Number.isFinite(confidence) ||
          !Number.isFinite(passThreshold) ||
          !Number.isFinite(confidenceThreshold) ||
          confidence < confidenceThreshold ||
          totalScore < passThreshold;

        if (mustNotAutoApprove) {
          expect(decision.routingStatus).not.toBe('auto_approved');
        }
        if (!deterministicPassed || !judgeRawValid || !Number.isFinite(totalScore) || !Number.isFinite(confidence)) {
          expect(decision.routingStatus).toBe('needs_review');
        }
      },
    )
      .cover('auto_approved', 1)
      .cover('needs_review', 30),
  );

  propTest(
    'composed judge -> router -> metrics never produces NaN/Infinity and bounds rates in [0, 1]',
    property(
      gen.array(
        gen.record({
          deterministicPassed: gen.bool(),
          rawJudge: rawJudgePayloadGen,
          humanVerdict: gen.constantFrom<HumanVerdict>(null, 'approved', 'rejected', 'edited'),
        }),
        { minLength: 0, maxLength: 6 },
      ),
      gen.constantFrom(0.5, 0.75, 0.9),
      gen.constantFrom(0.6, 0.78, 0.95),
      gen.bool(),
      (items, passThreshold, confidenceThreshold, autoRejectHighConfidence, cx) => {
        cx.collect(items.length === 0 ? 'empty-run' : 'non-empty-run');

        const metricInputs = items.map((item, idx) => {
          const parsed = parseJudgeJsonString(item.rawJudge, RUBRIC_CRITERIA);
          const totalScore = parsed.ok ? parsed.value.totalScore : 0;
          const confidence = parsed.ok ? parsed.value.confidence : 0;
          const decision = routeEvaluation({
            deterministicPassed: item.deterministicPassed,
            judgeRawValid: parsed.ok,
            totalScore,
            confidence,
            passThreshold,
            confidenceThreshold,
            autoRejectHighConfidence,
          });

          if (!item.deterministicPassed || !parsed.ok) {
            expect(decision.routingStatus).toBe('needs_review');
          }

          let routingStatus: RoutingStatus = decision.routingStatus;
          if (item.humanVerdict === 'approved' || item.humanVerdict === 'edited') {
            routingStatus = 'human_approved';
          } else if (item.humanVerdict === 'rejected') {
            routingStatus = 'human_rejected';
          }

          return {
            rowId: idx + 1,
            deterministicPassed: item.deterministicPassed,
            judgeRawValid: parsed.ok,
            totalScore,
            confidence,
            routingStatus,
            humanVerdict: item.humanVerdict,
          };
        });

        const metrics = computeRunMetrics(metricInputs, passThreshold);

        expect(metrics.totalRows).toBe(items.length);
        expect(metrics.passedCount).toBe(metrics.autoApprovedCount + metrics.humanApprovedCount);
        expect(
          metrics.autoApprovedCount +
            metrics.autoRejectedCount +
            metrics.humanApprovedCount +
            metrics.humanRejectedCount +
            metrics.pendingReviewCount,
        ).toBe(metrics.totalRows);
        expect(metrics.agreementCount + metrics.overrideCount).toBe(metrics.reviewedCount);

        for (const val of [
          metrics.passRate,
          metrics.escalationRate,
          metrics.averageScore,
          metrics.averageConfidence,
        ]) {
          expect(Number.isFinite(val)).toBe(true);
          expect(val).toBeGreaterThanOrEqual(0);
          expect(val).toBeLessThanOrEqual(1);
        }

        if (metrics.reviewedCount === 0) {
          expect(metrics.agreementRate).toBeNull();
          expect(metrics.overrideRate).toBeNull();
        } else {
          expect(Number.isFinite(metrics.agreementRate!)).toBe(true);
          expect(Number.isFinite(metrics.overrideRate!)).toBe(true);
          expect(metrics.agreementRate!).toBeGreaterThanOrEqual(0);
          expect(metrics.agreementRate!).toBeLessThanOrEqual(1);
          expect(metrics.overrideRate!).toBeGreaterThanOrEqual(0);
          expect(metrics.overrideRate!).toBeLessThanOrEqual(1);
        }
      },
    )
      .cover('empty-run', 5)
      .cover('non-empty-run', 50),
  );
});
