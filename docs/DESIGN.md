# Design System & Visual Architecture: Eval Studio

- **Status:** Design Baseline v3 (Locked)
- **Aesthetic:** Pure Monochrome Precision Workbench (`03 HUD` Hardware Console)
- **Target Runtime:** Next.js App Router (React 19) + Tailwind CSS v4 + Hybrid SVG/DOM & HiDPI Canvas 2D

---

## 1. Visual Direction (Pure Monochrome Hardware Console)

Eval Studio treats AI evaluation reliability like a clinical monochrome telemetry instrument rather than a generic SaaS admin dashboard. Every surface, control, and data readout relies strictly on luminance, hairline geometry, typography, and motion—never decorative color.

### Monochrome & Anti-Slop Principles

- **Zero rainbow/neon status pills:** Status semantics are encoded through luminance, crisp geometric glyphs, borders, and hatching (`■ PASS`, diagonal-hatched `◐ ESC`, inverted `◆ FAIL`, `■ APPROVED`, `× REJECTED`), never green/amber/red/purple fills.
- **Zero `9999px` pill buttons:** Interactive controls use sharp `2px`/`3px` industrial corners (`--radius-ctrl: 2px`), segmented recessed trays (`--radius-tray: 2px`), and physical keycap indicators (`⌘K`).
- **Clinical density in a single desktop screen (`100vh`):** On desktop (`>= 1024px` width and `>= 700px` height), the workbench locks to `100vh` with internal panel scrolling rather than page-level scrolling.
- **Zero AI clichés:** Strictly no neon gradients, no sparkle icons, no glassmorphic blur soup, and no marketing card grids.

---

## 2. Monochrome Color & Surface Tokens

### Surfaces, Borders & Text Luminance Hierarchy

| Token | Value | Usage |
| :--- | :--- | :--- |
| `--bg-void` | `#050505` | Deep root viewport canvas, top header, bottom HUD dock safe zone |
| `--bg-well` | `#0A0A0B` | Recessed trays, panel headers, stream drawer, keycap bases |
| `--bg-surface-1` | `#111113` | Primary telemetry cards, split-pane containers, pipeline stage canvas |
| `--bg-surface-2` | `#18181B` | Active tray buttons, selected rows, elevated surfaces |
| `--border-subtle` | `#1F1F23` | Primary `1px` structural hairlines and SVG grid tracks |
| `--border-interactive` | `#2E2E32` | Interactive control borders, recessed tray outlines, keycap rims |
| `--border-active` | `#52525B` | Hover/focused border emphasis and active container edges |
| `--text-muted` | `#71717A` | `9px–10px` micro-labels, indices, inactive axes, timestamps |
| `--text-secondary` | `#A1A1AA` | Judge rationale, row excerpts, metadata values, inactive tabs |
| `--text-primary` | `#EDEDEF` | Primary body copy, row titles, readable evaluation content |
| `--text-peak` | `#FFFFFF` | Hero numerals, active buttons (`RUN EVAL`), focal canvas dots |

### Monochrome Status Tags

| Semantic State | Visual Treatment | Tag Format | Evaluation Meaning |
| :--- | :--- | :--- | :--- |
| **Auto-Pass / Grounded** | Hairline `#2A2A2E` border, `#A1A1AA` text | `■ PASS` | `auto_approved`, deterministic checks pass, `confidence >= threshold` |
| **Escalated / Watch** | Dashed `#71717A` border, `45deg` diagonal hatch (`rgba(255,255,255,0.06)`), `#EDEDEF` text | `◐ ESC` | `needs_review` escalation (`confidence < 0.78` or borderline) |
| **Deterministic / Hard Fail** | High-contrast inverted `#FFFFFF` background, `#050505` bold text, `2px` left white rail | `◆ FAIL` | Deterministic rule failure, schema/API error, or violation |
| **Human Approved** | Solid `#18181B` fill, `#52525B` border, `#FFFFFF` text | `■ APPROVED` | `human_approved` / promoted to Gold Dataset |
| **Rejected** | `#0A0A0B` fill, `#2E2E32` border, `#71717A` strikethrough text | `× REJECTED` | `human_rejected` or `auto_rejected` |

