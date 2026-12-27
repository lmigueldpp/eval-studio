import { z } from 'zod';
import type { CriterionScore, JudgeOutput, RubricCriterion } from './types';

export const JudgeOutputSchema = z.object({
  criterion_scores: z
    .array(
      z.object({
        key: z.string().trim().min(1, 'Criterion score key is required'),
        score: z.number().finite().min(0).max(1),
        rationale: z.string().trim().min(1, 'Criterion rationale is required'),
      }),
    )
    .min(1, 'At least one criterion score is required'),
  confidence: z.number().finite().min(0).max(1),
  rationale: z.string().trim().min(1, 'Overall rationale is required'),
});

type ParseJudgeResult = { ok: true; value: JudgeOutput } | { ok: false; error: string };

export function parseJudgeJsonString(
  rawText: string,
  criteria: readonly RubricCriterion[],
): ParseJudgeResult {
  if (rawText.trim().length === 0) {
    return { ok: false, error: 'Judge returned empty output' };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    return { ok: false, error: `Invalid judge JSON: ${err instanceof Error ? err.message : 'parse failure'}` };
  }

  const validated = JudgeOutputSchema.safeParse(parsedJson);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    return {
      ok: false,
      error: `Judge schema mismatch: ${issue ? `${issue.path.join('.') || 'root'}: ${issue.message}` : 'invalid payload'}`,
    };
  }

  const expectedKeys = new Set(criteria.map((c) => c.key));
  const scoreMap = new Map<string, CriterionScore>();
  for (const item of validated.data.criterion_scores) {
    if (!expectedKeys.has(item.key)) return { ok: false, error: `Unknown criterion key "${item.key}"` };
    if (scoreMap.has(item.key)) return { ok: false, error: `Duplicate criterion key "${item.key}"` };
    scoreMap.set(item.key, { key: item.key, score: item.score, rationale: item.rationale });
  }

  let weightSum = 0;
  let weightedSum = 0;
  const orderedScores: CriterionScore[] = [];
  for (const criterion of criteria) {
    const entry = scoreMap.get(criterion.key);
    if (!entry) return { ok: false, error: `Missing criterion key "${criterion.key}"` };
    orderedScores.push(entry);
    weightSum += criterion.weight;
    weightedSum += entry.score * criterion.weight;
  }

  if (!Number.isFinite(weightSum) || weightSum <= 0) {
    return { ok: false, error: 'Rubric weights must sum to a positive finite number' };
  }

  return {
    ok: true,
    value: {
      criterionScores: orderedScores,
      totalScore: Math.round(Math.min(1, Math.max(0, weightedSum / weightSum)) * 10000) / 10000,
      confidence: validated.data.confidence,
      rationale: validated.data.rationale,
    },
  };
}
