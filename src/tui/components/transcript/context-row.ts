/**
 * Form-aware standalone Context rows: notice, relay and session recall.
 *
 * A producer-declared Context form decides how one injected row is presented
 * (see `domain/transcript/context-semantics.ts`). `notice` is a one-off account whose
 * producer-authored `summary` is shown below the header at NORMAL brightness
 * and wrapped naturally — the TUI never invents a head/row preview from the
 * payload. `relay` is another Agent's authored message: its sender is named
 * and its body is visible by default at normal brightness. `recall` is
 * material lifted from another session and names its labels.
 *
 * Layout contract (context-card body-indent supplement): the HEADER stays at
 * the transcript left edge like every other container chrome, while the
 * card's OWN body — notice summary/payload, relay body and its long-message
 * marker, recall payload — is subordinate to that header and indented by
 * {@link BODY_INDENT}, matching the Tool card's payload inset. The indent is
 * applied AFTER the body wraps/truncates at the reduced content budget, so
 * the two-cell lead can never push a row past the terminal.
 *
 * Every row stays semantic Context: only presentation primitives are reused.
 * All three wrap/truncate at RENDER time (a resize re-wraps), so no width is
 * baked into the cached component.
 * @module @xmoon76/dsh-pi-tui/tui/components/transcript/context-row
 */

import {
  bindSelectionRowMetadata,
  type RowSelectionMeta,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsiWithSelection,
  type Component,
} from '@xmoon76/pi-tui'
import { iconPrefix } from '../../icons.ts'
import type { IconStyle } from '../../../domain/display/icons.ts'
import { longMessageDisclosureWindow, type LongMessageDisclosureGeometry } from '../../transcript/long-message-disclosure.ts'
import { systemContextBody } from '../../transcript/tool-presentation.ts'
import { agentContextHeader, agentContextHeaderKind } from './agent-context-title.ts'
import { color } from '../../theme/runtime.ts'
import { sanitizedPhysicalLine } from '../../presentation/lines.ts'
import { sanitizeDisplayText } from '../../presentation/terminal-text.ts'
import type { TranscriptMessage } from '../../../transcript.ts'

/** One surfaced `system` Context row narrowed for presentation. */
type ContextSystemRow = Extract<TranscriptMessage, { kind: 'system' }>

/** The card-internal header→body lead. OUTER container chrome stays flat
 * (presentation-convergence addendum v2 §28); this is the card's own
 * header/body hierarchy, the same relationship the Tool card's payload inset
 * expresses. */
const BODY_INDENT = '  '

/** One painted body row plus its copy provenance (X081). */
interface ContextBodyRow {
  readonly text: string
  readonly kind: 'content' | 'blank'
  readonly joinBefore: string | undefined
}

/** The body geometry of one standalone Context card at `width`: the shared
 * indent (EMPTY when the terminal cannot hold it beside at least one content
 * cell, so the lead never overflows a narrow framebuffer) and the content
 * budget the body wraps/truncates at. */
function bodyGeometry(width: number): { indent: string; contentWidth: number } {
  const safeWidth = Math.max(1, width)
  const indent = safeWidth > visibleWidth(BODY_INDENT) ? BODY_INDENT : ''
  return { indent, contentWidth: Math.max(1, safeWidth - visibleWidth(indent)) }
}

/** Wrap one logical text at the current width and paint every physical row.
 * Never truncates to a single row: the caller's contract decides how many
 * rows are shown.
 *
 * Wide-grapheme artifact suppression (width contract): the wrapper cannot
 * split a wide grapheme, so a CONTENT-BEARING logical line can come back as a
 * zero-width physical row beside an over-wide one (a CJK/emoji glyph at
 * content width 1 yields `['', glyph]`). That zero-width row carries no
 * visible content — it is a wrapping artifact, and keeping it would add a
 * ghost physical row and shift the long-message window/threshold math.
 * Provenance is per LOGICAL LINE: a blank or whitespace-only line keeps its
 * established blank-row contract.
 */
function wrappedBodyRowsWithCarry(
  text: string,
  width: number,
  paint: (row: string) => string,
  initialCarry = '',
): { rows: ContextBodyRow[]; carryJoin: string } {
  if (text === '') return { rows: [], carryJoin: initialCarry }
  const safeWidth = Math.max(1, width)
  const rows: ContextBodyRow[] = []
  let carryJoin = initialCarry
  const logicals = text.split(/\r\n|\r|\n/)
  for (let logicalIndex = 0; logicalIndex < logicals.length; logicalIndex++) {
    const logical = logicals[logicalIndex]!
    const initialJoin = logicalIndex === 0 ? undefined : '\n'
    const wrapped = wrapTextWithAnsiWithSelection(logical, safeWidth, undefined, initialJoin, carryJoin)
    carryJoin = wrapped.carryJoin
    const blankLogical = !/\S/.test(logical)
    for (let index = 0; index < wrapped.lines.length; index++) {
      const row = wrapped.lines[index]!
      const trace = wrapped.selection[index]!
      const clipped = truncateToWidth(row, safeWidth, '…')
      // A blank/whitespace-only logical line is NOT an artifact question: its
      // rows are kept exactly as the blank-line contract produces them.
      if (!blankLogical && clipped === '') continue
      rows.push({
        text: paint(clipped),
        // A whitespace-only logical line keeps the established blank-row
        // contract even when the wrapper trims it to an empty painted row;
        // do not turn its excluded/trimmed cells into copyable content.
        // blankLogical only preserves the original paint/artifact decision.
        // A row that actually paints body spaces is content (those spaces are
        // selectable); only a truly zero-width painted row is blank.
        kind: clipped === '' ? 'blank' : 'content',
        joinBefore: trace.joinBefore,
      })
    }
  }
  return { rows, carryJoin }
}

