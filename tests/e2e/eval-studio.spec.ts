import { expect, test, type Page } from '@playwright/test';

function buildTwentyRowCsv(): string {
  const headers = 'external_row_id,input_text,context_text,model_output';
  const rows: string[] = [headers];
  for (let i = 1; i <= 20; i++) {
    const id = `ROW-${String(100 + i)}`;
    const input =
      i === 1
        ? '"=HYPERLINK(""http://evil.example"",""click"")"'
        : `What is policy rule ${i} for workspace retention?`;
    const context = `Policy KB-${200 + i}: Workspace retention rule ${i} guarantees 90 days encrypted archive retention for Business and Enterprise workspaces.`;
    const output = `Workspace retention rule ${i} guarantees 90 days encrypted archive retention for Business and Enterprise workspaces.`;
    rows.push(`${id},${input},${context},${output}`);
  }
  return rows.join('\n');
}

function trackBrowserErrors(page: Page, allowExpected400Console = false) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (
        allowExpected400Console &&
        text.includes('the server responded with a status of 400')
      ) {
        return;
      }
      consoleErrors.push(text);
    }
  });

  return {
    assertClean: () => {
      expect(pageErrors, `Unexpected pageerror(s): ${pageErrors.join(' | ')}`).toEqual([]);
      expect(consoleErrors, `Unexpected console.error(s): ${consoleErrors.join(' | ')}`).toEqual([]);
    },
  };
}

