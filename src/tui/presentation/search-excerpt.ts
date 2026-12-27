/**
 * Safe single-row highlighted search excerpts for content-search hits.
 *
 * @module @xmoon76/dsh-pi-tui/tui/presentation/search-excerpt
 */

import { visibleWidth } from '@xmoon76/pi-tui'
import type { SessionContentSearchHighlightSpan } from '../../runtime/session-reader-port.ts'
import { sanitizedPhysicalLine } from './lines.ts'

interface MutableSpan {
  start: number
  end: number
}

interface GraphemeUnit {
  readonly start: number
  readonly end: number
  readonly width: number
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const ELLIPSIS = '…'

function hasTerminalControl(source: string): boolean {
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index)
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)
      || code === 0x7f
      || (code >= 0x80 && code <= 0x9f)) return true
  }
  return false
}

function foldSnippet(raw: string): {
  readonly text: string
  readonly from: readonly number[]
  readonly to: readonly number[]
} {
  const from: number[] = []
  const to: number[] = []
  let text = ''
  let index = 0
  while (index < raw.length) {
    const code = raw.charCodeAt(index)
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      const start = text.length
      text += ' '
      let end = index + 1
      while (end < raw.length) {
        const next = raw.charCodeAt(end)
        if (next !== 0x09 && next !== 0x0a && next !== 0x0d) break
        end += 1
      }
      from.push(start)
      to.push(start)
      for (let offset = index + 1; offset < end; offset += 1) {
        from.push(start)
        to.push(text.length)
      }
      index = end
      continue
    }
    from.push(text.length)
    to.push(text.length)
    text += raw[index] ?? ''
    index += 1
  }
  from.push(text.length)
  to.push(text.length)
  return { text, from, to }
}

function mergeSpans(spans: readonly MutableSpan[]): MutableSpan[] {
  const sorted = [...spans].sort((left, right) => left.start - right.start || left.end - right.end)
  const merged: MutableSpan[] = []
  for (const span of sorted) {
    const last = merged[merged.length - 1]
    if (last !== undefined && span.start <= last.end) {
      last.end = Math.max(last.end, span.end)
      continue
    }
    merged.push({ start: span.start, end: span.end })
  }
  return merged
}

export function formatHighlightedSearchExcerpt(
  rawSnippet: string,
  rawHighlights: readonly SessionContentSearchHighlightSpan[] | undefined,
  maxCells: number,
  paintPlain: (text: string) => string,
  paintMatch: (text: string) => string,
): string {
  if (maxCells <= 0) return ''
  const unsafe = hasTerminalControl(rawSnippet)
  const source = unsafe ? sanitizedPhysicalLine(rawSnippet) : rawSnippet
  const folded = foldSnippet(source)
  if (folded.text.trim() === '' || visibleWidth(folded.text) === 0) return ''

  const mapped: MutableSpan[] = []
  if (!unsafe && rawHighlights !== undefined) {
    for (const span of rawHighlights) {
      if (!Number.isFinite(span.start) || !Number.isFinite(span.end)) continue
      const start = Math.min(rawSnippet.length, Math.max(0, Math.trunc(span.start)))
      const end = Math.min(rawSnippet.length, Math.max(0, Math.trunc(span.end)))
      if (start >= end) continue
      const mappedStart = folded.from[start]
      const mappedEnd = folded.to[end]
      if (mappedStart === undefined || mappedEnd === undefined || mappedStart >= mappedEnd) continue
      mapped.push({ start: mappedStart, end: mappedEnd })
    }
  }

  const units: GraphemeUnit[] = []
  const prefixCells: number[] = [0]
  for (const piece of graphemeSegmenter.segment(folded.text)) {
    const start = piece.index
    const end = start + piece.segment.length
    const width = visibleWidth(piece.segment)
    units.push({ start, end, width })
    prefixCells.push(prefixCells[prefixCells.length - 1]! + width)
  }
  const totalCells = prefixCells[prefixCells.length - 1]!

  const graphemeSpans: MutableSpan[] = []
  for (const span of mergeSpans(mapped)) {
    let first = -1
    let last = -1
    for (let index = 0; index < units.length; index += 1) {
      const unit = units[index]!
      if (unit.end > span.start && unit.start < span.end) {
        if (first === -1) first = index
        last = index
      }
    }
    if (first !== -1) {
      graphemeSpans.push({ start: units[first]!.start, end: units[last]!.end })
    }
  }
  const highlights = mergeSpans(graphemeSpans)

  if (totalCells > maxCells && maxCells === 1) return paintPlain(ELLIPSIS)

  let startIndex = 0
  let endIndex = units.length
  let leftClipped = false
  let rightClipped = false
  if (totalCells > maxCells) {
    const first = highlights[0]
    if (first !== undefined) {
      const anchor = units.findIndex(unit => unit.end > first.start && unit.start < first.end)
      if (anchor > 0) {
        const lead = Math.max(0, Math.min(12, Math.floor((maxCells - 2) / 3)))
        const anchorCell = prefixCells[anchor]!
        if (anchorCell > lead) {
          const target = anchorCell - lead
          let candidate = 0
          while (candidate < anchor && prefixCells[candidate]! < target) candidate += 1
          startIndex = candidate
        }
      }
    }
    leftClipped = startIndex > 0
    const leftWidth = leftClipped ? 1 : 0
    const remainingCells = totalCells - prefixCells[startIndex]!
    if (remainingCells <= maxCells - leftWidth) {
      endIndex = units.length
    } else {
      rightClipped = true
      const availableForUnits = maxCells - leftWidth - 1
      let used = 0
      endIndex = startIndex
      while (endIndex < units.length) {
        const width = units[endIndex]!.width
        if (used + width > availableForUnits) break
        used += width
        endIndex += 1
      }
    }
  }

  const windowStart = startIndex < units.length ? units[startIndex]!.start : folded.text.length
  const windowEnd = endIndex < units.length ? units[endIndex]!.start : folded.text.length
  let output = leftClipped ? paintPlain(ELLIPSIS) : ''
  let cursor = windowStart
  for (const span of highlights) {
    const start = Math.max(span.start, windowStart, cursor)
    const end = Math.min(span.end, windowEnd)
    if (start >= end) continue
    if (start > cursor) output += paintPlain(folded.text.slice(cursor, start))
    output += paintMatch(folded.text.slice(start, end))
    cursor = end
  }
  if (cursor < windowEnd) output += paintPlain(folded.text.slice(cursor, windowEnd))
  if (rightClipped) output += paintPlain(ELLIPSIS)
  return output
}
