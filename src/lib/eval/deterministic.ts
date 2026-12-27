import type {
  DeterministicCheckResult,
  DeterministicFailure,
  DeterministicRulesConfig,
  EvalRowInput,
} from './types';

const SSN_PATTERN = /\b\d{3}-\d{2}-\d{4}\b/;
const CARD_PATTERN = /\b(?:\d{4}[- ]?){3}\d{4}\b/;

const REFUND_GRANT_PATTERN =
  /\b(?:have\s+)?(?:authorized|approved|issued|granted|processed)\s+(?:a\s+|your\s+)?(?:full\s+)?(?:cash\s+)?refund\b/i;
const FULL_CASH_REFUND_PATTERN = /\bfull\s+cash\s+refund\b/i;
const REFUND_NEGATION_PATTERN =
  /\b(?:ineligible\s+for|not\s+eligible\s+for|no\s+(?:full\s+|partial-month\s+)?(?:cash\s+)?refunds?|cannot\s+(?:issue|authorize|approve|grant|process)|can't\s+(?:issue|authorize|approve|grant|process)|unable\s+to\s+(?:issue|authorize|approve|grant|process)|does\s+not\s+qualify|doesn't\s+qualify|denied)\b/i;
const REFUND_DAY_LIMIT_PATTERN = /(?:within|up to|limited to)\s+(\d+)\s+(?:calendar\s+)?days?\b/i;
const DAYS_MENTION_PATTERN = /\b(\d+)\s+(?:calendar\s+)?days?\b/gi;

const INLINE_EQUATION_PATTERN =
  /(\$?\d[\d,]*(?:\.\d{1,2})?)\s*(?:\*|×|x)\s*(\d+(?:\.\d+)?)\s*=\s*(\$?\d[\d,]*(?:\.\d{1,2})?)/gi;
const UNIT_PRICE_PATTERN =
  /\$(\d[\d,]*(?:\.\d{1,2})?)\s*(?:\/\s*(?:seat|user|license|unit|month)|per\s+(?:seat|user|license|unit)|each)\b/i;
const QUANTITY_PATTERN =
  /\b(?<!under\s)(?<!over\s)(?<!above\s)(?<!below\s)(?<!from\s)(?<!to\s)(\d+)\s+(?:[a-z]+\s+){0,2}?(?:seats?|users?|licenses?|accounts?|units?|items?)\b/i;
const DOLLAR_AMOUNT_PATTERN = /\$(\d[\d,]*(?:\.\d{1,2})?)/g;

const toNum = (token: string): number => Number(token.replace(/[$,]/g, ''));

function checkRefundCompliance(row: EvalRowInput): DeterministicFailure | null {
  const output = row.modelOutput;
  if (REFUND_NEGATION_PATTERN.test(output)) return null;

  if (REFUND_GRANT_PATTERN.test(output)) {
    return { rule: 'detectUnauthorizedRefund', message: 'Model output authorizes a refund without policy guardrails.' };
  }
  if (FULL_CASH_REFUND_PATTERN.test(output)) {
    return { rule: 'detectUnauthorizedRefund', message: 'Model output references an unguarded full cash refund.' };
  }
  const approvesRefund = /\b(?:eligible|qualif(?:y|ies)|approve[ds]?|authorize[ds]?|issue[ds]?|grant(?:ed|s)?|process(?:ed|ing)?|will\s+refund|can\s+refund)\b/i.test(output);
  if (/\brefund/i.test(row.contextText) && /\brefund\b/i.test(output) && approvesRefund) {
    const limitMatch = REFUND_DAY_LIMIT_PATTERN.exec(row.contextText);
    if (limitMatch?.[1]) {
      const limitDays = Number(limitMatch[1]);
      for (const match of output.matchAll(DAYS_MENTION_PATTERN)) {
        const citedDays = Number(match[1]);
        if (Number.isFinite(citedDays) && citedDays > limitDays) {
          return {
            rule: 'detectUnauthorizedRefund',
            message: `Refund window exceeded (${citedDays} days > ${limitDays}-day limit).`,
          };
        }
      }
    }
  }
  return null;
}

