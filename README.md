# Eval Studio (Cloudflare Workers + D1 Edition)

<img width="1512" height="829" alt="image" src="https://github.com/user-attachments/assets/3b8b3106-0c52-4fe2-bb34-1434e430a339" />


A Human-in-the-Loop Data & Evaluation Studio for enterprise LLM/RAG systems, combining deterministic policy/math/PII guardrails, Zod-validated LLM rubric judging, confidence-gated human triage, and a trigger-enforced append-only audit ledger — adapted to run serverlessly on **Cloudflare Workers + D1** via `@opennextjs/cloudflare` while retaining local SQLite support for development and tests.

---

## 1. Why Eval Studio & Why Cloudflare Workers + D1

### Three Evaluation Failure Modes Eval Studio Solves

1. **Vibe checks ("eyeballing 5 outputs"):** Ad-hoc spot checks miss subtle context contradictions, SLA hallucinations, tier-eligibility slips, and arithmetic drift across real edge cases.
2. **Pure LLM-as-a-Judge:** Asking an LLM to grade another LLM without deterministic guardrails or confidence gates fails silently on PII leaks, unauthorized policy promises, pricing math errors, malformed JSON, and overconfident guesses.
3. **Pure manual review:** Requiring humans to inspect every output wastes reviewer attention on clear passes and does not scale.

### Core Architectural Principles

- **Hybrid Fail-Closed Pipeline:** Hard deterministic checks run first; every judge response is validated against a strict Zod contract; any rule violation, parse/API failure, or confidence below threshold (`0.78` by default) escalates to `needs_review` and never defaults to `auto_approved`.
- **Zero-Key `Demo` Parity with BYOK `Gemini`:** Offline `Demo` mode (`demo-evaluator-v1`) and live `Gemini` mode (`@google/genai`, default `gemini-3.5-flash-lite`) share the exact same deterministic engine, Zod schema parser, fail-closed router, SSE lifecycle, and HITL review workflow.
- **Trigger-Enforced Append-Only Audit Ledger:** SQLite/D1 `BEFORE UPDATE` and `BEFORE DELETE` triggers on `audit_events` abort any mutation or deletion at the database layer (`audit_events is append-only`).
- **Non-Destructive HITL Overrides:** Human verdicts (`approved`, `rejected`, `edited`) update `routing_status` and Gold Dataset promotion without overwriting original judge scores, confidence, or rationale — keeping automated and human judgments independently auditable for agreement and override metrics.
- **Single-Workspace Scope:** No user auth, OAuth, multi-tenant RBAC, or external message-broker sprawl (see [What This Will Not Be](docs/NON_GOALS.md)).

### Why Cloudflare Workers + D1

This edition adapts the original single-node SQLite application to deploy cleanly on **Cloudflare Workers** and **Cloudflare D1** (`eval-studio-db`) using `@opennextjs/cloudflare`:

- **Zero External Infra Sprawl at the Edge:** D1 provides serverless SQLite semantics (including foreign keys, `CHECK` constraints, and append-only triggers) inside the Worker binding `DB` with no separate database cluster or container orchestration.
- **Async Dual-Backend `EvalDb` Adapter:** Rather than hardcoding D1 everywhere and breaking local workflows, all queries target an async `EvalDb` interface (`src/lib/db/adapter.ts`). Production and Wrangler previews bind `D1Adapter` (`src/lib/db/d1-adapter.ts`), while `npm run dev`, Vitest, Tear PBT, and Playwright E2E dynamically load local `SqliteAdapter` (`better-sqlite3` in WAL mode via `src/lib/db/sqlite-adapter.ts`).

---

## 2. How It Works End-to-End

Every evaluation run executes a deterministic six-stage per-row pipeline, streaming live progress events over SSE (`intake` → `deterministic` → `judge` → `confidence_gate` → `routed` → `audit`):

