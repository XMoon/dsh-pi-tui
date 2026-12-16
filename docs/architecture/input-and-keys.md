# Input, keybindings, and input history contract

This document owns the keybinding resolution pipeline, input routing ladder, user override rules, and input-history recall/search invariants. Exact action definitions and validation live in `src/tui/keybindings/**`, `src/domain/history/**`, and `src/client/history/**`.

## 1. Keybinding Pipeline & Precedence (`src/tui/keybindings/`)

- **Rule precedence**: User rules > Builtin & composition rules > Plugin rules.
- **Keymap isolation**: Keybinding resolution touches the keymap only — never directly invoking business handlers.
- **Canonical key identity**: All key chords normalize canonically (including single characters: `A` → `a`, `ctrl+A` → `ctrl+a`) at every rule boundary.
- **Scope is static (no VS Code-style `when` expressions)**: Scope is the static contract. `app.*` actions are **never** plugin-bindable.
- **Component-local chords**: Specialized component chords (e.g. `SVG_VIEWER_CHORDS`, Task Center `tasks`-scope non-configurable keys) are deliberately NOT global Host keymap actions and never alter global Host bindings.

## 2. The Input Ladder (Must Not Be Broken)

Relative priority order is a durable contract — **never delete or reorder rungs** without an explicit architecture decision:
1. Blocking modal / overlay authority (`OverlayBroker`) and active leased workspace
2. Optional seat tenants (e.g. `Ctrl+R` history search) and inline completion popup
3. Double-action / chord confirmation windows (first press does not disarm its own 3-second window; an intervening different key does)
4. Host keybinding dispatch (`src/tui/keybindings/`)
5. Composer editor input

- **Conditional task affordance (`↓`)**: Composition rule over `app.tasks.open` shared by any layout referencing the item — never two divergent per-mode branches.
- **TSP renderer ladder**: The experimental TSP renderer does not consume the PiTUI keymap; it maintains its own raw SDK input ladder with the same modal-first priority invariant (see [../tsp/foundation.md](../tsp/foundation.md)).

## 3. User Configuration, Diagnostics & Shortcuts Editor

- **Single validation authority**: `src/tui/keybindings/config.ts` is the sole schema/conflict validator.
- **Unified override contract**: Once an action has an explicit user declaration, user rules supersede defaults cleanly; leader and binding mutations in the Keyboard Shortcuts Editor are preflighted against live plugin rules before commit.
- **Diagnostics fail loud**: If keybinding config cannot be read or the typed page cannot open, return a real error — never fall back to a second overlay or report a fake conflict-free state.
- **Copy/hint convention**: Host code must not hard-code physical key labels where user overrides apply; derive labels from the active keymap.

## 4. Input History: Recall & `Ctrl+R` Search

- **Legacy Direct input-history files (retired)**: Retained byte-for-byte on disk for safety, but **never** read, imported, displayed, or migrated into the current Host-owned history authority.
- **Recall order**: Client-root Session-scoped recall walks accepted history entries in deterministic reverse-chronological order while preserving the live unsent draft for return.
- **`Ctrl+R` history search**:
  - `Ctrl+R` is a **host-reserved key** — plugins can never claim or override it.
  - Semantics are strictly **"find and EDIT", never auto-submit**: accepting a match populates the composer for review/editing; cancelling restores the pre-search draft.
  - Runs as a session-scoped optional seat tenant bound to `SessionScopeAuthority.capture()` (see [overlay-focus.md](./overlay-focus.md)): switching sessions or opening a blocking modal immediately retires the search session cleanly.
