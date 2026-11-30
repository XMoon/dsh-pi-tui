/**
 * Client-root Session Browser status view.
 *
 * This is a narrow, read-only projection of facts the Client really observes:
 * official Session membership, the current Connection generation, real running
 * observations and the committed current Session. It exists because a Browser
 * opened after a completion cannot recover a running predecessor from history.
 * It is NOT a Host truth store, an answerability gate or a second Session owner:
 * it keeps only running positives, their predecessors for an edge, and a
 * Client-local unread bit for main Sessions that really ran and then idled.
 *
 * Every callback commits all related facts before notifying subscribers. Getters
 * synchronously re-check generation and committed current so a publication can
 * never expose an old positive across a notification boundary.
 * @module @xmoon76/dsh-pi-tui/runtime/session-browser-status
 */

/** The main/child identity a real list item or official event proves. */
export interface SessionBrowserStatusIdentity {
  readonly sessionId: string
  readonly main: boolean
}

/** The official list subset consumed by the root view. */
export interface SessionBrowserStatusListSnapshot {
  readonly ready: boolean
  readonly ids: readonly string[]
  /** Main membership of an actually listed id; never a synthetic byId row. */
  isMain(sessionId: string): boolean
  /** Running of an actually listed row; `undefined` for a synthetic/absent row. */
  runningOf(sessionId: string): boolean | undefined
}

export interface SessionBrowserStatusListSource {
  getSnapshot(): SessionBrowserStatusListSnapshot
  subscribe(listener: () => void): () => void
}

export interface SessionBrowserStatusGenerationSource {
  getSnapshot(): unknown
  subscribe(listener: () => void): () => void
}

export interface SessionBrowserStatusEventSource {
  /** Official status. The optional identity is supplied by adapters whose event
   *  payload carries the live Session (Direct); Remote uses list membership. */
  onStatus(listener: (sessionId: string, running: boolean, identity?: SessionBrowserStatusIdentity) => void): () => void
  /** Official live addition; an optional running value is an initial live fact,
   *  never a running→idle edge. */
  onAdded?(listener: (identity: SessionBrowserStatusIdentity, running?: boolean) => void): () => void
  /** Official removal of an exact Session identity. */
  onRemoved?(listener: (sessionId: string) => void): () => void
  /** A live Agent/identity ended without removing the durable Session row. */
  onRevoked?(listener: (sessionId: string) => void): () => void
}

export interface SessionBrowserStatusCurrentBinding {
  getSessionId(): string | undefined
  subscribe(listener: () => void): () => void
}

export interface SessionBrowserStatusSource {
  /** Omitted by backends that only observe live events (Direct). */
  readonly list?: SessionBrowserStatusListSource
  /** Omitted by backends with no reconnecting transport generation (Direct). */
  readonly generation?: SessionBrowserStatusGenerationSource
  /** The domain's first generation; only it may prove the initial list baseline. */
  readonly initialGeneration?: unknown
  readonly events: SessionBrowserStatusEventSource
}

interface StatusRow {
  main: boolean
  running: boolean | undefined
  completionUnread: boolean
  /** Whether the current generation's official source admitted this id. A
   *  preserved unread row without this proof cannot accept a status event. */
  authorized: boolean
}

/** One observable root fact for one authorized Session id. */
export interface SessionBrowserStatusRow {
  readonly sessionId: string
  readonly main: boolean
  /** Proven current-generation running; `undefined` is unknown/idle-unproven. */
  readonly running: boolean | undefined
  readonly completionUnread: boolean
}

export interface SessionBrowserStatusSnapshot {
  readonly revision: number
  readonly currentSessionId: string | undefined
  readonly rows: ReadonlyMap<string, SessionBrowserStatusRow>
}

/** Read the official client-safe `subagentCatalog` shape. `undefined` means the
 *  catalog is not proven; an empty array means a proven empty direct catalog.
 *  External rows never name a local child Session and are excluded. */
export function provenDirectChildIds(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const ids = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined
    const id = (entry as { readonly id?: unknown }).id
    const mode = (entry as { readonly mode?: unknown }).mode
    if (typeof id !== 'string' || id === '' || typeof mode !== 'string') return undefined
    if (mode === 'external') continue
    ids.add(id)
  }
  return [...ids]
}

