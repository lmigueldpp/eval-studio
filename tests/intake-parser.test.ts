import { describe, expect, it } from 'vitest';
import {
  parseDatasetInput,
  type IntakeParseResult,
  type IntakeValidationError,
  type ParsedDatasetRow,
} from '@/lib/intake/parser';

describe('Strict CSV & JSONL dataset intake parser', () => {
  it('parses valid CSV including RFC-4180 quoted commas, escaped quotes, and embedded newlines', () => {
    const csv = [
      'external_row_id,input_text,context_text,model_output,reference_answer,metadata',
      'ROW-101,"What is ""Pro"" pricing, monthly?","Pro is $149/seat.\nNo hidden fees.","Pro costs $149 per seat, monthly.","$149/seat/month","{""tier"":""pro"",""region"":""us""}"',
      'ROW-102,Simple question,Policy states 30 days,Refund window is 30 days,,',
    ].join('\r\n');

    const result: IntakeParseResult = parseDatasetInput(csv, 'csv');
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const rows: ParsedDatasetRow[] = result.rows;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      external_row_id: 'ROW-101',
      input_text: 'What is "Pro" pricing, monthly?',
      context_text: 'Pro is $149/seat.\nNo hidden fees.',
      model_output: 'Pro costs $149 per seat, monthly.',
      reference_answer: '$149/seat/month',
      metadata: { tier: 'pro', region: 'us' },
    });
    expect(rows[1]).toEqual({
      external_row_id: 'ROW-102',
      input_text: 'Simple question',
      context_text: 'Policy states 30 days',
      model_output: 'Refund window is 30 days',
      reference_answer: undefined,
      metadata: undefined,
    });
  });

  it('parses valid JSONL with object metadata and optional reference_answer', () => {
    const jsonl = [
      JSON.stringify({
        external_row_id: 'ROW-201',
        input_text: 'Rate limit?',
        context_text: '1,200 req/min',
        model_output: '1,200 requests per minute.',
        reference_answer: '1,200 req/min',
        metadata: { category: 'api' },
      }),
      JSON.stringify({
        external_row_id: 'ROW-202',
        input_text: 'Audit retention?',
        context_text: '90 days retention',
        model_output: '90 days.',
      }),
    ].join('\n');

    const result = parseDatasetInput(jsonl, 'jsonl');
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]?.metadata).toEqual({ category: 'api' });
    expect(result.rows[1]?.reference_answer).toBeUndefined();
  });

  it('fails closed with exact row numbers when required CSV fields are missing or empty', () => {
    const csv = [
      'external_row_id,input_text,context_text,model_output',
      'ROW-1,Valid input,Valid context,Valid output',
      'ROW-2,Missing output,Valid context,   ',
      ',Missing id,Valid context,Valid output',
    ].join('\n');

    const result: IntakeParseResult = parseDatasetInput(csv, 'csv');
    expect(result.ok).toBe(false);
    if (result.ok) return;

    const errors: IntakeValidationError[] = result.errors;
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rowNumber: 2,
          field: 'model_output',
        }),
        expect.objectContaining({
          rowNumber: 3,
          field: 'external_row_id',
        }),
      ]),
    );
  });

  it('fails closed on missing required CSV headers without fabricating defaults', () => {
    const csv = [
      'external_row_id,input_text,model_output',
      'ROW-1,Question,Answer',
    ].join('\n');

    const result: IntakeParseResult = parseDatasetInput(csv, 'csv');
    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rowNumber: 0,
          field: 'context_text',
          message: 'Missing required CSV header "context_text"',
        }),
      ]),
    );
  });

  it('rejects unknown CSV headers', () => {
    const csv = [
      'external_row_id,input_text,context_text,model_output,unexpected_col',
      'ROW-1,Q1,C1,A1,extra',
    ].join('\n');

    const result = parseDatasetInput(csv, 'csv');
    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rowNumber: 0,
          field: 'unexpected_col',
          message: 'Unknown CSV header "unexpected_col"',
        }),
      ]),
    );
  });

  it('reports exact line number on malformed JSONL', () => {
    const jsonl = [
      JSON.stringify({
        external_row_id: 'ROW-1',
        input_text: 'Q1',
        context_text: 'C1',
        model_output: 'A1',
      }),
      '{"external_row_id": "ROW-2", bad json}',
    ].join('\n');

    const result = parseDatasetInput(jsonl, 'jsonl');
    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.rowNumber).toBe(2);
    expect(result.errors[0]?.message).toContain('Malformed JSONL on line 2');
  });

  it('rejects invalid metadata JSON in CSV and non-object or string metadata in JSONL', () => {
    const badCsv = [
      'external_row_id,input_text,context_text,model_output,metadata',
      'ROW-1,Q1,C1,A1,"{not-json}"',
    ].join('\n');

    const csvRes = parseDatasetInput(badCsv, 'csv');
    expect(csvRes.ok).toBe(false);
    if (!csvRes.ok) {
      expect(csvRes.errors[0]).toMatchObject({
        rowNumber: 1,
        field: 'metadata',
        message: 'Invalid metadata JSON',
      });
    }

    const badJsonlArray = JSON.stringify({
      external_row_id: 'ROW-1',
      input_text: 'Q1',
      context_text: 'C1',
      model_output: 'A1',
      metadata: ['not', 'an', 'object'],
    });
    const jsonlArrayRes = parseDatasetInput(badJsonlArray, 'jsonl');
    expect(jsonlArrayRes.ok).toBe(false);
    if (!jsonlArrayRes.ok) {
      expect(jsonlArrayRes.errors[0]).toMatchObject({
        rowNumber: 1,
        field: 'metadata',
      });
    }

    const badJsonlString = JSON.stringify({
      external_row_id: 'ROW-1',
      input_text: 'Q1',
      context_text: 'C1',
      model_output: 'A1',
      metadata: '{"tier":"pro"}',
    });
    const jsonlStringRes = parseDatasetInput(badJsonlString, 'jsonl');
    expect(jsonlStringRes.ok).toBe(false);
    if (!jsonlStringRes.ok) {
      expect(jsonlStringRes.errors[0]).toMatchObject({
        rowNumber: 1,
        field: 'metadata',
        message: 'metadata must be a plain JSON object',
      });
    }
  });

  it('rejects duplicate external_row_id values in both CSV and JSONL with explicit row numbers', () => {
    const csv = [
      'external_row_id,input_text,context_text,model_output',
      'ROW-DUP,Q1,C1,A1',
      'ROW-DUP,Q2,C2,A2',
    ].join('\n');

    const csvRes = parseDatasetInput(csv, 'csv');
    expect(csvRes.ok).toBe(false);
    if (!csvRes.ok) {
      expect(csvRes.errors).toEqual([
        expect.objectContaining({
          rowNumber: 2,
          field: 'external_row_id',
          message: 'Duplicate external_row_id "ROW-DUP" (first seen at row 1)',
        }),
      ]);
    }

    const jsonl = [
      JSON.stringify({
        external_row_id: 'ROW-DUP',
        input_text: 'Q1',
        context_text: 'C1',
        model_output: 'A1',
      }),
      JSON.stringify({
        external_row_id: 'ROW-DUP',
        input_text: 'Q2',
        context_text: 'C2',
        model_output: 'A2',
      }),
    ].join('\n');

    const jsonlRes = parseDatasetInput(jsonl, 'jsonl');
    expect(jsonlRes.ok).toBe(false);
    if (!jsonlRes.ok) {
      expect(jsonlRes.errors).toEqual([
        expect.objectContaining({
          rowNumber: 2,
          field: 'external_row_id',
          message: 'Duplicate external_row_id "ROW-DUP" (first seen at row 1)',
        }),
      ]);
    }
  });

  it('rejects empty files in both formats', () => {
    expect(parseDatasetInput('   \n  ', 'csv').ok).toBe(false);
    expect(parseDatasetInput('   \n  ', 'jsonl').ok).toBe(false);
  });
});
