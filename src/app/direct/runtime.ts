/**
 * The Direct application runtime — the application-side composition owner for
 * Direct (plan A1 §8). It owns the Direct resolver POLICY and facades the
 * semantic assembly needs, constructs the ONE `DirectModelSelectionOwner`, wires
 * the Direct assistant-stream install, and delegates the semantic adapter
 * assembly to `runtime/direct/backend-direct.ts` (the single
 * `createDirectRuntimeBackend` owner; no adapter is constructed here).
 *
 * Host-lookup ownership (final Stage-A zoning): `app/direct` is the Direct
 * application coupling owner, so the concrete Host lookups
 * (`agents.get`/`sessions.get`/`agentDefaultModel`) move behind THIS module's
 * Direct composition/factory seam. In A1 they are still supplied BY the runner
 * as narrow resolver callbacks because the session/application composition
 * owners do not exist yet; `app/bootstrap` only constructs/connects/selects
 * owners and must never become a new Host-business-coupling zone.
 *
 * This is the approved zone for Direct coupling (`ctx` forwarding and the
 * `@deepseek-ai/dsh-agent` identity type). It deliberately holds NO mutable
 * current-session truth: `currentDirectAttachment()` projects the ownership
 * core's current owner through this module's registry and
 * `getViewedQueueAgent()` is a live getter into the session runtime's authority
 * (A2 moves that authority into `app/session`), never copied state.
 * @module @xmoon76/dsh-pi-tui/app/direct/runtime
 */