/** Count only current-generation positives. A positive is publishable even when
 *  siblings are unknown; zero requires every legal direct child to be proven
 *  idle. */
export function provenRunningChildCount(
  childIds: readonly string[],
  runningOf: (sessionId: string) => boolean | undefined,
): number | undefined {
  let positive = 0
  let allKnown = true
  for (const childId of childIds) {
    const running = runningOf(childId)
    if (running === true) positive += 1
    else if (running !== false) allKnown = false
  }
  if (positive > 0) return positive
  return allKnown ? 0 : undefined
}

/** One committed current binding. The token fences an HMR revision detach. */
export interface SessionBrowserStatusCurrentLease {
  detach(): void
}

/**
 * The single root owner. `subscribe` happens BEFORE the initial snapshot read:
 * adapters register list/generation/status/current first, then call
 * `initialize()` to read the existing baseline.
 */
export class SessionBrowserStatusView {
  private readonly source: SessionBrowserStatusSource
  private readonly listeners = new Set<() => void>()
  private readonly offs: Array<() => void> = []
  private readonly rows = new Map<string, StatusRow>()
  private revision = 0
  private capturedGeneration: unknown
  private baselineProven = false
  private currentSessionId: string | undefined
  private currentLease: symbol | undefined
  private currentRead: (() => string | undefined) | undefined
  private pendingCurrentRead: (() => string | undefined) | undefined
  private currentBindingEver = false
  private disposed = false

  constructor(source: SessionBrowserStatusSource) {
    this.source = source
    this.capturedGeneration = source.generation?.getSnapshot()
    this.offs.push(source.generation?.subscribe(() => { this.synchronizeGeneration() }) ?? (() => {}))
    this.offs.push(source.list?.subscribe(() => { this.onListChanged() }) ?? (() => {}))
    this.offs.push(source.events.onStatus((sessionId, running, identity) => {
      this.onStatus(sessionId, running, identity)
    }))
    if (source.events.onAdded !== undefined) {
      this.offs.push(source.events.onAdded((identity, running) => { this.onAdded(identity, running) }))
    }
    if (source.events.onRemoved !== undefined) {
      this.offs.push(source.events.onRemoved((sessionId) => { this.onRemoved(sessionId) }))
    }
    if (source.events.onRevoked !== undefined) {
      this.offs.push(source.events.onRevoked((sessionId) => { this.onRevoked(sessionId) }))
    }
  }

  /** Read the baseline AFTER every source is subscribed. */
  initialize(): void {
    if (this.disposed) return
    this.onListChanged()
  }

  /** Direct has no authoritative list stream. A real Browser roster read may
   *  prune a Client-local unread whose Session is no longer officially listed.
   *  Remote keeps its explicit `api-session/removed` authority and ignores this. */
  acceptRoster(rows: readonly { readonly id: string }[]): void {
    if (this.disposed || this.source.generation !== undefined || !this.generationActive()) return
    const ids = new Set(rows.map(row => row.id))
    let changed = false
    for (const id of [...this.rows.keys()]) {
      if (ids.has(id)) continue
      this.rows.delete(id)
      changed = true
    }
    if (changed) this.changed()
  }

  /** Borrow the one committed-Session owner's live getter and invalidation. */
  bindCurrent(binding: SessionBrowserStatusCurrentBinding): SessionBrowserStatusCurrentLease {
    const token = Symbol('session-browser-status-current')
    const firstBinding = !this.currentBindingEver
    this.currentBindingEver = true
    const off = binding.subscribe(() => {
      if (this.currentLease !== token) return
      if (this.pendingCurrentRead !== undefined) {
        this.currentRead = this.pendingCurrentRead
        this.pendingCurrentRead = undefined
      }
      this.onCurrentChanged()
    })
    this.currentLease = token
    this.offs.push(off)
    // A process-first binding may adopt an already committed Session. During an
    // HMR replacement the new runner is tentative: keep the last committed id
    // until its real commit/sessionless invalidation arrives.
    if (firstBinding) {
      this.currentRead = binding.getSessionId
      this.onCurrentChanged()
    } else {
      this.pendingCurrentRead = binding.getSessionId
    }
    return {
      detach: (): void => {
        if (this.currentLease !== token) return
        this.currentLease = undefined
        this.pendingCurrentRead = undefined
        this.currentRead = () => this.currentSessionId
        const index = this.offs.indexOf(off)
        if (index >= 0) this.offs.splice(index, 1)
        off()
      },
    }
  }

