/**
 * The Direct read-authority adapter (M5-U-A): the in-process implementation of
 * `SessionWorkspaceFactsPort` over the SAME official Host services the Direct
 * session reader and session lifecycle already read.
 *
 * It adds no registry, store or event fold: `running` comes from the exact
 * live Agent's official status, and Workspace facts come from the official
 * `workspaceRegistry` re-read after its `domain/changed` writes. Direct owns no
 * Gateway forwarded-event truth for another Session, so this adapter never
 * fabricates cross-Session pending facts — the attention answer is `unknown`,
 * and the existing in-process Question/Approval modal remains its own surface.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/direct/session-workspace-facts-direct
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionSummary } from '../session-reader-port.ts'
import {
  directWorkspaceRegistry,
  type WorkspaceFactEntityLike,
} from './session-lifecycle-direct.ts'
import type {
  ActivityObservation,
  ActivityObservationSnapshot,
  InspectorInvalidation,
  SessionActivityFact,
  SessionInspectorReadResult,
  SessionInspectorSource,
  SessionWorkspaceFact,
  SessionWorkspaceFactsPort,
  WorkspaceFactsFrame,
  WorkspaceFactsHandle,
  WorkspaceFollowMode,
} from '../session-workspace-facts-port.ts'
import { completeIdList } from '../session-workspace-facts-port.ts'
import { detachSessionInspector, INSPECTOR_PROJECTION_KEYS } from '../session-inspector-projection.ts'
import { safeErrorMessage } from '../process/errors.ts'
import { SupersededReadError } from '../read-error.ts'
import { SessionBrowserStatusView, provenDirectChildIds, provenRunningChildCount, type SessionBrowserStatusIdentity } from '../session-browser-status.ts'

/** The minimal Host context surface this adapter needs (structural — never a
 *  package dependency; the services resolve from the running installation). */
export interface DirectFactsContextLike {
  get(name: string): unknown
  on: Context['on']
}

/** The live Agent status the official Host registry exposes (`AgentStatus`). */
export interface DirectFactsAgentLike {
  readonly status: string
  /** Present on the exact live Agent; the official origin marker classifies
   *  subagent children, while parentSession alone can be an ordinary fork. */
  readonly session?: { readonly header?: { readonly origin?: unknown; readonly parentSession?: unknown } }
}

/** The read-only registry subset: `list()` plus the two registry-global
 *  Session sets are the ONE Workspace authority. The sets are complete
 *  arrays, never increments. */
export interface DirectWorkspaceRegistryFactsLike {
  list(): readonly WorkspaceFactEntityLike[]
  /** The exact official entity by id. A `domain/changed` singleton order can
   *  name a Workspace whose table record event has not reached this fold yet;
   *  the SAME registry remains the authority for that entity. */
  get?(id: string): WorkspaceFactEntityLike | undefined
  readonly archivedSessionIds: readonly string[]
  readonly pinnedSessionIds: readonly string[]
}

/** One caller-owned exact cold observation lease (the official `observeSession`
 *  contract narrowed to the projection read this adapter performs). */
export interface DirectSessionObservationLike {
  readonly header: { readonly id: unknown }
  readonly projections?: {
    readonly asOfSeq: number
    readonly values?: Readonly<Record<string, unknown>>
  }
  [Symbol.dispose](): void
}

/** One exact Inspector projection cut (the official registry/observation view). */
export interface DirectInspectorProjectionCut {
  readonly asOfSeq: number
  readonly values?: Readonly<Record<string, unknown>>
}

/**
 * The narrow injected Host-read capabilities the Direct Inspector uses.
 *
 * The facts adapter MUST NOT add new Host-service coupling of its own: these
 * capabilities are implemented by the EXISTING Direct read owners
 * (`DirectSessionReader` for the attached projection cut and change feed,
 * `DirectSessionMarkdown` for the official cold `stat`/`observeSession` path)
 * and injected by the Direct composition. An omitted capability is a truthful
 * `unavailable` Inspector state.
 */
