/**
 * Shared Session Hub Action Bar painter.
 *
 * Labels are always derived from the component keymap by the caller. This
 * module owns only the dense single-line layout / painted span publication
 * and the muted keycap + role ink split.
 *
 * @module @xmoon76/dsh-pi-tui/tui/hub/action-bar
 */

import { visibleWidth } from '@xmoon76/pi-tui'
import { color } from '../theme/runtime.ts'
import { ACTION_BAR_SEPARATOR, layoutActionBarRow } from '../presentation/action-bar.ts'
import type { HubActionBar, HubActionHit, HubActionSegment } from './types.ts'

function paintHubSegment(segment: HubActionSegment): string {
  if (segment.target === undefined) return color.textMuted(segment.text)
  const ink = segment.target.role === 'primary' ? color.text : color.textDim
  const space = segment.text.indexOf(' ')
  if (space <= 0) return ink(segment.text)
  const key = segment.text.slice(0, space)
  const verb = segment.text.slice(space + 1)
  return `${color.textMuted(key)} ${ink(verb)}`
}

/**
 * Lay out and paint one Session Hub Action Bar. Clickable fullscreen bars
 * publish the COMPLETE painted target spans of the surviving segments; a
 * regular/main bar paints the same keyboard hints muted with no targets.
 */
export function renderHubActionBar(
  segments: readonly HubActionSegment[],
  width: number,
  clickable: boolean,
): HubActionBar {
  const barWidth = Math.max(0, width - 2)
  const layout = layoutActionBarRow(
    segments.map(segment => ({ text: segment.text, priority: segment.priority, ...(segment.short === undefined ? {} : { short: segment.short }) })),
    barWidth,
  )
  if (!clickable || layout.truncated || layout.spans.length === 0) {
    return { line: color.textMuted(`  ${layout.text}`), hits: [] }
  }
  const hits: HubActionHit[] = []
  const painted = layout.spans.map(span => {
    const segment = segments[span.inputIndex]
    if (segment === undefined) return color.textMuted(span.text)
    if (segment.target !== undefined) {
      hits.push({
        target: segment.target,
        startCol: span.startCol + 2,
        endCol: span.endCol + 2,
      })
    }
    return paintHubSegment(segment)
  })
  const segmentWidth = layout.spans.reduce((sum, span) => sum + visibleWidth(span.text), 0)
    + Math.max(0, layout.spans.length - 1) * visibleWidth(ACTION_BAR_SEPARATOR)
  const padding = Math.max(0, visibleWidth(layout.text) - segmentWidth)
  return {
    line: `  ${painted.join(color.textMuted(ACTION_BAR_SEPARATOR))}${' '.repeat(padding)}`,
    hits,
  }
}
