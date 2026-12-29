/**
 * Narrow semantic port for the optional native Timeline integration.
 *
 * The application layer reads the authoritative Host projection and dispatches
 * user actions through this port; the Remote adapter owns the official
 * transport, writer delegation and lazy headless closure.
 * @module @xmoon76/dsh-pi-tui/runtime/timeline/port
 */

import type {
  TimelineActionResult,
  TimelineAnnotationTargetView,
  TimelineAnnotationView,
  TimelineControlTarget,
  TimelineMeasure,
  TimelinePriority,
  TimelineReadOutcome,
  TimelineReceiptSummary,
  TimelineSettingsSnapshot,
  TimelineTaskView,
  TimelineTreeView,
  TimelineViewSnapshot,
} from '../../domain/timeline/types.ts'
export type { TimelineActionResult } from '../../domain/timeline/types.ts'

/** Live Timeline display settings backed by the Host-owned settings mirror. */
export interface TimelineSettingsConfig {
  read(): TimelineSettingsSnapshot
  refresh(): Promise<void>
  subscribe(listener: () => void): () => void
}

/** Session reference passed to the official createTaskRequester. */
export interface TimelineTaskRequestInput {
  readonly action: 'pause' | 'resume'
  readonly tree: { readonly id: string; readonly title: string }
  readonly task?: { readonly id: string; readonly title: string }
}

/** Priority edit input forwarded to the official requester. */
export interface TimelinePriorityInput {
  readonly tree: string
  readonly task: string
  readonly priority: TimelinePriority
}

/** Discussion input forwarded to the official requester. */
export interface TimelineAnnotationInput {
  readonly id: string
  readonly target: TimelineAnnotationTargetView
  readonly text: string
}

/** Discriminated user action executed through the official requester. */
export type TimelineTaskActionInput =
  | ({ readonly kind: 'send' } & TimelineTaskRequestInput)
  | ({ readonly kind: 'priority' } & TimelinePriorityInput)
  | ({ readonly kind: 'annotate' } & TimelineAnnotationInput)

/** One in-flight official requester whose close() aborts client-side waits. */
export interface TimelineActiveRequester {
  close(): Promise<void>
}

/** Context owned by the controller for one writer-fenced action invocation. */
export interface TimelineActionExecutionContext {
  readonly sessionId: string
  readonly assertCurrent: () => void
  setActiveRequester(requester: TimelineActiveRequester | undefined): void
}

/** Translator bound to the official English Timeline dictionary. */
export type TimelineTranslator = (key: string, params?: Record<string, unknown>) => string

/** The official createTaskRequester surface consumed by the Remote adapter. */
export interface TimelineTaskRequester {
  send(sessionId: string, request: TimelineTaskRequestInput): Promise<void>
  setPriority(sessionId: string, request: TimelinePriorityInput): Promise<void>
  annotate(sessionId: string, request: TimelineAnnotationInput): Promise<{ readonly notified: boolean }>
  close(): Promise<void>
}

/** Minimal schema face required from the lazy official headless closure. */
export interface TimelineSchema<T> {
  safeParse(value: unknown): { readonly success: true; readonly data: T } | { readonly success: false; readonly error: unknown }
}

/** The lazily loaded official headless closure. */
export interface TimelineHeadlessModule {
  readonly viewSchema: TimelineSchema<TimelineViewSnapshot>
  readonly taskReceiptSchema: TimelineSchema<TimelineReceiptSummary>
  measureAll(tasks: readonly TimelineTaskView[], withParts?: boolean): ReadonlyMap<string | null, TimelineMeasure>
  prioritiesOf(tasks: readonly TimelineTaskView[]): ReadonlyMap<string, TimelinePriority>
  latestControl(
    annotations: readonly TimelineAnnotationView[],
    target: TimelineControlTarget,
  ): TimelineAnnotationView | undefined
  pendingControl(
    annotations: readonly TimelineAnnotationView[],
    target: TimelineControlTarget,
    trees: readonly TimelineTreeView[],
    now: number,
  ): TimelineAnnotationView | undefined
  readonly CONTROL_WAIT_MS: number
  readonly TIMELINE_CONFIG_ID: string
  readonly MINUTE_MS: number
  createTaskRequester(sessions: unknown, connection: unknown, t: TimelineTranslator): TimelineTaskRequester
  readonly en: Readonly<Record<string, string>>
  newId(kind: 'tree' | 'report' | 'note', hex?: string): string
  createTimelineTranslator(): TimelineTranslator
  parseTimelineTaskReceipt(meta: unknown): TimelineReceiptSummary | undefined
  parseTimelineView(value: unknown): TimelineViewSnapshot | undefined
}

/** The optional Timeline semantic port. */
export interface TimelinePort {
  readonly settings: TimelineSettingsConfig
  available(): boolean
  hasFaceSnapshot(sessionId: string): boolean
  subscribeFaceInvalidation(sessionId: string, listener: () => void): (() => void) | undefined
  readFreshView(sessionId: string, signal: AbortSignal): Promise<TimelineReadOutcome>
  executeAction(
    context: TimelineActionExecutionContext,
    action: TimelineTaskActionInput,
  ): Promise<TimelineActionResult>
  dispose(): void
}
