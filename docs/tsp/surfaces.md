# TSP native surfaces contract

This document consolidates the non-code-derivable interaction and ownership invariants for the four experimental TSP native surfaces. Shared runtime/focus/evidence rules live in [foundation.md](./foundation.md). Implementations live in `src/tui/tsp/**` and share their Host read/write owners in `src/tui/commands/**` and `src/app/**`.

## 1. Model Selection

- **Owner & UX**: Shares the single read/write owner `src/tui/commands/models.ts`. Full panel keeps the Owner-frozen two-page UX (**Models** working page + **Effort** / **Full details Reader**).
- **Composer quick menu**: Shows sanitized model and effort facts (never truncated display values); opening/closing never shifts transcript scroll position.
- **Catalogue & Search**: Rows carry the model name as label (never caption); search filters the same rows without altering the offered set's authority. An empty catalogue renders as no models (never filled from fallback/cache).
- **Full details Reader**: Never ellipsizes or pre-splits grid values; missing `kv` kind never drops facts or refuses the reader.
- **Identity & Writes**: Distinct admission namespaces per originating model + candidate so delayed chip clicks cannot draft a stale model. Entering apply shows in-place `Selecting…` (duplicate apply is ignored); `indeterminate` dismisses without retry and never claims success.
- **Keyboard**: `Enter` activates the highlighted row (never sends composer draft). `Esc` clears non-empty search on Models, otherwise steps `Models/Effort → root → closed` (never cancels an Agent Turn).
- **Owner-accepted limitation**: At 400px pane width with enlarged UI font, tight clipping is accepted as long as controls remain reachable.

## 2. Preset Selection

- **Owner**: Shares `src/tui/commands/models.ts` as singular read/write owner.
- **Catalogue & Footer**: Single-column list (no two-column grid or breakpoint divergence); empty roster renders `No agent presets configured.` (not an error). Footer is the ONE writer; `Close` matches `Esc`/backdrop dismissal and never cancels an admitted write.
- **Started-Session guard**: Final authority stays on the Host/command write check — a **started** Session never gets a selectable preset picker (bare `/preset` remains read-only/refused for switching).
- **Details & Identity**: Missing `kv` never hides picker/reader or alters writes; each reading epoch isolates previous readers from later bodies.

## 3. Session Browser

- **Authority**: Shares `SessionBrowserReadOwner` for browse/search/details ordering and Host Workspace baseline. `cwd` string matching never proves workspace membership; missing projections stay unknown.
- **Presentation & Lifecycle**: Unknown rows never open; Details stays strictly read-only. Because the SDK exposes no authoritative frame revision, event admission validates strictly against the live row identity and epoch.
- **Commands & Resume**: Uses the single command classifier/owner (never a second command registry or shadow session list).

## Work Hub

- **Scope & Ownership**: Native TSP Work Hub surface for background jobs, subagents, and historical workflow inspection, sharing the Host read-only job and current-reader event authorities (linked from [../user/footer.md](../user/footer.md)).
- **Entry & Capability Admission**: Gated through the canonical capability/command path; never opens a second business store.
- **Job History & Read-Only Work Details**: Workflow datasets and job details are strictly read-only projections; terminal states come exclusively from `tool-workflow/*` events.
- **Input, Focus & Return**: Closing Work Hub returns focus cleanly to the resident base surface without disturbing active composer drafts or running Turns.
- **Forbidden**: No direct mutations of Host persistence, no re-sorting of authoritative pre-order, and no fabricated status when a read is loading or failed.
