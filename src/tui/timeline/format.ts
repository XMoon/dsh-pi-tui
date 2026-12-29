/**
 * Pure terminal formatting helpers for the native Timeline surface.
 * Business progress calculation stays in the official measureAll helper.
 * @module @xmoon76/dsh-pi-tui/tui/timeline/format
 */

import { truncateToWidth } from '@xmoon76/pi-tui'
import type {
  TimelineDockSummary,
  TimelineProgressParts,
  TimelineSettingsSnapshot,
  TimelineStatus,
} from '../../domain/timeline/types.ts'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'
import { color } from '../theme/runtime.ts'

const BAR_CELLS = 12

/** Keep incomplete work below 100 at the chosen display precision. */
export function formatTimelineProgress(value: number, decimals: number): string {
  const clamped = Math.max(0, Math.min(1, value))
  const percent = clamped * 100
  const capped = Math.min(percent, clamped < 1 ? 100 - 10 ** -decimals : 100)
  return capped.toFixed(decimals)
}

/** Show a task weight rounded to at most two decimals without trailing zeros. */
export function formatTimelineWeight(weight: number): string {
  return String(Number(weight.toFixed(2)))
}

function partGlyph(state: TimelineStatus): string {
  switch (state) {
    case 'done':
      return '━'
    case 'active':
      return '━'
    case 'blocked':
      return '━'
    case 'retired':
      return '─'
    default:
      return '─'
  }
}

function paintCell(state: TimelineStatus, glyph: string, partial = false): string {
  const char = partial ? '╸' : glyph
  switch (state) {
    case 'done':
      return color.success(char)
    case 'active':
      return color.primary(char)
    case 'blocked':
      return color.error(char)
    default:
      return color.border(char)
  }
}

/**
 * Render the 12-cell EAW-safe progress bar. Segmented mode colors the
 * weighted official parts in order; plain mode colors filled progress.
 */
export function renderSegmentedProgressBar(
  progress: number,
  parts: TimelineProgressParts | undefined,
  segmented: boolean,
  status: TimelineStatus,
  cells = BAR_CELLS,
): string {
  const count = Math.max(1, Math.floor(cells))
  const clamped = Math.max(0, Math.min(1, progress))
  const out: string[] = []
  if (segmented && parts !== undefined) {
    const done = Math.max(0, Math.min(1, parts.done.fraction))
    const active = Math.max(0, Math.min(1, parts.active.fraction))
    const blocked = Math.max(0, Math.min(1, parts.blocked.fraction))
    for (let index = 0; index < count; index += 1) {
      const start = index / count
      const end = (index + 1) / count
      const center = (start + end) / 2
      let state: TimelineStatus = 'pending'
      if (center < done) state = 'done'
      else if (center < done + active) state = 'active'
      else if (center < done + active + blocked) state = 'blocked'
      else state = 'pending'
      const fraction = state === 'done'
        ? Math.min(1, (done - start) * count)
        : state === 'active'
          ? Math.min(1, (done + active - start) * count)
          : state === 'blocked'
            ? Math.min(1, (done + active + blocked - start) * count)
            : 0
      const partial = state !== 'pending' && fraction > 0 && fraction < 0.95
      out.push(paintCell(state, partGlyph(state), partial))
    }
    return out.join('')
  }
  const filled = clamped * count
  const full = Math.floor(filled)
  const remainder = filled - full
  const fillState: TimelineStatus = status === 'done' ? 'done' : status === 'blocked' ? 'blocked' : 'active'
  for (let index = 0; index < count; index += 1) {
    if (index < full) {
      out.push(paintCell(fillState, '━'))
    } else if (index === full && remainder > 0.02) {
      out.push(paintCell(fillState, '━', true))
    } else {
      out.push(color.border('─'))
    }
  }
  return out.join('')
}

/** One-line dock row: `Timeline  <pct>%  <bar>  <title>  <toggleKey>`. */
export function formatTimelineDockLine(
  summary: TimelineDockSummary,
  settings: TimelineSettingsSnapshot,
  width: number,
  toggleKey: string,
): string {
  const safeWidth = Math.max(1, Math.floor(width))
  const label = color.textStrong('Timeline')
  const percent = color.textStrong(`${formatTimelineProgress(summary.progress, settings.progressDecimals)}%`)
  const title = sanitizedPhysicalLine(summary.title)
  const key = toggleKey === '' ? '' : color.textDim(toggleKey)
  const separator = '  '
  const headParts = [label, percent]
  const withBar = safeWidth >= 64
    ? [label, percent, renderSegmentedProgressBar(
      summary.progress,
      summary.parts,
      settings.segmentedProgress,
      summary.status,
    )]
    : headParts
  const head = withBar.join(separator)
  const tailParts = [title, key].filter(part => part !== '')
  const tail = tailParts.join(separator)
  const combined = tail === '' ? head : `${head}${separator}${tail}`
  if (safeWidth >= 64) {
    return truncateToWidth(combined, safeWidth, '…')
  }
  // Narrow degradation: keep the percentage and elide the title before the
  // key hint; never wrap past one physical line.
  if (key === '') return truncateToWidth(combined, safeWidth, '…')
  const availableForTitle = safeWidth - 1 - visibleLen(head) - visibleLen(separator) * (title === '' ? 0 : 1) - visibleLen(key)
  if (availableForTitle <= 1) {
    return truncateToWidth(`${head}${separator}${key}`, safeWidth, '…')
  }
  const cutTitle = truncateToWidth(title, availableForTitle, '…')
  return truncateToWidth(`${head}${separator}${cutTitle}${separator}${key}`, safeWidth, '…')
}

/** Plain visible width of an already-styled string (helper for narrow layout). */
function visibleLen(text: string): number {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*m/gu, '').length
}

/** Human-readable gap between two receipts; negative/absent gaps return undefined. */
export function formatDurationGap(gapMs: number, minuteMs = 60_000): string | undefined {
  if (!Number.isFinite(gapMs) || gapMs < 0) return undefined
  const minutes = Math.floor(gapMs / minuteMs)
  if (minutes < 1) return '< 1 min'
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (hours === 0) return `${minutes} min`
  const hourText = hours === 1 ? '1 hour' : `${hours} hours`
  return rest === 0 ? hourText : `${hourText} ${rest} min`
}
