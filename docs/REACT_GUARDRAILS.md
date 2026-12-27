# React 19 Engineering Guardrails & Pre-Push Quality Gate

These rules are mandatory for every UI component, hook, context provider, and route built in Eval Studio (`Next.js App Router + React 19 + TypeScript + Tailwind CSS + Vitest`). Follow them from the initial design of every milestone—not as an afterthought before commit.

---

## 1. React 19 & Composition Rules

- **React 19 primitives:**
  - Pass `ref` directly as a regular prop (destructure it or spread `...props`); **never** introduce new `forwardRef` wrappers.
  - Prefer `use(Context)` over `useContext(Context)` in new components and hooks.
- **Explicit variants over boolean/mode explosions:**
  - Never add boolean or mode props that alter **what a component renders or how it behaves** (e.g., `isCompact`, `mode="edit"`, `withFooter`).
  - If callers need different structure, compose from explicit compound parts. If there are fixed shapes, export distinct named components sharing parts (e.g., `PipelineCompactCard` vs `PipelineExpandedCard`).
  - Style-only `cva` variants (`variant`, `size`) and native element states (`disabled`, `checked`, `open`) are fine.
- **Compound components over slot-prop bags:**
  - Use compound parts (`Card`, `CardHeader`, `CardBody`, `CardFooter`) sharing parent state through context rather than prop-drilled slot bags (`header={...} footer={...}`) or `renderX` props.
  - Prefer `children` for caller-placed content. Use a render prop only when a component hands item/telemetry data back to the caller—and when passing a component-like element (e.g., custom chart tooltip or SVG marker), pass a JSX element (`tooltip={<StageTooltip />}`), never an inline arrow function.
  - **Never** rebuild a component by walking `children` and inspecting `child.type === SomePart`; it breaks as soon as a part is wrapped.
- **No hidden modes or ignored props:**
  - Never branch behavior by inspecting `className` substrings or magic props.
  - Every prop accepted in a component's TypeScript interface must be honored by every branch of that component.
- **Decide once, high in the tree:**
  - Choose layout, evaluator mode (`Demo` vs `Gemini`), or view variants once at the page/feature boundary rather than scattering `if (mode === ...)` checks across leaf components.
- **Wrapped & primitive components:**
  - Destructure only what the wrapper uses and spread remaining props—including `ref`, `id`, `disabled`, `required`, `name`, `aria-*`, `data-*`, and `data-testid`—onto the underlying interactive element.
  - **Combine event handlers; never overwrite them.** If both the wrapper and caller supply `onClick`, `onChange`, `onBlur`, or `onFocus`, invoke both.
  - Never pass `defaultValue` / `defaultChecked` alongside `value` / `checked`, and never mix controlled/uncontrolled state via `value ?? internalState`.
  - Do not wrap clickable table/stream rows in `<label>` elements that double-fire input clicks.
  - Ensure any portaled menus, tooltips, or listboxes remain clickable inside modal dialogs (`pointer-events` safe).

---

## 2. State, Context & Re-Render Discipline

- **One injection path:**
  - Once a context provider owns state, actions, or an API/SSE client (e.g., `EvalRunProvider`, `ReviewQueueProvider`), every descendant reads from that provider via its hook—never prop-drill the same dependency alongside the provider. Page props shrink to route/identity params only.
- **Small memoized context interface (`{ state, actions, meta }`):**
  - Shape provider context as `{ state, actions, meta }` and wrap the value in `useMemo` so consumers do not re-render when unrelated parent state changes, and Vitest tests can swap the provider cleanly.
- **Stable callbacks:**
  - Wrap callbacks returned by custom hooks or providers in `useCallback` (or consume them with `useEffectEvent` inside effects) so downstream effects never re-run on function identity churn.
- **No components defined inside components:**
  - Never define a React component function inside another component's render body, and never pass an inline arrow where a component type is expected (remounts state and SVG animations on every render).
- **CSS for transient UI states:**
  - Keep hover, focus, active press, and row-highlight micro-transitions in CSS (`:hover`, `:focus-visible`, `group-hover`, `data-[selected=true]`) rather than React `useState`.
- **Effects, observers & SSE cleanup:**
  - Every `useEffect` that opens an `EventSource` (e.g., `/api/runs/[runId]/stream`), registers a window/document listener, starts a timer, or attaches a `ResizeObserver` **must** return a deterministic cleanup (`es.close()`, `removeEventListener`, `clearTimeout`, `observer.disconnect()`).
  - Never attach `ResizeObserver`s or effects in branches that do not use their output.
  - **Never trigger side effects during render** (including inside `useState` initializers—no `fetch`, no `localStorage` writes, no mutating external stores).
