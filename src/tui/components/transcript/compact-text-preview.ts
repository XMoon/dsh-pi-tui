/**
 * A small live, width-aware preview for folded cards.
 *
 * The component deliberately derives its rows in render(width), rather than
 * baking a terminal width into the transcript message cache. A resize can
 * therefore reveal more text after a narrow preview without rebuilding the
 * host card or rerunning a tool presenter.
 * @module @xmoon76/dsh-pi-tui/tui/components/transcript/compact-text-preview
 */

import {
  bindSelectionRowMetadata,
  type RowSelectionMeta,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsiWithSelection,
  type Component,
} from '@xmoon76/pi-tui'

export interface CompactTextPreviewOptions {
  /** The text to preview. Newlines remain logical breaks during wrapping. */
  readonly text: string
  /** Maximum number of physical rows returned by the preview. */
  readonly maxVisualRows: number
  /** Prefix applied to every returned row, normally two spaces. */
  readonly indent?: string
  /**
   * Whether blank content lines survive the row filter. The folded preview
   * compresses them away by default (compact semantics); expanded bodies
   * must preserve the original paragraph breaks.
   */
  readonly preserveBlankLines?: boolean
}

/**
 * Append an overflow marker while keeping the complete row within `width`.
 * `truncateToWidth` owns Unicode/ANSI slicing; reserving the marker cell here
 * also handles a source row that already consumes the whole available width.
 */
function appendEllipsis(text: string, width: number): string {
  const safeWidth = Math.max(1, Math.floor(width))
  const markerWidth = Math.max(1, visibleWidth('…'))
  if (visibleWidth(text) + markerWidth <= safeWidth) return `${text}…`
  return `${truncateToWidth(text, Math.max(0, safeWidth - markerWidth), '')}…`
}

/**
 * Folded text preview whose wrapping and truncation are derived at render
 * time. The per-width cache keeps steady frames reference-stable while still
 * making narrow → wide → narrow resize sequences lossless.
 */
export class CompactTextPreview implements Component {
  private readonly text: string
  private readonly maxVisualRows: number
  private readonly indent: string
  private readonly preserveBlankLines: boolean
  private readonly cached = new Map<number, string[]>()

  constructor(options: CompactTextPreviewOptions)
  constructor(text: string, maxVisualRows: number, indent?: string, preserveBlankLines?: boolean)
  constructor(optionsOrText: CompactTextPreviewOptions | string, maxVisualRows?: number, indent = '  ', preserveBlankLines = false) {
    if (typeof optionsOrText === 'string') {
      this.text = optionsOrText
      this.maxVisualRows = maxVisualRows ?? 0
      this.indent = indent
      this.preserveBlankLines = preserveBlankLines
    } else {
      this.text = optionsOrText.text
      this.maxVisualRows = optionsOrText.maxVisualRows
      this.indent = optionsOrText.indent ?? '  '
      this.preserveBlankLines = optionsOrText.preserveBlankLines ?? false
    }
  }

  invalidate(): void {
    this.cached.clear()
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const existing = this.cached.get(safeWidth)
    if (existing !== undefined) return existing
    if (this.maxVisualRows <= 0) {
      const empty: string[] = []
      this.cached.set(safeWidth, empty)
      return empty
    }

    // Reserve one cell for content when the requested indent is wider than a
    // tiny terminal. The final truncate is still a defensive boundary for
    // ANSI and unusual Unicode-width implementations.
    const requestedIndentWidth = visibleWidth(this.indent)
    const indentWidth = Math.min(requestedIndentWidth, Math.max(0, safeWidth - 1))
    const prefix = indentWidth === requestedIndentWidth
      ? this.indent
      : truncateToWidth(this.indent, indentWidth, '')
    const prefixWidth = visibleWidth(prefix)
    if (this.text === '') {
      // A blank content line survives only under preserveBlankLines: it
      // renders as the bare indent row (the paragraph break). The folded
      // compact mode omits it entirely.
      const blank: string[] = this.preserveBlankLines ? [prefix] : []
      if (blank.length > 0) {
        bindSelectionRowMetadata(blank, [
          { kind: 'blank', spans: [], joinBefore: undefined, owner: this, row: 0 },
        ])
      }
      this.cached.set(safeWidth, blank)
      return blank
    }
    const bodyWidth = Math.max(1, safeWidth - prefixWidth)
    // Drop visually empty wrapped rows: a first grapheme wider than the body
    // width would otherwise emit a leading blank row at tiny terminal widths
    // — as plain text or as a row carrying only style codes. Expanded bodies
    // opt into preserveBlankLines, keeping genuine paragraph breaks.
    const wrapped = wrapTextWithAnsiWithSelection(this.text, bodyWidth)
    const kept: Array<{ text: string; joinBefore: string | undefined; blank: boolean }> = []
    for (let index = 0; index < wrapped.lines.length; index++) {
      const row = wrapped.lines[index]!
      const trace = wrapped.selection[index]!
      if (visibleWidth(row) === 0 && !(this.preserveBlankLines && row === '')) continue
      kept.push({ text: row, joinBefore: trace.joinBefore, blank: trace.kind !== 'content' })
    }
    const truncated = kept.length > this.maxVisualRows
    const shown = kept.slice(0, this.maxVisualRows)
    if (truncated && shown.length > 0) {
      const last = shown.length - 1
      const row = shown[last]!
      shown[last] = { ...row, text: appendEllipsis(row.text, bodyWidth), blank: false }
    }
    const lines = shown.map(row => truncateToWidth(`${prefix}${row.text}`, safeWidth, '…'))
    const metadata: RowSelectionMeta[] = shown.map((row, index) => {
      if (row.blank) return { kind: 'blank', spans: [], joinBefore: row.joinBefore, owner: this, row: index }
      const width = visibleWidth(lines[index]!)
      return {
        kind: 'content',
        spans: width > prefixWidth ? [{ startCol: prefixWidth, endCol: width }] : [],
        joinBefore: row.joinBefore,
        owner: this,
        row: index,
      }
    })
    bindSelectionRowMetadata(lines, metadata)
    this.cached.set(safeWidth, lines)
    return lines
  }
}
