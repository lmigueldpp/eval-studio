import { EvalStudioApp } from '@/components/studio/hud-shell';
import { getDb } from '@/lib/db/client';
import { countAuditEvents, getRunDetail, listDatasets, listRubrics, listRuns } from '@/lib/studio/queries';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  const db = await getDb();
  const [datasets, rubrics, runs, auditCount] = await Promise.all([
    listDatasets(db),
    listRubrics(db),
    listRuns(db),
    countAuditEvents(db),
  ]);
  const latestRunId = runs[0]?.id;
  const initialRunDetail = latestRunId ? await getRunDetail(db, latestRunId) : null;

  return (
    <EvalStudioApp
      initialData={{ datasets, rubrics, runs, initialRunDetail, auditCount }}
    />
  );
}