test.describe.serial('Eval Studio E2E Suite', () => {
  test('1. Initial auto-seeded HUD render', async ({ page }) => {
    const errors = trackBrowserErrors(page);

    await page.goto('/');

    // Header shows brand, active 18-row seeded dataset, and DEMO mode selected
    await expect(page.getByRole('heading', { name: 'EVAL.STUDIO' })).toBeVisible();
    const datasetSelect = page.getByLabel('Select active dataset');
    await expect(datasetSelect).toBeVisible();
    await expect(datasetSelect.locator('option:checked')).toContainText('Enterprise Support & RAG QA (18 ROWS)');

    const modeGroup = page.getByRole('group', { name: 'Evaluator mode' });
    await expect(modeGroup.getByRole('button', { name: 'demo', exact: true })).toHaveAttribute('aria-pressed', 'true');

    // Biometric vitals reflect 18 seeded rows and render all 5 telemetry canvases with non-zero bounding boxes
    await expect(page.getByText('0/18')).toBeVisible();
    const vitalsCanvases = page.locator('section[aria-label="Biometric evaluation vitals"] canvas[role="img"]');
    await expect(vitalsCanvases).toHaveCount(5);
    for (let i = 0; i < 5; i++) {
      const box = await vitalsCanvases.nth(i).boundingBox();
      expect(box).not.toBeNull();
      expect(box!.width).toBeGreaterThan(0);
      expect(box!.height).toBeGreaterThan(0);
    }

    // Spatial pipeline graph canvas renders with non-zero bounding box
    const pipelineCanvas = page.locator('section[aria-label="Spatial evaluation pipeline graph"] canvas');
    await expect(pipelineCanvas).toBeVisible();
    const pipelineBox = await pipelineCanvas.boundingBox();
    expect(pipelineBox).not.toBeNull();
    expect(pipelineBox!.width).toBeGreaterThan(0);
    expect(pipelineBox!.height).toBeGreaterThan(0);

    // Live Row Stream panel is rendered and ready
    await expect(page.locator('aside[aria-label="Live row stream"]')).toBeVisible();

    errors.assertClean();
  });

  test('2. Demo evaluation run, live SSE streaming, audit count & row selection/filtering', async ({ page, request }) => {
    const errors = trackBrowserErrors(page);

    await page.goto('/');

    // Click RUN EVAL and verify live SSE streaming completes with all 18 rows
    await page.getByRole('button', { name: 'RUN EVAL' }).click();
    await expect(page.getByText('LIVE ROW STREAM (18/18)')).toBeVisible({ timeout: 25_000 });
    await expect(page.getByRole('button', { name: 'RUN EVAL' })).toBeEnabled({ timeout: 10_000 });

    // Header run/dataset <select> controls remain single-line after run completion (no wrapped caret)
    const runSelectBox = await page.getByLabel('Select active evaluation run').boundingBox();
    expect(runSelectBox).not.toBeNull();
    expect(runSelectBox!.height).toBeLessThanOrEqual(36);

    const datasetSelectBox = await page.getByLabel('Select active dataset').boundingBox();
    expect(datasetSelectBox).not.toBeNull();
    expect(datasetSelectBox!.height).toBeLessThanOrEqual(36);

    // Verify all 18 seeded rows are rendered in Live Row Stream
    const streamRows = page.locator('aside[aria-label="Live row stream"] button[data-selected]');
    await expect(streamRows).toHaveCount(18);
    await expect(streamRows.first()).toContainText('ROW-001');
    await expect(streamRows.last()).toContainText('ROW-018');

    // Verify audit ledger count incremented and aligns with server audit API
    const auditRes = await request.get('/api/audit?limit=500');
    expect(auditRes.status()).toBe(200);
    const auditJson = (await auditRes.json()) as { events: Array<{ id: number }> };
    expect(auditJson.events.length).toBeGreaterThanOrEqual(18);
    await expect(page.getByText(/06 IMMUTABLE AUDIT LEDGER · \d+ EVENTS/)).toBeVisible();
    const ledgerText = await page.getByText(/06 IMMUTABLE AUDIT LEDGER · \d+ EVENTS/).textContent();
    const displayedAuditCount = Number(ledgerText?.match(/(\d+)\s+EVENTS/)?.[1] ?? '0');
    expect(displayedAuditCount).toBeGreaterThanOrEqual(18);

    // Select ROW-001 and verify selection state + pipeline isolation banner
    const firstRow = streamRows.first();
    await firstRow.click();
    await expect(firstRow).toHaveAttribute('data-selected', 'true');
    await expect(page.getByText('ISOLATED: ROW-001')).toBeVisible();

    // Exercise status filter chips: all, pass, esc, fail
    const statusGroup = page.getByRole('group', { name: 'Status filter' });
    await statusGroup.getByRole('button', { name: 'esc', exact: true }).click();
    const escCount = await streamRows.count();
    expect(escCount).toBeGreaterThan(0);
    expect(escCount).toBeLessThan(18);

    await statusGroup.getByRole('button', { name: 'pass', exact: true }).click();
    const passCount = await streamRows.count();
    expect(passCount).toBeGreaterThan(0);
    expect(passCount).toBeLessThan(18);

    await statusGroup.getByRole('button', { name: 'fail', exact: true }).click();
    const failCount = await streamRows.count();
    expect(failCount).toBeGreaterThan(0);
    expect(failCount).toBeLessThan(18);

    await statusGroup.getByRole('button', { name: 'all', exact: true }).click();
    await expect(streamRows).toHaveCount(18);

    // Exercise range jump chips: 1–10, 11–18, ALL
    const rangeGroup = page.getByRole('group', { name: 'Row range jump' });
    await rangeGroup.getByRole('button', { name: '1–10', exact: true }).click();
    await expect(streamRows).toHaveCount(10);
    await expect(streamRows.first()).toContainText('ROW-001');
    await expect(streamRows.last()).toContainText('ROW-010');

    await rangeGroup.getByRole('button', { name: '11–18', exact: true }).click();
    await expect(streamRows).toHaveCount(8);
    await expect(streamRows.first()).toContainText('ROW-011');
    await expect(streamRows.last()).toContainText('ROW-018');

    await rangeGroup.getByRole('button', { name: 'ALL', exact: true }).click();
    await expect(streamRows).toHaveCount(18);

    errors.assertClean();
  });

  test('3. Command Palette (Cmd/Ctrl+K) & keyboard navigation', async ({ page }) => {
    const errors = trackBrowserErrors(page);

    await page.goto('/');
    await page.waitForLoadState('networkidle');

    // Open Command Palette via Ctrl+K
    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog', { name: 'COMMAND PALETTE' });
    await expect(dialog).toBeVisible();

    const filterInput = dialog.getByLabel('Filter studio commands');
    await expect(filterInput).toBeFocused();

    const commandButtons = dialog.locator('button[data-active]');
    await expect(commandButtons.nth(0)).toHaveAttribute('data-active', 'true');
    await expect(commandButtons.nth(1)).toHaveAttribute('data-active', 'false');

    // Navigate down and back up with ArrowDown / ArrowUp
    await page.keyboard.press('ArrowDown');
    await expect(commandButtons.nth(0)).toHaveAttribute('data-active', 'false');
    await expect(commandButtons.nth(1)).toHaveAttribute('data-active', 'true');

    await page.keyboard.press('ArrowUp');
    await expect(commandButtons.nth(0)).toHaveAttribute('data-active', 'true');

    // Filter commands, close via Escape, reopen and verify state resets cleanly
    await filterInput.fill('audit');
    await expect(commandButtons).toHaveCount(1);
    await expect(commandButtons.first()).toContainText('AUDIT');

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    await page.keyboard.press('Control+k');
    await expect(dialog).toBeVisible();
    await expect(filterInput).toHaveValue('');
    await expect(filterInput).toBeFocused();
    await expect(commandButtons.nth(0)).toHaveAttribute('data-active', 'true');

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    errors.assertClean();
  });

  test('4. Tab navigation & narrow viewport (768x900) layout integrity', async ({ page }) => {
    const errors = trackBrowserErrors(page);

    await page.goto('/');

    const nav = page.getByRole('navigation', { name: 'Studio views' });

    await nav.getByRole('button', { name: /QUEUE/i }).click();
    await expect(page.locator('section[aria-label="HITL review queue"]')).toBeVisible();

    await nav.getByRole('button', { name: /RUBRIC/i }).click();
    await expect(page.locator('section[aria-label="Rubric builder and run comparison"]')).toBeVisible();

    await nav.getByRole('button', { name: /AUDIT/i }).click();
    await expect(page.locator('section[aria-label="Immutable audit trail and exports"]')).toBeVisible();

    await nav.getByRole('button', { name: /PIPELINE/i }).click();
    await expect(page.locator('section[aria-label="Spatial evaluation pipeline graph"]')).toBeVisible();

    // Resize across narrow tablet viewports (834x812 and 768x900) and verify layout integrity:
    // - header run/dataset <select> controls remain single-line (no wrapped caret) and do not collide with mode controls
    // - pipeline stage nodes do not clip off the left edge and 05B HITL QUEUE fits strictly inside container bottom edge
    const runSelect = page.getByLabel('Select active evaluation run');
    const datasetSelect = page.getByLabel('Select active dataset');
    await expect(runSelect).toBeVisible();
    await expect(runSelect.locator('option:checked')).toContainText(/RUN-\d{3} · DEMO · v\d+/);

    for (const viewport of [
      { width: 834, height: 812 },
      { width: 768, height: 900 },
    ]) {
      await page.setViewportSize(viewport);

      const runSelectBox = await runSelect.boundingBox();
      expect(runSelectBox).not.toBeNull();
      expect(runSelectBox!.height).toBeLessThanOrEqual(36);

      const datasetSelectBox = await datasetSelect.boundingBox();
      expect(datasetSelectBox).not.toBeNull();
      expect(datasetSelectBox!.height).toBeLessThanOrEqual(36);

      const intakeBox = await page.getByRole('button', { name: '+ INTAKE' }).boundingBox();
      const modeBox = await page.getByRole('group', { name: 'Evaluator mode' }).boundingBox();
      expect(intakeBox).not.toBeNull();
      expect(modeBox).not.toBeNull();
      expect(intakeBox!.x + intakeBox!.width).toBeLessThanOrEqual(modeBox!.x);

      const scrollContainer = page.locator('section[aria-label="Spatial evaluation pipeline graph"] div.dot-grid-bg');
      await expect(scrollContainer).toBeVisible();

      const scrollBox = await scrollContainer.boundingBox();
      expect(scrollBox).not.toBeNull();

      const stageLabels = ['INTAKE', 'DETERM', 'JUDGE', 'AUTO-PASS', 'HITL QUEUE', 'GOLD DATASET'];
      for (const label of stageLabels) {
        const node = scrollContainer.getByText(label, { exact: true });
        const nodeBox = await node.boundingBox();
        expect(nodeBox).not.toBeNull();
        expect(nodeBox!.x).toBeGreaterThanOrEqual(scrollBox!.x);
      }

      const hitlCardBox = await scrollContainer.getByText('HITL QUEUE', { exact: true }).locator('..').boundingBox();
      expect(hitlCardBox).not.toBeNull();
      expect(hitlCardBox!.y + hitlCardBox!.height).toBeLessThan(scrollBox!.y + scrollBox!.height);

      const ledgerBox = await scrollContainer.getByText(/06 IMMUTABLE AUDIT LEDGER/).boundingBox();
      expect(ledgerBox).not.toBeNull();
      expect(ledgerBox!.y + ledgerBox!.height).toBeLessThanOrEqual(scrollBox!.y + scrollBox!.height);
    }

    errors.assertClean();
  });

  test('5. Dataset Intake Modal error reset & 20-row CSV upload + Demo eval 11–20 range', async ({ page }) => {
    const errors = trackBrowserErrors(page, true);

    await page.goto('/');

    // Open + INTAKE and submit malformed CSV -> verify validation error alert
    await page.getByRole('button', { name: '+ INTAKE' }).click();
    const modal = page.getByRole('dialog', { name: /DATASET INTAKE/i });
    await expect(modal).toBeVisible();

    await modal.getByLabel('DATASET NAME').fill('Malformed Dataset');
    await modal.getByLabel(/PAYLOAD/i).fill('wrong_col\nvalue_1');
    await modal.getByRole('button', { name: 'UPLOAD DATASET' }).click();

    await expect(modal.getByRole('alert')).toBeVisible();
    await expect(modal.getByRole('alert')).toContainText(/Dataset validation failed/i);

    // Close via Escape, reopen + INTAKE -> verify old validation error is gone
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();

    await page.getByRole('button', { name: '+ INTAKE' }).click();
    await expect(modal).toBeVisible();
    await expect(modal.getByRole('alert')).toHaveCount(0);
    await expect(modal.getByLabel('DATASET NAME')).toHaveValue('');

    // Upload valid 20-row CSV including formula-injection cell in ROW-101 input_text
    await modal.getByLabel('DATASET NAME').fill('E2E 20-Row Security Batch');
    await modal.getByLabel(/PAYLOAD/i).fill(buildTwentyRowCsv());
    await modal.getByRole('button', { name: 'UPLOAD DATASET' }).click();

    await expect(modal).toBeHidden();
    const datasetSelect = page.getByLabel('Select active dataset');
    await expect(datasetSelect.locator('option:checked')).toContainText('E2E 20-Row Security Batch (20 ROWS)');

    // Run Demo eval on the 20-row dataset
    await page.getByRole('button', { name: 'RUN EVAL' }).click();
    await expect(page.getByText('LIVE ROW STREAM (20/20)')).toBeVisible({ timeout: 25_000 });
    await expect(page.getByRole('button', { name: 'RUN EVAL' })).toBeEnabled({ timeout: 10_000 });

    // Verify 11–20 range chip is visible and displays rows 19–20 (ROW-119 & ROW-120)
    const rangeGroup = page.getByRole('group', { name: 'Row range jump' });
    const chip1120 = rangeGroup.getByRole('button', { name: '11–20', exact: true });
    await expect(chip1120).toBeVisible();
    await chip1120.click();

    const streamRows = page.locator('aside[aria-label="Live row stream"] button[data-selected]');
    await expect(streamRows).toHaveCount(10);
    await expect(streamRows.nth(8)).toContainText('ROW-119');
    await expect(streamRows.nth(9)).toContainText('ROW-120');

    // Open 03 RUBRIC after running the second dataset -> zero 400 responses or console errors
    const rubricHttpErrors: string[] = [];
    const rubricConsoleErrors: string[] = [];
    const onResponse = (res: { status: () => number; url: () => string }) => {
      if (res.status() >= 400) rubricHttpErrors.push(`${res.status()} ${res.url()}`);
    };
    const onConsole = (msg: { type: () => string; text: () => string }) => {
      if (msg.type() === 'error') rubricConsoleErrors.push(msg.text());
    };
    page.on('response', onResponse);
    page.on('console', onConsole);

    await page.getByRole('navigation', { name: 'Studio views' }).getByRole('button', { name: /RUBRIC/i }).click();
    await expect(page.locator('section[aria-label="Rubric builder and run comparison"]')).toBeVisible();
    await expect(page.getByText('NEED AT LEAST 2 RUNS ON THIS DATASET')).toBeVisible();
    await page.waitForTimeout(250);

    page.off('response', onResponse);
    page.off('console', onConsole);
    expect(rubricHttpErrors).toEqual([]);
    expect(rubricConsoleErrors).toEqual([]);

    errors.assertClean();
  });

  test('6. Full backend API E2E round-trip (reviews, CSV neutralization, JSONL re-import, rubric v2 compare, audit export)', async ({
    request,
  }) => {
    // Locate seeded 18-row dataset, 20-row dataset, and their runs
    const datasetsRes = await request.get('/api/datasets');
    expect(datasetsRes.status()).toBe(200);
    const { datasets } = (await datasetsRes.json()) as {
      datasets: Array<{ id: number; name: string; rowCount: number }>;
    };
    const ds18 = datasets.find((d) => d.name === 'Enterprise Support & RAG QA');
    const ds20 = datasets.find((d) => d.name === 'E2E 20-Row Security Batch');
    expect(ds18).toBeDefined();
    expect(ds20).toBeDefined();

    const runsRes = await request.get('/api/runs');
    expect(runsRes.status()).toBe(200);
    const { runs } = (await runsRes.json()) as {
      runs: Array<{ id: number; datasetId: number; rubricId: number; status: string }>;
    };
    const run18 = runs.find((r) => r.datasetId === ds18!.id && r.status === 'completed');
    const run20 = runs.find((r) => r.datasetId === ds20!.id && r.status === 'completed');
    expect(run18).toBeDefined();
    expect(run20).toBeDefined();

    const run18DetailRes = await request.get(`/api/runs/${run18!.id}`);
    expect(run18DetailRes.status()).toBe(200);
    const run18Detail = (await run18DetailRes.json()) as {
      rubric: {
        name: string;
        criteria: Array<{ key: string; name: string; weight: number; description: string }>;
        passThreshold: number;
        confidenceThreshold: number;
        deterministicRules: Record<string, unknown>;
      };
      results: Array<{
        id: number;
        externalRowId: string;
        modelOutput: string;
        routingStatus: string;
      }>;
    };

    const reviewTarget =
      run18Detail.results.find((r) => r.routingStatus === 'needs_review') ?? run18Detail.results[0]!;

    // 6a. POST /api/reviews edited -> then approved -> gold_answer resets to model_output in JSONL export
    const editRes = await request.post('/api/reviews', {
      data: {
        resultId: reviewTarget.id,
        verdict: 'edited',
        goldAnswer: 'CUSTOM EDITED GOLD ANSWER FOR E2E',
        rationale: 'E2E edit step',
      },
    });
    expect(editRes.status()).toBe(200);
    const editJson = (await editRes.json()) as { result: { goldAnswer: string } };
    expect(editJson.result.goldAnswer).toBe('CUSTOM EDITED GOLD ANSWER FOR E2E');

    const approveRes = await request.post('/api/reviews', {
      data: {
        resultId: reviewTarget.id,
        verdict: 'approved',
        rationale: 'E2E reset to model_output',
      },
    });
    expect(approveRes.status()).toBe(200);
    const approveJson = (await approveRes.json()) as { result: { goldAnswer: string; modelOutput: string } };
    expect(approveJson.result.goldAnswer).toBe(reviewTarget.modelOutput);

    const gold18JsonlRes = await request.get(`/api/exports/gold?format=jsonl&datasetId=${ds18!.id}`);
    expect(gold18JsonlRes.status()).toBe(200);
    const gold18Lines = (await gold18JsonlRes.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { external_row_id: string; gold_answer: string });
    const exported18Target = gold18Lines.find((r) => r.external_row_id === reviewTarget.externalRowId);
    expect(exported18Target).toBeDefined();
    expect(exported18Target!.gold_answer).toBe(reviewTarget.modelOutput);

    // 6b. GET /api/exports/gold?format=csv neutralizes =HYPERLINK formula injection with leading '=
    const gold20CsvRes = await request.get(`/api/exports/gold?format=csv&datasetId=${ds20!.id}`);
    expect(gold20CsvRes.status()).toBe(200);
    const csvText = await gold20CsvRes.text();
    expect(csvText).toContain("'=HYPERLINK(");

    // 6c. GET /api/exports/gold?format=jsonl -> re-import directly into POST /api/datasets (reference_answer: null round-trip)
    const gold20JsonlRes = await request.get(`/api/exports/gold?format=jsonl&datasetId=${ds20!.id}`);
    expect(gold20JsonlRes.status()).toBe(200);
    const gold20JsonlText = await gold20JsonlRes.text();
    const firstJsonlRow = JSON.parse(gold20JsonlText.trim().split('\n')[0]!) as {
      reference_answer: string | null;
    };
    expect(firstJsonlRow.reference_answer).toBeNull();

    const reimportRes = await request.post('/api/datasets', {
      data: {
        name: 'Reimported Gold 20-Row JSONL',
        format: 'jsonl',
        content: gold20JsonlText,
      },
    });
    expect(reimportRes.status()).toBe(201);
    const reimportJson = (await reimportRes.json()) as { dataset: { id: number; rowCount: number } };
    expect(reimportJson.dataset.rowCount).toBe(20);

    // 6d. POST /api/rubrics -> run v2 eval -> GET /api/runs/compare succeeds same dataset & 400 cross-dataset
    const rubricV2Res = await request.post('/api/rubrics', {
      data: {
        name: run18Detail.rubric.name,
        criteria: run18Detail.rubric.criteria,
        passThreshold: 0.82,
        confidenceThreshold: 0.85,
        deterministicRules: run18Detail.rubric.deterministicRules,
        autoRejectHighConfidence: false,
      },
    });
    expect(rubricV2Res.status()).toBe(201);
    const { rubric: rubricV2 } = (await rubricV2Res.json()) as { rubric: { id: number; version: number } };
    expect(rubricV2.version).toBeGreaterThanOrEqual(2);

    const startV2Res = await request.post('/api/runs', {
      data: {
        datasetId: ds18!.id,
        rubricId: rubricV2.id,
        mode: 'demo',
        paceMs: 0,
      },
    });
    expect(startV2Res.status()).toBe(202);
    const { run: v2Run } = (await startV2Res.json()) as { run: { runId: number } };

    // Poll until v2 run completes
    let v2Status = 'running';
    for (let attempt = 0; attempt < 40; attempt++) {
      const checkRes = await request.get(`/api/runs/${v2Run.runId}`);
      expect(checkRes.status()).toBe(200);
      const detail = (await checkRes.json()) as { run: { status: string } };
      v2Status = detail.run.status;
      if (v2Status === 'completed') break;
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(v2Status).toBe('completed');

    const sameCompareRes = await request.get(
      `/api/runs/compare?baselineId=${run18!.id}&candidateId=${v2Run.runId}`,
    );
    expect(sameCompareRes.status()).toBe(200);
    const compareJson = (await sameCompareRes.json()) as {
      baseline: { id: number };
      candidate: { id: number };
      comparison: { routingShifts: unknown[] };
    };
    expect(compareJson.baseline.id).toBe(run18!.id);
    expect(compareJson.candidate.id).toBe(v2Run.runId);
    expect(Array.isArray(compareJson.comparison.routingShifts)).toBe(true);

    const crossCompareRes = await request.get(
      `/api/runs/compare?baselineId=${run18!.id}&candidateId=${run20!.id}`,
    );
    expect(crossCompareRes.status()).toBe(400);

    // 6e. GET /api/exports/audit returns valid JSON report with non-empty auditEvents
    const auditExportRes = await request.get('/api/exports/audit');
    expect(auditExportRes.status()).toBe(200);
    const auditExportJson = (await auditExportRes.json()) as {
      exportedAt: string;
      runs: unknown[];
      rubrics: unknown[];
      auditEvents: unknown[];
    };
    expect(typeof auditExportJson.exportedAt).toBe('string');
    expect(auditExportJson.runs.length).toBeGreaterThanOrEqual(3);
    expect(auditExportJson.rubrics.length).toBeGreaterThanOrEqual(2);
    expect(auditExportJson.auditEvents.length).toBeGreaterThan(0);
  });
});
