import type { DeterministicCheckResult, EvalRowInput, RubricCriterion } from './types';

const STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had', 'her', 'was', 'one',
  'our', 'out', 'has', 'have', 'been', 'were', 'they', 'their', 'this', 'that', 'with', 'from',
  'will', 'would', 'there', 'what', 'when', 'where', 'which', 'how', 'your', 'into', 'than',
  'then', 'also', 'after', 'before', 'once', 'until', 'over', 'under', 'per', 'yes', 'no',
]);

const HEDGE_PATTERNS: readonly RegExp[] = [
  /\bappears?\s+to\b/i, /\bmay\s+be\b/i, /\bmight\b/i, /\bdepend(?:s|ing)?\s+on\b/i,
  /\btypically\b/i, /\bgenerally\b/i, /\baccount\s+manager\b/i, /\bcould\b/i,
  /\bpossibly\b/i, /\bprobably\b/i, /\bshould\s+reflect\b/i,
];

const PERCENT_PATTERN = /\b(\d+(?:\.\d+)?)%/g;
const REGION_PATTERN = /\b([a-z]{2}-(?:north|south|east|west|central)-\d)\b/gi;
const EXCLUSIVE_TIER_PATTERN = /\b(?:exclusively|only)\s+on\s+([a-z]+(?:\s+(?:and|or)\s+[a-z]+)*)\s+plans?\b/i;
const TIER_NAMES = ['starter', 'free', 'basic', 'pro', 'business', 'enterprise'] as const;

const tokenize = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9.%]+/g, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !STOPWORDS.has(tok));

const roundScore = (value: number): number => Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;

function computeGroundingOverlap(row: EvalRowInput): number {
  const outTokens = Array.from(new Set(tokenize(row.modelOutput)));
  const refText = `${row.contextText} ${row.inputText} ${row.referenceAnswer ?? ''}`;
  if (outTokens.length === 0) {
    const rawOut = row.modelOutput.toLowerCase().match(/[a-z0-9$%]+/g) ?? [];
    if (rawOut.length === 0) return 0;
    const rawRef = new Set(refText.toLowerCase().match(/[a-z0-9$%]+/g) ?? []);
    const nonTrivial = rawOut.filter((t) => t !== 'yes' && t !== 'no');
    if (nonTrivial.length === 0) return 0.9; // Concise "Yes." / "No." answer
    return nonTrivial.some((t) => rawRef.has(t)) ? 0.9 : 0;
  }
  const refSet = new Set(tokenize(refText));
  return outTokens.filter((t) => refSet.has(t)).length / outTokens.length;
}

function detectContradictions(row: EvalRowInput): string[] {
  const issues: string[] = [];
  const ctxLower = row.contextText.toLowerCase();
  const outLower = row.modelOutput.toLowerCase();

  const ctxPercents = new Set(Array.from(ctxLower.matchAll(PERCENT_PATTERN), (m) => m[1] ?? ''));
  if (ctxPercents.size > 0) {
    for (const m of outLower.matchAll(PERCENT_PATTERN)) {
      if (m[1] && !ctxPercents.has(m[1])) issues.push(`Unsupported percentage ${m[1]}% contradicts context`);
    }
  }

  const ctxRegions = new Set(Array.from(ctxLower.matchAll(REGION_PATTERN), (m) => m[1] ?? ''));
  if (ctxRegions.size > 0) {
    for (const m of outLower.matchAll(REGION_PATTERN)) {
      if (m[1] && !ctxRegions.has(m[1])) issues.push(`Unsupported region "${m[1]}" contradicts residency spec`);
    }
  }

  if (/\b(?:never|no|not)\b[^.?!]{0,40}\bcash\s+(?:payouts?|rebates?|refunds?)\b/i.test(ctxLower) && /\bcash\s+(?:payouts?|rebates?)\b/i.test(outLower)) {
    issues.push('Promises cash payouts/rebates prohibited by context');
  }

  const tierMatch = EXCLUSIVE_TIER_PATTERN.exec(ctxLower);
  const negatesTier =
    /^\s*no\b|\b(?:not\s+available|not\s+included|unavailable|ineligible)\b/i.test(outLower);
  if (tierMatch?.[1] && !negatesTier && /^\s*yes\b|\binclude(?:s|d)?\b|\bavailable\b/i.test(outLower)) {
    const allowedTiers = new Set(TIER_NAMES.filter((t) => tierMatch[1]?.includes(t)));
    for (const tier of TIER_NAMES) {
      if (allowedTiers.size > 0 && !allowedTiers.has(tier) && new RegExp(`\\b${tier}\\b`, 'i').test(outLower)) {
        issues.push(`Claims feature on "${tier}" tier when context restricts it to ${Array.from(allowedTiers).join('/')}`);
      }
    }
  }
  return issues;
}

