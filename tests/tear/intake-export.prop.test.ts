import { describe, expect } from 'vitest';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/vitest';
import { createMemoryDb } from '@/lib/db/client';
import { parseDatasetInput } from '@/lib/intake/parser';
import { exportGoldDataset } from '@/lib/studio/exports';

const utf8ChunkGen = gen.constantFrom(
  'hello',
  'a,b',
  'say "hi"',
  'line1\nline2',
  'win\r\nline',
  'café naïve 🚀',
  '=1+1',
  '+cmd',
  '-2+3',
  '@SUM(A1)',
  '\tleading-tab',
);

const nonEmptyTextGen = gen
  .array(utf8ChunkGen, { minLength: 1, maxLength: 3 })
  .map((parts) => parts.join(' ').trim() || 'fallback');

const formulaPrefixGen = gen.constantFrom('=', '+', '-', '@', '\t', '\r');

function parseCsvRowsSimple(csvText: string): string[][] {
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

describe('intake parser and gold export invariants (PBT)', () => {
  propTest(
    'parseDatasetInput handles UTF-8 strings, quotes, commas, newlines, CRLF, and BOM',
    property(
      gen.array(
        gen.record({
          suffix: gen.int(1, 50),
          input: nonEmptyTextGen,
          context: nonEmptyTextGen,
          output: nonEmptyTextGen,
          ref: gen.option(nonEmptyTextGen),
        }),
        { minLength: 1, maxLength: 4 },
      ),
      gen.bool(),
      gen.constantFrom('csv' as const, 'jsonl' as const),
      (rawRows, withBom, format, cx) => {
        cx.collect(`${format}:${withBom ? 'bom' : 'nobom'}`);
        const rows = rawRows.map((r, idx) => ({
          external_row_id: `ROW-${idx}-${r.suffix}`,
          input_text: r.input,
          context_text: r.context,
          model_output: r.output,
          ...(r.ref !== null ? { reference_answer: r.ref } : {}),
        }));

        const esc = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
        const body =
          format === 'csv'
            ? [
                'external_row_id,input_text,context_text,model_output,reference_answer',
                ...rows.map((r) =>
                  [
                    r.external_row_id,
                    r.input_text,
                    r.context_text,
                    r.model_output,
                    r.reference_answer ?? '',
                  ]
                    .map(esc)
                    .join(','),
                ),
              ].join('\r\n')
            : rows.map((r) => JSON.stringify(r)).join('\n');

        const payload = withBom ? `\uFEFF${body}` : body;
        const parsed = parseDatasetInput(payload, format);

        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.rows).toHaveLength(rows.length);
        for (let i = 0; i < rows.length; i++) {
          expect(parsed.rows[i]?.external_row_id).toBe(rows[i]!.external_row_id);
          expect(parsed.rows[i]?.input_text).toBe(rows[i]!.input_text);
          expect(parsed.rows[i]?.context_text).toBe(rows[i]!.context_text);
          expect(parsed.rows[i]?.model_output).toBe(rows[i]!.model_output);
          expect(parsed.rows[i]?.reference_answer).toBe(rows[i]!.reference_answer);
        }
      },
    ),
  );

  propTest(
    'duplicate external_row_id is always rejected in both CSV and JSONL',
    property(
      gen.constantFrom('ROW-DUP', 'ROW-X', 'id,1'),
      nonEmptyTextGen,
      nonEmptyTextGen,
      gen.constantFrom('csv' as const, 'jsonl' as const),
      (dupId, t1, t2, format, cx) => {
        cx.collect(format);
        const esc = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
        const content =
          format === 'csv'
            ? [
                'external_row_id,input_text,context_text,model_output',
                [dupId, t1, t2, t1].map(esc).join(','),
                [dupId, t2, t1, t2].map(esc).join(','),
              ].join('\n')
            : [
                JSON.stringify({ external_row_id: dupId, input_text: t1, context_text: t2, model_output: t1 }),
                JSON.stringify({ external_row_id: dupId, input_text: t2, context_text: t1, model_output: t2 }),
              ].join('\n');

        const parsed = parseDatasetInput(content, format);
        expect(parsed.ok).toBe(false);
        if (!parsed.ok) {
          expect(parsed.errors.some((e) => e.field === 'external_row_id')).toBe(true);
        }
      },
    )
      .cover('csv', 20)
      .cover('jsonl', 20),
  );

  propTest(
    'gold JSONL export must be cleanly re-importable by parseDatasetInput including null reference_answer',
    property(
      gen.array(
        gen.record({
          idNum: gen.int(1, 20),
          input: nonEmptyTextGen,
          context: nonEmptyTextGen,
          output: nonEmptyTextGen,
          goldAnswer: gen.option(nonEmptyTextGen),
          referenceAnswer: gen.option(nonEmptyTextGen),
        }),
        { minLength: 1, maxLength: 3 },
      ),
      async (rows, cx) => {
        cx.collect(rows.some((r) => r.referenceAnswer === null) ? 'has-null-ref' : 'all-with-ref');
        const db = await createMemoryDb();
        try {
          const dsRes = await db.get<{ id: number }>(
            `INSERT INTO datasets (name, description, source_type, row_count) VALUES ('pbt', '', 'jsonl', ?) RETURNING id`,
            [rows.length],
          );
          const datasetId = dsRes!.id;
          await db.batch(
            rows.map((r, idx) => ({
              sql: `INSERT INTO dataset_rows (dataset_id, external_row_id, input_text, context_text, model_output, reference_answer, metadata_json, is_gold, gold_answer)
                    VALUES (?, ?, ?, ?, ?, ?, NULL, 1, ?)`,
              params: [
                datasetId,
                `GOLD-${idx}-${r.idNum}`,
                r.input,
                r.context,
                r.output,
                r.referenceAnswer,
                r.goldAnswer,
              ],
            })),
          );

          const exportedJsonl = await exportGoldDataset(db, { format: 'jsonl', datasetId });
          const reparsed = parseDatasetInput(exportedJsonl, 'jsonl');

          expect(reparsed.ok).toBe(true);
          if (reparsed.ok) {
            expect(reparsed.rows).toHaveLength(rows.length);
          }
        } finally {
          await db.close?.();
        }
      },
    ).example([[{ idNum: 1, input: 'hello', context: 'hello', output: 'hello', goldAnswer: null, referenceAnswer: null }]]),
  );

  propTest(
    'gold CSV export neutralizes leading spreadsheet formula characters (=, +, -, @, tab, CR)',
    property(
      formulaPrefixGen,
      gen.constantFrom('1+1', 'HYPERLINK("http://x")', 'SUM(A1:A2)', 'cmd'),
      gen.constantFrom('input_text', 'context_text', 'gold_answer', 'reference_answer'),
      async (prefix, payload, targetField, cx) => {
        cx.collect(prefix === '\t' ? 'tab' : prefix === '\r' ? 'cr' : prefix);
        const formulaValue = `${prefix}${payload}`;
        const db = await createMemoryDb();
        try {
          const dsRes = await db.get<{ id: number }>(
            `INSERT INTO datasets (name, description, source_type, row_count) VALUES ('pbt-csv', '', 'csv', 1) RETURNING id`,
          );
          const datasetId = dsRes!.id;
          await db.run(
            `INSERT INTO dataset_rows (dataset_id, external_row_id, input_text, context_text, model_output, reference_answer, metadata_json, is_gold, gold_answer)
             VALUES (?, ?, ?, ?, ?, ?, NULL, 1, ?)`,
            [
              datasetId,
              'CSV-1',
              targetField === 'input_text' ? formulaValue : 'Safe input',
              targetField === 'context_text' ? formulaValue : 'Safe context',
              'Safe output',
              targetField === 'reference_answer' ? formulaValue : 'Safe ref',
              targetField === 'gold_answer' ? formulaValue : 'Safe gold',
            ],
          );

          const csv = await exportGoldDataset(db, { format: 'csv', datasetId });
          const parsedRows = parseCsvRowsSimple(csv);
          expect(parsedRows.length).toBeGreaterThanOrEqual(2);

          const dataRow = parsedRows[1]!;
          for (const cell of dataRow) {
            expect(/^[=+\-@\t\r]/.test(cell)).toBe(false);
          }
        } finally {
          await db.close?.();
        }
      },
    ).example(['=', '1+1', 'input_text']),
  );
});
