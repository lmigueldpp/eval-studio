# Design System & Visual Architecture: Eval Studio

- **Status:** Design Baseline v1
- **Aesthetic:** Dark Biometric Instrument Panel + Spatial Pipeline Telemetry
- **Target Runtime:** Next.js App Router + Tailwind CSS + Custom SVG Instruments

---

## 1. Visual Direction (Dark Biometric Instrument Panel)

Eval Studio treats AI evaluation reliability like a clinical telemetry console rather than a generic SaaS admin dashboard. The interface draws directly from the **Neka UI Health Monitoring Dashboard** (RonDesignLab) reimagined in **dark mode**, paired with a **real-time spatial stage-to-stage pipeline graph** (Navexa-style glowing flow tracks + a collapsible live row stream panel).

### Anti-Slop Design Principles

- **Clinical precision over decoration:** Every visual element encodes live system telemetry (pass stability, human-LLM agreement, escalation risk, audit immutability). No decorative filler cards, fake charts, or marketing gradients.
- **Generous breathing room:** Wide obsidian negative space (`#080A0D`), restrained hairline dividers (`rgba(255, 255, 255, 0.06)`), and uncluttered glass surfaces let oversized metrics and live pipeline motion breathe.
- **Oversized hairline numerals:** Hero biometric values render in light geometric sans (`font-weight: 300`, `tabular-nums`) paired with subtle `11px-12px` uppercase tracked micro-labels.
- **Atmospheric radial glows:** Status warmth comes from deep, localized mist glows behind focal SVG instruments (`#162C22`, `#2E2312`, `#2E1418`), never heavy drop shadows or glowing borders.
- **Zero AI clichés:** Strictly no neon-purple/cyan gradients, no sparkle icons, no chat-bubble chrome, and no generic SaaS card grids.

---

## 2. Dark Theme Color & Surface Tokens

### Canvas, Surfaces & Borders

| Token | Value | Usage |
| :--- | :--- | :--- |
| `--bg-canvas` | `#080A0D` | Deep Obsidian root viewport canvas |
| `--bg-surface` | `#0F1318` | Solid elevated panels, split-pane containers |
| `--bg-glass` | `rgba(17, 22, 28, 0.72)` | Translucent floating navigation pill, overlays (`backdrop-filter: blur(12px)`) |
| `--border-hairline` | `rgba(255, 255, 255, 0.06)` | Primary `1px` structural borders, SVG grid hairlines |
| `--border-hairline-active` | `rgba(255, 255, 255, 0.14)` | Hover/selected card outlines, focus containers |
| `--text-primary` | `#F3F4F6` | Display numerals, primary copy, active tab labels |
| `--text-secondary` | `#9CA3AF` | Judge rationale, row excerpts, metadata values |
| `--text-muted` | `#6B7280` | `11px-12px` micro-labels, inactive axes, timestamps |

### Biometric Atmospheric States

| Semantic State | Radial Mist Glow | Hairline Stroke | Luminous Focal Node | Evaluation Meaning |
| :--- | :--- | :--- | :--- | :--- |
| **Optimal / Grounded** | `#162C22` (Deep sage-emerald mist) | `#86EFAC` / `#C6F68D` | `#D9F99D` | `auto_approved`, `human_approved`, Gold Dataset verified, `Optimal` calibration |
| **Borderline / Watch** | `#2E2312` (Warm ochre-amber mist) | `#FCD34D` / `#F59E0B` | `#FDE68A` | Confidence `< 0.78`, `needs_review` escalation, calibration drift warning |
| **Violation / Critical** | `#2E1418` (Clinical crimson-coral mist) | `#FB7185` / `#F43F5E` | `#FDA4AF` | Deterministic rule failure, hallucination, `auto_rejected`, `human_rejected` |

### Typography Scale & Font Families

- **Display & UI Sans:** `Inter` or `Plus Jakarta Sans`
  - **Biometric Hero Numerals:** `44px-56px`, `font-weight: 300`, `line-height: 1`, `font-variant-numeric: tabular-nums`, tight tracking (`-0.03em`).
  - **Section / Card Headings:** `14px-16px`, `font-weight: 500`, `letter-spacing: -0.01em`.
  - **Micro-Labels & Stage Badges:** `11px-12px`, `font-weight: 500`, `text-transform: uppercase`, `letter-spacing: 0.08em`.
- **Monospace Telemetry:** `JetBrains Mono`
  - Used exclusively for row IDs (`ROW-014`), confidence scores (`0.74`), threshold constants (`0.78`), rubric weights (`0.35`), and audit event IDs/timestamps (`tabular-nums`).

