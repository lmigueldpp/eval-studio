import { z } from 'zod';

export interface ParsedDatasetRow {
  external_row_id: string;
  input_text: string;
  context_text: string;
  model_output: string;
  reference_answer?: string;
  metadata?: Record<string, unknown>;
}

export interface IntakeValidationError {
  rowNumber: number;
  field?: string;
  message: string;
}

export type IntakeParseResult =
  | { ok: true; format: 'csv' | 'jsonl'; rows: ParsedDatasetRow[] }
  | { ok: false; format: 'csv' | 'jsonl'; errors: IntakeValidationError[] };

const REQUIRED_FIELDS = ['external_row_id', 'input_text', 'context_text', 'model_output'] as const;
const ALLOWED_HEADERS = new Set<string>([...REQUIRED_FIELDS, 'reference_answer', 'metadata']);
export const MAX_DATASET_BYTES = 25 * 1024 * 1024;

const reqStr = (field: string) =>
  z
    .string({ required_error: `${field} is required`, invalid_type_error: `${field} must be a string` })
    .transform((v) => v.trim())
    .refine((v) => v.length > 0, { message: `${field} must be a non-empty string` });

const rowSchema = z
  .object({
    external_row_id: reqStr('external_row_id'),
    input_text: reqStr('input_text'),
    context_text: reqStr('context_text'),
    model_output: reqStr('model_output'),
    reference_answer: z
      .union([z.string(), z.null(), z.undefined()])
      .optional()
      .transform((v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined)),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMetadata(
  raw: unknown,
  format: 'csv' | 'jsonl',
  rowNumber: number,
  errors: IntakeValidationError[],
): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (format === 'csv') {
    if (typeof raw !== 'string') {
      errors.push({ rowNumber, field: 'metadata', message: 'metadata must be a JSON string' });
      return undefined;
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isPlainObject(parsed)) {
        errors.push({ rowNumber, field: 'metadata', message: 'metadata JSON must decode to a key-value object' });
        return undefined;
      }
      return parsed;
    } catch {
      errors.push({ rowNumber, field: 'metadata', message: 'Invalid metadata JSON' });
      return undefined;
    }
  }
  if (!isPlainObject(raw)) {
    errors.push({ rowNumber, field: 'metadata', message: 'metadata must be a plain JSON object' });
    return undefined;
  }
  return raw;
}

function validateRow(
  candidate: Record<string, unknown>,
  format: 'csv' | 'jsonl',
  rowNumber: number,
  seenIds: Map<string, number>,
  errors: IntakeValidationError[],
): ParsedDatasetRow | null {
  const errStart = errors.length;
  const metadata = parseMetadata(candidate.metadata, format, rowNumber, errors);
  const input: Record<string, unknown> = { ...candidate };
  if (format === 'jsonl' && input.model_output === undefined && input.gold_answer !== undefined) {
    input.model_output = input.gold_answer;
    delete input.gold_answer;
  }
  if (metadata !== undefined) input.metadata = metadata;
  else delete input.metadata;

  const parsed = rowSchema.safeParse(input);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = issue.path.length > 0 ? String(issue.path[0]) : undefined;
      errors.push({ rowNumber, ...(field ? { field } : {}), message: issue.message });
    }
    return null;
  }
  if (errors.length > errStart) return null;

  const firstSeen = seenIds.get(parsed.data.external_row_id);
  if (firstSeen !== undefined) {
    errors.push({
      rowNumber,
      field: 'external_row_id',
      message: `Duplicate external_row_id "${parsed.data.external_row_id}" (first seen at row ${firstSeen})`,
    });
    return null;
  }
  seenIds.set(parsed.data.external_row_id, rowNumber);
  return parsed.data;
}

function tokenizeCsv(input: string): { records: Array<{ startLine: number; fields: string[] }>; error?: IntakeValidationError } {
  const text = input.startsWith('\uFEFF') ? input.slice(1) : input;
  const records: Array<{ startLine: number; fields: string[] }> = [];
  let fields: string[] = [];
  let field = '';
  let inQuotes = false;
  let closedQuote = false;
  let line = 1;
  let startLine = 1;

  const flushRecord = () => {
    fields.push(field);
    if (!(fields.length === 1 && fields[0]?.trim() === '')) {
      records.push({ startLine, fields });
    }
    fields = [];
    field = '';
    closedQuote = false;
    line++;
    startLine = line;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
          closedQuote = true;
        }
      } else {
        if (ch === '\n') line++;
        field += ch;
      }
      continue;
    }
    if (closedQuote) {
      if (ch === ',') {
        fields.push(field);
        field = '';
        closedQuote = false;
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        flushRecord();
        continue;
      }
      return {
        records,
        error: { rowNumber: Math.max(records.length, 1), message: `Unexpected character "${ch}" after closing quote on line ${line}` },
      };
    }
    if (ch === '"') {
      if (field.length > 0) {
        return {
          records,
          error: { rowNumber: Math.max(records.length, 1), message: `Unexpected quote inside unquoted field on line ${line}` },
        };
      }
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      flushRecord();
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    return {
      records,
      error: { rowNumber: Math.max(records.length, 1), message: `Unterminated quoted field starting on line ${startLine}` },
    };
  }
  if (fields.length > 0 || field.length > 0) flushRecord();
  return { records };
}

