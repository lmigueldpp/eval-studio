export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const [{ getDb }, { seedEnterpriseRag }] = await Promise.all([
      import('@/lib/db/client'),
      import('@/lib/seed/enterprise-rag'),
    ]);
    seedEnterpriseRag(getDb());
  }
}
