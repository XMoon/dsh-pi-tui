/**
 * The Client-root read owner for the official registry-global archive/pin
 * facts and the official Workspace membership they are grouped under.
 *
 * There is exactly ONE process-lifetime observation per Client root. It opens
 * ONE official recovering Workspace follow over the existing
 * `SessionWorkspaceFactsPort` and folds its frames into the single in-memory
 * view the Session Browser borrows and every archive/write admission reads.
 * The official Workspace registry remains the ONE durable authority: this
 * owner writes nothing, keeps no second store and never reads the registry
 * file or a stale getter.
 *
 * Readiness is deliberately tri-state: the view is `ready` only after a
 * complete baseline/replace, and any lost or unprovable generation is
 * `unknown` — never an empty Workspace/archive set. `state:'unknown'` fails
 * every archive-dependent admission closed.
 *
 * Full contract: docs/architecture/host-client.md.
 * @module @xmoon76/dsh-pi-tui/app/session/workspace-archive-observation
 */

import type { Diag } from '../../runtime/process/diagnostics.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { runOwned } from '../../runtime/process/tasks.ts'
import type {
  SessionArchiveEligibility,
  SessionWorkspaceFact,
  SessionWorkspaceFactsPort,
  WorkspaceEnvironmentFact,
  WorkspaceFactsFrame,
  WorkspaceFactsHandle,
} from '../../runtime/session-workspace-facts-port.ts'

/** The archive posture of one Session id under the current proven view. */
export type WorkspaceArchiveState = SessionArchiveEligibility

/** The pin posture of one Session id under the current proven view. `unknown`
 *  is never "unpinned": no pin assertion and no pin action may be derived from
 *  a missing proof. */
export type WorkspacePinState = 'pinned' | 'unpinned' | 'unknown'

/** One complete accepted view. `revision` advances on every accepted change;
 *  `generation` advances only when a new baseline opens a new generation. */
export interface WorkspaceArchiveView {
  readonly items: readonly SessionWorkspaceFact[]
  /** The complete default-environment map of the accepted generation. */
  readonly environmentsById: ReadonlyMap<string, WorkspaceEnvironmentFact>
  /** The complete archive set of the accepted generation. */
  readonly archivedSessionIds: ReadonlySet<string>
  /** The complete pin set of the accepted generation, most recent first. */
  readonly pinnedSessionIds: readonly string[]
  readonly revision: number
  readonly generation: number
  readonly state: 'ready' | 'unknown'
}

export interface WorkspaceArchiveObservationOptions {
  /** The ONE read-authority port the observation follows. */
  readonly facts: SessionWorkspaceFactsPort
  /** The Client-root lifetime: abort ends the observation exactly once. */
  readonly signal: AbortSignal
  readonly diag: Diag
  /** Diagnostics context only (the live subject at settle time). */
  readonly sessionId?: () => string | undefined
}

const EMPTY_VIEW: WorkspaceArchiveView = {
  items: [],
  environmentsById: new Map<string, WorkspaceEnvironmentFact>(),
  archivedSessionIds: new Set<string>(),
  pinnedSessionIds: [],
  revision: 0,
  generation: 0,
  state: 'unknown',
}

/**
 * The ONE Client-root archive/membership observation. Its caller starts it
 * once (before the first guarded open) and disposes it with the Client root.
 */
export class WorkspaceArchiveObservation {
  private readonly facts: SessionWorkspaceFactsPort
  private readonly signal: AbortSignal
  private readonly diag: Diag
  private readonly sessionId: (() => string | undefined) | undefined
  private readonly listeners = new Set<(frame?: WorkspaceFactsFrame) => void>()
  /** Consumers that must not admit an open before the first proof settled. */
  private readyWaiters: Array<{ resolve(): void; onAbort(): void }> = []
  private view: WorkspaceArchiveView = EMPTY_VIEW
  private itemsById = new Map<string, SessionWorkspaceFact>()
  private environmentsById = new Map<string, WorkspaceEnvironmentFact>()
  private order: string[] = []
  private handle: WorkspaceFactsHandle | undefined
  private generationOff: (() => void) | undefined
  private generationObserved = false
  /** The transport/handle generation the accepted ready view was proven on.
   *  Direct has no transport generation; Remote must match the live one. */
  private acceptedTransportGeneration: unknown
  private started = false
  private terminal = false
  private failedGeneration: unknown
  private disposed = false

