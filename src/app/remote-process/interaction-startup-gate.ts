/**
 * The single official Loader startup gate for the Gateway interaction pump.
 *
 * This module is dependency-free so both the full surface Client and the
 * companion Subagent Client can hold the official Gateway's `loader.await()`
 * until the Session resolver and interaction listeners are installed.
 *
 * @module app/remote-process/interaction-startup-gate
 */

/** The single internal Loader builtin name of the interaction startup gate. */
export const INTERACTION_STARTUP_GATE = 'pi-tui-interaction-startup-gate'

/**
 * The ONE interaction startup gate entry: its async Loader plugin holds the
 * official Gateway's `loader.await()` until the official Session resolver and
 * the root interaction listeners exist. Settles once; a stop/failure rejects
 * the pending gate so the Gateway never starts after cancellation.
 */
export interface InteractionStartupGate {
  readonly plugin: () => Promise<void>
  readonly pending: boolean
  release(): void
  cancel(reason: unknown): void
}

export function createInteractionStartupGate(): InteractionStartupGate {
  let resolveBarrier: (() => void) | undefined
  let rejectBarrier: ((reason: unknown) => void) | undefined
  let state: 'pending' | 'released' | 'cancelled' = 'pending'
  const barrier = new Promise<void>((resolve, reject) => {
    resolveBarrier = resolve
    rejectBarrier = reject
  })
  return {
    plugin: async () => { await barrier },
    get pending(): boolean { return state === 'pending' },
    release(): void {
      if (state !== 'pending') return
      state = 'released'
      resolveBarrier?.()
    },
    cancel(reason: unknown): void {
      if (state !== 'pending') return
      state = 'cancelled'
      rejectBarrier?.(reason)
    },
  }
}

/** Production fail-closed preflight for the interaction startup gate.
 *
 * The Gateway's event pump must not start merely because the Session plugin
 * mounted: the official `typert.contexts` Agent resolver is the exact target
 * every forwarded request needs. A missing resolver is a startup failure, not
 * a later `next()` fallback that would irreversibly settle a Host request.
 */
export function assertInteractionStartupReady(
  gate: { readonly pending: boolean },
  agentResolver: unknown,
): void {
  if (!gate.pending) throw new Error('local client entry: the interaction startup gate failed before the transport install')
  if (agentResolver === undefined) throw new Error('local client entry: the official Session Agent resolver did not install')
}
