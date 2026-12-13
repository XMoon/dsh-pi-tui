/**
 * The Direct session lifecycle (D2.1–D2.4) — the in-process
 * implementation of `SessionLifecycle` over the dsh `agents` service.
 *
 * D2.3 moved ordinary create/open activation requirements INSIDE the adapter.
 * D2.4 does the same for fork: this adapter maps the official Host fork
 * algorithm (observation, the rc.1 boundary contract — an explicit `atSeq`
 * is an EXACT inclusive event cut, an omitted one selects the latest completed
 * prefix —, the official `buildForkSeed` repair, subagent ancestor workspace
 * resolution, preset, default model and workspace attachment) without exposing
 * those details through the semantic port.
 *
 * The adapter is the only module in these lifecycle paths that touches `ctx`
 * and the preset composition. It keeps the real AgentHandle ownership escape
 * required by the current Direct runner.
 *
 * Full contract: docs/architecture/host-client.md + docs/architecture/host-client.md.
 * @module @xmoon76/dsh-pi-tui/runtime/direct/session-lifecycle-direct
 */

import { randomUUID } from 'node:crypto'
import type { SessionArchiveEligibility } from '../session-workspace-facts-port.ts'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import { foldSessionTitle } from '@deepseek-ai/dsh-session-title'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent, AgentHandle, AgentOptions } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { recordedSessionPreset } from './session-preset-direct.ts'
import type { SessionTitleServiceLike } from './session-writer-direct.ts'
import type { DirectSessionFormatStat } from './session-markdown-direct.ts'
import { safeErrorMessage } from '../process/errors.ts'
import type {
  CreateResult,
  CreateSessionRequest,
  ForkResult,
  ForkSessionRequest,
  OpenResult,
  OpenSessionRequest,
  ResolvedWorkspaceSelection,
  SessionLifecycle,
  WorkspaceSelectionIntent,
} from '../session-lifecycle-port.ts'
import { WorkspaceSelectionError } from '../session-lifecycle-port.ts'

/** The minimal Host context surface the adapter needs (structural — never
 * a package dependency; the services resolve from the dsh installation). */
export interface HostContextLike {
  get(name: string): unknown
}

/** The Host default-model service the Direct activation fallback reads. */
export interface DefaultModelServiceLike {
  currentSelection(): {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  } | undefined
}

/** The preset composition the adapter resolves internally (the runner's
 * compose function satisfies this structurally). */
export interface CompositionLike {
  agentPreset?: string
  setup: (agentCtx: Context, agent: Agent) => Promise<void> | void
}

/** The structural `agents` service surface the lifecycle needs. */
export interface AgentsServiceLike {
  create(options: {
    sessionId: ReturnType<typeof SessionId>
    meta: Record<string, unknown>
    agentOptions: Pick<AgentOptions, 'provider' | 'model' | 'reasoningEffort'>
    setup: (agentCtx: Context, agent: Agent) => Promise<void> | void
    seed?: readonly SessionEvent[]
    /** Exact fork-inherited prefix length when `meta.isSeeded` is set. */
    inheritedEventCount?: ReturnType<typeof SessionLogOffset>
    signal?: AbortSignal
  }): Promise<AgentHandle>
  resume(options: {
    resumeSessionId: ReturnType<typeof SessionId>
    agentOptions: Pick<AgentOptions, 'provider' | 'model' | 'reasoningEffort'>
    setup: (agentCtx: Context, agent: Agent) => Promise<void> | void
    signal?: AbortSignal
  }): Promise<AgentHandle>
}

/** Structural observation used by the private Direct fork mapping. */
export interface ForkObservationLike {
  readonly header: {
    readonly id: string
    readonly cwd?: string
    readonly origin?: string
  }
  readonly events: readonly SessionEvent[]
  readonly projections: { readonly values: { readonly agentPreset?: string | null } }
  [Symbol.dispose](): void
}

/** The official DSH session-query fork subset. */
export interface ForkSessionQueryLike {
  observeSession(sessionId: ReturnType<typeof SessionId>): Promise<ForkObservationLike>
  traceSession?(sessionId: string): Promise<{
    readonly ancestors: readonly { readonly header: { readonly id: string } }[]
  }>
}

/** The official Host Workspace entity subset: one durable record over an
 * existing Host directory, with its header-validated Session membership. */
export interface WorkspaceFactEntityLike {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
}

export interface WorkspaceEntityLike extends WorkspaceFactEntityLike {
  attachSession(sessionId: ReturnType<typeof SessionId>): Promise<void>
}

/** The official Host `workspaceRegistry` subset. It is the ONLY Workspace
 * authority this adapter consults: `create` canonicalizes and validates the
 * Host path, `get` reads an existing identity and `list` exposes the durable
 * membership rows. */
export interface WorkspaceRegistryLike {
  create(path: string): Promise<WorkspaceEntityLike>
  get(id: string): WorkspaceEntityLike | undefined
  list(): readonly WorkspaceEntityLike[]
}

