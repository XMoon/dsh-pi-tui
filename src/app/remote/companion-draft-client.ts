/**
 * Main-Client `piTuiCompanionDraft` watcher: the ONE owner that subscribes to
 * the private non-persistent relay, validates each downlink frame, and applies
 * it to the live Composer draft through the explicit three-state admission.
 *
 * The subscription is single-flight across Connection generations: a newer
 * generation aborts the old watch and opens exactly one replacement after the
 * old handle has settled. A missing endpoint on an older Host stops this
 * generation quietly; a later generation automatically tries again.
 *
 * Remote compositions also pass the Client-root `RemoteLeaseSource`: the
 * watcher is then scoped to the exact (generation, leaseId) snapshot instead
 * of the Peer-wide legacy stream. A lease change aborts the old watch and only
 * subscribes the new lease AFTER the old handle settled; every frame apply and
 * ack dispatch/return re-verifies the exact captured lease.
 *
 * @module @xmoon76/dsh-pi-tui/app/remote/companion-draft-client
 */

import type { Diag } from '../../runtime/process/diagnostics.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { runDetached } from '../../runtime/process/tasks.ts'
import type { RemoteConnectionGeneration, RemoteConnectionGenerationSource } from '../../runtime/remote/session-reader-remote.ts'
import { parsePiTuiCompanionDraftFrame } from '../../runtime/remote/pi-tui-companion-draft-contract.ts'
import type { ActiveRemoteLease, RemoteLeaseSource } from '../../runtime/remote/remote-lease-source.ts'
import type {
  RemoteCompanionDraftAckOutcome,
  RemoteCompanionDraftCapability,
} from '../application-runtime.ts'

export interface CompanionDraftWatcherOptions {
  readonly capability: RemoteCompanionDraftCapability
  readonly generation: RemoteConnectionGenerationSource
  /**
   * Remote-only: the Client-root exact lease source. When present the watcher
   * uses the lease-aware `watchRemote`/`ackRemote` pair and is fenced on the
   * exact lease snapshot (never the shared Peer).
   */
  readonly leaseSource?: RemoteLeaseSource
  readonly currentSessionId: () => string | undefined
  readonly insertIntoLiveMainDraft: (text: string) => RemoteCompanionDraftAckOutcome
  readonly diag: Diag
  readonly signal?: AbortSignal
}

