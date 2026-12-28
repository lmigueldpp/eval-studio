import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { BatchStatement, EvalDb, RunResult } from './adapter';

function normalizeParams(params?: unknown[]): unknown[] {
  if (!params || params.length === 0) return [];
  return params.map((p) => (p === undefined ? null : p));
}

function prepareD1(d1: D1Database, sql: string, params?: unknown[]): D1PreparedStatement {
  const stmt = d1.prepare(sql);
  const bound = normalizeParams(params);
  return bound.length > 0 ? stmt.bind(...bound) : stmt;
}

export function createD1Adapter(d1: D1Database): EvalDb {
  return {
    dialect: 'd1',
    async get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined> {
      const row = await prepareD1(d1, sql, params).first<T>();
      return row ?? undefined;
    },
    async all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
      const res = await prepareD1(d1, sql, params).all<T>();
      return res.results;
    },
    async run(sql: string, params?: unknown[]): Promise<RunResult> {
      const res = await prepareD1(d1, sql, params).run();
      return { changes: res.meta?.changes ?? 0 };
    },
    async batch(statements: BatchStatement[]): Promise<void> {
      if (statements.length === 0) return;
      const prepared = statements.map((s) => prepareD1(d1, s.sql, s.params));
      await d1.batch(prepared);
    },
    async exec(sql: string): Promise<void> {
      await d1.exec(sql);
    },
  };
}
