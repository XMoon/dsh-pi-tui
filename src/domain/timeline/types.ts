/**
 * Pure UI-neutral Timeline DTOs.
 *
 * These shapes mirror the official Host timeline projection and receipt
 * contract without importing the official package or any runtime layer.
 * @module @xmoon76/dsh-pi-tui/domain/timeline/types
 */

/** Task lifecycle status accepted by the Host projection. */
export type TimelineStatus = 'pending' | 'active' | 'paused' | 'blocked' | 'done' | 'retired'

/** User-chosen task priority; null means no explicit priority. */
export type TimelinePriority = 'P0' | 'P1' | 'P2' | 'P3' | null

/** One historical revision of a task. */
export interface TimelineTaskRevisionView {
  readonly parent: string | null
  readonly title: string
  readonly description: string
  readonly status: TimelineStatus
  readonly done: readonly [number, number]
  readonly weight: number
  readonly note: string
  readonly details: string
  readonly priority: TimelinePriority
  readonly at: number
  readonly progress: number
  readonly previousProgress: number | null
}

/** One task in a saved timeline tree. */
export interface TimelineTaskView {
  readonly id: string
  readonly parent: string | null
  readonly title: string
  readonly description: string
  readonly status: TimelineStatus
  readonly done: readonly [number, number]
  readonly timeShare: number
  readonly remaining: number | null
  readonly mode: 'serial' | 'parallel'
  readonly note: string
  readonly details: string
  readonly priority: TimelinePriority
  readonly createdAt: number
  readonly updatedAt: number
  readonly history: readonly TimelineTaskRevisionView[]
}

/** One saved goal tree. */
export interface TimelineTreeView {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly tasks: readonly TimelineTaskView[]
  readonly createdAt: number
  readonly lastTaskUpdate?: number
}

/** Compact report summary grouped by progress, questions and user actions. */
export interface TimelineReportSummaryView {
  readonly progress: readonly string[]
  readonly uncertainties: readonly string[]
  readonly userActions: readonly string[]
}

/** One saved interval or rollup report. */
export interface TimelineReportView {
  readonly id: string
  readonly level: number
  readonly start: number
  readonly end: number
  readonly createdAt?: number
  readonly policy: string
  readonly children: readonly string[]
  readonly source: 'model' | 'no-activity'
  readonly toolCount: number
  readonly covered: number
  readonly contextSeq: number
  readonly workMs?: number
  readonly ranges?: readonly (readonly [number, number])[]
  readonly summary: TimelineReportSummaryView
}

/** Host-recorded admission state of one pause/continue request. */
export interface TimelineControlView {
  readonly action: 'pause' | 'resume'
  readonly delivery: 'sending' | 'accepted' | 'unknown'
  readonly outcome: {
    readonly status: 'applied' | 'completed' | 'unavailable' | 'answered' | 'superseded'
    readonly at: number
  } | null
}

/** Target addressed by a discussion note. */
export type TimelineAnnotationTargetView =
  | { readonly kind: 'tree'; readonly tree: string }
  | { readonly kind: 'task'; readonly tree: string; readonly task: string }
  | { readonly kind: 'report'; readonly report: string }

/** One saved user discussion, optional work request or agent reply. */
export interface TimelineAnnotationView {
  readonly id: string
  readonly target: TimelineAnnotationTargetView
  readonly text: string
  readonly createdAt: number
  readonly reply: { readonly text: string; readonly createdAt: number } | null
  readonly control?: TimelineControlView
}

/** Authoritative Timeline projection view for one Session. */
export interface TimelineViewSnapshot {
  readonly trees: readonly TimelineTreeView[]
  readonly annotations: readonly TimelineAnnotationView[]
  readonly activeTreeId: string | null
  readonly reports: readonly TimelineReportView[]
  readonly error: string | null
}

/** Live display settings read from the Host-owned timeline-experimental section. */
export interface TimelineSettingsSnapshot {
  readonly available: boolean
  readonly progressDecimals: 0 | 1 | 2 | 3
  readonly segmentedProgress: boolean
  readonly reportsEnabled: boolean
}

/** One status bucket of the official segmented progress calculation. */
export interface TimelineProgressPart {
  readonly fraction: number
  readonly leaves: number
  readonly titles: readonly string[]
}

/** Official weighted progress breakdown used by the dock bar. */
export interface TimelineProgressParts {
  readonly done: TimelineProgressPart
  readonly active: TimelineProgressPart
  readonly pending: TimelineProgressPart
  readonly blocked: TimelineProgressPart
}

/** One measured Timeline result. */
export interface TimelineMeasure {
  readonly progress: number
  readonly remaining: number | null
  readonly status: TimelineStatus
  readonly parts?: TimelineProgressParts
}

/** Active-tree summary rendered in the single dock row. */
export interface TimelineDockSummary {
  readonly treeId: string
  readonly title: string
  readonly progress: number
  readonly status: TimelineStatus
  readonly parts?: TimelineProgressParts
}

/** One changed task inside a frozen task receipt. */
export interface TimelineReceiptTask {
  readonly id: string
  readonly title: string
  readonly note: string
  readonly status: TimelineStatus
  readonly before: number
  readonly after: number
}

/** Frozen historical timeline_tasks receipt. */
export interface TimelineReceiptSummary {
  readonly version: 1
  readonly tree: string
  readonly title: string
  readonly branch: string | null
  readonly at: number
  readonly previousAt: number | null
  readonly before: number
  readonly after: number
  readonly total: number
  readonly tasks: readonly TimelineReceiptTask[]
}

/** Result of one authoritative session.projections timeline read. */
export type TimelineReadOutcome =
  | { readonly kind: 'ready'; readonly view: TimelineViewSnapshot }
  | { readonly kind: 'absent' }
  | { readonly kind: 'schema-error'; readonly message: string }
  | { readonly kind: 'unavailable'; readonly reason: 'migration-required' | 'not-sequenced' }
  | { readonly kind: 'rpc-error'; readonly message: string }
  | { readonly kind: 'cancelled' }

/** Control target shared by pause/continue request helpers. */
export type TimelineControlTarget =
  | { readonly kind: 'tree'; readonly tree: string }
  | { readonly kind: 'task'; readonly tree: string; readonly task: string }

/** Outcome of one user task action over the official requester. */
export type TimelineActionResult =
  | { readonly kind: 'send'; readonly promptDeliveryFailed: boolean }
  | { readonly kind: 'priority' }
  | { readonly kind: 'annotate'; readonly notified: boolean; readonly promptDeliveryFailed: boolean }

/** Which display subject a Timeline observation is bound to. */
export type TimelineSubjectKind = 'main' | 'side' | 'subagent'

/** One notice emitted by the controller for the mounted surface. */
export interface TimelineNotice {
  readonly text: string
  readonly kind: 'info' | 'error'
}
