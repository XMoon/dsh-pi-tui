/**
 * Unified status semantics (plan M0): the ONE vocabulary the footer, the
 * extension snapshots and the command protocol consume. Every section is a
 * FACT projection — deeply readonly, no secrets, no live Agent/Session/
 * Context/terminal, no session events, no preformatted display strings.
 *
 * Naming rules (plan §2.1): Preset = a set of configuration; Policy = a
 * behavior rule; State = the current state; `Mode` survives only where
 * upstream or the existing surface already names it (Sandbox Mode / Plan
 * Mode / Focus Mode). There is deliberately NO generic `mode` field.
 * @module @xmoon76/dsh-pi-tui/domain/status
 */

import type { DisplayPreset } from '../display/preset.ts'

/** What the user is currently looking at (plan §4.6). */
export interface ViewStatus {
  readonly subject:
    | { readonly kind: 'main' }
    | {
        readonly kind: 'subagent'
        readonly id: string
        readonly label?: string
        readonly mode: 'one-shot' | 'continuable'
        /** Store-snapshot activity (running = live record, inactive =
         * persisted only). Display fact of the viewer identity block. */
        readonly activity?: 'running' | 'inactive'
      }
    | {
        readonly kind: 'side'
        readonly id: string
        readonly parentSessionId: string
        readonly title?: string
        readonly activity: 'idle' | 'running'
        readonly mainActivity: 'idle' | 'running' | 'waiting'
        readonly mainRunningElapsedMs?: number
        readonly toggleKeyHint?: string
        /** Side-local queued-input count (never the main session's). */
        readonly queuedCount?: number
        /** Side-local compaction facts (never the main session's). */
        readonly compacting?: boolean
        readonly applyingCompaction?: boolean
      }
}

/** UI keyboard focus and screen state (plan §4.5). Distinct from Focus Mode. */
export interface SurfaceStatus {
  readonly focusedSeat: 'editor' | 'overlay' | 'editor-panel' | 'none'
  readonly fullscreen: boolean
}

/** How the agent is composed (plan §4.1). NOT permission, NOT plan. */
export interface CompositionStatus {
  readonly agentPreset?: {
    readonly id: string
    readonly label: string
    readonly shortLabel?: string
  }
  readonly model?: {
    readonly provider?: string
    readonly id: string
    readonly displayName: string
    readonly reasoningEffort?: string
  }
}

/** The agent's current access/approval constraints (plan §4.2). */
export interface AccessStatus {
  readonly permissionPreset?: {
    readonly id: string
    readonly label: string
    readonly matched: boolean
  }
  readonly sandbox?: {
    readonly mode: 'read-only' | 'workspace-write' | 'danger-full-access'
    readonly enforcement?: 'full' | 'partial'
  }
  readonly approval?: {
    readonly policy: 'ask' | 'never'
  }
}

/** Plan collaboration state (plan §4.3). `pending` = a user selection not
 * yet committed as the effective state. */
export interface PlanStatus {
  readonly effective: boolean
  readonly pending?: boolean
}

/** Canonical transcript display preset and derived Focus behavioral policy. */
export interface InteractionStatus {
  readonly displayPreset: DisplayPreset
}

/** The workspace the display subject lives in (plan §4.7). */
export interface WorkspaceStatus {
  readonly cwd: string
  /** TRUE when the effective directory is UNKNOWN (the owner's read failed or
   *  the authority is absent): the footer states the unavailability in words
   *  (plan §B2 UI: 不可用状态有文字) instead of painting an empty value. `cwd`
   *  stays empty for path math — the state word is never a path. */
  readonly cwdUnavailable?: boolean
  readonly project?: string
  readonly branch?: string
}

/** The machine's run phase (plan §4.8). Precedence is fixed by
 * {@link deriveActivityPhase}; the footer never re-derives it. */
export type RunPhase =
  | 'idle'
  | 'working'
  | 'waiting-approval'
  | 'waiting-question'
  | 'compacting'
  | 'applying-compaction'

/** Activity facts (plan §4.8). `busy` is the machine-behavior fact the
 * Esc/cancel path reads; it is NOT the same as `phase`. */