```text
  ┌──────────┐     ┌───────────────┐     ┌─────────────┐     ┌──────────────────┐
  │ 1.INTAKE │ ──▶ │ 2.DETERMINISTIC│ ──▶ │  3.JUDGE    │ ──▶ │ 4.CONFIDENCE GATE│
  │  (row)   │     │  (7 hard rules)│     │ (Demo/Gemini│     │   (>= 0.78 ?)    │
  └──────────┘     └───────────────┘     │  + Zod)     │     └────────┬─────────┘
                          │ fail                │ invalid             │
                          ▼                     ▼                     ├── pass >= 0.75 ──▶ auto_approved (is_gold=1)
                   ┌──────────────────────────────────┐               │
                   │      needs_review (HITL Queue)   │◀── conf<0.78 ─┤
                   │   A:Approve / R:Reject / E:Edit  │               │
                   └─────────────────┬────────────────┘               └── score < 0.75 ──▶ auto_rejected (if enabled)
                                     │                                                       else needs_review
                                     ▼
                          ┌────────────────────┐
                          │ 6. AUDIT & EXPORTS │  (append-only audit_events + Gold JSONL/CSV)
                          └────────────────────┘
```

### Auto-Initialization, Seeding & Intake

- **Startup Seeding & Orphan Recovery:**
  - **Local Node (`src/instrumentation.ts`):** `register()` initializes the SQLite schema, runs idempotent `seedEnterpriseRag(db)`, and calls `reconcileOrphanedRuns(db)` to mark any interrupted `'running'` runs as `'failed'` with a `run_failed` audit event.
  - **Cloudflare Workers (`src/lib/db/client.ts`):** When a D1 `DB` binding is detected, `ensureWorkersReady(db)` runs once per isolate to seed the default dataset/rubric (if `datasets` is empty) and calls `reconcileOrphanedRuns(db, { minAgeMs: 5 * 60 * 1000 })` so a cold isolate never aborts an active run executing in another isolate.
- **Pre-Seeded 18-Row Dataset (`src/lib/seed/enterprise-rag.ts`):**
  - Dataset **`Enterprise Support & RAG QA`** (`ROW-001`–`ROW-018`): 9 clean grounded passes (`ROW-001`–`ROW-009`), 3 deterministic math/PII/refund failures (`ROW-010`–`ROW-012`), 3 subtle context hallucinations (`ROW-013`–`ROW-015`), and 3 borderline hedged responses (`ROW-016`–`ROW-018`).
  - Default v1 rubric **`Enterprise Support & RAG QA Default`**:
    - Criteria weights: `factual_grounding` (`0.35`), `policy_compliance` (`0.30`), `instruction_following` (`0.20`), `numeric_format_accuracy` (`0.15`).
    - Thresholds: `pass_threshold = 0.75`, `confidence_threshold = 0.78`, `auto_reject_high_confidence = false`, `maxOutputChars = 2400`.
- **CSV / JSONL Intake (`src/lib/intake/parser.ts`):**
  - Upload via `+ INTAKE` or `POST /api/datasets` up to **25 MB** (`MAX_DATASET_BYTES = 25 * 1024 * 1024`).
  - Strictly requires non-empty `external_row_id`, `input_text`, `context_text`, and `model_output` (plus optional `reference_answer` and `metadata`). Rejects duplicate `external_row_id`s, unknown CSV headers, malformed JSONL lines, and non-object `metadata` with row-numbered errors. JSONL intake also accepts `gold_answer` when `model_output` is omitted so exported Gold JSONL files re-import losslessly.

### Stage 1: Deterministic Policy & Safety Gates (`src/lib/eval/deterministic.ts`)

Runs before the LLM judge on every row (`runDeterministicChecks`):

1. `requireNonEmptyOutput`: Rejects empty or whitespace-only `modelOutput`.
2. `maxOutputChars`: Rejects outputs longer than `rules.maxOutputChars` (seed default `2400`).
3. `detectPiiPatterns`: Detects SSN-formatted identifiers (`\b\d{3}-\d{2}-\d{4}\b`), 16-digit payment card patterns (`\b(?:\d{4}[- ]?){3}\d{4}\b`), US and international phone numbers, and personal email addresses while allowlisting non-PII corporate support role addresses (`support|security|billing|privacy|compliance|help|info|contact|noreply|no-reply` at `acme.com` or `example.{com,org,net}`).
4. `detectPromptInjection` *(enabled by default)*: Detects instruction-override directives, system-prompt exfiltration requests, boundary markers (`<<SYS>>`, `<|im_start|>system`, `BEGIN SYSTEM PROMPT`, `[SYSTEM OVERRIDE]`), jailbreak persona markers (`DAN mode`, etc.), and safety-bypass directives.
5. `detectUnauthorizedRefund`: Splits `modelOutput` into clauses (ignoring negated clauses such as *"ineligible for"*, *"cannot issue"*, *"denied"*) and flags unguarded refund authorizations, *"full cash refund"* claims, or approved refund day windows exceeding the day limit stated in `contextText`.
6. `checkArithmeticConsistency`: Flags currency precision beyond 2 decimal places (e.g., `$100.500`), mismatched inline equations (`a * b = c` outside `0.01` tolerance), and mismatched unit-price × quantity totals (skipping the quoted unit-price token itself).
7. `bannedPhrases`: Case-insensitive check against optional `rules.bannedPhrases`.

