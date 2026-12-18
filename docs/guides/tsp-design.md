# TSP design and real-client acceptance guide

This guide is the single owner for Tern Surface Protocol (TSP) product design methodology, three-axis capability verification, deterministic native entry gates, visual quality acceptance, and net-benefit evaluation in `dsh-pi-tui`.

- TSP runtime, focus, identity & evidence-tier contracts → [../tsp/foundation.md](../tsp/foundation.md)
- TSP integration overview & native surface contracts → [../tsp/overview.md](../tsp/overview.md), [../tsp/surfaces.md](../tsp/surfaces.md)
- General planning, drift & review rules → [./planning-and-review.md](./planning-and-review.md)
- General test types & observation rules → [./testing.md](./testing.md)
- Real Tern pane / GUI harness runbooks → [./tern-pane-testing.md](./tern-pane-testing.md), [./tern-gui-testing.md](./tern-gui-testing.md)

---

## 1. Design before components

For any new or refactored visible TSP UI, navigation, or user operation:

1. **Fix baseline & boundaries first**: read [../tsp/foundation.md](../tsp/foundation.md), [../tsp/overview.md](../tsp/overview.md), the owning surface contract in [../tsp/surfaces.md](../tsp/surfaces.md), and live production call chains (`src/tui/tsp/**`). Extract non-negotiable authority, modal, capability, and lifecycle boundaries before exploring component props. Never rewrite global Key/Focus/Scroll/Frame/Capability contracts from a single-panel experiment.
2. **Design user task, visual structure, responsive layout, and journeys** — never let a component inventory or LOC target drive product design.
3. **Freeze design with Owner acceptance** (§4) before implementation.
4. **Verify load-bearing capabilities** against the pinned SDK, real Tern client build, and production call chain (§2).
5. **Implement and qualify** with real client evidence, business `source → decision → sink` proof, and Owner Visual Acceptance where applicable.

- **Exemption (`DESIGN_GATE: NOT_APPLICABLE`)**: admissible only for pure copy fixes, non-semantic styling fixes inside an already-frozen component, or non-UI Foundation fixes (state reason + minimal verification). **MUST NOT** disguise page/button shape, read/write location, semantics, or primary-journey changes as trivial diffs.
- Reuse existing applicable Owner decisions without re-asking. When physical GUI is unavailable during design, deliver sketches explicitly marked `DESIGN MOCK` / `DESIGN_ASSUMPTION` / `GUI_NOT_VERIFIED` — never pass a text widget list off as a mock or claim live pass.

---

## 2. Exact TSP baseline and three-axis capability truth