import type { Agent, AgentHandle, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import type { AssistantLiveInput } from '../../runtime/assistant-stream-port.ts'
import type { Backend } from '../../runtime/backend.ts'
import type { TuiSettingsConfig } from '../../runtime/config-port.ts'
import {
  createDirectRuntimeBackend,
  type DirectBackendContextLike,
} from '../../runtime/direct/backend-direct.ts'
import {
  installAssistantStreamDirect,
  type AssistantStreamDirectHandle,
} from '../../runtime/direct/assistant-stream-direct.ts'
import {
  DirectModelSelectionOwner,
} from '../../runtime/direct/model-selection-direct.ts'
import type {
  CompositionLike,
  DirectOwnerPoolLike,
} from '../../runtime/direct/session-lifecycle-direct.ts'
import { createDirectOwnerRegistry, type DirectOwnerRegistry } from './owner-registry.ts'
import { createDirectSessionBrowserStatus } from '../../runtime/direct/session-workspace-facts-direct.ts'
import type { SessionBrowserStatusView } from '../../runtime/session-browser-status.ts'
import { createDirectOwnerRetirement } from './owner-retirement.ts'
import type { SessionOwnerRef } from '../session/subject.ts'
import type { SessionOwnerRetirement } from '../session/owner-access.ts'
import { requestShellCandidates } from '../../client/shell/compgen.ts'

/** The interactive continuable child currently mounted by a viewer. */
export interface DirectViewedQueueAgent {
  readonly parentSessionId: string
  readonly childSessionId: string
  /** The exact writer subject the viewer published: on Direct it IS the live
   *  child Agent object (identity comparison against the registry). */
  readonly subject: { readonly session: { readonly id: string } }
}

/** The narrow model-selection operations the runner still needs. Reads and
 *  durable writes both delegate to the live Agent's own upstream `AgentModel`;
 *  the facade only adds the notice install and the per-Agent admission window. */
export interface DirectModelSelectionFacade {
  current(agent: unknown): ModelSelection | undefined
  select(agent: unknown, selection: ModelSelection): void
  installForAgent(agent: Agent): void
}

/** The Host Session/Agent accessors the Direct session reader projects. */
export interface DirectHostResolvers {
  sessionOf(sessionId: string): unknown | undefined
  agentOf(sessionId: string): unknown | undefined
  flushSession(session: unknown): Promise<void>
}

/** Explicit Direct application composition dependencies. */
export interface DirectApplicationRuntimeDeps {
  /**
   * The Host context, forwarded to the Direct adapters, the stream installer
   * AND this module's own composition seam. A5-3 moved the Direct-only Host
   * lookups (`agents`/`sessions` for the resolver and retirement seams,
   * `subagents` for the descendant drain) behind that seam (plan §26): the
   * composition root hands over the Context plus the verified owner/ledger
   * seams, never a Direct fact it resolved itself.
   */
  readonly ctx: DirectBackendContextLike
  readonly diag: Diag
  /** The persisted TUI-settings facade (absent without the Settings service). */
  readonly tuiSettings: TuiSettingsConfig | undefined
  readonly sessionCwd: () => string
  /**
   * The ownership core's owner-release seam. The Direct owner pool is built and
   * owned HERE; it reads the ONE ledger through this callback.
   */
  readonly waitForRelease: (sessionId: string) => Promise<void>
  /**
   * The ownership core's current opaque owner (read-only). The owner registry
   * uses it for the A2-transitional `currentDirectAttachment()` projection.
   */
  readonly currentOwner: () => SessionOwnerRef | undefined
  /** Whether the runner lifecycle was aborted (shutdown cancel semantics). */
  readonly isLifecycleAborted: () => boolean
  /** SB-3: the Client-root archive fact for the open admission. */
  readonly archiveEligibility?: (sessionId: string) => import('../../runtime/session-workspace-facts-port.ts').SessionArchiveEligibility
  /**
   * Build one preset composition, installing the runtime's Agent-scoped model
   * selection during setup. The runner supplies its `composeAgent` closure; the
   * runtime owns the model-selection install.
   */
  readonly compose: (
    installSelection: (agentCtx: unknown, agent: Agent) => void,
    presetId?: string,
  ) => Promise<CompositionLike>
  /** The interactive continuable child currently viewed, if any (live record). */
  readonly getViewedQueueAgent: () => DirectViewedQueueAgent | undefined
}

/** The Direct application runtime consumed by the runner. */
export interface DirectApplicationRuntime {
  readonly backend: Backend
  /** The ONE root-lifetime read-only Session Browser status view. */
  readonly sessionBrowserStatus: SessionBrowserStatusView
  readonly modelSelections: DirectModelSelectionFacade
  /** Build one preset composition with the runtime's model-selection install. */
  readonly compose: (presetId?: string) => Promise<CompositionLike>
  /** The exact live Agent of one Session, or undefined when not mounted. */
  readonly agentFor: (sessionId: string) => Agent | undefined
  /** The live Agent plus the interactive continuable child currently viewed. */
  readonly queueAgentFor: (sessionId: string) => Agent | undefined
  /** The registered Host Agent for a session id (exact identity comparison). */
  readonly registeredAgentFor: (sessionId: string) => Agent | undefined
  /** SB-4B: the exact current-or-parked app-owned Agent, never an arbitrary registry lookup. */
  readonly borrowedAgentFor: (sessionId: string) => Agent | undefined
  /** The shared per-Agent model-selection / image prompt-admission window. */
  readonly withPromptAdmission: <T>(agent: Agent, hasImage: boolean, operation: () => Promise<T>) => Promise<T>
  /** Install the Direct live assistant-stream listener (returns its handle). */
  readonly installAssistantStream: (hooks: {
    readonly isCurrentAgent: (agent: unknown) => boolean
    readonly onInput: (input: AssistantLiveInput) => void
  }) => AssistantStreamDirectHandle
  /** The Direct Agent↔OwnerRef registry (opaque owner mapping + A2 escapes). */
  readonly owners: DirectOwnerRegistry
  /** Whether any Direct owner handle is currently parked for a future reopen. */
  hasParkedOwners(): boolean
  /** The Direct owner retirement (cancel/quiesce/retire/park; A2 §3.3). */
  readonly retirement: SessionOwnerRetirement
}

/** The Direct-only Host accessors this module's composition seam owns (plan
 * §26): the resolver/retirement lookups and the descendant drain are Direct
 * facts, so they are built HERE from the context contract instead of being
 * handed in by the composition root. */
interface DirectHostAccessors {
  readonly registeredAgentFor: (sessionId: string) => Agent | undefined
  readonly resolvers: DirectHostResolvers
  readonly drainContinuableDescendants: (agent: Agent) => Promise<void>
}

/**
 * Resolve the Direct-only Host accessors.
 *
 * The composition root's startup gate already required these services before
 * this runtime is constructed, so they are read WITHOUT an optional fallback: a
 * missing service fails loudly instead of quietly resolving a live session to
 * `undefined`. The session-id brand is erased at runtime (`SessionId` is a pure
 * compile-time brand — `@deepseek-ai/dsh-brand`), so the structural faces take
 * the raw id string the runner holds.
 */
function directHostAccessors(ctx: DirectBackendContextLike): DirectHostAccessors {
  const agents = ctx.get('agents') as { get(id: string): Agent | undefined }
  const sessions = ctx.get('sessions') as {
    get(id: string): unknown | undefined
    flush(session: unknown): Promise<void>
  }
  return {
    registeredAgentFor: sessionId => agents.get(sessionId),
    resolvers: {
      sessionOf: sessionId => sessions.get(sessionId),
      agentOf: sessionId => agents.get(sessionId),
      flushSession: async (session) => { await sessions.flush(session) },
    },
    // Resolved per call, never captured: the subagent registry may mount after
    // this runtime, and an unmounted registry was always a no-op drain.
    drainContinuableDescendants: async (agent) => {
      const subagents = ctx.get('subagents') as {
        drainContinuableDescendants?(parents: readonly unknown[]): Promise<void>
      } | undefined
      await subagents?.drainContinuableDescendants?.([agent])
    },
  }
}

/**
 * Compose the Direct application runtime. Behavior-preserving relocation of the
 * runner's Direct construction block: the model-selection owner, the Direct
 * resolvers and the semantic Backend are still built in this order, with the
 * same per-Agent admission serialization and the same live-agent authority.
 */
export function createDirectApplicationRuntime(deps: DirectApplicationRuntimeDeps): DirectApplicationRuntime {
  const modelSelections = new DirectModelSelectionOwner()
  // The Direct-only Host lookups live behind this seam (A5-3, plan §26).
  const host = directHostAccessors(deps.ctx)

  const installSessionModelSelection = (_agentCtx: unknown, agent: Agent): void => {
    modelSelections.installForAgent(agent)
  }
  const compose = (presetId?: string): Promise<CompositionLike> =>
    deps.compose(installSessionModelSelection, presetId)

  const agentFor = (sessionId: string): Agent | undefined => {
    // The registry projects the ownership core's CURRENT owner; the runtime
    // never holds a second current-agent truth.
    const live = owners.currentDirectAttachment()
    return live?.session.id === sessionId ? live : undefined
  }

  // Queue occurrence operations have a narrower, separate child authority:
  // only the exact live Agent currently mounted by an interactive continuable
  // viewer may be addressed. Ordinary prompt/cancel/title verbs continue using
  // agentFor, so resolving a child here cannot bypass SubagentPort's
  // parent-authorized prompt path.
  const queueAgentFor = (sessionId: string): Agent | undefined => {
    const live = owners.currentDirectAttachment()
    if (live?.session.id === sessionId) return live
    const viewed = deps.getViewedQueueAgent()
    if (viewed === undefined || viewed.childSessionId !== sessionId) return undefined
    if (live?.session.id !== viewed.parentSessionId) return undefined
    const agent = host.registeredAgentFor(sessionId)
    if (agent === undefined || (agent as object) !== viewed.subject || agent.session.id !== sessionId) return undefined
    if (agent.session.header.parentSession !== viewed.parentSessionId) return undefined
    return agent
  }

  const liveResolvers = host.resolvers
  // Root-lifetime observation starts with the actual Direct runtime, before any
  // Browser open. Its only currentness binding is lent by the runner below.
  const sessionBrowserStatus = createDirectSessionBrowserStatus(
    deps.ctx,
    sessionId => liveResolvers.agentOf(sessionId as never),
  )

  // The Direct owner pool is built and owned HERE (plan A2 §3.3): it keeps the
  // parked AgentHandle map and reads the ONE release ledger through the core's
  // `waitForRelease` seam. The runner never sees the pool's storage.
  const parkedDirectOwners = new Map<string, AgentHandle>()
  const ownerPool: DirectOwnerPoolLike = {
    claim: sessionId => {
      const handle = parkedDirectOwners.get(sessionId)
      if (handle !== undefined) parkedDirectOwners.delete(sessionId)
      return handle
    },
    park: handle => {
      const sessionId = String(handle.agent.session.id)
      const previous = parkedDirectOwners.get(sessionId)
      if (previous !== undefined && previous !== handle) throw new Error(`duplicate parked Direct owner for session "${sessionId}"`)
      parkedDirectOwners.set(sessionId, handle)
    },
    waitForRelease: deps.waitForRelease,
  }
  // The ONE Direct Agent↔OwnerRef registry. `currentDirectAttachment()` reads
  // the core's current owner live on every call (A2 transitional projection).
  const owners = createDirectOwnerRegistry(deps.currentOwner)

  // Drain every parked owner for the exit retirement (Direct-only).
  const borrowedAgentFor = (sessionId: string): Agent | undefined => {
    const current = owners.currentDirectAttachment()
    if (current?.session.id === sessionId) return current
    const handle = parkedDirectOwners.get(sessionId)
    return handle?.agent.session.id === sessionId ? handle.agent : undefined
  }

  const takeAllParkedOwners = (): Array<{ agent: Agent; handle: AgentHandle }> => {
    const drained: Array<{ agent: Agent; handle: AgentHandle }> = []
    for (const [sessionId, handle] of parkedDirectOwners) {
      drained.push({ agent: handle.agent, handle })
      parkedDirectOwners.delete(sessionId)
    }
    return drained
  }

  // The ONE Direct owner retirement (plan A2 §3.3): it owns the exactly-once
  // shutdown cancel, the abort-aware quiesce mechanism and the fixed-phase
  // retirement order; the runner only decides WHEN to retire quiesce.
  const retirement = createDirectOwnerRetirement({
    owners,
    diag: deps.diag,
    isLifecycleAborted: deps.isLifecycleAborted,
    drainContinuableDescendants: host.drainContinuableDescendants,
    flushSession: host.resolvers.flushSession,
    parkHandle: (handle) => ownerPool.park(handle),
    takeAllParkedOwners,
  })

  const backend = createDirectRuntimeBackend({
    ctx: deps.ctx,
    diag: deps.diag,
    tuiSettings: deps.tuiSettings,
    sessionCwd: deps.sessionCwd,
    modelSelections,
    ownerPool,
    compose: (presetId) => compose(presetId),
    agentFor,
    queueAgentFor,
    borrowedAgentFor,
    shellCandidates: requestShellCandidates,
    liveResolvers,
    ...(deps.archiveEligibility === undefined ? {} : { archiveEligibility: deps.archiveEligibility }),
  })

  const modelSelectionFacade: DirectModelSelectionFacade = {
    current: (agent) => modelSelections.current(agent),
    select: (agent, selection) => { modelSelections.select(agent, selection) },
    installForAgent: (agent) => { modelSelections.installForAgent(agent) },
  }

  const withPromptAdmission = <T>(agent: Agent, hasImage: boolean, operation: () => Promise<T>): Promise<T> =>
    hasImage ? modelSelections.serializeImageAdmission(agent, operation) : operation()

  const installAssistantStream = (hooks: {
    readonly isCurrentAgent: (agent: unknown) => boolean
    readonly onInput: (input: AssistantLiveInput) => void
  }): AssistantStreamDirectHandle => installAssistantStreamDirect({
    ctx: deps.ctx,
    isCurrentAgent: hooks.isCurrentAgent,
    onInput: hooks.onInput,
  })

  return {
    backend,
    sessionBrowserStatus,
    modelSelections: modelSelectionFacade,
    compose,
    agentFor,
    queueAgentFor,
    borrowedAgentFor,
    registeredAgentFor: host.registeredAgentFor,
    withPromptAdmission,
    installAssistantStream,
    owners,
    hasParkedOwners: () => parkedDirectOwners.size > 0,
    retirement,
  }
}
