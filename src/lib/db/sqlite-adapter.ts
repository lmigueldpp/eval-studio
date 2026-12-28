import type BetterSqlite3 from 'better-sqlite3';
import type { BatchStatement, EvalDb, RunResult } from './adapter';

async function loadBetterSqlite3(): Promise<typeof BetterSqlite3> {
  const pkg = ['better', 'sqlite3'].join('-');
  const mod = (await import(/* webpackIgnore: true */ /* @vite-ignore */ pkg)) as {
    default?: typeof BetterSqlite3;
  };
  return (mod.default ?? (mod as unknown as typeof BetterSqlite3));
}

function normalizeParams(params?: unknown[]): unknown[] {
  if (!params || params.length === 0) return [];
  return params.map((p) => (p === undefined ? null : p));
}

export async function createSqliteAdapter(
  pathOrDb: string | BetterSqlite3.Database,
): Promise<EvalDb> {
  const db =
    typeof pathOrDb === 'string'
      ? await (async () => {
          const Database = await loadBetterSqlite3();
          const instance = new Database(pathOrDb);
          instance.pragma('foreign_keys = ON');
          instance.pragma('busy_timeout = 5000');
          if (pathOrDb !== ':memory:') {
            instance.pragma('journal_mode = WAL');
          }
          return instance;
        })()
      : pathOrDb;

  return {
    dialect: 'sqlite',
    async get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined> {
      const bound = normalizeParams(params);
      const row = db.prepare(sql).get(...bound) as T | undefined;
      return row ?? undefined;
    },
    async all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
      const bound = normalizeParams(params);
      return db.prepare(sql).all(...bound) as T[];
    },
    async run(sql: string, params?: unknown[]): Promise<RunResult> {
      const bound = normalizeParams(params);
      const info = db.prepare(sql).run(...bound);
      return { changes: info.changes };
    },
    async batch(statements: BatchStatement[]): Promise<void> {
      if (statements.length === 0) return;
      const runBatch = db.transaction((stmts: BatchStatement[]) => {
        for (const s of stmts) {
          const bound = normalizeParams(s.params);
          db.prepare(s.sql).run(...bound);
        }
      });
      runBatch.immediate(statements);
    },
    async exec(sql: string): Promise<void> {
      db.exec(sql);
    },
    isOpen(): boolean {
      return db.open;
    },
    close(): void {
      if (db.open) {
        db.close();
      }
    },
  };
}
