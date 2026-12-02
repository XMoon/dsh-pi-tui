/**
 * Host-side row provenance for the vendored transcript renderers (X081).
 *
 * The fork's `Text`/`Markdown`/`Container` bind immutable copy metadata to
 * their render arrays. Root producers that add UI-only prefixes, chrome rows or
 * prewrapped physical rows declare that provenance here in the same coordinates
 * the renderer consumes: one entry per logical input line of a `Text`.
 */

import { type RowSelectionMeta, visibleWidth } from '@xmoon76/pi-tui'

/** Input-row owner placeholder: `Text` re-owns every non-PTC row it renders. */
const INPUT_OWNER: object = {}

/** Layout/chrome rows: painted, never copied, and never a soft-join partner. */
export function layoutSelectionRows(count: number): RowSelectionMeta[] {
  return Array.from({ length: Math.max(0, count) }, (_value, row) => ({
    kind: 'layout' as const,
    spans: [],
    joinBefore: undefined,
    owner: INPUT_OWNER,
    row,
  }))
}

/** Layout rows for one logical text block (all of its input lines). */
export function legacySelectionRowsForText(text: string): RowSelectionMeta[] {
  return text.split('\n').map((_row, index) => ({
    kind: 'legacy',
    spans: [],
    joinBefore: undefined,
    owner: INPUT_OWNER,
    row: index,
  }))
}

export function layoutSelectionRowsForText(text: string): RowSelectionMeta[] {
  return layoutSelectionRows(text.split('\n').length)
}

/**
 * Declare per-logical-row prefixes for prewrapped rows that a `Text` re-wraps.
 * `prefixWidths[i]` excludes the producer-owned UI prefix of row i; a blank row
 * stays a real blank row. `joinBefore` carries a proven inner-wrap join.
 */
export function prefixedSelectionRows(
  rows: readonly string[],
  prefixWidths: readonly (number | undefined)[] = [],
  joinBefore: readonly (string | undefined)[] = [],
): RowSelectionMeta[] {
  return rows.map((row, index) => {
    const width = visibleWidth(row)
    const prefix = Math.max(0, prefixWidths[index] ?? 0)
    // A source blank row can paint only the producer's UI prefix (a read
    // gutter, a diff sign column). Its row still exists and must contribute a
    // hard line, never vanish as a zero-span content row.
    if (width <= prefix) {
      return { kind: 'blank' as const, spans: [], joinBefore: joinBefore[index], owner: INPUT_OWNER, row: index }
    }
    return {
      kind: 'content' as const,
      spans: [{ startCol: prefix, endCol: width }],
      joinBefore: joinBefore[index],
      owner: INPUT_OWNER,
      row: index,
    }
  })
}