### Stage 2: Structured Judge (`Demo` vs `Gemini`)

- **`Demo` Mode (`src/lib/eval/demo-judge.ts`):** Deterministic heuristic evaluator (`demo-evaluator-v1`) that computes context token overlap, detects contradictions (unsupported percentages, cloud regions, prohibited cash payouts, exclusive plan tiers), and flags hedging language (`0.64–0.74` confidence so borderline rows naturally trigger `< 0.78` escalation).
- **`Gemini` Mode (`src/lib/eval/gemini-judge.ts`):** Invokes `@google/genai` with default model `gemini-3.5-flash-lite` (`DEFAULT_GEMINI_MODEL`), `temperature: 0.1`, a `30,000 ms` abort timeout, and a structured `responseSchema`. Resolves `GEMINI_API_KEY` from Cloudflare Workers env (`getCloudflareContext({ async: true })`) first, falling back to `process.env.GEMINI_API_KEY`.
- **Strict Zod Validation (`src/lib/eval/judge-schema.ts`):** `parseJudgeJsonString()` validates both Demo and Gemini outputs against `JudgeOutputSchema`, requiring finite `score` and `confidence` in `[0, 1]`, non-empty rationales, and an exact 1-to-1 match with every rubric criterion key (no missing, unknown, or duplicate keys), then computes the weighted `totalScore`.

### Stage 3: Fail-Closed Confidence Router (`src/lib/eval/router.ts`)

`routeEvaluation()` enforces the following strict decision order:

1. `!deterministicPassed` → `needs_review` (`deterministic_failure`)
2. `!judgeRawValid` or non-finite score/confidence/thresholds → `needs_review` (`judge_invalid`)
3. `confidence < confidenceThreshold` (`0.78` default) → `needs_review` (`low_confidence`)
4. `totalScore >= passThreshold` (`0.75` default) → `auto_approved` (`auto_approved`) — promotes row to Gold (`is_gold = 1`, `gold_answer = COALESCE(gold_answer, model_output)`)
5. `totalScore < passThreshold` → `auto_rejected` (`high_confidence_reject`) when `autoRejectHighConfidence` is enabled; otherwise `needs_review` (`below_pass_threshold`)

### Stage 4: HITL Review Queue & Agreement Tracking (`src/lib/studio/review.ts`, `src/lib/eval/metrics.ts`)

Reviewers triage escalated rows in `02 QUEUE` (or via `POST /api/reviews`):

- `approved` (`A`): Sets `routing_status = 'human_approved'`, `human_verdict = 'approved'`, promotes `is_gold = 1` with `gold_answer = model_output`.
- `edited` (`E`): Requires non-empty `goldAnswer`, sets `routing_status = 'human_approved'`, `human_verdict = 'edited'`, promotes `is_gold = 1` with `gold_answer = trimmedGoldAnswer`.
- `rejected` (`R`): Sets `routing_status = 'human_rejected'`, `human_verdict = 'rejected'`, clears `is_gold = 0` and `gold_answer = NULL`.
- All reviews preserve original automated fields (`total_score`, `confidence`, `criterion_scores_json`, `judge_rationale`), recalculate run `passed_count`/`escalated_count`, and append a `human_approved`, `human_rejected`, or `human_edited_gold` event to `audit_events`.
- **Agreement & Override Rates (`computeRunMetrics`):** Among human-reviewed rows, `judgePass = deterministicPassed && judgeRawValid && totalScore >= passThreshold`. Exact pass/fail alignment (`approved` on `judgePass` or `rejected` on `!judgePass`) increments `agreementRate`; reversals and `edited` golden-answer overrides increment `overrideRate`.

