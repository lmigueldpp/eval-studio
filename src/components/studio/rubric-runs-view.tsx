'use client';

import { useEffect, useMemo, useState } from 'react';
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

function DeltaCard({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] p-2.5 flex flex-col gap-1">
      <span className="font-mono text-[9px] uppercase tracking-[0.07em] text-[#A1A1AA]">{label}</span>
      <span className="text-[20px] font-light leading-none text-[#FFFFFF] tabular">{value}</span>
      <span className="font-mono text-[9px] text-[#A1A1AA] tabular truncate">{detail}</span>
    </div>
  );
}

export function RubricRunsView() {
  const { state, actions, meta } = useStudio();
  const initialSource = meta.activeRubric ?? state.rubrics[0] ?? null;

  const [templateId, setTemplateId] = useState<number | null>(() => initialSource?.id ?? null);
  const [draft, setDraft] = useState<CreateRubricInput>(() => (initialSource ? cloneRubricToDraft(initialSource) : emptyFallbackDraft()));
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

  const [baselineId, setBaselineId] = useState<number | null>(() =>
    comparableRuns.length >= 2 ? (comparableRuns[1]?.id ?? null) : null,
  );
  const [candidateId, setCandidateId] = useState<number | null>(() =>
    comparableRuns.length >= 2 ? (comparableRuns[0]?.id ?? null) : null,
  );
  const [comparison, setComparison] = useState<StudioRunComparison | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [compareError, setCompareError] = useState<string | null>(null);

  useEffect(() => {
    if (comparableRuns.length < 2) {
      setCandidateId(null);
      setBaselineId(null);
      return;
    }
    setCandidateId((prev) =>
      prev !== null && comparableRuns.some((r) => r.id === prev) ? prev : (comparableRuns[0]?.id ?? null),
    );
    setBaselineId((prev) =>
      prev !== null && comparableRuns.some((r) => r.id === prev)
        ? prev
        : (comparableRuns[1]?.id ?? comparableRuns[0]?.id ?? null),
    );
  }, [comparableRuns]);

  useEffect(() => {
    if (comparableRuns.length < 2 || baselineId === null || candidateId === null) {
      setComparison(null);
      setCompareError(null);
      setCompareLoading(false);
      return;
    }
    const baseRun = comparableRuns.find((r) => r.id === baselineId);
    const candRun = comparableRuns.find((r) => r.id === candidateId);
    if (!baseRun || !candRun || baseRun.datasetId !== candRun.datasetId) {
      setComparison(null);
      setCompareError(null);
      setCompareLoading(false);
      return;
    }
    const controller = new AbortController();
    setCompareLoading(true);
    setCompareError(null);
    void compareEvalRuns(baselineId, candidateId, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setComparison(res);
          setCompareLoading(false);
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setCompareError(err instanceof Error ? err.message : 'Failed to load run comparison');
        setCompareLoading(false);
      });
    return () => controller.abort();
  }, [baselineId, candidateId, comparableRuns]);

  const weightSum = useMemo(() => draft.criteria.reduce((acc, c) => acc + (Number.isFinite(c.weight) ? c.weight : 0), 0), [draft.criteria]);
  const weightsValid = Math.abs(weightSum - 1) <= 0.001 && draft.criteria.every((c) => Number.isFinite(c.weight) && c.weight > 0);
  const nextVersion = useMemo(() => {
    const matching = state.rubrics.filter((r) => r.name === draft.name.trim());
    return matching.reduce((max, r) => Math.max(max, r.version), 0) + 1;
  }, [state.rubrics, draft.name]);

  const handleSelectTemplate = (rubricId: number) => {
    const found = state.rubrics.find((r) => r.id === rubricId);
    if (!found) return;
    setTemplateId(found.id);
    setDraft(cloneRubricToDraft(found));
    setBuilderError(null);
    setBuilderSuccess(null);
  };

  const updateCriterionWeight = (key: string, nextWeight: number) => {
    setDraft((prev) => ({
      ...prev,
      criteria: prev.criteria.map((c: RubricCriterion) => (c.key === key ? { ...c, weight: Number.isFinite(nextWeight) ? nextWeight : 0 } : c)),
    }));
    setBuilderError(null);
    setBuilderSuccess(null);
  };

  const handleNormalize = () => {
    const normalized = normalizeCriterionWeights(draft.criteria.map((c) => c.weight));
    setDraft((prev) => ({
      ...prev,
      criteria: prev.criteria.map((c, idx) => ({ ...c, weight: normalized[idx] ?? c.weight })),
    }));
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
    if (!Number.isInteger(draft.deterministicRules.maxOutputChars) || draft.deterministicRules.maxOutputChars < 50) {
      setBuilderError('Max output chars must be an integer >= 50.');
      return;
    }
    setSaving(true);
    try {
      const created = await actions.createRubric({ ...draft, name: draft.name.trim() }, andRun);
      setTemplateId(created.id);
      setDraft(cloneRubricToDraft(created));
      if (!andRun) setBuilderSuccess(`SAVED ${created.name} v${created.version} (ACTIVE)`);
    } catch (err) {
      setBuilderError(err instanceof ApiClientError ? err.message : 'Failed to save rubric version');
    } finally {
      setSaving(false);
    }
  };

  const c = comparison?.comparison;

  return (
    <section aria-label="Rubric builder and run comparison" className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-2 gap-3 overflow-y-auto lg:overflow-hidden">
      <div className="min-h-0 border border-[#1F1F23] bg-[#111113] rounded-[2px] flex flex-col overflow-hidden">
        <div className="min-h-[38px] px-3 py-1.5 border-b border-[#1F1F23] bg-[#0A0A0B] flex flex-wrap items-center justify-between gap-2 shrink-0">
          <h2 className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-[#FFFFFF]">03A // VERSIONED RUBRIC BUILDER</h2>
          <div className="flex items-center gap-1.5">
            <select
              aria-label="Load existing rubric version"
              value={templateId ?? ''}
              onChange={(e) => handleSelectTemplate(Number(e.target.value))}
              className="h-[26px] pl-2 pr-6 border border-[#2E2E32] bg-[#050505] rounded-[2px] font-mono text-[10px] text-[#EDEDEF]"
            >
              {state.rubrics.map((r) => (
                <option key={r.id} value={r.id}>{r.name} · v{r.version}{r.id === state.selectedRubricId ? ' (ACTIVE)' : ''}</option>
              ))}
            </select>
            {templateId !== null && templateId !== state.selectedRubricId && (
              <button type="button" onClick={() => actions.setSelectedRubricId(templateId)} className="h-[26px] px-2 border border-[#52525B] bg-[#18181B] hover:border-[#FFFFFF] rounded-[2px] font-mono text-[9px] uppercase text-[#FFFFFF]">
                USE ACTIVE
              </button>
            )}
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto studio-scroll p-3 flex flex-col gap-3">
          <div className="border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] p-3 flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-[#A1A1AA]">CRITERION WEIGHTS</span>
              <div className="flex items-center gap-2">
                <span className={`px-1.5 py-0.5 border rounded-[2px] font-mono text-[9px] tabular ${weightsValid ? 'border-[#2E2E32] bg-[#111113] text-[#EDEDEF]' : 'border-[#FFFFFF] bg-[#FFFFFF] text-[#050505] font-bold'}`}>
                  SUM {weightSum.toFixed(2)}
                </span>
                <button type="button" onClick={handleNormalize} className="px-2 py-0.5 border border-[#2E2E32] bg-[#18181B] hover:border-[#52525B] rounded-[2px] font-mono text-[9px] uppercase text-[#FFFFFF]">
                  NORMALIZE
                </button>
              </div>
            </div>

            {draft.criteria.map((criterion) => (
              <div key={criterion.key} className="flex flex-col gap-1 border-t border-[#1F1F23] pt-2 first:border-t-0 first:pt-0">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor={`weight-${criterion.key}`} className="font-mono text-[11px] text-[#EDEDEF]">{criterion.name}</label>
                  <input
                    id={`weight-${criterion.key}`}
                    type="number"
                    min={0}
                    max={1}
                    step={0.05}
                    value={criterion.weight}
                    onChange={(e) => updateCriterionWeight(criterion.key, Number.parseFloat(e.target.value))}
                    className="w-[72px] h-[24px] px-1.5 border border-[#2E2E32] bg-[#050505] rounded-[2px] font-mono text-[11px] text-[#FFFFFF] text-right tabular"
                  />
                </div>
                <input
                  type="range"
                  aria-label={`${criterion.name} weight slider`}
                  min={0}
                  max={1}
                  step={0.01}
                  value={criterion.weight}
                  onChange={(e) => updateCriterionWeight(criterion.key, Number.parseFloat(e.target.value))}
                  className="w-full accent-[#FFFFFF]"
                />
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] p-3 flex flex-col gap-1.5">
              <div className="flex items-center justify-between font-mono text-[10px]">
                <label htmlFor="pass-threshold" className="uppercase tracking-[0.06em] text-[#A1A1AA]">PASS THRESHOLD</label>
                <span className="text-[#FFFFFF] tabular">{draft.passThreshold.toFixed(2)}</span>
              </div>
              <input
                id="pass-threshold"
                type="number"
                min={0}
                max={1}
                step={0.01}
                value={draft.passThreshold}
                onChange={(e) => setDraft((p) => ({ ...p, passThreshold: Math.min(1, Math.max(0, Number.parseFloat(e.target.value) || 0)) }))}
                className="h-[28px] px-2 border border-[#2E2E32] bg-[#050505] rounded-[2px] font-mono text-[11px] text-[#FFFFFF] tabular"
              />
            </div>

            <div className="border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] p-3 flex flex-col gap-1.5">
              <div className="flex items-center justify-between font-mono text-[10px]">
                <label htmlFor="confidence-gate" className="uppercase tracking-[0.06em] text-[#A1A1AA]">CONFIDENCE GATE</label>
                <span className="text-[#FFFFFF] tabular">{draft.confidenceThreshold.toFixed(2)}</span>
              </div>
              <input
                id="confidence-gate"
                type="number"
                min={0}
                max={1}
                step={0.01}
                value={draft.confidenceThreshold}
                onChange={(e) => setDraft((p) => ({ ...p, confidenceThreshold: Math.min(1, Math.max(0, Number.parseFloat(e.target.value) || 0)) }))}
                className="h-[28px] px-2 border border-[#2E2E32] bg-[#050505] rounded-[2px] font-mono text-[11px] text-[#FFFFFF] tabular"
              />
            </div>
          </div>

          <div className="border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] p-3 flex flex-col gap-2">
            <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-[#A1A1AA]">STAGE 1 DETERMINISTIC RULES</span>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {RULE_LABELS.map((rule) => (
                <label key={rule.key} htmlFor={`rule-${rule.key}`} className="flex items-center gap-2 px-2 py-1.5 border border-[#1F1F23] bg-[#111113] rounded-[2px] cursor-pointer">
                  <input
                    id={`rule-${rule.key}`}
                    type="checkbox"
                    checked={draft.deterministicRules[rule.key]}
                    onChange={(e) =>
                      setDraft((p) => ({ ...p, deterministicRules: { ...p.deterministicRules, [rule.key]: e.target.checked } }))
                    }
                    className="accent-[#FFFFFF]"
                  />
                  <span className="text-[11px] text-[#EDEDEF]">{rule.label}</span>
                </label>
              ))}
            </div>
            <div className="flex items-center justify-between gap-2 pt-1">
              <label htmlFor="max-output-chars" className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#A1A1AA]">MAX OUTPUT CHARS</label>
              <input
                id="max-output-chars"
                type="number"
                min={50}
                step={50}
                value={draft.deterministicRules.maxOutputChars}
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    deterministicRules: { ...p.deterministicRules, maxOutputChars: Number.parseInt(e.target.value, 10) || 0 },
                  }))
                }
                className="w-[100px] h-[26px] px-2 border border-[#2E2E32] bg-[#050505] rounded-[2px] font-mono text-[11px] text-[#FFFFFF] text-right tabular"
              />
            </div>
          </div>

          <div className="border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] p-3 flex items-center justify-between gap-3">
            <div>
              <div className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-[#FFFFFF]">AUTO-REJECT HIGH CONFIDENCE FAILURES</div>
              <p className="text-[11px] text-[#A1A1AA] mt-0.5">
                {draft.autoRejectHighConfidence ? 'ON: High-confidence low scores route directly to auto_rejected.' : 'OFF (Default Safe): High-confidence low scores still escalate to needs_review.'}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={draft.autoRejectHighConfidence}
              aria-label="Toggle auto reject high confidence"
              onClick={() => setDraft((p) => ({ ...p, autoRejectHighConfidence: !p.autoRejectHighConfidence }))}
              className={`h-[28px] px-2.5 rounded-[2px] font-mono text-[10px] font-bold uppercase border shrink-0 ${draft.autoRejectHighConfidence ? 'border-[#FFFFFF] bg-[#FFFFFF] text-[#050505]' : 'border-[#2E2E32] bg-[#18181B] text-[#EDEDEF]'}`}
            >
              {draft.autoRejectHighConfidence ? 'ON' : 'OFF'}
            </button>
          </div>

          {builderError && <div role="alert" className="px-2.5 py-1.5 border border-[#FFFFFF] bg-[#18181B] rounded-[2px] font-mono text-[10px] text-[#FFFFFF]">◆ {builderError}</div>}
          {builderSuccess && <div className="px-2.5 py-1.5 border border-[#52525B] bg-[#18181B] rounded-[2px] font-mono text-[10px] text-[#FFFFFF]">■ {builderSuccess}</div>}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1 mt-auto">
            <button type="button" disabled={saving || !weightsValid} onClick={() => void handleSave(false)} className="h-[30px] px-3 border border-[#52525B] bg-[#18181B] hover:border-[#FFFFFF] rounded-[2px] font-mono text-[10px] uppercase tracking-[0.06em] text-[#FFFFFF] disabled:opacity-50">
              SAVE VERSION (v{nextVersion})
            </button>
            <button type="button" disabled={saving || !weightsValid || state.isRunning} onClick={() => void handleSave(true)} className="h-[30px] px-3.5 bg-[#FFFFFF] text-[#050505] hover:bg-[#EDEDEF] rounded-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.06em] disabled:opacity-50">
              SAVE &amp; RUN EVAL
            </button>
          </div>
        </div>
      </div>

      <div className="min-h-0 border border-[#1F1F23] bg-[#111113] rounded-[2px] flex flex-col overflow-hidden">
        <div className="min-h-[38px] px-3 py-1.5 border-b border-[#1F1F23] bg-[#0A0A0B] flex flex-wrap items-center justify-between gap-2 shrink-0">
          <h2 className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-[#FFFFFF]">03B // RUN V1 VS RUN V2 COMPARISON</h2>
          {comparableRuns.length >= 2 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <select aria-label="Select baseline run" value={baselineId ?? ''} onChange={(e) => setBaselineId(Number(e.target.value))} className="h-[26px] pl-2 pr-5 border border-[#2E2E32] bg-[#050505] rounded-[2px] font-mono text-[10px] text-[#EDEDEF] tabular">
                {comparableRuns.map((r) => (
                  <option key={r.id} value={r.id}>BASE RUN-{String(r.id).padStart(3, '0')} (v{r.rubricVersion})</option>
                ))}
              </select>
              <span aria-hidden="true" className="font-mono text-[10px] text-[#A1A1AA]">→</span>
              <select aria-label="Select candidate run" value={candidateId ?? ''} onChange={(e) => setCandidateId(Number(e.target.value))} className="h-[26px] pl-2 pr-5 border border-[#2E2E32] bg-[#050505] rounded-[2px] font-mono text-[10px] text-[#EDEDEF] tabular">
                {comparableRuns.map((r) => (
                  <option key={r.id} value={r.id}>CAND RUN-{String(r.id).padStart(3, '0')} (v{r.rubricVersion})</option>
                ))}
              </select>
            </div>
          )}
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto studio-scroll p-3 flex flex-col gap-3">
          {state.runs.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-2 border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px]">
              <div className="font-mono text-[11px] uppercase text-[#FFFFFF]">NO RUNS RECORDED YET</div>
              <p className="text-[12px] text-[#A1A1AA]">Run an evaluation from Pipeline or click SAVE &amp; RUN EVAL to compare rubric iterations.</p>
            </div>
          ) : comparableRuns.length < 2 ? (
            <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-2 border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px]">
              <div className="font-mono text-[11px] uppercase text-[#FFFFFF]">NEED AT LEAST 2 RUNS ON THIS DATASET</div>
              <p className="text-[12px] text-[#A1A1AA]">
                {comparisonDataset?.name ?? 'The active dataset'} currently has {comparableRuns.length} run{comparableRuns.length === 1 ? '' : 's'}. Run another evaluation on Pipeline or click SAVE &amp; RUN EVAL to compare rubric iterations.
              </p>
            </div>
          ) : compareError ? (
            <div role="alert" className="p-3 border border-[#FFFFFF] bg-[#18181B] rounded-[2px] font-mono text-[11px] text-[#FFFFFF]">◆ {compareError}</div>
          ) : compareLoading || !c ? (
            <div className="p-6 border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] font-mono text-[11px] text-[#A1A1AA] text-center">LOADING RUN COMPARISON...</div>
          ) : (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5 gap-2">
                <DeltaCard label="PASS RATE Δ" value={formatSignedDelta(c.passRateDelta, '%')} detail={`${(c.baseline.passRate * 100).toFixed(1)}% → ${(c.candidate.passRate * 100).toFixed(1)}%`} />
                <DeltaCard label="ESCALATION Δ" value={formatSignedDelta(c.escalationRateDelta, '%')} detail={`${(c.baseline.escalationRate * 100).toFixed(1)}% → ${(c.candidate.escalationRate * 100).toFixed(1)}%`} />
                <DeltaCard label="AGREEMENT Δ" value={formatSignedDelta(c.agreementRateDelta, '%')} detail={`${c.candidate.reviewedCount} REVIEWED`} />
                <DeltaCard label="OVERRIDE Δ" value={formatSignedDelta(c.overrideRateDelta, '%')} detail={`${c.candidate.overrideCount} OVERRIDES`} />
                <DeltaCard label="AVG SCORE Δ" value={formatSignedDelta(c.averageScoreDelta, '')} detail={`CONF Δ ${formatSignedDelta(c.candidate.averageConfidence - c.baseline.averageConfidence, '')}`} />
              </div>

              <div className="border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] flex flex-col min-h-0 flex-1">
                <div className="h-[32px] px-3 border-b border-[#1F1F23] bg-[#111113] flex items-center justify-between shrink-0">
                  <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-[#A1A1AA]">PER-ROW ROUTING SHIFTS ({c.routingShifts.length})</span>
                  {candidateId !== null && candidateId !== state.activeRunId && (
                    <button type="button" onClick={() => void actions.selectRunById(candidateId)} className="px-2 py-0.5 border border-[#2E2E32] bg-[#18181B] hover:border-[#52525B] rounded-[2px] font-mono text-[9px] uppercase text-[#FFFFFF]">
                      LOAD CANDIDATE ACTIVE
                    </button>
                  )}
                </div>
                <div className="flex-1 min-h-[160px] overflow-y-auto studio-scroll divide-y divide-[#1F1F23]">
                  {c.routingShifts.length === 0 ? (
                    <div className="p-4 font-mono text-[11px] text-[#A1A1AA] text-center">NO ROUTING SHIFTS BETWEEN SELECTED RUNS</div>
                  ) : (
                    c.routingShifts.map((shift) => (
                      <div key={shift.rowId} className="px-3 py-2 border-l-2 border-l-[#FFFFFF] bg-[#141417] flex items-center justify-between gap-2 font-mono text-[10px]">
                        <span className="text-[#FFFFFF] font-semibold tabular shrink-0">{shift.externalRowId ?? `ROW-${shift.rowId}`}</span>
                        <span className="text-[#EDEDEF] tabular">{ROUTING_SHORT[shift.fromStatus]} → {ROUTING_SHORT[shift.toStatus]}</span>
                        <span className="text-[#A1A1AA] tabular shrink-0">SCORE Δ {formatSignedDelta(shift.scoreDelta, '')}</span>
                      </div>
                    ))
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
