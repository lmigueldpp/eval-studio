'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import {
  buildBezierLUT,
  easeInOutQuint,
  getRowEdgePath,
  lerpDecay,
  sampleBezierLUT,
  type BezierLUT,
  type CubicBezierEdge,
} from '@/lib/studio/pipeline-math';
import { useStudio } from './studio-provider';
import { useHiDpiCanvas, type CanvasFrameHandler } from './use-hidpi-canvas';

const STAGE_NODES = [
  { id: 'intake', code: '01', label: 'INTAKE', nx: 0.08, ny: 0.42 },
  { id: 'deterministic', code: '02', label: 'DETERM', nx: 0.25, ny: 0.42 },
  { id: 'judge', code: '03', label: 'JUDGE', nx: 0.43, ny: 0.24 },
  { id: 'gate', code: '04', label: 'GATE <0.78', nx: 0.61, ny: 0.24 },
  { id: 'autopass', code: '05A', label: 'AUTO-PASS', nx: 0.79, ny: 0.16 },
  { id: 'hitl', code: '05B', label: 'HITL QUEUE', nx: 0.61, ny: 0.62 },
  { id: 'gold', code: 'OUT', label: 'GOLD DATASET', nx: 0.92, ny: 0.42 },
] as const;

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
    const isolated = isolatedRef.current, spineY = height * 0.88;
    ctx.strokeStyle = 'rgba(255,255,255,0.28)'; ctx.lineWidth = 1.5; ctx.setLineDash([]);
    ctx.beginPath(); ctx.moveTo(width * 0.08, spineY); ctx.lineTo(width * 0.92, spineY); ctx.stroke();

    for (const [edgeId, entry] of lutsRef.current.entries()) {
      const target = isolated ? (isolated.has(edgeId) ? 1 : 0.14) : 0.5;
      const next = reduced ? target : lerpDecay(weightsRef.current.get(edgeId) ?? target, target, dtSec, 14);
      weightsRef.current.set(edgeId, next);
      ctx.strokeStyle = `rgba(255,255,255,${(0.08 + next * 0.72).toFixed(2)})`;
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
        ctx.fillStyle = `rgba(255,255,255,${((1 - k / 18) * 0.9).toFixed(2)})`;
        ctx.beginPath(); ctx.arc(pos.x, pos.y, k === 0 ? 3.2 : 1.2 + (1 - k / 18) * 1.4, 0, Math.PI * 2); ctx.fill();
      }
      if (pkt.edgeId.endsWith('->audit') && rawT > 0.72) {
        const endPt = sampleBezierLUT(entry.lut, 1);
        ctx.fillStyle = '#FFFFFF'; ctx.fillRect(endPt.x - 1, spineY - 5, 2, 10);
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
    <section aria-label="Spatial evaluation pipeline graph" className="flex-1 min-w-0 border border-[#1F1F23] bg-[#111113] rounded-[2px] flex flex-col min-h-[372px] lg:min-h-0">
      <div className="h-[32px] px-3 border-b border-[#1F1F23] bg-[#0A0A0B] flex items-center justify-between shrink-0">
        <span className="font-mono text-[10px] font-semibold tracking-[0.08em] uppercase text-[#A1A1AA]">SPATIAL PIPELINE TOPOLOGY</span>
        <div className="flex items-center gap-2 font-mono text-[10px] tracking-[0.06em] uppercase">
          <span className="text-[#EDEDEF]">{meta.selectedRow ? `ISOLATED: ${meta.selectedRow.externalRowId}` : state.isRunning ? 'STREAMING LIVE PACKETS' : 'ALL TRACKS'}</span>
          {meta.selectedRow && <button type="button" onClick={() => actions.selectRow(null)} className="px-1.5 py-0.5 border border-[#2E2E32] bg-[#18181B] hover:border-[#52525B] rounded-[2px] text-[9px] text-[#FFFFFF]">CLEAR</button>}
        </div>
      </div>

      <div className="relative flex-1 min-h-[306px] lg:min-h-0 dot-grid-bg overflow-x-auto overflow-y-hidden studio-scroll">
        <div ref={containerRef} className="relative w-full min-w-[780px] h-full min-h-[300px] lg:min-h-0">
          <canvas ref={canvasRef} aria-hidden="true" className="absolute inset-0 w-full h-full pointer-events-none" />
          {STAGE_NODES.map((node) => {
            const isHot = state.activeStage === node.id || (node.id === 'gate' && state.activeStage === 'confidence_gate');
            const nodeLabel = node.id === 'gate' ? `GATE <${threshold.toFixed(2)}` : node.label;
            return (
              <div key={node.id} style={{ left: `${node.nx * 100}%`, top: `${node.ny * 100}%` }} className={`absolute -translate-x-1/2 -translate-y-1/2 w-[96px] px-2 py-1.5 rounded-[2px] border transition-colors ${isHot ? 'border-[#FFFFFF] bg-[#18181B]' : 'border-[#2E2E32] bg-[#0A0A0B]'}`}>
                <div className="flex items-center justify-between font-mono text-[9px] tracking-[0.06em] text-[#A1A1AA]">
                  <span>{node.code}</span><span className="text-[#FFFFFF] tabular">{stageCounts[node.id] ?? 0}</span>
                </div>
                <div className="mt-0.5 font-mono text-[10px] font-medium tracking-[0.05em] text-[#EDEDEF] truncate">{nodeLabel}</div>
              </div>
            );
          })}
          <div style={{ top: '88%' }} className="absolute left-1/2 -translate-x-1/2 -translate-y-1/2 px-2.5 py-0.5 border border-[#2E2E32] bg-[#050505] rounded-[2px] font-mono text-[9px] tracking-[0.09em] uppercase text-[#EDEDEF] whitespace-nowrap">
            06 IMMUTABLE AUDIT LEDGER · {state.auditCount} EVENTS
          </div>
        </div>
      </div>

      <div className="h-[32px] px-3 border-t border-[#1F1F23] bg-[#0A0A0B] flex items-center justify-between gap-3 shrink-0">
        {meta.selectedRow ? (
          <>
            <div className="flex items-center gap-2 min-w-0 font-mono text-[10px]">
              <span className="text-[#FFFFFF] font-semibold shrink-0">{meta.selectedRow.externalRowId}</span>
              <span className="text-[#A1A1AA] tabular shrink-0">SCORE {meta.selectedRow.totalScore.toFixed(2)} · CONF {meta.selectedRow.confidence.toFixed(2)}</span>
              <span className="text-[#EDEDEF] truncate">{meta.selectedRow.judgeRationale}</span>
            </div>
            {meta.selectedRow.routingStatus === 'needs_review' && (
              <button type="button" onClick={() => actions.setActiveView('queue')} className="px-2 py-0.5 border border-[#52525B] bg-[#18181B] hover:border-[#FFFFFF] rounded-[2px] font-mono text-[9px] tracking-[0.06em] uppercase text-[#FFFFFF] shrink-0">INSPECT IN QUEUE →</button>
            )}
          </>
        ) : (
          <div className="font-mono text-[10px] tracking-[0.05em] text-[#A1A1AA] truncate">{state.liveStatusMessage} · SELECT ANY ROW TO ISOLATE PIPELINE PATH</div>
        )}
      </div>
    </section>
  );
}
