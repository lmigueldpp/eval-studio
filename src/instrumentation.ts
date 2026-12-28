export async function register(): Promise<void> {
  const isWorkersRuntime =
    (typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers') ||
    Boolean((globalThis as Record<symbol, unknown>)[Symbol.for('__cloudflare-context__')]);

  if (process.env.NEXT_RUNTIME === 'nodejs' && !isWorkersRuntime) {
    const [{ getDb }, { seedEnterpriseRag }, { reconcileOrphanedRuns }] = await Promise.all([
      import('@/lib/db/client'),
      import('@/lib/seed/enterprise-rag'),
      import('@/lib/eval/runner'),
    ]);
    const db = await getDb();
    await seedEnterpriseRag(db);
    await reconcileOrphanedRuns(db);
  }
}
