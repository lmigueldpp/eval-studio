import path from 'node:path';
import type { D1Database } from '@cloudflare/workers-types';
import type { EvalDb } from './adapter';
import { createD1Adapter } from './d1-adapter';
import { initializeSchema } from './schema';

const globalForDb = globalThis as {
  evalStudioDb?: EvalDb;
  evalStudioD1InitPromise?: Promise<void>;
};

const CF_CONTEXT_SYMBOL = Symbol.for('__cloudflare-context__');

async function getCloudflareD1Binding(): Promise<D1Database | undefined> {
  if (process.env.EVAL_STUDIO_DB_PATH) return undefined;
  if (!(globalThis as Record<symbol, unknown>)[CF_CONTEXT_SYMBOL]) return undefined;

  try {
    const { getCloudflareContext } = await import('@opennextjs/cloudflare');
    const ctx = await getCloudflareContext({ async: true });
    return ctx?.env?.DB;
  } catch {
    return undefined;
  }
}

async function ensureWorkersReady(db: EvalDb): Promise<void> {
  if (!globalForDb.evalStudioD1InitPromise) {
    globalForDb.evalStudioD1InitPromise = (async () => {
      try {
        const countRow = await db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM datasets`);
        if (!countRow || countRow.count === 0) {
          const { seedEnterpriseRag } = await import('@/lib/seed/enterprise-rag');
          await seedEnterpriseRag(db);
        }
        const { reconcileOrphanedRuns } = await import('@/lib/eval/runner');
        // In multi-isolate Workers, only reconcile stale runs (>5m without activity) so cold isolates never abort an active run.
        await reconcileOrphanedRuns(db, { minAgeMs: 5 * 60 * 1000 });
      } catch {
        // Allow retry if D1 migrations have not finished yet or transient error occurred
        globalForDb.evalStudioD1InitPromise = undefined;
      }
    })();
  }
  await globalForDb.evalStudioD1InitPromise;
}

export async function createDbClient(dbPath?: string): Promise<EvalDb> {
  const resolvedPath =
    dbPath ??
    process.env.EVAL_STUDIO_DB_PATH ??
    path.join(process.cwd(), 'eval-studio.db');

  const { createSqliteAdapter } = await import('./sqlite-adapter');
  const db = await createSqliteAdapter(resolvedPath);
  await initializeSchema(db);
  return db;
}

export async function createMemoryDb(): Promise<EvalDb> {
  return createDbClient(':memory:');
}

export async function getDb(): Promise<EvalDb> {
  const d1 = await getCloudflareD1Binding();
  if (d1) {
    const d1Db = createD1Adapter(d1);
    await ensureWorkersReady(d1Db);
    return d1Db;
  }

  if (!globalForDb.evalStudioDb || !(globalForDb.evalStudioDb.isOpen?.() ?? true)) {
    globalForDb.evalStudioDb = await createDbClient();
  }
  return globalForDb.evalStudioDb;
}
