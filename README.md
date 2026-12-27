# Eval Studio

A Human-in-the-Loop Data & Eval Studio combining deterministic policy/schema checks, structured LLM rubric judging, confidence-gated human review, and an immutable audit ledger.

## Current Implementation

- **Framework & UI:** Next.js 15 App Router, React 19, TypeScript, Tailwind CSS v4 (`src/components/studio/`).
- **Monochrome `03 HUD` Workbench:**
  - `01 PIPELINE`: Four HiDPI Canvas 2D biometric vitals, collapsible live row stream (`1–10`, `11–N`, status filters), and interactive spatial pipeline topology with live SSE packet animation.
  - `02 QUEUE`: Keyboard-first HITL review split pane (`A`/`R`/`E`/`N`/`P` shortcuts) for escalated and borderline rows.
  - `03 RUBRIC`: Versioned weighted rubric builder, deterministic guardrails, confidence gate threshold, and baseline-vs-candidate run comparison.
  - `04 AUDIT`: Immutable `audit_events` ledger with filtering and JSONL/CSV Gold Dataset & JSON Audit exports.
- **Storage & Evaluation Engine:**
  - Embedded SQLite (`better-sqlite3`, WAL mode) with an append-only `audit_events` ledger.
  - Hybrid evaluator supporting zero-key deterministic `Demo` mode and BYOK `@google/genai` `Gemini` mode (set `GEMINI_API_KEY`), with fail-closed deterministic checks and confidence-gated routing.
  - Real-time Server-Sent Events (`/api/runs/[runId]/stream`) and REST API routes under `src/app/api/`.

## Documentation

- [Design System & Visual Architecture](docs/DESIGN.md)
- [React 19 Engineering Guardrails](docs/REACT_GUARDRAILS.md)
- [Product & Architecture Memo](docs/MEMO.md)
- [POC Specification & Exit Criteria](docs/POC.md)
- [What This Will Not Be (Non-Goals)](docs/NON_GOALS.md)

## Local Development & Verification

```bash
npm install
npm run dev
```

Run checks and production build:

```bash
npm run typecheck
npm test
npm run build
```