export interface DirectInspectorReads {
  readonly liveSession?: (sessionId: string) => { readonly id: unknown } | undefined
  readonly snapshot?: (session: unknown, keys: readonly string[]) => DirectInspectorProjectionCut | undefined
  readonly onProjectionChanged?: (listener: (sessionId: string, key: string) => void) => () => void
  readonly stat?: (
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<{ readonly formatStatus?: 'current' | 'migration-required' } | undefined>
  readonly observe?: (sessionId: string, signal: AbortSignal) => Promise<DirectSessionObservationLike | undefined>
}

const WORKSPACE_DOMAIN = 'workspace'
const WORKSPACES_TABLE = 'workspaces'

function workspaceFactOf(entity: WorkspaceFactEntityLike): SessionWorkspaceFact {
  return {
    workspaceId: String(entity.id),
    path: entity.path,
    // A Host Workspace can exist without a display title (a fresh create);
    // the TUI fact carries display text, so an absent title is empty and the
    // projection applies its own ONE fallback label.
    title: entity.title ?? '',
    sessionIds: entity.sessionIds.map(String),
  }
}

/** The official `AgentStatus` is `'idle' | 'running'`; anything else is not a
 *  proven running fact (`undefined`), never a guessed idle. */
export function directRunningOf(status: string | undefined): boolean | undefined {
  if (status === 'running') return true
  if (status === 'idle') return false
  return undefined
}

/** The narrow Agent identity carried by the official lifecycle events. */
/** The official live Agent the global Direct events carry. `origin ===
 * 'subagent'` is the exact child marker; an ordinary fork has lineage but is
 * still a main Session. */
interface DirectStatusAgentLike {
  readonly id: unknown
  readonly status: string
  readonly session: { readonly header: { readonly origin?: unknown; readonly parentSession?: unknown } }
}

interface DirectActivityAgentEventLike {
  readonly agent: DirectFactsAgentLike & {
    readonly id: unknown
    readonly session?: { readonly header?: { readonly origin?: unknown; readonly parentSession?: unknown } }
  }
}

function directIdentityOf(agent: DirectStatusAgentLike): SessionBrowserStatusIdentity {
  return {
    sessionId: String(agent.id),
    main: agent.session?.header?.origin !== 'subagent',
  }
}

/** The ONE root-lifetime Direct status projection. Direct has no carrier
 *  generation: the live Agent object lifecycle is the epoch. `agent/created`
 *  may establish an initial live fact, but only `agent/status` owns an edge. */
export function createDirectSessionBrowserStatus(
  ctx: DirectFactsContextLike,
  liveAgentFor?: (sessionId: string) => unknown,
): SessionBrowserStatusView {
  const isExactAgent = (sessionId: string, agent: unknown): boolean =>
    liveAgentFor === undefined || liveAgentFor(sessionId) === agent
  const view = new SessionBrowserStatusView({
    events: {
      onStatus: listener => ctx.on('agent/status', (event) => {
        const running = directRunningOf(event.agent.status)
        if (running === undefined || !isExactAgent(String(event.agent.id), event.agent)) return undefined
        listener(String(event.agent.id), running, directIdentityOf(event.agent))
        return undefined
      }, { global: true }),
      onAdded: listener => ctx.on('agent/created', (event) => {
        if (!isExactAgent(String(event.agent.id), event.agent)) return undefined
        listener(directIdentityOf(event.agent), directRunningOf(event.agent.status))
        return undefined
      }, { global: true }),
      onRevoked: listener => ctx.on('agent/disposed', (event) => {
        const live = liveAgentFor?.(String(event.agent.id))
        if (live !== undefined && live !== event.agent) return undefined
        listener(String(event.agent.id))
        return undefined
      }, { global: true }),
    },
  })
  view.initialize()
  return view
}

/**
 * One per-open Direct Activity observation.
 *
 * Every fact is a SYNCHRONOUS read of the exact live Agent (`agentFor`), so the
 * roster commit publishes measured rows in the same frame and there is no read
 * queue, no timer and no second status registry. The official `agent/status`,
 * `agent/created` and `agent/disposed` events only INVALIDATE one id: the fact
 * is re-derived from the live Agent, never from the event payload alone.
 * Direct owns no cross-Session Gateway pending truth, so the attention fact
 * stays the truthful `unknown`.
 */
class DirectActivityObservation implements ActivityObservation {
  private readonly ctx: DirectFactsContextLike
  private readonly agentFor: (sessionId: string) => DirectFactsAgentLike | undefined
  private readonly liveAgentFor: (sessionId: string) => DirectFactsAgentLike | undefined
  private readonly inspectorReads: DirectInspectorReads | undefined
  private readonly listeners = new Set<() => void>()
  private readonly offs: Array<() => void> = []
  private readonly abortCleanup: (() => void) | undefined
  private facts: readonly SessionActivityFact[] = []
  private rosterRevision = 0
  private revision = 0
  private disposed = false

