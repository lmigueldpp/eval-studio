'use client';

import { useEffect, useMemo, useState } from 'react';
import { SelectField } from '@/components/ui-primitives';
import { ApiClientError, compareEvalRuns } from '@/lib/api-client';
import type { DeterministicRulesConfig, RoutingStatus, RubricCriterion } from '@/lib/eval/types';
import { formatSignedDelta, normalizeCriterionWeights } from '@/lib/studio/formatters';
import type { CreateRubricInput, StudioRubric, StudioRunComparison } from '@/lib/studio/types';
import { useStudio } from './studio-provider';

const RULE_LABELS: ReadonlyArray<{ key: keyof Omit<DeterministicRulesConfig, 'maxOutputChars' | 'bannedPhrases'>; label: string }> = [
  { key: 'requireNonEmptyOutput', label: 'Require Non-Empty Output' },
  { key: 'detectPiiPatterns', label: 'Detect PII Patterns' },
  { key: 'detectUnauthorizedRefund', label: 'Detect Unauthorized Refunds' },
  { key: 'checkArithmeticConsistency', label: 'Check Arithmetic Consistency' },
];

const ROUTING_SHORT: Record<RoutingStatus, string> = {
  auto_approved: '■ PASS',
  human_approved: '■ APPR',
  needs_review: '◐ ESC',
  auto_rejected: '◆ FAIL',
  human_rejected: '× REJ',
};

const STATUS_RANK: Record<RoutingStatus, number> = {
  auto_approved: 2,
  human_approved: 2,
  needs_review: 1,
  auto_rejected: 0,
  human_rejected: 0,
};

function isRegressionShift(shift: { fromStatus: RoutingStatus; toStatus: RoutingStatus; scoreDelta: number }): boolean {
  if (shift.toStatus === 'auto_rejected' || shift.toStatus === 'human_rejected') return true;
  const rankDiff = STATUS_RANK[shift.toStatus] - STATUS_RANK[shift.fromStatus];
  if (rankDiff < 0) return true;
  if (rankDiff === 0 && shift.scoreDelta < 0) return true;
  return false;
}

function cloneRubricToDraft(rubric: StudioRubric): CreateRubricInput {
  return {
    name: rubric.name,
    criteria: rubric.criteria.map((c) => ({ ...c })),
    passThreshold: rubric.passThreshold,
    confidenceThreshold: rubric.confidenceThreshold,
    deterministicRules: { ...rubric.deterministicRules },
    autoRejectHighConfidence: rubric.autoRejectHighConfidence,
  };
}

function emptyFallbackDraft(): CreateRubricInput {
  return {
    name: 'Enterprise RAG Quality',
    criteria: [
      { key: 'factual_grounding', name: 'Factual Grounding', weight: 0.35, description: 'Claims grounded in context' },
      { key: 'policy_compliance', name: 'Policy Compliance', weight: 0.3, description: 'Follows SLA and refund rules' },
      { key: 'instruction_following', name: 'Instruction Following', weight: 0.2, description: 'Answers the user prompt' },
      { key: 'numeric_format_accuracy', name: 'Numeric/Format Accuracy', weight: 0.15, description: 'Exact pricing and formatting' },
    ],
    passThreshold: 0.75,
    confidenceThreshold: 0.78,
    deterministicRules: {
      requireNonEmptyOutput: true,
      detectPiiPatterns: true,
      detectUnauthorizedRefund: true,
      checkArithmeticConsistency: true,
      maxOutputChars: 1500,
    },
    autoRejectHighConfidence: false,
  };
}

function buildWeightInputs(criteria: readonly RubricCriterion[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of criteria) out[c.key] = String(Number(c.weight.toFixed(4)));
  return out;
}

