/**
 * Layer-2 orchestrator for Advanced companion panels: single-flight opens,
 * single-instance fullscreen replacement, synchronous create()/dispose()
 * fencing and surface-generation teardown. It owns no TUI mechanics; the
 * surface injects the fullscreen overlay opener.
 * @module @xmoon76/dsh-pi-tui/app/companion/plugin-panel-host
 */

import type {
  AdvancedCompanionPanelContext,
  AdvancedCompanionPanelInstance,
  AdvancedCompanionPanelOpenResult,
  AdvancedCompanionPanelSlotClass,
  AdvancedInputEvent,
  AdvancedOpenCompanionPanelOptions,
} from '../../extension/advanced-types.ts'
import type { ExtensionView } from '../../extension/public-types.ts'
import type {
  CompanionPanelHostSeam,
  CompanionPanelOpenRequest,
  CompanionPanelHealthRef,
} from '../../extension/internal/companion-panel-registry.ts'
import { validateExtensionView } from '../../extension/internal/view-validator.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { isCancellation } from '../../runtime/process/tasks.ts'
import type { CompanionOpenResult, CompanionOpenRouter, CompanionTargetSpec } from './open-router.ts'

export interface CompanionPanelFullscreenOverlaySpec {
  readonly title: string
  readonly slotClass: AdvancedCompanionPanelSlotClass
  readonly onInput?: (event: AdvancedInputEvent) => void
  readonly onViewportResize?: (width: number, height: number) => void
  readonly onDismissed?: () => void
}

export interface CompanionPanelFullscreenLease {
  readonly width: number
  readonly height: number
  readonly closed: boolean
  update(view: ExtensionView): void
  setTitle(title: string): void
  close(): void
}

export interface PluginPanelHostDeps {
  readonly router: CompanionOpenRouter
  readonly openFullscreenOverlay: (spec: CompanionPanelFullscreenOverlaySpec) => CompanionPanelFullscreenLease
  readonly getThemeTone: () => 'dark' | 'light'
  readonly recordError: (ref: CompanionPanelHealthRef, error: unknown) => void
  readonly clearError: (ref: CompanionPanelHealthRef) => void
}

export interface PluginPanelHost extends CompanionPanelHostSeam {
  dispose(): void
}

interface InFlightOpenEntry {
  readonly panelId: string
  readonly registrationGeneration: number
  readonly abort: AbortController
}

interface ActiveFullscreenEntry {
  readonly panelId: string
  readonly registrationGeneration: number
  close(): void
  /** Close the old overlay before replacement while deferring its plugin
   * dispose callback until the replacement has committed (newer callbacks win). */
  beginReplacement(): () => void
}