  constructor(
    ctx: DirectFactsContextLike,
    agentFor: (sessionId: string) => DirectFactsAgentLike | undefined,
    liveAgentFor: (sessionId: string) => DirectFactsAgentLike | undefined,
    signal: AbortSignal,
    inspectorReads?: DirectInspectorReads,
  ) {
    this.ctx = ctx
    this.agentFor = agentFor
    this.liveAgentFor = liveAgentFor
    this.inspectorReads = inspectorReads
    const invalidate = (event: DirectActivityAgentEventLike): undefined => {
      const sessionId = String(event.agent.id)
      const parent = event.agent.session?.header?.parentSession
      this.invalidate(sessionId)
      if (typeof parent === 'string') this.invalidate(parent)
      return undefined
    }
    this.offs.push(ctx.on('agent/status', invalidate, { global: true }))
    this.offs.push(ctx.on('agent/created', invalidate, { global: true }))
    this.offs.push(ctx.on('agent/disposed', invalidate, { global: true }))
    if (inspectorReads?.onProjectionChanged !== undefined) {
      this.offs.push(inspectorReads.onProjectionChanged((sessionId, key) => {
        if (key === 'subagentCatalog') this.invalidate(sessionId)
      }))
    }
    const onAbort = (): void => { this.dispose() }
    signal.addEventListener('abort', onAbort, { once: true })
    this.abortCleanup = () => { signal.removeEventListener('abort', onAbort) }
  }

  private runningChildrenOf(sessionId: string): number | undefined {
    const reads = this.inspectorReads
    if (reads?.liveSession === undefined || reads.snapshot === undefined) return undefined
    const session = reads.liveSession(sessionId)
    if (session === undefined) return undefined
    const values = reads.snapshot(session, ['subagentCatalog'])?.values
    if (values === undefined || !Object.prototype.hasOwnProperty.call(values, 'subagentCatalog')) return undefined
    const childIds = provenDirectChildIds(values.subagentCatalog)
    if (childIds === undefined) return undefined
    let positive = 0
    let allKnown = true
    for (const childId of childIds) {
      const child = this.liveAgentFor(childId)
      const header = child?.session?.header
      if (child === undefined || header?.origin !== 'subagent' || header.parentSession !== sessionId) {
        allKnown = false
        continue
      }
      const running = directRunningOf(child.status)
      if (running === true) positive += 1
      else if (running !== false) allKnown = false
    }
    return positive > 0 ? positive : allKnown ? 0 : undefined
  }

  private factOf(sessionId: string): SessionActivityFact {
    const agent = this.agentFor(sessionId)
    return {
      sessionId,
      running: directRunningOf(agent?.status),
      runningChildren: this.runningChildrenOf(sessionId),
      // Direct owns no cross-Session Gateway forwarded-event read, and its
      // in-process Question/Approval modal is not a fact source for another
      // Session. Recording `unknown` is the truthful answer; a guessed
      // `none`/`question` would be fabricated attention.
      pendingKinds: undefined,
      continuedQuestionCallIds: undefined,
      attention: 'unknown',
      attentionSourceState: 'unknown',
    }
  }

  /** Re-derive ONE id after an official Agent lifecycle event. A row outside
   *  this observation's roster is inert; a value-identical fact publishes
   *  nothing. */
  private invalidate(sessionId: string): void {
    if (this.disposed) return
    const index = this.facts.findIndex(fact => fact.sessionId === sessionId)
    if (index < 0) return
    const next = this.factOf(sessionId)
    if (next.running === this.facts[index].running
      && next.runningChildren === this.facts[index].runningChildren) return
    const facts = [...this.facts]
    facts[index] = next
    this.facts = facts
    this.revision += 1
    this.emit()
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener()
  }

