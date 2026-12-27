import { EvalStudioApp } from '@/components/studio/hud-shell';
import { getDb } from '@/lib/db/client';
import { getRunDetail, listDatasets, listRubrics, listRuns } from '@/lib/studio/queries';

export const dynamic = 'force-dynamic';

export default function HomePage() {
  const db = getDb();
  const datasets = listDatasets(db);
  const rubrics = listRubrics(db);
  const runs = listRuns(db);
  const latestRunId = runs[0]?.id;
  const initialRunDetail = latestRunId ? getRunDetail(db, latestRunId) : null;
  const { count: auditCount } = db.prepare(`SELECT COUNT(*) AS count FROM audit_events`).get() as { count: number };

  return (
    <EvalStudioApp
      initialData={{ datasets, rubrics, runs, initialRunDetail, auditCount }}
    />
  );
}