export interface ActivityStatus {
  readonly phase: RunPhase
  readonly busy: boolean
  readonly queuedCount: number
  /** Active job records the registry currently lists for the subject
   * session. DSH 0.1.7 may temporarily register foreground shell work
   * here while it is observable/stoppable. */
  readonly taskCount: number
  /** Running child agents. */
  readonly childAgentCount: number
  /** Job records the registry currently lists for the session, including
   * retained terminal records. NOT a lifetime session total: it shrinks
   * when upstream removes a record (e.g. a collected foreground shell
   * job). */
  readonly taskTotalCount?: number
  /** Total durable child-agent records currently available. */
  readonly childAgentTotalCount?: number
  /** Unacknowledged failed/timed-out/lost job records. */
  readonly failedTaskCount?: number
  /**
   * Parked human-required Questions (M3-3B). Deliberately SEPARATE from the
   * work counts: a Question is not a task, so it renders as its own `?N`
   * attention figure and never inflates the active/tracked totals.
   */
  readonly questionAttentionCount?: number
  /** Active Host Schedules bound to the Main Session's existing session id. */
  readonly scheduledTaskCount?: number
  readonly todoCount: number
}

/** Structured usage facts (plan §4.9). Display words belong to formatters,
 * never to this snapshot. */
export interface UsageStatus {
  readonly context?: {
    readonly usedTokens?: number
    readonly windowTokens?: number
    readonly percent?: number
  }
  /** The cumulative token facts. ABSENT when the owning source cannot answer
   *  (the Remote branch omits them rather than presenting a bounded window's
   *  partial fold as a session total). */
  readonly tokens?: {
    readonly input: number
    readonly output: number
    readonly cacheRead: number
    readonly cacheWrite: number
  }
  readonly cacheHitPct?: number
  /** Model performance facts. Field names are frozen for the status
   * contract; the SEMANTICS are: `llmMs` = the session LIFETIME LLM wall
   * (kept for /stats and analysis, not shown in the default footer),
   * `firstTokenMs` = the recent (R5) average time-to-first-token,
   * `tokensPerSec` = the recent (R5) weighted model-request output rate
   * (Σ output / Σ model wall over the last five eligible completed steps of
   * the current provider/model route generation), and `sessionTokensPerSec` =
   * the SAME weighted rate over every eligible step of the Session ("All").
   *
   * TPS plan PR-2: all three performance values are the bundle's own Host
   * `piTuiPerformance` projection — the ONE authority. Each is ABSENT when its
   * authoritative source cannot answer (no Host projection, or a scope with no
   * eligible sample): a zero-sample scope must never paint `0 tok/s` as if it
   * were measured, and no value is inferred from a bounded page window or a
   * local fold. `llmMs` is lifetime data and always numeric. */
  readonly performance: {
    readonly llmMs: number
    readonly firstTokenMs?: number
    readonly tokensPerSec?: number
    readonly sessionTokensPerSec?: number
  }
  readonly turns: number
  readonly steps: number
}

/** Host identity facts (plan §4.10). */
export interface HostStatus {
  readonly dshVersion?: string
  readonly tuiVersion: string
}

/** The unified status snapshot (plan §5): the ONLY input the footer
 * composer, the extension snapshot derivations and the command protocol
 * consume. */
export interface StatusSnapshot {
  readonly view: ViewStatus
  readonly surface: SurfaceStatus
  readonly composition: CompositionStatus
  readonly access: AccessStatus
  readonly collaboration: {
    readonly plan: PlanStatus
  }
  readonly interaction: InteractionStatus
  readonly workspace: WorkspaceStatus
  readonly activity: ActivityStatus
  readonly usage: UsageStatus
  readonly host: HostStatus
}

/** A partial update merged into the store (section-level; a section is
 * replaced as a whole). */
export type StatusPatch = {
  readonly [K in keyof StatusSnapshot]?: StatusSnapshot[K]
}

/**
 * TSP-7 PR-A: the read-only projection of the ONE `StatusStore`, handed to a
 * renderer mount at its single binding point. It carries NO update and NO
 * subscribe authority — a renderer that receives it can only observe the
 * snapshot the surface already committed. Callers pass a wrapper object,
 * never the `StatusStore` itself cast down.
 */
export interface StatusSnapshotReader {
  snapshot(): StatusSnapshot
}

/** The empty baseline: every optional fact absent, counts zeroed. */
export function emptyStatusSnapshot(): StatusSnapshot {
  return {
    view: { subject: { kind: 'main' } },
    surface: { focusedSeat: 'editor', fullscreen: false },
    composition: {},
    access: {},
    collaboration: { plan: { effective: false } },
    interaction: { displayPreset: 'full' },
    workspace: { cwd: '' },
    activity: {
      phase: 'idle',
      busy: false,
      queuedCount: 0,
      taskCount: 0,
      childAgentCount: 0,
      todoCount: 0,
    },
    usage: {
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      // No Host projection has answered yet: the three measured performance
      // values are ABSENT, never fabricated zeros (plan PR-2 truthfulness).
      performance: { llmMs: 0 },
      turns: 0,
      steps: 0,
    },
    host: { tuiVersion: '0.0.0' },
  }
}