### Typography (`Geist` + `Geist Mono`)

- **UI & Display Sans (`Geist` / `--font-sans`):**
  - **Biometric Hero Numerals:** `30px` (`22px` in paired subcards), `font-weight: 300`, `line-height: 1`, `letter-spacing: -0.025em`, `font-variant-numeric: tabular-nums`.
  - **Body & Row Excerpts:** `11px–13px`, crisp `-webkit-font-smoothing: antialiased`.
- **Telemetry Monospace (`Geist Mono` / `--font-mono`, `tabular-nums`):**
  - **Top/Bottom HUD & Panel Headers:** `9px–11px`, uppercase, `letter-spacing: 0.05em–0.09em`.
  - **Data Identifiers & Constants:** Row IDs (`ROW-001`..`ROW-018`), confidence values (`0.78`), rubric weights (`0.35`), and audit event IDs (`AUD-0018`).

---

## 3. Locked Navigation Shell (`03 HUD` — Corner Hardware HUD Dock)

The application chrome uses a fixed **`03 HUD`** hardware frame around the flex viewport:

1. **Flush `42px` Top Header (`#050505`, `1px` `#1F1F23` bottom border):**
   - **Left Cluster:** `EVAL.STUDIO` wordmark `/` active run & mode label (`RUN-001 · DEMO`) + dataset pill (`18 ROWS`).
   - **Right Cluster:** `DEMO | GEMINI` segmented mode tray, `⌘K` palette keycap button, and inverted `#FFFFFF` `RUN EVAL` primary button (`2px` radius).
2. **Reserved `52px` Bottom Hardware HUD Dock (`#050505`, `#121215` top hairline):**
   - Centered floating dock (`#0A0A0B`, `1px` `#2E2E32` border, `2px` radius) housing the 4 numbered views plus key hints (`1–4` & `⌘K`):
     - `[01] PIPELINE` — Live Vitals + Row Stream + Spatial Pipeline Graph
     - `02 QUEUE` — Keyboard-First HITL Review Split Pane (with pending badge count)
     - `03 RUBRIC` — Weighted Rubric Builder, Confidence Gate & Run v1 vs v2 Comparison
     - `04 AUDIT` — Immutable `audit_events` Ledger & Gold/Audit Exports

---

## 4. One-Screen (`100vh`) Pipeline Layout

View `01 PIPELINE` fits cleanly within the `100vh` desktop viewport in two vertical bands:

### Top Band: 4 Monochrome HiDPI Canvas 2D Biometric Vitals (`148px` fixed height)

Arranged in a 4-column grid (`12px` gap, responsive 2-column / 1-column fallback below `1024px` or `700px` height):

1. **`01 // PASS & GROUNDING` (Harmonics):**
   - Hero pass rate percentage (`tabular-nums`) + `AVG GRD` delta.
   - HiDPI Canvas 2D intertwining **Hann-coupled sine waves** (`sin(pi * u)` envelope) modulated by average grounding score, anchored by luminous `#FFFFFF` endpoint dots.
2. **`02 // CALIBRATION ORBIT` (3D Euler Wireframe):**
   - Human-LLM agreement percentage + signed delta / reversal count.
   - HiDPI Canvas 2D **3D Euler wireframe** orbital rings sorted via painter's algorithm (`z`-depth alpha), paired with a bottom `DRIFTING <-> CALIBRATED` axis indicator dot.
3. **`03 // ESCALATION INDEX` (Radar Arcs):**
   - Escalation ratio (`0.00–1.00`) + pending queue count.
   - HiDPI Canvas 2D concentric semicircular **radar arcs** with 12 calibrated tick marks, dynamic sweep indicator, and four zone labels (`OPT · LOW · ELEV · CRIT`).
4. **`04A // GOLD DATASET` + `04B // AUDIT LEDGER` (Paired Telemetry Stack):**
   - **04A Gold Dataset:** Verified gold fraction (`auto` + `human` breakdown) alongside HiDPI Canvas 2D **concentric telemetry rings** with completion arc.
   - **04B Audit Ledger:** Total `audit_events` count and latest event tag alongside HiDPI Canvas 2D **isometric funnel ellipses** pulsing downward.