function wrappedBodyRows(text: string, width: number, paint: (row: string) => string): ContextBodyRow[] {
  return wrappedBodyRowsWithCarry(text, width, paint).rows
}

/** The card BODY rows of one logical text: the text wraps/truncates at the
 * reduced body budget, then each physical row takes the shared indent INSIDE
 * the paint call — so the painted row and its indent stay one unit and
 * `visibleWidth(row) <= width` holds at every width. */
function indentedWrappedRows(text: string, width: number, paint: (row: string) => string): ContextBodyRow[] {
  const { indent, contentWidth } = bodyGeometry(width)
  return wrappedBodyRows(text, contentWidth, row => paint(`${indent}${row}`))
}

/** The existing Context body rules for an expanded payload (parsed skill /
 * system envelopes render their content, never raw XML); plain text keeps its
 * raw body. Every payload row is an indented card body row. */
function payloadRows(text: string, width: number): ContextBodyRow[] {
  const safe = sanitizeDisplayText(text)
  const body = systemContextBody(safe)
  const lines = body ?? safe.split('\n')
  const { indent, contentWidth } = bodyGeometry(width)
  const rows: ContextBodyRow[] = []
  let carryJoin = ''
  for (const line of lines) {
    if (line === '') continue
    const wrapped = wrappedBodyRowsWithCarry(line, contentWidth, row => color.textDim(`${indent}${row}`), carryJoin)
    rows.push(...wrapped.rows)
    carryJoin = wrapped.carryJoin
  }
  return rows
}

/** Options shared by the standalone Context row components. */
interface ContextRowOptions {
  readonly message: ContextSystemRow
  readonly expanded: boolean
  readonly expandHint: string
  readonly iconStyle: IconStyle
  /** The already-proven display name of this row's Agent sender (resolved by
   * the application enrichment: official Session title, then descendant
   * Catalog label). `undefined` keeps the row's original title. Only the two
   * exact Agent Context pairs consume it; every other notice/relay row ignores
   * it. */
  readonly senderDisplayName?: string
}

/** The disclosure affordance appended to a muted header when the row is
 * collapsed and has hidden content. */
function expandAffordance(hint: string): string {
  return `  (${hint} to expand)`
}

/** One muted header row, truncated to the current width: the header is
 * chrome (the summary/body carries the content), and every rendered element
 * must stay exactly one physical row. */
function headerRow(text: string, width: number): string {
  return color.textMuted(truncateToWidth(text, Math.max(1, width), '…'))
}

/** Append the card's rows and bind their copy provenance. Headers and the
 * overflow marker stay independent hard rows; body rows keep the two-cell
 * lead excluded and their proven soft joins. */
function bindContextRows(owner: object, width: number, header: string, body: readonly ContextBodyRow[]): string[] {
  const rows = [header, ...body.map(row => row.text)]
  const indentWidth = bodyGeometry(width).indent.length
  const metadata: RowSelectionMeta[] = [
    { kind: 'layout', spans: [], joinBefore: undefined, owner, row: 0 },
  ]
  for (let index = 0; index < body.length; index++) {
    const row = body[index]!
    if (row.kind === 'blank') {
      metadata.push({ kind: 'blank', spans: [], joinBefore: row.joinBefore, owner, row: index + 1 })
      continue
    }
    const rowWidth = visibleWidth(row.text)
    metadata.push({
      kind: 'content',
      spans: rowWidth > indentWidth ? [{ startCol: indentWidth, endCol: rowWidth }] : [],
      joinBefore: row.joinBefore,
      owner,
      row: index + 1,
    })
  }
  return bindSelectionRowMetadata(rows, metadata)
}

/**
 * `form: 'notice'` — a standalone producer notice. Collapsed shows the
 * producer title plus the producer-authored summary at normal brightness
 * (naturally wrapped, never truncated to one row); expanded adds the complete
 * payload. A legacy notice without a summary fabricates nothing.
 */
export class NoticeContextRow implements Component {
  private readonly options: ContextRowOptions

  constructor(options: ContextRowOptions) {
    this.options = options
  }

  invalidate(): void {}