  constructor(options: WorkspaceArchiveObservationOptions) {
    this.facts = options.facts
    this.signal = options.signal
    this.diag = options.diag
    this.sessionId = options.sessionId
  }

  /** Open the ONE observation. Idempotent; a no-op after `dispose()`. */
  start(): void {
    if (this.started || this.disposed) return
    this.started = true
    // The ONLY recovery trigger for a terminal follow is the arrival of a
    // real Connection generation: a follow that cannot open on a disconnected
    // Client must still bind when one arrives. Direct has no generation face
    // and keeps its own registry-handle lifetime.
    if (!this.generationObserved && this.facts.observeConnectionGeneration !== undefined) {
      this.generationObserved = true
      this.generationOff = this.facts.observeConnectionGeneration(() => {
        if (this.disposed) return
        // The synchronous admission read must stop trusting the accepted view
        // the instant the transport generation changes; the recovering follow
        // then delivers the next baseline.
        if (!this.transportCurrent()) this.markUnknown()
        if (!this.terminal) return
        const live = this.facts.connectionGeneration?.()
        if (live === undefined) return
        if (this.failedGeneration !== undefined && Object.is(live, this.failedGeneration)) return
        this.open()
      })
    }
    this.open()
  }

  /**
   * Resolve after the first proof settles: a READY baseline, an invalidated
   * view, a terminal failure or disposal. A startup admission awaits this so a
   * synchronous Direct baseline is never raced by the first guarded open; an
   * unknown result is still actionable. The optional signal cancels the wait
   * and removes its waiter (a bounded startup admission must not leave one
   * registered past its own deadline).
   */
  whenReady(signal?: AbortSignal): Promise<void> {
    if (this.view.state === 'ready' || this.terminal || this.disposed || signal?.aborted === true) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      let onAbort = (): void => {}
      const settle = (): void => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      onAbort = (): void => {
        const at = this.readyWaiters.indexOf(waiter)
        if (at >= 0) this.readyWaiters.splice(at, 1)
        resolve()
      }
      const waiter = { resolve: settle, onAbort }
      this.readyWaiters.push(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** Whether the ONE follow is terminally unavailable (or disposed) right
   *  now: a caller waiting for a proof must stop waiting. A later Connection
   *  generation may reopen the SAME observation. */
  isTerminal(): boolean {
    return this.terminal || this.disposed
  }

  /** The current accepted view. Callers must treat `state:'unknown'` as
   *  "not proven" and never as an empty Workspace/archive universe. */
  snapshot(): WorkspaceArchiveView {
    if (this.view.state !== 'ready' || this.transportCurrent()) return this.view
    // A ready view proven on a replaced transport is not the current proof.
    return { ...EMPTY_VIEW, revision: this.view.revision, generation: this.view.generation }
  }

  /** Coalesced change notification; the owner publishes on its own frame.
   *  The optional `frame` is the exact frame this notification accepted (only
   *  after its provenance was proved current); a `markUnknown` invalidation
   *  delivers no frame, so no consumer may read a missing id as a deletion. */
  subscribe(listener: (frame?: WorkspaceFactsFrame) => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    let active = true
    return (): void => {
      if (!active) return
      active = false
      this.listeners.delete(listener)
    }
  }

  /** The archive posture of one Session id under the LAST accepted view. */
  archiveState(sessionId: string): WorkspaceArchiveState {
    if (this.disposed || this.view.state !== 'ready' || !this.transportCurrent()) return 'unknown'
    return this.view.archivedSessionIds.has(sessionId) ? 'archived' : 'current'
  }

  /** The pin posture of one Session id under the LAST accepted view. The
   *  registry-global pin set is part of the SAME proven snapshot, so a ready
   *  view proves either membership or absence; an unproven/replaced generation
   *  proves neither. */
  pinState(sessionId: string): WorkspacePinState {
    if (this.disposed || this.view.state !== 'ready' || !this.transportCurrent()) return 'unknown'
    return this.view.pinnedSessionIds.includes(sessionId) ? 'pinned' : 'unpinned'
  }

  /** Whether the accepted ready view still belongs to the live transport.
   *  Direct has no transport generation and keeps its registry-handle proof. */
  private transportCurrent(): boolean {
    if (this.facts.connectionGeneration === undefined) return true
    const live = this.facts.connectionGeneration()
    return live !== undefined && Object.is(live, this.acceptedTransportGeneration)
  }

  revision(): number {
    return this.view.revision
  }

  /** The observation's own accepted-baseline generation counter. */
  currentGeneration(): number {
    return this.view.generation
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.generationOff?.()
    this.generationOff = undefined
    this.listeners.clear()
    this.resolveReadyWaiters()
    this.disposeHandle()
  }

  private open(): void {
    if (this.disposed || this.handle !== undefined) return
    let handle: WorkspaceFactsHandle
    try {
      handle = this.facts.followWorkspaces(this.signal, 'recovering')
    } catch (error) {
      // A disconnected Client has no followable generation yet: the view stays
      // unknown and the generation callback above is the ONE rebind trigger.
      this.diag.warn('workspace archive observation unavailable', { error: safeErrorMessage(error) })
      this.failedGeneration = undefined
      this.terminal = true
      this.markUnknown()
      return
    }
    this.terminal = false
    this.failedGeneration = undefined
    this.handle = handle
    const ownsHandle = (): boolean => !this.disposed && this.handle === handle
    const settleTerminal = (): void => {
      if (!ownsHandle()) return
      // Commit the attempt identity BEFORE publishing unknown: the rebind
      // decision must never read a disposed handle's identity.
      this.failedGeneration = handle.attemptedGeneration?.()
      this.terminal = true
      this.disposeHandle()
      this.markUnknown()
      this.rebindAfterTerminal()
    }
    runOwned('workspace archive observation', async () => {
      for await (const frame of handle) {
        if (this.disposed || !ownsHandle()) return
        this.apply(frame)
      }
    }, {
      diag: this.diag,
      ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
      isCancellation: () => this.disposed || this.signal.aborted,
      onResult: settleTerminal,
      onError: settleTerminal,
    })
  }

  /** One terminal follow may rebind exactly once, and only when a DEFINED live
   *  generation different from the failed attempt exists. An unknown identity
   *  never guesses. */
  private rebindAfterTerminal(): void {
    if (this.disposed || this.handle !== undefined) return
    const live = this.facts.connectionGeneration?.()
    if (live === undefined) return
    if (this.failedGeneration !== undefined && Object.is(this.failedGeneration, live)) return
    this.open()
  }

  private disposeHandle(): void {
    const handle = this.handle
    this.handle = undefined
    handle?.dispose()
  }

  /**
   * Admit ONE frame against the transport generation that produced it. The
   * producer stamps the generation at the yield; a frame consumed after a
   * replacement must never restore the old archive/membership proof (or
   * relabel it with the new generation). A Direct port has no transport face:
   * its registered handle lifetime is the proof.
   */
  private frameProvenanceCurrent(frame: WorkspaceFactsFrame): boolean {
    // An invalidation carries no membership/archive fact: it must always be
    // applied so a lost generation is never silently kept.
    if (frame.type === 'invalidated') return true
    if (this.facts.connectionGeneration === undefined) return true
    const live = this.facts.connectionGeneration()
    return live !== undefined
      && frame.transportGeneration !== undefined
      && Object.is(frame.transportGeneration, live)
  }

  private apply(frame: WorkspaceFactsFrame): void {
    if (!this.frameProvenanceCurrent(frame)) return
    switch (frame.type) {
      case 'baseline':
      case 'replace': {
        this.itemsById = new Map()
        this.environmentsById = new Map()
        this.order = []
        for (const item of frame.items) {
          if (!this.itemsById.has(item.workspaceId)) this.order.push(item.workspaceId)
          this.itemsById.set(item.workspaceId, item)
        }
        for (const environment of frame.environments ?? []) {
          this.environmentsById.set(environment.environmentId, environment)
        }
        // Bind the accepted view to the generation THIS frame was produced by
        // (captured at the producer's yield, never re-read here). A later
        // replacement invalidates this proof synchronously.
        this.acceptedTransportGeneration = frame.transportGeneration
        this.view = {
          items: this.itemsOf(),
          environmentsById: new Map(this.environmentsById),
          archivedSessionIds: new Set(frame.archivedSessionIds),
          pinnedSessionIds: frame.pinnedSessionIds,
          revision: this.view.revision + 1,
          // A baseline opens a NEW proven generation; a replace supersedes the
          // current generation's state without relabelling it.
          generation: frame.type === 'baseline' ? this.view.generation + 1 : this.view.generation,
          state: 'ready',
        }
        break
      }
      case 'upsert': {
        const workspaceId = frame.workspace.workspaceId
        if (!this.itemsById.has(workspaceId)) this.order.push(workspaceId)
        this.itemsById.set(workspaceId, frame.workspace)
        this.view = { ...this.view, items: this.itemsOf(), revision: this.view.revision + 1 }
        break
      }
      case 'environment': {
        this.environmentsById.set(frame.environment.environmentId, frame.environment)
        this.view = {
          ...this.view,
          environmentsById: new Map(this.environmentsById),
          revision: this.view.revision + 1,
        }
        break
      }
      case 'environmentRemoved': {
        this.environmentsById.delete(frame.environmentId)
        this.view = {
          ...this.view,
          environmentsById: new Map(this.environmentsById),
          revision: this.view.revision + 1,
        }
        break
      }
      case 'remove': {
        this.itemsById.delete(frame.workspaceId)
        this.order = this.order.filter(id => id !== frame.workspaceId)
        this.view = { ...this.view, items: this.itemsOf(), revision: this.view.revision + 1 }
        break
      }
      case 'order': {
        const known = frame.workspaceIds.filter(id => this.itemsById.has(id))
        const listed = new Set(known)
        this.order = [...known, ...this.order.filter(id => !listed.has(id))]
        this.view = { ...this.view, items: this.itemsOf(), revision: this.view.revision + 1 }
        break
      }
      case 'archived': {
        this.view = {
          ...this.view,
          archivedSessionIds: new Set(frame.archivedSessionIds),
          revision: this.view.revision + 1,
        }
        break
      }
      case 'pinned': {
        this.view = {
          ...this.view,
          pinnedSessionIds: frame.pinnedSessionIds,
          revision: this.view.revision + 1,
        }
        break
      }
      case 'invalidated': {
        // The current generation's membership is no longer proven: the
        // accepted items and sets are withdrawn, never repainted as empty
        // authoritative state. The SAME handle recovers from a fresh baseline.
        this.markUnknown(frame)
        return
      }
    }
    if (this.view.state === 'ready') this.resolveReadyWaiters()
    this.emit(frame)
  }

  private resolveReadyWaiters(): void {
    if (this.readyWaiters.length === 0) return
    const waiters = this.readyWaiters
    this.readyWaiters = []
    for (const waiter of waiters) waiter.resolve()
  }

  private itemsOf(): readonly SessionWorkspaceFact[] {
    return this.order.map(workspaceId => this.itemsById.get(workspaceId)!)
  }

  private markUnknown(frame?: WorkspaceFactsFrame): void {
    if (this.disposed) return
    this.itemsById = new Map()
    this.environmentsById = new Map()
    this.order = []
    this.view = {
      ...EMPTY_VIEW,
      revision: this.view.revision + 1,
      generation: this.view.generation,
    }
    // An unknown view is actionable truth (fail closed), never a reason to
    // leave a startup admission parked.
    this.resolveReadyWaiters()
    this.emit(frame)
  }

  private emit(frame?: WorkspaceFactsFrame): void {
    for (const listener of [...this.listeners]) listener(frame)
  }
}
