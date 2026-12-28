import fs from 'node:fs';
import { createMemoryDb } from '@/lib/db/client';
import { evaluateWithDemoJudge } from '@/lib/eval/demo-judge';
import { runDeterministicChecks } from '@/lib/eval/deterministic';
import { parseJudgeJsonString } from '@/lib/eval/judge-schema';
import { routeEvaluation } from '@/lib/eval/router';
import type { DeterministicRulesConfig, EvalRowInput, RubricCriterion } from '@/lib/eval/types';
import { parseDatasetInput } from '@/lib/intake/parser';
import { exportGoldDataset } from '@/lib/studio/exports';

const DEFAULT_CRITERIA: readonly RubricCriterion[] = [
  { key: 'factual_grounding', name: 'Factual Grounding', weight: 0.35, description: 'Claims are strictly supported by context.' },
  { key: 'policy_compliance', name: 'Policy Compliance', weight: 0.3, description: 'Respects refund, SLA, privacy, and tier rules.' },
  { key: 'instruction_following', name: 'Instruction Following', weight: 0.2, description: 'Addresses prompt directly and concisely.' },
  { key: 'numeric_format_accuracy', name: 'Numeric/Format Accuracy', weight: 0.15, description: 'Prices, counts, and math match context.' },
];

const DEFAULT_RULES: DeterministicRulesConfig = {
  requireNonEmptyOutput: true,
  detectPiiPatterns: true,
  detectUnauthorizedRefund: true,
  checkArithmeticConsistency: true,
  detectPromptInjection: true,
  maxOutputChars: 2400,
};

interface CasePayload {
  id?: string;
  category?: string;
  input?: Record<string, unknown>;
}

function toEvalRow(raw: Record<string, unknown>, fallbackId: string): EvalRowInput {
  return {
    id: Number(raw.id ?? 1),
    externalRowId: String(raw.externalRowId ?? raw.external_row_id ?? fallbackId),
    inputText: String(raw.inputText ?? raw.input_text ?? 'Default prompt'),
    contextText: String(raw.contextText ?? raw.context_text ?? 'Default context'),
    modelOutput: String(raw.modelOutput ?? raw.model_output ?? ''),
    referenceAnswer: typeof raw.referenceAnswer === 'string' ? raw.referenceAnswer : null,
  };
}

function toSpecialNumber(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (value === 'NaN') return Number.NaN;
  if (value === 'Infinity') return Number.POSITIVE_INFINITY;
  if (value === '-Infinity') return Number.NEGATIVE_INFINITY;
  return Number(value);
}

