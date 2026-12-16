# TSP foundation: ownership, runtime and interaction contract

This document owns the cross-feature runtime, focus, identity, event-admission, capability, and evidence-tier contracts for the experimental `dsh-pi-tui` TSP renderer (`src/tui/tsp/**`). It is not a normative TSP wire spec and does not claim physical GUI behavior beyond measured evidence.

## 1. Authority & Precedence

| Layer | Authority | Not sufficient evidence for |
| --- | --- | --- |
| Project architecture/product contract | Desired behavior, business ownership, supported workflows | What a closed-source Tern terminal actually paints |
| TSP SDK & Node adapter tests | Emitted node tree, event admission, identity/epoch fencing | Physical layout, scrolling, clipping, or GUI focus |
| Real Tern pane / GUI measurement | Observed visual geometry and interactive behavior on that exact build | Unmeasured builds or other component shapes |

## 2. Production Runtime Chain & Lifecycle Invariants

- **Single runtime chain**: One TSP renderer owns ONE input iterator, ONE base focus owner, and ONE lifecycle promise. Reading containers are additional rendering containers, never a second renderer.
- **Resident base surface**: Opening an overlay or reader leaves the base surface resident (an ownership fact, not a cosmetic hint). Closing an overlay has closing itself as its sole side effect — never cancelling an admitted Host write.
- **Bounded reader surface lifecycle**: Each reader open mints a unique reading epoch. Events from a closed or superseded reading can **never** address a later reader, a concurrent screen, or a successor opened after it.

## 3. Node Identity, Event Admission & Focus

- **Presenter-specific identity**: Do not assume one global ID scheme across presenters — each presenter validates node/row identity against its own authoritative source.
- **Three distinct focus concepts**:
  1. **Application keyboard focus / modal owner**: `routeInput` + active seat/presenter decides which intent may receive keys.
  2. **TSP SDK / client visual focus**: Visual highlight/focus hint emitted in frames.
  3. **Reading anchor**: Current scroll/item position inside a reader.
- **Fail-closed event admission**: Stale or unmatched events are **dropped** — never remapped by index, label, or visual position, and never forwarded to a different owner. Resetting reader facts must not re-request `start` or re-issue focus.
- **Modal scope**: `ui.overlay({ modal: true })` alone does **not** enforce keyboard routing; application-side modal-first routing remains the sole key authority. `ack` frames are consumed by the SDK and never yielded to app handlers.

## 4. Layout, Native Media & Visual Results

- **Layout hints are not visibility proofs**: `preview: 'side' | 'below' | 'none'` is a hint, not a guarantee that the preview pane is visible; qualify visibility with the real pane geometry oracle (`scripts/tern-pane-geometry.mjs`), never a node's own rect.
- **Projected row reading**: A reader displays only facts it can honestly source; unsourced fields are omitted rather than fabricated.
- **Native image projection**: Shares transcript occurrence identity with [../architecture/transcript.md](../architecture/transcript.md). When native media is disabled, emit a disabled status and send **no** blob (without affecting `ui.chart` or text content).
- **Visual tool results (chart, SVG, explicit publication)**: Controlled by volatile Config (schema default On), never Session/renderer state. Consistency is a settled-state guarantee after the outermost synchronous turn/update completes.

## 5. Evidence Tiers and Qualification (§6)

Never promote lower-tier evidence to a higher claim:

| Tier | May prove | Must NOT be promoted to |
| --- | --- | --- |
| `TYPE_ONLY` | TypeScript types / contract shape | Emitted frames or client behavior |
| `NODE_CONTRACT` | Adapter node tree, sanitization, event/epoch fencing | Physical layout, visibility, or GUI rendering |
| `TERN_PANE_GEOMETRY` | Real measured visibility/geometry on a pinned Tern pane build | Unmeasured component shapes or other Tern builds |
| `TERN_GUI_LIVE` | End-to-end interactive behavior on a pinned Tern GUI build | Universal guarantee across future builds |

## 6. Proof Obligations & Change Gates (§7)

- Never generalize a single component probe (e.g. key change → client scroll/view-state reset) across different component shapes or Tern builds; run a targeted probe for the exact shape/build when changing interactive structure.
