/**
 * Pure layout constants and rendering helpers for the Session Workspace panel.
 *
 * The declarations here carry no panel state, perform no IO, and never import
 * the panel class.
 *
 * @module @xmoon76/dsh-pi-tui/tui/panels/session-workspace-layout
 */

import {
  CURSOR_MARKER,
  renderFakeCursor,
  truncateToWidth,
  visibleWidth,
} from '@xmoon76/pi-tui'
import {
  SESSION_BROWSER_VIEW_OPTIONS,
  type SessionBrowserReadSnapshot,
} from '../../app/command/session-browser-presentation.ts'
import type { WorkspaceEnvironmentResource } from '../../runtime/session-workspace-facts-port.ts'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'
import type { SessionWorkspacePriority } from '../presentation/session-workspace-view.ts'
import { color } from '../theme/runtime.ts'
import type {
  HitRegion,
  SafeInputLine,
  WheelZoneKind,
  WorkspaceProjection,
} from './session-workspace-contracts.ts'

export const EMPTY_SNAPSHOT: SessionBrowserReadSnapshot = {
  listState: 'loading',
  rows: [],
  query: '',
  resumePending: false,
  searchState: 'idle',
  searchResults: [],
  hasMore: false,
  listRevision: 0,
}

/** The two-column layout threshold (frozen by the PR3 product contract). */
export const WIDE_MIN_COLUMNS = 80

export const WIDE_MIN_ROWS = 12

/** The smallest left column and the smallest right Inspector column. */
export const WIDE_LEFT_MIN_CELLS = 44

export const WIDE_RIGHT_MIN_CELLS = 34

/** From this terminal width the right Inspector may paint two complete facts
 *  per row; below it every fact owns its own full-width label/value rows. */
export const WIDE_TWO_FACT_MIN_COLUMNS = 120

/** One Inspector identity region (title/status/freshness/notice) plus at least
 *  one real compact fact row. The split decision never depends on loading/error
 *  data. */
export const INSPECTOR_SPLIT_MIN_BUDGET = 6

/** The title cells a Folder or tagged Session row keeps before a secondary fact
 *  or a right-aligned status/count group may take the rest of the row. */
export const MIN_TITLE_CELLS = 8

const GROUP_LABEL: Record<SessionWorkspacePriority, string> = {
  needs: 'Needs attention',
  working: 'Working',
  unread: 'Completed · unread',
  recent: 'Recent',
}

/** One Reader's complete official Markdown source must stay bounded. This is
 *  a UI retention policy, not a Host response limit. */
export const SESSION_READER_MAX_SOURCE_CODE_UNITS = 4_194_304

/** One Reader's rendered physical-row budget at the current width. A larger
 *  document is a truthful `too-large` result, never a truncated transcript. */
export const SESSION_READER_MAX_RENDERED_ROWS = 100_000

/** The retained UI diagnostic is a bounded summary; the full safe reason is
 *  already emitted by the command bridge's diagnostics channel. */
export const SESSION_READER_MAX_ERROR_CODE_UNITS = 4_096

/** Error bodies are summarized to at most two body widths before wrapping, so
 *  a hostile 500 response never creates thousands of invisible styled rows. */
export const SESSION_READER_ERROR_SUMMARY_LINES = 2

/** The shared View Options candidate table. The label/order/current authority
 *  is the SAME table the TSP presenter consumes. */
export const VIEW_OPTION_COUNT = SESSION_BROWSER_VIEW_OPTIONS.length

/** The option at one table index (the table is a fixed, exhaustive list). */
export function viewOptionAt(index: number): (typeof SESSION_BROWSER_VIEW_OPTIONS)[number] {
  return SESSION_BROWSER_VIEW_OPTIONS[Math.min(Math.max(0, index), VIEW_OPTION_COUNT - 1)]!
}

/** Truncate one rendered line to the pane width and pad it with plain spaces. */
export function fit(text: string, width: number): string {
  if (width <= 0) return ''
  const clamped = truncateToWidth(text, width, '…', false)
  const padding = width - visibleWidth(clamped)
  return padding > 0 ? clamped + ' '.repeat(padding) : clamped
}

function markerCount(line: string, marker: string): number {
  let count = 0
  for (let index = line.indexOf(marker); index >= 0; index = line.indexOf(marker, index + marker.length)) {
    count += 1
  }
  return count
}

/** The private start/end wrappers `renderFakeCursor()` uses, DERIVED from its
 *  public contract instead of duplicating the fork's protocol bytes. */
const FAKE_CURSOR_PROBE = renderFakeCursor('\u0000')

const FAKE_CURSOR_PROBE_INDEX = FAKE_CURSOR_PROBE.indexOf('\u0000')