/** Resolve the ONE official Host Workspace registry (the only Direct Workspace
 *  authority). Exported for the read-authority adapter so the Host coupling
 *  stays at THIS approved boundary site instead of spreading to a second
 *  `ctx.get('workspaceRegistry')` call. */
export function directWorkspaceRegistry(ctx: HostContextLike): WorkspaceRegistryLike | undefined {
  return ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
}

/** Direct-only owner handoff. The runner parks a child when navigation is
 * superseded and the adapter claims it before opening that child later. */
export interface DirectOwnerPoolLike {
  claim(sessionId: string): AgentHandle | undefined
  park(handle: AgentHandle): void
  /** Await any in-flight retirement of THIS session's owner before resuming it.
   * The persistence write claim is exclusive, so resuming a still-live handle
   * (`session "X" is already owned by an active write handle`) would fail while
   * its lease is held; a reopen must therefore follow the release.
   *
   * INVARIANTS (removing either re-creates a transition-gate/pin deadlock):
   * 1. The release must NEVER require the transition gate. The deferred `/fork`
   *    retirement is started at the command settlement, AFTER `adoptFork`
   *    released the gate; keep it that way.
   * 2. `switchSessionLocked`'s same-session no-op guard stays: the pin can only
   *    be awaited while the source is no longer current (a fork that still needs
   *    the gate has `liveAgent.session.id === sourceSessionId`, and that switch
   *    returns early exactly then). */
  waitForRelease?(sessionId: string): Promise<void>
}

/** The selected-Session Fork capabilities supplied by the ONE existing Direct
 *  read/write composition (SB-4C). They are the same real Direct composition's
 *  existing seams: the required wiring is present in production and old test
 *  fixtures are updated mechanically rather than adding a production
 *  compatibility branch. */
export interface DirectSelectedForkDeps {
  /** The SAME live Session identity resolver the reader's Inspector uses
   *  (presence is the only fact this preflight needs). */
  readonly liveSessionOf: (sessionId: string) => { readonly id: unknown } | undefined
  /** The official header-only persistence `stat` (format preflight). */
  readonly formatStat: (sessionId: string) => Promise<DirectSessionFormatStat>
  /** The one-shot Host-listed durable title corpus for this action. */
  readonly forkTakenTitles: (signal?: AbortSignal) => Promise<ReadonlySet<string> | undefined>
  /** The existing official title writer, when the Host mounts it. A fork with
   *  no source title does not need it; a titled source reports a title-phase
   *  partial if it is really absent. */
  readonly titleService: SessionTitleServiceLike | undefined
}

/** The official fork-title increment (same plain helper as the pinned upstream
 *  client): an ASCII `(N)` or full-width `（N）` suffix is incremented with
 *  BigInt while preserving the bracket shape; otherwise ` (1)` is appended.
 *  Exported for the one pure algorithm test; no service, counter or table. */
function incrementedTitle(title: string): string {
  const ascii = /^(.*?)\((\d+)\)$/u.exec(title)
  if (ascii?.[1] !== undefined && ascii[2] !== undefined) return `${ascii[1]}(${BigInt(ascii[2]) + 1n})`
  const full = /^(.*?)（(\d+)）$/u.exec(title)
  if (full?.[1] !== undefined && full[2] !== undefined) return `${full[1]}（${BigInt(full[2]) + 1n}）`
  return `${title} (1)`
}

/** Increment until the Host-listed taken set no longer contains the candidate.
 *  The Host title service owns normalization; this only selects the name. */
export function increasedForkTitle(title: string, taken: ReadonlySet<string>): string {
  let next = incrementedTitle(title)
  while (taken.has(next)) next = incrementedTitle(next)
  return next
}

/** A refusal that names the one pre-dispatch capability gap of a SELECTED
 *  fork, without changing the ordinary refusal taxonomy. */
function selectedForkUnavailable(message: string): ForkResult {
  return { ownership: 'current', outcome: { kind: 'unavailable', message } }
}

/** A published child whose selected-only title step failed: the exact id and
 *  Direct handle stay authoritative so the runner parks/retires it like any
 *  other published child. */
function selectedForkTitleFailure(
  child: {
    readonly session: { readonly id: string }
    readonly direct: { readonly agent: Agent; readonly ownerHandle: AgentHandle }
  },
  detail: string,
): ForkResult {
  return {
    ownership: 'current',
    outcome: {
      kind: 'published-with-error',
      sessionId: child.session.id,
      handle: child,
      error: {
        code: 'session/fork-child-title-failed',
        message: `Session "${child.session.id}" was forked but its title adjustment failed: ${detail}`,
      },
    },
  }
}

