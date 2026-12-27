import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  apiRequest,
  compareEvalRuns,
  createRubricVersion,
  fetchAuditEvents,
  fetchRubrics,
  getAuditExportUrl,
  getGoldExportUrl,
  submitHumanReview,
} from '@/lib/api-client';
import {
  formatSignedDelta,
  formatUtcTimestamp,
  normalizeCriterionWeights,
} from '@/lib/studio/formatters';

describe('studio formatters', () => {
  it('normalizeCriterionWeights normalizes positive weights to sum cleanly to 1.0000', () => {
    expect(normalizeCriterionWeights([])).toEqual([]);
    expect(normalizeCriterionWeights([0.35, 0.3, 0.2, 0.15])).toEqual([0.35, 0.3, 0.2, 0.15]);

    const normalized = normalizeCriterionWeights([3, 1, 1]);
    expect(normalized).toEqual([0.6, 0.2, 0.2]);
    expect(normalized.reduce((a, b) => a + b, 0)).toBe(1);

    const thirds = normalizeCriterionWeights([1, 1, 1]);
    expect(thirds).toEqual([0.3333, 0.3333, 0.3334]);
    expect(thirds.reduce((a, b) => a + b, 0)).toBe(1);

    const fallback = normalizeCriterionWeights([0, -2]);
    expect(fallback).toEqual([0.5, 0.5]);
  });

  it('formatUtcTimestamp formats ISO-8601, SQLite UTC, and bare YYYY-MM-DD safely in UTC', () => {
    expect(formatUtcTimestamp('2026-12-27T22:35:29.450Z')).toBe('2026-12-27 22:35:29Z');
    expect(formatUtcTimestamp('2026-04-01 08:05:09')).toBe('2026-04-01 08:05:09Z');
    expect(formatUtcTimestamp('2026-01-15')).toBe('2026-01-15 00:00:00Z');
    expect(formatUtcTimestamp('')).toBe('—');
  });

  it('formatSignedDelta formats percentages, scores, zero, and null deltas', () => {
    expect(formatSignedDelta(null, '%')).toBe('—');
    expect(formatSignedDelta(0.111, '%')).toBe('+11.1%');
    expect(formatSignedDelta(-0.056, '%')).toBe('-5.6%');
    expect(formatSignedDelta(-0.00001, '%')).toBe('0.0%');
    expect(formatSignedDelta(0.05, '')).toBe('+0.05');
    expect(formatSignedDelta(-0.123, '')).toBe('-0.12');
    expect(formatSignedDelta(0, '')).toBe('0.00');
  });
});

describe('studio api-client Milestone 3C endpoints', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches rubrics and posts createRubricVersion payloads', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ rubrics: [{ id: 1, version: 1 }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ rubric: { id: 2, version: 2 } }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);

    const listRes = await fetchRubrics();
    expect(listRes.rubrics).toHaveLength(1);

    const created = await createRubricVersion({
      name: 'Enterprise RAG Quality',
      criteria: [{ key: 'grounding', name: 'Grounding', weight: 1, description: 'Grounded' }],
      passThreshold: 0.75,
      confidenceThreshold: 0.8,
      deterministicRules: {
        requireNonEmptyOutput: true,
        detectPiiPatterns: true,
        detectUnauthorizedRefund: true,
        checkArithmeticConsistency: true,
        maxOutputChars: 1500,
      },
      autoRejectHighConfidence: false,
    });

    expect(created.rubric.version).toBe(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/rubrics',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('posts submitHumanReview payloads', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ result: { id: 9, routingStatus: 'human_approved' }, metrics: { passedCount: 11 } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await submitHumanReview({
      resultId: 9,
      verdict: 'edited',
      rationale: 'Fixed total',
      goldAnswer: 'Corrected answer',
    });

    expect(res.result.routingStatus).toBe('human_approved');
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/reviews',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          resultId: 9,
          verdict: 'edited',
          rationale: 'Fixed total',
          goldAnswer: 'Corrected answer',
        }),
      }),
    );
  });

  it('requests compareEvalRuns and fetchAuditEvents with encoded query params', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ comparison: { passRateDelta: 0.1 } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ events: [{ id: 42 }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const diff = await compareEvalRuns(1, 2);
    expect(diff.comparison.passRateDelta).toBe(0.1);
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/runs/compare?baselineId=1&candidateId=2', expect.any(Object));

    const audit = await fetchAuditEvents({ runId: 2, actorType: 'human', externalRowId: 'ROW-010', limit: 50 });
    expect(audit.events).toHaveLength(1);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/audit?runId=2&actorType=human&externalRowId=ROW-010&limit=50',
      expect.any(Object),
    );
  });

  it('builds deterministic export URLs', () => {
    expect(getGoldExportUrl('jsonl')).toBe('/api/exports/gold?format=jsonl');
    expect(getGoldExportUrl('csv', 3)).toBe('/api/exports/gold?format=csv&datasetId=3');
    expect(getAuditExportUrl()).toBe('/api/exports/audit');
    expect(getAuditExportUrl(7)).toBe('/api/exports/audit?runId=7');
  });

  it('preserves AbortError unchanged in apiRequest', async () => {
    const controller = new AbortController();
    const abortErr = new DOMException('The operation was aborted.', 'AbortError');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(abortErr));
    controller.abort();
    await expect(apiRequest('/api/audit', { signal: controller.signal })).rejects.toBe(abortErr);
  });
});