const FAKE_CURSOR_START_MARKER = FAKE_CURSOR_PROBE.slice(0, FAKE_CURSOR_PROBE_INDEX)

const FAKE_CURSOR_END_MARKER = FAKE_CURSOR_PROBE.slice(FAKE_CURSOR_PROBE_INDEX + 1)

/**
 * Project one focused/unfocused `Input.render()` row through the plain
 * terminal policy. The Input's own hardware/fake cursor markers are
 * re-applied around SAFE text; every Host/user byte is projected as a plain
 * single row, so a legal Host path containing ESC/C1/LF cannot inject a
 * terminal sequence or break the row/hit-map. The raw Input value (the value
 * `Enter` submits) is never touched.
 *
 * A focused Input renders `before + CURSOR_MARKER + fakeCursor(at) + after`.
 * The fake cursor wraps exactly one grapheme, and the plain policy strips its
 * private markers, so the first safe grapheme after the hardware marker is the
 * caret cell. `safe` is true only when the raw VALUE itself needed no
 * projection, which is also the only case where the exact click-to-position
 * contract is used.
 */
export function projectInputLine(rawLine: string, width: number, value: string): SafeInputLine {
  const safeValue = sanitizedPhysicalLine(value) === value
  if (markerCount(rawLine, CURSOR_MARKER) === 1
    && markerCount(rawLine, FAKE_CURSOR_START_MARKER) === 1
    && markerCount(rawLine, FAKE_CURSOR_END_MARKER) === 1) {
    const cursorAt = rawLine.indexOf(CURSOR_MARKER)
    const startAt = rawLine.indexOf(FAKE_CURSOR_START_MARKER)
    const endAt = rawLine.indexOf(FAKE_CURSOR_END_MARKER)
    if (cursorAt < startAt && startAt < endAt) {
      const before = rawLine.slice(0, cursorAt)
      const at = rawLine.slice(startAt + FAKE_CURSOR_START_MARKER.length, endAt)
      const after = rawLine.slice(endAt + FAKE_CURSOR_END_MARKER.length)
      const safeBefore = sanitizedPhysicalLine(before)
      const safeAt = sanitizedPhysicalLine(at) || ' '
      const safeAfter = sanitizedPhysicalLine(after)
      const rebuilt = `${safeBefore}${CURSOR_MARKER}${renderFakeCursor(safeAt)}${safeAfter}`
      if (visibleWidth(rebuilt) <= width) return { line: fit(rebuilt, width), safe: safeValue }
    }
  }
  // An unfocused row, a value that spoofed the app's own cursor markers, or a
  // projection that grew past the row budget: strip the app markers FIRST (the
  // plain policy would treat an APC marker as an unterminated string and eat
  // the rest of the row), then keep the safe single-line text and drop the
  // fake caret. A hostile value never gets an unsafe caret.
  const stripped = rawLine
    .replaceAll(CURSOR_MARKER, '')
    .replaceAll(FAKE_CURSOR_START_MARKER, '')
    .replaceAll(FAKE_CURSOR_END_MARKER, '')
  const safeLine = sanitizedPhysicalLine(stripped)
  return { line: fit(safeLine, width), safe: safeValue }
}

/** The current-value state chip of a Session row. ONE whole device: it is never
 *  sliced and never recoloured by selection. */
export const CURRENT_CHIP_TEXT = '[current]'

export const CURRENT_CHIP_CELLS = 1 + visibleWidth(CURRENT_CHIP_TEXT)

/** SB-4A: the neutral pinned state chip. ONE whole device with the SAME atomic
 *  / non-recolouring rules as `[current]`; it yields whole before a readable
 *  identity or the key status group. */
const PINNED_CHIP_TEXT = '[pinned]'

export const PINNED_CHIP_CELLS = 1 + visibleWidth(PINNED_CHIP_TEXT)

const SCHEDULED_CHIP_TEXT = '[scheduled]'

const SCHEDULED_CHIP_CELLS = 1 + visibleWidth(SCHEDULED_CHIP_TEXT)

/** How an existing identity budget is split between the title and the optional
 *  disambiguating short id / whole state chips. A title-less row paints its
 *  canonical short id as the identity. `[current]` outranks `[pinned]`: the
 *  lower-priority chip yields whole instead of shrinking the title below a
 *  readable prefix. */
