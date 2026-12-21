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
 * @module @xmoon76/dsh-pi-tui/app/remote/companion-draft-client
 */

import type { Diag } from '../../runtime/process/diagnostics.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { runDetached } from '../../runtime/process/tasks.ts'
import type { RemoteConnectionGeneration, RemoteConnectionGenerationSource } from '../../runtime/remote/session-reader-remote.ts'
import { parsePiTuiCompanionDraftFrame } from '../../runtime/remote/pi-tui-companion-draft-contract.ts'
import type {
  RemoteCompanionDraftAckOutcome,
  RemoteCompanionDraftCapability,
} from '../application-runtime.ts'

export interface CompanionDraftWatcherOptions {
  readonly capability: RemoteCompanionDraftCapability
  readonly generation: RemoteConnectionGenerationSource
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
  const { capability, generation, currentSessionId, insertIntoLiveMainDraft, diag, signal } = options
  let disposed = false
  let running = false
  let currentGeneration: RemoteConnectionGeneration | undefined
  let currentController: AbortController | undefined
  let unsubscribe: (() => void) | undefined

  const consume = async (
    captured: RemoteConnectionGeneration,
    controller: AbortController,
  ): Promise<void> => {
    let handle: ReturnType<RemoteCompanionDraftCapability['watch']> | undefined
    try {
      handle = capability.watch(controller.signal)
      for await (const raw of handle) {
        if (controller.signal.aborted || !Object.is(captured, generation.getSnapshot())) return
        const delivery = parsePiTuiCompanionDraftFrame(raw)
        if (delivery === undefined) {
          diag.warn('companion draft watcher dropped an invalid frame')
          continue
        }
        if (delivery.expiresAt <= Date.now()) {
          diag.debug('companion draft watcher skipped an expired delivery')
          continue
        }
        const outcome: RemoteCompanionDraftAckOutcome = currentSessionId() !== delivery.targetSessionId
          ? 'refused-not-viewing'
          : insertIntoLiveMainDraft(delivery.text)
        if (controller.signal.aborted || !Object.is(captured, generation.getSnapshot())) return
        const answer = await capability.ack(delivery.requestId, outcome, controller.signal)
        if (!answer.ok) {
          if (controller.signal.aborted) return
          if (isUnavailableEndpoint(answer.error)) return
          diag.warn('companion draft ack was not delivered', {
            error: safeErrorMessage(answer.error),
          })
        }
      }
      if (!controller.signal.aborted && Object.is(captured, generation.getSnapshot())) {
        diag.warn('companion draft watcher ended unexpectedly')
      }
    } catch (error) {
      if (controller.signal.aborted) return
      if (isUnavailableEndpoint(error)) {
        diag.debug('companion draft watcher stopped on a Host without the endpoint')
        return
      }
      if (!Object.is(captured, generation.getSnapshot())) return
      throw error
    } finally {
      handle?.dispose()
    }
  }

  const launch = (captured: RemoteConnectionGeneration): void => {
    running = true
    currentGeneration = captured
    const controller = new AbortController()
    currentController = controller
    runDetached('companion draft watch', async () => {
      try {
        await consume(captured, controller)
      } finally {
        if (currentController === controller) {
          currentController = undefined
          currentGeneration = undefined
          running = false
        }
        if (!disposed) {
          const latest = generation.getSnapshot()
          if (latest !== undefined && !Object.is(latest, captured)) pump()
        }
      }
    }, { diag, sessionId: currentSessionId })
  }

  const pump = (): void => {
    if (disposed) return
    const next = generation.getSnapshot()
    if (running) {
      if (next === undefined || !Object.is(next, currentGeneration)) currentController?.abort()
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
    currentGeneration = undefined
  }

  if (signal?.aborted === true) {
    dispose()
    return dispose
  }
  signal?.addEventListener('abort', dispose, { once: true })
  unsubscribe = generation.subscribe(() => { pump() })
  pump()
  return dispose
}
