export interface RunResult {
  changes: number;
}

export interface BatchStatement {
  sql: string;
  params?: unknown[];
}

export interface EvalDb {
  readonly dialect: 'sqlite' | 'd1';
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<RunResult>;
  batch(statements: BatchStatement[]): Promise<void>;
  exec(sql: string): Promise<void>;
  isOpen?: () => boolean;
  close?: () => void | Promise<void>;
}