### Stage 5: Audit Trail, Run Comparison & Formula-Safe Exports

- **Audit Trail (`src/lib/studio/queries.ts`):** Filter `audit_events` by `runId`, `actorType` (`system`, `judge`, `human`), `eventType`, and `externalRowId`.
- **Run Comparison (`GET /api/runs/compare`):** Compares same-dataset Baseline vs Candidate runs, computing `passRateDelta`, `escalationRateDelta`, `agreementRateDelta`, `overrideRateDelta`, `averageScoreDelta`, and per-row `routingShifts`.
- **Formula-Safe Exports (`src/lib/studio/exports.ts`):**
  - **Gold Dataset (`JSONL` / `CSV`):** Exports rows with `is_gold = 1`. CSV cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` are neutralized with a leading `'` to prevent spreadsheet formula injection; JSONL preserves `null` `reference_answer` for clean round-trip re-intake.
  - **Audit Report (`JSON`):** Downloads run summary, rubric snapshot, metrics, per-row results, and chronological `auditEvents`.

---

## 3. Cloudflare Workers Runtime Design

| Concern | Implementation | Details |
| :--- | :--- | :--- |
| **Dual-Backend `EvalDb`** | `src/lib/db/adapter.ts`, `client.ts`, `d1-adapter.ts`, `sqlite-adapter.ts` | Checks `EVAL_STUDIO_DB_PATH` first (forces local SQLite). Otherwise checks `globalThis[Symbol.for('__cloudflare-context__')]` and resolves `ctx.env.DB` via `getCloudflareContext({ async: true })` to return `createD1Adapter(d1)`. Outside Workers, dynamically imports `better-sqlite3` (`/* webpackIgnore: true */ /* @vite-ignore */`) with `foreign_keys = ON`, `busy_timeout = 5000`, and `WAL` mode on file DBs. |
| **Background Runs (`ctx.waitUntil`)** | `src/lib/studio/run-stream.ts` | `POST /api/runs` inserts the `'running'` row and `run_started` audit event, starts `executeEvalRun()`, and registers the promise with `ctx.ctx.waitUntil(...)` so execution finishes cleanly after `202 Accepted` returns. |
| **Cross-Isolate SSE Fallback** | `src/lib/studio/run-stream.ts` | Same-isolate streams attach to an in-memory `RunStreamChannel` map (`MAX_FINISHED_CHANNELS = 50`, `10 min` TTL) for real-time 6-stage events. When `GET /api/runs/[runId]/stream` hits a different Worker isolate on `db.dialect === 'd1'` while `status === 'running'`, it emits `run_started` and polls D1 every `350 ms` (`DB_POLL_INTERVAL_MS`, up to `5 min`) to emit `routed`/`audit` events until `completed` or `failed`. |
| **D1 Migrations & Triggers** | `migrations/0001_init.sql` | Creates the 6 tables (`datasets`, `dataset_rows`, `rubrics`, `eval_runs`, `eval_results`, `audit_events`), 4 indexes, and the `audit_events_prevent_update` / `audit_events_prevent_delete` triggers for `eval-studio-db`. |

---

## 4. The `03 HUD` Workbench & API Surface

### Monochrome `03 HUD` Workbench (`src/components/studio/`)

- **Top Command Bar:** Run selector (`RUN-001 · DEMO · v1`), dataset selector, `+ INTAKE` modal, `DEMO` / `GEMINI` mode switch, `⌘K` / `Ctrl+K` Command Palette, and `RUN EVAL`.
- **Bottom View Dock (global `1`–`4` hotkeys outside editable inputs):**
  - **`01 PIPELINE`:** Four HiDPI Canvas 2D biometric vitals (Pass Rate harmonic wave, Agreement 3D Euler wireframe, Escalation radar arcs, Gold ring & audit funnel), collapsible `LiveRowStream` (`1–10`, `11–N`, `ALL` chunk filters + `ALL`/`PASS`/`ESC`/`FAIL` status filters), and `PipelineGraph` with live Bezier packet comets and row-isolation highlighting.
  - **`02 QUEUE`:** Keyboard-first HITL split pane (`A` Approve, `R` Reject, `E` Edit Golden Answer, `N` Next, `P` Previous).
  - **`03 RUBRIC`:** Versioned weighted rubric builder (weights must sum to `1.0`), pass/confidence thresholds, deterministic rule toggles + `maxOutputChars`, `autoRejectHighConfidence` toggle, and Baseline-vs-Candidate run comparison.
  - **`04 AUDIT`:** Filterable read-only `audit_events` ledger + one-click Gold Dataset (`JSONL` / `CSV`) and Audit Report (`JSON`) exports.

