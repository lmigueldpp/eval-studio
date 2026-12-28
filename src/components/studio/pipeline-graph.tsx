'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  buildBezierLUT,
  easeInOutQuint,
  getRowEdgePath,
  lerpDecay,
  sampleBezierLUT,
  type BezierLUT,
  type CubicBezierEdge,
} from '@/lib/studio/pipeline-math';
import type { StudioView } from '@/lib/studio/types';
import { useStudio } from './studio-provider';
import { DEFAULT_CANVAS_PALETTE, readCanvasPalette, useHiDpiCanvas, type CanvasFrameHandler } from './use-hidpi-canvas';

interface StageNodeDef {
  id: string;
  code: string;
  label: string;
  nx: number;
  ny: number;
  targetView?: StudioView;
  tooltip?: string;
}

const STAGE_NODES: readonly StageNodeDef[] = [
  { id: 'intake', code: '01', label: 'INTAKE', nx: 0.08, ny: 0.42 },
  {
    id: 'deterministic',
    code: '02',
    label: 'DETERM',
    nx: 0.25,
    ny: 0.42,
    tooltip: 'Stage 1 deterministic rule checks (PII, unauthorized refunds, arithmetic, output length)',
  },
  { id: 'judge', code: '03', label: 'JUDGE', nx: 0.43, ny: 0.24 },
  { id: 'gate', code: '04', label: 'GATE <0.78', nx: 0.61, ny: 0.24 },
  { id: 'autopass', code: '05A', label: 'AUTO-PASS', nx: 0.79, ny: 0.16 },
  {
    id: 'hitl',
    code: '05B',
    label: 'HITL QUEUE',
    nx: 0.61,
    ny: 0.62,
    targetView: 'queue',
    tooltip: 'Open 02 HITL Review Queue to triage escalated rows',
  },
  {
    id: 'gold',
    code: 'OUT',
    label: 'GOLD DATASET',
    nx: 0.92,
    ny: 0.42,
    targetView: 'audit',
    tooltip: 'Open 04 Audit & Exports to download verified Gold Dataset',
  },
];

interface EdgeDef { id: string; from: readonly [number, number]; to: readonly [number, number]; curve: 'horizontal' | 's-curve' | 'vertical' | 'bypass'; dashed?: boolean; }

const EDGE_DEFS: readonly EdgeDef[] = [
  { id: 'intake->deterministic', from: [0.08, 0.42], to: [0.25, 0.42], curve: 'horizontal' },
  { id: 'deterministic->judge', from: [0.25, 0.42], to: [0.43, 0.24], curve: 's-curve' },
  { id: 'deterministic->hitl', from: [0.25, 0.42], to: [0.61, 0.62], curve: 'bypass', dashed: true },
  { id: 'judge->gate', from: [0.43, 0.24], to: [0.61, 0.24], curve: 'horizontal' },
  { id: 'gate->autopass', from: [0.61, 0.24], to: [0.79, 0.16], curve: 's-curve' },
  { id: 'autopass->gold', from: [0.79, 0.16], to: [0.92, 0.42], curve: 's-curve' },
  { id: 'autopass->audit', from: [0.79, 0.16], to: [0.79, 0.88], curve: 'vertical', dashed: true },
  { id: 'gate->hitl', from: [0.61, 0.24], to: [0.61, 0.62], curve: 'vertical', dashed: true },
  { id: 'gate->audit', from: [0.61, 0.24], to: [0.70, 0.88], curve: 'bypass', dashed: true },
  { id: 'hitl->gold', from: [0.61, 0.62], to: [0.92, 0.42], curve: 's-curve' },
  { id: 'hitl->audit', from: [0.61, 0.62], to: [0.61, 0.88], curve: 'vertical', dashed: true },
];

function makeCubicEdge(def: EdgeDef, w: number, h: number): CubicBezierEdge {
  const p0 = { x: def.from[0] * w, y: def.from[1] * h }, p3 = { x: def.to[0] * w, y: def.to[1] * h };
  const dx = p3.x - p0.x, dy = p3.y - p0.y;
  if (def.curve === 'vertical') return { id: def.id, p0, p1: { x: p0.x, y: p0.y + dy * 0.45 }, p2: { x: p3.x, y: p3.y - dy * 0.45 }, p3 };
  if (def.curve === 'bypass') return { id: def.id, p0, p1: { x: p0.x + dx * 0.18, y: p3.y }, p2: { x: p3.x - dx * 0.35, y: p3.y }, p3 };
  return { id: def.id, p0, p1: { x: p0.x + dx * 0.52, y: p0.y }, p2: { x: p3.x - dx * 0.52, y: p3.y }, p3 };
}

