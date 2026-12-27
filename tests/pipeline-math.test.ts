import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError, apiRequest } from '@/lib/api-client';
import { buildBezierLUT, easeInOutQuint, getRowEdgePath, lerpDecay, sampleBezierLUT } from '@/lib/studio/pipeline-math';

describe('pipeline-math', () => {
  it('buildBezierLUT builds 160-step monotonic LUT with exact start/end anchors', () => {
    const lut = buildBezierLUT({
      id: 'edge-1',
      p0: { x: 10, y: 20 },
      p1: { x: 110, y: 20 },
      p2: { x: 110, y: 120 },
      p3: { x: 210, y: 120 },
    });
    expect(lut.points).toHaveLength(161);
    expect(lut.lengths).toHaveLength(161);
    expect(lut.lengths[0]).toBe(0);
    expect(lut.points[0]).toEqual({ x: 10, y: 20 });
    expect(lut.points[160]).toEqual({ x: 210, y: 120 });
    expect(lut.totalLength).toBeGreaterThan(Math.hypot(200, 100));
    for (let i = 1; i < lut.lengths.length; i++) {
      expect(lut.lengths[i]!).toBeGreaterThanOrEqual(lut.lengths[i - 1]!);
    }
  });

  it('sampleBezierLUT interpolates along arc length at constant speed', () => {
    const lut = buildBezierLUT({ id: 'skew', p0: { x: 0, y: 0 }, p1: { x: 0, y: 0 }, p2: { x: 10, y: 0 }, p3: { x: 100, y: 0 } }, 160);
    expect(sampleBezierLUT(lut, -0.5)).toEqual({ x: 0, y: 0 });
    expect(sampleBezierLUT(lut, 1.5)).toEqual({ x: 100, y: 0 });
    const mid = sampleBezierLUT(lut, 0.5);
    expect(mid.x).toBeCloseTo(50, 1);
    expect(mid.y).toBe(0);
  });

  it('easeInOutQuint satisfies boundary conditions and symmetry', () => {
    expect(easeInOutQuint(-1)).toBe(0);
    expect(easeInOutQuint(0)).toBe(0);
    expect(easeInOutQuint(0.5)).toBe(0.5);
    expect(easeInOutQuint(1)).toBe(1);
    expect(easeInOutQuint(2)).toBe(1);
    expect(easeInOutQuint(0.25) + easeInOutQuint(0.75)).toBeCloseTo(1, 6);
  });

  it('lerpDecay holds when dt <= 0 and converges toward target for dt > 0', () => {
    expect(lerpDecay(0.2, 1.0, 0)).toBe(0.2);
    const step1 = lerpDecay(0.2, 1.0, 0.05, 14);
    const step2 = lerpDecay(step1, 1.0, 0.05, 14);
    expect(step1).toBeGreaterThan(0.2);
    expect(step2).toBeGreaterThan(step1);
    expect(step2).toBeLessThan(1.0);
  });

  it('getRowEdgePath maps every routing outcome deterministically', () => {
    expect(getRowEdgePath({ deterministicPassed: true, judgeRawValid: true, routingStatus: 'auto_approved' })).toEqual([
      'intake->deterministic', 'deterministic->judge', 'judge->gate', 'gate->autopass', 'autopass->gold', 'autopass->audit',
    ]);
    expect(getRowEdgePath({ deterministicPassed: false, judgeRawValid: true, routingStatus: 'needs_review' })).toEqual([
      'intake->deterministic', 'deterministic->hitl', 'hitl->audit',
    ]);
    expect(getRowEdgePath({ deterministicPassed: false, judgeRawValid: true, routingStatus: 'human_approved' })).toEqual([
      'intake->deterministic', 'deterministic->hitl', 'hitl->gold', 'hitl->audit',
    ]);
    expect(getRowEdgePath({ deterministicPassed: true, judgeRawValid: true, routingStatus: 'needs_review' })).toEqual([
      'intake->deterministic', 'deterministic->judge', 'judge->gate', 'gate->hitl', 'hitl->audit',
    ]);
    expect(getRowEdgePath({ deterministicPassed: true, judgeRawValid: true, routingStatus: 'auto_rejected' })).toEqual([
      'intake->deterministic', 'deterministic->judge', 'judge->gate', 'gate->audit',
    ]);
    expect(getRowEdgePath({ deterministicPassed: true, judgeRawValid: false, routingStatus: 'auto_approved' })).toEqual([
      'intake->deterministic', 'deterministic->judge', 'judge->gate', 'gate->hitl', 'hitl->audit',
    ]);
    expect(getRowEdgePath({ deterministicPassed: true, judgeRawValid: false, routingStatus: 'human_approved' })).toEqual([
      'intake->deterministic', 'deterministic->judge', 'judge->gate', 'gate->hitl', 'hitl->gold', 'hitl->audit',
    ]);
  });
});

describe('apiRequest error boundary', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('returns parsed JSON on 2xx responses', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, count: 18 }), { status: 200 })));
    await expect(apiRequest<{ ok: boolean; count: number }>('/api/datasets')).resolves.toEqual({ ok: true, count: 18 });
  });

  it('throws ApiClientError with parsed { error, details } on non-2xx responses', async () => {
    const details = [{ rowNumber: 2, field: 'model_output', message: 'Required' }];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'Dataset validation failed', details }), { status: 400 })));
    await expect(apiRequest('/api/datasets', { method: 'POST', body: '{}' })).rejects.toMatchObject({
      name: 'ApiClientError', status: 400, message: 'Dataset validation failed', details,
    });
  });

  it('wraps network failures in ApiClientError with status 0', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    await expect(apiRequest('/api/runs')).rejects.toBeInstanceOf(ApiClientError);
    await expect(apiRequest('/api/runs')).rejects.toMatchObject({ status: 0, message: 'ECONNREFUSED' });
  });
});
