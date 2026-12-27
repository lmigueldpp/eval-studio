import { getDb } from '@/lib/db/client';

export const dynamic = 'force-dynamic';

interface DatasetSummaryRow {
  name: string;
  row_count: number;
  source_type: string;
}

interface RubricSummaryRow {
  version: number;
  pass_threshold: number;
  confidence_threshold: number;
  auto_reject_high_confidence: number;
}

export default function HomePage() {
  const db = getDb();

  const dataset = db
    .prepare(`SELECT name, row_count, source_type FROM datasets ORDER BY id ASC LIMIT 1`)
    .get() as DatasetSummaryRow | undefined;

  const rubric = db
    .prepare(
      `SELECT version, pass_threshold, confidence_threshold, auto_reject_high_confidence
       FROM rubrics ORDER BY id DESC LIMIT 1`,
    )
    .get() as RubricSummaryRow | undefined;

  const triggerCount = db
    .prepare(
      `SELECT COUNT(*) AS count FROM sqlite_master
       WHERE type = 'trigger' AND name IN ('audit_events_prevent_update', 'audit_events_prevent_delete')`,
    )
    .get() as { count: number };

  const auditCount = db
    .prepare(`SELECT COUNT(*) AS count FROM audit_events`)
    .get() as { count: number };

  const isSeeded = Boolean(dataset && rubric);

  return (
    <div className="min-h-screen bg-[#050505] text-[#EDEDEF] flex flex-col">
      <header className="h-[42px] border-b border-[#1F1F23] px-4 flex items-center justify-between">
        <div className="flex items-center gap-3 font-mono text-[11px] tracking-[0.06em] text-[#A1A1AA]">
          <span className="font-bold tracking-[0.09em] text-[#FFFFFF]">EVAL.STUDIO</span>
          <span aria-hidden="true">/</span>
          <span>PHASE 1 · FOUNDATION HEALTH</span>
          <span className="px-1.5 py-0.5 border border-[#1F1F23] bg-[#0A0A0B] rounded-[2px] text-[10px] text-[#EDEDEF] tabular">
            {dataset?.row_count ?? 0} ROWS
          </span>
        </div>
        <div className="font-mono text-[10px] tracking-[0.06em] text-[#A1A1AA] tabular">
          SQLITE WAL · {triggerCount.count}/2 AUDIT TRIGGERS ACTIVE
        </div>
      </header>

      <main className="flex-1 p-6 max-w-4xl w-full mx-auto flex flex-col justify-center gap-4">
        <section
          aria-labelledby="telemetry-heading"
          className="border border-[#1F1F23] bg-[#111113] rounded-[2px]"
        >
          <div className="h-[34px] px-3 border-b border-[#1F1F23] bg-[#0A0A0B] flex items-center justify-between">
            <h1
              id="telemetry-heading"
              className="font-mono text-[10px] font-semibold tracking-[0.08em] uppercase text-[#A1A1AA]"
            >
              01 // STORAGE &amp; SEED TELEMETRY
            </h1>
            <span className="inline-flex items-center gap-1 font-mono text-[9px] tracking-[0.06em] uppercase px-1.5 py-0.5 border border-[#2E2E32] text-[#EDEDEF] rounded-[2px]">
              <span aria-hidden="true">■</span>
              {isSeeded ? 'READY' : 'UNSEEDED'}
            </span>
          </div>

          <div className="p-4 grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="border border-[#1F1F23] bg-[#0A0A0B] p-3 rounded-[2px]">
              <h2 className="font-mono text-[9px] tracking-[0.08em] uppercase text-[#A1A1AA]">
                ACTIVE DATASET
              </h2>
              <div className="mt-1.5 text-[14px] font-medium text-[#FFFFFF]">
                {dataset ? dataset.name : 'UNSEEDED'}
              </div>
              <div className="mt-1 font-mono text-[11px] text-[#A1A1AA] tabular">
                {dataset
                  ? `${dataset.row_count} ${dataset.source_type.toUpperCase()} ROWS`
                  : '0 ROWS · NOT SEEDED'}
              </div>
            </div>

            <div className="border border-[#1F1F23] bg-[#0A0A0B] p-3 rounded-[2px]">
              <h2 className="font-mono text-[9px] tracking-[0.08em] uppercase text-[#A1A1AA]">
                {rubric ? `DEFAULT RUBRIC (v${rubric.version})` : 'DEFAULT RUBRIC (NONE)'}
              </h2>
              <div className="mt-1.5 text-[14px] font-medium text-[#FFFFFF] tabular">
                {rubric
                  ? `PASS ${rubric.pass_threshold.toFixed(2)} · GATE ${rubric.confidence_threshold.toFixed(2)}`
                  : 'NOT CONFIGURED'}
              </div>
              <div className="mt-1 font-mono text-[11px] text-[#A1A1AA] tabular">
                {rubric
                  ? `AUTO-REJECT: ${rubric.auto_reject_high_confidence === 1 ? 'ON' : 'OFF (FAIL-CLOSED)'}`
                  : 'AWAITING STARTUP SEED'}
              </div>
            </div>

            <div className="border border-[#1F1F23] bg-[#0A0A0B] p-3 rounded-[2px]">
              <h2 className="font-mono text-[9px] tracking-[0.08em] uppercase text-[#A1A1AA]">
                APPEND-ONLY AUDIT LEDGER
              </h2>
              <div className="mt-1.5 text-[14px] font-medium text-[#FFFFFF] tabular">
                {auditCount.count} EVENTS
              </div>
              <div className="mt-1 font-mono text-[11px] text-[#A1A1AA] tabular">
                {triggerCount.count} SQLITE IMMUTABILITY TRIGGERS
              </div>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
