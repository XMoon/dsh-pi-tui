/**
 * The sessionless `/model` global-default write barrier (D2.3).
 *
 * The Direct catalog adapter intentionally allows overlapping default writes:
 * an OLDER write can still be settling — and re-asserting the newest committed
 * value through its fenced correction — after a NEWER one resolved. A fresh
 * create must therefore wait for EVERY in-flight write, not just the newest,
 * before it reads the persisted Host default for Agent activation.
 *
 * Each tracked promise is the caller's settlement promise, which (for Direct)
 * already includes its own fenced correction. The barrier owns no Host state,
 * performs no I/O, and is pure enough to unit-test directly.
 * @module @xmoon76/dsh-pi-tui/app/command/model-default-write-barrier
 */

/**
 * One waiter's bounded-wait expiry: the raw default write is still pending, so
 * the not-yet-dispatched create is refused instead of waiting forever. It is a
 * plain recoverable business refusal, never a lifetime cancellation: the
 * lifetime signal keeps its own rejection, and the barrier entry/intent is
 * NEVER removed or rewritten by this deadline.
 */
export class ModelDefaultWritePendingError extends Error {
  constructor() {
    super('Model default save is still pending — new session was not created; retry after it settles, resume an existing session, or exit.')
    this.name = 'ModelDefaultWritePendingError'
  }
}

/** Tracks every in-flight default write and lets a caller await them all. */
export class DefaultWriteBarrier {
  private readonly active = new Set<Promise<unknown>>()

  /** Track one write. The entry removes itself on settle, so no detached bare
   *  promise is left behind (the `.then` IS the tracked entry). */
  track(write: Promise<unknown>): void {
    let tracked!: Promise<unknown>
    tracked = write.catch(() => undefined).then(() => { this.active.delete(tracked) })
    this.active.add(tracked)
  }

  /** TRUE while ANY raw default write (and its fenced correction) is still
   *  unsettled. The Remote duplicate-apply admission reads this narrow fact;
   *  it is never an `unresolved` intent and never a second pending set. */
  get pending(): boolean {
    return this.active.size > 0
  }

  /** Number of currently in-flight writes (test/diagnostic read). */
  get size(): number {
    return this.active.size
  }

  /**
   * Await every currently in-flight write, looping while a newer one starts.
   * Aborts as soon as `signal` aborts, so a hung write can never block a caller
   * past its lifetime.
   *
   * `budgetMs` (optional, Remote-only production policy) is ONE total budget
   * for this whole call, not per awaited write: the loop never resets it when a
   * newer write appears. Expiry rejects with {@link ModelDefaultWritePendingError}
   * and leaves every raw write, barrier entry and intent untouched; the abort
   * signal stays authoritative when it resolves or races the deadline.
   */
  async wait(signal?: AbortSignal, budgetMs?: number): Promise<void> {
    const deadline = budgetMs === undefined ? undefined : performance.now() + budgetMs
    for (;;) {
      // Check the lifetime signal BEFORE the empty early-return too: an
      // already-aborted caller must never proceed into create admission.
      signal?.throwIfAborted()
      const snapshot = [...this.active]
      if (snapshot.length === 0) return
      const abort = signal === undefined ? undefined : abortRejection(signal)
      let timer: ReturnType<typeof setTimeout> | undefined
      let timeout: Promise<never> | undefined
      if (deadline !== undefined) {
        const remaining = deadline - performance.now()
        if (remaining <= 0) {
          abort?.dispose()
          // The lifetime/navigation currentness wins over a same-instant
          // deadline: a real abort is never reworded as a pending refusal.
          if (signal?.aborted === true) throw new Error('aborted while waiting for the model default write')
          throw new ModelDefaultWritePendingError()
        }
        timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new ModelDefaultWritePendingError()), remaining)
          timer.unref?.()
        })
      }
      try {
        const waits = [Promise.all(snapshot)]
        if (abort !== undefined) waits.push(abort.promise)
        if (timeout !== undefined) waits.push(timeout)
        await Promise.race(waits)
      } catch (error) {
        // A simultaneous abort/deadline race keeps the lifetime result: the
        // expiry is never allowed to reword a real abort as a pending refusal.
        if (signal?.aborted === true && error instanceof ModelDefaultWritePendingError) {
          throw new Error('aborted while waiting for the model default write')
        }
        throw error
      } finally {
        abort?.dispose()
        if (timer !== undefined) clearTimeout(timer)
      }
    }
  }
}

/** Reject as soon as the signal aborts; the listener is removed once the race
 *  settles so the helper can never reject unhandled after the write won. */
function abortRejection(signal: AbortSignal): { promise: Promise<never>; dispose: () => void } {
  let onAbort: (() => void) | undefined
  const promise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error('aborted while waiting for the model default write'))
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  return {
    promise,
    dispose: () => { if (onAbort !== undefined) signal.removeEventListener('abort', onAbort) },
  }
}