function errorCodeOf(error: unknown): string | undefined {
  try {
    if (typeof error !== 'object' || error === null) return undefined
    const code = (error as { readonly code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  } catch {
    return undefined
  }
}

function isUnavailableEndpoint(error: unknown): boolean {
  const code = errorCodeOf(error)
  return code === 'gateway/service-unavailable'
    || code === 'gateway/definition-unavailable'
    || code === 'gateway/method-unavailable'
}

/**
 * Start the main Client's watcher and return an idempotent disposer.
 */
export function startCompanionDraftWatcher(options: CompanionDraftWatcherOptions): () => void {
  const { capability, generation, leaseSource, currentSessionId, insertIntoLiveMainDraft, diag, signal } = options
  const leaseMode = leaseSource !== undefined
  let disposed = false
  let running = false
  let currentTarget: RemoteConnectionGeneration | ActiveRemoteLease | undefined
  let currentController: AbortController | undefined
  let unsubscribe: (() => void) | undefined

  const snapshot = (): RemoteConnectionGeneration | ActiveRemoteLease | undefined =>
    leaseMode ? leaseSource!.getSnapshot() : generation.getSnapshot()

  const isCapturedCurrent = (captured: RemoteConnectionGeneration | ActiveRemoteLease): boolean =>
    Object.is(snapshot(), captured)

  const consume = async (
    captured: RemoteConnectionGeneration | ActiveRemoteLease,
    controller: AbortController,
  ): Promise<void> => {
    let handle: ReturnType<RemoteCompanionDraftCapability['watch']> | undefined
    try {
      if (leaseMode) {
        const watchRemote = capability.watchRemote
        if (watchRemote === undefined) {
          diag.debug('companion draft watcher: the mounted capability has no lease-aware watch')
          return
        }
        handle = watchRemote.call(capability, (captured as ActiveRemoteLease).leaseId, controller.signal)
      } else {
        handle = capability.watch(controller.signal)
      }
      for await (const raw of handle) {
        if (controller.signal.aborted || !isCapturedCurrent(captured)) return
        const delivery = parsePiTuiCompanionDraftFrame(raw)
        if (delivery === undefined) {
          diag.warn('companion draft watcher dropped an invalid frame')
          continue
        }
        if (delivery.expiresAt <= Date.now()) {
          diag.debug('companion draft watcher skipped an expired delivery')
          continue
        }
        // Verify the exact captured lease BEFORE applying a frame.
        if (controller.signal.aborted || !isCapturedCurrent(captured)) return
        const outcome: RemoteCompanionDraftAckOutcome = currentSessionId() !== delivery.targetSessionId
          ? 'refused-not-viewing'
          : insertIntoLiveMainDraft(delivery.text)
        // ... and again before dispatching the ack (the insertion may have
        // synchronously changed Client state).
        if (controller.signal.aborted || !isCapturedCurrent(captured)) return
        let answer
        if (leaseMode) {
          const ackRemote = capability.ackRemote
          if (ackRemote === undefined) return
          answer = await ackRemote.call(
            capability,
            (captured as ActiveRemoteLease).leaseId,
            delivery.requestId,
            outcome,
            controller.signal,
          )
        } else {
          answer = await capability.ack(delivery.requestId, outcome, controller.signal)
        }
        // ... and after the ack returned: a lease lost during the await ends
        // this watch without delivering another frame.
        if (controller.signal.aborted || !isCapturedCurrent(captured)) return
        if (!answer.ok) {
          if (controller.signal.aborted) return
          if (isUnavailableEndpoint(answer.error)) return
          diag.warn('companion draft ack was not delivered', {
            error: safeErrorMessage(answer.error),
          })
        }
      }
      if (!controller.signal.aborted && isCapturedCurrent(captured)) {
        diag.warn('companion draft watcher ended unexpectedly')
      }
    } catch (error) {
      if (controller.signal.aborted) return
      if (isUnavailableEndpoint(error)) {
        diag.debug('companion draft watcher stopped on a Host without the endpoint')
        return
      }
      if (!isCapturedCurrent(captured)) return
      throw error
    } finally {
      handle?.dispose()
    }
  }

  const launch = (captured: RemoteConnectionGeneration | ActiveRemoteLease): void => {
    running = true
    currentTarget = captured
    const controller = new AbortController()
    currentController = controller
    runDetached('companion draft watch', async () => {
      try {
        await consume(captured, controller)
      } finally {
        if (currentController === controller) {
          currentController = undefined
          currentTarget = undefined
          running = false
        }
        if (!disposed) {
          const latest = snapshot()
          if (latest !== undefined && !Object.is(latest, captured)) pump()
        }
      }
    }, { diag, sessionId: currentSessionId })
  }

  const pump = (): void => {
    if (disposed) return
    const next = snapshot()
    if (running) {
      if (next === undefined || !Object.is(next, currentTarget)) currentController?.abort()
      return
    }
    if (next === undefined) return
    launch(next)
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    unsubscribe?.()
    unsubscribe = undefined
    signal?.removeEventListener('abort', dispose)
    currentController?.abort()
    currentController = undefined
    currentTarget = undefined
  }

  if (signal?.aborted === true) {
    dispose()
    return dispose
  }
  signal?.addEventListener('abort', dispose, { once: true })
  if (leaseMode) {
    unsubscribe = leaseSource!.subscribe(() => { pump() })
  } else {
    unsubscribe = generation.subscribe(() => { pump() })
  }
  pump()
  return dispose
}
