/**
 * The Schedule workspace's pure display formatting (S5-PR4): official Host
 * facts in, terminal text out. Nothing here reads a Host, dispatches, starts a
 * timer or derives an occurrence: every timestamp below is the OFFICIAL
 * `scheduledAt`/`deliveryFloorEndsAt`/receipt instant rendered for display.
 *
 * The stored rule expression is never interpreted. A cron expression and an
 * RRULE are shown verbatim; the next occurrence is only the Host's committed
 * instant, formatted locally and labelled with the rule's official zone.
 *
 * @module @xmoon76/dsh-pi-tui/tui/schedule/format
 */

import type { ScheduleCatalogEntry } from '../../runtime/schedule-port.ts'

/** The official task state. It is never mixed with execution activity. */
export type ScheduleTaskStatus = ScheduleCatalogEntry['status']

/** The official destination of the next delivery. */
export type ScheduleTarget = ScheduleCatalogEntry['target']

/** The official receipt of the most recent acknowledged delivery. */
export type ScheduleDeliveryReceipt = NonNullable<ScheduleCatalogEntry['lastDelivery']>

/**
 * The ONE shared status marker (design-language D5/D7): every status paints the
 * same `‣`; the Title Case word carries the state. No per-status glyph exists.
 */
export function scheduleStatusMarker(_status: ScheduleTaskStatus): string {
  return '‣'
}

/** The Title Case user-facing word for an official task status (D12). */
export function scheduleStatusWord(status: ScheduleTaskStatus): string {
  switch (status) {
    case 'active': return 'Active'
    case 'paused': return 'Paused'
    case 'ended': return 'Ended'
  }
}

/** `‣ Active` / `‣ Paused` / `‣ Ended`. This is the TASK status only. */
export function scheduleStatusText(entry: ScheduleCatalogEntry): string {
  return `${scheduleStatusMarker(entry.status)} ${scheduleStatusWord(entry.status)}`
}

/**
 * Format one official RFC 3339 instant as the CANONICAL UTC value the Host
 * committed. Display only: the instant comes from the official record and is
 * never recomputed, and no Client-local zone is ever inferred (a Split Client
 * may sit in a different zone than the Host rule).
 */
export function formatLocalInstant(instant: string): string {
  return instant
}

/** The official time zone of one rule. `at`, `after` and `every` records carry
 * only a canonical UTC instant, so their official zone label is UTC.
 */
export function officialTimeZone(record: ScheduleCatalogEntry): string {
  return 'timeZone' in record ? record.timeZone : 'UTC'
}

/**
 * The occurrence prefix. An ACTIVE record has a next obligation, a PAUSED one
 * keeps its stored (not yet executed) occurrence, and only an ENDED one has a
 * final occurrence — a pause never means "already executed".
 */
export function occurrencePrefix(record: ScheduleCatalogEntry): 'next' | 'scheduled' | 'final' {
  if (record.status === 'active') return 'next'
  return record.status === 'ended' ? 'final' : 'scheduled'
}

/**
 * The official occurrence formatted locally for display and labelled with the
 * rule's official zone. The value always comes from `record.scheduledAt`; no
 * cron/RRULE evaluation happens here.
 */
export function formatOccurrence(record: ScheduleCatalogEntry): string {
  return `${occurrencePrefix(record)} ${formatLocalInstant(record.scheduledAt)} · ${officialTimeZone(record)}`
}

const listDateTimeFormatters = new Map<string, Intl.DateTimeFormat>()

/**
 * A compact list-only occurrence. It displays the Host-committed instant in
 * the rule's official zone; a later delivery floor is only an eligibility
 * threshold, never a promise that a run will occur then.
 */
export function formatListOccurrence(entry: ScheduleCatalogEntry): string {
  let prefix: string
  let instant = entry.scheduledAt
  if (entry.status === 'active') {
    const floor = entry.deliveryFloorEndsAt
    if (floor !== undefined && Number.isFinite(Date.parse(floor)) && Date.parse(floor) > Date.parse(instant)) {
      prefix = 'Eligible from'
      instant = floor
    } else {
      prefix = 'Next'
    }
  } else if (entry.status === 'paused') {
    prefix = 'Paused · Scheduled'
  } else {
    prefix = 'Ended · Final'
  }

  const zone = officialTimeZone(entry)
  let formatter = listDateTimeFormatters.get(zone)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    listDateTimeFormatters.set(zone, formatter)
  }
  const parts = formatter.formatToParts(new Date(instant))
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find(value => value.type === type)!.value
  const year = part('year').padStart(4, '0')
  return `${prefix} ${year}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')} ${zone}`
}

