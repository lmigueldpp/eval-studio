'use client';

import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

function hexToRgbTuple(hex: string, fallback = '255, 255, 255'): string {
  const clean = hex.replace('#', '').trim();
  if (clean.length === 3) {
    const r = Number.parseInt(clean[0]! + clean[0]!, 16);
    const g = Number.parseInt(clean[1]! + clean[1]!, 16);
    const b = Number.parseInt(clean[2]! + clean[2]!, 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? fallback : `${r}, ${g}, ${b}`;
  }
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? fallback : `${r}, ${g}, ${b}`;
  }
  return fallback;
}

function resolveCssColor(tokenName: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  return getComputedStyle(document.documentElement).getPropertyValue(tokenName).trim() || fallback;
}

export function readCanvasPalette() {
  const peak = resolveCssColor('--color-text-peak', '#ffffff');
  const borderSubtle = resolveCssColor('--color-border-subtle', '#1f1f23');
  const borderActive = resolveCssColor('--color-border-active', '#52525b');
  return { peak, peakRgb: hexToRgbTuple(peak), borderSubtle, borderActive };
}

export type CanvasFrameHandler = (
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  timeSec: number,
  dtSec: number,
  reducedMotion: boolean,
) => void;

export function useHiDpiCanvas(onFrame: CanvasFrameHandler, onResize?: (width: number, height: number) => void) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const frameRef = useRef(onFrame);
  const resizeRef = useRef(onResize);
  const sizeRef = useRef({ width: 0, height: 0 });
  const reducedRef = useRef(false);

  useLayoutEffect(() => {
    frameRef.current = onFrame;
    resizeRef.current = onResize;
  }, [onFrame, onResize]);

  const redrawStatic = useCallback(() => {
    if (!reducedRef.current) return;
    const ctx = canvasRef.current?.getContext('2d');
    const { width, height } = sizeRef.current;
    if (ctx && width > 0 && height > 0) {
      ctx.clearRect(0, 0, width, height);
      frameRef.current(ctx, width, height, 0, 0, true);
    }
  }, []);

  useEffect(() => {
    const container = containerRef.current, canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!container || !canvas || !ctx) return;

    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    reducedRef.current = media.matches;
    let rafId = 0;

    const syncSize = () => {
      const rect = container.getBoundingClientRect();
      const width = Math.max(1, Math.floor(rect.width)), height = Math.max(1, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      sizeRef.current = { width, height };
      resizeRef.current?.(width, height);
    };

    const start = () => {
      cancelAnimationFrame(rafId);
      const { width, height } = sizeRef.current;
      if (reducedRef.current) {
        if (width > 0 && height > 0) { ctx.clearRect(0, 0, width, height); frameRef.current(ctx, width, height, 0, 0, true); }
        return;
      }
      const t0 = performance.now();
      let prev = t0;
      const tick = (now: number) => {
        const dt = Math.min(0.1, Math.max(0, (now - prev) / 1000));
        prev = now;
        const cur = sizeRef.current;
        if (cur.width > 0 && cur.height > 0) { ctx.clearRect(0, 0, cur.width, cur.height); frameRef.current(ctx, cur.width, cur.height, (now - t0) / 1000, dt, false); }
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    };

    syncSize();
    start();
    const observer = new ResizeObserver(() => { syncSize(); if (reducedRef.current) redrawStatic(); });
    observer.observe(container);
    const onMotion = () => { reducedRef.current = media.matches; start(); };
    media.addEventListener('change', onMotion);

    return () => { cancelAnimationFrame(rafId); observer.disconnect(); media.removeEventListener('change', onMotion); };
  }, [redrawStatic]);

  return { containerRef, canvasRef, redrawStatic };
}
