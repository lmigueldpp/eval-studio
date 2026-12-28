'use client';

import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useStudio } from './studio-provider';
import { DEFAULT_CANVAS_PALETTE, readCanvasPalette, useHiDpiCanvas, type CanvasFrameHandler } from './use-hidpi-canvas';

function TelemetryCanvas({ label, draw, redrawKey }: { label: string; draw: CanvasFrameHandler; redrawKey: string | number }) {
  const { containerRef, canvasRef, redrawStatic } = useHiDpiCanvas(draw);
  useEffect(() => { redrawStatic(); }, [draw, redrawStatic, redrawKey]);
  return (
    <div ref={containerRef} className="relative w-full h-full min-h-0">
      <canvas ref={canvasRef} role="img" aria-label={label} className="w-full h-full block" />
    </div>
  );
}

interface EulerVertex { x: number; y: number; z: number; }

function rotateEuler(v: EulerVertex, rx: number, ry: number, rz: number): EulerVertex {
  const cy = Math.cos(ry), sy = Math.sin(ry), cx = Math.cos(rx), sx = Math.sin(rx), cz = Math.cos(rz), sz = Math.sin(rz);
  const x1 = v.x * cy + v.z * sy, z1 = -v.x * sy + v.z * cy, y2 = v.y * cx - z1 * sx, z2 = v.y * sx + z1 * cx;
  return { x: x1 * cz - y2 * sz, y: x1 * sz + y2 * cz, z: z2 };
}

function VitalHeader({ title, tag }: { title: string; tag: string }) {
  return (
    <div className="flex items-center justify-between font-mono text-[10px] tracking-label uppercase text-text-secondary">
      <span>{title}</span>
      <span className="px-1.5 py-0.5 border border-border-interactive bg-well rounded-ctrl text-[10px] leading-none text-text-primary">{tag}</span>
    </div>
  );
}

const ESCALATION_ZONES = [
  { key: 'OPT', tooltip: 'Optimal escalation rate (< 0.15)' },
  { key: 'LOW', tooltip: 'Low escalation rate (0.15 – 0.34)' },
  { key: 'ELEV', tooltip: 'Elevated escalation rate (0.35 – 0.59)' },
  { key: 'CRIT', tooltip: 'Critical escalation rate (>= 0.60)' },
] as const;