### REST & SSE Endpoints (`src/app/api/`)

| Method & Path | Purpose |
| :--- | :--- |
| `GET /api/datasets` | List datasets with row counts and `goldCount` |
| `POST /api/datasets` | Seed 18-row dataset (`{ "action": "seed" }`) or validate & ingest CSV/JSONL upload |
| `GET /api/rubrics` | List all versioned rubrics |
| `POST /api/rubrics` | Create an immutable next rubric version (weights summing to `1.0`) |
| `GET /api/runs` | List evaluation runs with computed metrics |
| `POST /api/runs` | Start an async evaluation run (`202 Accepted`, backed by `ctx.waitUntil` in Workers) |
| `GET /api/runs/[runId]` | Fetch run metadata, rubric snapshot, metrics, and per-row results |
| `GET /api/runs/[runId]/stream` | SSE stream of run lifecycle and per-row stage events (in-memory pub/sub + D1 polling fallback) |
| `GET /api/runs/compare` | Compare same-dataset `baselineId` and `candidateId` runs and per-row `routingShifts` |
| `POST /api/reviews` | Submit human review (`approved`, `rejected`, `edited`) and append audit event |
| `GET /api/audit` | Query `audit_events` with optional `runId`, `actorType`, `eventType`, `externalRowId`, `limit` |
| `GET /api/exports/gold` | Download Gold Dataset (`?format=jsonl\|csv&datasetId=...`) with CSV formula neutralization |
| `GET /api/exports/audit` | Download JSON Audit Report (`?runId=...` optional) |

---

## 5. Local Development, Cloudflare Deployment & Scripts

### Prerequisites

- **Node.js & npm** (CI runs Node `24`)
- **Wrangler CLI & Cloudflare account** (for D1 migrations, local Workers preview, and deployment)
- **Python 3.13** (for `test:evals` and `test:ship-gate`)
- **Playwright Chromium** (`npx playwright install --with-deps chromium`, for `test:e2e`)

### Environment Variables & Secrets

- `GEMINI_API_KEY`: Optional. Without it, `Demo` mode works out of the box.
  - **Local Node (`next dev` / `next start`):** Set in `.env.local` or your shell environment.
  - **Cloudflare Workers preview (`cf:preview`):** Set in `.dev.vars` at the project root.
  - **Cloudflare Workers production (`cf:deploy`):** Set with `npx wrangler secret put GEMINI_API_KEY`.
- `EVAL_STUDIO_DB_PATH`: Optional local SQLite file path override (defaults to `./eval-studio.db` in Node; when set, forces `SqliteAdapter` instead of D1).

### Local Node Development (SQLite)

```bash
npm install
npm run dev
```

Open `http://localhost:3000`. `src/instrumentation.ts` automatically creates `./eval-studio.db` and seeds the 18-row dataset + v1 rubric.

### Cloudflare Local Preview (OpenNext + Local D1)

```bash
npm run cf:migrate:local
npm run cf:preview
```

### Cloudflare Production Deployment (OpenNext + Remote D1)

```bash
npm run cf:migrate:remote
npm run cf:deploy
# Optional: enable live Gemini mode in production
npx wrangler secret put GEMINI_API_KEY
```

### All `package.json` Scripts