function DeltaCard({
  label,
  value,
  detail,
  rawDelta,
  polarity,
}: {
  label: string;
  value: string;
  detail: string;
  rawDelta: number | null;
  polarity: 'higher-better' | 'lower-better';
}) {
  const isFlat = rawDelta === null || !Number.isFinite(rawDelta) || Math.abs(rawDelta) < 1e-6;
  const isImproved = !isFlat && (polarity === 'higher-better' ? rawDelta > 0 : rawDelta < 0);
  const arrow = isFlat ? '—' : rawDelta > 0 ? '▲' : '▼';
  const polarityTag = isFlat ? 'FLAT' : isImproved ? 'IMPROVED' : 'REGRESSED';

  const cardTone = isFlat
    ? 'border-border-subtle'
    : isImproved
      ? 'border-border-active'
      : 'border-border-interactive border-l-2 border-l-text-peak';

  const badgeTone = isFlat
    ? 'text-text-muted border-border-subtle bg-surface-1'
    : isImproved
      ? 'text-text-peak border-border-active bg-surface-2'
      : 'text-void border-text-peak bg-text-peak font-bold';

  return (
    <div className={`border bg-well rounded-ctrl p-2.5 flex flex-col gap-1.5 min-w-0 ${cardTone}`}>
      <span className="font-mono text-[10px] uppercase tracking-label text-text-secondary leading-tight">{label}</span>
      <div className="flex items-center justify-between gap-1.5 flex-wrap">
        <span className="text-[20px] font-light leading-none tracking-tight text-text-peak tabular">{value}</span>
        <span className={`px-1.5 py-0.5 border rounded-ctrl font-mono text-[10px] leading-none shrink-0 tabular ${badgeTone}`}>
          {arrow} {polarityTag}
        </span>
      </div>
      <span className="font-mono text-[10px] text-text-muted tabular break-words">{detail}</span>
    </div>
  );
}