export function BiometricVitals() {
  const { state, meta } = useStudio();
  const m = state.runDetail?.metrics;
  const runDataset = state.runDetail
    ? (state.datasets.find((d) => d.id === state.runDetail?.run.datasetId) ?? meta.activeDataset)
    : meta.activeDataset;
  const passRate = m?.passRate ?? 0, avgScore = m?.averageScore ?? 0, agreementRate = m?.agreementRate ?? null, reviewedCount = m?.reviewedCount ?? 0, overrideCount = m?.overrideCount ?? 0, escalationRate = m?.escalationRate ?? 0, pendingReviewCount = m?.pendingReviewCount ?? 0;
  const totalRows = m?.totalRows ?? runDataset?.rowCount ?? 0, autoApproved = m?.autoApprovedCount ?? 0, humanApproved = m?.humanApprovedCount ?? 0, goldCount = runDataset?.goldCount ?? (autoApproved + humanApproved);

  const paletteRef = useRef(DEFAULT_CANVAS_PALETTE);
  useEffect(() => {
    paletteRef.current = readCanvasPalette();
  }, []);

  const metricsRef = useRef({ avgScore, escalationRate, totalRows, goldCount });
  useLayoutEffect(() => {
    metricsRef.current = { avgScore, escalationRate, totalRows, goldCount };
  }, [avgScore, escalationRate, totalRows, goldCount]);

  const drawHarmonic: CanvasFrameHandler = useCallback((ctx, w, h, t, _dt, reduced) => {
    if (w < 16) return;
    const { peak, peakRgb } = paletteRef.current;
    const midY = h * 0.55, amp = Math.max(6, h * 0.34 * (0.45 + metricsRef.current.avgScore * 0.55)), phase = reduced ? 0.6 : t * 2.1;
    ctx.strokeStyle = `rgba(${peakRgb},0.12)`; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(4, midY); ctx.lineTo(w - 4, midY); ctx.stroke();
    for (const [freq, offset, alpha, widthPx] of [[4.5, 1.3, 0.32, 1], [3.2, 0, 0.92, 1.4]] as const) {
      ctx.strokeStyle = `rgba(${peakRgb},${alpha})`; ctx.lineWidth = widthPx; ctx.beginPath();
      for (let i = 0; i <= 64; i++) {
        const u = i / 64, y = midY + Math.sin(u * Math.PI * freq + phase + offset) * amp * Math.sin(Math.PI * u), x = 6 + u * (w - 12);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    ctx.fillStyle = peak;
    for (const xPos of [6, w - 6]) { ctx.beginPath(); ctx.arc(xPos, midY, 2.2, 0, Math.PI * 2); ctx.fill(); }
  }, []);

  const drawEulerOrbit: CanvasFrameHandler = useCallback((ctx, w, h, t, _dt, reduced) => {
    const { peak, peakRgb } = paletteRef.current;
    const cx = w * 0.5, cy = h * 0.5, radius = Math.max(10, Math.min(w, h) * 0.38), spin = reduced ? 0.45 : t * 0.7;
    const tilts: Array<[number, number, number]> = [[0.95 + spin * 0.35, spin, 0.2], [-0.75 + spin * 0.2, spin * 0.8 + 1.05, 0.65], [0.25, -spin * 0.6 + 2.1, 1.15]];
    const segments: Array<{ p1: EulerVertex; p2: EulerVertex; zMid: number }> = [];
    for (const [rx, ry, rz] of tilts) {
      let prev = rotateEuler({ x: radius, y: 0, z: 0 }, rx, ry, rz);
      for (let i = 1; i <= 72; i++) {
        const th = (i / 72) * Math.PI * 2;
        const next = rotateEuler({ x: Math.cos(th) * radius, y: Math.sin(th) * radius, z: 0 }, rx, ry, rz);
        segments.push({ p1: prev, p2: next, zMid: (prev.z + next.z) * 0.5 });
        prev = next;
      }
    }
    segments.sort((a, b) => a.zMid - b.zMid);
    ctx.lineWidth = 1;
    for (const seg of segments) {
      ctx.strokeStyle = `rgba(${peakRgb},${(0.14 + Math.max(0, Math.min(1, (seg.zMid / radius + 1) * 0.5)) * 0.72).toFixed(2)})`;
      ctx.beginPath(); ctx.moveTo(cx + seg.p1.x, cy + seg.p1.y); ctx.lineTo(cx + seg.p2.x, cy + seg.p2.y); ctx.stroke();
    }
    ctx.fillStyle = peak; ctx.beginPath(); ctx.arc(cx, cy, 2, 0, Math.PI * 2); ctx.fill();
  }, []);

  const drawRadar: CanvasFrameHandler = useCallback((ctx, w, h, t, _dt, reduced) => {
    const { peak, peakRgb } = paletteRef.current;
    const cx = w * 0.5, cy = h - 4, maxR = Math.max(14, Math.min(w * 0.46, h - 10));
    ctx.lineWidth = 1;
    for (const scale of [0.42, 0.7, 1]) {
      ctx.strokeStyle = scale === 1 ? `rgba(${peakRgb},0.28)` : `rgba(${peakRgb},0.12)`;
      ctx.beginPath(); ctx.arc(cx, cy, maxR * scale, Math.PI, Math.PI * 2); ctx.stroke();
    }
    ctx.strokeStyle = `rgba(${peakRgb},0.2)`;
    for (let i = 0; i <= 11; i++) {
      const a = Math.PI + (i / 11) * Math.PI;
      ctx.beginPath(); ctx.moveTo(cx + Math.cos(a) * (maxR - 4), cy + Math.sin(a) * (maxR - 4)); ctx.lineTo(cx + Math.cos(a) * maxR, cy + Math.sin(a) * maxR); ctx.stroke();
    }
    if (!reduced) {
      const sweep = Math.PI + ((t * 0.4) % 1) * Math.PI;
      ctx.strokeStyle = `rgba(${peakRgb},0.22)`; ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(sweep) * maxR, cy + Math.sin(sweep) * maxR); ctx.stroke();
    }
    const valAngle = Math.PI + Math.min(1, Math.max(0, metricsRef.current.escalationRate)) * Math.PI;
    const dotX = cx + Math.cos(valAngle) * (maxR * 0.85), dotY = cy + Math.sin(valAngle) * (maxR * 0.85);
    ctx.strokeStyle = `rgba(${peakRgb},0.55)`; ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(dotX, dotY); ctx.stroke();
    ctx.fillStyle = peak; ctx.beginPath(); ctx.arc(dotX, dotY, 3, 0, Math.PI * 2); ctx.fill();
  }, []);

  const drawGoldRings: CanvasFrameHandler = useCallback((ctx, w, h, t, _dt, reduced) => {
    const { peak, peakRgb } = paletteRef.current;
    const cx = w * 0.5, cy = h * 0.5, maxR = Math.max(10, Math.min(w, h) * 0.4);
    const { totalRows: total, goldCount: gold } = metricsRef.current;
    const ratio = total > 0 ? Math.min(1, gold / total) : 0;
    for (const [idx, scale] of [0.46, 0.72, 1].entries()) {
      ctx.strokeStyle = `rgba(${peakRgb},0.14)`; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(cx, cy, maxR * scale, 0, Math.PI * 2); ctx.stroke();
      if (idx === 2 && ratio > 0) {
        const start = -Math.PI * 0.5 + (reduced ? 0 : Math.sin(t * 0.8) * 0.08);
        ctx.strokeStyle = peak; ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.arc(cx, cy, maxR, start, start + Math.PI * 2 * ratio); ctx.stroke();
      }
    }
  }, []);

  const drawAuditFunnel: CanvasFrameHandler = useCallback((ctx, w, h, t, _dt, reduced) => {
    const { peakRgb } = paletteRef.current;
    const cx = w * 0.5, shift = reduced ? 0 : (t * 0.55) % 1;
    ctx.lineWidth = 1;
    for (let i = 0; i < 4; i++) {
      const p = (i + shift) / 4, rx = Math.max(4, w * 0.42 * (1 - p * 0.65));
      ctx.strokeStyle = `rgba(${peakRgb},${(0.2 + (1 - Math.abs(p - 0.5)) * 0.55).toFixed(2)})`;
      ctx.beginPath(); ctx.ellipse(cx, 6 + p * (h - 12), rx, Math.max(2, rx * 0.28), 0, 0, Math.PI * 2); ctx.stroke();
    }
  }, []);

  const zone = escalationRate < 0.15 ? 'OPT' : escalationRate < 0.35 ? 'LOW' : escalationRate < 0.6 ? 'ELEV' : 'CRIT';

  return (
    <section aria-label="Biometric evaluation vitals" className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3 lg:h-[148px] shrink-0">
      <article className="border border-border-subtle bg-surface-1 rounded-ctrl p-3 flex flex-col justify-between min-h-[132px] lg:min-h-0">
        <VitalHeader title="01 // PASS & GROUNDING" tag="HARMONIC" />
        <div className="flex items-baseline justify-between gap-2">
          <div className="text-[30px] font-light leading-none tracking-tight text-text-peak tabular">{(passRate * 100).toFixed(1)}%</div>
          <div
            title="Average grounding and rubric score across evaluated rows (0.00–1.00)"
            className="font-mono text-[10px] text-text-secondary tabular cursor-help"
          >
            AVG GRD {avgScore.toFixed(2)}
          </div>
        </div>
        <div className="h-[48px] w-full"><TelemetryCanvas label="Harmonic pass and grounding wave" draw={drawHarmonic} redrawKey={avgScore} /></div>
      </article>

      <article className="border border-border-subtle bg-surface-1 rounded-ctrl p-3 flex flex-col justify-between min-h-[132px] lg:min-h-0">
        <VitalHeader title="02 // CALIBRATION ORBIT" tag="3D EULER" />
        <div className="flex items-baseline justify-between gap-2">
          <div className="text-[30px] font-light leading-none tracking-tight text-text-peak tabular">{agreementRate !== null ? `${Math.round(agreementRate * 100)}%` : '—'}</div>
          <div
            title="Human-reviewed rows (REV) and human overrides of LLM routing (OVR)"
            className="font-mono text-[10px] text-text-secondary tabular cursor-help"
          >
            {reviewedCount} REV · {overrideCount} OVR
          </div>
        </div>
        <div className="h-[36px] w-full"><TelemetryCanvas label="3D Euler human agreement orbit" draw={drawEulerOrbit} redrawKey={0} /></div>
        <div className="flex items-center gap-2 font-mono text-[10px] tracking-label uppercase text-text-muted">
          <span>DRIFTING</span>
          <div className="relative flex-1 h-[2px] bg-border-interactive">
            <span className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-1.5 h-1.5 bg-text-peak rounded-full" style={{ left: `${Math.round((agreementRate ?? 0.5) * 100)}%` }} />
          </div>
          <span>CALIBRATED</span>
        </div>
      </article>

      <article className="border border-border-subtle bg-surface-1 rounded-ctrl p-3 flex flex-col justify-between min-h-[132px] lg:min-h-0">
        <VitalHeader title="03 // ESCALATION INDEX" tag="RADAR" />
        <div className="flex items-baseline justify-between gap-2">
          <div className="text-[30px] font-light leading-none tracking-tight text-text-peak tabular">{escalationRate.toFixed(2)}</div>
          <div className="font-mono text-[10px] text-text-secondary tabular">{pendingReviewCount} IN QUEUE</div>
        </div>
        <div className="h-[36px] w-full"><TelemetryCanvas label="Concentric radar escalation arcs" draw={drawRadar} redrawKey={escalationRate} /></div>
        <div className="flex items-center justify-between font-mono text-[10px] tracking-wide uppercase">
          {ESCALATION_ZONES.map((z) => (
            <span
              key={z.key}
              title={z.tooltip}
              className={`cursor-help ${z.key === zone ? 'text-text-peak font-semibold' : 'text-text-muted'}`}
            >
              {z.key}
            </span>
          ))}
        </div>
      </article>

      <div className="flex flex-col gap-2 min-h-[132px] lg:min-h-0">
        {[
          { code: '04A // GOLD DATASET', value: `${goldCount}/${totalRows}`, sub: `${autoApproved} AUTO · ${humanApproved} HUM`, label: 'Concentric gold dataset progress rings', draw: drawGoldRings, redrawKey: `${goldCount}/${totalRows}` },
          { code: '04B // AUDIT LEDGER', value: String(state.auditCount), sub: 'IMMUTABLE EVENTS', label: 'Isometric audit ledger funnel rings', draw: drawAuditFunnel, redrawKey: state.auditCount },
        ].map((card) => (
          <article key={card.code} className="flex-1 border border-border-subtle bg-surface-1 rounded-ctrl p-3 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="font-mono text-[10px] tracking-label uppercase text-text-secondary">{card.code}</div>
              <div className="mt-0.5 flex items-baseline gap-2">
                <span className="text-[22px] font-light leading-none tracking-tight text-text-peak tabular">{card.value}</span>
                <span className="font-mono text-[10px] text-text-muted uppercase tabular truncate">{card.sub}</span>
              </div>
            </div>
            <div className="w-[44px] h-[44px] shrink-0"><TelemetryCanvas label={card.label} draw={card.draw} redrawKey={card.redrawKey} /></div>
          </article>
        ))}
      </div>
    </section>
  );
}
