/**
 * The Client-root Remote lease owner: the ONE owner of the
 * `piTuiRemoteClient/open` lifecycle stream.
 *
 * Single-flight per authenticated Connection generation; the exact generation
 * object + the Host-generated lease id form an immutable `ActiveRemoteLease`
 * snapshot. A generation change or dispose cancels any in-flight open and the
 * live stream. An individual `ensureLease(signal)` caller's abort ends only
 * that caller's wait — never the shared open or sibling callers.
 *
 * A stream terminal/abort clears the snapshot but NEVER re-opens automatically:
 * after a same-generation logical cancel, only a real business acquisition or
 * an explicit presence submit calls `ensureLease` again. Each NEW
 * identity-verified generation is opened once automatically.
 *
 * @module @xmoon76/dsh-pi-tui/app/remote/remote-lease-owner
 */

import { randomUUID } from 'node:crypto'
import type { RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import type {
  RemoteConnectionGeneration,
  RemoteConnectionGenerationSource,
} from '../../runtime/remote/session-reader-remote.ts'
import {
  parsePiTuiRemoteLeaseId,
  type PiTuiRemoteClientNamespace,
} from '../../runtime/remote/pi-tui-remote-client-contract.ts'
import type {
  ActiveRemoteLease,
  RemoteLeaseSource,
} from '../../runtime/remote/remote-lease-source.ts'

export interface RemoteLeaseOwnerOptions {
  /** The mounted private `piTuiRemoteClient` namespace slice. */
  readonly capability: PiTuiRemoteClientNamespace
  /** The official Connection generation source. */
  readonly generation: RemoteConnectionGenerationSource
  /** Process-stable random client id sent on `open` (defaults to a uuid). */
  readonly clientId?: string
  readonly diag?: Diag
  /** Owner lifetime: aborting disposes the owner (same as dispose()). */
  readonly signal?: AbortSignal
}

/** The owning handle: the narrow source plus the root's disposal authority. */
export interface RemoteLeaseOwner extends RemoteLeaseSource {
  readonly clientId: string
  /** Cancel the current lease WITHOUT a generation change. No automatic
   *  re-open happens; only a later ensureLease call opens a new stream. */
  cancelLease(): void
  /** Cancel everything and never re-open (idempotent). */
  dispose(): void
}

interface InflightOpen {
  readonly generation: RemoteConnectionGeneration
  readonly controller: AbortController
  readonly stream: RemoteStreamHandle<string, never>
  promise: Promise<ActiveRemoteLease>
}

interface ActiveRun {
  readonly lease: ActiveRemoteLease
  readonly controller: AbortController
  readonly stream: RemoteStreamHandle<string, never>
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('remote lease source: the caller wait was aborted')
}

/** Wait for a shared promise but let THIS caller's signal stop only its wait. */
function waitWithOwnSignal(
  shared: Promise<ActiveRemoteLease>,
  signal: AbortSignal | undefined,
): Promise<ActiveRemoteLease> {
  if (signal === undefined) return shared
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise<ActiveRemoteLease>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(abortReason(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    shared.then(
      lease => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(lease)
      },
      error => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/** Create the ONE Client-root Remote lease owner over the mounted capability. */
export function createRemoteLeaseOwner(options: RemoteLeaseOwnerOptions): RemoteLeaseOwner {
  const { capability, generation, diag } = options
  const clientId = options.clientId ?? randomUUID()
  const listeners = new Set<() => void>()
  let snapshot: ActiveRemoteLease | undefined
  let inflight: InflightOpen | undefined
  let activeRun: ActiveRun | undefined
  let disposed = false

  const notify = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (error) {
        diag?.warn('remote lease listener failed', { error: safeErrorMessage(error) })
      }
    }
  }

  /** Invalidate the current snapshot and cancel any in-flight open. Commit
   *  ALL state changes and abort the old handles BEFORE notifying subscribers,
   *  so a listener that synchronously calls ensureLease()/dispose() can never
   *  have its new state clobbered by this invalidation's continuation. */
  const invalidate = (): void => {
    const previous = snapshot
    snapshot = undefined
    const pending = inflight
    inflight = undefined
    const run = activeRun
    activeRun = undefined
    if (pending !== undefined) {
      pending.controller.abort()
      pending.stream.dispose()
    }
    if (run !== undefined) {
      run.controller.abort()
      run.stream.dispose()
    }
    if (previous !== undefined) notify()
  }

  const consume = async (
    run: ActiveRun,
    iterator: AsyncIterator<string>,
  ): Promise<void> => {
    try {
      for (;;) {
        const next = await iterator.next()
        if (next.done === true) break
        // The lifecycle stream yields exactly one lease id and no heartbeat.
      }
    } catch (error) {
      if (!run.controller.signal.aborted && !disposed) {
        diag?.warn('remote lease stream ended with an error', { error: safeErrorMessage(error) })
      }
    } finally {
      run.stream.dispose()
      if (activeRun === run) activeRun = undefined
      if (snapshot === run.lease) {
        snapshot = undefined
        notify()
      }
    }
  }

  const startOpen = (gen: RemoteConnectionGeneration): Promise<ActiveRemoteLease> => {
    const controller = new AbortController()
    const stream = capability.open(clientId, controller.signal)
    const entry = { generation: gen, controller, stream } as InflightOpen
    const promise = (async (): Promise<ActiveRemoteLease> => {
      try {
        const iterator = stream[Symbol.asyncIterator]()
        const first = await iterator.next()
        if (first.done === true) {
          throw new Error('remote lease source: the lease stream ended before a lease id')
        }
        const leaseId = parsePiTuiRemoteLeaseId(first.value)
        if (disposed || controller.signal.aborted || !Object.is(generation.getSnapshot(), gen)) {
          stream.dispose()
          throw new Error('remote lease source: the lease open became stale')
        }
        const lease: ActiveRemoteLease = Object.freeze({ generation: gen, leaseId })
        const run: ActiveRun = { lease, controller, stream }
        // Commit ALL state BEFORE notifying subscribers: a listener may
        // synchronously cancelLease()/dispose(), and that must see the new
        // activeRun and clear it (never be overwritten by this continuation).
        snapshot = lease
        if (inflight === entry) inflight = undefined
        activeRun = run
        notify()
        // Only a still-current, non-disposed run starts consuming: a
        // synchronous cancel during notify already aborted/disposed this run.
        if (!disposed && activeRun === run) {
          void consume(run, iterator) // allowlist: lease stream consumer catches every rejection and settles its own state
        }
        return lease
      } catch (error) {
        stream.dispose()
        throw error
      } finally {
        if (inflight === entry) inflight = undefined
      }
    })()
    // The shared promise may outlive an aborted caller's wait: keep its
    // rejection observed without swallowing it for other callers.
    promise.catch(() => {})
    entry.promise = promise
    inflight = entry
    return promise
  }

  const ensureLease = (signal?: AbortSignal): Promise<ActiveRemoteLease> => {
    if (disposed) return Promise.reject(new Error('remote lease source: disposed'))
    if (signal?.aborted === true) return Promise.reject(abortReason(signal))
    const gen = generation.getSnapshot()
    if (gen === undefined) {
      return Promise.reject(new Error('remote lease source: no authenticated Connection generation'))
    }
    if (snapshot !== undefined && snapshot.generation === gen) {
      return Promise.resolve(snapshot)
    }
    const shared = inflight !== undefined && inflight.generation === gen
      ? inflight.promise
      : startOpen(gen)
    return waitWithOwnSignal(shared, signal)
  }

  let lastGeneration: RemoteConnectionGeneration | undefined = generation.getSnapshot()
  let unsubscribeGeneration: (() => void) | undefined

  const onGeneration = (): void => {
    const next = generation.getSnapshot()
    if (Object.is(next, lastGeneration)) return
    lastGeneration = next
    invalidate()
    if (disposed || next === undefined) return
    // Auto-open ONCE for the identity-verified new generation. Its failure is
    // logged, not retried in a loop: a later explicit ensureLease can retry.
    void ensureLease().catch(error => { // allowlist: generation auto-open logs its own failure; a failed open never rejects unhandled
      if (!disposed) diag?.debug('remote lease open after generation change failed', {
        error: safeErrorMessage(error),
      })
    })
  }

  unsubscribeGeneration = generation.subscribe(onGeneration)

  const cancelLease = (): void => { if (!disposed) invalidate() }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    unsubscribeGeneration?.()
    unsubscribeGeneration = undefined
    options.signal?.removeEventListener('abort', dispose)
    invalidate()
  }

  if (options.signal?.aborted === true) {
    dispose()
  } else {
    options.signal?.addEventListener('abort', dispose, { once: true })
    if (lastGeneration !== undefined && !disposed) {
      void ensureLease().catch(error => { // allowlist: generation auto-open logs its own failure; a failed open never rejects unhandled
        if (!disposed) diag?.debug('remote lease initial open failed', { error: safeErrorMessage(error) })
      })
    }
  }

  return {
    clientId,
    getSnapshot: () => snapshot,
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    ensureLease,
    cancelLease,
    dispose,
  }
}