export function createPluginPanelHost(deps: PluginPanelHostDeps): PluginPanelHost {
  let disposed = false
  const inFlightOpens = new Map<string, InFlightOpenEntry>()
  const activeFullscreen = new Map<string, ActiveFullscreenEntry>()

  const openPanel = async (request: CompanionPanelOpenRequest): Promise<AdvancedCompanionPanelOpenResult> => {
    if (disposed) return { kind: 'failed', reason: 'disposed' }
    const record = request.record
    const options = request.options
    const healthRef = request.healthRef
    const targetKey = `plugin-panel:${record.descriptor.panelId}:${options?.instanceKey ?? 'default'}`
    const existing = inFlightOpens.get(targetKey)
    if (existing !== undefined) {
      if (!existing.abort.signal.aborted && existing.registrationGeneration === record.registrationGeneration) {
        return { kind: 'deduped-in-flight' }
      }
      inFlightOpens.delete(targetKey)
      if (!existing.abort.signal.aborted) {
        try {
          existing.abort.abort()
        } catch {
          // Abort listeners are isolated; the stale entry is already superseded.
        }
      }
    }

    const entry: InFlightOpenEntry = {
      panelId: record.descriptor.panelId,
      registrationGeneration: record.registrationGeneration,
      abort: new AbortController(),
    }
    inFlightOpens.set(targetKey, entry)
    let fullscreenCreateFailure: { readonly message: string } | undefined
    let fullscreenDisposed = false

    const spec: CompanionTargetSpec = {
      targetKey,
      panelId: record.descriptor.panelId,
      slotClass: record.descriptor.slotClass,
      title: record.descriptor.label,
      prepareSplit: async () => undefined,
      openFullscreen: async () => {
        if (disposed || entry.abort.signal.aborted) {
          fullscreenDisposed = true
          return
        }
        const previous = activeFullscreen.get(targetKey)
        const finishPreviousDispose = previous?.beginReplacement()
        try {
          let instance: AdvancedCompanionPanelInstance | undefined
          let instanceDisposed = false
          const disposeInstanceOnce = (): void => {
            if (instanceDisposed || instance === undefined) return
            instanceDisposed = true
            try {
              const fn = instance.dispose
              if (typeof fn === 'function') fn.call(instance)
            } catch (error) {
              deps.recordError(healthRef, error)
            }
          }

          let creating = true
          let selfClosed = false
          let activeEntry: ActiveFullscreenEntry | undefined
          let deferDismissedDispose = false
          let deferredDismissedDisposePending = false
          const flushDeferredDismissedDispose = (): void => {
            if (!deferredDismissedDisposePending) return
            deferredDismissedDisposePending = false
            disposeInstanceOnce()
          }
          const lease = deps.openFullscreenOverlay({
            title: record.descriptor.label,
            slotClass: record.descriptor.slotClass,
            onInput: (event) => {
              if (creating || instance === undefined || instanceDisposed) return
              const current = instance
              try {
                const callback = current.onInput
                if (typeof callback === 'function') callback.call(current, event)
              } catch (error) {
                deps.recordError(healthRef, error)
              }
            },
            onViewportResize: (width, height) => {
              if (creating || instance === undefined || instanceDisposed) return
              const current = instance
              try {
                const onResize = current.onResize
                if (onResize !== undefined) onResize.call(current, width, height)
                else current.onInput?.({ kind: 'resize', width, height })
              } catch (error) {
                deps.recordError(healthRef, error)
              }
            },
            onDismissed: () => {
              if (activeEntry !== undefined && activeFullscreen.get(targetKey) === activeEntry) {
                activeFullscreen.delete(targetKey)
              }
              if (deferDismissedDispose) deferredDismissedDisposePending = true
              else disposeInstanceOnce()
            },
          })

          if (lease.closed) {
            fullscreenDisposed = true
            return
          }

          const ctx: AdvancedCompanionPanelContext = {
            width: Math.max(1, lease.width),
            height: Math.max(1, lease.height),
            mode: 'fullscreen',
            themeTone: deps.getThemeTone(),
            update: (view) => {
              if (creating || lease.closed || disposed || instanceDisposed) return
              const result = validateExtensionView(view)
              if (lease.closed || disposed || instanceDisposed || entry.abort.signal.aborted) return
              if (!result.ok) {
                deps.recordError(healthRef, new Error(result.reason))
                return
              }
              lease.update(result.view)
              if (!lease.closed && !disposed && !instanceDisposed) deps.clearError(healthRef)
            },
            setTitle: (title) => {
              if (creating || lease.closed || disposed || instanceDisposed) return
              lease.setTitle(title)
            },
            close: () => {
              if (creating) {
                selfClosed = true
                return
              }
              if (lease.closed || instanceDisposed) return
              lease.close()
            },
          }

          let created: AdvancedCompanionPanelInstance
          try {
            const candidate = record.create(ctx, options?.params)
            if (candidate === null || typeof candidate !== 'object') {
              throw new Error('companion panel create() must return an object')
            }
            created = candidate
          } catch (error) {
            if (lease.closed || disposed || entry.abort.signal.aborted || instanceDisposed) {
              lease.close()
              disposeInstanceOnce()
              fullscreenDisposed = true
              return
            }
            deps.recordError(healthRef, error)
            lease.close()
            fullscreenCreateFailure = { message: safeErrorMessage(error) }
            return
          }
          instance = created

          const failCreate = (message: string, error: unknown): void => {
            deps.recordError(healthRef, error)
            lease.close()
            disposeInstanceOnce()
            fullscreenCreateFailure = { message }
          }

          if (lease.closed || disposed || entry.abort.signal.aborted || instanceDisposed) {
            lease.close()
            disposeInstanceOnce()
            fullscreenDisposed = true
            return
          }
          if (selfClosed) {
            lease.close()
            disposeInstanceOnce()
            return
          }

          let initialFailure: { readonly message: string; readonly error: unknown } | undefined
          let sanitizedView: ExtensionView | undefined
          try {
            const validation = validateExtensionView(instance.initialView)
            if (validation.ok) sanitizedView = validation.view
            else initialFailure = { message: validation.reason, error: new Error(validation.reason) }
          } catch (error) {
            initialFailure = { message: safeErrorMessage(error), error }
          }

          // The getter and nested schema reads are plugin-controlled: they can
          // synchronously self-close, unregister, or dispose the surface/host.
          if (lease.closed || disposed || entry.abort.signal.aborted || instanceDisposed) {
            lease.close()
            disposeInstanceOnce()
            fullscreenDisposed = true
            return
          }
          if (selfClosed) {
            lease.close()
            disposeInstanceOnce()
            return
          }
          if (initialFailure !== undefined || sanitizedView === undefined) {
            failCreate(initialFailure!.message, initialFailure!.error)
            return
          }

          creating = false
          activeEntry = {
            panelId: record.descriptor.panelId,
            registrationGeneration: record.registrationGeneration,
            close: () => {
              lease.close()
            },
            beginReplacement: () => {
              deferDismissedDispose = true
              try {
                lease.close()
              } finally {
                deferDismissedDispose = false
              }
              return flushDeferredDismissedDispose
            },
          }
          activeFullscreen.set(targetKey, activeEntry)
          lease.update(sanitizedView)
          if (!lease.closed && !disposed && !instanceDisposed) deps.clearError(healthRef)
        } finally {
          finishPreviousDispose?.()
        }
      },
    }

    let routerResult: CompanionOpenResult
    try {
      routerResult = await deps.router.open(spec, {
        forceFullscreen: options?.forceFullscreen,
        signal: entry.abort.signal,
      })
    } catch (error) {
      if (isCancellation(error) || fullscreenDisposed || entry.abort.signal.aborted || disposed) {
        return { kind: 'failed', reason: 'disposed' }
      }
      return { kind: 'failed', reason: 'create-failed', message: safeErrorMessage(error) }
    } finally {
      if (inFlightOpens.get(targetKey) === entry) inFlightOpens.delete(targetKey)
    }
    if (fullscreenDisposed || entry.abort.signal.aborted || disposed) {
      return { kind: 'failed', reason: 'disposed' }
    }
    if (fullscreenCreateFailure !== undefined) {
      return { kind: 'failed', reason: 'create-failed', message: fullscreenCreateFailure.message }
    }
    return routerResult
  }

  const closePanel = (
    panelId: string,
    registrationGeneration: number,
    _reason: 'plugin-unloaded' | 'disposed',
  ): void => {
    const inFlight = [...inFlightOpens.values()].filter(
      item => item.panelId === panelId && item.registrationGeneration === registrationGeneration,
    )
    const active = [...activeFullscreen.entries()].filter(
      ([, item]) => item.panelId === panelId && item.registrationGeneration === registrationGeneration,
    )
    for (const [key] of active) activeFullscreen.delete(key)
    for (const item of inFlight) {
      try {
        item.abort.abort()
      } catch {
        // Abort listeners are isolated; continue closing sibling entries.
      }
    }
    for (const [, item] of active) {
      try {
        item.close()
      } catch {
        // A throwing close must not truncate sibling teardown.
      }
    }
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    const inFlight = [...inFlightOpens.values()]
    const active = [...activeFullscreen.values()]
    inFlightOpens.clear()
    activeFullscreen.clear()
    for (const item of inFlight) {
      try {
        item.abort.abort()
      } catch {
        // Abort listeners are isolated; continue disposing siblings.
      }
    }
    for (const item of active) {
      try {
        item.close()
      } catch {
        // A throwing close must not truncate sibling teardown.
      }
    }
  }

  return {
    openPanel,
    closePanel,
    dispose,
  }
}