/** The Direct backend's session lifecycle: the `ctx.agents` service behind
 * the semantic `SessionLifecycle` interface. The preset composition (and
 * with it the agent-setup callback) is resolved here from the request's
 * preset id — it never crosses the port contract. The activation fallback is
 * the COMPLETE Host global default (provider/model/optional reasoning effort),
 * exactly like the official `ApiSessionAgentController.agentOptions()`; fork
 * is the one sibling that stays provider/model-only (see `fork`). */
export class DirectSessionLifecycle implements SessionLifecycle {
  private readonly ctx: HostContextLike
  private readonly compose: (presetId?: string) => Promise<CompositionLike>
  private readonly ownerPool: DirectOwnerPoolLike | undefined
  private readonly archiveEligibility: (sessionId: string) => SessionArchiveEligibility
  private readonly selectedFork: DirectSelectedForkDeps

  constructor(
    ctx: HostContextLike,
    compose: (presetId?: string) => Promise<CompositionLike>,
    ownerPool: DirectOwnerPoolLike | undefined,
    /** SB-3: the Client-root archive fact. The Direct composition always
     *  supplies it; an omitted capability admits (no archive feature exists
     *  without the root observation). */
    archiveEligibility: ((sessionId: string) => SessionArchiveEligibility) | undefined,
    /** SB-4C: the same real Direct composition's selected-only read/title
     *  capabilities. Required wiring, not an optional production branch. */
    selectedFork: DirectSelectedForkDeps,
  ) {
    this.ctx = ctx
    this.compose = compose
    this.ownerPool = ownerPool
    this.archiveEligibility = archiveEligibility ?? (() => 'current')
    this.selectedFork = selectedFork
  }