### Bottom Workspace: Live Row Stream + Spatial Pipeline Graph

A two-column split (`310px` left stream, collapsible to a `44px` vertical rail, + `1fr` right pipeline graph):

1. **Compact Self-Scrolling Live Row Stream (`34px` rows):**
   - Filter tray: `ALL | PASS | ESC | FAIL`.
   - Quick-jump range tray: `1–10 | 11–18 | ALL`.
   - Each `34px` row displays external row ID (`ROW-001`), excerpt title, mini confidence bar with `0.78` threshold tick, numeric confidence, and monochrome status tag (`■ PASS`, `◐ ESC`, `◆ FAIL`).
   - Hovering or clicking a row isolates its exact traversed path in the pipeline graph.
2. **Spatial Pipeline Graph (Hybrid Static SVG/DOM + HiDPI Canvas 2D):**
   - **Static Layer (SVG + DOM Stage Nodes):** 9 stage nodes (`01 INTAKE`, `02 DETERMINISTIC`, `03 RUBRIC JUDGE`, `04 CONF GATE`, `05A AUTO-PASS`, `05B HITL QUEUE`, `06 HUMAN TRIAGE`, `OUT GOLD DATA`, `OUT REJECTED`), `#1F1F23` cubic Bézier tracks, dashed fail-closed bypass tracks, and dashed vertical drop lines to the bottom `IMMUTABLE AUDIT LEDGER` spine.
   - **Dynamic Layer (HiDPI Canvas 2D):**
     - **160-step arc-length parameterized cubic Bézier LUT** (`buildBezierLUT` / `evalLUT`) driving smooth comet-trail packet motion along active paths from SSE run transitions.
     - **Exponential-decay path isolation** (`1 - Math.exp(-14 * dt)` lerp) smoothly illuminating the selected row's exact route while dimming unrelated tracks.
     - **Audit spine tick drops:** Vertical `#FFFFFF` pulses dropping onto the bottom audit spine as rows settle or receive human triage.
   - **Single-Line Telemetry Strips:** `IMMUTABLE AUDIT LEDGER` latest event strip (`32px`) and `Path Inspector` strip (`32px`) with `INSPECT IN QUEUE ->` jump.

---

## 5. Motion, Contrast & Keyboard Accessibility

### Frame-Rate & `prefers-reduced-motion` Fallback

- All Canvas 2D vitals and pipeline animations run on `requestAnimationFrame` clamped to `dpr <= 2`, updating purely in GPU/Canvas memory without React layout thrashing.
- Under `prefers-reduced-motion: reduce`, continuous harmonic oscillation, Euler rotation, funnel drift, and packet travel stop (`decay = 1`, stationary focal markers, static illuminated tracks, instantaneous stage counts).

### WCAG AA Contrast & Keyboard Navigation

- `#EDEDEF` (`--text-primary`) and `#A1A1AA` (`--text-secondary`) maintain WCAG AA contrast on `#050505`, `#0A0A0B`, and `#111113` surfaces; inverted `◆ FAIL` tags (`#050505` on `#FFFFFF`) exceed AAA contrast.
- Every control, dock button, stream row, filter tray button, and pipeline node supports `:focus-visible` outlines and explicit accessible labels (`aria-label`, `aria-live="polite"` for SSE run updates).
- Global shortcuts:
  - Dock navigation: `1` (`Pipeline`), `2` (`Queue`), `3` (`Rubric`), `4` (`Audit`), and `Cmd/Ctrl+K` (Command Palette).
  - Review Queue (`02 QUEUE`): `A` (Approve), `R` (Reject), `E` (Edit Golden Answer), `N` / `P` (Next / Previous).
  - All single-key shortcuts automatically yield when focus is inside `<input>`, `<textarea>`, `<select>`, or `[contenteditable="true"]`, or when modifier keys (`Cmd`/`Ctrl`/`Alt`) are held.
