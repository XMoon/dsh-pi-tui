# Design language & visual contracts

This document owns the non-code-derivable visual invariants, frozen Owner decisions, token role hierarchy, glyph safety rules, degradation ladder, and PR visual checklist. Exact token palettes and component implementations live in `src/tui/theme/**` and `src/tui/**`.

## 1. Frozen Owner Decisions (D1–D17)

These product decisions are frozen and must not be silently reversed without an Owner amendment in the same PR:
- **D1 (Direction)**: **"One active signal, quiet chrome"** — one active signal per region (`[Label]` in bold `primary` or `>` cursor in `primary`), chrome quieter than content, every role has one ink.
- **D2 (Wide-screen column boundary)**: **2-cell gutter only** (`COLUMN_GAP = 2`) — no vertical `│` glyph, no header filler rule.
- **D3 (Navigation cursor)**: `>` (U+003E) in `primary` inside a 2-cell gutter; the selected row's own text is bold `textStrong` (Pi's `→` is EAW-ambiguous and rejected).
- **D4 (Separator)**: ` · ` (U+00B7) joins breadcrumbs, inline facts, and action-bar hint segments.
- **D5 + D7 (Status marker)**: Standalone status groups paint a **Title Case word plus ONE shared status marker `‣` (U+2023)** for every status — never specialized per status (`✓`/`✕`/`⊘` rejected; `●` EAW-ambiguous rejected; `∙` reserved for transcript assistant bullet). Inline facts (`Config Ready`, `Loading models…`, `rows 7-40/40`) never carry `‣`.
- **D6 (Job reading-facts row)**: **Remove the two flanking rules** — a rule marks a chrome/content boundary and a text line is never flanked.
- **D8 (`Esc` position)**: `Esc` is always the **last** segment everywhere (workspace action bars and overlay hints alike).
- **D9 (Overlay adoption)**: PiTui overlays adopt the workspace devices (`>` + bold `textStrong` selection, `[Label]` bold `primary` active tab/mode, `[current]` state chip, title as first row inside `Frame`, right-aligned count/status on title row, Role 16 placeholder ink, list layout).
- **D10 (Overlay sizing ladder)**: Four width steps by content type — narrow `64`, standard `72`, wide `88`, full `100%` (snapping down to largest step `≤ effective`, or exact `columns` when `< 64`; height `min(rows − 2, cap)` with `24` narrow/standard, `28` wide, terminal for full). Documented per-surface exceptions only (PiTui `/model` `88×28`; Delivered files and Session Hub centered percentage window; Session Hub draws side-by-side columns at `innerWidth >= 100` and a stacked list + `Preview` layout below that, with up to 3 `─` horizontal separators in one frame — top boundary, list/Preview divider, bottom boundary — like D15).
- **D11 (Placeholder / loading / failure ink)**: **Role 16 `placeholder = textDim`**; a *failed* placeholder's word uses `error`; loading is text, never animation; an unselectable/disabled row uses `textDim` plus a reason word (never colour-only).
- **D12 (Case)**: Labels, verbs, and segments = **Title Case**; explanations and sentences = **sentence case**. ALL-CAPS is reserved strictly for bracketed machine markers (`[GAP]`, `[ERROR]`, `[SETTLED]`) and acronyms/units. Unmodified single-letter action hints stay lowercase (`r refresh`, `c copy fact`), except the scoped Settings About `C copy all` chord.
- **D13 (`Esc` verb)**: Names the real effect of the key (`Esc back`, `Esc close`, `Esc cancel`, `Esc output`). A state-dependent Esc ladder (e.g. native TSP `/model`: clear query, else close) is an allowed scoped amendment whose displayed cue must never promise the wrong branch.
- **D14 (Six additive rules)**: (1) Brackets carry **exactly six frozen classes** (§4.5; no 7th class, state chip never joins two states, verb label never wears brackets); (2) **Notice row = Role 17** (`textMuted` info `ℹ`, `error` `✗`); (3) `‣` appears only on standalone status groups; (4) second-level list text uses a right-aligned value column (workspace) or indented description line (overlay); (5) counters are Role 12 with lowercase unit suffix; (6) chrome never animates.
- **D15 (History editor-seat boundary)**: Nested `Ctrl+R` History editor-seat tenant draws ONE `─` (Role 15) as its first row and ONE as its last row (below the action bar), an Owner-confirmed exception allowing 3 rules in one frame (top boundary, Results/Preview divider, bottom boundary). Rules may compress Results/Preview, never cost Header/Query/Action Bar or ≥1 result row + ≥1 preview content row; when budget is tight, **drop the bottom rule first, then the top rule**.
- **D16 (`X061`/`X062` — Settings row state fork exception)**: `X061` (`SettingItem.valueParts` + label-column clamp reserving the widest atomic state chip) and `X062` (`SettingItem.searchText` + `searchText ?? label` predicate) are the **only** `packages/pi-tui/**` divergences authorized for the Settings row state.
- **D17 (`X068` — Delivered files modal fork exception)**: `X068` (`OverlayOptions.textSelectionInsets` + alt-screen region latch) is the **only** `packages/pi-tui/**` divergence authorized for the Delivered files modal, strictly scoped to **that ONE overlay — no other overlay may opt in**.

