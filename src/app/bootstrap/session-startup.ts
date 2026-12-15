/**
 * The application composition root's session startup/resume/create
 * orchestration helpers.
 *
 * @module @xmoon76/dsh-pi-tui/app/bootstrap/session-startup
 */

import type { RemoteApplicationSources } from '../application-runtime.ts'
import type { SessionHandle } from '../../runtime/session-lifecycle-port.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import type { Diag } from '../../runtime/process/diagnostics.ts'

/** The preset roster's UX-only preflight read (never the create authority). */
export interface PresetRosterLike {
  resolve(id?: string): Promise<{ broken?: string }>
}

/** The proven-window memo entry for the Remote compaction working fold. */
export interface WorkingFoldEntry {
  generation: number
  sessionId: string
  transportToken: unknown
  fold: boolean
  /** The current TAIL turn boundary is proven: a complete window proves it at
   *  a hydrate/re-fold, and a durable `turn/start`/`turn/end` delivered
   *  CONTINUOUSLY by the live ingress proves it from then on. A truncated
   *  window alone does not. */
  proven: boolean
}

/** The narrow session-startup inputs (composition readbacks only). */
export interface SessionStartupDeps {
  readonly pendingPresetId: () => string | undefined
  readonly launchPresetId: () => string | undefined
  readonly resolvePresetRoster: () => PresetRosterLike | undefined
  readonly warn: (message: string) => void
  readonly diag: Diag
  readonly currentSessionId: () => string | undefined
  readonly sessionPresetProjectionOf: (sessionId: string) => string | undefined
  readonly sessionBlankOf: (sessionId: string) => boolean | undefined
  readonly generation: () => number
  /** The Remote presentation sources. */
  readonly remoteSources: RemoteApplicationSources
}

/** The session startup/resume/create composition helpers. */
export interface SessionStartupHelpers {
  /** Resolve the launch preset intent with an optional UX-only preflight notice. */
  launchComposition(): Promise<{ composition: { agentPreset?: string }; failure?: string }>
  /** The preset the live session runs on, when the deployment composes one. */
  currentPreset(): string | undefined
  /** The Host turn-boundary authority's blank state for the live Session. */
  sessionBlank(): boolean | undefined
  /** The compaction settle's log-end working read. */
  currentWorkingFromLog(): boolean
  /**
   * Advance the Discardable Remote turn-working fold from ONE durable live turn
   * boundary (`turn/start`/`turn/end`; every other event is a no-op).
   */
  observeWorkingTurnBoundary(sessionId: string, event: { readonly type: string }): void
  /** Seed the Remote working-fold cache from a PROVEN cold hydrate. */
  seedWorkingFold(entry: WorkingFoldEntry): void
  /** Drop the proven-window memo (window replacement/reconnect). */
  invalidateWorkingFold(): void
}

/**
 * The launch preset intent forwarded to the official `session.create({agentPreset})`.
 */
export function launchIntentOf(presetId: string | undefined): { agentPreset?: string } {
  return presetId === undefined ? {} : { agentPreset: presetId }
}

export function createSessionStartupHelpers(deps: SessionStartupDeps): SessionStartupHelpers {
  const {
    pendingPresetId,
    launchPresetId,
    resolvePresetRoster,
    warn,
    diag,
    currentSessionId,
    sessionPresetProjectionOf,
    sessionBlankOf,
    generation,
    remoteSources,
  } = deps

  const launchComposition = async (): Promise<{ composition: { agentPreset?: string }; failure?: string }> => {
    const presetId = pendingPresetId() ?? launchPresetId()
    const composition = launchIntentOf(presetId)
    if (presetId !== undefined) {
      const presets = resolvePresetRoster()
      let broken: string | undefined
      try {
        broken = presets === undefined ? undefined : (await presets.resolve(presetId)).broken
      } catch (error) {
        const message = safeErrorMessage(error)
        warn(`tui-runner: launch preset preflight failed: ${message}`)
        diag.warn('preset preflight failed', { preset: presetId, error: message })
      }
      if (broken !== undefined) {
        const failure = `preset "${presetId}" may be unavailable (${broken}); the Host will refuse or accept it at create time`
        warn(`tui-runner: launch preset preflight: ${failure}`)
        return { composition, failure }
      }
    }
    return { composition }
  }

  const currentPreset = (): string | undefined => {
    const sessionId = currentSessionId()
    if (sessionId === undefined) return undefined
    return sessionPresetProjectionOf(sessionId)
  }

  const sessionBlank = (): boolean | undefined => {
    const sessionId = currentSessionId()
    if (sessionId === undefined) return undefined
    return sessionBlankOf(sessionId)
  }

  let remoteWorkingFoldFor: WorkingFoldEntry | undefined

  const currentWorkingFromLog = (): boolean => {
    const sessionId = currentSessionId()
    if (sessionId === undefined) return false
    const cached = remoteWorkingFoldFor
    const cacheCurrent = cached !== undefined
      && cached.generation === generation()
      && cached.sessionId === sessionId
      && remoteSources.sessionFacts.isTransportTokenCurrent(sessionId, cached.transportToken)
    if (cacheCurrent && cached.proven) return cached.fold
    return remoteSources.sessionFacts.running(sessionId) ?? false
  }

  const observeWorkingTurnBoundary = (sessionId: string, event: { readonly type: string }): void => {
    if (event.type !== 'turn/start' && event.type !== 'turn/end') return
    if (currentSessionId() !== sessionId) return
    const ownerGeneration = generation()
    const cached = remoteWorkingFoldFor
    const cacheCurrent = cached !== undefined
      && cached.generation === ownerGeneration
      && cached.sessionId === sessionId
      && remoteSources.sessionFacts.isTransportTokenCurrent(sessionId, cached.transportToken)
    let transportToken: unknown
    if (cacheCurrent) {
      transportToken = cached.transportToken
    } else {
      transportToken = remoteSources.sessionFacts.captureTransportToken(sessionId)
      if (!remoteSources.sessionFacts.isTransportTokenCurrent(sessionId, transportToken)) return
    }
    remoteWorkingFoldFor = {
      generation: ownerGeneration,
      sessionId,
      transportToken,
      fold: event.type === 'turn/start',
      proven: true,
    }
  }

  return {
    launchComposition,
    currentPreset,
    sessionBlank,
    currentWorkingFromLog,
    observeWorkingTurnBoundary,
    seedWorkingFold: (entry) => { remoteWorkingFoldFor = entry },
    invalidateWorkingFold: () => { remoteWorkingFoldFor = undefined },
  }
}

/** The narrow inputs of the startup-resume pre-mount quiesce. */
export interface ResumeQuiesceDeps<Owner> {
  readonly publishResumedOwner: (
    handle: SessionHandle | undefined,
    preMountQuiesce: (owner: Owner) => Promise<unknown> | undefined,
  ) => Promise<unknown> | undefined
  readonly showPreparingStage: () => void
  readonly whenIdleOrAbort: (owner: Owner, signal: AbortSignal) => Promise<unknown>
  readonly signal: AbortSignal
}

export function quiesceResumedOwner<Owner>(
  handle: SessionHandle | undefined,
  deps: ResumeQuiesceDeps<Owner>,
): Promise<unknown> | undefined {
  return deps.publishResumedOwner(handle, (owner) => {
    deps.showPreparingStage()
    return deps.whenIdleOrAbort(owner, deps.signal)
  })
}
