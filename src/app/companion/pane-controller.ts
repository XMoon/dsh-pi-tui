/**
 * Layer 2 companion-pane orchestration: single-flight host probing,
 * mode/width gating, per-target in-flight deduplication, ordered pane
 * placement, readonly-inspector slot replacement, and lock-free fullscreen
 * fallback. Lifecycle cancellation is kept strictly separate from business
 * fallback so `dispose()` never notifies or opens fullscreen.
 *
 * @module @xmoon76/dsh-pi-tui/app/companion/pane-controller
 */

import {
  probePaneHost,
  type ResolvedPaneHost,
} from '../../client/companion-pane/registry.ts'
import type { PaneHandle, PaneHostAdapter, PaneHostId } from '../../client/companion-pane/types.ts'
import type { TuiSettingsConfig } from '../../runtime/config-port.ts'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { cancellationError, isCancellation, runDetached } from '../../runtime/process/tasks.ts'
import type {
  CompanionPaneRetirement,
  CompanionOpenResult,
  CompanionOpenRouter,
  CompanionSlotClass,
  CompanionTargetSpec,
  PreparedCompanionSplit,
} from './open-router.ts'
import {
  COMPANION_SETTINGS_DEFAULTS,
  isPanelSplitEnabled,
  parseCompanionSettings,
  type CompanionHostSetting,
  type CompanionSettings,
} from './settings.ts'

export interface CompanionPaneControllerOptions {
  readonly adapters: readonly PaneHostAdapter[]
  readonly env: NodeJS.ProcessEnv
  readonly columns: () => number
  readonly tuiSettings?: TuiSettingsConfig
  /** Layer 3 (or tests) injects the companion argv; fewer than two entries falls back. */
  readonly buildArgv: (spec: CompanionTargetSpec) => readonly string[] | undefined
  readonly diag: Diag
  readonly notify?: (message: string, level: 'info' | 'warning' | 'error') => void
}

export interface CompanionPaneController extends CompanionOpenRouter {
  probeStatus(): CompanionProbeSnapshot
  subscribeProbeChange(listener: () => void): () => void
  evict(targetKey: string): void
  closePane(targetKey: string): Promise<void>
  retirePane(targetKey: string): CompanionPaneRetirement | undefined
  warmProbe(hostOverride?: CompanionHostSetting): Promise<ResolvedPaneHost | undefined>
  dispose(): void
}

export interface CompanionProbeSnapshot {
  readonly hostSetting: CompanionHostSetting
  readonly state: 'idle' | 'probing' | 'ready' | 'unavailable'
  readonly hostId?: PaneHostId
}

interface TrackedPane {
  readonly targetKey: string
  readonly slotClass: CompanionSlotClass
  readonly handle: PaneHandle
}

interface InFlightProbe {
  readonly host: CompanionHostSetting
  readonly epoch: number
  readonly controller: AbortController
  readonly promise: Promise<ResolvedPaneHost | undefined>
}

interface CachedProbe {
  readonly host: CompanionHostSetting
  readonly resolved: ResolvedPaneHost | undefined
}

type PaneFallbackReason = 'mode-fullscreen' | 'panel-disabled' | 'narrow' | 'no-host' | 'split-failed'

type PanePhaseOutcome =
  | { readonly result: CompanionOpenResult }
  | { readonly fallback: PaneFallbackReason }

const MAX_COMPANION_PROBE_RETRIES = 3