  subscribe(listener: () => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return (): void => { this.listeners.delete(listener) }
  }

  /** Proven running of an exact authorized id; unknown is never `false`. */
  runningOf(sessionId: string): boolean | undefined {
    this.synchronize()
    return this.rows.get(sessionId)?.running
  }

  isAuthorized(sessionId: string): boolean {
    this.synchronize()
    return this.rows.get(sessionId)?.authorized === true
  }

  isMain(sessionId: string): boolean {
    this.synchronize()
    return this.rows.get(sessionId)?.main === true
  }

  getSnapshot(): SessionBrowserStatusSnapshot {
    this.synchronize()
    const rows = new Map<string, SessionBrowserStatusRow>()
    for (const [sessionId, row] of this.rows) {
      rows.set(sessionId, {
        sessionId,
        main: row.main,
        running: row.running,
        completionUnread: row.completionUnread && row.main && sessionId !== this.currentSessionId,
      })
    }
    return { revision: this.revision, currentSessionId: this.currentSessionId, rows }
  }

  dispose(): void {
    if (this.disposed) return
    // Commit teardown BEFORE releasing source callbacks: a synchronous callback
    // cannot republish data into a disposed root.
    this.disposed = true
    for (const off of this.offs.splice(0)) off()
    this.rows.clear()
    this.listeners.clear()
    this.currentRead = undefined
    this.pendingCurrentRead = undefined
    this.currentLease = undefined
  }

  private emit(): void {
    if (this.disposed) return
    for (const listener of [...this.listeners]) listener()
  }

  private changed(): void {
    this.revision += 1
    this.emit()
  }

  private synchronize(): void {
    if (this.disposed) return
    this.synchronizeGeneration()
    this.synchronizeCurrent()
  }

  private generationActive(): boolean {
    return this.source.generation === undefined || this.capturedGeneration !== undefined
  }

  private synchronizeGeneration(): void {
    if (this.source.generation === undefined || this.disposed) return
    const next = this.source.generation.getSnapshot()
    if (Object.is(next, this.capturedGeneration)) return
    this.capturedGeneration = next
    // A replaced generation revokes every old positive and relation proof. The
    // already-proved unread bit survives; a stale callback is inert because it
    // is measured against the new captured generation only.
    const provedUnread = [...this.rows]
      .filter(([id, row]) => row.completionUnread && row.main && id !== this.currentSessionId)
      .map(([id]) => id)
    this.rows.clear()
    for (const id of provedUnread) {
      this.rows.set(id, { main: true, running: undefined, completionUnread: true, authorized: false })
    }
    this.baselineProven = false
    this.changed()
  }

  private synchronizeCurrent(emit = true): boolean {
    const next = this.currentRead?.()
    if (next === this.currentSessionId) return false
    this.currentSessionId = next
    if (next !== undefined) {
      const row = this.rows.get(next)
      if (row !== undefined && row.completionUnread) row.completionUnread = false
    }
    if (emit) this.changed()
    return true
  }

  private onCurrentChanged(): void {
    if (this.disposed) return
    this.synchronizeCurrent()
  }

  private initialBaselineAllowed(): boolean {
    if (this.source.generation === undefined || this.source.initialGeneration === undefined) return false
    return Object.is(this.capturedGeneration, this.source.initialGeneration)
  }