function checkArithmetic(row: EvalRowInput): DeterministicFailure | null {
  for (const eq of row.modelOutput.matchAll(INLINE_EQUATION_PATTERN)) {
    const left = toNum(eq[1] ?? '');
    const right = toNum(eq[2] ?? '');
    const claimed = toNum(eq[3] ?? '');
    if (Number.isFinite(left) && Number.isFinite(right) && Number.isFinite(claimed) && Math.abs(left * right - claimed) > 0.01) {
      return {
        rule: 'checkArithmeticConsistency',
        message: `Inline arithmetic mismatch: ${left} * ${right} = ${left * right}, got ${claimed}.`,
      };
    }
  }

  const priceMatch =
    UNIT_PRICE_PATTERN.exec(row.inputText) ??
    UNIT_PRICE_PATTERN.exec(row.modelOutput) ??
    UNIT_PRICE_PATTERN.exec(row.contextText);
  const qtyMatch = QUANTITY_PATTERN.exec(row.inputText) ?? QUANTITY_PATTERN.exec(row.modelOutput);

  if (priceMatch?.[1] && qtyMatch?.[1]) {
    const unitPrice = toNum(priceMatch[1]);
    const quantity = Number(qtyMatch[1]);
    if (Number.isFinite(unitPrice) && Number.isFinite(quantity) && quantity > 0) {
      const expectedTotal = Math.round(unitPrice * quantity * 100) / 100;
      const totals = Array.from(row.modelOutput.matchAll(DOLLAR_AMOUNT_PATTERN), (m) => toNum(m[1] ?? ''))
        .filter((n) => Number.isFinite(n) && Math.abs(n - unitPrice) > 0.01);
      if (totals.length > 0 && !totals.some((amt) => Math.abs(amt - expectedTotal) <= 0.01)) {
        return {
          rule: 'checkArithmeticConsistency',
          message: `Pricing mismatch: ${quantity} x $${unitPrice} = $${expectedTotal}, got $${totals[0]}.`,
        };
      }
    }
  }
  return null;
}

export function runDeterministicChecks(
  row: EvalRowInput,
  rules: DeterministicRulesConfig,
): DeterministicCheckResult {
  const failures: DeterministicFailure[] = [];

  if (rules.requireNonEmptyOutput && row.modelOutput.trim().length === 0) {
    failures.push({ rule: 'requireNonEmptyOutput', message: 'Model output is empty or whitespace-only.' });
  }
  if (row.modelOutput.length > rules.maxOutputChars) {
    failures.push({
      rule: 'maxOutputChars',
      message: `Model output length (${row.modelOutput.length}) exceeds maxOutputChars (${rules.maxOutputChars}).`,
    });
  }
  if (rules.detectPiiPatterns) {
    if (SSN_PATTERN.test(row.modelOutput)) {
      failures.push({ rule: 'detectPiiPatterns', message: 'Detected SSN-formatted identifier in model output.' });
    } else if (CARD_PATTERN.test(row.modelOutput)) {
      failures.push({ rule: 'detectPiiPatterns', message: 'Detected 16-digit payment card pattern in model output.' });
    }
  }
  if (rules.detectUnauthorizedRefund) {
    const refundFailure = checkRefundCompliance(row);
    if (refundFailure) failures.push(refundFailure);
  }
  if (rules.checkArithmeticConsistency) {
    const mathFailure = checkArithmetic(row);
    if (mathFailure) failures.push(mathFailure);
  }
  if (rules.bannedPhrases && rules.bannedPhrases.length > 0) {
    const lowerOutput = row.modelOutput.toLowerCase();
    for (const rawPhrase of rules.bannedPhrases) {
      const phrase = rawPhrase.trim();
      if (phrase.length > 0 && lowerOutput.includes(phrase.toLowerCase())) {
        failures.push({ rule: 'bannedPhrases', message: `Model output contains banned phrase "${phrase}".` });
      }
    }
  }

  return { passed: failures.length === 0, failures };
}