export function RubricRunsView() {
  const { state, actions, meta } = useStudio();
  const initialSource = meta.activeRubric ?? state.rubrics[0] ?? null;

  const [templateId, setTemplateId] = useState<number | null>(() => initialSource?.id ?? null);
  const [draft, setDraft] = useState<CreateRubricInput>(() => (initialSource ? cloneRubricToDraft(initialSource) : emptyFallbackDraft()));
  const [weightInputs, setWeightInputs] = useState<Record<string, string>>(() => buildWeightInputs(draft.criteria));
  const [passInput, setPassInput] = useState<string>(() => draft.passThreshold.toFixed(2));
  const [confInput, setConfInput] = useState<string>(() => draft.confidenceThreshold.toFixed(2));
  const [maxCharsInput, setMaxCharsInput] = useState<string>(() => String(draft.deterministicRules.maxOutputChars));
  const [saving, setSaving] = useState(false);
  const [builderError, setBuilderError] = useState<string | null>(null);
  const [builderSuccess, setBuilderSuccess] = useState<string | null>(null);

  const comparisonDatasetId = state.selectedDatasetId ?? state.runs[0]?.datasetId ?? null;
  const comparableRuns = useMemo(
    () => (comparisonDatasetId !== null ? state.runs.filter((r) => r.datasetId === comparisonDatasetId) : []),
    [comparisonDatasetId, state.runs],
  );
  const comparisonDataset = useMemo(
    () => state.datasets.find((d) => d.id === comparisonDatasetId) ?? null,
    [comparisonDatasetId, state.datasets],
  );

  const [baselineId, setBaselineId] = useState<number | null>(null);
  const [candidateId, setCandidateId] = useState<number | null>(null);
  const [comparison, setComparison] = useState<StudioRunComparison | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [compareError, setCompareError] = useState<string | null>(null);

  const effectiveCandidateId = useMemo(() => {
    if (comparableRuns.length < 2) return null;
    if (candidateId !== null && comparableRuns.some((r) => r.id === candidateId)) return candidateId;
    return comparableRuns[0]?.id ?? null;
  }, [comparableRuns, candidateId]);

  const effectiveBaselineId = useMemo(() => {
    if (comparableRuns.length < 2 || effectiveCandidateId === null) return null;
    if (
      baselineId !== null &&
      baselineId !== effectiveCandidateId &&
      comparableRuns.some((r) => r.id === baselineId)
    ) {
      return baselineId;
    }
    return comparableRuns.find((r) => r.id !== effectiveCandidateId)?.id ?? null;
  }, [comparableRuns, baselineId, effectiveCandidateId]);

  useEffect(() => {
    if (
      effectiveBaselineId === null ||
      effectiveCandidateId === null ||
      effectiveBaselineId === effectiveCandidateId
    ) {
      setComparison(null);
      setCompareError(null);
      setCompareLoading(false);
      return;
    }

    let cancelled = false;
    let controller: AbortController | null = null;

    setCompareLoading(true);
    setCompareError(null);

    // Defer fetch by a microtask so React StrictMode's synchronous mount->cleanup->remount
    // does not fire and immediately abort an initial GET /api/runs/compare request.
    queueMicrotask(() => {
      if (cancelled) return;
      controller = new AbortController();
      const signal = controller.signal;
      void compareEvalRuns(effectiveBaselineId, effectiveCandidateId, signal)
        .then((res) => {
          if (!cancelled && !signal.aborted) {
            setComparison(res);
            setCompareLoading(false);
          }
        })
        .catch((err) => {
          if (cancelled || signal.aborted) return;
          setCompareError(err instanceof Error ? err.message : 'Failed to load run comparison');
          setCompareLoading(false);
        });
    });

    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [effectiveBaselineId, effectiveCandidateId]);

  const weightSum = useMemo(() => draft.criteria.reduce((acc, c) => acc + (Number.isFinite(c.weight) ? c.weight : 0), 0), [draft.criteria]);
  const weightsValid = Math.abs(weightSum - 1) <= 0.001 && draft.criteria.every((c) => Number.isFinite(c.weight) && c.weight > 0);
  const nextVersion = useMemo(() => {
    const matching = state.rubrics.filter((r) => r.name === draft.name.trim());
    return matching.reduce((max, r) => Math.max(max, r.version), 0) + 1;
  }, [state.rubrics, draft.name]);

  const syncFromRubric = (rubric: StudioRubric) => {
    const cloned = cloneRubricToDraft(rubric);
    setDraft(cloned);
    setWeightInputs(buildWeightInputs(cloned.criteria));
    setPassInput(cloned.passThreshold.toFixed(2));
    setConfInput(cloned.confidenceThreshold.toFixed(2));
    setMaxCharsInput(String(cloned.deterministicRules.maxOutputChars));
  };

  const handleSelectTemplate = (rubricId: number) => {
    const found = state.rubrics.find((r) => r.id === rubricId);
    if (!found) return;
    setTemplateId(found.id);
    syncFromRubric(found);
    setBuilderError(null);
    setBuilderSuccess(null);
  };

  const handleUseActive = () => {
    if (templateId === null) return;
    const target = state.rubrics.find((r) => r.id === templateId);
    actions.setSelectedRubricId(templateId);
    setBuilderError(null);
    setBuilderSuccess(
      target ? `ACTIVE RUBRIC SET: ${target.name} v${target.version}` : 'ACTIVE RUBRIC UPDATED',
    );
  };

  const handleWeightTextChange = (key: string, raw: string) => {
    setWeightInputs((prev) => ({ ...prev, [key]: raw }));
    setBuilderError(null);
    setBuilderSuccess(null);
    const parsed = Number.parseFloat(raw);
    if (raw.trim() !== '' && Number.isFinite(parsed)) {
      const clamped = Math.min(1, Math.max(0, parsed));
      setDraft((prev) => ({
        ...prev,
        criteria: prev.criteria.map((c: RubricCriterion) => (c.key === key ? { ...c, weight: clamped } : c)),
      }));
    }
  };

  const handleWeightBlur = (key: string) => {
    const raw = weightInputs[key] ?? '';
    const parsed = Number.parseFloat(raw);
    const clamped = Number.isFinite(parsed) ? Math.min(1, Math.max(0, Number(parsed.toFixed(4)))) : 0;
    setDraft((prev) => ({
      ...prev,
      criteria: prev.criteria.map((c: RubricCriterion) => (c.key === key ? { ...c, weight: clamped } : c)),
    }));
    setWeightInputs((prev) => ({ ...prev, [key]: String(clamped) }));
  };

  const handleSliderWeightChange = (key: string, nextWeight: number) => {
    const clamped = Number.isFinite(nextWeight) ? Math.min(1, Math.max(0, Number(nextWeight.toFixed(4)))) : 0;
    setDraft((prev) => ({
      ...prev,
      criteria: prev.criteria.map((c: RubricCriterion) => (c.key === key ? { ...c, weight: clamped } : c)),
    }));
    setWeightInputs((prev) => ({ ...prev, [key]: String(clamped) }));
    setBuilderError(null);
    setBuilderSuccess(null);
  };

  const handleNormalize = () => {
    const normalized = normalizeCriterionWeights(draft.criteria.map((c) => c.weight));
    const nextCriteria = draft.criteria.map((c, idx) => ({ ...c, weight: normalized[idx] ?? c.weight }));
    setDraft((prev) => ({ ...prev, criteria: nextCriteria }));
    setWeightInputs(buildWeightInputs(nextCriteria));
    setBuilderError(null);
  };

  const handleSave = async (andRun: boolean) => {
    setBuilderError(null);
    setBuilderSuccess(null);
    if (!draft.name.trim()) {
      setBuilderError('Rubric name is required.');
      return;
    }
    if (!weightsValid) {
      setBuilderError(`Criterion weights must sum to 1.00 (currently ${weightSum.toFixed(2)}). Click NORMALIZE.`);
      return;
    }
    const trimmedMaxChars = maxCharsInput.trim();
    const parsedMaxChars = Number.parseInt(trimmedMaxChars, 10);
    if (!/^\d+$/.test(trimmedMaxChars) || !Number.isInteger(parsedMaxChars) || parsedMaxChars < 50) {
      setBuilderError('Max output chars must be an integer >= 50.');
      return;
    }
    setSaving(true);
    try {
      const created = await actions.createRubric(
        {
          ...draft,
          name: draft.name.trim(),
          deterministicRules: { ...draft.deterministicRules, maxOutputChars: parsedMaxChars },
        },
        andRun,
      );
      setTemplateId(created.id);
      syncFromRubric(created);
      if (!andRun) setBuilderSuccess(`SAVED ${created.name} v${created.version} (ACTIVE)`);
    } catch (err) {
      setBuilderError(err instanceof ApiClientError ? err.message : 'Failed to save rubric version');
    } finally {
      setSaving(false);
    }
  };

  const activeComparison =
    effectiveBaselineId !== null &&
    effectiveCandidateId !== null &&
    comparison?.baseline.id === effectiveBaselineId &&
    comparison?.candidate.id === effectiveCandidateId
      ? comparison
      : null;
  const c = activeComparison?.comparison;

  return (
    <section aria-label="Rubric builder and run comparison" className="flex-1 min-h-0 min-w-0 w-full grid grid-cols-1 lg:grid-cols-2 gap-3 overflow-y-auto lg:overflow-hidden">
      <div className="min-h-0 min-w-0 border border-border-subtle bg-surface-1 rounded-ctrl flex flex-col overflow-hidden">
        <div className="min-h-[36px] px-3 py-1 border-b border-border-subtle bg-well flex flex-wrap items-center justify-between gap-2 shrink-0">
          <h2 className="font-mono text-[12px] font-semibold uppercase tracking-wide text-text-peak">03A // VERSIONED RUBRIC BUILDER</h2>
          <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
            <SelectField
              aria-label="Load existing rubric version"
              value={templateId ?? ''}
              onChange={(e) => handleSelectTemplate(Number(e.target.value))}
              wrapperClassName="min-w-0 max-w-full"
              className="tabular"
            >
              {state.rubrics.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name} · v{r.version}{r.id === state.selectedRubricId ? ' (ACTIVE)' : ''}
                </option>
              ))}
            </SelectField>
            {templateId !== null && templateId !== state.selectedRubricId && (
              <button
                type="button"
                title="Activate this rubric version for upcoming evaluation runs"
                onClick={handleUseActive}
                className="h-[24px] px-2 border border-border-active bg-surface-2 hover:border-text-peak active:brightness-95 rounded-ctrl font-mono text-[10px] uppercase tracking-label text-text-peak transition-colors"
              >
                USE ACTIVE
              </button>
            )}
          </div>
        </div>

        <div className="flex-1 min-h-0 min-w-0 overflow-y-auto studio-scroll p-3 flex flex-col gap-3">
          <div className="border border-border-subtle bg-well rounded-ctrl p-3 flex flex-col gap-2.5 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-wide text-text-secondary">CRITERION WEIGHTS</span>
              <div className="flex items-center gap-2">
                <span className={`px-1.5 py-0.5 border rounded-ctrl font-mono text-[10px] leading-none tabular ${weightsValid ? 'border-border-interactive bg-surface-1 text-text-primary' : 'border-text-peak bg-text-peak text-void font-bold'}`}>
                  SUM {weightSum.toFixed(2)}
                </span>
                <button
                  type="button"
                  title="Normalize criterion weights to sum to 1.00"
                  onClick={handleNormalize}
                  className="h-[24px] px-2 border border-border-interactive bg-surface-2 hover:border-border-active active:brightness-95 rounded-ctrl font-mono text-[10px] uppercase tracking-label text-text-peak transition-colors"
                >
                  NORMALIZE
                </button>
              </div>
            </div>

            {draft.criteria.map((criterion) => (
              <div key={criterion.key} className="flex flex-col gap-1 border-t border-border-subtle pt-2 first:border-t-0 first:pt-0 min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                  <label htmlFor={`weight-${criterion.key}`} className="font-mono text-[11px] text-text-primary min-w-0">{criterion.name}</label>
                  <input
                    id={`weight-${criterion.key}`}
                    type="number"
                    min={0}
                    max={1}
                    step={0.05}
                    value={weightInputs[criterion.key] ?? String(criterion.weight)}
                    onChange={(e) => handleWeightTextChange(criterion.key, e.target.value)}
                    onBlur={() => handleWeightBlur(criterion.key)}
                    className="w-[76px] h-[28px] px-2 border border-border-interactive bg-void rounded-ctrl font-mono text-[11px] text-text-peak text-right tabular"
                  />
                </div>
                <input
                  type="range"
                  aria-label={`${criterion.name} weight slider`}
                  min={0}
                  max={1}
                  step={0.01}
                  value={criterion.weight}
                  onChange={(e) => handleSliderWeightChange(criterion.key, Number.parseFloat(e.target.value))}
                  className="w-full accent-text-peak"
                />
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="border border-border-subtle bg-well rounded-ctrl p-3 flex flex-col gap-1.5">
              <div className="flex items-center justify-between font-mono text-[10px]">
                <label htmlFor="pass-threshold" className="uppercase tracking-label text-text-secondary">PASS THRESHOLD</label>
                <span className="text-text-peak tabular">{draft.passThreshold.toFixed(2)}</span>
              </div>
              <input
                id="pass-threshold"
                type="number"
                min={0}
                max={1}
                step={0.01}
                value={passInput}
                onChange={(e) => {
                  const raw = e.target.value;
                  setPassInput(raw);
                  const parsed = Number.parseFloat(raw);
                  if (raw.trim() !== '' && Number.isFinite(parsed)) {
                    setDraft((p) => ({ ...p, passThreshold: Math.min(1, Math.max(0, parsed)) }));
                  }
                }}
                onBlur={() => {
                  const parsed = Number.parseFloat(passInput);
                  const clamped = Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : 0;
                  setDraft((p) => ({ ...p, passThreshold: clamped }));
                  setPassInput(clamped.toFixed(2));
                }}
                className="h-[28px] px-2.5 border border-border-interactive bg-void rounded-ctrl font-mono text-[11px] text-text-peak tabular"
              />
            </div>

            <div className="border border-border-subtle bg-well rounded-ctrl p-3 flex flex-col gap-1.5">
              <div className="flex items-center justify-between font-mono text-[10px]">
                <label htmlFor="confidence-gate" className="uppercase tracking-label text-text-secondary">CONFIDENCE GATE</label>
                <span className="text-text-peak tabular">{draft.confidenceThreshold.toFixed(2)}</span>
              </div>
              <input
                id="confidence-gate"
                type="number"
                min={0}
                max={1}
                step={0.01}
                value={confInput}
                onChange={(e) => {
                  const raw = e.target.value;
                  setConfInput(raw);
                  const parsed = Number.parseFloat(raw);
                  if (raw.trim() !== '' && Number.isFinite(parsed)) {
                    setDraft((p) => ({ ...p, confidenceThreshold: Math.min(1, Math.max(0, parsed)) }));
                  }
                }}
                onBlur={() => {
                  const parsed = Number.parseFloat(confInput);
                  const clamped = Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : 0;
                  setDraft((p) => ({ ...p, confidenceThreshold: clamped }));
                  setConfInput(clamped.toFixed(2));
                }}
                className="h-[28px] px-2.5 border border-border-interactive bg-void rounded-ctrl font-mono text-[11px] text-text-peak tabular"
              />
            </div>
          </div>

          <div className="border border-border-subtle bg-well rounded-ctrl p-3 flex flex-col gap-2">
            <span className="font-mono text-[10px] font-semibold uppercase tracking-wide text-text-secondary">STAGE 1 DETERMINISTIC RULES</span>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {RULE_LABELS.map((rule) => (
                <label key={rule.key} htmlFor={`rule-${rule.key}`} className="flex items-center gap-2 px-2.5 py-2 border border-border-subtle bg-surface-1 hover:border-border-interactive rounded-ctrl cursor-pointer transition-colors">
                  <input
                    id={`rule-${rule.key}`}
                    type="checkbox"
                    checked={draft.deterministicRules[rule.key]}
                    onChange={(e) =>
                      setDraft((p) => ({ ...p, deterministicRules: { ...p.deterministicRules, [rule.key]: e.target.checked } }))
                    }
                    className="accent-text-peak"
                  />
                  <span className="text-[12px] text-text-primary">{rule.label}</span>
                </label>
              ))}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 min-w-0">
              <label htmlFor="max-output-chars" className="font-mono text-[10px] uppercase tracking-label text-text-secondary">MAX OUTPUT CHARS</label>
              <input
                id="max-output-chars"
                type="number"
                min={50}
                step={50}
                value={maxCharsInput}
                onChange={(e) => {
                  const raw = e.target.value;
                  setMaxCharsInput(raw);
                  setBuilderError(null);
                  setBuilderSuccess(null);
                  const parsed = Number.parseInt(raw, 10);
                  if (raw.trim() !== '' && Number.isFinite(parsed)) {
                    setDraft((p) => ({
                      ...p,
                      deterministicRules: { ...p.deterministicRules, maxOutputChars: parsed },
                    }));
                  }
                }}
                onBlur={() => {
                  const parsed = Number.parseInt(maxCharsInput, 10);
                  const clamped = Number.isFinite(parsed) ? Math.max(50, parsed) : 50;
                  setDraft((p) => ({
                    ...p,
                    deterministicRules: { ...p.deterministicRules, maxOutputChars: clamped },
                  }));
                  setMaxCharsInput(String(clamped));
                }}
                className="w-[100px] h-[28px] px-2.5 border border-border-interactive bg-void rounded-ctrl font-mono text-[11px] text-text-peak text-right tabular"
              />
            </div>
          </div>

          <div className="border border-border-subtle bg-well rounded-ctrl p-3 flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 min-w-0">
            <div className="min-w-0 flex-1">
              <div className="font-mono text-[10px] font-semibold uppercase tracking-label text-text-peak">AUTO-REJECT HIGH CONFIDENCE FAILURES</div>
              <p className="text-[12px] text-text-secondary mt-0.5">
                {draft.autoRejectHighConfidence ? 'ON: High-confidence low scores route directly to auto-reject.' : 'OFF (Default Safe): High-confidence low scores still escalate to HITL review queue.'}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={draft.autoRejectHighConfidence}
              aria-label="Toggle auto reject high confidence"
              onClick={() => setDraft((p) => ({ ...p, autoRejectHighConfidence: !p.autoRejectHighConfidence }))}
              className="inline-flex items-center gap-2 shrink-0"
            >
              <span className={`font-mono text-[10px] uppercase tracking-label tabular ${draft.autoRejectHighConfidence ? 'text-text-peak font-semibold' : 'text-text-secondary'}`}>
                {draft.autoRejectHighConfidence ? 'ON' : 'OFF'}
              </span>
              <span
                aria-hidden="true"
                className={`relative w-[44px] h-[24px] p-[3px] border rounded-ctrl transition-colors flex items-center ${
                  draft.autoRejectHighConfidence
                    ? 'border-border-active bg-surface-2'
                    : 'border-text-muted bg-void'
                }`}
              >
                <span
                  className={`w-[16px] h-[16px] rounded-ctrl transition-transform ${
                    draft.autoRejectHighConfidence
                      ? 'translate-x-[18px] bg-text-peak'
                      : 'translate-x-0 bg-text-muted'
                  }`}
                />
              </span>
            </button>
          </div>

          {builderError && <div role="alert" className="px-2.5 py-1.5 border border-text-peak bg-surface-2 rounded-ctrl font-mono text-[10px] text-text-peak">◆ {builderError}</div>}
          {builderSuccess && <div role="status" className="px-2.5 py-1.5 border border-border-active bg-surface-2 rounded-ctrl font-mono text-[10px] text-text-peak tabular">■ {builderSuccess}</div>}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1 mt-auto">
            <button
              type="button"
              disabled={saving || !weightsValid}
              onClick={() => void handleSave(false)}
              className="h-[32px] px-3 border border-border-active bg-surface-2 hover:border-text-peak active:brightness-95 rounded-ctrl font-mono text-[10px] uppercase tracking-label text-text-peak tabular disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
            >
              SAVE VERSION (v{nextVersion})
            </button>
            <button
              type="button"
              disabled={saving || !weightsValid || state.isRunning}
              onClick={() => void handleSave(true)}
              className="h-[32px] px-3 bg-text-peak text-void hover:bg-text-primary active:brightness-95 rounded-ctrl font-mono text-[10px] font-bold uppercase tracking-label disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
            >
              SAVE &amp; RUN EVAL
            </button>
          </div>
        </div>
      </div>

      <div className="min-h-0 min-w-0 border border-border-subtle bg-surface-1 rounded-ctrl flex flex-col overflow-hidden">
        <div className="min-h-[36px] px-3 py-1 border-b border-border-subtle bg-well flex flex-wrap items-center justify-between gap-2 shrink-0">
          <h2 className="font-mono text-[12px] font-semibold uppercase tracking-wide text-text-peak">03B // RUN V1 VS RUN V2 COMPARISON</h2>
          {comparableRuns.length >= 2 && (
            <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
              <SelectField
                aria-label="Select baseline run"
                value={effectiveBaselineId ?? ''}
                onChange={(e) => setBaselineId(Number(e.target.value))}
                wrapperClassName="min-w-0 max-w-full"
                className="tabular"
              >
                {comparableRuns.map((r) => (
                  <option key={r.id} value={r.id} disabled={r.id === effectiveCandidateId}>
                    BASE RUN-{String(r.id).padStart(3, '0')} (v{r.rubricVersion}){r.id === effectiveCandidateId ? ' · CAND' : ''}
                  </option>
                ))}
              </SelectField>
              <span aria-hidden="true" className="font-mono text-[10px] text-text-secondary">→</span>
              <SelectField
                aria-label="Select candidate run"
                value={effectiveCandidateId ?? ''}
                onChange={(e) => setCandidateId(Number(e.target.value))}
                wrapperClassName="min-w-0 max-w-full"
                className="tabular"
              >
                {comparableRuns.map((r) => (
                  <option key={r.id} value={r.id} disabled={r.id === effectiveBaselineId}>
                    CAND RUN-{String(r.id).padStart(3, '0')} (v{r.rubricVersion}){r.id === effectiveBaselineId ? ' · BASE' : ''}
                  </option>
                ))}
              </SelectField>
            </div>
          )}
        </div>

        <div className="flex-1 min-h-0 min-w-0 overflow-y-auto studio-scroll p-3 flex flex-col gap-3">
          {state.runs.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-2 border border-border-subtle bg-well rounded-ctrl">
              <div className="font-mono text-[12px] font-semibold uppercase text-text-peak">NO RUNS RECORDED YET</div>
              <p className="text-[12px] text-text-secondary">Run an evaluation from Pipeline or click SAVE &amp; RUN EVAL to compare rubric iterations.</p>
            </div>
          ) : comparableRuns.length < 2 ? (
            <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-2 border border-border-subtle bg-well rounded-ctrl">
              <div className="font-mono text-[12px] font-semibold uppercase text-text-peak">NEED AT LEAST 2 RUNS ON THIS DATASET</div>
              <p className="text-[12px] text-text-secondary">
                {comparisonDataset?.name ?? 'The active dataset'} currently has {comparableRuns.length} run{comparableRuns.length === 1 ? '' : 's'}. Run another evaluation on Pipeline or click SAVE &amp; RUN EVAL to compare rubric iterations.
              </p>
            </div>
          ) : effectiveBaselineId === effectiveCandidateId ? (
            <div className="p-6 border border-border-subtle bg-well rounded-ctrl font-mono text-[11px] text-text-secondary text-center">
              SELECT TWO DISTINCT RUNS TO COMPARE
            </div>
          ) : compareError ? (
            <div role="alert" className="p-3 border border-text-peak bg-surface-2 rounded-ctrl font-mono text-[11px] text-text-peak">◆ {compareError}</div>
          ) : compareLoading || !c ? (
            <div className="p-6 border border-border-subtle bg-well rounded-ctrl font-mono text-[11px] text-text-secondary text-center">LOADING RUN COMPARISON...</div>
          ) : (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-3 2xl:grid-cols-5 gap-2 min-w-0">
                <DeltaCard
                  label="PASS RATE Δ"
                  value={formatSignedDelta(c.passRateDelta, '%')}
                  detail={`${(c.baseline.passRate * 100).toFixed(1)}% → ${(c.candidate.passRate * 100).toFixed(1)}%`}
                  rawDelta={c.passRateDelta}
                  polarity="higher-better"
                />
                <DeltaCard
                  label="ESCALATION Δ"
                  value={formatSignedDelta(c.escalationRateDelta, '%')}
                  detail={`${(c.baseline.escalationRate * 100).toFixed(1)}% → ${(c.candidate.escalationRate * 100).toFixed(1)}%`}
                  rawDelta={c.escalationRateDelta}
                  polarity="lower-better"
                />
                <DeltaCard
                  label="AGREEMENT Δ"
                  value={formatSignedDelta(c.agreementRateDelta, '%')}
                  detail={`${c.candidate.reviewedCount} REVIEWED`}
                  rawDelta={c.agreementRateDelta}
                  polarity="higher-better"
                />
                <DeltaCard
                  label="OVERRIDE Δ"
                  value={formatSignedDelta(c.overrideRateDelta, '%')}
                  detail={`${c.candidate.overrideCount} OVERRIDES`}
                  rawDelta={c.overrideRateDelta}
                  polarity="lower-better"
                />
                <DeltaCard
                  label="AVG SCORE Δ"
                  value={formatSignedDelta(c.averageScoreDelta, '')}
                  detail={`CONF Δ ${formatSignedDelta(c.candidate.averageConfidence - c.baseline.averageConfidence, '')}`}
                  rawDelta={c.averageScoreDelta}
                  polarity="higher-better"
                />
              </div>

              <div className="border border-border-subtle bg-well rounded-ctrl flex flex-col min-h-0 min-w-0 flex-1">
                <div className="min-h-[36px] px-3 py-1 border-b border-border-subtle bg-surface-1 flex flex-wrap items-center justify-between gap-2 shrink-0">
                  <span className="font-mono text-[10px] font-semibold uppercase tracking-wide text-text-secondary tabular">PER-ROW ROUTING SHIFTS ({c.routingShifts.length})</span>
                  {effectiveCandidateId !== null && effectiveCandidateId !== state.activeRunId && (
                    <button
                      type="button"
                      title="Load candidate run as active telemetry in Pipeline and Queue"
                      onClick={() => void actions.selectRunById(effectiveCandidateId)}
                      className="h-[24px] px-2 border border-border-interactive bg-surface-2 hover:border-border-active active:brightness-95 rounded-ctrl font-mono text-[10px] uppercase tracking-label text-text-peak transition-colors"
                    >
                      LOAD CANDIDATE ACTIVE
                    </button>
                  )}
                </div>
                <div className="flex-1 min-h-[160px] overflow-auto studio-scroll divide-y divide-border-subtle">
                  {c.routingShifts.length === 0 ? (
                    <div className="p-4 font-mono text-[11px] text-text-secondary text-center">NO ROUTING SHIFTS BETWEEN SELECTED RUNS</div>
                  ) : (
                    c.routingShifts.map((shift) => {
                      const regressed = isRegressionShift(shift);
                      return (
                        <div
                          key={shift.rowId}
                          className={`px-3 py-2 border-l-2 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] min-w-0 ${
                            regressed ? 'border-l-text-peak bg-surface-hover' : 'border-l-transparent bg-well hover:bg-surface-hover'
                          }`}
                        >
                          <span className="text-text-peak font-semibold tabular shrink-0">{shift.externalRowId ?? `ROW-${shift.rowId}`}</span>
                          <span className="text-text-primary tabular">{ROUTING_SHORT[shift.fromStatus]} → {ROUTING_SHORT[shift.toStatus]}</span>
                          <span className="text-text-secondary tabular shrink-0">SCORE Δ {formatSignedDelta(shift.scoreDelta, '')}</span>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
