import type {
  CriterionScore,
  DeterministicFailure,
  DeterministicRulesConfig,
  EvalMode,
  HumanVerdict,
  RubricCriterion,
  RoutingStatus,
} from '@/lib/eval/types';

export type StudioView = 'pipeline' | 'queue' | 'rubric' | 'audit';
export type RowStatusFilter = 'all' | 'pass' | 'esc' | 'fail';
export type RowRangeFilter = 'all' | '1-10' | '11-18';

export interface StudioDataset {
  id: number; name: string; description: string; sourceType: 'seed' | 'csv' | 'jsonl';
  rowCount: number; goldCount: number; createdAt: string;
}

export interface StudioRubric {
  id: number; name: string; version: number; criteria: RubricCriterion[];
  passThreshold: number; confidenceThreshold: number;
  deterministicRules: DeterministicRulesConfig; autoRejectHighConfidence: boolean; createdAt: string;
}

interface StudioRunMetrics {
  totalRows: number; passedCount: number; passRate: number; pendingReviewCount: number;
  escalatedCount: number; escalationRate: number; autoApprovedCount: number;
  autoRejectedCount: number; humanApprovedCount: number; humanRejectedCount: number;
  reviewedCount: number; agreementCount: number; agreementRate: number | null;
  overrideCount: number; overrideRate: number | null; averageScore: number; averageConfidence: number;
}

export interface StudioRunSummary {
  id: number; datasetId: number; datasetName: string; rubricId: number; rubricName: string;
  rubricVersion: number; mode: EvalMode; modelName: string; status: 'running' | 'completed' | 'failed';
  totalRows: number; passedCount: number; escalatedCount: number; createdAt: string;
  completedAt: string | null; metrics: StudioRunMetrics;
}

export interface StudioResultRow {
  id: number; runId: number; rowId: number; externalRowId: string; inputText: string;
  contextText: string; modelOutput: string; referenceAnswer: string | null; isGold: boolean;
  goldAnswer: string | null; deterministicPassed: boolean; judgeRawValid: boolean;
  deterministicFailures: DeterministicFailure[]; criterionScores: CriterionScore[];
  totalScore: number; confidence: number; judgeRationale: string; routingStatus: RoutingStatus;
  humanVerdict: HumanVerdict; humanRationale: string | null; reviewedAt: string | null; createdAt: string;
}

export interface StudioRunDetail {
  run: Omit<StudioRunSummary, 'metrics'>; rubric: StudioRubric;
  metrics: StudioRunMetrics; results: StudioResultRow[];
}

export interface StudioInitialData {
  datasets: StudioDataset[]; rubrics: StudioRubric[]; runs: StudioRunSummary[];
  initialRunDetail: StudioRunDetail | null; auditCount: number;
}