  private onListChanged(): void {
    if (this.disposed) return
    this.synchronizeGeneration()
    if (!this.generationActive()) return
    const list = this.source.list
    if (list === undefined) return
    const snapshot = list.getSnapshot()
    if (!snapshot.ready) return
    const initial = !this.baselineProven && this.initialBaselineAllowed()
    let changed = false
    const ids = new Set(snapshot.ids)
    if (initial) this.baselineProven = true
    for (const id of snapshot.ids) {
      const main = snapshot.isMain(id)
      const row = this.rows.get(id)
      if (row === undefined) {
        this.rows.set(id, {
          main,
          running: initial ? snapshot.runningOf(id) : undefined,
          completionUnread: false,
          authorized: true,
        })
        changed = true
        continue
      }
      if (row.main !== main) {
        row.main = main
        changed = true
      }
      if (!row.authorized) {
        row.authorized = true
        changed = true
      }
      // A later official list refresh never manufactures a running→idle edge.
      // Status events own their own predecessor.
    }
    if (this.baselineProven) {
      for (const id of [...this.rows.keys()]) {
        if (ids.has(id)) continue
        const row = this.rows.get(id)!
        this.rows.delete(id)
        if (row.completionUnread) changed = true
      }
    }
    if (changed) this.changed()
  }

  private onAdded(identity: SessionBrowserStatusIdentity, running?: boolean): void {
    if (this.disposed) return
    this.synchronizeGeneration()
    if (!this.generationActive()) return
    const row = this.rows.get(identity.sessionId)
    if (row === undefined) {
      this.rows.set(identity.sessionId, {
        main: identity.main,
        running,
        completionUnread: false,
        authorized: true,
      })
      this.changed()
      return
    }
    const authorized = row.authorized
    row.authorized = true
    const unreadCleared = running === true && row.completionUnread
    if (row.main !== identity.main || (running !== undefined && row.running !== running) || !authorized || unreadCleared) {
      row.main = identity.main
      if (running !== undefined) row.running = running
      if (running === true) row.completionUnread = false
      this.changed()
    }
  }

  private onRemoved(sessionId: string): void {
    if (this.disposed) return
    this.synchronizeGeneration()
    if (!this.generationActive()) return
    const row = this.rows.get(sessionId)
    if (row === undefined) return
    this.rows.delete(sessionId)
    this.changed()
  }

  private onRevoked(sessionId: string): void {
    if (this.disposed) return
    this.synchronizeGeneration()
    if (!this.generationActive()) return
    const changed = this.synchronizeCurrent(false)
    const row = this.rows.get(sessionId)
    if (row === undefined) {
      if (changed) this.changed()
      return
    }
    if (row.running === false && row.main && row.completionUnread) {
      if (changed) this.changed()
      return
    }
    // Agent disposal is NOT durable Session removal. It revokes live running
    // proof (including a child positive) but preserves an already-proved unread.
    if (row.main && row.completionUnread) {
      row.running = false
      row.authorized = false
    } else {
      // Without unread there is no remaining proof worth retaining. Direct has
      // no authoritative list source that could later prune this row.
      this.rows.delete(sessionId)
    }
    this.changed()
  }

  private onStatus(sessionId: string, running: boolean, identity?: SessionBrowserStatusIdentity): void {
    if (this.disposed) return
    this.synchronizeGeneration()
    if (!this.generationActive()) return
    let changed = this.synchronizeCurrent(false)
    let row = this.rows.get(sessionId)
    if (row === undefined) {
      if (identity === undefined) {
        if (changed) this.changed()
        return
      }
      row = { main: identity.main, running: undefined, completionUnread: false, authorized: false }
      this.rows.set(sessionId, row)
      changed = true
    }
    if (identity !== undefined && (!row.authorized || row.main !== identity.main)) {
      row.main = identity.main
      row.authorized = true
      changed = true
    }
    if (!row.authorized) {
      if (changed) this.changed()
      return
    }
    if (row.running === running) {
      if (changed) this.changed()
      return
    }
    if (running) {
      row.running = true
      // A NEW true proves the current generation; an existing unread is cleared.
      row.completionUnread = false
    } else if (row.running === true) {
      row.running = false
      if (row.main && sessionId !== this.currentSessionId) row.completionUnread = true
    } else {
      row.running = false
    }
    this.changed()
  }
}