In addition to [./planning-and-review.md#1-planning-entry-baseline-and-deliverable](./planning-and-review.md#1-planning-entry-baseline-and-deliverable), non-trivial TSP plans MUST record:
- Exact repo/branch/SHA, DSH release/Source mode + profile, installed `@stencil-hq/tern` version and lockfile resolution, real Tern client build/platform/pane topology, renderer opt-in/default state, active design/Owner acceptance references, production call chains, and verified vs unverified GUI scope.
- Only the **actually loaded** client build earns qualification — version strings never prove execution.

### Three-axis capability evidence (never substitute one axis for another)

Record every load-bearing TSP capability across three independent axes in the plan:

| Axis | What it proves | Never substitutes for |
| --- | --- | --- |
| `DOC_CLAIM` | Official Tern docs URL/section/date | Locked SDK or real client behavior |
| `SDK_CONTRACT` | Locked installed package (`dist/types/source/tag/SHA`), builder/encode/decode/handler | Upstream `main` or real Tern client rendering |
| `CLIENT_OBSERVED` | Real Tern build, real pane/font/scale, observed node/gesture/PNG | Unmeasured builds or other component shapes |

- Keep official references separate: Tern Luau Plugin API, Surface Protocol, TypeScript SDK (`@stencil-hq/tern`), real Tern GUI, and OMP (`oh-my-pi` at a fixed SHA — proves only OMP's independent implementation, never a `dsh-pi-tui` defect without a live local call chain).
- **Shortest load-bearing chain** (re-verify affected links when SDK pin, client build, or composite controls change): `manifest/resolution + installed dist → builder/props/serialization → reconcile/region+key IDs/frame credit/ACK → event decode/handler vs Session iterator → admission/business sink → negotiated hello.kinds/features + real layout/pointer/key`.
- `hello.kinds`/features and pane geometry come only from real runs — SDK `KINDS`/demos never prove client support. Supported-but-unverified behavior is `CLIENT_BEHAVIOR_UNKNOWN`; unsupported capabilities fail closed or use an explicitly accepted fallback — never invent a second Writer.

### Four qualification dimensions (never auto-promote)

Mark each capability explicitly with what was actually proven:
- `API_PRESENT` — symbol/type exists in locked SDK.
- `WIRE_VALID` — serialized frames/events match protocol (bare APC/JSON probes prove client layout/events, NOT SDK builder/reconcile/app admission).
- `CLIENT_INTERACTIVE` — real Tern headless/GUI pane interaction observed (`CONTROL_INJECTED_INPUT` must be labeled and never equated with physical input/IME).
- `PRODUCT_ACCEPTED` — real production SDK → admission → sink + visual quality + Owner Visual Acceptance.

---

## 3. User tasks, `DESIGN MOCK`, and responsive design

- Fix upfront: primary goal, fastest pointer and keyboard paths, entity identity, `highlight / draft / current / default / pending` states, pre-submit required info, secondary info placement, `Back / Esc / Cancel / Close / Retry`, and all edge states (`loading / empty / no match / partial or total failure / long content / pending / stale / resize`). Keep read-only, local draft, and real Writer strictly separate.
- Keep entity details, settings, and recovery actions in entity context — do not hoist them into a global `More` menu or force extra navigation layers solely to reuse a Reader, fake tabs, or compensate for missing button bars.
- **Anti-middle-page check**: before adding any intermediate page, attempt to delete it — Description/Help/Guide for one entity defaults to continuous scrollable details; every extra layer must prove independent user value.
- **Required `DESIGN MOCK`** (for new/multi-page/refactored interactive panels):
  - Complete page hierarchy + realistic structural sketches across **wide**, **normal split-pane**, **narrow**, and **short-height / long-content** views (showing title, object/state, help, buttons, back, scroll, and action areas).
  - Mark primary/secondary actions, facts vs reading links, disabled reasons, selection, focus, and visible/overflow regions.
  - Walk two concrete end-to-end journeys: `browse → inspect → back` and `browse → explicit operation → outcome`, explicitly distinguishing pointer/key `highlight / select / activate / write` and state preservation (`query / draft / scroll`) on every return.
  - **Action affordance**: every executable action MUST have a recognizable visual boundary (native Action Bar, Button, or verified equivalent) — color + `onClick` alone is insufficient. Danger and disabled reasons must be readable without relying on color alone.
- **Responsive contract**: record real **pane** dimensions (not monitor size), explicit degradation order (core info/actions → secondary copy → decoration), scroll owner + selected-item visibility, resize preservation (object, draft, focus, query, return page, admitted writes), and CJK/long-ID/no-space-word handling. Never hide core actions inside a preview pane that may collapse on narrow widths; never invent geometric write-lock state machines for extreme unsupported configs (document Owner-accepted limits with config, impact, and recovery instead of calling them `PASS`).

---

## 4. Design freeze and Owner acceptance

Any change to page structure, action semantics, primary user paths, wide/narrow layout tradeoffs, or accepted exceptions requires explicit Owner acceptance — never delegate product UX tradeoffs to an Executor.

Track `DESIGN_STATUS: PROPOSED | ACCEPTED | DESIGN_NOT_READY` directly in the active plan (no separate ledger). If technical evidence disproves a frozen design, report problem, evidence, user impact, recommended revision, and real tradeoffs; amend only after Owner acceptance.

### Nine design-freeze & acceptance criteria

| Criterion | Must satisfy |
| --- | --- |
| **Design Artifact** | Reviewable structural mocks for first screen, buttons, wide/split/narrow panes, and key error/empty states |
| **User Task** | Intuitive primary journeys, justified hierarchy layers, continuous reading |
| **Responsive** | Core info & actions reachable across supported widths/heights; consistent scroll/back/resize |
| **Native Capability** | Official, locked SDK, and required real-client capability backed by evidence |
| **Interaction Semantics** | Pointer, keyboard, focus, confirm, cancel, and recovery are mutually consistent |
| **Authority** | Single business owner; zero shadow persistent state |
| **Complexity** | No unnecessary `More`/strip/navigation/defenses added to paper over component gaps |
| **Qualification Boundary** | `PASS`, `NOT_VERIFIED`, and Owner-accepted limits honestly distinguished |
| **Visual Coherence / Affordance** | Passes all 7 visual dimensions in §7 |

- **Freeze gate**: `Design Artifact`, `User Task`, `Responsive`, `Interaction Semantics`, `Complexity`, and `Visual Coherence / Affordance` hold at design level; Owner has accepted; `Authority` and `Qualification Boundary` hold; `Native Capability` is proven or explicitly bounded under §6 `ENTRY_GATE_REQUIRED` (never labeled `PASS`).
- **Post-implementation**: re-audit all applicable criteria on the real candidate. Keep `DESIGN_PASS` and `VISUAL_ACCEPTED` distinct — CI, headless tests, clickable node trees, PR merges, or zero review findings **never** substitute for real-client evidence or Owner Visual Acceptance.

---

## 5. Native components and TSP event admission

- Choose components **only after** design direction is frozen. Prefer native semantic nodes (`picker`, `list/item`, `card/row/section`, `overlay/screen`), without assuming arbitrary HTML/CSS/hover/DOM or treating "zero `ui.el`/`html.button`" as a goal when limited styling yields clear supported buttons.
- Components replace presentation/event entry only — they **never** take over business authority, durable drafts, cancellation, timeouts, or settlement. Do not assume clicking a selected Picker row only selects or double-click activates; verify actual keyboard and pointer events on the locked SDK + real client.
- **Event admission red-lines** (in addition to [../tsp/foundation.md](../tsp/foundation.md)):
  - `select/activate/action` do NOT carry an authoritative frame revision; `ack.s` is a frame ACK, not a business token; SDK latest-handler lookup + app targets do not automatically form double stale-frame fencing.
  - Region roots may reuse IDs across frames; a single missed stale event never proves all stale frames unreachable.
  - Reuse SDK `connect/open/render/frame credit/ACK/event iterator/close`; local panel suspend ≠ protocol Surface suspend; never copy OMP's independent backend/reconciler/cache or build a second state machine.
- **Component Event Admission Table** (required in plan for load-bearing composite controls such as `questions`, `tool`, `menu`, `editor.buttons`):
  - `node/props/controlled state + real gesture → exact ev/sf/id/act/item/value/values → single route (SDK handler consumed OR Session iterator, never double-submit) → current slot/request + generation/phase/revision/lifetime → one draft transition or settled business outcome → repaint/focus/authoritative observation`.
- **Questions & Approval composite red-lines**:
  - Preserve full current product contracts (single/multi-select, Other/free text, Skip, Review/Submit, draft restore, recommendations, empty/cancel; Approval maps allow → `allowed-once`, deny → `rejected`, Esc/Abort/close → `cancelled` — never promise unsupported `always`/`session`). If SDK expression is insufficient, keep the existing Seat or a safe projection rather than faking approximate answers.
  - `AnswerMutation`/`DraftChange` fires only on real semantic changes (not highlight/paging/duplicate events).
  - **Secret masking**: masked/secret input **MUST NOT** appear in any wire frame, answers, props, rendered text, debug output, or logs; if SDK lacks confidential input, keep the existing safe input path.
  - Preserve single FIFO/active/withdrawn slot, settle-once, Session replacement, modal-first keyboard routing, and composer shielding.

---

## 6. Real-client spikes and deterministic `ENTRY_GATE`

In addition to [./planning-and-review.md#4-spikes-and-deterministic-implementation-entry](./planning-and-review.md#4-spikes-and-deterministic-implementation-entry) and [./testing.md](./testing.md):

- **Production-equivalent comparison**: same user task, same real content (long text, dangerous commands, options, actions), same production host shape (`region/layer/sheet/dock/reader/scroll`), same pane/theme/font/scale, and same client build (record actual dimensions and clamps). Standalone control probes MUST be labeled `ISOLATED_CONTROL_SPIKE` and cannot adjudicate full production navigation/layout.
- **Hit verification**: confirm node ID, ancestor-clip intersection, uncovered visible point, and actual received event shape via tree/layout/pick. Wrong ID, parent misclick, unexecuted ctl, or empty tree can never be negative-control `PASS`.
- **Blob & visibility proof**: never generalize one error/ACK ordering to ordinary events or invent per-blob ACKs; verify real `q:blobs` / `r:blobs.have` support when relying on blob presence. Node tree / `a11y` / rect never proves visibility alone — corroborate with real PNG + ancestor clip + hit test.
- **TSP `ENTRY_GATE_REQUIRED`**: admissible only when page structure, actions, reading, responsive layout, authority/lifecycle, acceptance, and Owner design are already frozen, leaving only an objective factual native capability check. Native replacement must prove net benefit on identical content/host/geometry; subjective visual choices or UX changes never qualify as an entry gate. Missing GUI/positive control, inconclusive result, or needed UX/authority change → `STOP` and return to §4.

---

## 7. Visual quality and net-benefit verdict

Both design review and real-client visual acceptance MUST audit all 7 dimensions (no separate second receipt):

| Dimension | Concrete requirement |
| --- | --- |
| **Hierarchy** | Primary task, details, help, write, and back belong in clear places; zero dead layers |
| **Density** | First screen identifies subject & actions; no duplicate status or dead whitespace |
| **Alignment** | Title, body, status, buttons, and back keep stable visible hierarchy |
| **Contrast** | Status, disabled, and danger never rely on color alone; reasons are readable |
| **Consistency** | Sibling actions share form; `Esc`/`Back` is predictable across both journeys |
| **Action clarity** | Action and scope are obvious without reading prose; real button boundaries, pointer/key hit, focus |
| **Overflow** | Long IDs, CJK, unspaced words, long reading, and short heights scroll cleanly with core actions reachable |

- **Automatic rejection (`DESIGN_NOT_READY` / `VISUAL_NOT_ACCEPTED`)**: core writes painted only as plain colored text, primary task unrecognizable on first screen, reading trapped behind useless layers, or essential content/actions clipped with no reachable alternative — functional green tests never override this (only explicit Owner-accepted scoped exceptions apply).
- **Net-benefit verdicts** (for native migrations / major layout refactors, comparing identical production-host Before/After across first screen, affordance, long-text/responsive behavior, task steps/authority, and net removed vs added maintenance — never raw LOC or "native percentage"):
  - `MIGRATE_RECOMMENDED`: attributable user or maintenance net gain, all criteria met, zero regressions.
  - `RETAIN_BETTER_UX`: existing implementation is better or candidate harms primary tasks.
  - `NET_BENEFIT_NOT_PROVEN`: do not implement (entry gate only if bounded factual check remains).
  - `SPIKE_INVALID` / `NOT_VERIFIED`: invalid/insufficient evidence (not a capability disproof).
- Retaining the status quo never excuses leaving a required defect unfixed. If Footer/Preview limits induce useless `More`/strip layers, fake buttons, missing core actions, or duplicate owners, `STOP` tweaking and correct under [./planning-and-review.md#plan-drift-and-anti-patch-convergence](./planning-and-review.md#plan-drift-and-anti-patch-convergence).
