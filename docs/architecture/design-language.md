# Design language & visual contracts

This document owns the non-code-derivable visual invariants, frozen Owner decisions, token role hierarchy, glyph safety rules, degradation ladder, and PR visual checklist. Exact token palettes and component implementations live in `src/tui/theme/**` and `src/tui/**`.

## 1. Frozen Owner Decisions (D1–D17)

These product decisions are frozen and must not be silently reversed during refactors:
- **D1–D2**: Single calm monochrome-first visual hierarchy; color carries semantic state (accent, success, warning, error), never decorative chrome.
- **D3**: Primary list/menu active selection indicator is `>` (never a heavy full-row inverse block where `>` is specified).
- **D4**: Inline metadata and footer/action separators use ` · ` (space, middle dot, space).
- **D5 + D7**: Active/selected sub-marker and focused affordance use `‣` consistently.
- **D6**: Consistent restrained box/rule framing; avoid double borders or nested heavy boxes.
- **D8**: In hint/action strips, `Esc` (close/back/cancel) is always placed **last**.
- **D9–D12**: Compact, scannable density; avoid redundant titles or multi-line chrome headers that steal viewport height from content.
- **D13**: `Esc` hint label must name its **real verb** (`Esc close`, `Esc back`, `Esc cancel`, `Esc clear`), never a vague generic label when a specific action applies.
- **D14**: Status badges use restrained glyphs/brackets rather than noisy all-caps banners.
- **D15 (History 3 rules)**: `Ctrl+R` history search is find-and-edit (never auto-submit), preserves draft recovery on cancel, and keeps inline compact presentation.
- **D16 (X061/X062)**: Fullscreen transcript viewport and jump/scroll affordances respect owner-frozen scroll/selection invariants without inventing competing chrome.
- **D17 (X068)**: Opt-in overlay text selection follows the explicit selection contract in [overlay-focus.md](./overlay-focus.md) without breaking modal focus or copy safety.

## 2. Role → Token Hierarchy (§3.2 Frozen)

Luminance/emphasis order is strictly monotonic: `textStrong > text > textDim > textMuted > border`.

| Role | Token | Invariant / Usage |
| --- | --- | --- |
| Primary emphasis / headings | `textStrong` | Highest contrast; titles, active labels, key counts. |
| Default body | `text` | Standard readable prose and values. |
| Secondary metadata | `textDim` | Timestamps, paths, secondary descriptors. |
| Tertiary / hints / placeholders | `textMuted` | Key hints, empty hints, subdued chrome. |
| Structural hairline / frame | `border` | Default divider/box border. |
| Active / primary accent | `accent` | Active selection, focused control, brand highlight. |
| Approval-only focus frame | `borderFocus` | **Approval/permission focus only** — never used for ordinary panels. |
| Success / committed | `success` | Passed checks, healthy/connected status. |
| Warning / degraded | `warning` | Non-fatal degraded states, caution badges. |
| Error / failed | `error` | Hard failures, rejected writes, invalid input. |
| Diff / code additions | `diffAdd` | Added lines in diffs. |
| Diff / code deletions | `diffRemove` | Removed lines in diffs. |
| Surface elevation / tint | `surface` / `surfaceAlt` | Subtle panel/card separation where supported. |
| Selection highlight | `selectionBg` / `selectionFg` | Explicit text selection highlight. |
| Search match (inactive) | `searchMatchFg` / `searchMatchBg` | Frozen search token (see §7). |
| Search match (current) | `searchCurrentFg` / `searchCurrentBg` | Frozen search token (see §7). |
| Search anchor / source-only | `searchAnchorBg` | Frozen search token (see §7). |

**Record-bytes exception**: Raw terminal log output rendered through `sanitizeDisplayLog` may carry whitelisted SGR colors directly from the source log rather than remapping to theme tokens (see [terminal-output.md](./terminal-output.md)).

## 3. Glyph Safety & Bracket Classes (§4.3–§4.5)

- **EAW-safe rule (§4.3)**: Every structural UI glyph (markers, dividers, spinners, arrows, indicators) must have unambiguous 1-cell width across East Asian Ambiguous Width (EAW) terminal configurations. Never introduce ambiguous-width Unicode symbols or multi-codepoint emoji into alignment-critical chrome.
- **Six bracket classes (§4.5)**: Bracketed tags/indicators use six consistent semantic classes:
  1. Keycaps/shortcuts (inline hint bar)
  2. Status badges (e.g. running/done/failed/blocked)
  3. Count/index badges (e.g. `1/5`, match counters)
  4. Scope/source tags (e.g. Host/Client/Plugin/MCP)
  5. Attachment/media placeholders (e.g. `[image #1]`, `[file]`)
  6. Redacted/truncated indicators (`…`, omission counts)

