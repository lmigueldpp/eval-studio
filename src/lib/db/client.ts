import path from 'node:path';
import Database from 'better-sqlite3';
import { initializeSchema } from './schema';

const globalForDb = globalThis as {
  evalStudioDb?: Database.Database;
};

export function createDbClient(dbPath?: string): Database.Database {
  const resolvedPath =
    dbPath ??
    process.env.EVAL_STUDIO_DB_PATH ??
    path.join(process.cwd(), 'eval-studio.db');

  const db = new Database(resolvedPath);
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  if (resolvedPath !== ':memory:') {
    db.pragma('journal_mode = WAL');
  }

  initializeSchema(db);
  return db;
}

export function getDb(): Database.Database {
  if (!globalForDb.evalStudioDb || !globalForDb.evalStudioDb.open) {
    globalForDb.evalStudioDb = createDbClient();
  }
  return globalForDb.evalStudioDb;
}