export function identityCells(
  cells: number,
  shortId: string,
  current: boolean,
  pinned: boolean,
  scheduled: boolean,
  showId: boolean,
  titled: boolean,
): { readonly label: number; readonly id: number; readonly chip: number; readonly pinnedChip: number; readonly scheduledChip: number } {
  const chip = current && cells >= CURRENT_CHIP_CELLS + 1 ? CURRENT_CHIP_CELLS : 0
  const id = titled && showId && cells > chip + 2 + visibleWidth(shortId)
    ? 2 + visibleWidth(shortId)
    : 0
  // Pinned and scheduled are optional identity chips: each yields whole
  // before the disambiguating id or a readable title, never the reverse.
  const minimumLabel = titled ? MIN_TITLE_CELLS : 1
  const pinnedChip = pinned && cells - chip - id >= PINNED_CHIP_CELLS + minimumLabel ? PINNED_CHIP_CELLS : 0
  const scheduledChip = scheduled && cells - chip - id - pinnedChip >= SCHEDULED_CHIP_CELLS + minimumLabel
    ? SCHEDULED_CHIP_CELLS
    : 0
  return { label: Math.max(0, cells - chip - pinnedChip - scheduledChip - id), id, chip, pinnedChip, scheduledChip }
}

/** Compose the title-first identity: title (or the canonical short id when the
 *  sanitized title is empty), then only the necessary short id, then the whole
 *  current/pinned state chips. The caller has already reserved the cells. */
export function composeIdentity(
  title: string | undefined,
  shortId: string,
  cells: number,
  options: { readonly selected: boolean; readonly showId: boolean; readonly current: boolean; readonly pinned: boolean; readonly scheduled: boolean },
): string {
  const titled = title !== undefined && title.trim() !== ''
  const split = identityCells(Math.max(0, cells), shortId, options.current, options.pinned, options.scheduled, options.showId, titled)
  const chip = `${split.chip === 0 ? '' : color.textMuted(` ${CURRENT_CHIP_TEXT}`)}${split.pinnedChip === 0 ? '' : color.textMuted(` ${PINNED_CHIP_TEXT}`)}${split.scheduledChip === 0 ? '' : color.textMuted(` ${SCHEDULED_CHIP_TEXT}`)}`
  if (!titled) {
    const label = truncateToWidth(shortId, Math.max(0, cells - split.chip - split.pinnedChip - split.scheduledChip), '…', false)
    return `${options.selected ? color.textStrong(label) : color.text(label)}${chip}`
  }
  const label = truncateToWidth(title, split.label, '…', false)
  const painted = options.selected ? color.textStrong(label) : color.text(label)
  const id = split.id === 0 ? '' : `  ${color.textDim(shortId)}`
  return `${painted}${id}${chip}`
}

/** The visible title prefix this row really paints in its identity slot before
 *  any disambiguating id is added. Two rows sharing it would be
 *  indistinguishable on screen, so only that colliding set keeps its short id. */
export function identityTitlePrefix(
  title: string | undefined,
  shortId: string,
  cells: number,
  current: boolean,
  pinned: boolean,
  scheduled: boolean,
): string {
  if (title === undefined || title.trim() === '') return shortId
  const split = identityCells(Math.max(0, cells), shortId, current, pinned, scheduled, false, true)
  return truncateToWidth(title, split.label, '…', false)
}

/** Pad one already-truncated column to its exact cell budget. */
export function padColumn(text: string, cells: number): string {
  const padding = cells - visibleWidth(text)
  return padding > 0 ? text + ' '.repeat(padding) : text
}

/** Right-align a trailing fact on one already-composed left label. */
export function withTrailing(left: string, trailing: string, width: number): string {
  const room = width - visibleWidth(trailing)
  if (room <= 0) return truncateToWidth(left, width, '…', false)
  const clipped = truncateToWidth(left, room, '…', false)
  return `${clipped}${' '.repeat(Math.max(0, room - visibleWidth(clipped)))}${trailing}`
}

/** Keep the selected index inside its viewport with the smallest rebase. */
export function rebaseOffset(offset: number, selected: number, count: number, viewport: number): number {
  if (viewport <= 0) return 0
  let next = offset
  if (selected < next) next = selected
  if (selected >= next + viewport) next = selected - viewport + 1
  return Math.min(Math.max(0, next), Math.max(0, count - viewport))
}

export const EMPTY_PROJECTION: WorkspaceProjection = {
  order: [],
  byId: new Map(),
  environmentsById: new Map(),
  pinned: [],
  proven: false,
}

export function sameResources(
  left: readonly WorkspaceEnvironmentResource[],
  right: readonly WorkspaceEnvironmentResource[],
): boolean {
  return left.length === right.length
    && left.every((resource, index) => resource.kind === right[index]?.kind && resource.path === right[index]?.path)
}

/** Whether one painted region is a wheel-only viewport row (never a click). */
export function isWheelZone(kind: HitRegion['kind']): kind is WheelZoneKind {
  return kind === 'wheel-browse' || kind === 'wheel-results' || kind === 'wheel-reader' || kind === 'wheel-inspector' || kind === 'wheel-view'
}