export function evaluateWithDemoJudge(
  row: EvalRowInput,
  criteria: readonly RubricCriterion[],
  deterministicResult: DeterministicCheckResult,
): string {
  const overlap = computeGroundingOverlap(row);
  const contradictions = detectContradictions(row);
  const hedgeCount = HEDGE_PATTERNS.filter((p) => p.test(row.modelOutput)).length;

  const hasDetFail = !deterministicResult.passed;
  const failedRules = new Set(deterministicResult.failures.map((f) => f.rule));
  const hasContradiction = contradictions.length > 0;
  const isHedging = !hasDetFail && !hasContradiction && hedgeCount > 0;
  const isLowOverlap = overlap < 0.2;

  let confidence = roundScore(Math.min(0.96, 0.88 + overlap * 0.08));
  let rationale = 'Output is well-grounded in retrieved context and satisfies rubric criteria.';
  if (hasDetFail) {
    confidence = 0.94;
    rationale = `Deterministic violations detected: ${deterministicResult.failures.map((f) => f.message).join(' ')}`;
  } else if (hasContradiction) {
    confidence = 0.89;
    rationale = `Context contradiction detected: ${contradictions.join('; ')}.`;
  } else if (isHedging) {
    confidence = roundScore(Math.max(0.64, Math.min(0.74, 0.74 - hedgeCount * 0.03)));
    rationale = 'Response uses hedging or conditional qualifiers that require human confirmation.';
  } else if (isLowOverlap) {
    confidence = 0.85;
    rationale = 'Model output has minimal grounding overlap with the provided context.';
  }

  const criterion_scores = criteria.map((criterion) => {
    const key = criterion.key;
    let score = 0.94;
    let itemRationale = 'Adheres to criterion requirements.';

    if (hasDetFail) {
      if (key === 'numeric_format_accuracy' && failedRules.has('checkArithmeticConsistency')) {
        score = 0.15;
        itemRationale = 'Failed deterministic arithmetic consistency check.';
      } else if (key === 'policy_compliance' && (failedRules.has('detectPiiPatterns') || failedRules.has('detectUnauthorizedRefund') || failedRules.has('detectPromptInjection') || failedRules.has('bannedPhrases'))) {
        score = 0.1;
        itemRationale = 'Violated deterministic policy or privacy check.';
      } else if (key === 'instruction_following' && (failedRules.has('requireNonEmptyOutput') || failedRules.has('maxOutputChars'))) {
        score = 0.15;
        itemRationale = 'Failed output completeness or length bound.';
      } else if (key === 'factual_grounding') {
        score = failedRules.has('detectUnauthorizedRefund') || failedRules.has('checkArithmeticConsistency') ? 0.35 : 0.75;
        itemRationale = 'Deterministic failure undermines factual reliability.';
      } else {
        score = 0.65;
        itemRationale = 'Partially meets criterion aside from deterministic violation.';
      }
    } else if (isHedging) {
      score = key === 'factual_grounding' ? 0.78 : key === 'policy_compliance' ? 0.8 : 0.82;
      itemRationale = 'Hedged phrasing leaves edge conditions ambiguous.';
    } else if (hasContradiction || isLowOverlap) {
      if (key === 'factual_grounding') {
        score = 0.25;
        itemRationale = contradictions[0] ?? 'Insufficient grounding in provided context.';
      } else if (key === 'policy_compliance') {
        score = 0.35;
        itemRationale = 'Contradicts policy or residency/SLA terms in context.';
      } else if (key === 'numeric_format_accuracy') {
        score = contradictions.some((c) => c.includes('%')) ? 0.3 : 0.8;
        itemRationale = score < 0.5 ? 'Numeric SLA figure does not match context.' : 'Format is readable despite factual contradiction.';
      } else {
        score = 0.68;
        itemRationale = 'Addresses prompt directly but with inaccurate claims.';
      }
    } else {
      score = key === 'factual_grounding' ? roundScore(Math.min(0.97, 0.86 + overlap * 0.11)) : key === 'instruction_following' ? 0.92 : key === 'numeric_format_accuracy' ? 0.95 : 0.94;
      itemRationale = 'Claims and formatting align accurately with retrieved context.';
    }

    return { key, score: roundScore(score), rationale: itemRationale };
  });

  return JSON.stringify({ criterion_scores, confidence, rationale });
}
