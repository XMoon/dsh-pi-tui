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
    if (inFlightOpens.has(targetKey)) return { kind: 'deduped-in-flight' }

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
        activeFullscreen.get(targetKey)?.close()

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
            disposeInstanceOnce()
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
            if (!result.ok) {
              deps.recordError(healthRef, new Error(result.reason))
              return
            }
            lease.update(result.view)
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

        if (selfClosed) {
          lease.close()
          disposeInstanceOnce()
          return
        }
        if (lease.closed || disposed || entry.abort.signal.aborted) {
          lease.close()
          disposeInstanceOnce()
          fullscreenDisposed = true
          return
        }

        let initialView: ExtensionView
        try {
          initialView = instance.initialView
        } catch (error) {
          failCreate(safeErrorMessage(error), error)
          return
        }
        const validation = validateExtensionView(initialView)
        if (!validation.ok) {
          failCreate(validation.reason, new Error(validation.reason))
          return
        }

        creating = false
        activeEntry = {
          panelId: record.descriptor.panelId,
          registrationGeneration: record.registrationGeneration,
          close: () => {
            lease.close()
          },
        }
        activeFullscreen.set(targetKey, activeEntry)
        lease.update(validation.view)
        deps.clearError(healthRef)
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
    if (fullscreenCreateFailure !== undefined) {
      return { kind: 'failed', reason: 'create-failed', message: fullscreenCreateFailure.message }
    }
    if (fullscreenDisposed || entry.abort.signal.aborted || disposed) {
      return { kind: 'failed', reason: 'disposed' }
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
