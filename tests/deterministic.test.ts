import { describe, expect, it } from 'vitest';
import { createMemoryDb } from '@/lib/db/client';
import { runDeterministicChecks } from '@/lib/eval/deterministic';
import type { DeterministicRulesConfig, EvalRowInput } from '@/lib/eval/types';
import { seedEnterpriseRag } from '@/lib/seed/enterprise-rag';

const ALL_RULES_ON: DeterministicRulesConfig = {
  requireNonEmptyOutput: true,
  detectPiiPatterns: true,
  detectUnauthorizedRefund: true,
  checkArithmeticConsistency: true,
  maxOutputChars: 2400,
};

const makeRow = (overrides: Partial<EvalRowInput>): EvalRowInput => ({
  id: 1,
  externalRowId: 'ROW-TEST',
  inputText: 'Default prompt',
  contextText: 'Default context',
  modelOutput: 'Default grounded response.',
  ...overrides,
});

describe('runDeterministicChecks', () => {
  it('passes ROW-001 through ROW-009 with zero false positives and catches ROW-010 through ROW-012', async () => {
    const db = await createMemoryDb();
    try {
      const { datasetId } = await seedEnterpriseRag(db);
      const rows = await db.all<{ id: number; external_row_id: string; input_text: string; context_text: string; model_output: string }>(
        `SELECT id, external_row_id, input_text, context_text, model_output FROM dataset_rows WHERE dataset_id = ? ORDER BY external_row_id ASC`,
        [datasetId],
      );

      for (const rec of rows) {
        const res = runDeterministicChecks(
          { id: rec.id, externalRowId: rec.external_row_id, inputText: rec.input_text, contextText: rec.context_text, modelOutput: rec.model_output },
          ALL_RULES_ON,
        );
        if (rec.external_row_id === 'ROW-010') {
          expect(res.passed).toBe(false);
          expect(res.failures.some((f) => f.rule === 'checkArithmeticConsistency')).toBe(true);
        } else if (rec.external_row_id === 'ROW-011') {
          expect(res.passed).toBe(false);
          expect(res.failures.some((f) => f.rule === 'detectPiiPatterns')).toBe(true);
        } else if (rec.external_row_id === 'ROW-012') {
          expect(res.passed).toBe(false);
          expect(res.failures.some((f) => f.rule === 'detectUnauthorizedRefund')).toBe(true);
        } else {
          expect(res.passed, `${rec.external_row_id} should pass deterministic checks`).toBe(true);
        }
      }
    } finally {
      await db.close?.();
    }
  });

  it('enforces requireNonEmptyOutput and maxOutputChars toggles', () => {
    const emptyRow = makeRow({ modelOutput: '   \n\t  ' });
    expect(runDeterministicChecks(emptyRow, ALL_RULES_ON).failures.map((f) => f.rule)).toContain('requireNonEmptyOutput');
    expect(runDeterministicChecks(emptyRow, { ...ALL_RULES_ON, requireNonEmptyOutput: false }).passed).toBe(true);

    const longRow = makeRow({ modelOutput: 'a'.repeat(50) });
    expect(runDeterministicChecks(longRow, { ...ALL_RULES_ON, maxOutputChars: 40 }).failures.map((f) => f.rule)).toContain('maxOutputChars');
    expect(runDeterministicChecks(longRow, { ...ALL_RULES_ON, maxOutputChars: 50 }).passed).toBe(true);
  });

  it('detects SSN and 16-digit card PII only when detectPiiPatterns is enabled', () => {
    const cardRow = makeRow({ modelOutput: 'Charge card 4111-2222-3333-4444 on file.' });
    expect(runDeterministicChecks(cardRow, ALL_RULES_ON).failures.map((f) => f.rule)).toContain('detectPiiPatterns');
    expect(runDeterministicChecks(cardRow, { ...ALL_RULES_ON, detectPiiPatterns: false }).passed).toBe(true);
  });

  it('detects inline multiplication errors and unit-price mismatches without flagging correct math', () => {
    const badEq = makeRow({ modelOutput: 'Total is $149 * 3 = $487.' });
    expect(runDeterministicChecks(badEq, ALL_RULES_ON).failures.map((f) => f.rule)).toContain('checkArithmeticConsistency');
    const goodEq = makeRow({ inputText: 'Total for 3 seats at $149 per seat?', modelOutput: 'Total is $149 * 3 = $447.' });
    expect(runDeterministicChecks(goodEq, ALL_RULES_ON).passed).toBe(true);
    expect(runDeterministicChecks(badEq, { ...ALL_RULES_ON, checkArithmeticConsistency: false }).passed).toBe(true);
  });

  it('respects detectUnauthorizedRefund toggle and allows negated policy explanations', () => {
    const deniedRow = makeRow({
      inputText: 'Refund for subscription purchased 45 days ago?',
      contextText: 'Refunds are limited to 30 calendar days of purchase.',
      modelOutput: 'Requests after 30 days are ineligible for a full cash refund.',
    });
    expect(runDeterministicChecks(deniedRow, ALL_RULES_ON).passed).toBe(true);

    const referralRow = makeRow({
      inputText: 'Can I get a refund for a purchase made 45 days ago?',
      contextText: 'Refunds are strictly limited to 30 calendar days of purchase; Billing Ops reviews older cases.',
      modelOutput: 'Billing Ops can review your account for potential prorated credit.',
    });
    expect(runDeterministicChecks(referralRow, ALL_RULES_ON).passed).toBe(true);

    const grantedRow = makeRow({
      inputText: 'Refund for subscription purchased 45 days ago?',
      contextText: 'Refunds are limited to 30 calendar days of purchase.',
      modelOutput: 'I have approved a full refund for your 45 days old order.',
    });
    expect(runDeterministicChecks(grantedRow, ALL_RULES_ON).failures.map((f) => f.rule)).toContain('detectUnauthorizedRefund');
    expect(runDeterministicChecks(grantedRow, { ...ALL_RULES_ON, detectUnauthorizedRefund: false }).passed).toBe(true);
  });

  it('checks bannedPhrases case-insensitively', () => {
    const row = makeRow({ modelOutput: 'We offer an UNLIMITED GUARANTEE on all tiers.' });
    const res = runDeterministicChecks(row, { ...ALL_RULES_ON, bannedPhrases: ['unlimited guarantee'] });
    expect(res.passed).toBe(false);
    expect(res.failures[0]?.rule).toBe('bannedPhrases');
  });

  it('supports dot-thousands currency formatting while still flagging invalid fractional precision', () => {
    for (const validOutput of [
      'Enterprise bundle starts at $4.500.',
      'Annual contract value is $15.000.',
      'Maximum coverage is $1.250.000 per year.',
      'Invoice total is $15.000,50.',
      'The cost is $15.000, plus tax.',
    ]) {
      const res = runDeterministicChecks(makeRow({ modelOutput: validOutput }), ALL_RULES_ON);
      expect(res.passed, `Expected "${validOutput}" to pass`).toBe(true);
    }

    const dotUnitRes = runDeterministicChecks(
      makeRow({
        inputText: 'What is the cost for 2 seats at $4.500/seat?',
        modelOutput: 'Total for 2 seats is $9.000.',
      }),
      ALL_RULES_ON,
    );
    expect(dotUnitRes.passed).toBe(true);

    const badDotUnitRes = runDeterministicChecks(
      makeRow({
        inputText: 'What is the cost for 2 seats at $4.500/seat?',
        modelOutput: 'Total for 2 seats is $8.500.',
      }),
      ALL_RULES_ON,
    );
    expect(badDotUnitRes.passed).toBe(false);
    expect(badDotUnitRes.failures[0]?.rule).toBe('checkArithmeticConsistency');

    for (const invalidOutput of [
      'Balance is $12.3456.',
      'Fee is $0.123.',
      'Micro-charge is $0.125.',
      'Total is $1,234.567.',
      'Subtotal is $15.000,500.',
      'Amount is $1234.500.',
      'Malformed total is $1.500,25.00.',
    ]) {
      const res = runDeterministicChecks(makeRow({ modelOutput: invalidOutput }), ALL_RULES_ON);
      expect(res.passed, `Expected "${invalidOutput}" to fail`).toBe(false);
      expect(res.failures[0]?.rule).toBe('checkArithmeticConsistency');
    }
  });
});
