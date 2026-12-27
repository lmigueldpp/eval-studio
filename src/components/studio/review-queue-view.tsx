'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RoutingStatus } from '@/lib/eval/types';
import { formatUtcTimestamp } from '@/lib/studio/formatters';
import type { StudioResultRow } from '@/lib/studio/types';
import { useStudio } from './studio-provider';

type QueueFilter = 'needs_review' | 'all';

const STATUS_BADGE: Record<RoutingStatus, { glyph: string; label: string; className: string }> = {
  auto_approved: { glyph: '■', label: 'PASS', className: 'border border-[#2A2A2E] bg-[#0A0A0B] text-[#A1A1AA]' },
  human_approved: { glyph: '■', label: 'APPR', className: 'border border-[#52525B] bg-[#18181B] text-[#FFFFFF]' },
  needs_review: { glyph: '◐', label: 'ESC', className: 'status-tag-esc text-[#EDEDEF]' },
  auto_rejected: { glyph: '◆', label: 'FAIL', className: 'border border-[#FFFFFF] bg-[#FFFFFF] text-[#050505] font-bold' },
  human_rejected: { glyph: '×', label: 'REJ', className: 'border border-[#2E2E32] bg-[#0A0A0B] text-[#A1A1AA] line-through' },
};

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));
}

function getRowBadge(row: StudioResultRow) {
  if (!row.deterministicPassed && row.routingStatus === 'needs_review') return STATUS_BADGE.auto_rejected;
  return STATUS_BADGE[row.routingStatus];
}

function getOriginalEngineCall(row: StudioResultRow, passThreshold: number, confidenceThreshold: number): string {
  if (!row.deterministicPassed) return 'STAGE 1 FAIL -> ESCALATED';
  if (!row.judgeRawValid) return 'SCHEMA PARSE FAIL -> ESCALATED';
  if (row.confidence < confidenceThreshold) return `LOW CONF (< ${confidenceThreshold.toFixed(2)}) -> ESCALATED`;
  if (row.totalScore >= passThreshold) return `PASS (${row.totalScore.toFixed(2)} >= ${passThreshold.toFixed(2)})`;
  return `BELOW PASS (${row.totalScore.toFixed(2)} < ${passThreshold.toFixed(2)})`;
}