  render(width: number): string[] {
    const { message, expanded, expandHint, iconStyle, senderDisplayName } = this.options
    const icon = iconPrefix(message.icon ?? 'context-notice', iconStyle)
    // ONLY the exact `subagent-settled`/`notice` pair gets the Agent identity
    // title; every other Notice keeps its producer label.
    const agentKind = agentContextHeaderKind(message)
    const title = agentKind === 'settled' && senderDisplayName !== undefined
      ? agentContextHeader('settled', senderDisplayName)
      : message.label === undefined || message.label === '' ? 'Notice' : sanitizedPhysicalLine(message.label)
    const head = `${icon}${title}${expanded ? '' : expandAffordance(expandHint)}`
    const header = headerRow(head, width)
    const body: ContextBodyRow[] = []
    if (message.summary !== undefined && message.summary !== '') {
      body.push(...indentedWrappedRows(sanitizeDisplayText(message.summary), width, color.text))
    }
    if (expanded) body.push(...payloadRows(message.text, width))
    return bindContextRows(this, width, header, body)
  }
}

/**
 * `form: 'relay'` — a message another Agent addressed to this one. The sender
 * is named, the body is visible by default at normal brightness, and a long
 * body reuses the SHARED long-message disclosure geometry (the same
 * threshold/head/tail window the user bubble uses), so another Agent's
 * concluding lines stay visible while collapsed.
 */
export class RelayContextRow implements Component {
  private readonly options: ContextRowOptions
  private readonly geometry: LongMessageDisclosureGeometry
  /** Last-width cache of the FINAL rows (perf: a steady frame must not re-wrap
   * and re-color the whole body). It is disposable derived presentation state:
   * message text, disclosure state, theme, sender identity and component
   * lifetime stay owned by `options` and the outer component cache, never by
   * this cache. Only the newest width is retained (no width-history growth). */
  private cachedWidth: number | undefined
  private cachedRows: string[] | undefined

  constructor(options: ContextRowOptions & { geometry: LongMessageDisclosureGeometry }) {
    this.options = options
    this.geometry = options.geometry
  }

  /** Drop the cached rows so a theme/global invalidation re-renders them. */
  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedRows = undefined
  }

  render(width: number): string[] {
    if (this.cachedRows !== undefined && this.cachedWidth === width) return this.cachedRows
    const { message, expanded, expandHint, iconStyle, senderDisplayName } = this.options
    const sender = message.contextPresentation?.senderSessionId
    const icon = iconPrefix(message.icon ?? 'context-generic', iconStyle)
    // ONLY the exact `agent-message`/`relay` pair gets the Agent identity
    // title; a foreign relay keeps the raw sender it always showed.
    const title = agentContextHeaderKind(message) === 'relay' && senderDisplayName !== undefined
      ? agentContextHeader('relay', senderDisplayName)
      : sender === undefined || sender === '' ? 'Agent message' : `Agent message · ${sanitizedPhysicalLine(sender)}`
    // The relay body is the card's body: it wraps at the reduced budget and
    // takes the shared indent so its own disclosure marker (below) sits on
    // the SAME left edge — never a mixed boundary.
    const { indent, contentWidth } = bodyGeometry(width)
    const bodyRows = wrappedBodyRows(sanitizeDisplayText(message.text), contentWidth, row => color.text(`${indent}${row}`))
    // The marker is chrome: clip it to the current width so every returned
    // element stays exactly one physical row even on a very narrow terminal.
    const markerText = truncateToWidth(`${indent}…`, Math.max(1, width), '…')
    const marker = color.textMuted(markerText)
    const window = longMessageDisclosureWindow(bodyRows.map(row => row.text), this.geometry, { expanded, marker: () => marker })
    const collapsed = window.markerRow !== undefined
    const header = headerRow(`${icon}${title}${collapsed ? expandAffordance(expandHint) : ''}`, width)
    const body: ContextBodyRow[] = window.rows.map((text, index) => {
      const sourceIndex = window.sourceIndices?.[index] ?? index
      if (sourceIndex < 0) return { text, kind: 'content', joinBefore: undefined }
      const source = bodyRows[sourceIndex]!
      // The tail is a hard row after the marker: it is not a new source
      // start and can never soft-join the hidden range.
      const joinBefore = collapsed && window.markerRow !== undefined && index === window.markerRow + 1
        ? undefined
        : source.joinBefore
      return { text, kind: source.kind, joinBefore }
    })
    const rows = bindContextRows(this, width, header, body)
    this.cachedWidth = width
    this.cachedRows = rows
    return rows
  }
}

/**
 * `form: 'recall'` — material lifted out of another session's log. The row
 * names the structured recalled labels; the payload stays behind the ordinary
 * disclosure. No summary is invented when the metadata is absent.
 */
export class RecallContextRow implements Component {
  private readonly options: ContextRowOptions

  constructor(options: ContextRowOptions) {
    this.options = options
  }

  invalidate(): void {}

  render(width: number): string[] {
    const { message, expanded, expandHint, iconStyle } = this.options
    const icon = iconPrefix(message.icon ?? 'context-recall', iconStyle)
    const title = message.label === undefined || message.label === ''
      ? 'Session recall'
      : `Session recall · ${sanitizedPhysicalLine(message.label)}`
    const header = headerRow(`${icon}${title}${expanded ? '' : expandAffordance(expandHint)}`, width)
    const body = expanded ? payloadRows(message.text, width) : []
    return bindContextRows(this, width, header, body)
  }
}