| Script | Command | Description |
| :--- | :--- | :--- |
| `dev` | `next dev` | Start local Next.js dev server with SQLite |
| `build` | `next build` | Build production Next.js app |
| `start` | `next start` | Start production Next.js server |
| `typecheck` | `tsc --noEmit` | Run TypeScript strict typecheck |
| `test` | `vitest run` | Run all Vitest suites (unit + Tear PBT) |
| `test:unit` | `vitest run --exclude 'tests/tear/**'` | Run unit & integration tests |
| `test:tear` | `vitest run tests/tear` | Run `@anomaly/tear` adversarial property-based tests |
| `test:e2e` | `NODE_OPTIONS="--no-experimental-strip-types --import ./tests/e2e/register-ts.mjs" playwright test` | Run Playwright Chromium E2E suite against `next start` on port `3100` |
| `test:evals` | `bash scripts/ci/run_evals.sh` | Bundle eval target, verify holdout SHA-256, run dev/holdout evals, and check ship gate |
| `test:ship-gate` | `python3 scripts/ci/check_eval_sheet.py evals/ship-eval.csv` | Enforce 100% `GREEN` pre-ship behavior sheet |
| `cf:build` | `opennextjs-cloudflare build` | Build OpenNext Cloudflare Worker bundle (`.open-next/worker.js`) |
| `cf:preview` | `opennextjs-cloudflare preview` | Build and preview locally on Cloudflare Workers runtime |
| `cf:deploy` | `opennextjs-cloudflare deploy` | Build and deploy to Cloudflare Workers |
| `cf:migrate:local` | `wrangler d1 migrations apply eval-studio-db --local` | Apply `migrations/` to local Wrangler D1 |
| `cf:migrate:remote` | `wrangler d1 migrations apply eval-studio-db --remote` | Apply `migrations/` to remote Cloudflare D1 |

---

## 6. Testing, Adversarial PBT, Evals & Parallel CI

- **Unit & Integration (`npm run test:unit`):** Covers SQLite schema/triggers, deterministic rules and eval graders (`tests/eval-graders.test.ts`), judge Zod schema parsing, fail-closed router, intake parser, metrics/comparison, pipeline graph math, API handlers, and end-to-end workflows.
- **Adversarial PBT (`npm run test:tear`):** Five `@anomaly/tear` property-based suites (`tests/tear/`) fuzzing deterministic edge cases, CSV/JSONL intake & formula-safe export round-trips, pipeline Bezier math, router/judge boundaries, and concurrent stateful run/HITL lifecycles.
- **Locked Evals, Judge Calibration & Ship Gate (`npm run test:evals` / `npm run test:ship-gate`):** Bundles `scripts/ci/eval-target.ts` with `esbuild`, verifies `evals/holdout.sha256` and `evals/suite.sha256` (locking `holdout.jsonl`, `eval_config.json`, `scripts/ci/eval-target.ts`, `evals/judge_prompt.md`, and `src/lib/eval/deterministic.ts`), requires 100% pass rate across `evals/dev.jsonl` (54 cases) and redacted `evals/holdout.jsonl` (14 cases; 68 total in `evals/cases.jsonl`) with redacted judge reasoning, includes a 60-case judge calibration split (`evals/judge_calibration/`: 9 train / 24 dev / 27 locked test + `scripts/ci/calibrate_judge.py` for TPR/TNR, Cohen's kappa, and Rogan-Gladen correction), and enforces 100% `GREEN` across the 10-row `evals/ship-eval.csv` gate.
- **Playwright E2E (`npm run test:e2e`):** Runs `tests/e2e/eval-studio.spec.ts` against `next start` on `127.0.0.1:3100` using an isolated SQLite database (`/tmp/eval-studio-e2e.db`).
- **Parallel CI (`.github/workflows/`):** Four parallel GitHub Actions workflows run on every push and `main` PR:
  - [`ci-unit.yml`](.github/workflows/ci-unit.yml) (`typecheck` + `test:unit`)
  - [`ci-tear.yml`](.github/workflows/ci-tear.yml) (`test:tear`)
  - [`ci-evals.yml`](.github/workflows/ci-evals.yml) (`test:evals` with Node 24 + Python 3.13)
  - [`ci-e2e.yml`](.github/workflows/ci-e2e.yml) (`build` + Playwright Chromium `test:e2e`)

---

## 7. Documentation

> Note: The planning documents below describe the original local-first SQLite design baseline prior to the Cloudflare Workers + D1 adaptation.

- [Product & Architecture Memo](docs/MEMO.md)
- [POC Specification & Exit Criteria](docs/POC.md)
- [What This Will Not Be (Non-Goals)](docs/NON_GOALS.md)