function ContextBlock({ label, body, badge }: { label: string; body: string; badge?: string }) {
  return (
    <div className="border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] p-3">
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-[#A1A1AA]">{label}</span>
        {badge && (
          <span className="px-1.5 py-0.5 border border-[#52525B] bg-[#18181B] rounded-[2px] font-mono text-[9px] uppercase text-[#FFFFFF]">
            {badge}
          </span>
        )}
      </div>
      <p className="text-[12px] leading-relaxed text-[#EDEDEF] whitespace-pre-wrap break-words">{body}</p>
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
  const submittingRef = useRef(false);
  const goldTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const resultsRef = useRef(results);
  const lastConsumedSelectedRowIdRef = useRef<number | null>(state.selectedRowId);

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
    if (visibleRows.length === 0 || currentIndex < 0) return;
    const prevIdx = (currentIndex - 1 + visibleRows.length) % visibleRows.length;
    const prev = visibleRows[prevIdx];
    if (prev) {
      setFocusedRowId(prev.rowId);
      resetRowInputs();
    }
  }, [visibleRows, currentIndex, resetRowInputs]);

  const goNext = useCallback(() => {
    if (visibleRows.length === 0 || currentIndex < 0) return;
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

  const submitVerdict = useCallback(
    async (verdict: 'approved' | 'rejected' | 'edited') => {
      if (!activeRow || submittingRef.current) return;
      if (verdict === 'edited' && goldDraft.trim().length === 0) {
        setLocalError('Golden answer cannot be empty.');
        return;
      }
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
        if (nextAfterRemoval !== null) setFocusedRowId(nextAfterRemoval);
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
      cancelEdit: () => {
        setEditMode(false);
        setLocalError(null);
      },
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
      if (event.metaKey || event.ctrlKey || event.altKey || isEditableElement(event.target)) return;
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
      <section aria-label="HITL review queue" className="flex-1 min-h-0 border border-[#1F1F23] bg-[#111113] rounded-[2px] p-6 flex flex-col items-center justify-center gap-3 text-center">
        <h2 className="font-mono text-[11px] uppercase tracking-[0.08em] text-[#FFFFFF]">02 // HITL REVIEW QUEUE EMPTY</h2>
        <p className="text-[12px] text-[#A1A1AA] max-w-md">Launch an evaluation run from Pipeline to route deterministic failures and low-confidence rows into this triage queue.</p>
        <button type="button" onClick={() => actions.setActiveView('pipeline')} className="px-3 py-1.5 bg-[#FFFFFF] text-[#050505] rounded-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.07em]">JUMP TO 01 PIPELINE</button>
      </section>
    );
  }

  const badge = activeRow ? getRowBadge(activeRow) : null;
  const confPct = activeRow ? Math.round(Math.min(1, Math.max(0, activeRow.confidence)) * 100) : 0;
  const gatePct = Math.round(Math.min(1, Math.max(0, confidenceThreshold)) * 100);

  return (
    <section aria-label="HITL review queue" className="flex-1 min-h-0 border border-[#1F1F23] bg-[#111113] rounded-[2px] flex flex-col overflow-hidden">
      <div className="min-h-[40px] px-3 py-1.5 border-b border-[#1F1F23] bg-[#0A0A0B] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-[#FFFFFF] mr-1">02 // HITL REVIEW QUEUE</h2>
          <div role="group" aria-label="Queue row filter" className="inline-flex border border-[#2E2E32] bg-[#050505] rounded-[2px] p-0.5">
            <button type="button" aria-pressed={filter === 'needs_review'} onClick={() => { setFilter('needs_review'); resetRowInputs(); }} className={`px-2 py-1 rounded-[2px] font-mono text-[10px] uppercase tracking-[0.05em] tabular ${filter === 'needs_review' ? 'bg-[#18181B] border border-[#52525B] text-[#FFFFFF]' : 'border border-transparent text-[#A1A1AA] hover:text-[#EDEDEF]'}`}>
              NEEDS REVIEW ({needsReviewCount})
            </button>
            <button type="button" aria-pressed={filter === 'all'} onClick={() => { setFilter('all'); resetRowInputs(); }} className={`px-2 py-1 rounded-[2px] font-mono text-[10px] uppercase tracking-[0.05em] tabular ${filter === 'all' ? 'bg-[#18181B] border border-[#52525B] text-[#FFFFFF]' : 'border border-transparent text-[#A1A1AA] hover:text-[#EDEDEF]'}`}>
              ALL ROWS ({results.length})
            </button>
          </div>
          <span className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#EDEDEF] tabular">
            {activeRow ? `ITEM ${currentIndex + 1} OF ${visibleRows.length}` : 'ITEM 0 OF 0'}
          </span>
        </div>

        <div className="hidden md:flex items-center gap-2 font-mono text-[10px] text-[#A1A1AA]">
          {[['A', 'APPROVE'], ['R', 'REJECT'], ['E', 'EDIT GOLD'], ['N/P', 'NAV']].map(([key, label]) => (
            <span key={key} className="inline-flex items-center gap-1">
              <kbd className="px-1.5 py-0.5 border border-[#2E2E32] bg-[#050505] rounded-[2px] text-[9px] text-[#FFFFFF]">{key}</kbd>
              <span>{label}</span>
            </span>
          ))}
        </div>
      </div>

      {!activeRow ? (
        <div className="flex-1 flex flex-col items-center justify-center p-6 gap-3 text-center">
          <div className="font-mono text-[11px] uppercase tracking-[0.08em] text-[#FFFFFF]">ALL ESCALATED ROWS REVIEWED</div>
          <p className="text-[12px] text-[#A1A1AA]">Every escalated row in this run has a recorded human verdict.</p>
          <button type="button" onClick={() => setFilter('all')} className="px-3 py-1.5 border border-[#52525B] bg-[#18181B] hover:border-[#FFFFFF] rounded-[2px] font-mono text-[10px] uppercase tracking-[0.06em] text-[#FFFFFF]">VIEW ALL ROWS ({results.length})</button>
        </div>
      ) : (
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-[#1F1F23] overflow-y-auto lg:overflow-hidden">
          <div className="min-h-0 overflow-y-auto studio-scroll p-3 flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#1F1F23]">
              <div className="flex items-center gap-2">
                <span className="font-mono text-[13px] font-semibold text-[#FFFFFF] tabular">{activeRow.externalRowId}</span>
                {badge && (
                  <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[2px] font-mono text-[9px] leading-none tracking-[0.04em] ${badge.className}`}>
                    <span aria-hidden="true">{badge.glyph}</span><span>{badge.label}</span>
                  </span>
                )}
                {activeRow.isGold && (
                  <span className="px-1.5 py-0.5 border border-[#52525B] bg-[#18181B] rounded-[2px] font-mono text-[9px] uppercase text-[#FFFFFF]">■ GOLD</span>
                )}
              </div>
              <button type="button" onClick={() => { actions.selectRow(activeRow.rowId); actions.setActiveView('pipeline'); }} className="px-2 py-0.5 border border-[#2E2E32] bg-[#0A0A0B] hover:border-[#52525B] rounded-[2px] font-mono text-[9px] uppercase text-[#EDEDEF]">ISOLATE IN PIPELINE</button>
            </div>

            <ContextBlock label="INPUT PROMPT" body={activeRow.inputText} />
            <ContextBlock label="RETRIEVED GROUNDING CONTEXT" body={activeRow.contextText} />
            <ContextBlock label="CANDIDATE MODEL OUTPUT" body={activeRow.modelOutput} />
            {activeRow.referenceAnswer && <ContextBlock label="REFERENCE ANSWER" body={activeRow.referenceAnswer} />}
            {activeRow.isGold && activeRow.goldAnswer && <ContextBlock label="PROMOTED GOLD ANSWER" body={activeRow.goldAnswer} badge="GOLD DATASET" />}
          </div>

          <div className="min-h-0 overflow-y-auto studio-scroll p-3 flex flex-col gap-3">
            <div className="border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] p-3">
              <div className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-[#A1A1AA] mb-2">STAGE 1 · DETERMINISTIC PRE-CHECKS</div>
              {activeRow.deterministicPassed ? (
                <div className="px-2 py-1 border border-[#2E2E32] bg-[#111113] rounded-[2px] font-mono text-[10px] text-[#EDEDEF]">■ ALL DETERMINISTIC CHECKS PASSED</div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  <div className="px-2 py-1 border border-[#FFFFFF] bg-[#FFFFFF] text-[#050505] rounded-[2px] font-mono text-[10px] font-bold uppercase">◆ STAGE 1 RULE FAILURE — FAIL-CLOSED ESCALATION</div>
                  {activeRow.deterministicFailures.map((f) => (
                    <div key={`${f.rule}-${f.message}`} className="px-2 py-1.5 border border-[#2E2E32] bg-[#111113] rounded-[2px] font-mono text-[10px] text-[#EDEDEF]">
                      <span className="text-[#FFFFFF] font-semibold">{f.rule}:</span> {f.message}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] p-3 flex flex-col gap-2.5">
              <div className="flex items-center justify-between font-mono text-[10px]">
                <span className="font-semibold uppercase tracking-[0.08em] text-[#A1A1AA]">STAGE 2 · RUBRIC SCORES</span>
                <span className="text-[#FFFFFF] tabular">TOTAL {activeRow.totalScore.toFixed(2)} / PASS ≥ {passThreshold.toFixed(2)}</span>
              </div>
              {activeRow.criterionScores.length === 0 ? (
                <div className="font-mono text-[10px] text-[#A1A1AA]">NO STAGE 2 SCORES (SKIPPED ON STAGE 1 FAILURE)</div>
              ) : (
                activeRow.criterionScores.map((cs) => {
                  const metaInfo = criterionNameMap.get(cs.key);
                  const pct = Math.round(Math.min(1, Math.max(0, cs.score)) * 100);
                  return (
                    <div key={cs.key} className="flex flex-col gap-1">
                      <div className="flex items-center justify-between font-mono text-[10px]">
                        <span className="text-[#EDEDEF]">{metaInfo ? `${metaInfo.name} (${Math.round(metaInfo.weight * 100)}%)` : cs.key}</span>
                        <span className="text-[#FFFFFF] tabular">{cs.score.toFixed(2)}</span>
                      </div>
                      <div aria-hidden="true" className="h-[5px] bg-[#18181B] border border-[#2E2E32] rounded-[2px] overflow-hidden">
                        <div className="h-full bg-[#EDEDEF]" style={{ width: `${pct}%` }} />
                      </div>
                      <p className="text-[11px] text-[#A1A1AA]">{cs.rationale}</p>
                    </div>
                  );
                })
              )}
            </div>

            <div className="border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] p-3 flex flex-col gap-2">
              <div className="flex items-center justify-between font-mono text-[10px]">
                <span className="font-semibold uppercase tracking-[0.08em] text-[#A1A1AA]">CONFIDENCE GATE</span>
                <span className="text-[#FFFFFF] tabular">CONF {activeRow.confidence.toFixed(2)} · GATE {confidenceThreshold.toFixed(2)}</span>
              </div>
              <div aria-hidden="true" className="relative h-[8px] bg-[#18181B] border border-[#2E2E32] rounded-[2px]">
                <div className="h-full bg-[#EDEDEF]" style={{ width: `${confPct}%` }} />
                <span className="absolute top-[-3px] bottom-[-3px] w-[2px] bg-[#FFFFFF]" style={{ left: `${gatePct}%` }} />
              </div>
              <p className="text-[12px] text-[#EDEDEF]">{activeRow.judgeRationale}</p>
              {!activeRow.judgeRawValid && (
                <div className="px-2 py-1 border border-[#FFFFFF] bg-[#18181B] rounded-[2px] font-mono text-[10px] text-[#FFFFFF]">◆ JUDGE RAW OUTPUT INVALID — FAIL-CLOSED</div>
              )}
            </div>

            <div className="border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] p-3 flex flex-col gap-1.5 font-mono text-[10px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[#A1A1AA]">ORIGINAL LLM CALL (IMMUTABLE)</span>
                <span className="text-[#EDEDEF] tabular">{getOriginalEngineCall(activeRow, passThreshold, confidenceThreshold)}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[#A1A1AA]">HUMAN VERDICT</span>
                <span className="text-[#FFFFFF] uppercase tabular">
                  {activeRow.humanVerdict ? `${activeRow.humanVerdict} · ${activeRow.reviewedAt ? formatUtcTimestamp(activeRow.reviewedAt) : ''}` : 'PENDING'}
                </span>
              </div>
              {activeRow.humanRationale && <div className="text-[11px] font-sans text-[#A1A1AA]">Rationale: {activeRow.humanRationale}</div>}
            </div>

            <div className="border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] p-3 flex flex-col gap-2.5 mt-auto">
              <div>
                <label htmlFor="reviewer-rationale" className="block font-mono text-[10px] uppercase tracking-[0.06em] text-[#A1A1AA] mb-1">
                  REVIEWER RATIONALE (OPTIONAL)
                </label>
                <input
                  id="reviewer-rationale"
                  type="text"
                  value={rationaleDraft}
                  onChange={(e) => setRationaleDraft(e.target.value)}
                  placeholder="Optional note recorded to immutable audit log..."
                  className="w-full h-[30px] px-2.5 border border-[#2E2E32] bg-[#050505] rounded-[2px] text-[12px] text-[#FFFFFF] placeholder:text-[#A1A1AA]"
                />
              </div>

              {editMode && (
                <div className="flex flex-col gap-2 border border-[#52525B] bg-[#111113] rounded-[2px] p-2.5">
                  <label htmlFor="gold-answer-editor" className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#FFFFFF]">
                    GOLDEN ANSWER EDITOR (PROMOTES TO GOLD DATASET)
                  </label>
                  <textarea
                    ref={goldTextareaRef}
                    id="gold-answer-editor"
                    rows={4}
                    value={goldDraft}
                    onChange={(e) => setGoldDraft(e.target.value)}
                    className="w-full p-2 border border-[#2E2E32] bg-[#050505] rounded-[2px] text-[12px] text-[#FFFFFF]"
                  />
                  <div className="flex items-center justify-end gap-2">
                    <button type="button" onClick={() => { setEditMode(false); setLocalError(null); }} className="px-2.5 py-1 border border-[#2E2E32] bg-[#050505] hover:border-[#52525B] rounded-[2px] font-mono text-[10px] uppercase text-[#A1A1AA]">CANCEL (ESC)</button>
                    <button type="button" disabled={submitting} onClick={() => void submitVerdict('edited')} className="px-3 py-1 bg-[#FFFFFF] text-[#050505] hover:bg-[#EDEDEF] rounded-[2px] font-mono text-[10px] font-bold uppercase disabled:opacity-50">{submitting ? 'SAVING...' : 'SAVE GOLD'}</button>
                  </div>
                </div>
              )}

              {localError && (
                <div role="alert" className="px-2.5 py-1.5 border border-[#FFFFFF] bg-[#18181B] rounded-[2px] font-mono text-[10px] text-[#FFFFFF]">◆ {localError}</div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <button type="button" disabled={submitting} aria-keyshortcuts="a" onClick={() => void submitVerdict('approved')} className="h-[30px] px-2.5 bg-[#FFFFFF] text-[#050505] hover:bg-[#EDEDEF] rounded-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.05em] disabled:opacity-50">[A] APPROVE → GOLD</button>
                  <button type="button" disabled={submitting} aria-keyshortcuts="r" onClick={() => void submitVerdict('rejected')} className="h-[30px] px-2.5 border border-[#52525B] bg-[#18181B] hover:border-[#FFFFFF] text-[#FFFFFF] rounded-[2px] font-mono text-[10px] uppercase tracking-[0.05em] disabled:opacity-50">[R] REJECT</button>
                  <button type="button" disabled={submitting} aria-keyshortcuts="e" onClick={openEditGold} className="h-[30px] px-2.5 border border-[#2E2E32] bg-[#050505] hover:border-[#52525B] text-[#EDEDEF] rounded-[2px] font-mono text-[10px] uppercase tracking-[0.05em] disabled:opacity-50">[E] EDIT GOLD</button>
                </div>
                <div className="flex items-center gap-1.5">
                  <button type="button" aria-keyshortcuts="p" onClick={goPrev} className="h-[30px] px-2.5 border border-[#2E2E32] bg-[#050505] hover:border-[#52525B] text-[#EDEDEF] rounded-[2px] font-mono text-[10px] uppercase">[P] PREV</button>
                  <button type="button" aria-keyshortcuts="n" onClick={goNext} className="h-[30px] px-2.5 border border-[#2E2E32] bg-[#050505] hover:border-[#52525B] text-[#EDEDEF] rounded-[2px] font-mono text-[10px] uppercase">[N] NEXT</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
