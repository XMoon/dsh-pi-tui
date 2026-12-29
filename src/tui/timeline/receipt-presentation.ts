/**
 * PiTUI historical `timeline_tasks` receipt presentation.
 *
 * Receipts are frozen tool metadata (`meta.timeline`), validated through the
 * lazily loaded official schema; invalid/unloaded metadata keeps the generic
 * tool-card path.
 * @module @xmoon76/dsh-pi-tui/tui/timeline/receipt-presentation
 */

import { truncateToWidth } from '@xmoon76/pi-tui'
import type { TimelineReceiptSummary, TimelineStatus } from '../../domain/timeline/types.ts'
import { peekTimelineHeadless } from '../../runtime/timeline/loader.ts'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'
import { formatDurationGap, formatTimelineProgress } from './format.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate a historical task receipt from tool presentation meta. The
 * official wrapper is `{ timeline: taskReceiptSchema | null }`; returns
 * undefined while the closure is unloaded or the wrapper/receipt is invalid.
 */
export function parseTimelineReceipt(meta: unknown): TimelineReceiptSummary | undefined {
  const headless = peekTimelineHeadless()
  if (headless === undefined) return undefined
  if (!isRecord(meta)) return undefined
  const wrapped = meta.timeline
  if (wrapped === undefined || wrapped === null) return undefined
  const parsed = headless.taskReceiptSchema.safeParse(wrapped)
  return parsed.success ? parsed.data : undefined
}

function percent(value: number, decimals: number): string {
  return `${formatTimelineProgress(value, decimals)}%`
}

function changeText(before: number, after: number, decimals: number): string {
  const beforeText = percent(before, decimals)
  const afterText = percent(after, decimals)
  return beforeText === afterText ? afterText : `${beforeText} → ${afterText}`
}

/** Concise progress delta appended to a PTC child header. */
export function timelineReceiptDelta(receipt: TimelineReceiptSummary, decimals: number): string {
  return changeText(receipt.before, receipt.after, decimals)
}

function statusLabel(status: TimelineStatus): string {
  switch (status) {
    case 'pending': return 'pending'
    case 'active': return 'active'
    case 'paused': return 'paused'
    case 'blocked': return 'blocked'
    case 'done': return 'done'
    case 'retired': return 'retired'
  }
}

/** Folded one-line preview: ` — <title> · <before> → <after> (<total> changed)`. */
export function timelineFoldedPreview(receipt: TimelineReceiptSummary, decimals: number): string {
  return ` — ${timelineActionDisplay(receipt, decimals)}`
}

/** Compact Action-slot display for a frozen receipt: the same facts as the
 * folded preview without the result-preview dash prefix. */
export function timelineActionDisplay(receipt: TimelineReceiptSummary, decimals: number): string {
  const title = sanitizedPhysicalLine(receipt.title)
  const change = changeText(receipt.before, receipt.after, decimals)
  return `${title} · ${change} (${receipt.total} changed)`
}

/** Expanded structured receipt lines shared by top-level cards and PTC children. */
export function timelineReceiptBodyLines(receipt: TimelineReceiptSummary, decimals: number): readonly string[] {
  const lines: string[] = []
  const title = sanitizedPhysicalLine(receipt.title)
  const change = changeText(receipt.before, receipt.after, decimals)
  const branch = receipt.branch === null || receipt.branch === '' ? '' : ` · ${sanitizedPhysicalLine(receipt.branch)}`
  const gap = receipt.previousAt === null
    ? undefined
    : formatDurationGap(receipt.at - receipt.previousAt, peekTimelineHeadless()?.MINUTE_MS ?? 60_000)
  const gapText = gap === undefined ? '' : ` · ${gap} since last update`
  lines.push(`${title} · ${change}${branch}${gapText}`)
  const shown = receipt.tasks.slice(0, 6)
  for (const task of shown) {
    const taskTitle = sanitizedPhysicalLine(task.title)
    const taskChange = changeText(task.before, task.after, decimals)
    const note = task.note === '' ? '' : ` · ${truncateToWidth(sanitizedPhysicalLine(task.note), 80, '…')}`
    lines.push(`${statusLabel(task.status)} · ${taskTitle} · ${taskChange}${note}`)
  }
  if (receipt.total > shown.length) {
    lines.push(`… ${receipt.total - shown.length} more changes`)
  }
  return lines
}