  /** The in-process activation fallback: the COMPLETE Host global default,
   *  never a cross-backend request input. An absent effort stays an omitted
   *  property (the provider's own default), never a sentinel. */
  private agentOptions(): Pick<AgentOptions, 'provider' | 'model' | 'reasoningEffort'> {
    const selection = (this.ctx.get('agentDefaultModel') as DefaultModelServiceLike | undefined)?.currentSelection()
    return selection === undefined ? {} : {
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: ReasoningEffortId(selection.reasoningEffort) },
    }
  }

  /**
   * Resolve ONE Host Workspace for a later create (WS-2). Pre-selection only:
   * nothing here publishes a Session, stops a Turn or touches a draft. The
   * official `workspaceRegistry` is the ONLY authority — this adapter never
   * canonicalizes a Client path itself, never scans the filesystem and never
   * caches a Workspace.
   */
  async resolveWorkspace(intent: WorkspaceSelectionIntent, signal?: AbortSignal): Promise<ResolvedWorkspaceSelection> {
    const throwIfSuperseded = (): void => {
      if (signal?.aborted === true) {
        throw new WorkspaceSelectionError('superseded', 'the workspace selection was superseded before it settled')
      }
    }
    throwIfSuperseded()
    const registry = this.ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
    if (registry === undefined) {
      throw new WorkspaceSelectionError('unavailable', 'the Host Workspace registry is unavailable')
    }
    switch (intent.kind) {
      case 'host-path':
        return resolvedSelection(await this.createWorkspace(registry, intent.path, signal))
      case 'workspace-id': {
        const workspace = registry.get(intent.workspaceId)
        throwIfSuperseded()
        if (workspace === undefined) {
          throw new WorkspaceSelectionError('refused', `workspace "${intent.workspaceId}" is not registered on the Host`, 'workspace/not-found')
        }
        return resolvedSelection(workspace)
      }
      case 'source-session': {
        // Membership FIRST: the official durable account of the captured
        // Session, never the Client's launch or effective directory.
        const member = registry.list().find(workspace => workspace.sessionIds.includes(intent.sessionId))
        throwIfSuperseded()
        if (member !== undefined) return resolvedSelection(member)
        // A historical Session without membership falls back to its OWN
        // persisted immutable header directory, read through the official
        // Host observation seam. It is re-validated by the registry create.
        const headerPath = await this.sourceSessionHeaderPath(intent.sessionId)
        throwIfSuperseded()
        return resolvedSelection(await this.createWorkspace(registry, headerPath, signal))
      }
    }
  }

  /** Create-or-reuse a Workspace from a Host path proposal. A failure the Host
   *  reports is a `refused` selection with the official `workspace/invalid-path`
   *  code (the official Host controller makes no finer distinction); no Session
   *  is dispatched and the user-visible message never echoes the proposed path.
   *  A signal that aborts AFTER the durable create leaves the Workspace record in
   *  place and reports `superseded` — creation is never rolled back. */
  private async createWorkspace(
    registry: WorkspaceRegistryLike,
    path: string,
    signal: AbortSignal | undefined,
  ): Promise<WorkspaceEntityLike> {
    let workspace: WorkspaceEntityLike
    try {
      workspace = await registry.create(path)
    } catch {
      if (signal?.aborted === true) {
        throw new WorkspaceSelectionError('superseded', 'the workspace selection was superseded while the Host validated the directory')
      }
      // The official Host `workspace/create` controller classifies EVERY
      // non-Remote failure as `workspace/invalid-path` (it does not separate a
      // storage failure from a path refusal), so keeping that SAME business code
      // is what makes the Direct and Remote pre-selection equivalent. The message
      // stays path-free: the proposed directory and the Host's raw error (which
      // quotes it) are user data, not something a user-visible failure may echo.
      throw new WorkspaceSelectionError(
        'refused',
        'the Host refused the proposed workspace directory',
        'workspace/invalid-path',
      )
    }
    if (signal?.aborted === true) {
      throw new WorkspaceSelectionError('superseded', 'the workspace selection was superseded after the Host created the workspace')
    }
    return workspace
  }

  /** The captured Session's persisted immutable header directory. Only the
   *  official Host observation is read; a missing/unreadable header is
   *  `unavailable`, never a Client-side guess. */
  private async sourceSessionHeaderPath(sessionId: string): Promise<string> {
    const query = this.ctx.get('sessionQuery') as ForkSessionQueryLike | undefined
    if (query === undefined) {
      throw new WorkspaceSelectionError('unavailable', 'the Host session query service is unavailable')
    }
    let cwd: string | undefined
    try {
      const observation = await query.observeSession(SessionId(sessionId))
      try {
        cwd = observation.header.cwd
      } finally {
        observation[Symbol.dispose]()
      }
    } catch (error) {
      throw new WorkspaceSelectionError('unavailable', `session "${sessionId}" has no readable Host header: ${safeErrorMessage(error)}`)
    }
    if (cwd === undefined || cwd === '') {
      throw new WorkspaceSelectionError('unavailable', `session "${sessionId}" has no Host recorded workspace directory`)
    }
    return cwd
  }

  async create(request: CreateSessionRequest): Promise<CreateResult> {
    if (request.capture !== undefined) {
      return currentCreateRejected('session/workspace-new-conversation-unsupported', 'workspace new-conversation reuse is Remote-only')
    }
    if (Boolean(request.signal?.aborted)) return { ownership: 'current', outcome: { kind: 'cancelled' } }
    // The Workspace is resolved BEFORE any Agent work: its canonical Host path
    // is the durable Session cwd and an unknown identity never reaches
    // `agents.create`.
    const registry = this.ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
    if (registry === undefined) {
      return currentCreateRejected('gateway/internal', 'workspace registry unavailable')
    }
    const workspace = registry.get(request.workspaceId)
    if (workspace === undefined) {
      return currentCreateRejected('workspace/not-found', `workspace "${request.workspaceId}" is not registered on the Host`)
    }
    const agents = this.ctx.get('agents') as AgentsServiceLike | undefined
    if (agents === undefined) {
      return currentCreateRejected('session/create-unavailable', 'agents service unavailable')
    }
    // Capture the Host default at ADMISSION (v2 §0.8.3): a later sessionless
    // `/model` default write must not rewrite an already-started create.
    const agentOptions = this.agentOptions()
    let handle: AgentHandle
    try {
      // The preset composition (with its agent-setup callback) is a Direct
      // concern: resolved inside the adapter from the request's preset id.
      const composition = await this.compose(request.agentPreset)
      // The semantic `agentPreset` is the SINGLE preset authority: the adapter
      // persists the preset it actually composed in the ordinary header.
      handle = await agents.create({
        sessionId: SessionId(request.sessionId),
        meta: {
          cwd: workspace.path,
          ...composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset },
        },
        agentOptions,
        setup: composition.setup,
        signal: request.signal,
      })
    } catch (error) {
      // The upstream `agents.create` signal is a PRE-PUBLICATION cancellation
      // contract: an abort mid-create provably did not publish (v2 §0.2.4), so
      // it stays `cancelled` instead of a bogus rejection.
      if (Boolean(request.signal?.aborted)) return { ownership: 'current', outcome: { kind: 'cancelled' } }
      // Any other in-process create failure is a proven pre-publication
      // rejection (there is no wire ambiguity in the Direct path).
      return currentCreateRejected('session/create-failed', safeErrorMessage(error))
    }
    const sessionId = String(handle.agent.session.id)
    try {
      // Membership is part of the ordinary create: the official registry
      // validates the persisted header cwd against its own canonical path.
      await workspace.attachSession(SessionId(sessionId))
    } catch (error) {
      // POST-publication: the Session exists. Hand its live AgentHandle to the
      // existing owner lifetime (park) or, without an owner pool, dispose it —
      // an attach failure must never leak an active write lease, and it must
      // never be reported as "no Session was created".
      const cleanup = await this.releasePublishedOwner(handle)
      return {
        ownership: 'current',
        outcome: {
          kind: 'published-with-error',
          sessionId,
          error: {
            code: 'session/workspace-attach-failed',
            message: `Session "${sessionId}" was created but could not attach to workspace "${workspace.id}": ${safeErrorMessage(error)}`
              + (cleanup === undefined ? '' : ` (owner cleanup also failed: ${cleanup})`),
            details: { workspaceId: workspace.id },
          },
        },
      }
    }
    // Preserve both the live Agent and the real AgentHandle. The latter is
    // the ownership capability the runner disposes at retirement. The Direct
    // adapter is the only writer for its own in-process Agent, so its result
    // always owns the current surface.
    return {
      ownership: 'current',
      outcome: { kind: 'created', handle: { session: { id: sessionId }, direct: { agent: handle.agent, ownerHandle: handle } } },
    }
  }

  /** Release a published-but-unadoptable Direct owner. Returns a secondary
   *  cleanup failure message, or undefined when the handoff succeeded. */
  private archiveOpenRefusal(sessionId: string): OpenResult {
    const archive = this.archiveEligibility(sessionId)
    return {
      ownership: 'current',
      outcome: {
        kind: 'unavailable',
        message: archive === 'archived'
          ? `session "${sessionId}" is archived; unarchive it before opening`
          : `session "${sessionId}" cannot be opened: the archive state is unknown`,
      },
    }
  }

  private async releasePublishedOwner(handle: AgentHandle): Promise<string | undefined> {
    if (this.ownerPool !== undefined) {
      this.ownerPool.park(handle)
      return undefined
    }
    try {
      await handle.dispose()
      return undefined
    } catch (error) {
      return safeErrorMessage(error)
    }
  }

  /**
   * Await a pending Direct owner release, honoring the caller's cancellation.
   * @returns `true` when the release settled (or there was none), `false` when
   *   the signal aborted first — the caller then settles as `cancelled`
   *   instead of staying pending behind a slow retirement.
   */
  private async waitForReleaseOrAbort(sessionId: string, signal: AbortSignal | undefined): Promise<boolean> {
    const release = this.ownerPool?.waitForRelease?.(sessionId)
    if (release === undefined) return true
    if (signal === undefined) {
      await release
      return true
    }
    if (signal.aborted) return false
    let onAbort: (() => void) | undefined
    const aborted = new Promise<false>(resolve => {
      onAbort = () => resolve(false)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([release.then(() => true), aborted])
    } finally {
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
    }
  }

  async open(request: OpenSessionRequest): Promise<OpenResult> {
    if (Boolean(request.signal?.aborted)) return { ownership: 'current', outcome: { kind: 'cancelled' } }
    // SB-3: an archived (or unprovable) target is refused BEFORE a parked owner
    // is claimed or `agents.resume` runs. Nothing is acquired, so there is
    // nothing to release and no retry to schedule.
    const archive = this.archiveEligibility(request.sessionId)
    if (archive !== 'current') {
      return {
        ownership: 'current',
        outcome: {
          kind: 'unavailable',
          message: archive === 'archived'
            ? `session "${request.sessionId}" is archived; unarchive it before opening`
            : `session "${request.sessionId}" cannot be opened: the archive state is unknown`,
        },
      }
    }
    // A successful Direct fork whose navigation was superseded already owns a
    // live Agent and SessionWriteLease. Claim it before any cold observation or
    // `agents.resume()` so opening the parked child never creates a second
    // writer for the same Session.
    const archiveCurrent = (): boolean => this.archiveEligibility(request.sessionId) === 'current'
    const parked = this.ownerPool?.claim(request.sessionId)
    if (parked !== undefined) {
      return {
        ownership: 'current',
        outcome: {
          kind: 'opened',
          handle: {
            session: { id: String(parked.agent.session.id) },
            direct: { agent: parked.agent, ownerHandle: parked },
            archiveCurrent,
          },
        },
      }
    }
    const agents = this.ctx.get('agents') as AgentsServiceLike | undefined
    if (agents === undefined) {
      return { ownership: 'current', outcome: { kind: 'unavailable', message: 'agents service unavailable' } }
    }
    // Capture the activation fallback at admission (v2 §0.8.3) — BEFORE any
    // await, including the owner-release wait below: a global `/model` default
    // change while this open waits must not leak into this resume.
    const agentOptions = this.agentOptions()
    // A source owner whose retirement is still in flight must be released
    // before it can be resumed: the persistence write claim is exclusive, so
    // resuming the still-live handle would fail. `claim` above already handled
    // a PARKED owner; this handles the one being retired. The wait honors the
    // caller's cancellation: an aborted open must not stay pending behind a
    // slow retirement.
    if (!await this.waitForReleaseOrAbort(request.sessionId, request.signal)) {
      return { ownership: 'current', outcome: { kind: 'cancelled' } }
    }
    if (this.archiveEligibility(request.sessionId) !== 'current') {
      return this.archiveOpenRefusal(request.sessionId)
    }
    try {
      // The Direct adapter owns the persisted-preset lookup the official open
      // semantic needs in-process: the recorded preset wins (a session that
      // switched while blank ran every turn under the newer composition).
      const recorded = await recordedSessionPreset(this.ctx, request.sessionId, request.signal)
      const composition = await this.compose(recorded)
      // The archive fact can change during the persisted-preset/compose awaits.
      // The SAME target must still be current before the resume acquires it.
      if (this.archiveEligibility(request.sessionId) !== 'current') {
        return this.archiveOpenRefusal(request.sessionId)
      }
      // `resume` is deliberately the Direct service call; `open` is the
      // transport-neutral semantic exposed to the runner and future clients.
      const handle = await agents.resume({
        resumeSessionId: SessionId(request.sessionId),
        agentOptions,
        setup: composition.setup,
        signal: request.signal,
      })
      // Post-acquire cut: an archive/unknown fact observed while the resume
      // was in flight never publishes an opened target. The fresh handle is
      // parked (or disposed without an owner pool), never silently leaked.
      if (this.archiveEligibility(request.sessionId) !== 'current') {
        const cleanup = await this.releasePublishedOwner(handle)
        if (cleanup !== undefined) {
          return {
            ownership: 'current',
            outcome: {
              kind: 'unavailable',
              message: `session "${request.sessionId}" is no longer openable and its owner cleanup failed: ${cleanup}`,
            },
          }
        }
        return this.archiveOpenRefusal(request.sessionId)
      }
      return {
        ownership: 'current',
        outcome: {
          kind: 'opened',
          handle: {
            session: { id: String(handle.agent.session.id) },
            direct: { agent: handle.agent, ownerHandle: handle },
            archiveCurrent,
          },
        },
      }
    } catch (error) {
      // A mid-open abort is a client-local cancellation, not an unavailable
      // Session (v2 §0.2.4/§0.5).
      if (Boolean(request.signal?.aborted)) return { ownership: 'current', outcome: { kind: 'cancelled' } }
      return { ownership: 'current', outcome: { kind: 'unavailable', message: safeErrorMessage(error) } }
    }
  }

  /** Map the official rc.1 Host fork algorithm into the Direct
   * implementation. The only raw seed construction in the repository is the
   * OFFICIAL `buildForkSeed()` called here, immediately next to
   * `agents.create`; commands and the semantic port see only the source id and
   * optional exact event cut. */

  async fork(request: ForkSessionRequest): Promise<ForkResult> {
    // The semantic port supplies a canonical event sequence; reject forged
    // non-canonical values consistently with the Remote adapter.
    const atSeq = request.atSeq
    if (atSeq !== undefined
      && (!Number.isSafeInteger(atSeq) || atSeq < 0)) {
      return currentForkRejected('gateway/bad-request', 'atSeq must be a non-negative safe integer')
    }
    const selected = request.selected
    if (selected !== undefined) {
      // Reject an already-invalid gesture BEFORE any async preflight read.
      if (!selected.canDispatch()) {
        return selectedForkUnavailable('the Session view changed before fork dispatch')
      }
      const refusal = await this.selectedForkPreflight(request.sourceSessionId)
      if (refusal !== undefined) return refusal
    }
    const agents = this.ctx.get('agents') as AgentsServiceLike | undefined
    if (agents === undefined) return currentForkRejected('gateway/internal', 'agents service unavailable')
    const query = this.ctx.get('sessionQuery') as ForkSessionQueryLike | undefined
    if (query === undefined) return currentForkRejected('gateway/internal', 'session query service unavailable')

    let source: ForkObservationLike
    try {
      source = await query.observeSession(SessionId(request.sourceSessionId))
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error
        && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : undefined
      return currentForkRejected(
        code === 'SESSION_QUERY_SESSION_NOT_FOUND' ? 'session/not-found' : 'gateway/internal',
        `fork source unavailable: ${safeErrorMessage(error)}`,
      )
    }
    try {
      // The rc.1 contract: an explicit `atSeq` is the EXACT inclusive cut
      // (never moved to a later `turn/end`); an omitted one selects the latest
      // completed prefix. The canonical-event proof below mirrors the official
      // STRICT `source.events[boundary]?.seq === boundary` check — no numeric
      // coercion, so a non-canonical observation seq (e.g. a forged string)
      // rejects exactly like the Host.
      const boundary = atSeq === undefined
        ? latestCompletedPrefixBoundary(source.events)
        : SessionSeq(atSeq)
      const lastSeq = source.events.at(-1)?.seq ?? -1
      if (boundary === undefined || source.events[boundary]?.seq !== boundary) {
        return currentForkRejected(
          'session/fork-unavailable',
          atSeq === undefined
            ? `session "${request.sourceSessionId}" has no completed turn to fork from`
            : `event ${String(atSeq)} does not exist in session "${request.sourceSessionId}" (last seq: ${lastSeq === -1 ? 'none' : String(lastSeq)})`,
        )
      }
      // Selected-only: the source's LATEST durable title from the SAME exact
      // observation (never the display label, a cache hint or the truncated
      // seed title). No title means no taken scan and no rename.
      const sourceTitle = selected === undefined ? undefined : foldSessionTitle(source.events)?.title

      let workspace: WorkspaceEntityLike | undefined
      try {
        workspace = await this.forkWorkspace(source)
      } catch (error) {
        return currentForkRejected('gateway/internal', `failed to resolve fork workspace: ${safeErrorMessage(error)}`)
      }
      const preset = source.projections.values.agentPreset ?? undefined
      let composition: CompositionLike
      try {
        composition = await this.compose(preset)
      } catch (error) {
        // A composition failure is an in-process infrastructure failure, never
        // a Host fork refusal: `session/fork-unavailable` means "the source has
        // no legal fork boundary" and nothing else.
        return currentForkRejected('gateway/internal', `failed to compose fork session: ${safeErrorMessage(error)}`)
      }
      // Official `buildForkSeed` owns the seed: the inherited prefix
      // `[0..boundary]`, the child-owned `session/end-seed { inherited: true }`
      // marker and the synthetic fork closers for an open tail. Repair records
      // live AFTER the inherited cut, so `inheritedEventCount` stays exactly
      // `boundary + 1` even though `seed.length` may exceed it.
      const seed = buildForkSeed(source.events, boundary)
      const inheritedEventCount = SessionLogOffset(boundary + 1)
      const childMeta: Record<string, unknown> = {
        ...(source.header.cwd === undefined ? {} : { cwd: source.header.cwd }),
        isSeeded: true,
        ...(composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset }),
      }
      let handle: AgentHandle
      try {
        // Fork is the official SIBLING with a different contract: the rc.3
        // `SessionCommandController.fork` seeds a child from provider/model only
        // and never takes the global default effort (the child's inherited
        // pending/last-used model selection comes from the seed). Crop the
        // complete activation fallback here, INSIDE the create failure boundary:
        // a throwing Host default read must surface as the same structured
        // gateway/internal rejection as an `agents.create` failure, never as an
        // uncaught throw out of `fork`.
        const fallback = this.agentOptions()
        const forkAgentOptions = fallback.provider === undefined || fallback.model === undefined
          ? {}
          : { provider: fallback.provider, model: fallback.model }
        if (selected !== undefined && !selected.canDispatch()) {
          // The FINAL synchronous admission, after every async preflight and
          // with the complete create arguments already built. The same combined
          // predicate already carries the root archive/row/seat facts; this
          // adapter does not re-derive them.
          return selectedForkUnavailable('the Session view changed before fork dispatch')
        }
        handle = await agents.create({
          sessionId: SessionId(`session-${randomUUID()}`),
          seed,
          inheritedEventCount,
          meta: childMeta,
          agentOptions: forkAgentOptions,
          setup: composition.setup,
        })
      } catch (error) {
        // The child was never published; an in-process `agents.create` failure
        // is a Host-internal failure, matching the official
        // `SessionCommandController.fork` mapping (there is no
        // `session/fork-failed` business code in the official taxonomy).
        return currentForkRejected('gateway/internal', `failed to fork session "${request.sourceSessionId}": ${safeErrorMessage(error)}`)
      }
      const child = { session: { id: String(handle.agent.session.id) }, direct: { agent: handle.agent, ownerHandle: handle } }
      if (workspace !== undefined) {
        try {
          await workspace.attachSession(SessionId(child.session.id))
        } catch (error) {
          return {
            ownership: 'current',
            outcome: {
              kind: 'published-with-error',
              sessionId: child.session.id,
              handle: child,
              error: {
                code: 'session/workspace-attach-failed',
                message: `Session "${child.session.id}" was forked but could not attach to workspace "${workspace.id}": ${safeErrorMessage(error)}`,
                details: { workspaceId: workspace.id },
              },
            },
          }
        }
      }
      // Selected-only, AFTER a successful attach (an attach failure keeps its
      // existing partial outcome and never issues a rename). The child is
      // already published: a title failure below keeps its exact id/handle and
      // the real durable seed title, and is NEVER retried or rolled back.
      if (selected !== undefined && sourceTitle !== undefined) {
        const titleFailure = await this.applySelectedForkTitle(
          child,
          sourceTitle,
          this.selectedFork,
        )
        if (titleFailure !== undefined) return titleFailure
      }
      return { ownership: 'current', outcome: { kind: 'forked', handle: child } }
    } finally {
      source[Symbol.dispose]()
    }
  }

  /** The selected-only cold-format preflight, mirroring the upstream
   *  `stored?.formatStatus === 'migration-required' && stillCold` refusal: a
   *  KNOWN migration-required COLD source is refused before any observation,
   *  resume or create. A live source is already opened/migrated, so it needs no
   *  stat. An unreported format or an absent stat is not a new refusal: the
   *  real observation answers existence/readability and its real error. A stat
   *  read failure propagates as a pre-dispatch failure instead of continuing. */
  private async selectedForkPreflight(sourceSessionId: string): Promise<ForkResult | undefined> {
    if (this.selectedFork.liveSessionOf(sourceSessionId) !== undefined) return undefined
    // A real persistence read failure is a pre-dispatch FAILURE, not a
    // capability absence: it propagates to the existing lifecycle failure
    // observation instead of being hidden as a generic `unavailable`. Only the
    // typed absent-capability result maps to unavailable.
    const stat: DirectSessionFormatStat = await this.selectedFork.formatStat(sourceSessionId)
    if (stat.kind === 'unavailable') {
      return selectedForkUnavailable('the source Session format could not be read')
    }
    if (stat.kind === 'observed' && stat.formatStatus === 'migration-required'
      && this.selectedFork.liveSessionOf(sourceSessionId) === undefined) {
      return currentForkRejected(
        'session/migration-required',
        `open session "${sourceSessionId}" to complete migration before forking`,
      )
    }
    return undefined
  }

  /** The selected-only child title step. It runs ONLY after the child was
   *  created and its workspace attach succeeded. The Host-listed taken corpus
   *  is read once; a failed read or rename keeps the REAL published child and
   *  reports the title phase as a partial outcome — never a second fork, a
   *  rename retry, a rollback or a hidden zero-write claim. */
  private async applySelectedForkTitle(
    child: {
      readonly session: { readonly id: string }
      readonly direct: { readonly agent: Agent; readonly ownerHandle: AgentHandle }
    },
    sourceTitle: string,
    deps: DirectSelectedForkDeps,
  ): Promise<ForkResult | undefined> {
    let taken: ReadonlySet<string> | undefined
    const titles = deps.titleService
    if (titles === undefined) {
      return selectedForkTitleFailure(child, 'the Host Session title service is not mounted')
    }
    try {
      taken = await deps.forkTakenTitles()
    } catch (error) {
      return selectedForkTitleFailure(child, `the Host-listed Session titles could not be read: ${safeErrorMessage(error)}`)
    }
    if (taken === undefined) {
      return selectedForkTitleFailure(child, 'the Host-listed Session titles could not be read')
    }
    try {
      titles.rename(child.direct.agent.session, increasedForkTitle(sourceTitle, taken))
    } catch (error) {
      return selectedForkTitleFailure(child, safeErrorMessage(error))
    }
    return undefined
  }

  private async forkWorkspace(source: ForkObservationLike): Promise<WorkspaceEntityLike | undefined> {
    const registry = this.ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
    if (registry === undefined) return undefined
    const workspaces = registry.list()
    const direct = workspaces.find(workspace => workspace.sessionIds.includes(source.header.id))
    if (direct !== undefined || source.header.origin !== 'subagent') return direct
    const query = this.ctx.get('sessionQuery') as ForkSessionQueryLike | undefined
    if (query?.traceSession === undefined) return undefined
    const lineage = await query.traceSession(source.header.id)
    for (const ancestor of lineage.ancestors) {
      const workspace = workspaces.find(candidate => candidate.sessionIds.includes(ancestor.header.id))
      if (workspace !== undefined) return workspace
    }
    return undefined
  }
}

