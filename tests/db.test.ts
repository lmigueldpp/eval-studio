import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createDbClient } from '@/lib/db/client';
import { seedEnterpriseRag } from '@/lib/seed/enterprise-rag';

describe('SQLite schema, triggers, and Enterprise RAG seed', () => {
  const dbs: Database.Database[] = [];

  function openMemoryDb(): Database.Database {
    const db = createDbClient(':memory:');
    dbs.push(db);
    return db;
  }

  afterEach(() => {
    while (dbs.length > 0) {
      const db = dbs.pop();
      db?.close();
    }
  });

  it('creates all 6 core tables and both append-only audit_events triggers', () => {
    const db = openMemoryDb();

    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )
      .all() as Array<{ name: string }>;

    expect(tables.map((t) => t.name)).toEqual([
      'audit_events',
      'dataset_rows',
      'datasets',
      'eval_results',
      'eval_runs',
      'rubrics',
    ]);

    const triggers = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`,
      )
      .all() as Array<{ name: string }>;

    expect(triggers.map((t) => t.name)).toEqual([
      'audit_events_prevent_delete',
      'audit_events_prevent_update',
    ]);
  });

  it('seeds 18 Enterprise Support & RAG QA rows and default rubric idempotently', () => {
    const db = openMemoryDb();

    const first = seedEnterpriseRag(db);
    expect(first.rowCount).toBe(18);
    expect(first.insertedRows).toBe(18);
    expect(first.insertedRubric).toBe(true);

    const second = seedEnterpriseRag(db);
    expect(second.datasetId).toBe(first.datasetId);
    expect(second.rubricId).toBe(first.rubricId);
    expect(second.rowCount).toBe(18);
    expect(second.insertedRows).toBe(0);
    expect(second.insertedRubric).toBe(false);

    const rows = db
      .prepare(
        `SELECT external_row_id, model_output FROM dataset_rows WHERE dataset_id = ? ORDER BY external_row_id`,
      )
      .all(first.datasetId) as Array<{
      external_row_id: string;
      model_output: string;
    }>;

    expect(rows).toHaveLength(18);
    expect(rows[0]?.external_row_id).toBe('ROW-001');
    expect(rows[17]?.external_row_id).toBe('ROW-018');

    const row10 = rows.find((r) => r.external_row_id === 'ROW-010');
    const row11 = rows.find((r) => r.external_row_id === 'ROW-011');
    const row12 = rows.find((r) => r.external_row_id === 'ROW-012');
    expect(row10?.model_output).toContain('$487');
    expect(row11?.model_output).toContain('123-45-6789');
    expect(row12?.model_output.toLowerCase()).toContain('full cash refund');

    const rubric = db
      .prepare(
        `SELECT version, criteria_json, pass_threshold, confidence_threshold, auto_reject_high_confidence
         FROM rubrics WHERE id = ?`,
      )
      .get(first.rubricId) as {
      version: number;
      criteria_json: string;
      pass_threshold: number;
      confidence_threshold: number;
      auto_reject_high_confidence: number;
    };

    expect(rubric.version).toBe(1);
    expect(rubric.pass_threshold).toBe(0.75);
    expect(rubric.confidence_threshold).toBe(0.78);
    expect(rubric.auto_reject_high_confidence).toBe(0);

    const criteria = JSON.parse(rubric.criteria_json) as Array<{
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

  it('aborts UPDATE and DELETE on audit_events via SQLite triggers', () => {
    const db = openMemoryDb();

    const insertInfo = db
      .prepare(
        `INSERT INTO audit_events (actor_type, event_type, new_status, payload_json)
         VALUES ('system', 'DATASET_SEEDED', 'ready', '{"rows":18}')`,
      )
      .run();

    const eventId = Number(insertInfo.lastInsertRowid);
    expect(eventId).toBeGreaterThan(0);

    expect(() => {
      db.prepare(
        `UPDATE audit_events SET event_type = 'TAMPERED' WHERE id = ?`,
      ).run(eventId);
    }).toThrow('audit_events is append-only');

    expect(() => {
      db.prepare(`DELETE FROM audit_events WHERE id = ?`).run(eventId);
    }).toThrow('audit_events is append-only');

    const persisted = db
      .prepare(`SELECT event_type FROM audit_events WHERE id = ?`)
      .get(eventId) as { event_type: string };
    expect(persisted.event_type).toBe('DATASET_SEEDED');
  });
});
