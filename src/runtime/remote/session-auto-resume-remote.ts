/**
 * Remote adapter for the optional official `sessionAutoResume` namespace.
 *
 * The Host service is the only authority. This adapter owns exactly the
 * current Connection generation's watch stream: a generation change or a
 * terminal stream end drops the previous view to `unavailable` immediately,
 * and `refresh()` re-probes once for an explicit command or a new generation.
 * No background retry timer, cached decision queue or Host fallback exists.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/session-auto-resume-remote
 */

import type {
  SessionAutoResumeDecision,
  SessionAutoResumePort,
  SessionAutoResumeSnapshot,
  SessionAutoResumeView,
} from '../session-auto-resume-port.ts'
import type { RemoteConnectionGenerationSource } from './session-reader-remote.ts'
import type { RemoteResultLike } from './session-writer-remote.ts'

/** The official generated stream handle subset (dispose may be absent on a structural test double). */
export type RemoteSessionAutoResumeStream = AsyncIterable<SessionAutoResumeView> & {
  dispose?(): void
}

/** The narrow optional `remote.sessionAutoResume` namespace the Client may mount. */
export interface RemoteSessionAutoResumeNamespace {
  watch(signal?: AbortSignal): RemoteSessionAutoResumeStream
  decide(decision: SessionAutoResumeDecision): Promise<RemoteResultLike<void>>
}

interface ActiveWatch {
  readonly generation: unknown
  readonly abort: AbortController
  stream?: RemoteSessionAutoResumeStream
  readonly settled: Promise<SessionAutoResumeSnapshot>
  readonly resolveSettled: (snapshot: SessionAutoResumeSnapshot) => void
  receivedFirstFrame: boolean
}

const UNAVAILABLE: SessionAutoResumeSnapshot = { availability: 'unavailable' }

export class RemoteSessionAutoResumePort implements SessionAutoResumePort {
  private snapshot: SessionAutoResumeSnapshot = UNAVAILABLE
  private readonly listeners = new Set<() => void>()
  private activeWatch: ActiveWatch | undefined
  private readonly unsubscribeGeneration: (() => void) | undefined
  private disposed = false

  constructor(
    private readonly namespace: RemoteSessionAutoResumeNamespace | undefined,
    private readonly generation: RemoteConnectionGenerationSource,
  ) {
    if (namespace === undefined) {
      this.unsubscribeGeneration = undefined
      return
    }
    this.unsubscribeGeneration = generation.subscribe(() => {
      this.syncGeneration()
    })
    this.syncGeneration()
  }

  getSnapshot(): SessionAutoResumeSnapshot {
    return this.snapshot
  }

  subscribe(listener: () => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async refresh(signal?: AbortSignal): Promise<SessionAutoResumeSnapshot> {
    if (this.disposed || this.namespace === undefined) return this.snapshot
    if (signal?.aborted) return this.snapshot
    const current = this.generation.getSnapshot()
    if (current === undefined) {
      this.syncGeneration()
      return this.snapshot
    }
    let active = this.activeWatch
    if (active !== undefined && !Object.is(active.generation, current)) {
      this.syncGeneration()
      active = this.activeWatch
    }
    active ??= this.openWatch(current)
    if (active === undefined) return this.snapshot
    if (active.receivedFirstFrame) return this.snapshot
    return this.awaitActive(active, signal)
  }

  async decide(decision: SessionAutoResumeDecision): Promise<boolean> {
    const captured = this.generation.getSnapshot()
    if (this.disposed || this.namespace === undefined || captured === undefined
      || this.snapshot.availability !== 'available') return false
    const result = await this.namespace.decide(decision)
    return !this.disposed && Object.is(captured, this.generation.getSnapshot()) && result.ok
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const active = this.activeWatch
    this.activeWatch = undefined
    if (active !== undefined) {
      active.abort.abort()
      active.stream?.dispose?.()
    }
    this.snapshot = UNAVAILABLE
    active?.resolveSettled(this.snapshot)
    this.unsubscribeGeneration?.()
    this.listeners.clear()
  }

  /** Reconcile the one active watch with the current Connection generation. */
  private syncGeneration(): void {
    if (this.disposed || this.namespace === undefined) return
    const current = this.generation.getSnapshot()
    const active = this.activeWatch
    if (active !== undefined && current !== undefined && Object.is(active.generation, current)) return
    if (active !== undefined) {
      this.activeWatch = undefined
      active.abort.abort()
      active.stream?.dispose?.()
    }
    if (this.snapshot.availability !== 'unavailable') {
      this.snapshot = UNAVAILABLE
      this.notify()
    }
    active?.resolveSettled(this.snapshot)
    if (current !== undefined) this.openWatch(current)
  }

  private openWatch(capturedGeneration: unknown): ActiveWatch | undefined {
    if (this.disposed || this.namespace === undefined) return undefined
    const existing = this.activeWatch
    if (existing !== undefined && Object.is(existing.generation, capturedGeneration)) return existing
    const abort = new AbortController()
    let resolveSettled!: (snapshot: SessionAutoResumeSnapshot) => void
    const settled = new Promise<SessionAutoResumeSnapshot>((resolve) => {
      resolveSettled = resolve
    })
    const watch: ActiveWatch = {
      generation: capturedGeneration,
      abort,
      settled,
      resolveSettled,
      receivedFirstFrame: false,
    }
    this.activeWatch = watch
    let stream: RemoteSessionAutoResumeStream
    try {
      stream = this.namespace.watch(abort.signal)
    } catch {
      if (this.activeWatch === watch) this.activeWatch = undefined
      this.setUnavailable()
      watch.resolveSettled(this.snapshot)
      return watch
    }
    if (this.disposed || this.activeWatch !== watch || abort.signal.aborted) {
      stream.dispose?.()
      watch.resolveSettled(this.snapshot)
      return watch
    }
    watch.stream = stream
    void this.consume(watch, stream) // allowlist: consume contains every stream failure and never rejects
    return watch
  }

  private async consume(watch: ActiveWatch, stream: RemoteSessionAutoResumeStream): Promise<void> {
    try {
      for await (const view of stream) {
        if (this.disposed || this.activeWatch !== watch) break
        if (!Object.is(watch.generation, this.generation.getSnapshot())) break
        watch.receivedFirstFrame = true
        this.snapshot = { availability: 'available', view }
        watch.resolveSettled(this.snapshot)
        this.notify()
      }
    } catch {
      // A terminal stream failure (including a Host service that is not
      // registered) is normalized below to the actionable `unavailable`
      // snapshot. It is never retried on a timer.
    } finally {
      stream.dispose?.()
      if (this.activeWatch === watch) {
        this.activeWatch = undefined
        this.setUnavailable()
      }
      watch.resolveSettled(this.snapshot)
    }
  }

  private awaitActive(watch: ActiveWatch, signal?: AbortSignal): Promise<SessionAutoResumeSnapshot> {
    if (signal === undefined) return watch.settled
    if (signal.aborted) return Promise.resolve(this.snapshot)
    return new Promise<SessionAutoResumeSnapshot>((resolve) => {
      let done = false
      const finish = (snapshot: SessionAutoResumeSnapshot): void => {
        if (done) return
        done = true
        signal.removeEventListener('abort', onAbort)
        resolve(snapshot)
      }
      const onAbort = (): void => {
        finish(this.snapshot)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      watch.settled.then((snapshot) => {
        finish(snapshot)
      })
    })
  }

  private setUnavailable(): void {
    if (this.snapshot.availability === 'unavailable') return
    this.snapshot = UNAVAILABLE
    this.notify()
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }
}