/** Resolve the omitted-`atSeq` default to the latest completed-turn prefix,
 * including standalone stable events before the next turn / queued-input
 * admission boundary. The exact rc.1 Host selector (`latestCompletedPrefix
 * Boundary` in the official Session Controller) — omitted default cut
 * selection is Host semantics, not picker semantics, so this private mapping
 * lives immediately beside the fork adapter. */
function latestCompletedPrefixBoundary(events: readonly SessionEvent[]): ReturnType<typeof SessionSeq> | undefined {
  const lastTurnEnd = events.findLast(event => event.type === 'turn/end')
  if (lastTurnEnd === undefined) return undefined
  let boundary = Number(lastTurnEnd.seq)
  for (const next of events.slice(boundary + 1)) {
    if (next.type === 'turn/start'
      || (next.type === 'user/message' && next.surfaceOp === 'append')
      || next.type === 'agent/inbox/spliced') break
    boundary = Number(next.seq)
  }
  return SessionSeq(boundary)
}

/** A Direct create rejection that still owns the local surface. */
function currentCreateRejected(code: string, message: string): CreateResult {
  return { ownership: 'current', outcome: { kind: 'rejected', error: { code, message } } }
}

/** The transport-neutral projection of one Host Workspace row. */
function resolvedSelection(workspace: WorkspaceEntityLike): ResolvedWorkspaceSelection {
  return { workspaceId: workspace.id, path: workspace.path }
}

function currentForkRejected(code: string, message: string): ForkResult {
  return { ownership: 'current', outcome: { kind: 'rejected', error: { code, message } } }
}
