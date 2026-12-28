'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatUtcTimestamp, getRowBadge, isEditableTarget } from '@/lib/studio/formatters';
import type { StudioResultRow } from '@/lib/studio/types';
import { useStudio } from './studio-provider';

type QueueFilter = 'needs_review' | 'all';

function getOriginalEngineCall(row: StudioResultRow, passThreshold: number, confidenceThreshold: number): string {
  if (!row.deterministicPassed) return 'STAGE 1 FAIL -> ESCALATED';
  if (!row.judgeRawValid) return 'SCHEMA PARSE FAIL -> ESCALATED';
  if (row.confidence < confidenceThreshold) return `LOW CONF (< ${confidenceThreshold.toFixed(2)}) -> ESCALATED`;
  if (row.totalScore >= passThreshold) return `PASS (${row.totalScore.toFixed(2)} >= ${passThreshold.toFixed(2)})`;
  return `BELOW PASS (${row.totalScore.toFixed(2)} < ${passThreshold.toFixed(2)})`;
}

function ContextBlock({ label, body, badge }: { label: string; body: string; badge?: string }) {
  return (
    <div className="border border-border-subtle bg-well rounded-ctrl p-3">
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <span className="font-mono text-[10px] font-semibold uppercase tracking-wide text-text-secondary">{label}</span>
        {badge && (
          <span className="px-1.5 py-0.5 border border-border-active bg-surface-2 rounded-ctrl font-mono text-[10px] leading-none uppercase text-text-peak">
            {badge}
          </span>
        )}
      </div>
      <p className="text-[12px] leading-relaxed text-text-primary whitespace-pre-wrap break-words">{body}</p>
    </div>
  );
}

