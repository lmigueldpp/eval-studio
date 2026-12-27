# Product & Architecture Memo: Eval Studio

- **Status:** Planning Baseline v1
- **Date:** 2026-12-27
- **Stack:** Next.js (App Router, TypeScript) + SQLite + Gemini / Demo Mode

## 1. Core Thesis

Frontier models rarely fail in enterprise production because of weak prompts or insufficient parameter counts. As Scale AI and Alexandr Wang have demonstrated across enterprise deployments, production reliability breaks down because of bad training and evaluation data, missing or ambiguous rubrics, and the absence of closed evaluation loops.

Shipping reliable AI systems requires three structural guarantees:

- **Hybrid scoring:** Deterministic rules catch exact structural, numeric, and policy violations before an LLM judge evaluates nuanced reasoning.
- **Confidence-gated Human-in-the-Loop (HITL) escalation:** Low-confidence, invalid, or rule-failed outputs never auto-pass; they route fail-closed to human reviewers.
- **Immutable auditability into a Gold Dataset:** Every automated score and human override is recorded permanently so verified corrections accumulate into a reusable Gold Dataset for regression testing and future model iteration.

## 2. The Problem

Engineering teams commonly get trapped in one of three failure modes when shipping LLM features:

- **Eyeballing 5 outputs and shipping blind:** Ad-hoc vibe checks miss subtle hallucinations, policy drift, and arithmetic errors across edge cases.
- **Pure LLM-as-a-Judge:** Asking a model to grade another model without deterministic guardrails or confidence thresholds causes silent failures on schema violations, edge-case math, and overconfident hallucinations.
- **Pure manual review:** Requiring humans to inspect every model output does not scale and wastes reviewer attention on clear passes.

Eval Studio bridges this gap by automating high-confidence, rule-compliant checks while routing uncertain or failed rows to a fast, keyboard-driven human triage workflow.

## 3. Exactly What Eval Studio Is (The 5-Step Core Loop)

Eval Studio executes a strict five-stage reliability loop inside a single local workspace:

1. **Ingest:** Upload CSV or JSONL evaluation records (validated against a strict row schema) or load the pre-seeded 18-row Enterprise Support & RAG QA dataset.
2. **Evaluate:** Run a two-stage evaluation pipeline on every row. Stage 1 runs hard deterministic checks (required fields, banned patterns, numeric/format bounds, JSON/schema rules). Stage 2 invokes a structured, Zod-validated rubric judge via Gemini (`@google/genai`) or an offline zero-key Demo Evaluator.
3. **Gate & Escalate:** Apply fail-closed routing rules. Any row with confidence `< 0.78` (configurable), any deterministic check failure, or any judge API/parse error is routed directly to the Human Review Queue (`needs_review`).
4. **Review & Promote:** Triage escalated rows in a keyboard-first split-pane workspace (`A` Approve, `R` Reject, `E` Edit Golden Answer, `N`/`P` Navigate). Verified decisions promote clean, corrected records into the Gold Dataset.
5. **Measure & Audit:** Track Pass Rate, Escalation Rate, Human-LLM Agreement Rate, and Override Rate across versioned rubric runs. Every automated decision and human action writes an append-only row to SQLite `audit_events`, and teams can export both the Gold Dataset (JSONL/CSV) and the Audit Report (JSON).

## 4. Target Audience & Portfolio Signal

Eval Studio is built for technical leaders, AI engineering hiring managers, and applied ML teams evaluating production AI judgment.

- **Zero-key 60-second demo:** Evaluators can clone, start the app, and run the complete 5-step loop immediately in offline Demo Mode without provisioning API keys or cloud infrastructure.
- **Live Gemini BYOK support:** Providing a `GEMINI_API_KEY` switches seamlessly to live structured judging via `@google/genai` using the exact same Zod contract and routing engine.
- **Signal:** Demonstrates systems thinking around data quality, fail-closed safety boundaries, rubric calibration, and measurable human-AI agreement rather than a wrapper around a prompt.

## 5. Architecture & Key Tradeoffs

- **Next.js App Router + Embedded SQLite:** A single full-stack TypeScript process backed by local SQLite eliminates Docker Compose sprawl, external database dependencies, and network latency during local evaluation and demos. Tradeoff: single-node local concurrency, intentionally scoped out of multi-tenant SaaS.
- **Zod Fail-Closed Judge Contract:** The LLM judge must return strict structured JSON conforming to a Zod schema (per-criterion scores, overall confidence in `[0, 1]`, and rationale). Any malformed output, timeout, or schema mismatch forces escalation (`needs_review`) instead of retrying silently into a pass.
- **Append-Only Audit Log:** `audit_events` is strictly insert-only. Human overrides never delete or overwrite the original automated evaluation; both the prior automated verdict and the human decision remain queryable for agreement and calibration metrics.
- **Demo Mode Parity with Live Gemini:** The offline Demo Evaluator executes the exact same deterministic pre-checks, routing policy, confidence gating, and Zod schema validation as the live Gemini judge. It produces deterministic, realistic scoring behavior (including intentional low-confidence edge cases) so every UI workflow and test invariant works identically with or without an API key.

## 6. North-Star Success Criteria

- **Speed to proof:** A first-time user completes the full 5-step loop (ingest/seed, run eval, triage queue, promote to Gold, inspect audit & export) in under 60 seconds with zero API keys.
- **100% fail-closed routing:** Zero rows with deterministic failures, parse errors, or `confidence < threshold` are ever auto-approved.
- **100% immutable audit coverage:** Every evaluation run, routing decision, human verdict, and golden-answer edit produces a verifiable, timestamped `audit_events` record.