---

## 3. Hero Component 1: Real-Time Stage-to-Stage Evaluation Pipeline Graph

The centerpiece of the **Pipeline** view is a spatial animated SVG circuit representing the fail-closed evaluation architecture in live execution.

### 6-Stage Spatial Topology

1. **Stage 1 — `Dataset Intake`:** Ingested CSV/JSONL or 18-row Enterprise Support & RAG QA seed batch enters the circuit.
2. **Stage 2 — `Stage 1: Deterministic Checks`:** Hard rule validation (non-empty output, banned phrases/PII patterns, numeric consistency, length/format bounds).
3. **Stage 3 — `Stage 2: Rubric LLM Judge`:** Structured Zod-validated evaluation across weighted criteria (Demo Evaluator or Gemini Live).
4. **Stage 4 — `Confidence Gate (< 0.78)`:** Fail-closed threshold splitter checking deterministic status, schema validity, `confidence >= 0.78`, and `total_score >= pass_threshold`.
5. **Stage 5 — Split Routing Branches:**
   - **Upper Emerald Track:** `Auto-Approved` -> `Gold Dataset` (clean passes with `confidence >= 0.78` and deterministic pass).
   - **Lower Amber/Coral Track:** `HITL Review Queue` -> `Human Triage (A / R / E)` -> branches to `Gold Dataset` (`human_approved` / edited Golden Answer) or `Rejected` (`human_rejected` / `auto_rejected`).
   - *Fail-Closed Shortcut:* Deterministic rule failures and Zod/API parse errors route directly along the lower coral/amber bypass track into `HITL Review Queue` without ever touching `Auto-Approved`.
6. **Stage 6 — Bottom Spine (`Immutable Audit Ledger`):** A horizontal append-only spine running beneath the graph; every stage transition, routing decision, and human action drops a crisp vertical pulse line onto the ledger spine.

### Live SSE Packet Motion (`/api/runs/[runId]/stream`)

- During an active evaluation run, the backend streams per-row stage transitions over **Server-Sent Events (`SSE`)**.
- Each row renders as a luminous SVG packet traveling smoothly along the active cubic Bezier track from stage to stage:
  - **Emerald (`#86EFAC` / `#D9F99D`)** for clean passes entering `Auto-Approved` -> `Gold Dataset`.
  - **Amber (`#FCD34D` / `#F59E0B`)** for low-confidence (`< 0.78`) or borderline rows escalating to `HITL Review Queue`.
  - **Coral (`#FB7185` / `#F43F5E`)** for deterministic rule failures or parse/policy violations.
- Each stage node displays a live tabular counter (`queued`, `active`, `completed`), subtle radial mist pulse on hit, and stage latency/mode indicator.

### Docked Left-Hand Live Row Stream Panel

- **Collapsible panel** docked alongside the spatial SVG graph (toggleable via keyboard/button without losing stream subscription).
- **Filter tabs:** `All`, `Passed`, `Escalated`, `Rule Fail`.
- **Row telemetry item:** External row ID (`JetBrains Mono`), mini confidence progress bar with `0.78` tick mark, weighted score, and current stage badge.
- **Interactive Path Highlight:** Selecting any row in the stream dims unrelated tracks and illuminates that specific row's exact traversed path through the 6 pipeline stages (including its vertical drop-line into the `Immutable Audit Ledger`).

---

## 4. Hero Component 2: Neka-Style Biometric Reliability Vitals

Positioned directly alongside/below the pipeline graph are four bespoke SVG telemetry instruments modeled on Neka UI's atmospheric health gauges:

### 1. Grounding & Pass Harmonics *(Blood Oxygen Style)*

- **Primary Metric:** Oversized `font-weight: 300` **Pass Rate** percentage (`tabular-nums`) + semantic status badge (`Optimal` / `Watch` / `Critical`).
- **SVG Visualization:** Intertwining hairline sine-wave harmonics across a `1` to `100` horizontal scale inside a deep sage-emerald radial mist (`#162C22`, shifting to amber/coral if pass rate degrades).
- **Signal Encoding:** Wave coherence and phase alignment reflect per-row score variance and deterministic stability, anchored by luminous start and end dots (`#D9F99D`).

### 2. Calibration Orbit *(Heart Age Style)*

- **Primary Metric:** **Human-LLM Agreement Rate** percentage + signed delta vs. previous run (e.g., `+4.2% vs Run v1` in `JetBrains Mono`).
- **SVG Visualization:** Fine wireframe orbital / Lissajous rings converging toward a glowing focal node plotted along a bottom `Drifting <-> Calibrated` horizontal axis.
- **Signal Encoding:** Ring eccentricity and node position reflect calibration convergence (high agreement pulls the focal node cleanly toward `Calibrated` inside emerald mist; high override rate shifts the node toward `Drifting` in amber mist).

