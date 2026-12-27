# Eval Studio

A Human-in-the-Loop Data & Eval Studio combining deterministic checks, structured LLM rubric judging, confidence-gated human review, and an immutable audit trail.

**Status:** Phase 0, Planning & Scope Lock (no application code yet).

## North-Star Documentation

- [Product & Architecture Memo](docs/MEMO.md)
- [POC Specification & Exit Criteria](docs/POC.md)
- [What This Will Not Be (Non-Goals)](docs/NON_GOALS.md)
- [Design System & Visual Architecture](docs/DESIGN.md)
- [React 19 Guardrails & Pre-Push Quality Gate](docs/REACT_GUARDRAILS.md)

## Planned Stack

- **Framework:** Next.js (App Router, TypeScript)
- **Styling:** Tailwind CSS
- **Storage:** SQLite (local embedded database, append-only audit log)
- **Evaluation:** `@google/genai` (Gemini BYOK) + zero-key deterministic Demo Evaluator
- **Testing:** Vitest
