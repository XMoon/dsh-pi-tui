# Transcript display disclosure contract

This document owns the Client-local transcript presentation, disclosure, search-reveal, and visual/image occurrence contracts. The Host owns durable transcript persistence (`src/domain/transcript/**`); display disclosure lives in `src/tui/transcript/**` and must **never** become a second wire protocol or durable session store.

## One projection and one authority

- **Single writable display authority**: One projection pipeline, one semantic search index, and one viewport owner. View Find has a separate mounted-row scope and never mutates durable state.
- **Layered defaults**: Presets (`Compact`, `Full`, `Focus`) supply default disclosure depth only; a manual Work/cluster/tool toggle is **never** written back into the preset or persisted as Host state.
- **Canonical structure (`src/tui/transcript/structure.ts`)**: Pure structural segmentation — never reads the active preset, surface mode, `Ctrl+O`, mouse state, search state, expanded owners, Focus root, or viewport.
- **Process membership**: `isTranscriptWorkMember()` is the single Process membership authority; renderers never re-group rows.
- **Presentation owner map**: `src/tui/transcript/**` consumes semantic owners and never imports renderer mechanics (`tui-transcript-imports-renderer-mechanics` gate).

## Semantic classes & Compact projection

- Durable rows carry explicit semantic classes (user, assistant, process/tool, surfaced context, `turn-error`, `turn-interrupted`) so projection never infers meaning from prose text.
- **`Work.members`** preserve raw order; `Work.owner` is the first member.
- **Surfaced Context & Work boundaries**:
  - Producer-declared `form` is the authority; missing delivery provenance means **unproven**, never "not delivered".
  - Ambient context clustering merges only contiguous context rows; any Process row, notice, window summary, or turn boundary breaks the run.
  - Every surfaced Context row is a Work boundary **except**:
    1. A foldable `form: 'snapshot'` Context row inside an already-established same-turn Work follows that Work.
    2. Proven working same-turn delivery follows Work (proven via the official delivery chain, never from `Agent.status` or visual adjacency).
    3. Complete skill-catalog replacement trails an established same-turn real Process run (never opens a Work, bridges two runs, or becomes Process).
  - **Surfaced interaction evidence** (settled `ask_user_question` / Plan review): Identified strictly by `kind === 'tool'`, tool name in the allowlist, and `status !== 'running'`. In Compact mode it is a Work boundary rendered standalone in raw chronological order — never hidden as Process.
- **Display-order & read-grouping convergence**: Adjacent read calls group into a `N files` card before display rules can split them; identity keys use stable semantic IDs (`callId` / message ID), never raw object references.

## Disclosure ownership & search reveal

- **Neutral container ownership (`src/tui/transcript/container-owner.ts`)**: Single container-owner vocabulary attached to rows — never reconstructed from screen geometry. A trailing blank spacer resolves to the deepest container owning that row.
- **Nested Focus Work**: Expanding a Focus Thought reveals its nested Work; explicit root collapse returns that turn's manual Work owners to default; root bulk Collapse All clears manual Work state.
- **Search reveal path**: Search reveal opens a container **path** (not just one Compact owner). Explicitly closing a revealed owner clears its temporary reveal so it cannot immediately reopen.
- **Transcript Find scopes**:
  - **View Find**: Searches only currently mounted occurrences; cannot trigger Full semantic search or temporary reveal.
  - **Full Find**: Searches the official semantic corpus; partial snapshots are never treated as complete coverage.
- **Source-cell proof & source-only hits**:
  - Exactness is a per-render proof mapping the semantic match's source range back to real painted cells — never a stored geometry map.
  - Source-only metadata is disposable for ONE render epoch and degrades cleanly to the source-anchor highlight (`searchAnchorBg`) when exact cells are folded/unrendered.
- **Occlusion-aware search navigation**: A hit is occluded only when it is inside the painted viewport AND horizontally overlaps an active overlay on the same physical row (row overlap alone is never occlusion).

## Hardening & card invariants

- **Bad-input hardening**: Malformed or incomplete rows never crash, never fabricate summaries/senders/labels, and never admit a `complete` update carriage fact on an `incomplete` row.
- **Tool cards & folded previews**: Folded rows show concise one-line semantic shapes (e.g. `ask_user_question` → `— N/M answered`, todo checklist, terminal target) — **never raw JSON**. Failed calls never lose their error identity.
- **`TOOL_NOT_STARTED` vs `TOOL_OUTCOME_UNKNOWN`**: `TOOL_NOT_STARTED` renders its dedicated non-started state; `TOOL_OUTCOME_UNKNOWN` keeps normal Tool-card semantics (never synthesized as success or not-started).
- **Long user messages**: Folded with head/tail bounds (`USER_MESSAGE_HEAD_ROWS = 4`, `USER_MESSAGE_TAIL_ROWS = 3`) and surface-adaptive expansion; `expandedOverride` stays Client-local.

## Assistant-owned published visuals & images

- **Published visuals (`src/domain/visual/publication.ts`)**: Single authority for `present_visual` receipts over the exact Session log; forged/replaced receipts never enter the row.
- **Fork-inherited history & epochs**: Display never reads an ancestor Session directly; local event epochs never enter durable Session persistence.
- **Visual figure clicks & `/copy`**: Clicks inside a rendered figure never fold the parent Assistant card. `/copy` is a display sink backed by `collectPublishedVisuals` (never strips durable markers from the Session log).
- **Transcript images**: Occurrence identity is strictly `(message/row identity + occurrence index)` — **attachment-id-only identity is forbidden**. The Image Viewer reads through that exact captured occurrence, never re-resolving "current".

## Fullscreen viewport, selection & geometry-epoch reuse

- **Logical selection copy**: Copies from painted logical rows; folded/truncated content is never reconstructed, and physical-row copy never soft-joins distinct logical rows.
- **Single mounted transcript batch**: Refreshing the row map must not dispose the mounted transcript component.
- **Geometry-epoch snapshot reuse**: Any content mutation, disclosure settle, or terminal resize invalidates the committed row snapshot before hit-testing. Fullscreen `onCellPress`/`onCellClick` validates live geometry on release and rejects shifted targets so a repaint/resize cannot transfer a click onto a different row.
- **Jump & scroll intent**: Collapsing anchors the header; the regular (non-alt-screen) surface never installs an ANSI scrollback hack.