- **Allocation-free `useSyncExternalStore` snapshots:**
  - Snapshot selectors passed to `useSyncExternalStore` must be O(1) or allocation-free (e.g., `for...of` with early return or cached reference)—never return fresh objects/arrays via `.map()`, `.filter()`, or object spread inside `getSnapshot`.
- **Global listeners register once:**
  - Global keyboard shortcut listeners (e.g., Review Queue `A`, `R`, `E`, `N`, `P`) register once on mount and read latest state at event time via ref or `useEffectEvent`—never tear down and re-register on every row selection change.
  - Always ignore shortcut keystrokes when focus is inside `<input>`, `<textarea>`, `<select>`, or `[contenteditable="true"]`, or when modifier keys (`Cmd`/`Ctrl`/`Alt`) are held.
- **Single cross-cutting fetch error boundary:**
  - HTTP status checking, JSON error parsing, and shared failure handling belong in a single fetch wrapper (`src/lib/api-client.ts`), not duplicated or silently swallowed in individual component `catch` blocks.

---

## 3. Hooks, Dates, TypeScript & Accessibility

- **Hook call order:** Never call hooks conditionally, inside loops, or after an early `return`.
- **Safe date & timestamp parsing:**
  - Parse and format SQLite/ISO-8601 UTC timestamps explicitly; never pass bare `YYYY-MM-DD` strings to `new Date(...)` (which parses as UTC midnight and shifts day in local timezones).
- **Stable list keys:**
  - Never use array index (`index`) as a React `key` on lists that can filter, sort, stream, or reorder (always use `row.id`, `event.id`, or `criterion.key`).
- **Strict TypeScript:**
  - Zero `any` and zero `as unknown as T` double-casts. Narrow `unknown` inputs explicitly with Zod or type guards.
- **Accessibility (WCAG AA):**
  - Every interactive control (`<button>`, link, toggle, row stream selector, SVG interactive node) has an explicit accessible name (`aria-label` or visible text) and keyboard focusability.
  - Never place buttons inside `<label>` elements or dialog headings, never nest interactive elements, never render focusable elements with no action, and always preserve valid ARIA structures (`role="row"` / `role="gridcell"`, `aria-live="polite"` for live SSE status announcements).

---

## 4. Scope & Zero-Slop Hygiene

- **Focused, reviewable milestones:**
  - Keep each milestone/PR focused on one coherent concern and under **~1,500 changed lines and ~40 files** (excluding lockfiles and screenshots). Propose a split before exceeding this bound.
- **Read call sites before editing shared UI:**
  - Before modifying any shared primitive or hook, `grep` all imports and inspect every caller.
- **Zero dead code:**
  - Zero unused exports, unused imports, orphaned components, or speculative abstractions.

---

## 5. Mandatory Pre-Push Quality Gate

**Nothing pushes to GitHub unverified.** Every UI or full-stack milestone must pass all four gates sequentially before any `git push`:

1. **Automated Verification (0 errors):**
   - `npm test` (Vitest unit, routing, math, and component tests) passes completely.
   - `npm run typecheck` (`tsc --noEmit`) passes with 0 errors.
   - `npm run build` (`next build`) completes cleanly with 0 errors.
   - Unused-exports check passes with 0 dead exports.
2. **React Reviewer Pass (`Verdict: PASS`):**
   - Run a dedicated read-only React Reviewer inspection over the full diff and call sites against Sections 1–4 above, reporting findings in the standard format:
     ```text
     [BLOCKING | SHOULD-FIX | MINOR] <category> — <file path>:<line>
     What's wrong: <one or two sentences>
     Scenario: <concrete inputs or user steps -> wrong result>
     Fix: <concrete change>
     ```
   - Every `[BLOCKING]` and `[SHOULD-FIX]` finding must be fixed (or explicitly justified) before proceeding, ending with `Verdict: PASS`.
3. **Local Browser Verification:**
   - Run the app locally and walk every changed workflow (`W1`–`W5`) end to end in a real browser.
   - Verify visual craft against [`docs/DESIGN.md`](DESIGN.md) (dark obsidian tokens, biometric vitals, live SSE pipeline packets, collapsible row stream, `prefers-reduced-motion`, keyboard shortcuts `A`/`R`/`E`/`N`/`P`).
   - Confirm zero browser console errors, zero React hydration mismatches, and zero unexpected network/4xx/5xx errors.
4. **User Local Sign-Off:**
   - Provide numbered local verification steps (command to start, exact screens/actions to inspect, and expected behavior) so the user can sign off locally before pushing to GitHub.