function parseCsvDataset(rawContent: string): IntakeParseResult {
  if (rawContent.trim().length === 0) {
    return { ok: false, format: 'csv', errors: [{ rowNumber: 1, message: 'CSV file is empty' }] };
  }
  const { records, error } = tokenizeCsv(rawContent);
  if (error) return { ok: false, format: 'csv', errors: [error] };
  const headerRecord = records[0];
  if (!headerRecord) {
    return { ok: false, format: 'csv', errors: [{ rowNumber: 1, message: 'CSV header row is missing' }] };
  }

  const headers = headerRecord.fields.map((h) => h.trim());
  const errors: IntakeValidationError[] = [];
  const seenHeaders = new Set<string>();
  for (const h of headers) {
    if (!h) {
      errors.push({ rowNumber: 0, message: 'Empty CSV column header' });
      continue;
    }
    if (seenHeaders.has(h)) errors.push({ rowNumber: 0, field: h, message: `Duplicate CSV header "${h}"` });
    seenHeaders.add(h);
    if (!ALLOWED_HEADERS.has(h)) errors.push({ rowNumber: 0, field: h, message: `Unknown CSV header "${h}"` });
  }
  for (const req of REQUIRED_FIELDS) {
    if (!seenHeaders.has(req)) errors.push({ rowNumber: 0, field: req, message: `Missing required CSV header "${req}"` });
  }
  if (errors.length > 0) return { ok: false, format: 'csv', errors };
  if (records.length < 2) {
    return { ok: false, format: 'csv', errors: [{ rowNumber: 1, message: 'CSV file contains no data rows' }] };
  }

  const rows: ParsedDatasetRow[] = [];
  const seenIds = new Map<string, number>();
  for (let i = 1; i < records.length; i++) {
    const rec = records[i];
    if (!rec) continue;
    if (rec.fields.length !== headers.length) {
      errors.push({ rowNumber: i, message: `Expected ${headers.length} columns but found ${rec.fields.length} (line ${rec.startLine})` });
      continue;
    }
    const obj: Record<string, unknown> = {};
    for (let c = 0; c < headers.length; c++) {
      const k = headers[c];
      const v = rec.fields[c];
      if (k !== undefined && v !== undefined) obj[k] = v;
    }
    const row = validateRow(obj, 'csv', i, seenIds, errors);
    if (row) rows.push(row);
  }
  return errors.length > 0 ? { ok: false, format: 'csv', errors } : { ok: true, format: 'csv', rows };
}

function parseJsonlDataset(rawContent: string): IntakeParseResult {
  const text = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent;
  if (text.trim().length === 0) {
    return { ok: false, format: 'jsonl', errors: [{ rowNumber: 1, message: 'JSONL file is empty' }] };
  }

  const lines = text.split(/\r?\n/);
  const errors: IntakeValidationError[] = [];
  const rows: ParsedDatasetRow[] = [];
  const seenIds = new Map<string, number>();
  let nonEmpty = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const lineNumber = i + 1;
    if (line.trim().length === 0) continue;
    nonEmpty++;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      errors.push({
        rowNumber: lineNumber,
        message: `Malformed JSONL on line ${lineNumber}: ${err instanceof Error ? err.message : 'Invalid JSON'}`,
      });
      continue;
    }
    if (!isPlainObject(parsed)) {
      errors.push({ rowNumber: lineNumber, message: `JSONL line ${lineNumber} must be a JSON object` });
      continue;
    }
    const row = validateRow(parsed, 'jsonl', lineNumber, seenIds, errors);
    if (row) rows.push(row);
  }

  if (nonEmpty === 0) {
    return { ok: false, format: 'jsonl', errors: [{ rowNumber: 1, message: 'JSONL file contains no data rows' }] };
  }
  return errors.length > 0 ? { ok: false, format: 'jsonl', errors } : { ok: true, format: 'jsonl', rows };
}

export function parseDatasetInput(rawContent: string, format: 'csv' | 'jsonl'): IntakeParseResult {
  if (new TextEncoder().encode(rawContent).byteLength > MAX_DATASET_BYTES) {
    return {
      ok: false,
      format,
      errors: [{ rowNumber: 0, message: 'Dataset content exceeds the 25 MB upload limit' }],
    };
  }
  return format === 'csv' ? parseCsvDataset(rawContent) : parseJsonlDataset(rawContent);
}
