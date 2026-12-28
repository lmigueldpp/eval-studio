import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

(globalThis as { React?: typeof React }).React = React;

vi.mock('@/components/studio/studio-provider', () => ({
  useStudio: () => ({
    state: {
      streamCollapsed: false,
      statusFilter: 'all',
      rangeFilter: 'all',
      selectedRowId: null,
      isRunning: false,
      runDetail: {
        rubric: { confidenceThreshold: 0.78 },
        results: [
          {
            rowId: 1,
            externalRowId: 'vps-buyer-07f0a4bd',
            inputText: 'What is the monthly price for 4 vCPU VPS?',
            totalScore: 0.94,
            confidence: 0.91,
            deterministicPassed: true,
            routingStatus: 'auto_approved',
          },
        ],
      },
    },
    actions: {
      toggleStreamCollapsed: () => {},
      setStatusFilter: () => {},
      setRangeFilter: () => {},
      selectRow: () => {},
    },
    meta: {
      activeRubric: { confidenceThreshold: 0.78 },
    },
  }),
}));

import { LiveRowStream } from '@/components/studio/live-row-stream';

describe('LiveRowStream layout & overflow guards', () => {
  it('renders long externalRowId with single-line truncation, overflow clipping inside the button, and full ID in title/aria-label', () => {
    const html = renderToStaticMarkup(React.createElement(LiveRowStream));

    expect(html).toContain('lg:w-[376px]');
    expect(html).toContain('w-[96px]');
    expect(html).toContain('whitespace-nowrap');
    expect(html).toContain('truncate');
    expect(html).toContain('overflow-hidden');
    expect(html).toContain('tabular');
    expect(html).toContain('cursor-pointer');
    expect(html).toContain('title="vps-buyer-07f0a4bd"');
    expect(html).toContain('aria-label="Isolate vps-buyer-07f0a4bd, score 0.94, confidence 91%, status PASS"');
  });
});
