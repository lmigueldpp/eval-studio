export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const [{ getDb }, { seedEnterpriseRag }, { reconcileOrphanedRuns }] = await Promise.all([
      import('@/lib/db/client'),
      import('@/lib/seed/enterprise-rag'),
      import('@/lib/eval/runner'),
    ]);
    const db = getDb();
    seedEnterpriseRag(db);
    reconcileOrphanedRuns(db);
  }
}