export function createCompanionPaneController(
  options: CompanionPaneControllerOptions,
): CompanionPaneController {
  const { adapters, env, columns, tuiSettings, buildArgv, diag, notify } = options

  let disposed = false
  const lifecycleAbort = new AbortController()
  let probedHostSetting: CompanionHostSetting | undefined
  let probeEpoch = 0
  let inFlightProbe: InFlightProbe | undefined
  let cachedProbe: CachedProbe | undefined
  const entries = new Map<string, TrackedPane>()
  const probeListeners = new Set<() => void>()
  const inFlightTargets = new Set<string>()
  let paneChain: Promise<unknown> = Promise.resolve()

  const clearInFlightProbe = (epoch: number): void => {
    if (inFlightProbe?.epoch === epoch) inFlightProbe = undefined
  }

  const notifyProbeListeners = (): void => {
    for (const listener of [...probeListeners]) {
      try {
        listener()
      } catch (error) {
        diag.warn('companion pane probe listener failed', { error: safeErrorMessage(error) })
      }
    }
  }

  const currentHostSetting = (): CompanionHostSetting => {
    try {
      return parseCompanionSettings(tuiSettings?.get()).host
    } catch {
      return COMPANION_SETTINGS_DEFAULTS.host
    }
  }

  const probeStatus = (): CompanionProbeSnapshot => {
    const hostSetting = currentHostSetting()
    if (disposed) return { hostSetting, state: 'unavailable' }
    if (inFlightProbe !== undefined) return { hostSetting: inFlightProbe.host, state: 'probing' }
    if (cachedProbe !== undefined && cachedProbe.host === hostSetting) {
      return cachedProbe.resolved !== undefined
        ? { hostSetting, state: 'ready', hostId: cachedProbe.resolved.adapter.id }
        : { hostSetting, state: 'unavailable' }
    }
    return { hostSetting, state: 'idle' }
  }

  const subscribeProbeChange = (listener: () => void): (() => void) => {
    probeListeners.add(listener)
    return () => { probeListeners.delete(listener) }
  }

  const evict = (targetKey: string): void => {
    entries.delete(targetKey)
  }

  const closePane = async (targetKey: string): Promise<void> => {
    const entry = entries.get(targetKey)
    if (entry === undefined) return
    entries.delete(targetKey)
    if (disposed) return
    const adapter = adapters.find(item => item.id === entry.handle.host)
    if (adapter === undefined) return
    try {
      await adapter.close(entry.handle)
    } catch (error) {
      diag.warn('companion pane close failed', {
        targetKey,
        host: entry.handle.host,
        error: safeErrorMessage(error),
      })
    }
  }

  const retirePane = (targetKey: string): CompanionPaneRetirement | undefined => {
    const entry = entries.get(targetKey)
    if (entry === undefined) return undefined
    entries.delete(targetKey)
    let closePromise: Promise<void> | undefined
    return {
      close: async () => {
        if (closePromise !== undefined) return await closePromise
        closePromise = (async () => {
          if (disposed) return
          const adapter = adapters.find(item => item.id === entry.handle.host)
          if (adapter === undefined) return
          try {
            await adapter.close(entry.handle)
          } catch (error) {
            diag.warn('companion pane close failed', {
              targetKey,
              host: entry.handle.host,
              error: safeErrorMessage(error),
            })
          }
        })()
        return await closePromise
      },
    }
  }

  const warmProbe = (hostOverride?: CompanionHostSetting): Promise<ResolvedPaneHost | undefined> => {
    if (disposed) return Promise.resolve(undefined)
    const targetHost = hostOverride ?? parseCompanionSettings(tuiSettings?.get()).host
    if (inFlightProbe !== undefined && inFlightProbe.host === targetHost) {
      return inFlightProbe.promise
    }
    if (inFlightProbe !== undefined) {
      inFlightProbe.controller.abort()
      inFlightProbe = undefined
    }
    probedHostSetting = targetHost
    probeEpoch += 1
    const epoch = probeEpoch
    if (cachedProbe?.host !== targetHost) cachedProbe = undefined

    const controller = new AbortController()
    const onLifecycleAbort = (): void => { controller.abort() }
    if (lifecycleAbort.signal.aborted) controller.abort()
    else lifecycleAbort.signal.addEventListener('abort', onLifecycleAbort, { once: true })

    const promise = (async (): Promise<ResolvedPaneHost | undefined> => {
      try {
        const resolved = await probePaneHost(adapters, env, targetHost, controller.signal)
        if (disposed || controller.signal.aborted || epoch !== probeEpoch) {
          if (epoch === probeEpoch) diag.debug('companion pane probe cancelled', { host: targetHost })
          return undefined
        }
        if (epoch === probeEpoch) cachedProbe = { host: targetHost, resolved }
        return resolved
      } catch (error) {
        if (epoch === probeEpoch) {
          if (isCancellation(error) || controller.signal.aborted) {
            diag.debug('companion pane probe cancelled', { host: targetHost })
          } else {
            diag.warn('companion pane probe failed', {
              host: targetHost,
              error: safeErrorMessage(error),
            })
          }
        }
        return undefined
      } finally {
        lifecycleAbort.signal.removeEventListener('abort', onLifecycleAbort)
        clearInFlightProbe(epoch)
        if (!disposed && epoch === probeEpoch) notifyProbeListeners()
      }
    })()
    inFlightProbe = { host: targetHost, epoch, controller, promise }
    notifyProbeListeners()
    return promise
  }

  const ensureProbed = async (host: CompanionHostSetting): Promise<ResolvedPaneHost | undefined> => {
    if (!disposed && cachedProbe !== undefined && cachedProbe.host === host && inFlightProbe === undefined) {
      return cachedProbe.resolved
    }
    return await warmProbe(host)
  }

  const canSplitRight = (panelId?: string): boolean => {
    if (disposed) return false
    const settings = parseCompanionSettings(tuiSettings?.get())
    if (settings.openMode === 'fullscreen') return false
    if (panelId !== undefined && !isPanelSplitEnabled(settings, panelId)) return false
    if (settings.host !== probedHostSetting) {
      runDetached('companion pane probe', () => warmProbe(settings.host), { diag })
      return false
    }
    if (
      inFlightProbe !== undefined
      || cachedProbe?.host !== settings.host
      || cachedProbe.resolved === undefined
    ) return false
    return settings.openMode === 'split'
      || (settings.openMode === 'auto' && columns() >= settings.minColumns)
  }

  const open = async (
    spec: CompanionTargetSpec,
    openOptions?: { readonly forceFullscreen?: boolean; readonly signal?: AbortSignal },
  ): Promise<CompanionOpenResult> => {
    if (disposed || lifecycleAbort.signal.aborted) {
      throw cancellationError('companion pane controller disposed')
    }
    const openSignal = openOptions?.signal
    const isOpenCancelled = (): boolean => openSignal?.aborted === true
    if (isOpenCancelled()) {
      throw cancellationError('companion pane open cancelled')
    }
    if (inFlightTargets.has(spec.targetKey)) return { kind: 'deduped-in-flight' }
    inFlightTargets.add(spec.targetKey)
    try {
      const initialSettings = parseCompanionSettings(tuiSettings?.get())
      if (openOptions?.forceFullscreen === true) {
        await spec.openFullscreen()
        return { kind: 'opened-fullscreen', reason: 'forced' }
      }
      if (initialSettings.openMode === 'fullscreen') {
        await spec.openFullscreen()
        return { kind: 'opened-fullscreen', reason: 'mode-fullscreen' }
      }
      if (!isPanelSplitEnabled(initialSettings, spec.panelId)) {
        await spec.openFullscreen()
        return { kind: 'opened-fullscreen', reason: 'panel-disabled' }
      }
      if (initialSettings.openMode === 'auto' && columns() < initialSettings.minColumns) {
        await spec.openFullscreen()
        return { kind: 'opened-fullscreen', reason: 'narrow' }
      }

      const panePhase = async (): Promise<PanePhaseOutcome> => {
        const operationSignal = openSignal === undefined
          ? lifecycleAbort.signal
          : AbortSignal.any([lifecycleAbort.signal, openSignal])
        const checkCancelled = (): void => {
          if (disposed || lifecycleAbort.signal.aborted) {
            throw cancellationError('companion pane controller disposed')
          }
          if (isOpenCancelled()) {
            throw cancellationError('companion pane open cancelled')
          }
        }
        const closeCancelledHandle = async (adapter: PaneHostAdapter, handle: PaneHandle): Promise<void> => {
          try {
            await adapter.close(handle)
          } catch (error) {
            diag.warn('companion pane cancelled-open cleanup failed', {
              host: adapter.id,
              error: safeErrorMessage(error),
            })
          }
        }
        checkCancelled()
        let liveSettings = parseCompanionSettings(tuiSettings?.get())
        let resolved: ResolvedPaneHost | undefined
        try {
          const probe = await (async (): Promise<
            | { readonly settings: CompanionSettings; readonly resolved: ResolvedPaneHost }
            | { readonly fallback: PaneFallbackReason }
          > => {
            for (let attempt = 0; ; attempt += 1) {
              checkCancelled()
              const settings = parseCompanionSettings(tuiSettings?.get())
              if (settings.openMode === 'fullscreen') return { fallback: 'mode-fullscreen' }
              if (!isPanelSplitEnabled(settings, spec.panelId)) return { fallback: 'panel-disabled' }
              if (settings.openMode === 'auto' && columns() < settings.minColumns) {
                return { fallback: 'narrow' }
              }
              const hostSetting = settings.host
              const probePromise = ensureProbed(hostSetting)
              const probeEpochAtRequest = probeEpoch
              let attemptResolved = await probePromise
              checkCancelled()
              const latest = parseCompanionSettings(tuiSettings?.get())
              if (latest.openMode === 'fullscreen') return { fallback: 'mode-fullscreen' }
              if (!isPanelSplitEnabled(latest, spec.panelId)) return { fallback: 'panel-disabled' }
              if (latest.openMode === 'auto' && columns() < latest.minColumns) {
                return { fallback: 'narrow' }
              }
              const hostChanged = latest.host !== hostSetting
              const probeSuperseded = probeEpoch !== probeEpochAtRequest
                || probedHostSetting !== hostSetting
                || inFlightProbe !== undefined
              if ((hostChanged || probeSuperseded) && attempt < MAX_COMPANION_PROBE_RETRIES) continue
              if (hostChanged || probeSuperseded) attemptResolved = undefined
              if (attemptResolved === undefined) {
                if (latest.openMode === 'split') {
                  notify?.('No supported companion pane host available — opening fullscreen.', 'info')
                }
                return { fallback: 'no-host' }
              }
              return { settings: latest, resolved: attemptResolved }
            }
          })()
          if ('fallback' in probe) return { fallback: probe.fallback }
          liveSettings = probe.settings
          resolved = probe.resolved
          const adapter = resolved.adapter

          for (const [key, entry] of entries) {
            if (entry.handle.host !== adapter.id) entries.delete(key)
          }

          const existing = entries.get(spec.targetKey)
          if (existing !== undefined) {
            const alive = await adapter.isAlive(existing.handle, operationSignal)
            checkCancelled()
            if (entries.get(spec.targetKey) === existing) {
              if (alive) {
                await adapter.focus(existing.handle, operationSignal)
                checkCancelled()
                if (entries.get(spec.targetKey) === existing) {
                  return {
                    result: {
                      kind: 'focused-existing',
                      host: existing.handle.host,
                      paneId: existing.handle.paneId,
                    },
                  }
                }
              } else {
                entries.delete(spec.targetKey)
              }
            }
          }

          const snapshot = [...entries.entries()]
          const aliveFlags = await Promise.all(
            snapshot.map(([, entry]) => adapter.isAlive(entry.handle, operationSignal)),
          )
          checkCancelled()
          for (let index = 0; index < snapshot.length; index += 1) {
            if (aliveFlags[index] !== true) entries.delete(snapshot[index]![0])
          }

          checkCancelled()
          const prepared = spec.prepareSplit === undefined
            ? undefined
            : await spec.prepareSplit(operationSignal)
          if (spec.prepareSplit !== undefined && prepared === undefined) {
            return { fallback: 'split-failed' }
          }
          const safeRollback = async (preparedSplit: PreparedCompanionSplit): Promise<void> => {
            try {
              await preparedSplit.rollback()
            } catch (error) {
              diag.warn('companion pane prepareSplit rollback failed', {
                targetKey: spec.targetKey,
                error: safeErrorMessage(error),
              })
            }
          }
          let committed = false
          try {
            checkCancelled()
            const effectiveSpec: CompanionTargetSpec = prepared === undefined
              ? spec
              : { ...spec, payload: prepared.payload }
            const argv = buildArgv(effectiveSpec)
            if (argv === undefined || argv.length < 2) {
              diag.warn('companion pane split skipped: invalid companion argv', {
                host: adapter.id,
                targetKey: spec.targetKey,
              })
              return { fallback: 'split-failed' }
            }

            if (spec.slotClass === 'readonly-inspector') {
              const existingReadonlyEntry = [...entries.entries()]
                .find(([, entry]) => entry.slotClass === 'readonly-inspector')
              if (existingReadonlyEntry !== undefined) {
                const [oldKey, existingReadonly] = existingReadonlyEntry
                if (resolved.probe.capabilities.supportsInPlaceReplace) {
                  try {
                    checkCancelled()
                    const handle = await adapter.split({
                      anchorPaneId: resolved.probe.anchorPaneId,
                      auxId: resolved.probe.auxId,
                      direction: 'right',
                      replacePaneId: existingReadonly.handle.paneId,
                      cwd: spec.cwd,
                      title: spec.title,
                      focus: true,
                      argv,
                    }, operationSignal)
                    if (disposed || lifecycleAbort.signal.aborted || isOpenCancelled()) {
                      await closeCancelledHandle(adapter, handle)
                      checkCancelled()
                    }
                    entries.delete(oldKey)
                    entries.set(spec.targetKey, {
                      targetKey: spec.targetKey,
                      slotClass: spec.slotClass,
                      handle,
                    })
                    committed = true
                    return {
                      result: { kind: 'opened-pane', host: handle.host, paneId: handle.paneId },
                    }
                  } catch (error) {
                    if (disposed || lifecycleAbort.signal.aborted || isCancellation(error)) {
                      throw isCancellation(error)
                        ? error
                        : cancellationError('companion pane controller disposed')
                    }
                    entries.delete(oldKey)
                    throw error
                  }
                }
                try {
                  await adapter.close(existingReadonly.handle, operationSignal)
                } catch (error) {
                  if (disposed || lifecycleAbort.signal.aborted || isOpenCancelled() || isCancellation(error)) {
                    throw isCancellation(error)
                      ? error
                      : isOpenCancelled()
                        ? cancellationError('companion pane open cancelled')
                        : cancellationError('companion pane controller disposed')
                  }
                  diag.debug('companion pane close failed while replacing readonly pane', {
                    host: adapter.id,
                    error: safeErrorMessage(error),
                  })
                }
                entries.delete(oldKey)
              }
            }

            let anchorPaneId: string
            let direction: 'right' | 'down'
            let sizePercent: number | undefined
            if (entries.size === 0) {
              anchorPaneId = resolved.probe.anchorPaneId
              direction = 'right'
              sizePercent = liveSettings.splitPercent
            } else if (resolved.probe.capabilities.supportsSplitFromAnchor) {
              const last = [...entries.values()][entries.size - 1]!
              anchorPaneId = last.handle.paneId
              direction = 'down'
              sizePercent = undefined
            } else {
              anchorPaneId = resolved.probe.anchorPaneId
              direction = 'right'
              sizePercent = undefined
            }
            checkCancelled()
            const handle = await adapter.split({
              anchorPaneId,
              auxId: resolved.probe.auxId,
              direction,
              sizePercent,
              cwd: spec.cwd,
              title: spec.title,
              focus: true,
              argv,
            }, operationSignal)
            if (disposed || lifecycleAbort.signal.aborted || isOpenCancelled()) {
              await closeCancelledHandle(adapter, handle)
              checkCancelled()
            }
            entries.set(spec.targetKey, { targetKey: spec.targetKey, slotClass: spec.slotClass, handle })
            committed = true
            return {
              result: { kind: 'opened-pane', host: handle.host, paneId: handle.paneId },
            }
          } finally {
            if (!committed && prepared !== undefined) {
              await safeRollback(prepared)
            }
          }
        } catch (error) {
          if (disposed || lifecycleAbort.signal.aborted || isOpenCancelled() || isCancellation(error)) {
            if (isCancellation(error)) throw error
            if (isOpenCancelled()) throw cancellationError('companion pane open cancelled')
            throw cancellationError('companion pane controller disposed')
          }
          const host = resolved?.adapter.id ?? liveSettings.host
          const reason = safeErrorMessage(error)
          diag.warn('companion pane split failed; falling back to fullscreen', { host, reason })
          notify?.(`Companion pane split failed (${reason}) — opening fullscreen.`, 'warning')
          return { fallback: 'split-failed' }
        }
      }

      const run = paneChain.then(() => panePhase())
      paneChain = run.then(() => undefined, () => undefined)
      const outcome = await run
      if ('fallback' in outcome) {
        if (isOpenCancelled()) throw cancellationError('companion pane open cancelled')
        if (disposed || lifecycleAbort.signal.aborted) throw cancellationError('companion pane controller disposed')
        await spec.openFullscreen()
        return { kind: 'opened-fullscreen', reason: outcome.fallback }
      }
      return outcome.result
    } finally {
      inFlightTargets.delete(spec.targetKey)
    }
  }

  const dispose = (): void => {
    disposed = true
    lifecycleAbort.abort()
    inFlightProbe?.controller.abort()
    inFlightProbe = undefined
    cachedProbe = undefined
    entries.clear()
    notifyProbeListeners()
    probeListeners.clear()
  }

  return { canSplitRight, open, warmProbe, probeStatus, subscribeProbeChange, evict, closePane, retirePane, dispose }
}