export function ReviewQueueView() {
  const { state, actions, meta } = useStudio();
  const results = useMemo(() => state.runDetail?.results ?? [], [state.runDetail]);
  const rubric = state.runDetail?.rubric ?? meta.activeRubric;
  const passThreshold = rubric?.passThreshold ?? 0.75;
  const confidenceThreshold = rubric?.confidenceThreshold ?? 0.78;

  const [filter, setFilter] = useState<QueueFilter>(() => {
    if (state.selectedRowId !== null) {
      const target = results.find((r) => r.rowId === state.selectedRowId);
      if (target && target.routingStatus !== 'needs_review') return 'all';
    }
    return 'needs_review';
  });
  const [focusedRowId, setFocusedRowId] = useState<number | null>(() => state.selectedRowId);
  const [rationaleDraft, setRationaleDraft] = useState('');
  const [editMode, setEditMode] = useState(false);
  const [goldDraft, setGoldDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [verdictFeedback, setVerdictFeedback] = useState<{ externalRowId: string; verdict: 'approved' | 'rejected' | 'edited' } | null>(null);
  const submittingRef = useRef(false);
  const goldTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const editGoldButtonRef = useRef<HTMLButtonElement | null>(null);
  const resultsRef = useRef(results);
  const lastConsumedSelectedRowIdRef = useRef<number | null>(state.selectedRowId);

  useEffect(() => {
    if (!verdictFeedback) return;
    const timer = window.setTimeout(() => setVerdictFeedback(null), 3500);
    return () => window.clearTimeout(timer);
  }, [verdictFeedback]);

  useEffect(() => {
    if (!editMode) return;
    const rafId = requestAnimationFrame(() => {
      goldTextareaRef.current?.focus();
    });
    return () => cancelAnimationFrame(rafId);
  }, [editMode]);

  useEffect(() => {
    resultsRef.current = results;
  }, [results]);

  useEffect(() => {
    if (state.selectedRowId === null) {
      lastConsumedSelectedRowIdRef.current = null;
      return;
    }
    if (state.selectedRowId === lastConsumedSelectedRowIdRef.current) return;
    lastConsumedSelectedRowIdRef.current = state.selectedRowId;
    setFocusedRowId(state.selectedRowId);
    const target = resultsRef.current.find((r) => r.rowId === state.selectedRowId);
    if (target && target.routingStatus !== 'needs_review') setFilter('all');
  }, [state.selectedRowId]);

  const needsReviewCount = useMemo(
    () => results.filter((r) => r.routingStatus === 'needs_review').length,
    [results],
  );

  const visibleRows = useMemo(
    () => (filter === 'needs_review' ? results.filter((r) => r.routingStatus === 'needs_review') : results),
    [filter, results],
  );

  const currentIndex = useMemo(() => {
    if (visibleRows.length === 0) return -1;
    if (focusedRowId !== null) {
      const found = visibleRows.findIndex((r) => r.rowId === focusedRowId);
      if (found >= 0) return found;
    }
    return 0;
  }, [visibleRows, focusedRowId]);

  const activeRow = currentIndex >= 0 ? (visibleRows[currentIndex] ?? null) : null;

  const criterionNameMap = useMemo(() => {
    const map = new Map<string, { name: string; weight: number }>();
    for (const c of rubric?.criteria ?? []) map.set(c.key, { name: c.name, weight: c.weight });
    return map;
  }, [rubric]);

  const resetRowInputs = useCallback(() => {
    setEditMode(false);
    setGoldDraft('');
    setRationaleDraft('');
    setLocalError(null);
  }, []);

  const goPrev = useCallback(() => {
    if (visibleRows.length <= 1 || currentIndex < 0) return;
    const prevIdx = (currentIndex - 1 + visibleRows.length) % visibleRows.length;
    const prev = visibleRows[prevIdx];
    if (prev) {
      setFocusedRowId(prev.rowId);
      resetRowInputs();
    }
  }, [visibleRows, currentIndex, resetRowInputs]);

  const goNext = useCallback(() => {
    if (visibleRows.length <= 1 || currentIndex < 0) return;
    const nextIdx = (currentIndex + 1) % visibleRows.length;
    const next = visibleRows[nextIdx];
    if (next) {
      setFocusedRowId(next.rowId);
      resetRowInputs();
    }
  }, [visibleRows, currentIndex, resetRowInputs]);

  const openEditGold = useCallback(() => {
    if (!activeRow || submitting) return;
    setGoldDraft(activeRow.goldAnswer ?? activeRow.referenceAnswer ?? activeRow.modelOutput);
    setLocalError(null);
    setEditMode(true);
  }, [activeRow, submitting]);

  const cancelEditGold = useCallback(() => {
    setEditMode(false);
    setLocalError(null);
    requestAnimationFrame(() => {
      editGoldButtonRef.current?.focus();
    });
  }, []);

  const submitVerdict = useCallback(
    async (verdict: 'approved' | 'rejected' | 'edited') => {
      if (!activeRow || submittingRef.current) return;
      if (verdict === 'edited' && goldDraft.trim().length === 0) {
        setLocalError('Golden answer cannot be empty.');
        return;
      }
      const reviewedExternalId = activeRow.externalRowId;
      const nextAfterRemoval =
        filter === 'needs_review'
          ? (visibleRows[currentIndex + 1]?.rowId ?? visibleRows[currentIndex - 1]?.rowId ?? null)
          : activeRow.rowId;

      submittingRef.current = true;
      setSubmitting(true);
      setLocalError(null);
      try {
        await actions.submitReview({
          resultId: activeRow.id,
          verdict,
          rationale: rationaleDraft.trim() || undefined,
          ...(verdict === 'edited' ? { goldAnswer: goldDraft.trim() } : {}),
        });
        resetRowInputs();
        setVerdictFeedback({ externalRowId: reviewedExternalId, verdict });
        if (nextAfterRemoval !== null) {
          setFocusedRowId(nextAfterRemoval);
          if (verdict === 'edited') {
            requestAnimationFrame(() => {
              editGoldButtonRef.current?.focus();
            });
          }
        }
      } catch (err) {
        setLocalError(err instanceof Error ? err.message : 'Failed to save human review');
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [activeRow, goldDraft, filter, visibleRows, currentIndex, actions, rationaleDraft, resetRowInputs],
  );

  const keyStateRef = useRef({
    modalsOpen: false,
    editMode: false,
    cancelEdit: () => {},
    approve: () => {},
    reject: () => {},
    openEdit: () => {},
    prev: () => {},
    next: () => {},
  });

  useEffect(() => {
    keyStateRef.current = {
      modalsOpen: state.commandPaletteOpen || state.intakeOpen,
      editMode,
      cancelEdit: cancelEditGold,
      approve: () => void submitVerdict('approved'),
      reject: () => void submitVerdict('rejected'),
      openEdit: openEditGold,
      prev: goPrev,
      next: goNext,
    };
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat) return;
      const latest = keyStateRef.current;
      if (latest.modalsOpen) return;
      if (latest.editMode) {
        if (event.key === 'Escape') {
          event.preventDefault();
          latest.cancelEdit();
        }
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || isEditableTarget(event.target)) return;
      const key = event.key.toLowerCase();
      if (key === 'a') { event.preventDefault(); latest.approve(); }
      else if (key === 'r') { event.preventDefault(); latest.reject(); }
      else if (key === 'e') { event.preventDefault(); latest.openEdit(); }
      else if (key === 'n') { event.preventDefault(); latest.next(); }
      else if (key === 'p') { event.preventDefault(); latest.prev(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  if (results.length === 0) {
    return (
      <section aria-label="HITL review queue" className="flex-1 min-h-0 border border-border-subtle bg-surface-1 rounded-ctrl p-6 flex flex-col items-center justify-center gap-3 text-center">
        <h2 className="font-mono text-[12px] font-semibold uppercase tracking-wide text-text-peak">02 // HITL REVIEW QUEUE EMPTY</h2>
        <p className="text-[12px] text-text-secondary max-w-md">Launch an evaluation run from Pipeline to route deterministic failures and low-confidence rows into this triage queue.</p>
        <button type="button" onClick={() => actions.setActiveView('pipeline')} className="h-[32px] px-3 bg-text-peak text-void hover:bg-text-primary active:brightness-95 rounded-ctrl font-mono text-[10px] font-bold uppercase tracking-label transition-colors">
          JUMP TO 01 PIPELINE
        </button>
      </section>
    );
  }

  const badge = activeRow ? getRowBadge(activeRow) : null;
  const confPct = activeRow ? Math.round(Math.min(1, Math.max(0, activeRow.confidence)) * 100) : 0;
  const gatePct = Math.round(Math.min(1, Math.max(0, confidenceThreshold)) * 100);

  return (
    <section aria-label="HITL review queue" className="flex-1 min-h-0 border border-border-subtle bg-surface-1 rounded-ctrl flex flex-col overflow-hidden">
      <div className="min-h-[36px] px-3 py-1 border-b border-border-subtle bg-well flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-mono text-[12px] font-semibold uppercase tracking-wide text-text-peak mr-1">02 // HITL REVIEW QUEUE</h2>
          <div role="group" aria-label="Queue row filter" className="inline-flex h-[28px] border border-border-interactive bg-void rounded-ctrl p-0.5">
            <button
              type="button"
              aria-pressed={filter === 'needs_review'}
              onClick={() => { setFilter('needs_review'); resetRowInputs(); }}
              className={`px-2 rounded-ctrl font-mono text-[10px] uppercase tracking-label tabular transition-colors ${
                filter === 'needs_review' ? 'bg-surface-2 border border-border-active text-text-peak' : 'border border-transparent text-text-secondary hover:text-text-primary'
              }`}
            >
              NEEDS REVIEW ({needsReviewCount})
            </button>
            <button
              type="button"
              aria-pressed={filter === 'all'}
              onClick={() => { setFilter('all'); resetRowInputs(); }}
              className={`px-2 rounded-ctrl font-mono text-[10px] uppercase tracking-label tabular transition-colors ${
                filter === 'all' ? 'bg-surface-2 border border-border-active text-text-peak' : 'border border-transparent text-text-secondary hover:text-text-primary'
              }`}
            >
              ALL ROWS ({results.length})
            </button>
          </div>
          <span className="font-mono text-[10px] uppercase tracking-label text-text-primary tabular">
            {activeRow ? `ITEM ${currentIndex + 1} OF ${visibleRows.length}` : 'ITEM 0 OF 0'}
          </span>
        </div>

        <div className="hidden md:flex items-center gap-2 font-mono text-[10px] text-text-secondary">
          {[['A', 'APPROVE'], ['R', 'REJECT'], ['E', 'EDIT GOLD'], ['N/P', 'NAV']].map(([key, label]) => (
            <span key={key} className="inline-flex items-center gap-1">
              <kbd className="px-1.5 py-0.5 border border-border-interactive bg-void rounded-ctrl text-[10px] leading-none text-text-peak">{key}</kbd>
              <span>{label}</span>
            </span>
          ))}
        </div>
      </div>

      {!activeRow ? (
        <div className="flex-1 flex flex-col items-center justify-center p-6 gap-3 text-center">
          <div className="font-mono text-[12px] font-semibold uppercase tracking-wide text-text-peak">ALL ESCALATED ROWS REVIEWED</div>
          {verdictFeedback && (
            <div role="status" className="px-3 py-1.5 border border-border-active bg-surface-2 rounded-ctrl font-mono text-[10px] text-text-peak tabular">
              {verdictFeedback.verdict === 'rejected'
                ? `× ${verdictFeedback.externalRowId} MARKED REJECTED`
                : verdictFeedback.verdict === 'edited'
                  ? `■ ${verdictFeedback.externalRowId} EDITED GOLD SAVED`
                  : `■ ${verdictFeedback.externalRowId} APPROVED → GOLD DATASET`}
            </div>
          )}
          <p className="text-[12px] text-text-secondary">Every escalated row in this run has a recorded human verdict.</p>
          <button
            type="button"
            onClick={() => setFilter('all')}
            className="h-[32px] px-3 border border-border-active bg-surface-2 hover:border-text-peak active:brightness-95 rounded-ctrl font-mono text-[10px] uppercase tracking-label text-text-peak tabular transition-colors"
          >
            VIEW ALL ROWS ({results.length})
          </button>
        </div>
      ) : (
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-border-subtle overflow-y-auto lg:overflow-hidden">
          <div className="min-h-0 overflow-y-auto studio-scroll p-3 flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-border-subtle">
              <div className="flex items-center gap-2">
                <span className="font-mono text-[13px] font-semibold text-text-peak tabular">{activeRow.externalRowId}</span>
                {badge && (
                  <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-ctrl font-mono text-[10px] leading-none tracking-label ${badge.className}`}>
                    <span aria-hidden="true">{badge.glyph}</span>
                    <span className={badge.labelClassName}>{badge.label}</span>
                  </span>
                )}
                {activeRow.isGold && (
                  <span className="px-1.5 py-0.5 border border-border-active bg-surface-2 rounded-ctrl font-mono text-[10px] leading-none uppercase text-text-peak">■ GOLD</span>
                )}
              </div>
              <button
                type="button"
                title="Isolate this row's pipeline path in 01 Pipeline"
                onClick={() => { actions.selectRow(activeRow.rowId); actions.setActiveView('pipeline'); }}
                className="h-[24px] px-2 border border-border-interactive bg-well hover:border-border-active active:bg-surface-2 rounded-ctrl font-mono text-[10px] uppercase tracking-label text-text-primary transition-colors"
              >
                ISOLATE IN PIPELINE
              </button>
            </div>

            <ContextBlock label="INPUT PROMPT" body={activeRow.inputText} />
            <ContextBlock label="RETRIEVED GROUNDING CONTEXT" body={activeRow.contextText} />
            <ContextBlock label="CANDIDATE MODEL OUTPUT" body={activeRow.modelOutput} />
            {activeRow.referenceAnswer && <ContextBlock label="REFERENCE ANSWER" body={activeRow.referenceAnswer} />}
            {activeRow.isGold && activeRow.goldAnswer && <ContextBlock label="PROMOTED GOLD ANSWER" body={activeRow.goldAnswer} badge="GOLD DATASET" />}
          </div>

          <div className="min-h-0 flex flex-col overflow-hidden">
            <div className="flex-1 min-h-0 overflow-y-auto studio-scroll p-3 flex flex-col gap-3">
              <div className="border border-border-subtle bg-well rounded-ctrl p-3">
                <div className="font-mono text-[10px] font-semibold uppercase tracking-wide text-text-secondary mb-2">STAGE 1 · DETERMINISTIC PRE-CHECKS</div>
                {activeRow.deterministicPassed ? (
                  <div className="px-2.5 py-1.5 border border-border-interactive bg-surface-1 rounded-ctrl font-mono text-[11px] text-text-primary">■ ALL DETERMINISTIC CHECKS PASSED</div>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    <div className="px-2.5 py-1.5 border border-text-peak bg-text-peak text-void rounded-ctrl font-mono text-[10px] font-bold uppercase tracking-label">◆ STAGE 1 RULE FAILURE · FAIL-CLOSED ESCALATION</div>
                    {activeRow.deterministicFailures.map((f) => (
                      <div key={`${f.rule}-${f.message}`} className="px-2.5 py-1.5 border border-border-interactive bg-surface-1 rounded-ctrl font-mono text-[11px] text-text-primary">
                        <span className="text-text-peak font-semibold">{f.rule}:</span> {f.message}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="border border-border-subtle bg-well rounded-ctrl p-3 flex flex-col gap-2.5">
                <div className="flex items-center justify-between font-mono text-[10px]">
                  <span className="font-semibold uppercase tracking-wide text-text-secondary">STAGE 2 · RUBRIC SCORES</span>
                  <span className="text-text-peak tabular">TOTAL {activeRow.totalScore.toFixed(2)} / PASS ≥ {passThreshold.toFixed(2)}</span>
                </div>
                {activeRow.criterionScores.length === 0 ? (
                  <div className="font-mono text-[11px] text-text-secondary">NO STAGE 2 SCORES (SKIPPED ON STAGE 1 FAILURE)</div>
                ) : (
                  activeRow.criterionScores.map((cs) => {
                    const metaInfo = criterionNameMap.get(cs.key);
                    const pct = Math.round(Math.min(1, Math.max(0, cs.score)) * 100);
                    return (
                      <div key={cs.key} className="flex flex-col gap-1">
                        <div className="flex items-center justify-between font-mono text-[11px]">
                          <span className="text-text-primary tabular">{metaInfo ? `${metaInfo.name} (${Math.round(metaInfo.weight * 100)}%)` : cs.key}</span>
                          <span className="text-text-peak tabular">{cs.score.toFixed(2)}</span>
                        </div>
                        <div aria-hidden="true" className="h-[5px] bg-surface-2 border border-border-interactive rounded-ctrl overflow-hidden">
                          <div className="h-full bg-text-primary" style={{ width: `${pct}%` }} />
                        </div>
                        <p className="text-[12px] text-text-secondary">{cs.rationale}</p>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="border border-border-subtle bg-well rounded-ctrl p-3 flex flex-col gap-2">
                <div className="flex items-center justify-between font-mono text-[10px]">
                  <span className="font-semibold uppercase tracking-wide text-text-secondary">CONFIDENCE GATE</span>
                  <span className="text-text-peak tabular">CONF {activeRow.confidence.toFixed(2)} · GATE {confidenceThreshold.toFixed(2)}</span>
                </div>
                <div aria-hidden="true" className="relative h-[8px] bg-surface-2 border border-border-interactive rounded-ctrl">
                  <div className="h-full bg-text-primary" style={{ width: `${confPct}%` }} />
                  <span className="absolute top-[-3px] bottom-[-3px] w-[2px] bg-text-peak" style={{ left: `${gatePct}%` }} />
                </div>
                <p className="text-[12px] text-text-primary">{activeRow.judgeRationale}</p>
                {!activeRow.judgeRawValid && (
                  <div className="px-2.5 py-1 border border-text-peak bg-surface-2 rounded-ctrl font-mono text-[10px] text-text-peak">◆ JUDGE RAW OUTPUT INVALID · FAIL-CLOSED</div>
                )}
              </div>

              <div className="border border-border-subtle bg-well rounded-ctrl p-3 flex flex-col gap-1.5 font-mono text-[10px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-text-secondary">ORIGINAL LLM CALL (IMMUTABLE)</span>
                  <span className="text-text-primary tabular">{getOriginalEngineCall(activeRow, passThreshold, confidenceThreshold)}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-text-secondary">HUMAN VERDICT</span>
                  <span className="text-text-peak uppercase tabular">
                    {activeRow.humanVerdict ? `${activeRow.humanVerdict} · ${activeRow.reviewedAt ? formatUtcTimestamp(activeRow.reviewedAt) : ''}` : 'PENDING'}
                  </span>
                </div>
                {activeRow.humanRationale && <div className="text-[12px] font-sans text-text-secondary">Rationale: {activeRow.humanRationale}</div>}
              </div>
            </div>

            <div className="shrink-0 border-t border-border-subtle bg-well p-3 flex flex-col gap-2">
              {verdictFeedback && (
                <div role="status" className="px-2.5 py-1.5 border border-border-active bg-surface-2 rounded-ctrl font-mono text-[10px] text-text-peak flex items-center justify-between gap-2 tabular">
                  <span>
                    {verdictFeedback.verdict === 'rejected'
                      ? `× ${verdictFeedback.externalRowId} MARKED REJECTED`
                      : verdictFeedback.verdict === 'edited'
                        ? `■ ${verdictFeedback.externalRowId} EDITED GOLD SAVED`
                        : `■ ${verdictFeedback.externalRowId} APPROVED → GOLD DATASET`}
                  </span>
                  <button type="button" onClick={() => setVerdictFeedback(null)} className="text-text-secondary hover:text-text-peak">DISMISS</button>
                </div>
              )}

              <div>
                <label htmlFor="reviewer-rationale" className="block font-mono text-[10px] uppercase tracking-label text-text-secondary mb-1">
                  OPTIONAL RATIONALE · ATTACHED TO NEXT VERDICT
                </label>
                <input
                  id="reviewer-rationale"
                  type="text"
                  value={rationaleDraft}
                  onChange={(e) => setRationaleDraft(e.target.value)}
                  placeholder="Optional note recorded to immutable audit log..."
                  className="w-full h-[32px] px-3 border border-border-interactive bg-void rounded-ctrl text-[12px] text-text-peak placeholder:text-text-muted"
                />
              </div>

              {editMode && (
                <div className="flex flex-col gap-2 border border-border-active bg-surface-1 rounded-ctrl p-3">
                  <label htmlFor="gold-answer-editor" className="font-mono text-[10px] uppercase tracking-label text-text-peak">
                    GOLDEN ANSWER EDITOR (PROMOTES TO GOLD DATASET)
                  </label>
                  <textarea
                    ref={goldTextareaRef}
                    id="gold-answer-editor"
                    rows={4}
                    value={goldDraft}
                    onChange={(e) => setGoldDraft(e.target.value)}
                    className="w-full p-2.5 border border-border-interactive bg-void rounded-ctrl text-[12px] text-text-peak"
                  />
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={cancelEditGold}
                      className="h-[28px] px-2.5 border border-border-interactive bg-void hover:border-border-active active:bg-surface-2 rounded-ctrl font-mono text-[10px] uppercase tracking-label text-text-secondary transition-colors"
                    >
                      CANCEL (ESC)
                    </button>
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => void submitVerdict('edited')}
                      className="h-[28px] px-3 bg-text-peak text-void hover:bg-text-primary active:brightness-95 rounded-ctrl font-mono text-[10px] font-bold uppercase tracking-label disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
                    >
                      {submitting ? 'SAVING...' : 'SAVE GOLD'}
                    </button>
                  </div>
                </div>
              )}

              {localError && (
                <div role="alert" className="px-2.5 py-1.5 border border-text-peak bg-surface-2 rounded-ctrl font-mono text-[10px] text-text-peak">◆ {localError}</div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={submitting}
                    aria-keyshortcuts="a"
                    title="Approve row and promote to Gold Dataset (A)"
                    onClick={() => void submitVerdict('approved')}
                    className="h-[32px] px-3 bg-text-peak text-void hover:bg-text-primary active:brightness-95 rounded-ctrl font-mono text-[10px] font-bold uppercase tracking-label disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
                  >
                    [A] APPROVE → GOLD
                  </button>
                  <button
                    type="button"
                    disabled={submitting}
                    aria-keyshortcuts="r"
                    title="Reject row (R)"
                    onClick={() => void submitVerdict('rejected')}
                    className="h-[32px] px-3 border border-border-active bg-surface-2 hover:border-text-peak active:brightness-95 text-text-peak rounded-ctrl font-mono text-[10px] uppercase tracking-label disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
                  >
                    [R] REJECT
                  </button>
                  <button
                    ref={editGoldButtonRef}
                    type="button"
                    disabled={submitting}
                    aria-keyshortcuts="e"
                    title="Edit golden answer and promote (E)"
                    onClick={openEditGold}
                    className="h-[32px] px-3 border border-border-interactive bg-void hover:border-border-active active:bg-surface-2 text-text-primary rounded-ctrl font-mono text-[10px] uppercase tracking-label disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
                  >
                    [E] EDIT GOLD
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={visibleRows.length <= 1}
                    aria-keyshortcuts="p"
                    title="Previous item (P)"
                    onClick={goPrev}
                    className="h-[32px] px-3 border border-border-interactive bg-void hover:border-border-active active:bg-surface-2 text-text-primary rounded-ctrl font-mono text-[10px] uppercase tracking-label disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
                  >
                    [P] PREV
                  </button>
                  <button
                    type="button"
                    disabled={visibleRows.length <= 1}
                    aria-keyshortcuts="n"
                    title="Next item (N)"
                    onClick={goNext}
                    className="h-[32px] px-3 border border-border-interactive bg-void hover:border-border-active active:bg-surface-2 text-text-primary rounded-ctrl font-mono text-[10px] uppercase tracking-label disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
                  >
                    [N] NEXT
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