## 4. Active Device & Interaction Chrome (§5, §7.1)

- **Active device**: Only ONE control/region reads as keyboard-active at a time; inactive panes step down to muted/dim chrome.
- **Dense Action Bar & Footer (§7.1)**:
  - Action bars stay single-line and dense (` · ` separated, `Esc` last).
  - Footer is primarily passive status chrome; **only** the `model` and `tasks` footer items carry explicit click-to-open exceptions. Do not turn arbitrary footer segments into hidden buttons.

## 5. Narrow-Width Degradation Ladder (§8)

Layout degrades deterministically in 8 steps down to a **44-column hard floor** (never crashing, wrapping into corrupted borders, or dropping the active target):
1. Drop optional descriptive subtitles / long explanations.
2. Compact metadata separators and secondary columns.
3. Shorten/elide middle of file paths and session titles (preserving basename/tail).
4. Hide non-essential hint-bar verbs (always preserving primary action + `Esc`).
5. Collapse side-by-side detail/preview panes into stacked or toggleable detail.
6. Truncate list labels with single-cell `…` (never raw mid-grapheme slicing).
7. Compact footer to essential status only.
8. At `< 44` columns, render minimal safe fallback without negative-width math.

## 6. Frozen Search Tokens (§9)

Search highlight tokens are frozen across Transcript Find and Job Output Search:
- Inactive hits: `searchMatchFg` / `searchMatchBg`
- Current active hit: `searchCurrentFg` / `searchCurrentBg`
- Anchor / non-exact source-only indicator: `searchAnchorBg`

## 7. Component Reuse Map (§10)

Before adding a new widget, reuse the canonical owner:
- Full-screen leased workspaces: shared workspace frame (`src/tui/workspace/**`)
- Pickers/lists with filter: shared filterable list / menu primitives (`src/tui/components/**`)
- Key hints & action bars: shared hint/action-bar helper (enforcing D4, D8, D13)
- Confirmations & modals: `OverlayBroker` modal primitives (`src/tui/overlays/**`)
- Sanitized single-line / log text: `sanitizeDisplayText` / `sanitizeDisplayLog` / `sanitizedPhysicalLine`

## 8. PR Visual Checklist (§11.2)

Verify on every visual/UI change:
- [ ] All glyphs are EAW-safe 1-cell width; no unverified emoji in aligned chrome.
- [ ] Hierarchy uses frozen role tokens (`textStrong > text > textDim > textMuted > border`); `borderFocus` is approval-only.
- [ ] Separators use ` · `, active markers use `>` / `‣`, `Esc` is last with its real verb.
- [ ] Tested at narrow width (down to 44 cols) with no border corruption or negative width.
- [ ] Untrusted text passes through the display sanitizer before styling (never after).
- [ ] Transcript/fullscreen layout preserves `TRANSCRIPT_RIGHT_GUTTER = 2` (measurement == render).

## 12. Surface Archetypes

- **Transcript + Composer (Main)**: Primary conversation surface (regular and fullscreen alt-screen modes).
- **Inline accessory bands**: Lightweight ephemeral strips anchored to the composer (e.g. Task Quick, `Ctrl+R` history search) — never full-screen leases.
- **Modal overlays**: Blocking decision/input surfaces (Approvals, Questions, Save Location) owned by `OverlayBroker`.
- **Leased workspaces**: Full-screen mutually exclusive workspaces (Job, Settings, Image, Session, Schedule) — see [overlay-focus.md](./overlay-focus.md).
- **TSP native adapter (§12.3)**: The experimental TSP renderer adapts these same semantic archetypes to native SDK containers (`ui.overlay`, native panels, readers) without inventing a second design system or diverging on semantic status/copy rules (see [../tsp/foundation.md](../tsp/foundation.md)).

## 13. Transcript Right Gutter Invariant (§13.4)

`TRANSCRIPT_RIGHT_GUTTER = 2` is a hard layout invariant: **measurement width must equal render width** (both subtract the exact 2-column right gutter). Any mismatch breaks wrap counts, scroll geometry, selection mapping, and fullscreen search hit coordinates.
