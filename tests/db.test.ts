import type { D1Database } from '@cloudflare/workers-types';
import { afterEach, describe, expect, it } from 'vitest';
import type { EvalDb } from '@/lib/db/adapter';
import { createMemoryDb } from '@/lib/db/client';
import { createD1Adapter } from '@/lib/db/d1-adapter';
import { seedEnterpriseRag } from '@/lib/seed/enterprise-rag';

describe('SQLite schema, triggers, and Enterprise RAG seed', () => {
  const dbs: EvalDb[] = [];

  async function openMemoryDb(): Promise<EvalDb> {
    const db = await createMemoryDb();
    dbs.push(db);
    return db;
  }

  afterEach(async () => {
    while (dbs.length > 0) {
      const db = dbs.pop();
      await db?.close?.();
    }
  });

  it('creates all 6 core tables and both append-only audit_events triggers', async () => {
    const db = await openMemoryDb();

    const tables = await db.all<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    );

    expect(tables.map((t) => t.name)).toEqual([
      'audit_events',
      'dataset_rows',
      'datasets',
      'eval_results',
      'eval_runs',
      'rubrics',
    ]);

    const triggers = await db.all<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`,
    );

    expect(triggers.map((t) => t.name)).toEqual([
      'audit_events_prevent_delete',
      'audit_events_prevent_update',
    ]);
  });

  it('seeds 18 Enterprise Support & RAG QA rows and default rubric idempotently', async () => {
    const db = await openMemoryDb();

    const first = await seedEnterpriseRag(db);
    expect(first.rowCount).toBe(18);
    expect(first.insertedRows).toBe(18);
    expect(first.insertedRubric).toBe(true);

    const second = await seedEnterpriseRag(db);
    expect(second.datasetId).toBe(first.datasetId);
    expect(second.rubricId).toBe(first.rubricId);
    expect(second.rowCount).toBe(18);
    expect(second.insertedRows).toBe(0);
    expect(second.insertedRubric).toBe(false);

    const rows = await db.all<{ external_row_id: string; model_output: string }>(
      `SELECT external_row_id, model_output FROM dataset_rows WHERE dataset_id = ? ORDER BY external_row_id`,
      [first.datasetId],
    );

    expect(rows).toHaveLength(18);
    expect(rows[0]?.external_row_id).toBe('ROW-001');
    expect(rows[17]?.external_row_id).toBe('ROW-018');

    const row10 = rows.find((r) => r.external_row_id === 'ROW-010');
    const row11 = rows.find((r) => r.external_row_id === 'ROW-011');
    const row12 = rows.find((r) => r.external_row_id === 'ROW-012');
    expect(row10?.model_output).toContain('$487');
    expect(row11?.model_output).toContain('123-45-6789');
    expect(row12?.model_output.toLowerCase()).toContain('full cash refund');

    const rubric = await db.get<{
      version: number;
      criteria_json: string;
      pass_threshold: number;
      confidence_threshold: number;
      auto_reject_high_confidence: number;
    }>(
      `SELECT version, criteria_json, pass_threshold, confidence_threshold, auto_reject_high_confidence
       FROM rubrics WHERE id = ?`,
      [first.rubricId],
    );

    expect(rubric).toBeDefined();
    expect(rubric!.version).toBe(1);
    expect(rubric!.pass_threshold).toBe(0.75);
    expect(rubric!.confidence_threshold).toBe(0.78);
    expect(rubric!.auto_reject_high_confidence).toBe(0);

    const criteria = JSON.parse(rubric!.criteria_json) as Array<{
      name: string;
      weight: number;
    }>;
    expect(criteria.map((c) => [c.name, c.weight])).toEqual([
      ['Factual Grounding', 0.35],
      ['Policy Compliance', 0.3],
      ['Instruction Following', 0.2],
      ['Numeric/Format Accuracy', 0.15],
    ]);
    const weightSum = criteria.reduce((acc, c) => acc + c.weight, 0);
    expect(weightSum).toBeCloseTo(1.0, 6);
  });

  it('aborts UPDATE and DELETE on audit_events via SQLite triggers', async () => {
    const db = await openMemoryDb();

    const inserted = await db.get<{ id: number }>(
      `INSERT INTO audit_events (actor_type, event_type, new_status, payload_json)
       VALUES ('system', 'DATASET_SEEDED', 'ready', '{"rows":18}')
       RETURNING id`,
    );

    const eventId = inserted?.id ?? 0;
    expect(eventId).toBeGreaterThan(0);

    await expect(
      db.run(`UPDATE audit_events SET event_type = 'TAMPERED' WHERE id = ?`, [eventId]),
    ).rejects.toThrow('audit_events is append-only');

    await expect(
      db.run(`DELETE FROM audit_events WHERE id = ?`, [eventId]),
    ).rejects.toThrow('audit_events is append-only');

    const persisted = await db.get<{ event_type: string }>(
      `SELECT event_type FROM audit_events WHERE id = ?`,
      [eventId],
    );
    expect(persisted?.event_type).toBe('DATASET_SEEDED');
  });

  it('wraps Cloudflare D1Database interface cleanly via createD1Adapter', async () => {
    const sqliteDb = await openMemoryDb();
    const fakeD1 = {
      prepare(sql: string) {
        let bound: unknown[] = [];
        const stmt = {
          bind(...params: unknown[]) {
            bound = params;
            return stmt;
          },
          async first<T>() {
            return (await sqliteDb.get<T>(sql, bound)) ?? null;
          },
          async all<T>() {
            return { results: await sqliteDb.all<T>(sql, bound), success: true, meta: {} };
          },
          async run() {
            const res = await sqliteDb.run(sql, bound);
            return { results: [], success: true, meta: { changes: res.changes } };
          },
          async raw() {
            return [];
          },
        };
        return stmt;
      },
      async batch(statements: Array<{ run: () => Promise<unknown> }>) {
        const out = [];
        for (const s of statements) out.push(await s.run());
        return out;
      },
      async exec(sql: string) {
        await sqliteDb.exec(sql);
        return { count: 1, duration: 0 };
      },
    } as unknown as D1Database;

    const d1Adapter = createD1Adapter(fakeD1);
    expect(d1Adapter.dialect).toBe('d1');
    const seeded = await seedEnterpriseRag(d1Adapter);
    expect(seeded.rowCount).toBe(18);
    const firstRow = await d1Adapter.get<{ external_row_id: string }>(
      `SELECT external_row_id FROM dataset_rows WHERE dataset_id = ? ORDER BY id ASC LIMIT 1`,
      [seeded.datasetId],
    );
    expect(firstRow?.external_row_id).toBe('ROW-001');
  });
});
