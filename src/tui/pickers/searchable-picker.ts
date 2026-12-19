/**
 * Host-owned searchable picker: the DSH product picker behavior migrated
 * out of the vendored `SelectList` fork (divergences X001/X002/X041 and
 * the SelectList side of X042). The vendored SelectList is restored to the
 * pinned upstream baseline; this component owns search, groups, dynamic
 * setItems(), the canonical filter query, PageUp/PageDown, the responsive
 * row budget, and search-Input focus forwarding.
 * @module @xmoon76/dsh-pi-tui/tui/pickers/searchable-picker
 */

import {
  Input,
  dispatchMouseEvent,
  fuzzyMatch,
  getKeybindings,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
  type SelectListTheme,
  type TuiMouseDispatchResult,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@xmoon76/pi-tui'
import { singlePhysicalLine } from '../presentation/lines.ts'
import { color } from '../theme/runtime.ts'

const DEFAULT_PRIMARY_COLUMN_WIDTH = 32
const PRIMARY_COLUMN_GAP = 2
const MIN_DESCRIPTION_WIDTH = 10
/** A token matched as a substring by any searchable field outranks every
 *  fuzzy-subsequence fallback for the same token. */
const SUBSTRING_TOKEN_SCORE = -1_000_000

/** One whole SGR sequence or one character, for the escape-aware badge trim:
 *  the trim may only land BETWEEN tokens, so it can never cut inside an
 *  `\x1b[38;2;…m` sequence. */
const SGR_OR_CHAR = /\x1b\[[0-9;]*m|[\s\S]/gu

// Description/badge presentation keeps its historical trim; the CR/LF
// collapse itself is the shared single-physical-row projection.
const normalizeToSingleLine = (text: string): string => singlePhysicalLine(text).trim()
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(value, max))

/** One physical row of the last painted picker frame (mouse hit-testing).
 * The map is built from the EXACT final rows render() returns (including
 * the tiny-budget fitting paths), so a click can only ever act on
 * last-painted geometry. (Mouse parity.) */
type PickerMouseHit =
  | { kind: 'search'; width: number }
  | { kind: 'item'; value: string; index: number }
  | { kind: 'inert' }

/** Painted-row importance for the degenerate tiny-grant fit (lower survives,
 * plan §17): the search row and the SELECTED item's primary row outrank
 * plain items, nav chrome, detail, group headers, header chrome, spacers.
 * A wrapped badge row ties with the selected primary row so the selected
 * model's identity AND state survive before any neighbouring model. */
const ROW_PRIORITY = {
  search: 0,
  selectedItem: 0,
  wrappedBadge: 0,
  noMatch: 1,
  item: 1,
  indicator: 2,
  hint: 2,
  detail: 3,
  groupHeader: 4,
  header: 5,
  spacer: 6,
} as const

/** The original row indexes to keep when a tiny grant cannot fit the whole
 * frame: drop the highest priority NUMBER first (least important), and among
 * equal priorities the later row first, preserving the surviving rows' order. */
function pickKeptRowIndexes(priorities: readonly number[], limit: number): number[] {
  const dropped = new Set<number>()
  const order = priorities.map((_, index) => index).sort((a, b) => priorities[b]! - priorities[a]! || b - a)
  for (const index of order) {
    if (priorities.length - dropped.size <= limit) break
    dropped.add(index)
  }
  const kept: number[] = []
  for (let index = 0; index < priorities.length; index += 1) {
    if (!dropped.has(index)) kept.push(index)
  }
  return kept
}

/** One structured part of a row's `badge`: a state `chip` (whole or absent) or
 * generic pre-painted `text` (whose own content may itself contain ` · `). */
/** Join one row's badge parts (dsh-pi-tui, PR #309): two ADJACENT state chips sit
 *  a single space apart — §4.5/§12.2 write two states as `[current] [unavailable]`,
 *  and ` · ` between bracket groups is the GROUPED badge's shape — while every other
 *  boundary keeps the chrome separator. The badge string, the wrap MEASUREMENT and
 *  the tail trim all use this one function, so a layout decision can never disagree
 *  with what is painted. */
export function joinBadgeParts(parts: readonly SearchablePickerBadgePart[]): string {
	let out = ''
	for (let index = 0; index < parts.length; index += 1) {
		const part = parts[index]!
		if (index > 0) {
			const previous = parts[index - 1]!
			out += previous.kind === 'chip' && part.kind === 'chip' ? ' ' : ' · '
		}
		out += part.text
	}
	return out
}

export interface SearchablePickerBadgePart {
  readonly text: string
  readonly kind: 'chip' | 'text'
}

/** One picker row; `group` renders a workspace-style header before the group. */
export interface SearchablePickerItem {
  value: string
  label: string
  description?: string
  group?: string
  /**
   * Stable GROUP IDENTITY for header transitions/counts when it must differ
   * from the rendered `group` label (e.g. two providers sharing a display
   * name, or a display section name colliding with another). Defaults to
   * `group`, so existing consumers keep byte-identical grouping. The header
   * still renders the `group` text (falling back to the key when absent).
   */
  groupKey?: string
  /**
   * Optional status text on the primary row (e.g. `current · high`). The
   * default `inline` layout renders it TRAILING the label; the opt-in
   * `wrap-when-needed` layout right-aligns it (see `badgeLayout`). A row
   * without a badge renders exactly as before.
   */
  badge?: string
  /**
   * The PARTS of `badge`, when the caller can supply them (the caller derives
   * both from ONE array: `badge` is `joinBadgeParts(parts)`, where two ADJACENT
   * state chips sit a single space apart and every other boundary keeps the
   * chrome ` · `). Supplying the boundaries lets the opt-in `wrap-when-needed`
   * left-trim drop WHOLE parts instead of reverse-engineering them from the
   * joined text, so a part whose own text contains ` · ` (e.g. an effort name)
   * is never torn apart. A `chip` part is kept whole or dropped whole; a `text`
   * part may be visibly trimmed when it is the only survivor. Trusted internal
   * contract: the parts must describe `badge` as given, no validation.
   */
  badgeParts?: readonly SearchablePickerBadgePart[]
  /**
   * LAYOUT-ONLY measurement for `badge` (defaults to `badge` when absent). A
   * caller that can change the rendered badge text while the row stays put
   * (e.g. cycling a value) passes the WIDEST badge the row can ever show here,
   * so the wrap decision — and therefore the physical row count — stays stable
   * as the visible badge changes. Only read when `badgeLayout` is
   * `wrap-when-needed`.
   */
  badgeLayoutText?: string
  /**
   * Extra lowercased-match aliases merged into the search index (e.g. a
   * provider id whose display name differs from the group header). Optional
   * and additive: a row without aliases searches exactly as before.
   */
  searchText?: string
  /**
   * Optional explicit fields for the fuzzy-subsequence fallback. When
   * omitted, each searchable field is matched separately (never across field
   * boundaries): value, label, description, group, groupKey, searchText.
   * Callers whose description/searchText contains long prose can narrow fuzzy
   * matching to their structured identity fields while keeping substring
   * search over every field unchanged.
   */
  fuzzyFields?: readonly string[]
}

/** The upstream SelectList palette plus the Host group-header style. */
export interface SearchablePickerTheme extends SelectListTheme {
  /** Optional style for group header rows (Host contract; upstream has none). */
  groupHeader?: (text: string) => string
}

export interface SearchablePickerTruncatePrimaryContext {
  text: string
  maxWidth: number
  columnWidth: number
  item: SearchablePickerItem
  isSelected: boolean
}

export interface SearchablePickerLayoutOptions {
  minPrimaryColumnWidth?: number
  maxPrimaryColumnWidth?: number
  truncatePrimary?: (context: SearchablePickerTruncatePrimaryContext) => string
}

export interface SearchablePickerOptions {
  /**
   * Show a search input above the list. Typing filters items by a
   * case-insensitive substring over value, label, description, the group
   * label/`groupKey`, and any `searchText` aliases. A token that is not a
   * substring of that text falls back to fuzzy subsequence matching over the
   * row's fuzzy fields, matched one field at a time.
   */
  enableSearch?: boolean
  /**
   * Optional header line rendered above the search input. When search is
   * enabled the header also carries the live `filtered/total` counts.
   */
  header?: string
  /** Message rendered when the (filtered) list is empty. */
  noMatchText?: string
  /**
   * Render the key-hint footer line. Off by default so inline usages keep
   * their compact height.
   */
  showHint?: boolean
  /**
   * The caller renders the footer hint ITSELF (a composed surface that owns
   * extra strips below the list, e.g. `/model`). The picker then reserves and
   * paints no hint rows at all, even though search is enabled; every other
   * consumer keeps the historical "search implies hint" behavior.
   */
  externalHint?: boolean
  /**
   * Override the footer hint text. Defaults to the generic picker hint;
   * existing consumers omit it and keep the default wording.
   */
  hint?: string
  /**
   * Pre-fill the search box when the picker opens (e.g. `/sessions <query>`).
   */
  initialQuery?: string
  /**
   * How an item's `description` renders. `column` (default) keeps the
   * historical right-column layout for every row; `selected-below` renders
   * the description on its own physical row under the SELECTED item only
   * (command-palette detail), keeping the list dense. Existing consumers
   * omit this and keep the column behavior byte-for-byte.
   */
  descriptionMode?: 'column' | 'selected-below'
  /**
   * How a row's `badge` shares space with its label. `inline` (default) keeps
   * the historical behavior (the label yields width, the badge TRAILS it, and
   * a too-long badge may squeeze the label out entirely). `wrap-when-needed`
   * is the opt-in ADVANCED layout: the badge is RIGHT-ALIGNED against the row
   * edge, and whenever the item's `badgeLayoutText` does not fit beside the
   * FULL label it moves onto a right-aligned, INERT second physical line, so
   * the primary identity can never be squeezed out. Existing consumers omit
   * this and keep the inline/trailing behavior.
   */
  badgeLayout?: 'inline' | 'wrap-when-needed'
}

export class SearchablePicker implements Component, Focusable {
  /** The picker owns tui.select.pageUp/pageDown itself: a mounted picker must
   *  keep those keys instead of letting the background transcript scroll. */
  readonly capturesViewportInput = true
  private items: SearchablePickerItem[] = []
  private filteredItems: SearchablePickerItem[] = []
  /**
   * The CANONICAL filter query. One source of truth for getFilter(),
   * setItems() re-application and the rendered search box: a programmatic
   * setFilter(), a setItems() refresh and user typing all write through
   * applyFilter(), so they can never drift apart (a setFilter that only
   * narrowed filteredItems left getFilter() reading a stale search box and
   * the next keystroke silently dropping the programmatic query).
   * (Moved from fork divergence X041; upstream has no search at all.)
   */
  private filterQuery = ''
  /** Lowercased searchable text per item (value + label + description +
   *  group/groupKey + `searchText` aliases), rebuilt on setItems. */
  private searchTexts = new Map<SearchablePickerItem, string>()
  /** Lowercased concise identity fields per item for fuzzy subsequence
   *  matching; long descriptions stay substring-only so scattered letters in
   *  prose cannot produce unrelated fuzzy hits. */
  private fuzzyTexts = new Map<SearchablePickerItem, readonly string[]>()
  private selectedIndex: number = 0
  /** Caller-configured item cap; the host may lower it for a short frame. */
  private configuredMaxVisible: number
  private maxVisible: number = 5
  /** Inner row budget supplied by a root-owned responsive overlay. */
  private maxRows = Number.POSITIVE_INFINITY
  private theme: SearchablePickerTheme
  private layout: SearchablePickerLayoutOptions
  private options: SearchablePickerOptions
  private searchInput?: Input
  private searchEnabled: boolean
  private descriptionMode: 'column' | 'selected-below'
  /** Physical row → hit entry from the LAST render (mouse parity). */
  private hitMap: PickerMouseHit[] = []
  /** The width the hit map was painted at; a stale-width event is rejected. */
  private lastRenderWidth = 0
  /** The pressed item's VALUE (mouse parity): a synthesized click may only
   * activate the exact logical item that was pressed — an async setItems()
   * between press and release must never transfer activation to whatever
   * moved into the same physical row. */
  private mousePressedValue: string | undefined

  public onSelect?: (item: SearchablePickerItem) => void
  public onCancel?: () => void
  public onSelectionChange?: (item: SearchablePickerItem) => void

  /**
   * Focusable (moved from fork divergence X042): the focused flag
   * propagates to the search Input so it emits the hardware CURSOR_MARKER
   * for IME candidate-window positioning. The wrapper contract: every
   * component owning an Input/Editor must forward focus; a plain Component
   * swallows the flag and the IME misplaces its candidate window.
   */
  private _focused = false
  get focused(): boolean {
    return this._focused
  }
  set focused(value: boolean) {
    this._focused = value
    if (this.searchInput !== undefined) this.searchInput.focused = value
  }

  constructor(
    items: SearchablePickerItem[],
    maxVisible: number,
    theme: SearchablePickerTheme,
    layout: SearchablePickerLayoutOptions = {},
    options: SearchablePickerOptions = {},
  ) {
    this.items = items
    this.filteredItems = items
    this.searchTexts = this.buildSearchTexts(items)
    this.fuzzyTexts = this.buildFuzzyTexts(items)
    this.configuredMaxVisible = Math.max(1, Math.floor(maxVisible))
    this.maxVisible = this.configuredMaxVisible
    this.theme = theme
    this.layout = layout
    this.options = options
    this.searchEnabled = options.enableSearch ?? false
    this.descriptionMode = options.descriptionMode ?? 'column'
    if (this.searchEnabled) {
      this.searchInput = new Input()
      const initial = options.initialQuery ?? ''
      if (initial !== '') {
        this.searchInput.setValue(initial)
        this.applyFilter(initial)
      }
    }
  }

  /** Update the live inner row budget without resetting filter or selection. */
  setMaxRows(rows: number): void {
    this.maxRows = Number.isFinite(rows) ? Math.max(1, Math.floor(rows)) : Number.POSITIVE_INFINITY
    this.recomputeVisibleBudget()
  }

  /** Update the empty-state message while the picker is open (e.g. to tell a
   *  still-loading progressive fill apart from a settled empty catalog). */
  setNoMatchText(text: string): void {
    this.options.noMatchText = text
  }

  /** Update the footer hint while the picker is open (e.g. an owner that
   *  switches interaction modes on the same list). */
  setHint(text: string): void {
    this.options.hint = text
  }

  /** Reserve the list chrome before deriving the item count. */
  private recomputeVisibleBudget(): void {
    const prefix = (this.options.header === undefined ? 0 : 2) + (this.searchEnabled ? 2 : 0)
    const hint = this.options.showHint === true || (this.searchEnabled && this.options.externalHint !== true) ? 2 : 0
    const indicator = this.filteredItems.length > 1 ? 1 : 0
    const group = this.filteredItems.some(item => this.groupKeyOf(item) !== '') ? 1 : 0
    // selected-below: the selected row's detail is a real physical row, so
    // reserve it against the item budget (a later selection move reuses the
    // same slot). Rows without a description keep the full grant.
    const detail = this.descriptionMode === 'selected-below'
      && this.filteredItems[this.selectedIndex]?.description !== undefined ? 1 : 0
    const budget = this.maxRows === Number.POSITIVE_INFINITY
      ? this.configuredMaxVisible
      : this.maxRows - prefix - hint - indicator - group - detail
    this.maxVisible = Math.max(1, Math.min(this.configuredMaxVisible, budget))
  }

  /**
   * Replace the item list while the picker is open (e.g. enriching rows
   * with titles as they load). The active search query is re-applied; the
   * currently selected row (matched by value) stays selected when it
   * survives the refresh, instead of snapping back to the top.
   * (Moved from fork divergence X002.)
   */
  setItems(items: SearchablePickerItem[]): void {
    this.items = items
    this.searchTexts = this.buildSearchTexts(items)
    this.fuzzyTexts = this.buildFuzzyTexts(items)
    // Re-apply the CANONICAL query (not the search box's value): a
    // programmatic setFilter() must survive an async row refresh.
    this.applyFilter(this.filterQuery, true)
  }

  /** The current search query (the CANONICAL query — with search disabled a
   * programmatic setFilter() still narrows the list, so this returns the
   * canonical query, not "empty when search is disabled"). */
  getFilter(): string {
    return this.filterQuery
  }

  setFilter(filter: string): void {
    // Sync the search box so the box, the filter and getFilter() can
    // never diverge; the setValue cursor lands at the end so the user's
    // next keystroke APPENDS to the programmatic query instead of
    // prepending in front of it.
    if (this.searchEnabled && this.searchInput !== undefined && this.searchInput.getValue() !== filter) {
      this.searchInput.setValue(filter)
    }
    this.applyFilter(filter)
  }

  setSelectedIndex(index: number): void {
    this.selectedIndex = Math.max(0, Math.min(index, this.filteredItems.length - 1))
  }

  /**
   * Select by logical VALUE within the FILTERED list (identity-based initial
   * selection for a picker opened onto a known row). An unmatched value is a
   * no-op — the caller's default selection stands — so a caller can never
   * accidentally select a same-id row from a different group. The value
   * survives a later `setItems()` through the existing value-preserving
   * refresh.
   */
  setSelectedValue(value: string): void {
    const index = this.filteredItems.findIndex(item => item.value === value)
    if (index !== -1) this.selectedIndex = index
  }

  /**
   * Clear the active row so the list paints NO cursor. This is the one
   * presentation counterpart of "the owner has no selected occurrence yet"
   * (a lost Dock preselection): the rows stay visible and selectable, but no
   * first/second row looks like the current action target. The zero-match
   * navigation invariant still holds for the keyboard owner; this method is
   * only called by an owner that routes navigation itself.
   */
  clearSelection(): void {
    this.selectedIndex = -1
  }

  /**
   * The current selection index within the FILTERED list.
   *
   * Deliberate Host contract expansion (PR1 plan §8/§10.1): the zero-match
   * invariant — navigation on an empty list is a no-op, so the index never
   * goes invalid (-1/1) — is an acceptance criterion of the migration, and
   * the plan's test matrix requires observing it without private-field
   * access. This read counterpart of the existing public setSelectedIndex
   * is the minimal public surface that makes the invariant observable; the
   * class is Host-internal (not exported from the package surface).
   */
  getSelectedIndex(): number {
    return this.selectedIndex
  }

  invalidate(): void {
    // No cached state to invalidate currently
  }

  render(width: number): string[] {
    const lines: string[] = []
    const hits: PickerMouseHit[] = []
    const priorities: number[] = []
    const push = (line: string, hit: PickerMouseHit, priority: number): void => {
      lines.push(line)
      hits.push(hit)
      priorities.push(priority)
    }

    if (this.options.header !== undefined) {
      // §12.2: role 1 identity (bold `textStrong`) on the left and role 12
      // count (`textMuted`) right-aligned on the SAME row — never a title
      // suffix. The count drops whole when the row cannot hold it beside the
      // title (§8 step 6).
      const titleText = singlePhysicalLine(this.options.header)
      const titleWidth = visibleWidth(titleText)
      const countText = this.searchEnabled ? `${this.filteredItems.length}/${this.items.length}` : ''
      const countWidth = visibleWidth(countText)
      // §8 step 6: the count yields FIRST and WHOLE when the title and the
      // count cannot share the row; the title is truncated only when it does
      // not fit on its own.
      if (countWidth === 0 || titleWidth + 1 + countWidth > width) {
        push(color.textStrong(truncateToWidth(titleText, width, '')), { kind: 'inert' }, ROW_PRIORITY.header)
      } else {
        const gap = Math.max(1, width - titleWidth - countWidth)
        push(color.textStrong(titleText) + ' '.repeat(gap) + color.textMuted(countText), { kind: 'inert' }, ROW_PRIORITY.header)
      }
      push('', { kind: 'inert' }, ROW_PRIORITY.spacer)
    }

    if (this.searchEnabled && this.searchInput) {
      const searchLine = this.searchInput.render(width)[0] ?? ''
      push(searchLine, { kind: 'search', width }, ROW_PRIORITY.search)
      push('', { kind: 'inert' }, ROW_PRIORITY.spacer)
    }

    // If no items match filter, show message
    if (this.filteredItems.length === 0) {
      // The empty/error message is untrusted-length (a catalog failure can
      // carry an arbitrary transport message): project its CR/LF onto one
      // row and clip it to the grant so the overlay can never be widened
      // — or wrapped into extra rows — by its own status text.
      const noMatch = truncateToWidth(singlePhysicalLine(this.options.noMatchText ?? '  No matching commands'), width, '')
      push(this.theme.noMatch(noMatch), { kind: 'inert' }, ROW_PRIORITY.noMatch)
      if (this.options.showHint === true || (this.searchEnabled && this.options.externalHint !== true)) this.addHintLine(lines, hits, priorities, width)
      const result = this.finalizeEmpty(lines, hits)
      this.hitMap = result.hits
      this.lastRenderWidth = width
      return result.lines
    }

    const primaryColumnWidth = this.getPrimaryColumnWidth()
    const showHint = this.options.showHint === true || (this.searchEnabled && this.options.externalHint !== true)
    const limit = Number.isFinite(this.maxRows) ? Math.max(1, Math.floor(this.maxRows)) : Number.POSITIVE_INFINITY
    const hintRows = showHint ? 2 : 0

    let visibleCount = this.maxVisible
    let window = this.renderItemWindow(width, primaryColumnWidth, visibleCount)
    // Group headers consume physical rows beyond the reserved one: a
    // window spanning k groups renders k headers, so the assembled list
    // can exceed the host-granted row budget. Shrink the WINDOW (still
    // selection-centered) until the whole list fits. Only the local
    // `visibleCount` shrinks — `maxVisible` stays the budget-derived
    // baseline, so a later selection move can use the full grant again
    // (a render-time ratchet would permanently shrink PageUp/PageDown).
    while (Number.isFinite(this.maxRows)
      && lines.length + window.lines.length + hintRows > this.maxRows
      && visibleCount > 1) {
      visibleCount -= 1
      window = this.renderItemWindow(width, primaryColumnWidth, visibleCount)
    }
    for (let index = 0; index < window.lines.length; index += 1) {
      push(window.lines[index]!, window.hits[index]!, window.priorities[index]!)
    }
    if (showHint) this.addHintLine(lines, hits, priorities, width)
    if (Number.isFinite(this.maxRows) && lines.length > this.maxRows) {
      // Degenerate tiny grants: yield the LEAST important rows first instead
      // of tail-slicing, which would keep the hint/spacers and could drop the
      // selected item's primary row. Priority follows plan §17 (search and the
      // selected primary outrank detail, group headers, header chrome,
      // spacers and the hint); the hit map is transformed identically.
      const kept = pickKeptRowIndexes(priorities, limit)
      this.hitMap = kept.map(index => hits[index]!)
      this.lastRenderWidth = width
      return kept.map(index => lines[index]!)
    }
    this.hitMap = hits
    this.lastRenderWidth = width
    return lines
  }

  /** Finalize the empty/no-match assembly against the live grant. The
   * setMaxRows contract covers every path: `render().length <= maxRows`
   * with the semantic priority search input > no-match message > hint >
   * header > blank spacers, so the hint survives whenever the grant
   * physically allows it. The hit map is transformed identically. */
  private finalizeEmpty(lines: string[], hits: PickerMouseHit[]): { lines: string[]; hits: PickerMouseHit[] } {
    if (!Number.isFinite(this.maxRows)) return { lines, hits }
    const limit = Math.max(1, Math.floor(this.maxRows))
    if (lines.length <= limit) return { lines, hits }
    // Blank spacers are the lowest-value rows: drop them first (the
    // content stays together and keeps its visual order).
    const compact: string[] = []
    const compactHits: PickerMouseHit[] = []
    for (let index = 0; index < lines.length; index += 1) {
      if (lines[index] !== '') {
        compact.push(lines[index]!)
        compactHits.push(hits[index]!)
      }
    }
    if (compact.length <= limit) return { lines: compact, hits: compactHits }
    // The header is chrome: yield it before any content (priority:
    // hint > header).
    const withoutHeader = this.options.header === undefined ? compact : compact.slice(1)
    const withoutHeaderHits = this.options.header === undefined ? compactHits : compactHits.slice(1)
    if (withoutHeader.length <= limit) return { lines: withoutHeader, hits: withoutHeaderHits }
    // Extreme grant: keep the head of the HEADER-FREE rows — the search
    // input, then the no-match message. Slicing `compact` here would
    // re-introduce the header and drop the message, which the declared
    // priority places ABOVE the header.
    return { lines: withoutHeader.slice(0, limit), hits: withoutHeaderHits.slice(0, limit) }
  }

  /** Render the item window (group headers + item rows + scroll indicator)
   * at `visibleCount`, centered on the selected row, with the matching
   * mouse hit entries. */
  private renderItemWindow(
    width: number,
    primaryColumnWidth: number,
    visibleCount: number,
  ): { lines: string[]; hits: PickerMouseHit[]; priorities: number[] } {
    const lines: string[] = []
    const hits: PickerMouseHit[] = []
    const priorities: number[] = []

    // Calculate visible range with scrolling
    const startIndex = Math.max(
      0,
      Math.min(this.selectedIndex - Math.floor(visibleCount / 2), this.filteredItems.length - visibleCount),
    )
    const endIndex = Math.min(startIndex + visibleCount, this.filteredItems.length)

    // Group counts over the full (filtered) sequence, so a header inside
    // the visible window can show how many items its group holds. The key is
    // the identity (`groupKey`) so distinct providers that share a display
    // name never merge; the rendered header still uses the display label.
    const groupCounts = new Map<string, number>()
    for (const item of this.filteredItems) {
      const key = this.groupKeyOf(item)
      if (key === '') continue
      groupCounts.set(key, (groupCounts.get(key) ?? 0) + 1)
    }

    // Render visible items, emitting a header row whenever the group of
    // the next item differs from the previous one (ungrouped items form
    // an implicit anonymous group so groups do not bleed across them).
    let lastGroup: string | undefined = undefined
    for (let i = startIndex; i < endIndex; i++) {
      const item = this.filteredItems[i]
      if (!item) continue

      const groupKey = this.groupKeyOf(item)
      if (groupKey !== lastGroup) {
        if (groupKey !== '') {
          const count = groupCounts.get(groupKey) ?? 0
          // §12.2 role 5: the label is `textDim`, its count `textMuted`, joined
          // by ` · ` and never bold — painted as two spans so the count keeps its
          // own ink (the Job/Settings split-span technique).
          const label = `  ${singlePhysicalLine(item.group ?? groupKey)}`
          const suffix = ` · ${count}`
          const suffixWidth = visibleWidth(suffix)
          const paintLabel = this.theme.groupHeader ?? this.theme.description
          // Same budget shape as the header row: the ` · count` suffix yields
          // WHOLE when the label and the suffix cannot share the row; the label
          // is truncated only when it alone overflows.
          if (visibleWidth(label) + suffixWidth > width) {
            lines.push(paintLabel(truncateToWidth(label, width, '')))
          } else {
            lines.push(paintLabel(label) + color.textMuted(suffix))
          }
          hits.push({ kind: 'inert' })
          priorities.push(ROW_PRIORITY.groupHeader)
        }
        lastGroup = groupKey
      }

      const isSelected = i === this.selectedIndex
      const descriptionSingleLine = item.description ? normalizeToSingleLine(item.description) : undefined
      const itemPriority = isSelected ? ROW_PRIORITY.selectedItem : ROW_PRIORITY.item
      // wrap-when-needed: when the item's badge cannot share the primary row
      // with the FULL label, the badge moves to an inert second physical row.
      // The decision depends only on the item content and the width (never on
      // `isSelected`, both prefixes are 2 cells) and is measured from
      // `badgeLayoutText`, so a caller that cycles the visible badge keeps the
      // physical row count stable.
      if (this.shouldWrapBadge(item, width)) {
        const prefix = isSelected ? this.theme.selectedPrefix('> ') : '  '
        const prefixWidth = visibleWidth(prefix)
        const label = truncateToWidth(this.getDisplayValue(item), Math.max(1, width - prefixWidth), '')
        lines.push(isSelected ? this.theme.selectedText(`${prefix}${label}`) : `${prefix}${label}`)
        hits.push({ kind: 'item', value: item.value, index: i })
        priorities.push(itemPriority)
        const badge = normalizeToSingleLine(item.badge!)
        // The PARTS are projected through the same one-row helper as the joined
        // badge: a part is painted as its own unit, so a provider effort name
        // carrying CR/LF must not smuggle a row break into the returned row
        // (the joined string alone is not enough once parts exist).
        const badgeParts = item.badgeParts?.map(part => ({
          kind: part.kind,
          text: singlePhysicalLine(part.text),
        }))
        lines.push(this.theme.description(this.wrappedBadgeLine(badge, width, badgeParts)))
        hits.push({ kind: 'inert' })
        priorities.push(ROW_PRIORITY.wrappedBadge)
      } else {
        lines.push(this.renderItem(item, isSelected, width, descriptionSingleLine, primaryColumnWidth))
        hits.push({ kind: 'item', value: item.value, index: i })
        priorities.push(itemPriority)
      }
      // selected-below: the selected item's detail is a real physical row
      // (inert in the hit map, so a pointer event on it can never activate a
      // neighbour), counted by the row-budget fit loop above. A wrapped badge
      // does not suppress it (a failure row keeps its diagnostic detail).
      if (this.descriptionMode === 'selected-below' && isSelected && descriptionSingleLine !== undefined) {
        lines.push(this.theme.description(truncateToWidth(`    ${descriptionSingleLine}`, width, '')))
        hits.push({ kind: 'inert' })
        priorities.push(ROW_PRIORITY.detail)
      }
    }

    // Add scroll indicators if needed
    if (startIndex > 0 || endIndex < this.filteredItems.length) {
      const scrollText = this.selectedIndex < 0
        ? `  (0/${this.filteredItems.length})`
        : `  (${this.selectedIndex + 1}/${this.filteredItems.length})`
      // Truncate if too long for terminal
      lines.push(this.theme.scrollInfo(truncateToWidth(scrollText, width - 2, '')))
      hits.push({ kind: 'inert' })
      priorities.push(ROW_PRIORITY.indicator)
    }

    return { lines, hits, priorities }
  }

  handleInput(keyData: string): void {
    const kb = getKeybindings()
    // Navigation/selection always operates on the FILTERED list (which
    // tracks the live query whether or not search is enabled): with
    // search disabled, setFilter narrows filteredItems, so bounds over
    // the raw items would walk into invisible rows. (Moved from fork
    // divergence X001; upstream semantics restored.)
    const displayItems = this.filteredItems
    // Zero-match invariant: with nothing to navigate, every navigation
    // key is a no-op — selectedIndex must stay 0 (a wrap on an empty
    // list would otherwise produce -1/1 and break the invariant).
    // Search keys still reach the search box below (typing refines the
    // query), so the guard sits on the navigation branches only.
    if (displayItems.length === 0) {
      if (
        kb.matches(keyData, 'tui.select.up') ||
        kb.matches(keyData, 'tui.select.down') ||
        kb.matches(keyData, 'tui.select.pageUp') ||
        kb.matches(keyData, 'tui.select.pageDown')
      ) {
        return
      }
    }
    // Up arrow - wrap to bottom when at top
    if (kb.matches(keyData, 'tui.select.up')) {
      this.selectedIndex = this.selectedIndex === 0 ? displayItems.length - 1 : this.selectedIndex - 1
      this.notifySelectionChange()
    }
    // Down arrow - wrap to top when at bottom
    else if (kb.matches(keyData, 'tui.select.down')) {
      this.selectedIndex = this.selectedIndex === displayItems.length - 1 ? 0 : this.selectedIndex + 1
      this.notifySelectionChange()
    }
    // Page up/down - move by a visible page
    else if (kb.matches(keyData, 'tui.select.pageUp')) {
      this.selectedIndex = Math.max(0, this.selectedIndex - this.maxVisible)
      this.notifySelectionChange()
    } else if (kb.matches(keyData, 'tui.select.pageDown')) {
      this.selectedIndex = Math.min(displayItems.length - 1, this.selectedIndex + this.maxVisible)
      this.notifySelectionChange()
    }
    // Enter
    else if (kb.matches(keyData, 'tui.select.confirm')) {
      const selectedItem = displayItems[this.selectedIndex]
      if (selectedItem && this.onSelect) {
        this.onSelect(selectedItem)
      }
    }
    // Escape or Ctrl+C
    else if (kb.matches(keyData, 'tui.select.cancel')) {
      if (this.onCancel) {
        this.onCancel()
      }
    }
    // Any other key edits the search box when search is enabled. Only a
    // VALUE change re-derives the filtered list (which resets the selection
    // to the top): a cursor move (left/right/ctrl+…) or a key the Input
    // ignores must not throw away the user's current row.
    else if (this.searchEnabled && this.searchInput) {
      const before = this.searchInput.getValue()
      this.searchInput.handleInput(keyData)
      const after = this.searchInput.getValue()
      if (after !== before) this.applyFilter(after)
    }
  }

  /**
   * Mouse parity (v0.85.1 SelectList-style interaction on the Host
   * picker): the hit map from the LAST render decides what a pointer
   * event may act on — the search Input row, an item row, or inert
   * chrome (headers, group headers, blank spacers, scroll indicator,
   * hint, no-match text). A press records the pressed item's VALUE; a
   * synthesized click only activates when the same physical row still
   * resolves to that exact value, so an async setItems() between press
   * and release can never transfer activation to a different item.
   * Wheel moves one logical selection step (wrapping like the keyboard).
   */
  handleMouse(event: TuiMouseEvent): TuiMouseDispatchResult | TuiMouseEventResult | undefined {
    // A click ends any gesture, every left press starts a fresh one, and an
    // EFFECTIVE wheel (a non-zero delta, even at a boundary that changes no
    // selection) retires the old item press: a release on the cell that still
    // shows the pressed row must never activate an item a wheel has already
    // navigated away from. These boundaries come BEFORE the width guard / hit
    // lookup / search dispatch / inert return, so a delegated search press (or
    // a press on stale-width or missing-hit geometry) still replaces the old
    // latch. The TUI keeps the picker as the press target for a handled search
    // press, so a later release on the same cell synthesizes a click that must
    // not match a stale identity. The local copy still guards the valid-row
    // comparison below.
    const pressedValue = this.mousePressedValue
    if (
      event.type === 'click'
      || (event.type === 'press' && event.button === 'left')
      || (event.type === 'wheel' && (event.wheelDelta ?? 0) !== 0)
    ) {
      this.mousePressedValue = undefined
    }
    // The hit map is only valid for the last painted width: a resize
    // that has not been repainted must not dispatch against stale
    // geometry (last-painted geometry is authoritative).
    if (event.width !== this.lastRenderWidth) return undefined
    const hit = this.hitMap[event.y]
    if (!hit) return undefined

    if (hit.kind === 'search') {
      if (event.type !== 'press') return undefined
      if (this.searchInput === undefined) return undefined
      // The search Input occupies the full row; translate to its local
      // coordinates and rewrite the gesture/focus target to THIS picker
      // (the Input is a private field not reachable from the mounted
      // tree — X018 liveness tracks the mounted unit).
      const result = dispatchMouseEvent(this.searchInput, { ...event, y: 0 })
      if (!result) return undefined
      return {
        ...result,
        ...(result.focus ? { focusTarget: this } : {}),
        target: {
          component: this,
          originX: event.screenX - event.x,
          originY: event.screenY - event.y,
          width: event.width,
          height: event.height,
        },
      }
    }

    if (hit.kind === 'item') {
      if (event.type === 'wheel' && event.wheelDelta) {
        if (this.filteredItems.length === 0) return undefined
        const delta = event.wheelDelta < 0 ? -1 : 1
        const previousIndex = this.selectedIndex
        if (delta < 0) {
          this.selectedIndex = this.selectedIndex === 0 ? this.filteredItems.length - 1 : this.selectedIndex - 1
        } else {
          this.selectedIndex = this.selectedIndex === this.filteredItems.length - 1 ? 0 : this.selectedIndex + 1
        }
        if (this.selectedIndex !== previousIndex) this.notifySelectionChange()
        return { handled: true, render: this.selectedIndex !== previousIndex }
      }
      if (event.button !== 'left' || (event.type !== 'press' && event.type !== 'click')) return undefined
      if (event.type === 'press') {
        // The hit map is last-painted geometry: resolve the CURRENT
        // index by the pressed VALUE (a setItems() between paint and
        // press may have reordered rows WITHOUT a repaint, so the stale
        // index can point at a different item). No match => reject the
        // press — the pressed row no longer exists.
        const currentIndex = this.filteredItems.findIndex(candidate => candidate.value === hit.value)
        if (currentIndex === -1) return undefined
        this.mousePressedValue = hit.value
        if (this.selectedIndex !== currentIndex) {
          this.selectedIndex = currentIndex
          this.notifySelectionChange()
        }
        return { handled: true, focus: true }
      }
      // click: activation must not transfer to a different logical item
      // after an async refresh. The hit map is last-painted geometry, so
      // the pressed VALUE is the identity — resolve the CURRENT item by
      // that value (a setItems() between press and release may have
      // reordered/replaced rows WITHOUT a repaint yet, so the index in
      // the stale hit map can point at a different item). No match => drop.
      if (pressedValue !== hit.value) return undefined
      const item = this.filteredItems.find(candidate => candidate.value === hit.value)
      if (item && this.onSelect) this.onSelect(item)
      return { handled: true }
    }

    return undefined
  }

  /**
   * Host-driven gesture boundary (mouse parity): retire the item press when
   * another input — keyboard navigation, a wheel outside this picker's item
   * rows or a new gesture on the owning surface — invalidates it. The next
   * synthesized click may no longer activate the previously pressed item.
   * Candidate selection, Enter/Esc handling and onSelect ordering are
   * unchanged.
   */
  clearMousePress(): void {
    this.mousePressedValue = undefined
  }

  /** Re-derive the filtered list from the current query and clamp selection.
   * `preserveSelection` keeps the currently selected row (by value) when it
   * survives the filter — used by setItems, where the query did not change
   * and snapping back to the top would fight the user's cursor. */
  private applyFilter(query: string, preserveSelection = false): void {
    this.filterQuery = query
    const previousValue = preserveSelection ? this.filteredItems[this.selectedIndex]?.value : undefined
    const trimmed = query.trim()
    if (trimmed === '') {
      this.filteredItems = this.items
    } else {
      const needle = trimmed.toLowerCase()
      const tokens = trimmed.split(/\s+/).filter(Boolean)
      const matched: Array<{ readonly item: SearchablePickerItem; readonly index: number; readonly exact: boolean; readonly score: number }> = []
      for (const [index, item] of this.items.entries()) {
        // Precomputed lowercased search text: filtering a large picker
        // no longer re-lowercases every field on every keystroke.
        const searchable = this.searchTexts.get(item) ?? ''
        const fuzzyFields = this.fuzzyTexts.get(item) ?? []
        let score = 0
        let matchesAll = true
        for (const token of tokens) {
          if (searchable.includes(token.toLowerCase())) {
            score += SUBSTRING_TOKEN_SCORE
            continue
          }
          let bestScore: number | undefined
          for (const field of fuzzyFields) {
            const result = fuzzyMatch(token, field)
            if (result.matches && (bestScore === undefined || result.score < bestScore)) bestScore = result.score
          }
          if (bestScore === undefined) {
            matchesAll = false
            break
          }
          score += bestScore
        }
        if (!matchesAll) continue
        matched.push({ item, index, exact: searchable.includes(needle), score })
      }
      const hasGroups = this.items.some(item => this.groupKeyOf(item) !== '')
      if (!hasGroups) {
        matched.sort((a, b) => {
          if (a.exact !== b.exact) return a.exact ? -1 : 1
          if (!a.exact && a.score !== b.score) return a.score - b.score
          return a.index - b.index
        })
      }
      this.filteredItems = matched.map(entry => entry.item)
    }
    this.recomputeVisibleBudget()
    if (previousValue !== undefined) {
      const index = this.filteredItems.findIndex(item => item.value === previousValue)
      if (index !== -1) {
        this.selectedIndex = index
        return
      }
    }
    this.selectedIndex = 0
  }

  /** Lowercased value+label+description+group+aliases per item, for fast
   * filtering. The group is searchable so a provider name/id finds its
   * models; `searchText` carries aliases the display row does not show. */
  private buildSearchTexts(items: SearchablePickerItem[]): Map<SearchablePickerItem, string> {
    return new Map(items.map(item => [item, this.searchableTextOf(item)]))
  }

  private buildFuzzyTexts(items: SearchablePickerItem[]): Map<SearchablePickerItem, readonly string[]> {
    return new Map(items.map(item => [item, [
      ...(item.fuzzyFields ?? [
        item.value,
        item.label,
        item.description ?? '',
        item.group ?? '',
        item.groupKey ?? '',
        item.searchText ?? '',
      ]),
    ].map(field => field.toLowerCase())]))
  }

  /** The stable group identity: `groupKey` when set, else the `group` label. */
  private groupKeyOf(item: SearchablePickerItem): string {
    return item.groupKey ?? item.group ?? ''
  }

  private searchableTextOf(item: SearchablePickerItem): string {
    return [
      item.value,
      item.label,
      item.description ?? '',
      item.group ?? '',
      item.groupKey ?? '',
      item.searchText ?? '',
    ].join('\n').toLowerCase()
  }

  private addHintLine(lines: string[], hits: PickerMouseHit[], priorities: number[], width: number): void {
    // The hint is one physical row: a caller-provided hint text is
    // projected before truncation (same single-row contract as the rest
    // of the chrome).
    const hint = singlePhysicalLine(this.options.hint ?? (this.searchEnabled
      ? 'Type to filter · ↑↓ navigate · Enter select · Esc close'
      : '↑↓ navigate · Enter select · Esc close'))
    lines.push('')
    hits.push({ kind: 'inert' })
    priorities.push(ROW_PRIORITY.spacer)
    lines.push(this.theme.scrollInfo(truncateToWidth(`  ${hint}`, width - 2, '')))
    hits.push({ kind: 'inert' })
    priorities.push(ROW_PRIORITY.hint)
  }

  private renderItem(
    item: SearchablePickerItem,
    isSelected: boolean,
    width: number,
    descriptionSingleLine: string | undefined,
    primaryColumnWidth: number,
  ): string {
    const prefix = isSelected ? this.theme.selectedPrefix('> ') : '  '
    const prefixWidth = visibleWidth(prefix)

    // selected-below (command-palette detail) renders the selected detail on
    // its own row; the column layout can pair a trailing badge with the
    // description column instead of hiding the row's description.
    if (this.descriptionMode === 'selected-below') {
      return this.renderPrimaryLine(item, prefix, prefixWidth, width, isSelected)
    }

    if (descriptionSingleLine && width > 40) {
      const effectivePrimaryColumnWidth = Math.max(1, Math.min(primaryColumnWidth, width - prefixWidth - 4))
      const maxPrimaryWidth = Math.max(1, effectivePrimaryColumnWidth - PRIMARY_COLUMN_GAP)
      const badge = item.badge === undefined ? '' : normalizeToSingleLine(item.badge)
      const badgeTail = badge === '' ? '' : `  ${badge}`
      const labelBudget = badgeTail === '' ? maxPrimaryWidth : Math.max(1, maxPrimaryWidth - visibleWidth(badgeTail))
      const truncatedValue = this.truncatePrimary(item, isSelected, labelBudget, effectivePrimaryColumnWidth)
      const plainPrimary = `${truncatedValue}${badgeTail}`
      const primaryWidth = visibleWidth(plainPrimary)
      const spacing = ' '.repeat(Math.max(1, effectivePrimaryColumnWidth - primaryWidth))
      const descriptionStart = prefixWidth + primaryWidth + spacing.length
      const remainingWidth = width - descriptionStart - 2 // -2 for safety

      if (remainingWidth > MIN_DESCRIPTION_WIDTH) {
        const truncatedDesc = truncateToWidth(descriptionSingleLine, remainingWidth, '')
        if (isSelected) {
          return this.theme.selectedText(`${prefix}${plainPrimary}${spacing}${truncatedDesc}`)
        }

        const descText = this.theme.description(`${badgeTail}${spacing}${truncatedDesc}`)
        return prefix + truncatedValue + descText
      }
    }
    if (item.badge !== undefined) return this.renderPrimaryLine(item, prefix, prefixWidth, width, isSelected)

    const maxWidth = width - prefixWidth - 2
    const truncatedValue = this.truncatePrimary(item, isSelected, maxWidth, maxWidth)
    if (isSelected) {
      return this.theme.selectedText(`${prefix}${truncatedValue}`)
    }

    return prefix + truncatedValue
  }

  /** The wrapped badge line, right-aligned against the row edge. When the
   *  badge is itself wider than the grant it drops leading WHOLE parts (keeping
   *  the most specific TAIL, e.g. `/model`'s effort token) rather than
   *  truncating the tail away, so a state chip is always whole or absent and an
   *  ultra-narrow row never loses the value the user is actively editing. A
   *  badge whose last surviving part is itself a chip renders as the padded
   *  blank row (a chip is never sliced); the `…` marks every non-empty
   *  survivor. */
  private wrappedBadgeLine(
    badge: string,
    width: number,
    parts?: readonly SearchablePickerBadgePart[],
  ): string {
    let text = badge
    if (visibleWidth(badge) > width) {
      const tail = this.tailPartsToWidth(badge, Math.max(1, width - 1), parts)
      text = tail === '' ? '' : `…${tail}`
    }
    return ' '.repeat(Math.max(0, width - visibleWidth(text))) + text
  }

  /** The longest suffix of the badge within `width`. Whole parts drop from the
   *  left while the remainder still overflows; a lone `chip` survivor that still
   *  overflows is dropped TOO (whole or absent), while a lone `text` survivor is
   *  trimmed on VISIBLE boundaries — never inside an SGR sequence — and
   *  re-prefixed with the last SGR sequence the trim dropped, so the survivor
   *  keeps its own ink (ANSI cannot resume a style after a cut). Without
   *  `parts` the joined badge is split on ` · ` as a best-effort fallback for
   *  callers that cannot supply the real boundaries (every part is then
   *  `text`). */
  private tailPartsToWidth(
    badge: string,
    width: number,
    parts?: readonly SearchablePickerBadgePart[],
  ): string {
    const kept: SearchablePickerBadgePart[] = parts === undefined
      ? badge.split(' · ').map(text => ({ kind: 'text', text }))
      : [...parts]
    while (kept.length > 1 && visibleWidth(joinBadgeParts(kept)) > width) kept.shift()
    const tail = joinBadgeParts(kept)
    if (visibleWidth(tail) <= width) return tail
    return kept[0]!.kind === 'chip' ? '' : this.trimTextToWidth(kept[0]!.text, width)
  }

  /** The longest suffix of one pre-painted `text` part within `width`, trimmed
   *  only BETWEEN whole SGR sequences and re-prefixed with the last SGR
   *  sequence the trim dropped, so the survivor keeps its ink. */
  private trimTextToWidth(text: string, width: number): string {
    const tokens = text.match(SGR_OR_CHAR) ?? []
    let start = 0
    while (start < tokens.length && visibleWidth(tokens.slice(start).join('')) > width) start += 1
    let ink = ''
    for (let index = 0; index < start; index += 1) {
      const token = tokens[index]!
      if (token.startsWith('\x1b[')) ink = token
    }
    return ink + tokens.slice(start).join('')
  }

  /** `wrap-when-needed`: move this item's badge to a second physical row when
   *  the FULL label plus the LAYOUT badge (2-cell prefix + 2-cell gap) cannot
   *  fit the grant. Selection-independent, so moving the cursor never changes
   *  an item's own physical height. */
  private shouldWrapBadge(item: SearchablePickerItem, width: number): boolean {
    if (this.options.badgeLayout !== 'wrap-when-needed') return false
    if (item.badge === undefined || item.badge === '') return false
    const measure = normalizeToSingleLine(item.badgeLayoutText ?? item.badge)
    const needed = 2 + visibleWidth(this.getDisplayValue(item)) + 2 + visibleWidth(measure)
    return needed > width
  }

  /** One primary row with an optional right-aligned badge. The label yields
   * width to the badge (the badge is the status fact, the label the value);
   * on a row too narrow for both, the status wins and is itself clipped. */
  private renderPrimaryLine(
    item: SearchablePickerItem,
    prefix: string,
    prefixWidth: number,
    width: number,
    isSelected: boolean,
  ): string {
    const badge = item.badge === undefined ? undefined : normalizeToSingleLine(item.badge)
    const badgeSuffix = badge === undefined || badge === '' ? '' : `  ${badge}`
    const badgeWidth = visibleWidth(badgeSuffix)
    const labelBudget = width - prefixWidth - badgeWidth
    if (labelBudget < 1) {
      const text = truncateToWidth(`${prefix}${badge ?? ''}`, width, '')
      return isSelected ? this.theme.selectedText(text) : this.theme.description(text)
    }
    const label = truncateToWidth(this.getDisplayValue(item), labelBudget, '')
    if (badgeSuffix === '') return isSelected ? this.theme.selectedText(`${prefix}${label}`) : prefix + label
    // Only the OPT-IN advanced badge layout (wrap-when-needed, used by /model)
    // also RIGHT-ALIGNS the badge against the row edge. The default `inline`
    // layout keeps the historical TRAILING badge byte-for-byte for every other
    // consumer (e.g. the /settings allowlist's allowed/unavailable badges).
    if (this.options.badgeLayout !== 'wrap-when-needed') {
      if (isSelected) {
        return this.theme.selectedText(truncateToWidth(`${prefix}${label}${badgeSuffix}`, width, ''))
      }
      return prefix + label + this.theme.description(badgeSuffix)
    }
    const pad = ' '.repeat(Math.max(0, labelBudget - visibleWidth(label)))
    if (isSelected) {
      return this.theme.selectedText(truncateToWidth(`${prefix}${label}${pad}${badgeSuffix}`, width, ''))
    }
    return `${prefix}${label}${pad}` + this.theme.description(badgeSuffix)
  }

  private getPrimaryColumnWidth(): number {
    const { min, max } = this.getPrimaryColumnBounds()
    const widestPrimary = this.filteredItems.reduce((widest, item) => {
      return Math.max(widest, visibleWidth(this.getDisplayValue(item)) + PRIMARY_COLUMN_GAP)
    }, 0)

    return clamp(widestPrimary, min, max)
  }

  private getPrimaryColumnBounds(): { min: number; max: number } {
    const rawMin =
      this.layout.minPrimaryColumnWidth ?? this.layout.maxPrimaryColumnWidth ?? DEFAULT_PRIMARY_COLUMN_WIDTH
    const rawMax =
      this.layout.maxPrimaryColumnWidth ?? this.layout.minPrimaryColumnWidth ?? DEFAULT_PRIMARY_COLUMN_WIDTH

    return {
      min: Math.max(1, Math.min(rawMin, rawMax)),
      max: Math.max(1, Math.max(rawMin, rawMax)),
    }
  }

  private truncatePrimary(
    item: SearchablePickerItem,
    isSelected: boolean,
    maxWidth: number,
    columnWidth: number,
  ): string {
    const displayValue = this.getDisplayValue(item)
    const truncatedValue = this.layout.truncatePrimary
      ? this.layout.truncatePrimary({
          text: displayValue,
          maxWidth,
          columnWidth,
          item,
          isSelected,
        })
      : truncateToWidth(displayValue, maxWidth, '')

    return truncateToWidth(truncatedValue, maxWidth, '')
  }

  private getDisplayValue(item: SearchablePickerItem): string {
    // Single-row contract: the primary display value is projected so an
    // embedded CR/LF can never leak into the framebuffer as extra
    // physical rows; measurement (column width, badge wrap) and rendering
    // share the same projection. Deliberately NOT trimmed — a label may
    // carry structural whitespace. Search stays RAW (see
    // searchableTextOf): a multiline label still matches by any of its
    // lines while the row renders collapsed.
    return singlePhysicalLine(item.label || item.value)
  }

  private notifySelectionChange(): void {
    // selected-below: the detail row of the NEW selection changes the row
    // budget, so re-derive the item grant after the move.
    if (this.descriptionMode === 'selected-below') this.recomputeVisibleBudget()
    const selectedItem = this.filteredItems[this.selectedIndex]
    if (selectedItem && this.onSelectionChange) {
      this.onSelectionChange(selectedItem)
    }
  }

  getSelectedItem(): SearchablePickerItem | null {
    const item = this.filteredItems[this.selectedIndex]
    return item || null
  }

  /**
   * The selected item ONLY while the LAST painted frame really drew a row for
   * it (a read-only presentation fact, never a second selection authority).
   *
   * The `/view-image` list offers its `View` action from the pinned bar; that
   * action must not point at an item the tiny-grant fit dropped from the paint
   * (a hidden selection is not a visible target). The answer is derived from
   * the SAME hit map pointer events use, so the bar and the rows can never
   * disagree about what was painted.
   */
  paintedSelectedItem(): SearchablePickerItem | null {
    const selected = this.filteredItems[this.selectedIndex]
    if (selected === undefined) return null
    return this.hitMap.some(hit => hit.kind === 'item' && hit.value === selected.value) ? selected : null
  }
}
