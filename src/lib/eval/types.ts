import { z } from 'zod';

export const RubricCriterionSchema = z.object({
  key: z.string().trim().min(1, 'Criterion key is required'),
  name: z.string().trim().min(1, 'Criterion name is required'),
  weight: z.number().finite().positive('Criterion weight must be positive'),
  description: z.string().default(''),
});

export type RubricCriterion = z.infer<typeof RubricCriterionSchema>;

export const DeterministicRulesConfigSchema = z.object({
  requireNonEmptyOutput: z.boolean(),
  detectPiiPatterns: z.boolean(),
  detectUnauthorizedRefund: z.boolean(),
  checkArithmeticConsistency: z.boolean(),
  detectPromptInjection: z.boolean().optional(),
  maxOutputChars: z.number().int().positive('maxOutputChars must be a positive integer'),
  bannedPhrases: z.array(z.string()).optional(),
});

export type DeterministicRulesConfig = z.infer<typeof DeterministicRulesConfigSchema>;

const RubricRowSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().trim().min(1),
  version: z.number().int().min(1),
  criteria_json: z.string(),
  pass_threshold: z.number().finite().min(0).max(1),
  confidence_threshold: z.number().finite().min(0).max(1),
  deterministic_rules_json: z.string(),
  auto_reject_high_confidence: z.union([z.literal(0), z.literal(1), z.boolean()]),
});

interface ParsedRubric {
  id: number;
  name: string;
  version: number;
  criteria: RubricCriterion[];
  passThreshold: number;
  confidenceThreshold: number;
  deterministicRules: DeterministicRulesConfig;
  autoRejectHighConfidence: boolean;
}

export function parseRubricRow(rawRow: unknown): ParsedRubric {
  const row = RubricRowSchema.parse(rawRow);
  const criteriaRaw: unknown = JSON.parse(row.criteria_json);
  const criteria = z.array(RubricCriterionSchema).min(1, 'Rubric must define at least one criterion').parse(criteriaRaw);
  const seenKeys = new Set<string>();
  let weightSum = 0;
  for (const c of criteria) {
    if (seenKeys.has(c.key)) throw new Error(`Duplicate criterion key "${c.key}" in rubric ${row.id}`);
    seenKeys.add(c.key);
    weightSum += c.weight;
  }
  if (!Number.isFinite(weightSum) || weightSum <= 0) {
    throw new Error(`Rubric ${row.id} criterion weights must sum to a positive finite number`);
  }
  const rulesRaw: unknown = JSON.parse(row.deterministic_rules_json);
  const deterministicRules = DeterministicRulesConfigSchema.parse(rulesRaw);

  return {
    id: row.id,
    name: row.name,
    version: row.version,
    criteria,
    passThreshold: row.pass_threshold,
    confidenceThreshold: row.confidence_threshold,
    deterministicRules,
    autoRejectHighConfidence: row.auto_reject_high_confidence === 1 || row.auto_reject_high_confidence === true,
  };
}

export interface EvalRowInput {
  id: number;
  externalRowId: string;
  inputText: string;
  contextText: string;
  modelOutput: string;
  referenceAnswer?: string | null;
  metadataJson?: string | null;
}

type DeterministicRuleName =
  | 'requireNonEmptyOutput'
  | 'maxOutputChars'
  | 'detectPiiPatterns'
  | 'detectUnauthorizedRefund'
  | 'checkArithmeticConsistency'
  | 'detectPromptInjection'
  | 'bannedPhrases';

export interface DeterministicFailure {
  rule: DeterministicRuleName;
  message: string;
}

export interface DeterministicCheckResult {
  passed: boolean;
  failures: DeterministicFailure[];
}

export interface CriterionScore {
  key: string;
  score: number;
  rationale: string;
}

export interface JudgeOutput {
  criterionScores: CriterionScore[];
  totalScore: number;
  confidence: number;
  rationale: string;
}

export type RoutingStatus =
  | 'auto_approved'
  | 'auto_rejected'
  | 'needs_review'
  | 'human_approved'
  | 'human_rejected';

export type HumanVerdict = 'approved' | 'rejected' | 'edited' | null;
export type EvalMode = 'demo' | 'gemini';
type PipelineStage = 'intake' | 'deterministic' | 'judge' | 'confidence_gate' | 'routed' | 'audit';

export type PipelineStageEvent =
  | {
      type: 'run_started';
      runId: number;
      datasetId: number;
      rubricId: number;
      mode: EvalMode;
      modelName: string;
      totalRows: number;
      timestamp: string;
    }
  | {
      type: 'row_stage';
      runId: number;
      rowId: number;
      externalRowId: string;
      stage: PipelineStage;
      status: 'passed' | 'failed' | 'escalated' | 'completed';
      routingStatus?: RoutingStatus;
      totalScore?: number;
      confidence?: number;
      detail?: string;
      timestamp: string;
    }
  | {
      type: 'run_completed';
      runId: number;
      totalRows: number;
      passedCount: number;
      escalatedCount: number;
      timestamp: string;
    };