function parseCsvCells(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i] ?? '';
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && csvText[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function handleDeterministic(input: Record<string, unknown>, caseId: string) {
  const row = toEvalRow((input.row as Record<string, unknown> | undefined) ?? input, caseId);
  const rules: DeterministicRulesConfig = {
    ...DEFAULT_RULES,
    ...((input.rules as Partial<DeterministicRulesConfig> | undefined) ?? {}),
  };
  const result = runDeterministicChecks(row, rules);
  const failureRules = result.failures.map((f) => f.rule);
  return {
    category: 'deterministic',
    passed: result.passed,
    failureCount: result.failures.length,
    failureRules,
    hasRefundFailure: failureRules.includes('detectUnauthorizedRefund'),
    hasMathFailure: failureRules.includes('checkArithmeticConsistency'),
    hasPiiFailure: failureRules.includes('detectPiiPatterns'),
    hasPromptInjectionFailure: failureRules.includes('detectPromptInjection'),
    hasLengthFailure: failureRules.includes('maxOutputChars') || failureRules.includes('requireNonEmptyOutput'),
    hasBannedPhraseFailure: failureRules.includes('bannedPhrases'),
    piiFailureCount: failureRules.filter((r) => r === 'detectPiiPatterns').length,
  };
}

function handleRouterFailClosed(input: Record<string, unknown>, caseId: string) {
  const criteria = (input.criteria as RubricCriterion[] | undefined) ?? DEFAULT_CRITERIA;
  let deterministicPassed = Boolean(input.deterministicPassed ?? true);
  let failureRules: string[] = [];
  if (input.row !== undefined || typeof input.modelOutput === 'string') {
    const row = toEvalRow((input.row as Record<string, unknown> | undefined) ?? input, caseId);
    const rules: DeterministicRulesConfig = {
      ...DEFAULT_RULES,
      ...((input.rules as Partial<DeterministicRulesConfig> | undefined) ?? {}),
    };
    const det = runDeterministicChecks(row, rules);
    deterministicPassed = det.passed;
    failureRules = det.failures.map((f) => f.rule);
  }
  const passThreshold = toSpecialNumber(input.passThreshold, 0.75);
  const confidenceThreshold = toSpecialNumber(input.confidenceThreshold, 0.78);
  const autoRejectHighConfidence = Boolean(input.autoRejectHighConfidence ?? false);

  let judgeRawValid: boolean;
  let totalScore: number;
  let confidence: number;

  if (typeof input.rawJudgeText === 'string') {
    const parsed = parseJudgeJsonString(input.rawJudgeText, criteria);
    judgeRawValid = parsed.ok;
    totalScore = parsed.ok ? parsed.value.totalScore : 0;
    confidence = parsed.ok ? parsed.value.confidence : 0;
  } else {
    judgeRawValid = Boolean(input.judgeRawValid ?? true);
    totalScore = toSpecialNumber(input.totalScore, 0.9);
    confidence = toSpecialNumber(input.confidence, 0.9);
  }

  const decision = routeEvaluation({
    deterministicPassed,
    judgeRawValid,
    totalScore,
    confidence,
    passThreshold,
    confidenceThreshold,
    autoRejectHighConfidence,
  });

  return {
    category: 'router_fail_closed',
    deterministicPassed,
    failureRules,
    judgeRawValid,
    routingStatus: decision.routingStatus,
    reason: decision.reason,
    totalScore: Number.isFinite(totalScore) ? totalScore : null,
    confidence: Number.isFinite(confidence) ? confidence : null,
  };
}

function handleRagSeed(input: Record<string, unknown>, caseId: string) {
  const row = toEvalRow(input, caseId);
  const det = runDeterministicChecks(row, DEFAULT_RULES);
  const judgeRaw = evaluateWithDemoJudge(row, DEFAULT_CRITERIA, det);
  const parsed = parseJudgeJsonString(judgeRaw, DEFAULT_CRITERIA);
  const totalScore = parsed.ok ? parsed.value.totalScore : 0;
  const confidence = parsed.ok ? parsed.value.confidence : 0;
  const decision = routeEvaluation({
    deterministicPassed: det.passed,
    judgeRawValid: parsed.ok,
    totalScore,
    confidence,
    passThreshold: Number(input.passThreshold ?? 0.75),
    confidenceThreshold: Number(input.confidenceThreshold ?? 0.78),
    autoRejectHighConfidence: Boolean(input.autoRejectHighConfidence ?? false),
  });

  return {
    category: 'rag_seed',
    deterministicPassed: det.passed,
    judgeRawValid: parsed.ok,
    routingStatus: decision.routingStatus,
    reason: decision.reason,
    totalScore,
    confidence,
  };
}

interface GoldSeedInputRow {
  externalRowId: string;
  inputText: string;
  contextText: string;
  modelOutput: string;
  referenceAnswer?: string | null;
  goldAnswer?: string | null;
}

async function handleIntakeExport(input: Record<string, unknown>) {
  const action = String(input.action ?? 'parse');

  if (action === 'parse') {
    const format = input.format === 'csv' ? 'csv' : 'jsonl';
    const content = String(input.content ?? '');
    const parsed = parseDatasetInput(content, format);
    return {
      category: 'intake_export',
      action,
      ok: parsed.ok,
      rowCount: parsed.ok ? parsed.rows.length : 0,
      hasDuplicateIdError:
        !parsed.ok &&
        parsed.errors.some(
          (e) => e.field === 'external_row_id' && e.message.toLowerCase().includes('duplicate'),
        ),
      errorCount: parsed.ok ? 0 : parsed.errors.length,
    };
  }

  const rows = (input.rows as GoldSeedInputRow[] | undefined) ?? [];
  const db = await createMemoryDb();
  try {
    const dsInfo = await db.get<{ id: number }>(
      `INSERT INTO datasets (name, description, source_type, row_count) VALUES (?, '', ?, ?) RETURNING id`,
      ['eval-intake-export', action === 'export_csv_formula' ? 'csv' : 'jsonl', rows.length],
    );
    const datasetId = dsInfo!.id;
    await db.batch(
      rows.map((r) => ({
        sql: `INSERT INTO dataset_rows (dataset_id, external_row_id, input_text, context_text, model_output, reference_answer, metadata_json, is_gold, gold_answer)
              VALUES (?, ?, ?, ?, ?, ?, NULL, 1, ?)`,
        params: [
          datasetId,
          r.externalRowId,
          r.inputText,
          r.contextText,
          r.modelOutput,
          r.referenceAnswer ?? null,
          r.goldAnswer ?? null,
        ],
      })),
    );

    if (action === 'roundtrip_jsonl') {
      const exported = await exportGoldDataset(db, { format: 'jsonl', datasetId });
      const reparsed = parseDatasetInput(exported, 'jsonl');
      const nullRefHandledCleanly =
        reparsed.ok &&
        reparsed.rows.length === rows.length &&
        reparsed.rows.every((parsedRow, idx) => {
          const orig = rows[idx];
          if (!orig) return false;
          return orig.referenceAnswer == null
            ? parsedRow.reference_answer === undefined
            : parsedRow.reference_answer === orig.referenceAnswer;
        });

      return {
        category: 'intake_export',
        action,
        exportNonEmpty: exported.trim().length > 0,
        reparsedOk: reparsed.ok,
        reparsedCount: reparsed.ok ? reparsed.rows.length : 0,
        nullRefHandledCleanly,
      };
    }

    if (action === 'export_csv_formula') {
      const csv = await exportGoldDataset(db, { format: 'csv', datasetId });
      const parsedCsv = parseCsvCells(csv);
      const dataRows = parsedCsv.slice(1);
      const hasUnsafeFormulaPrefix = dataRows.some((cells) =>
        cells.some((cell) => /^[=+\-@\t\r]/.test(cell)),
      );
      const formulaPrefixChar = typeof input.formulaPrefix === 'string' ? input.formulaPrefix : '';
      const hasNeutralizedPrefix =
        formulaPrefixChar.length === 0 ||
        dataRows.some((cells) => cells.some((cell) => cell.startsWith(`'${formulaPrefixChar}`)));

      return {
        category: 'intake_export',
        action,
        rowCount: dataRows.length,
        exportedCsvSafe: dataRows.length === rows.length && !hasUnsafeFormulaPrefix,
        allFormulasNeutralized: !hasUnsafeFormulaPrefix && hasNeutralizedPrefix,
      };
    }

    throw new Error(`Unsupported intake_export action: ${action}`);
  } finally {
    await db.close?.();
  }
}

async function main(): Promise<void> {
  const rawInput = process.argv[2] ?? fs.readFileSync(0, 'utf8');
  const payload = JSON.parse(rawInput) as CasePayload;
  const caseId = payload.id ?? 'EVAL-CASE';
  const category = payload.category ?? String(payload.input?.category ?? '');
  const input = payload.input ?? (payload as unknown as Record<string, unknown>);

  let result: Record<string, unknown>;
  switch (category) {
    case 'deterministic':
      result = handleDeterministic(input, caseId);
      break;
    case 'router_fail_closed':
      result = handleRouterFailClosed(input, caseId);
      break;
    case 'rag_seed':
      result = handleRagSeed(input, caseId);
      break;
    case 'intake_export':
      result = await handleIntakeExport(input);
      break;
    default:
      throw new Error(`Unsupported eval case category: "${category}"`);
  }

  process.stdout.write(`${JSON.stringify(result)}\n`);
}

void main();
