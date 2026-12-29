/**
 * The single static import boundary for the official Timeline headless
 * modules. Loaded only through `loader.ts`'s dynamic import so an absent or
 * disabled Timeline plugin never loads this chunk.
 * @module @xmoon76/dsh-pi-tui/runtime/timeline/headless-closure
 */

import { taskReceiptSchema, viewSchema, newId } from '@deepseek-ai/dsh-timeline/src/records.ts'
import { measureAll, prioritiesOf } from '@deepseek-ai/dsh-timeline/src/tasks.ts'
import { CONTROL_WAIT_MS, latestControl, pendingControl } from '@deepseek-ai/dsh-timeline/src/controls.ts'
import { MINUTE_MS, TIMELINE_CONFIG_ID } from '@deepseek-ai/dsh-timeline/src/policy.ts'
import { createTaskRequester } from '@deepseek-ai/dsh-timeline/src/client/actions.ts'
import { en } from '@deepseek-ai/dsh-timeline/src/client/locales.ts'
import type {
  TimelineReceiptSummary,
  TimelineViewSnapshot,
} from '../../domain/timeline/types.ts'
import type { TimelineTranslator } from './port.ts'

export {
  taskReceiptSchema,
  viewSchema,
  newId,
  measureAll,
  prioritiesOf,
  CONTROL_WAIT_MS,
  latestControl,
  pendingControl,
  MINUTE_MS,
  TIMELINE_CONFIG_ID,
  createTaskRequester,
  en,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Build a translator over the official English Timeline dictionary. */
export function createTimelineTranslator(): TimelineTranslator {
  const dictionary = en as Readonly<Record<string, string>>
  return (key, params) => {
    const template = dictionary[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/gu, (_match, name: string) => String(params[name] ?? ''))
  }
}

/** Validate one official Timeline projection view. */
export function parseTimelineView(value: unknown): TimelineViewSnapshot | undefined {
  const parsed = viewSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

/**
 * Unwrap and validate a historical task receipt from tool presentation meta.
 * Returns undefined for a missing/null wrapper or invalid receipt.
 */
export function parseTimelineTaskReceipt(meta: unknown): TimelineReceiptSummary | undefined {
  if (!isRecord(meta)) return undefined
  const wrapped = meta.timeline
  if (wrapped === undefined || wrapped === null) return undefined
  const parsed = taskReceiptSchema.safeParse(wrapped)
  return parsed.success ? parsed.data : undefined
}