## 2. Role → Token Hierarchy (§3.2 Frozen)

Luminance/emphasis order is strictly monotonic: `textStrong > text > textDim > textMuted > border`. **Identity is bold `textStrong`, never `primary`**; `primary` encodes **active or actionable** only (never brand).

| Role | Token | Invariant / Usage |
| --- | --- | --- |
| 1. Surface identity / 8. Selected row text | `textStrong` (bold) | Surface titles (`Settings`, `Job`) and selected row label/value. |
| 3. Content (primary) | `text` | Derived primary values, unselected list labels, log lines. |
| 2. Context trail / 4. Secondary fact / 5. Field label | `textDim` | Breadcrumbs, secondary descriptors, column/field labels. |
| 6. Active cursor / 7. Active label / 14. Affordance | `primary` | `> ` cursor, bold `[Label]` focused pane/tab, keyed verbs (except §7.1 dense bars). |
| 9. Status word (+ `‣`) | `success` / `warning` / `primary` / `error` / `textDim` / `textMuted` | Calm defaults stay muted/dim (`Ready` `textMuted`, `Completed` `textDim`); active/problem states carry semantic ink. |
| 10. Machine marker | `warning` / `error` / `textMuted` | `[GAP]`, `[ERROR]`, `[SETTLED]`. |
| 11. Diagnostic / 12. Count / 13. Action hint | `textMuted` | `Scope: …`, `2 editable rows`, `Esc back`. |
| 15. Rule / gutter | `border` | `─` boundary rules and 2-cell column gutter. |
| 16. Placeholder / empty / failed state | `textDim` (`error` on failed word) | Empty states, text-only loading, failed catalog notices. |
| 17. Notice | `textMuted` (info `ℹ`) / `error` (error `✗`) | Transient info/error notice rows. |
| Approval-only focus frame | `borderFocus` | **Approval/permission focus only** — never used for ordinary panels. |
| Search match (inactive) | `searchMatchFg` / `searchMatchBg` | Frozen search token (see §6). |
| Search match (current) | `searchCurrentFg` / `searchCurrentBg` | Frozen search token (see §6). |
| Search anchor / source-only | `searchAnchorBg` | Frozen search token (see §6). |

**Record-bytes exception**: Raw terminal log output rendered through `sanitizeDisplayLog` may carry whitelisted SGR colors directly from the source log rather than remapping to theme tokens (see [terminal-output.md](./terminal-output.md)).

## 3. Glyph Safety & Bracket Classes (§4.3–§4.5)

- **EAW-safe rule (§4.3)**: Every newly introduced chrome glyph (cursor, separator, bracket, marker, rule) must be ASCII or EAW `neutral`/`narrow`/`halfwidth` (1-cell under `visibleWidth()`). Never add a new EAW-ambiguous glyph role or place an ambiguous glyph in a new location.
- **Six frozen bracket classes (§4.5)**: Distinguished by **case + ink + uniqueness of the bold `primary` bracket**, never by position alone. **A surface must not invent a seventh class**, **a verb label never wears brackets** (`Verb [Key]` / `Verb…`, never `[Change…]` / `[Confirm]`), and a state chip carries **one** boolean state (atomic: painted whole or dropped with its separator, never recoloured by row selection):

| Class | Shape | Case | Ink | Examples |
| --- | --- | --- | --- | --- |
| Machine marker | `[WORD]` | ALL-CAPS | `warning` / `error` / `textMuted` | `[GAP]`, `[ERROR]`, `[SETTLED]` |
| Machine chip | `[WORD]` | ALL-CAPS | carrying line's ink | `[ACTIVE]`, `[TRACKED]` |
| State chip | `[word]` | lowercase | `textMuted` (neutral) / semantic (problem) | `[current]`, `[default]`, `[unavailable]` |
| Key badge | `[K]` | key spelling | affordance ink (`primary`) | `Copy All [C]` |
| Grouped badge | `[a · b · c]` | lowercase / sentence | group's ink | footer/context grouped badges |
| Active device | `[Label]` | Title Case | **bold `primary`** (unique on frame) | `[Output]`, `[Rows (2)]`, `[Details]` |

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
- Full-screen leased workspaces: owning workspace panels (`src/tui/panels/**`)
- Pickers/lists with filter: shared filterable list / menu primitives (`src/tui/components/**`)
- Key hints & action bars: shared action-bar layout (`src/tui/presentation/action-bar.ts`, enforcing D4, D8, D13)
- Confirmations & modals: `Frame` (`src/tui/components/frame.ts`) and `OverlayBroker` (`src/tui/interaction/overlay-broker.ts`)
- Sanitized single-line / log text: `src/domain/display/**` and `src/tui/presentation/lines.ts` (`sanitizeDisplayText` / `sanitizeDisplayLog` / `sanitizedPhysicalLine`)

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