  setRoster(
    rows: readonly SessionSummary[],
    rosterRevision: number,
    currentSessionId: string | undefined,
  ): void {
    if (this.disposed) return
    // Commit identity/epoch state BEFORE any listener runs. Direct reads are
    // synchronous live-Agent reads; the current Session grants no extra fact.
    void currentSessionId
    this.rosterRevision = rosterRevision
    this.facts = rows
      .filter(row => row.origin !== 'subagent')
      .map(row => this.factOf(row.id))
    this.revision += 1
    this.emit()
  }

  getSnapshot(): ActivityObservationSnapshot {
    return {
      rosterRevision: this.rosterRevision,
      revision: this.revision,
      facts: this.facts,
    }
  }

  subscribe(listener: () => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    let active = true
    return (): void => {
      if (!active) return
      active = false
      this.listeners.delete(listener)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.listeners.clear()
    for (const off of this.offs.splice(0)) off()
    this.abortCleanup?.()
  }
}

/**
 * One committed `domain/changed` write of the official workspace domain. The
 * structural subset is exactly what the official feed guarantees: a global
 * singleton write (`table: ''`, key `''`) carries the complete registry state,
 * and one `workspaces` table write carries its record payload.
 */
interface DirectWorkspaceDomainChangeLike {
  readonly domain: string
  readonly table: string
  readonly key: string
  readonly operation: 'put' | 'deleted'
  readonly value?: unknown
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textField(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} is not text`)
  return value
}

/**
 * One per-open Direct Workspace observation: the official registry baseline
 * plus every committed Workspace domain change.
 *
 * The observation FOLDS the committed event payload: a `domain/changed`
 * listener runs while the registry's own getters can still be behind the
 * payload that was already made durable (the archive/pin sets are the known
 * case), so an increment is never derived from a re-read of `list()` or the
 * set getters. The singleton write owns membership/order and both
 * registry-global Session sets; a `workspaces` table write owns that one
 * record (title/path/membership). The Registry itself stays the only table;
 * this handle holds no durable authority and never writes.
 */
class DirectWorkspaceFactsHandle implements WorkspaceFactsHandle {
  private readonly ctx: DirectFactsContextLike
  private readonly queue: WorkspaceFactsFrame[] = []
  private readonly waiters: Array<(frame: WorkspaceFactsFrame | undefined) => void> = []
  private readonly abortCleanup: (() => void) | undefined
  private readonly off: () => void
  /** The item map of the LAST accepted membership, updated by committed table
   *  payloads. It is a projection of the accepted frames, never a second
   *  registry and never a source of truth. */
  private readonly items = new Map<string, SessionWorkspaceFact>()
  private order: readonly string[] = []
  private archived: readonly string[] = []
  private pinned: readonly string[] = []
  private ended = false
  private disposed = false
  private failure: Error | undefined

  constructor(ctx: DirectFactsContextLike, signal: AbortSignal | undefined) {
    this.ctx = ctx
    const registry = this.registry()
    if (registry === undefined) {
      throw new Error('the Host Workspace registry is unavailable')
    }
    const items = registry.list().map(workspaceFactOf)
    for (const item of items) this.items.set(item.workspaceId, item)
    this.order = items.map(item => item.workspaceId)
    this.archived = completeIdList(registry.archivedSessionIds, 'the Host Workspace registry archive set')
    this.pinned = completeIdList(registry.pinnedSessionIds, 'the Host Workspace registry pin set')
    this.queue.push({
      type: 'baseline',
      items,
      archivedSessionIds: this.archived,
      pinnedSessionIds: this.pinned,
    })
    this.off = ctx.on('domain/changed', change => { this.apply(change) })
    if (signal === undefined) {
      this.abortCleanup = undefined
    } else {
      const onAbort = (): void => { this.dispose() }
      signal.addEventListener('abort', onAbort, { once: true })
      this.abortCleanup = () => { signal.removeEventListener('abort', onAbort) }
    }
  }

  private registry(): DirectWorkspaceRegistryFactsLike | undefined {
    // The official registry service carries both complete-set getters; the
    // shared lifecycle subset intentionally declares only what it consumes.
    return directWorkspaceRegistry(this.ctx) as DirectWorkspaceRegistryFactsLike | undefined
  }

  /** Fold ONE committed write. A malformed payload is a protocol violation:
   *  the observation stops proving membership (its consumer treats the end as
   *  unknown) instead of publishing a fabricated empty or partial view. */
  private apply(change: DirectWorkspaceDomainChangeLike): void {
    if (this.ended || change.domain !== WORKSPACE_DOMAIN) return
    // An unmounted registry ends the generation: its durable authority is
    // gone, so the remaining frames can no longer be proven against it.
    if (this.registry() === undefined) {
      this.finish()
      return
    }
    try {
      if (change.table === '') this.applySingleton(change)
      else if (change.table === WORKSPACES_TABLE) this.applyRecord(change)
    } catch (error) {
      this.failure = error instanceof Error ? error : new Error(String(error))
      this.finish()
    }
  }

  private applySingleton(change: DirectWorkspaceDomainChangeLike): void {
    if (change.operation !== 'put') {
      throw new Error('the Host Workspace singleton cannot be deleted')
    }
    if (!isRecord(change.value)) throw new Error('the Host Workspace singleton carries no state')
    const order = completeIdList(change.value.workspaceIds, 'the Host Workspace order')
    const archived = completeIdList(change.value.archivedSessionIds, 'the Host Workspace archive set')
    const pinned = completeIdList(change.value.pinnedSessionIds, 'the Host Workspace pin set')
    const registry = this.registry()
    if (registry === undefined) throw new Error('the Host Workspace registry is unavailable')
    const items = order.map(workspaceId => {
      const existing = this.items.get(workspaceId)
      if (existing !== undefined) return existing
      // The complete order proves the Workspace exists; a missing table-record
      // event is filled from the SAME official registry entity, never from a
      // late global getter or a fabricated empty Folder.
      const entity = registry.get?.(workspaceId)
      if (entity === undefined) {
        throw new Error(`the Host Workspace order names an unreceived Workspace '${workspaceId}'`)
      }
      const fact = workspaceFactOf(entity)
      this.items.set(workspaceId, fact)
      return fact
    })
    this.order = order
    this.archived = archived
    this.pinned = pinned
    this.push({
      type: 'replace',
      items: items as readonly SessionWorkspaceFact[],
      archivedSessionIds: archived,
      pinnedSessionIds: pinned,
    })
  }

  private applyRecord(change: DirectWorkspaceDomainChangeLike): void {
    const workspaceId = change.key
    if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
      throw new Error('a Host Workspace record change carries no Workspace id')
    }
    if (change.operation === 'deleted') {
      this.items.delete(workspaceId)
      this.push({ type: 'remove', workspaceId })
      return
    }
    if (!isRecord(change.value)) throw new Error('a Host Workspace record change carries no record')
    const fact: SessionWorkspaceFact = {
      workspaceId,
      path: textField(change.value.path, 'the Host Workspace record path'),
      title: textField(change.value.title, 'the Host Workspace record title'),
      sessionIds: completeIdList(change.value.sessionIds, 'the Host Workspace record membership'),
    }
    this.items.set(workspaceId, fact)
    // A newly created record is announced by the following singleton write,
    // whose complete order is its membership; until then it is not a Folder.
    if (this.order.includes(workspaceId)) this.push({ type: 'upsert', workspace: fact })
  }

  private push(frame: WorkspaceFactsFrame): void {
    const waiter = this.waiters.shift()
    if (waiter !== undefined) {
      waiter(frame)
      return
    }
    this.queue.push(frame)
  }

  private finish(): void {
    if (this.ended) return
    this.ended = true
    for (const waiter of this.waiters.splice(0)) waiter(undefined)
  }

  private next(): Promise<WorkspaceFactsFrame | undefined> {
    const queued = this.queue.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    if (this.ended) return Promise.resolve(undefined)
    return new Promise(resolve => { this.waiters.push(resolve) })
  }

  /** The in-process registry is the observation's generation: it stays
   *  current while this handle is open AND the official registry is mounted. */
  isCurrent(): boolean {
    return !this.disposed && this.registry() !== undefined
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    // A disposed observation owns no fact any more: queued frames are dropped
    // with the subscription instead of draining into a caller that is gone.
    this.queue.length = 0
    this.off()
    this.abortCleanup?.()
    this.finish()
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<WorkspaceFactsFrame> {
    try {
      for (;;) {
        const frame = await this.next()
        if (frame === undefined) {
          if (this.failure !== undefined) throw this.failure
          return
        }
        yield frame
      }
    } finally {
      this.dispose()
    }
  }
}

/**
 * One per-selection Direct Inspector source.
 *
 * It subscribes to the official sources at construction only: the selected
 * Session's authorized projection-key changes and the two real attached
 * lifecycle events (`session/created` / `session/disposed`). Event callbacks
 * are dirty/identity invalidation only — this source never re-reads a
 * projection from a callback. `read` performs ONE exact cut: the attached
 * Session's official `sessionProjections.snapshot` when live, or the official
 * `sessionPersistence.stat` + non-activating `sessionQuery.observeSession`
 * when cold. It never retains, resumes, migrates or materializes a Session.
 */
class DirectInspectorSource implements SessionInspectorSource {
  private readonly ctx: DirectFactsContextLike
  private readonly reads: DirectInspectorReads
  private readonly sessionId: string
  private readonly onInvalidated: (reason: InspectorInvalidation) => void
  private readonly offs: Array<() => void> = []
  private disposed = false

  constructor(
    ctx: DirectFactsContextLike,
    reads: DirectInspectorReads,
    sessionId: string,
    onInvalidated: (reason: InspectorInvalidation) => void,
  ) {
    this.ctx = ctx
    this.reads = reads
    this.sessionId = sessionId
    this.onInvalidated = onInvalidated
    const invalidateIdentity = (session: { readonly id: unknown }): void => {
      if (this.disposed || String(session.id) !== this.sessionId) return
      this.onInvalidated('source-replaced')
    }
    this.offs.push(ctx.on('session/created', invalidateIdentity, { global: true }))
    this.offs.push(ctx.on('session/disposed', invalidateIdentity, { global: true }))
    if (reads.onProjectionChanged !== undefined) {
      this.offs.push(reads.onProjectionChanged((sessionId, key) => {
        if (this.disposed || sessionId !== this.sessionId) return
        if (!(INSPECTOR_PROJECTION_KEYS as readonly string[]).includes(key)) return
        this.onInvalidated('changed')
      }))
    }
  }

  private unavailable(message = 'Session statistics are unavailable'): SessionInspectorReadResult {
    return { kind: 'unavailable', message }
  }

  private detachedOf(projections: DirectInspectorProjectionCut): SessionInspectorReadResult {
    if (!Number.isSafeInteger(projections.asOfSeq) || projections.asOfSeq < -1) return this.unavailable()
    const values = projections.values
    if (typeof values !== 'object' || values === null || Array.isArray(values)) return this.unavailable()
    return { kind: 'ready', data: detachSessionInspector(this.sessionId, projections.asOfSeq, values) }
  }

  async read(signal: AbortSignal): Promise<SessionInspectorReadResult> {
    signal.throwIfAborted()
    if (this.disposed) throw new SupersededReadError('the Session Inspector source was disposed')
    const liveSession = this.reads.liveSession
    const attached = liveSession?.(this.sessionId)
    if (attached !== undefined) {
      const snapshot = this.reads.snapshot
      if (snapshot === undefined) return this.unavailable()
      let cut: DirectInspectorProjectionCut | undefined
      try {
        cut = snapshot(attached, INSPECTOR_PROJECTION_KEYS)
      } catch (error) {
        return { kind: 'error', message: safeErrorMessage(error) }
      }
      signal.throwIfAborted()
      if (cut === undefined) return this.unavailable()
      // An attached identity that changed while the cut was read cannot be
      // presented as this source's exact data: the lifecycle invalidation owns
      // the next legal read.
      if (liveSession?.(this.sessionId) !== attached) {
        throw new SupersededReadError('the attached Session identity changed during the Inspector read')
      }
      return this.detachedOf(cut)
    }
    const stat = this.reads.stat
    if (stat === undefined) return this.unavailable()
    const stored = await stat(this.sessionId, signal)
    signal.throwIfAborted()
    // The Session attached while `stat` was in flight: ANY cold answer taken
    // from that stat is no longer this source's current identity.
    if (liveSession?.(this.sessionId) !== undefined) {
      throw new SupersededReadError('the Session attached during the Inspector cold read')
    }
    if (stored === undefined) return this.unavailable('Session is no longer available')
    // A required migration is refused BEFORE any observation is opened: a cold
    // projection read must never materialize or migrate the stored Session.
    if (stored.formatStatus === 'migration-required') {
      return { kind: 'migration-required', message: 'Session migration is required' }
    }
    const observe = this.reads.observe
    if (observe === undefined) return this.unavailable()
    const observation = await observe(this.sessionId, signal)
    if (observation === undefined) return this.unavailable()
    try {
      if (String(observation.header.id) !== this.sessionId) {
        return { kind: 'error', message: 'The observed Session identity did not match the requested Session' }
      }
      signal.throwIfAborted()
      if (this.disposed) throw new SupersededReadError('the Session Inspector source was disposed')
      if (liveSession?.(this.sessionId) !== undefined) {
        throw new SupersededReadError('the Session attached during the Inspector cold read')
      }
      if (observation.projections === undefined) return this.unavailable()
      return this.detachedOf(observation.projections)
    } finally {
      observation[Symbol.dispose]()
    }
  }

  dispose(): void {
    if (this.disposed) return
    // Commit disposed BEFORE releasing subscriptions: a synchronous listener
    // fired by the release can never publish into this source.
    this.disposed = true
    for (const off of this.offs.splice(0)) off()
  }
}

/** The Direct read-authority adapter over the live Host services. */
export class DirectSessionWorkspaceFacts implements SessionWorkspaceFactsPort {
  private readonly ctx: DirectFactsContextLike
  private readonly agentFor: (sessionId: string) => DirectFactsAgentLike | undefined
  private readonly liveAgentFor: (sessionId: string) => DirectFactsAgentLike | undefined
  private readonly inspectorReads: DirectInspectorReads | undefined

  constructor(
    ctx: DirectFactsContextLike,
    agentFor: (sessionId: string) => DirectFactsAgentLike | undefined,
    liveAgentFor: (sessionId: string) => DirectFactsAgentLike | undefined,
    inspectorReads?: DirectInspectorReads,
  ) {
    this.ctx = ctx
    this.agentFor = agentFor
    this.liveAgentFor = liveAgentFor
    this.inspectorReads = inspectorReads
  }

  async readActivity(
    rows: readonly SessionSummary[],
    signal?: AbortSignal,
  ): Promise<readonly SessionActivityFact[]> {
    signal?.throwIfAborted()
    const facts = rows
      .filter(row => row.origin !== 'subagent')
      .map((row): SessionActivityFact => {
        const agent = this.agentFor(row.id)
        return {
          sessionId: row.id,
          running: directRunningOf(agent?.status),
          // Direct owns no cross-Session Gateway forwarded-event read, and its
          // in-process Question/Approval modal is not a fact source for another
          // Session. Recording `unknown` is the truthful answer; a guessed
          // `none`/`question` would be fabricated attention.
          pendingKinds: undefined,
          continuedQuestionCallIds: undefined,
          attention: 'unknown',
          attentionSourceState: 'unknown',
        }
      })
    signal?.throwIfAborted()
    return facts
  }

  observeActivity(signal: AbortSignal): ActivityObservation {
    // An already-aborted caller never gets a live observation: Node does not
    // fire a late abort listener, so opening the handle would subscribe for a
    // generation nobody can consume.
    signal.throwIfAborted()
    return new DirectActivityObservation(
      this.ctx, this.agentFor, this.liveAgentFor, signal, this.inspectorReads,
    )
  }

  followWorkspaces(signal?: AbortSignal, mode: WorkspaceFollowMode = 'single-generation'): WorkspaceFactsHandle {
    // An already-aborted caller never gets a live subscription: Node does not
    // fire a late abort listener, so opening the handle would subscribe for a
    // generation nobody can consume.
    signal?.throwIfAborted()
    // Direct owns ONE in-process registry, not a reconnecting transport: both
    // modes are the SAME registry observation. A registry that unmounts ends
    // the generation in either mode; there is no carrier to recover.
    void mode
    return new DirectWorkspaceFactsHandle(this.ctx, signal)
  }

  openInspector(sessionId: string, onInvalidated: (reason: InspectorInvalidation) => void): SessionInspectorSource {
    // An omitted capability (a fixture/composition without the injected Direct
    // read owners) is a truthful unavailable source, never a second ctx read.
    const reads = this.inspectorReads ?? {}
    return new DirectInspectorSource(this.ctx, reads, sessionId, onInvalidated)
  }
}