export function PipelineGraph() {
  const { state, actions, meta } = useStudio();
  const lutsRef = useRef<Map<string, { lut: BezierLUT; dashed: boolean }>>(new Map());
  const weightsRef = useRef<Map<string, number>>(new Map());
  const packetsRef = useRef<Array<{ edgeId: string; startMs: number; durationMs: number }>>([]);
  const lastSeqRef = useRef(state.packetSignals.reduce((max, sig) => (sig.seq > max ? sig.seq : max), 0));
  const paletteRef = useRef(DEFAULT_CANVAS_PALETTE);
  const [openTooltipId, setOpenTooltipId] = useState<string | null>(null);

  useEffect(() => {
    paletteRef.current = readCanvasPalette();
  }, []);

  const isolatedEdges = useMemo(() => (meta.selectedRow ? new Set(getRowEdgePath(meta.selectedRow)) : null), [meta.selectedRow]);
  const isolatedRef = useRef<Set<string> | null>(isolatedEdges);
  useLayoutEffect(() => {
    isolatedRef.current = isolatedEdges;
  }, [isolatedEdges]);

  useEffect(() => {
    const reducedMotion = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const nowMs = performance.now();
    for (const sig of state.packetSignals) {
      if (sig.seq <= lastSeqRef.current) continue;
      lastSeqRef.current = sig.seq;
      if (!reducedMotion) {
        packetsRef.current.push({ edgeId: sig.edgeId, startMs: nowMs, durationMs: 520 });
      }
    }
    if (reducedMotion) {
      packetsRef.current = [];
    } else {
      packetsRef.current = packetsRef.current.filter((pkt) => nowMs - pkt.startMs <= pkt.durationMs).slice(-40);
    }
  }, [state.packetSignals]);

  const handleResize = useCallback((width: number, height: number) => {
    const nextLuts = new Map<string, { lut: BezierLUT; dashed: boolean }>();
    for (const def of EDGE_DEFS) {
      nextLuts.set(def.id, { lut: buildBezierLUT(makeCubicEdge(def, width, height), 160), dashed: Boolean(def.dashed) });
      if (!weightsRef.current.has(def.id)) weightsRef.current.set(def.id, 0.5);
    }
    lutsRef.current = nextLuts;
  }, []);

  const drawFrame: CanvasFrameHandler = useCallback((ctx, width, height, _timeSec, dtSec, reduced) => {
    const { peak, peakRgb } = paletteRef.current;
    const isolated = isolatedRef.current, spineY = height * 0.88;
    ctx.strokeStyle = `rgba(${peakRgb},0.28)`; ctx.lineWidth = 1.5; ctx.setLineDash([]);
    ctx.beginPath(); ctx.moveTo(width * 0.08, spineY); ctx.lineTo(width * 0.92, spineY); ctx.stroke();

    for (const [edgeId, entry] of lutsRef.current.entries()) {
      const target = isolated ? (isolated.has(edgeId) ? 1 : 0.14) : 0.5;
      const next = reduced ? target : lerpDecay(weightsRef.current.get(edgeId) ?? target, target, dtSec, 14);
      weightsRef.current.set(edgeId, next);
      ctx.strokeStyle = `rgba(${peakRgb},${(0.08 + next * 0.72).toFixed(2)})`;
      ctx.lineWidth = isolated?.has(edgeId) ? 1.8 : 1.1;
      ctx.setLineDash(entry.dashed ? [4, 4] : []);
      ctx.beginPath();
      const pts = entry.lut.points;
      for (let i = 0; i < pts.length; i += 4) { const p = pts[i]; if (p) { if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y); } }
      const last = pts[pts.length - 1]; if (last) ctx.lineTo(last.x, last.y);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    if (reduced) {
      packetsRef.current = [];
      return;
    }

    const nowMs = performance.now(), alive: typeof packetsRef.current = [];
    for (const pkt of packetsRef.current) {
      const rawT = (nowMs - pkt.startMs) / pkt.durationMs;
      if (rawT > 1) continue;
      alive.push(pkt);
      const entry = lutsRef.current.get(pkt.edgeId);
      if (!entry) continue;
      const eased = easeInOutQuint(Math.max(0, rawT));
      for (let k = 17; k >= 0; k--) {
        const pos = sampleBezierLUT(entry.lut, Math.max(0, eased - k * 0.014));
        ctx.fillStyle = `rgba(${peakRgb},${((1 - k / 18) * 0.9).toFixed(2)})`;
        ctx.beginPath(); ctx.arc(pos.x, pos.y, k === 0 ? 3.2 : 1.2 + (1 - k / 18) * 1.4, 0, Math.PI * 2); ctx.fill();
      }
      if (pkt.edgeId.endsWith('->audit') && rawT > 0.72) {
        const endPt = sampleBezierLUT(entry.lut, 1);
        ctx.fillStyle = peak; ctx.fillRect(endPt.x - 1, spineY - 5, 2, 10);
      }
    }
    packetsRef.current = alive;
  }, []);

  const { containerRef, canvasRef, redrawStatic } = useHiDpiCanvas(drawFrame, handleResize);
  useEffect(() => { redrawStatic(); }, [isolatedEdges, redrawStatic]);

  const m = state.runDetail?.metrics, detPassCount = state.runDetail?.results.filter((r) => r.deterministicPassed).length ?? 0;
  const threshold = state.runDetail?.rubric.confidenceThreshold ?? meta.activeRubric?.confidenceThreshold ?? 0.78;
  const runDataset = state.runDetail
    ? (state.datasets.find((d) => d.id === state.runDetail?.run.datasetId) ?? meta.activeDataset)
    : meta.activeDataset;
  const goldCount = runDataset?.goldCount ?? (m?.passedCount ?? 0);
  const stageCounts: Record<string, number> = {
    intake: m?.totalRows ?? 0, deterministic: m?.totalRows ?? 0, judge: detPassCount, gate: detPassCount,
    autopass: m?.autoApprovedCount ?? 0, hitl: m?.escalatedCount ?? 0, gold: goldCount,
  };

  return (
    <section aria-label="Spatial evaluation pipeline graph" className="flex-1 min-w-0 border border-border-subtle bg-surface-1 rounded-ctrl flex flex-col min-h-[372px] lg:min-h-0">
      <div className="h-[36px] px-3 border-b border-border-subtle bg-well flex items-center justify-between shrink-0">
        <h2 className="font-mono text-[12px] font-semibold tracking-wide uppercase text-text-primary">SPATIAL PIPELINE TOPOLOGY</h2>
        <div className="flex items-center gap-2 font-mono text-[10px] tracking-label uppercase">
          <span className="text-text-primary tabular">{meta.selectedRow ? `ISOLATED: ${meta.selectedRow.externalRowId}` : state.isRunning ? 'STREAMING LIVE PACKETS' : 'ALL TRACKS'}</span>
          {meta.selectedRow && (
            <button
              type="button"
              title="Clear isolated row path"
              onClick={() => actions.selectRow(null)}
              className="h-[24px] px-2 border border-border-interactive bg-surface-2 hover:border-border-active active:brightness-95 rounded-ctrl text-[10px] text-text-peak transition-colors"
            >
              CLEAR
            </button>
          )}
        </div>
      </div>

      <div className="relative flex-1 min-h-[306px] lg:min-h-0 dot-grid-bg overflow-x-auto overflow-y-hidden studio-scroll">
        <div ref={containerRef} className="relative w-full min-w-[780px] h-full min-h-[300px] lg:min-h-0">
          <canvas ref={canvasRef} aria-hidden="true" className="absolute inset-0 w-full h-full pointer-events-none" />
          {STAGE_NODES.map((node) => {
            const isHot = state.activeStage === node.id || (node.id === 'gate' && state.activeStage === 'confidence_gate');
            const nodeLabel = node.id === 'gate' ? `GATE <${threshold.toFixed(2)}` : node.label;
            const posStyle = { left: `${node.nx * 100}%`, top: `${node.ny * 100}%` };

            if (node.targetView) {
              const targetView = node.targetView;
              return (
                <button
                  key={node.id}
                  type="button"
                  title={node.tooltip}
                  onClick={() => actions.setActiveView(targetView)}
                  style={posStyle}
                  className={`absolute -translate-x-1/2 -translate-y-1/2 w-[108px] px-2.5 py-1.5 rounded-ctrl border text-left transition-colors active:brightness-95 ${
                    isHot
                      ? 'border-text-peak bg-surface-2'
                      : 'border-border-interactive bg-surface-1 hover:border-text-peak hover:bg-surface-2'
                  }`}
                >
                  <div className="flex items-center justify-between font-mono text-[10px] tracking-label text-text-secondary">
                    <span>{node.code} ↗</span>
                    <span className="text-text-peak tabular">{stageCounts[node.id] ?? 0}</span>
                  </div>
                  <div className="mt-0.5 font-mono text-[10px] font-medium tracking-label text-text-peak truncate">{nodeLabel}</div>
                </button>
              );
            }

            const hasTooltip = Boolean(node.tooltip);
            const tooltipId = hasTooltip ? `node-tooltip-${node.id}` : undefined;
            if (hasTooltip) {
              const isOpen = openTooltipId === node.id;
              return (
                <div
                  key={node.id}
                  style={posStyle}
                  className="group absolute -translate-x-1/2 -translate-y-1/2 w-[104px]"
                >
                  <button
                    type="button"
                    aria-label={`${node.code} ${nodeLabel}, ${stageCounts[node.id] ?? 0} rows`}
                    aria-describedby={tooltipId}
                    aria-expanded={isOpen}
                    title={node.tooltip}
                    onClick={() => setOpenTooltipId((cur) => (cur === node.id ? null : node.id))}
                    onBlur={() => setOpenTooltipId((cur) => (cur === node.id ? null : cur))}
                    className={`peer w-full px-2.5 py-1.5 rounded-ctrl border text-left transition-colors focus-visible:border-text-peak focus-visible:bg-surface-2 ${
                      isHot || isOpen
                        ? 'border-text-peak bg-surface-2'
                        : 'border-border-subtle bg-well hover:border-border-interactive'
                    }`}
                  >
                    <span className="flex items-center justify-between font-mono text-[10px] tracking-label text-text-muted">
                      <span>{node.code}</span>
                      <span className="text-text-primary tabular">{stageCounts[node.id] ?? 0}</span>
                    </span>
                    <span className="block mt-0.5 font-mono text-[10px] font-medium tracking-label text-text-primary truncate">{nodeLabel}</span>
                  </button>
                  <div
                    id={tooltipId}
                    role="tooltip"
                    className={`${isOpen ? 'block' : 'hidden group-hover:block peer-focus-visible:block'} pointer-events-none absolute top-full left-1/2 -translate-x-1/2 mt-1.5 z-20 w-[220px] p-2 border border-border-active bg-void rounded-ctrl font-mono text-[10px] leading-snug text-text-primary shadow-xl`}
                  >
                    {node.tooltip}
                  </div>
                </div>
              );
            }
            return (
              <div
                key={node.id}
                style={posStyle}
                className={`absolute -translate-x-1/2 -translate-y-1/2 w-[104px] px-2.5 py-1.5 rounded-ctrl border transition-colors ${
                  isHot ? 'border-text-peak bg-surface-2' : 'border-border-subtle bg-well'
                }`}
              >
                <div className="flex items-center justify-between font-mono text-[10px] tracking-label text-text-muted">
                  <span>{node.code}</span>
                  <span className="text-text-primary tabular">{stageCounts[node.id] ?? 0}</span>
                </div>
                <div className="mt-0.5 font-mono text-[10px] font-medium tracking-label text-text-primary truncate">{nodeLabel}</div>
              </div>
            );
          })}
          <button
            type="button"
            title="Open 04 Immutable Audit Ledger & Exports"
            onClick={() => actions.setActiveView('audit')}
            style={{ top: '88%' }}
            className="absolute left-1/2 -translate-x-1/2 -translate-y-1/2 px-2.5 py-1 border border-border-interactive bg-void hover:border-text-peak hover:bg-surface-2 active:brightness-95 rounded-ctrl font-mono text-[10px] tracking-wide uppercase text-text-primary whitespace-nowrap tabular transition-colors"
          >
            06 IMMUTABLE AUDIT LEDGER · {state.auditCount} EVENTS ↗
          </button>
        </div>
      </div>

      <div className="h-[36px] px-3 border-t border-border-subtle bg-well flex items-center justify-between gap-3 shrink-0">
        {meta.selectedRow ? (
          <>
            <div className="flex items-center gap-2 min-w-0 font-mono text-[10px]">
              <span className="text-text-peak font-semibold shrink-0 tabular">{meta.selectedRow.externalRowId}</span>
              <span className="text-text-secondary tabular shrink-0">SCORE {meta.selectedRow.totalScore.toFixed(2)} · CONF {meta.selectedRow.confidence.toFixed(2)}</span>
              <span className="text-text-primary truncate">{meta.selectedRow.judgeRationale}</span>
            </div>
            {meta.selectedRow.routingStatus === 'needs_review' && (
              <button
                type="button"
                title="Jump to this row in 02 HITL Review Queue"
                onClick={() => actions.setActiveView('queue')}
                className="h-[24px] px-2 border border-border-active bg-surface-2 hover:border-text-peak active:brightness-95 rounded-ctrl font-mono text-[10px] tracking-label uppercase text-text-peak shrink-0 transition-colors"
              >
                INSPECT IN QUEUE →
              </button>
            )}
          </>
        ) : (
          <div className="font-mono text-[10px] tracking-label text-text-secondary truncate">
            {state.liveStatusMessage} · SELECT ANY ROW TO ISOLATE PIPELINE PATH
          </div>
        )}
      </div>
    </section>
  );
}
