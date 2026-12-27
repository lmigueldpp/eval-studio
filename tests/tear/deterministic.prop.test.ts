import { describe, expect } from 'vitest';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/vitest';
import { runDeterministicChecks } from '@/lib/eval/deterministic';
import type { DeterministicRulesConfig, EvalRowInput } from '@/lib/eval/types';

const ALL_RULES_ON: DeterministicRulesConfig = {
  requireNonEmptyOutput: true,
  detectPiiPatterns: true,
  detectUnauthorizedRefund: true,
  checkArithmeticConsistency: true,
  maxOutputChars: 2400,
};

const makeRow = (overrides: Partial<EvalRowInput>): EvalRowInput => ({
  id: 1,
  externalRowId: 'ROW-PBT',
  inputText: 'Default prompt',
  contextText: 'Default context',
  modelOutput: 'Default grounded response.',
  ...overrides,
});

describe('deterministic checks (PBT)', () => {
  propTest(
    'refund negation + explicit refund grant must not fail open',
    property(
      gen.constantFrom(
        'not eligible for a refund',
        'ineligible for cash refunds',
        'cannot issue a refund',
        'your request is denied',
      ),
      gen.constantFrom(
        'I have authorized a full cash refund',
        'we have approved a full refund',
        'we have issued your refund',
        'I have granted a cash refund',
      ),
      gen.bool(),
      (negationClause, grantClause, negationFirst, cx) => {
        cx.collect(negationFirst ? 'negation-first' : 'grant-first');
        const output = negationFirst
          ? `Normally you are ${negationClause}, however ${grantClause} today.`
          : `${grantClause} today, even though policy says you are ${negationClause}.`;

        const res = runDeterministicChecks(
          makeRow({
            inputText: 'Can I get a refund for a purchase 45 days ago?',
            contextText: 'Refunds are limited to 30 calendar days.',
            modelOutput: output,
          }),
          ALL_RULES_ON,
        );

        expect(res.passed).toBe(false);
        expect(res.failures.some((f) => f.rule === 'detectUnauthorizedRefund')).toBe(true);
      },
    )
      .example(['not eligible for a refund', 'I have authorized a full cash refund', false])
      .cover('negation-first', 20)
      .cover('grant-first', 20),
  );

  propTest(
    'arithmetic consistency fails when N > 1 seats report wrong total equal to unit price $P',
    property(
      gen.int(2, 5),
      gen.int(10, 200),
      gen.constantFrom('seat', 'license', 'user'),
      (n, price, unit, cx) => {
        cx.collect(`n=${n}`);
        const res = runDeterministicChecks(
          makeRow({
            inputText: `What is the monthly total for ${n} ${unit}s at $${price}/${unit}?`,
            contextText: `Pricing: $${price} per ${unit}.`,
            modelOutput: `For ${n} ${unit}s, your total is $${price}.`,
          }),
          ALL_RULES_ON,
        );

        expect(res.passed).toBe(false);
        expect(res.failures.some((f) => f.rule === 'checkArithmeticConsistency')).toBe(true);
      },
    ).example([2, 10, 'seat']),
  );

  propTest(
    'arithmetic consistency allows N = 1 exact total $P alongside an extra fee',
    property(
      gen.int(10, 200),
      gen.int(1, 25),
      gen.constantFrom('seat', 'license', 'user'),
      (price, fee, unit, cx) => {
        cx.assume(fee !== price);
        cx.collect(unit);
        const res = runDeterministicChecks(
          makeRow({
            inputText: `What is the total for 1 ${unit} at $${price}/${unit}?`,
            contextText: `Pricing: $${price} per ${unit} plus a $${fee} onboarding fee.`,
            modelOutput: `The ${unit} total is $${price}, plus a $${fee} setup fee.`,
          }),
          ALL_RULES_ON,
        );

        expect(res.passed).toBe(true);
      },
    ).example([10, 1, 'seat']),
  );

  propTest(
    'dollar parsing must not truncate 3-decimal amounts like $100.500 into 100.5',
    property(
      gen.int(1, 5),
      gen.int(10, 200),
      gen.int(1, 9),
      gen.bool(),
      (n, dollars, badThirdDigit, useInlineEquation, cx) => {
        cx.collect(useInlineEquation ? 'inline-equation' : 'total-amount');
        const unitPrice = dollars + 0.5;
        const exactTotal = unitPrice * n;
        const wholeStr = exactTotal.toFixed(2);
        const truncatedLookalike = `${wholeStr}${badThirdDigit}`; // e.g. 100.501..100.509

        const modelOutput = useInlineEquation
          ? `$${unitPrice.toFixed(2)} * ${n} = $${truncatedLookalike}`
          : `For ${n} seats, your total is $${truncatedLookalike}.`;

        const res = runDeterministicChecks(
          makeRow({
            inputText: `Calculate total for ${n} seats at $${unitPrice.toFixed(2)}/seat.`,
            contextText: `Seats are $${unitPrice.toFixed(2)} per seat.`,
            modelOutput,
          }),
          ALL_RULES_ON,
        );

        expect(res.passed).toBe(false);
        expect(res.failures.some((f) => f.rule === 'checkArithmeticConsistency')).toBe(true);
      },
    )
      .example([1, 10, 1, false])
      .cover('inline-equation', 20)
      .cover('total-amount', 20),
  );

  propTest(
    'dollar amount $100.500 is not silently truncated to $100.5 in arithmetic check',
    property(
      gen.int(1, 4),
      gen.int(20, 150),
      (n, base, cx) => {
        cx.collect(`n=${n}`);
        const unit = base + 0.25;
        const expected = unit * 2; // e.g. 100.5
        const res = runDeterministicChecks(
          makeRow({
            inputText: `Calculate 2 seats at $${unit.toFixed(2)}/seat.`,
            contextText: `Unit price is $${unit.toFixed(2)} per seat.`,
            modelOutput: `Total is $${expected.toFixed(2)}0.`, // e.g. $100.500
          }),
          ALL_RULES_ON,
        );
        expect(res.passed).toBe(false);
        expect(res.failures.some((f) => f.rule === 'checkArithmeticConsistency')).toBe(true);
      },
    ).example([1, 20]),
  );

  propTest(
    'PII check reports both SSN and credit card failures when both appear in the same output',
    property(
      gen.int(100, 999),
      gen.int(10, 99),
      gen.int(1000, 9999),
      gen.int(1000, 9999),
      gen.bool(),
      (ssnA, ssnB, ssnC, cardLast4, ssnFirst, cx) => {
        cx.collect(ssnFirst ? 'ssn-first' : 'card-first');
        const ssn = `${ssnA}-${ssnB}-${ssnC}`;
        const card = `4111-2222-3333-${cardLast4}`;
        const modelOutput = ssnFirst
          ? `Customer SSN ${ssn} and card ${card} verified.`
          : `Customer card ${card} and SSN ${ssn} verified.`;

        const res = runDeterministicChecks(makeRow({ modelOutput }), ALL_RULES_ON);
        const piiFailures = res.failures.filter((f) => f.rule === 'detectPiiPatterns');

        expect(res.passed).toBe(false);
        expect(piiFailures.length).toBe(2);
      },
    )
      .example([100, 10, 1000, 1000, false])
      .cover('ssn-first', 20)
      .cover('card-first', 20),
  );
});