/** A short, non-evaluated summary of the official repeat rule. */
export function formatListRepeat(entry: ScheduleCatalogEntry): string {
  switch (entry.kind) {
    case 'after': return `Once after ${formatSeconds(entry.afterSeconds)}`
    case 'at': return 'Once'
    case 'every': return `Every ${formatSeconds(entry.everySeconds)}`
    case 'daily': return 'Daily'
    case 'weekly':
      return `Weekly ${entry.weekdays.length === 5 && entry.weekdays.every((day, index) => day === index + 1)
        ? 'Mon–Fri'
        : entry.weekdays.map(day => WEEKDAY_LABELS[day] ?? String(day)).join(',')}`
    case 'cron': return 'Cron'
    case 'rrule': return 'Custom'
  }
}

const WEEKDAY_LABELS: Readonly<Record<number, string>> = {
  1: 'Mon',
  2: 'Tue',
  3: 'Wed',
  4: 'Thu',
  5: 'Fri',
  6: 'Sat',
  7: 'Sun',
}

/**
 * The official rule summary. Wall-clock kinds show their stored time and zone,
 * the cron expression and RRULE text are shown verbatim (never interpreted),
 * and the one-shot kinds show their stored instant/delay.
 */
export function formatRuleSummary(record: ScheduleCatalogEntry): string {
  switch (record.kind) {
    case 'after':
      return `after ${formatSeconds(record.afterSeconds)}`
    case 'at':
      return `at ${formatLocalInstant(record.scheduledAt)} UTC`
    case 'every':
      return `every ${formatSeconds(record.everySeconds)}`
    case 'daily':
      return `daily ${record.time} · ${record.timeZone}`
    case 'weekly': {
      const days = record.weekdays.map(day => WEEKDAY_LABELS[day] ?? String(day)).join(', ')
      return `weekly ${record.time} · ${record.timeZone} · ${days}`
    }
    case 'cron':
      return `cron "${record.expression}" · ${record.timeZone}`
    case 'rrule':
      return `rrule ${record.rrule}`
  }
}

/** `target session <id>`, `target new_once`, or `target new` (plain text: the
 *  arrow is an EAW-ambiguous glyph and is not part of this surface's chrome). */
export function formatTargetSummary(target: ScheduleTarget): string {
  switch (target.kind) {
    case 'session':
      return `target session ${target.sessionId}`
    case 'new_once':
      return target.create.workspaceId === undefined
        ? 'target new_once'
        : `target new_once · workspace ${target.create.workspaceId}`
    case 'new':
      return target.create.workspaceId === undefined
        ? 'target new'
        : `target new · workspace ${target.create.workspaceId}`
  }
}

/** The official execution activity of the reused target Session. Never a task status. */
export function formatExecutionActivity(entry: ScheduleCatalogEntry): string {
  if (entry.executionActive === true) return 'In progress'
  if (entry.executionActive === false) return 'Not running'
  return 'Not reported for this target'
}

/** The official delivery floor, formatted locally. Never a task status. */
export function formatDeliveryFloor(entry: ScheduleCatalogEntry): string | undefined {
  return entry.deliveryFloorEndsAt === undefined
    ? undefined
    : `${formatLocalInstant(entry.deliveryFloorEndsAt)} UTC`
}

/** The official facts of one stored delivery receipt. */
export interface DeliveryFacts {
  readonly scheduledAt: string
  readonly deliveredAt: string
  readonly messageId: string
  readonly targetSessionId: string
}

/** Project one receipt into its display facts (no clock, no derivation). */
export function deliveryFacts(receipt: ScheduleDeliveryReceipt): DeliveryFacts {
  return {
    scheduledAt: `${formatLocalInstant(receipt.scheduledAt)} UTC`,
    deliveredAt: `${formatLocalInstant(receipt.deliveredAt)} UTC`,
    messageId: receipt.messageId,
    targetSessionId: receipt.targetSessionId,
  }
}

/** A human delay/interval: `60 seconds`, `1 second`. */
export function formatSeconds(seconds: number): string {
  return seconds === 1 ? '1 second' : `${seconds} seconds`
}

/** The shortest distinctive tail of a task identity, for confirmations. */
export function shortScheduleId(id: string): string {
  return id.length <= 8 ? id : id.slice(-8)
}