### 3. Escalation & Risk Arc *(Inflammation `hs-CRP` Style)*

- **Primary Metric:** **Escalation / Override Index** (`needs_review` share and human reversal ratio).
- **SVG Visualization:** Concentric dashed and solid radar threshold arcs segmented into four labeled zones: `Optimal · Low · Elevated · Critical`.
- **Signal Encoding:** A single active glowing indicator dot sits on the calibrated arc segment corresponding to current escalation/risk pressure, tinted emerald, amber, or coral by threshold zone.

### 4. Gold & Audit Pulse Cards *(Bloodwork / Measurements Style)*

- **Layout:** Two compact, stacked or paired atmospheric cards sharing the bottom instrument slot:
  - **Verified Gold Dataset Card:** Concentric geometric rings framing total verified Gold rows (`is_gold = true`) and human-promoted vs. auto-approved breakdown.
  - **Audit Ledger Pulse Card:** Subtle funnel waveform framing total append-only `audit_events` count, latest event type, and monotonic timestamp (`tabular-nums`).

---

## 5. Navigation & Layout (4 Focused Views)

### Top Floating Pill Navigation

A single minimal floating pill centered at the top of the viewport (`--bg-glass`, `1px` hairline border `--border-hairline`), paired with a compact active-dataset & evaluator-mode pill (`Demo Evaluator` vs `Gemini Live`):

1. **`Pipeline`**
   - Real-Time Stage-to-Stage SVG Pipeline Graph + Collapsible Left-Hand Live Row Stream Panel + 4 Biometric Reliability Vitals + Quick Dataset Intake / 18-row Seed launcher.
2. **`Review Queue`**
   - Keyboard-first HITL Split Pane:
     - **Left Context Pane:** Input prompt, retrieved grounding context (with highlighted policy/numeric spans), candidate model output, and optional pre-existing reference answer.
     - **Right Decision Pane:** Deterministic pre-check pass/fail badges, 4-criterion rubric score bars, judge rationale, confidence gauge relative to `0.78`, current routing status, and action bar (`A` Approve, `R` Reject, `E` Edit Golden Answer, `N`/`P` Navigate).
3. **`Rubric & Runs`**
   - Interactive Rubric Builder: 4 criterion weight controls (summing/normalized cleanly), pass cutoff slider, confidence threshold slider (`0.78` default), deterministic rule toggles, `auto_reject_high_confidence` toggle, and Demo/Gemini mode switch.
   - Side-by-side **Run v1 vs Run v2** comparison showing Pass Rate, Escalation Rate, Agreement Rate, Override Rate, and per-row routing shift matrix.
4. **`Audit & Export`**
   - Filterable, strictly read-only **Immutable Audit Timeline** (`audit_events` grouped/filterable by run, actor `system | judge | human`, event type, and row ID).
   - One-click export triggers: **Gold Dataset (`JSONL` / `CSV`)** and **Audit Report (`JSON`)**.

---

## 6. Motion & Accessibility

### 60fps Motion Discipline

- Animate only GPU-composited properties (`transform`, `opacity`) and lightweight SVG `stroke-dashoffset` / CSS `offset-path` motion so live SSE streams run at a steady 60fps without layout thrashing.
- Keep ambient harmonic waves subtle and low-amplitude so they convey live instrumentation without distracting reviewers reading text.

### `prefers-reduced-motion` Fallback

- Wrap all continuous wave oscillations, orbital rotations, and SVG packet travel animations in `@media (prefers-reduced-motion: no-preference)`.
- Under `prefers-reduced-motion: reduce`, render crisp static illuminated SVG tracks, directional arrowheads, stationary focal dots, and instantaneous stage badge updates.

### Contrast & Keyboard Accessibility

- Maintain **WCAG AA** contrast ratios across all text, numeric readouts, micro-labels, and semantic status badges on `#080A0D` and `#0F1318` surfaces (including mist overlays).
- Every interactive control, filter tab, row stream item, and pipeline node is keyboard focusable with a clear high-contrast focus ring (`:focus-visible`) and explicit accessible name.
- Global Review Queue shortcuts (`A`, `R`, `E`, `N`, `P`) expose `aria-keyshortcuts`, show subtle keycap hints, and automatically yield whenever focus is inside an `<input>`, `<textarea>`, `<select>`, or `[contenteditable]` element (such as the Golden Answer editor).
