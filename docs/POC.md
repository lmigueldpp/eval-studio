# POC Specification & Exit Criteria: Eval Studio

## 1. POC Objective

Prove the complete 5-step reliability loop (Ingest -> Evaluate -> Gate & Escalate -> Review & Promote -> Measure & Audit) end to end inside a single local workspace, with full parity between zero-key Demo Mode and live Gemini judging.

## 2. In-Scope Workflows (W1-W5)

### W1: Dataset Intake & Seed Data

- Upload CSV or JSONL files with strict schema validation (row ID, input/prompt, context/grounding docs, model output, optional reference answer, metadata).
- Reject malformed uploads with clear, row-level validation errors.
- Include a one-click 18-row pre-seeded **Enterprise Support & RAG QA** dataset containing:
  - Clean passes grounded in provided policy/context.
  - Subtle hallucinations contradicting the retrieved context.
  - Arithmetic and pricing calculation errors.
  - Policy compliance violations (e.g., unauthorized refunds, PII leaks, unsupported SLA promises).
  - Borderline ambiguous responses designed to trigger low-confidence escalation.

### W2: Rubric Builder & Versioned Runs

- Provide 4 default weighted criteria:
  1. **Factual Grounding** (weight `0.35`)
  2. **Policy Compliance** (weight `0.30`)
  3. **Instruction Following** (weight `0.20`)
  4. **Numeric/Format Accuracy** (weight `0.15`)
- Support editing criterion weights, pass score cutoff, and the confidence gate threshold (default `0.78`).
- Provide toggles for deterministic pre-checks (e.g., required non-empty output, banned phrases/PII patterns, numeric consistency checks, max length/format bounds).
- Support selecting execution mode per run: **Demo Evaluator** (zero-key deterministic/realistic) or **Gemini Live** (`GEMINI_API_KEY`).
- Persist rubric edits as versioned rubric snapshots so historical runs remain reproducible.

### W3: Hybrid Eval Engine & Fail-Closed Router

- Execute Stage 1 deterministic checks before calling the LLM judge.
- Execute Stage 2 structured judge (Gemini or Demo Evaluator) returning Zod-validated JSON: per-criterion scores, weighted total score, confidence (`0.0` to `1.0`), and concise rationale.
- Stream live stage-by-stage execution over **Server-Sent Events (`SSE`)** (`/api/runs/[runId]/stream`), emitting per-row transitions across `intake` -> `deterministic` -> `judge` -> `confidence_gate` -> `routed` -> `audit` so the Pipeline Graph animates row packets in real time.
- Route each evaluated row strictly according to the Fail-Closed Routing Policy (Section 4) and store per-row results, deterministic check details, and routing status in SQLite.

### W4: Keyboard-First HITL Review Queue

- Provide a split-pane triage UI displaying:
  - Left/main context: input prompt, retrieved context, model output, and any pre-existing reference answer.
  - Right/decision pane: deterministic check badges, per-criterion rubric scores, judge reasoning, confidence badge, and current routing state.
- Support keyboard shortcuts for rapid review:
  - `A`: Approve model output (promotes row to Gold Dataset).
  - `R`: Reject model output (records rejection and optional correction rationale).
  - `E`: Edit Golden Answer (supply or fix the target reference answer and rationale, then save/promote).
  - `N` / `P`: Navigate Next / Previous item in the review queue.
- Record every human action as an append-only audit event without mutating the original LLM verdict.

### W5: Calibration Dashboard, Run Comparison, Audit Trail & Export

- Display run-level reliability metrics:
  - **Pass Rate:** Percentage of rows achieving final approved status.
  - **Escalation Rate:** Percentage of rows routed to `needs_review`.
  - **Human-LLM Agreement Rate:** Percentage of reviewed rows where the human final verdict matched the judge's preliminary pass/fail call.
  - **Override Rate:** Percentage of reviewed rows where the human reversed or edited the judge's verdict.
- Provide side-by-side **Run v1 vs Run v2** comparison showing score deltas, routing shifts, and agreement changes across rubric or threshold updates.
- Render a filterable, read-only view of the append-only `audit_events` log.
- Support one-click exports:
  - **Gold Dataset** as JSONL or CSV (verified approved rows and human-edited golden answers).
  - **Audit Report** as JSON (run metadata, rubric config, per-row verdicts, and full `audit_events` trace).

## 3. SQLite Data Model

The local SQLite database consists of 6 core tables:

1. **`datasets`**: `id`, `name`, `description`, `source_type` (`seed` | `csv` | `jsonl`), `row_count`, `created_at`.
2. **`dataset_rows`**: `id`, `dataset_id`, `external_row_id`, `input_text`, `context_text`, `model_output`, `reference_answer`, `metadata_json`, `is_gold`, `gold_answer`, `created_at`, `updated_at`.
3. **`rubrics`**: `id`, `name`, `version`, `criteria_json`, `pass_threshold`, `confidence_threshold`, `deterministic_rules_json`, `auto_reject_high_confidence`, `created_at`.
4. **`eval_runs`**: `id`, `dataset_id`, `rubric_id`, `mode` (`demo` | `gemini`), `model_name`, `status` (`running` | `completed` | `failed`), `total_rows`, `passed_count`, `escalated_count`, `created_at`, `completed_at`.
5. **`eval_results`**: `id`, `run_id`, `row_id`, `deterministic_passed`, `deterministic_failures_json`, `criterion_scores_json`, `total_score`, `confidence`, `judge_rationale`, `judge_raw_valid`, `routing_status` (`auto_approved` | `auto_rejected` | `needs_review` | `human_approved` | `human_rejected`), `human_verdict`, `human_rationale`, `reviewed_at`, `created_at`.
6. **`audit_events`**: `id`, `run_id`, `result_id`, `row_id`, `actor_type` (`system` | `judge` | `human`), `event_type`, `previous_status`, `new_status`, `payload_json`, `created_at` (append-only; `UPDATE` and `DELETE` forbidden in application logic and verified by tests).

## 4. Exact Fail-Closed Routing Policy

Every row in an `eval_run` is routed through the following deterministic decision order:

1. **Deterministic rule failure** -> `needs_review`
2. **Judge API error or Zod schema parse failure** -> `needs_review`
3. **`confidence < rubric.confidence_threshold` (default `0.78`)** -> `needs_review`
4. **`confidence >= threshold` AND deterministic checks pass AND `total_score >= rubric.pass_threshold`** -> `auto_approved`
5. **`confidence >= threshold` AND deterministic checks pass AND `total_score < rubric.pass_threshold`**:
   - Default safe behavior -> `needs_review`
   - When explicit `auto_reject_high_confidence` toggle is enabled -> `auto_rejected`

No failure path ever defaults to `auto_approved`.

## 5. 60-Second Demo Script

1. **Load Seed Data (0-10s):** Open Eval Studio and load the 18-row Enterprise Support & RAG QA dataset (or upload a sample CSV/JSONL).
2. **Configure & Run (10-25s):** Inspect the 4-criterion rubric (`confidence_threshold = 0.78`), keep Demo Mode selected, and launch **Run v1**.
3. **Inspect Fail-Closed Escalations (25-35s):** View summary counts showing clean passes auto-approved while deterministic failures, math errors, hallucinations, and borderline rows route to `needs_review`.
4. **Keyboard Triage (35-50s):** Open the Review Queue, step through escalated rows with `N`/`P`, press `A` to approve a borderline valid answer, `R` to reject a hallucination, and `E` to write a corrected Golden Answer.
5. **Compare, Audit & Export (50-60s):** Adjust a rubric weight or threshold, trigger **Run v2** to inspect the side-by-side diff and agreement metrics, verify the immutable `audit_events` trail, and export the Gold Dataset (JSONL/CSV) and Audit Report (JSON).

## 6. Definition of Done (Exit Criteria)

Every milestone and final release must satisfy the **4-part Pre-Push Verification Gate** defined in [`docs/REACT_GUARDRAILS.md`](REACT_GUARDRAILS.md) and match the visual architecture in [`docs/DESIGN.md`](DESIGN.md) before any `git push`:

1. **Automated Verification (0 errors):**
   - `npm test` (Vitest), `npm run typecheck`, `npm run build`, and unused-exports check all pass with 0 errors, covering:
     - CSV/JSONL intake parser and schema validation.
     - Deterministic pre-check rules.
     - Fail-closed routing matrix (all 5 routing branches and boundary values around `0.78`).
     - SSE stage-by-stage run streaming events.
     - Agreement Rate and Override Rate calculations.
     - Append-only `audit_events` invariants (verifying no mutation or deletion of prior events).
2. **React Reviewer Pass:**
   - Dedicated read-only React Reviewer pass against [`docs/REACT_GUARDRAILS.md`](REACT_GUARDRAILS.md) returning `Verdict: PASS` with all findings resolved.
3. **Local Browser Verification:**
   - Full browser walkthrough across all 5 workflows (`W1`–`W5`) in both zero-key **Demo Mode** and live **`GEMINI_API_KEY` mode**, verifying visual fidelity against [`docs/DESIGN.md`](DESIGN.md), keyboard shortcuts, `prefers-reduced-motion`, zero console errors, zero hydration errors, and zero uncaught page errors.
4. **User Local Sign-Off:**
   - Numbered local verification steps provided to and confirmed by the user prior to pushing to GitHub.

## 7. Phased Build Plan

- **Phase 1: Scaffold, DB & Seed:** Initialize Next.js App Router + TypeScript + Tailwind, set up SQLite schema and migrations, implement CSV/JSONL parser, and load the 18-row seed dataset.
- **Phase 2: Hybrid Evaluator & Tests:** Implement deterministic rule engine, Zod judge schema, Demo Evaluator, Gemini `@google/genai` adapter, fail-closed router, agreement math, and Vitest unit/integration suite.
- **Phase 3: API Routes & Studio UI:** Build Next.js API endpoints and UI pages for Datasets, Rubric Builder & Runs, Keyboard-First HITL Review Queue, Run Comparison Dashboard, Audit Log viewer, and Gold/Audit exports.
- **Phase 4: E2E Verification & Tag:** Run full automated tests, verify Demo Mode and Live Gemini Mode in browser with zero console errors, confirm `npm run build`, and tag `v0.1.0-poc`.
