/**
 * Layer-2 orchestrator for Advanced companion panels: single-flight opens,
 * single-instance fullscreen replacement, single-channel companion-pane relay
 * ownership, synchronous create()/dispose() fencing and surface-generation
 * teardown. It owns no TUI mechanics; the surface injects the fullscreen
 * overlay opener and the private companion-panel relay capability.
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
import { isCancellation, runDetached } from '../../runtime/process/tasks.ts'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import type {
  RemoteCompanionPanelCapability,
  RemoteCompanionPanelCloseReason,
} from '../application-runtime.ts'
import {
  PI_TUI_COMPANION_PANEL_CLOSE_TIMEOUT_MS,
  PI_TUI_COMPANION_PANEL_CLIENT_ATTACH_TTL_MS,
  PI_TUI_COMPANION_PANEL_FRAME_BATCH_MS,
  PI_TUI_COMPANION_PANEL_OPEN_TIMEOUT_MS,
  parseCompanionPanelUplinkEvent,
} from '../../runtime/remote/pi-tui-companion-panel-contract.ts'
import type {
  CompanionOpenResult,
  CompanionOpenRouter,
  CompanionPaneRetirement,
  CompanionTargetSpec,
  PreparedCompanionSplit,
} from './open-router.ts'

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
  readonly companionPanel?: {
    readonly capability: RemoteCompanionPanelCapability
    readonly diag: Diag
  }
  readonly onThemeChanged?: (listener: () => void) => () => void
  readonly clientAttachTtlMs?: number
  readonly frameBatchMs?: number
  readonly openTimeoutMs?: number
  readonly closeTimeoutMs?: number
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

interface ActiveChannelEntry {
  readonly channelId: string
  readonly panelId: string
  readonly registrationGeneration: number
  closeChannelAndAbort(reason: RemoteCompanionPanelCloseReason): Promise<void>
  beginReplacementClose(): { readonly done: Promise<void>; readonly finish: () => void }
  pushThemeTone(tone: 'dark' | 'light'): void
}

export function createPluginPanelHost(deps: PluginPanelHostDeps): PluginPanelHost {
  let disposed = false
  const inFlightOpens = new Map<string, InFlightOpenEntry>()
  const activeFullscreen = new Map<string, ActiveFullscreenEntry>()
  const activeChannels = new Map<string, ActiveChannelEntry>()
  const pendingChannelCloses = new Map<string, Promise<void>>()
  const companionPanel = deps.companionPanel
  const clientAttachTtlMs = deps.clientAttachTtlMs ?? PI_TUI_COMPANION_PANEL_CLIENT_ATTACH_TTL_MS
  const frameBatchMs = deps.frameBatchMs ?? PI_TUI_COMPANION_PANEL_FRAME_BATCH_MS
  const openTimeoutMs = deps.openTimeoutMs ?? PI_TUI_COMPANION_PANEL_OPEN_TIMEOUT_MS
  const closeTimeoutMs = deps.closeTimeoutMs ?? PI_TUI_COMPANION_PANEL_CLOSE_TIMEOUT_MS
  let stopThemeChanged: (() => void) | undefined
  if (deps.onThemeChanged !== undefined) {
    stopThemeChanged = deps.onThemeChanged(() => {
      for (const entry of [...activeChannels.values()]) {
        try {
          entry.pushThemeTone(deps.getThemeTone())
        } catch (error) {
          companionPanel?.diag.warn('companion panel theme listener failed', {
            channelId: entry.channelId,
            error: safeErrorMessage(error),
          })
        }
      }
    })
  }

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
    const deferredDisposals: Array<() => void> = []

    const prepareCompanionSplit = companionPanel === undefined
      ? undefined
      : async (signal: AbortSignal): Promise<PreparedCompanionSplit | undefined> => {
          if (disposed || entry.abort.signal.aborted || signal.aborted) return undefined
          for (;;) {
            const pendingClose = pendingChannelCloses.get(targetKey)
            if (pendingClose === undefined) break
            await pendingClose
            if (disposed || entry.abort.signal.aborted || signal.aborted) return undefined
          }
          const capability = companionPanel.capability
          const diag = companionPanel.diag
          const panelId = record.descriptor.panelId
          const panelTitle = record.descriptor.label

          const previousFullscreen = activeFullscreen.get(targetKey)
          if (previousFullscreen !== undefined) {
            activeFullscreen.delete(targetKey)
            try {
              deferredDisposals.push(previousFullscreen.beginReplacement())
            } catch (error) {
              diag.warn('companion panel fullscreen close failed before split', {
                targetKey,
                error: safeErrorMessage(error),
              })
            }
          }
          const previousChannel = activeChannels.get(targetKey)
          if (previousChannel !== undefined) {
            const replacement = previousChannel.beginReplacementClose()
            deferredDisposals.push(replacement.finish)
            try {
              await replacement.done
            } catch (error) {
              diag.warn('companion panel previous channel close failed', {
                targetKey,
                error: safeErrorMessage(error),
              })
            }
            if (disposed || entry.abort.signal.aborted || signal.aborted) return undefined
          }

          let opened: { readonly ok: true; readonly value: import('../application-runtime.ts').RemoteCompanionPanelOpenResult }
            | { readonly ok: false; readonly error: unknown }
          try {
            const openSignal = AbortSignal.any([signal, AbortSignal.timeout(openTimeoutMs)])
            opened = await capability.openChannel({
              panelId,
              title: panelTitle,
              slotClass: record.descriptor.slotClass,
              themeTone: deps.getThemeTone(),
            }, openSignal)
          } catch (error) {
            if (disposed || entry.abort.signal.aborted || signal.aborted) return undefined
            diag.warn('companion panel openChannel failed', {
              panelId,
              error: safeErrorMessage(error),
            })
            return undefined
          }
          if (disposed || entry.abort.signal.aborted || signal.aborted) return undefined
          if (!opened.ok) {
            diag.warn('companion panel openChannel refused', {
              panelId,
              error: safeErrorMessage(opened.error),
            })
            return undefined
          }
          if (!opened.value.ok) {
            diag.warn('companion panel openChannel refused', {
              panelId,
              code: opened.value.code,
            })
            return undefined
          }
          const channelId = opened.value.channelId
          const channelAbort = new AbortController()
          let closed = false
          let cleanedUp = false
          let ownedActiveEntry = false
          let instance: AdvancedCompanionPanelInstance | undefined
          let instanceDisposed = false
          let creating = true
          let selfClosed = false
          let currentTitle = panelTitle
          let latestSeq = 0
          let committedView: ExtensionView | undefined
          let pendingView: ExtensionView | undefined
          let batchTimer: ReturnType<typeof setTimeout> | undefined
          let attachTimer: ReturnType<typeof setTimeout> | undefined
          let publishChain: Promise<void> = Promise.resolve()
          let closePromise: Promise<void> | undefined
          let retiredPane: CompanionPaneRetirement | undefined
          let deferInstanceDispose = false
          let pendingDeferredDispose = false

          const disposeInstanceOnce = (): void => {
            if (instanceDisposed) return
            if (instance === undefined || deferInstanceDispose) {
              pendingDeferredDispose = true
              return
            }
            instanceDisposed = true
            pendingDeferredDispose = false
            const current = instance
            try {
              const fn = current.dispose
              if (typeof fn === 'function') fn.call(current)
            } catch (error) {
              deps.recordError(healthRef, error)
            }
          }

          const clearBatchTimer = (): void => {
            if (batchTimer !== undefined) {
              clearTimeout(batchTimer)
              batchTimer = undefined
            }
          }

          const wireTitle = (): string | undefined => currentTitle.length === 0 ? undefined : currentTitle

          const cleanupLocal = (): void => {
            if (cleanedUp) return
            cleanedUp = true
            closed = true
            if (attachTimer !== undefined) {
              clearTimeout(attachTimer)
              attachTimer = undefined
            }
            clearBatchTimer()
            pendingView = undefined
            disposeInstanceOnce()
            if (activeChannels.get(targetKey)?.channelId === channelId) {
              activeChannels.delete(targetKey)
              ownedActiveEntry = true
            }
          }

          const closeChannelAndAbort = (reason: RemoteCompanionPanelCloseReason): Promise<void> => {
            if (closePromise !== undefined) return closePromise
            let resolveClose!: () => void
            const tracked = new Promise<void>(resolve => { resolveClose = resolve })
            closePromise = tracked
            pendingChannelCloses.set(targetKey, tracked)
            retiredPane = deps.router.retirePane?.(targetKey)
            cleanupLocal()
            const finish = (): void => {
              if (pendingChannelCloses.get(targetKey) === tracked) {
                pendingChannelCloses.delete(targetKey)
              }
              resolveClose()
            }
            const work = (async () => {
              let ok = false
              try {
                const result = await capability.closeChannel(
                  channelId,
                  reason,
                  AbortSignal.timeout(closeTimeoutMs),
                )
                ok = result.ok && result.value.ok
                if (!result.ok) {
                  diag.warn('companion panel closeChannel failed', {
                    channelId,
                    error: safeErrorMessage(result.error),
                  })
                }
              } catch (error) {
                diag.warn('companion panel closeChannel failed', {
                  channelId,
                  error: safeErrorMessage(error),
                })
              } finally {
                try {
                  channelAbort.abort()
                } catch (error) {
                  diag.warn('companion panel channel abort failed', {
                    channelId,
                    error: safeErrorMessage(error),
                  })
                }
              }
              if (retiredPane !== undefined) {
                if (!ok) {
                  try {
                    await retiredPane.close()
                  } catch (error) {
                    diag.warn('companion panel retired pane close failed', {
                      targetKey,
                      error: safeErrorMessage(error),
                    })
                  }
                }
                return
              }
              if (activeChannels.has(targetKey)) return
              if (ok) {
                deps.router.evict?.(targetKey)
                return
              }
              const closePane = deps.router.closePane
              if (closePane !== undefined) {
                try {
                  await closePane(targetKey)
                } catch (error) {
                  diag.warn('companion panel closePane failed', {
                    targetKey,
                    error: safeErrorMessage(error),
                  })
                }
              } else {
                deps.router.evict?.(targetKey)
              }
            })()
            work.then(finish, error => {
              diag.warn('companion panel close failed', {
                channelId,
                error: safeErrorMessage(error),
              })
              finish()
            })
            return tracked
          }

          const beginReplacementClose = (): { readonly done: Promise<void>; readonly finish: () => void } => {
            if (closed) {
              return {
                done: closePromise ?? Promise.resolve(),
                finish: () => {},
              }
            }
            deferInstanceDispose = true
            const finish = (): void => {
              if (!deferInstanceDispose) return
              deferInstanceDispose = false
              if (pendingDeferredDispose) disposeInstanceOnce()
            }
            let done!: Promise<void>
            runDetached(
              'companion panel close before replacement',
              () => {
                done = closeChannelAndAbort('closed-by-plugin')
                return done
              },
              { diag },
            )
            return { done, finish }
          }

          const finishFromHostClosed = (): void => {
            cleanupLocal()
            if (ownedActiveEntry) deps.router.evict?.(targetKey)
            try {
              channelAbort.abort()
            } catch (error) {
              diag.warn('companion panel channel abort failed', {
                channelId,
                error: safeErrorMessage(error),
              })
            }
            if (closePromise === undefined) closePromise = Promise.resolve()
          }

          const enqueuePublish = (view: ExtensionView, title: string | undefined): void => {
            if (closed) return
            const seq = latestSeq + 1
            latestSeq = seq
            committedView = view
            const run = publishChain.then(async () => {
              if (closed) return
              let result: Awaited<ReturnType<RemoteCompanionPanelCapability['publishFrame']>>
              try {
                result = await capability.publishFrame(
                  channelId,
                  seq,
                  view,
                  title,
                  deps.getThemeTone(),
                  channelAbort.signal,
                )
              } catch (error) {
                if (closed || channelAbort.signal.aborted) return
                diag.warn('companion panel publishFrame failed', {
                  channelId,
                  seq,
                  error: safeErrorMessage(error),
                })
                await closeChannelAndAbort('closed-by-plugin')
                return
              }
              if (closed) return
              if (!result.ok) {
                diag.warn('companion panel publishFrame failed', {
                  channelId,
                  seq,
                  error: safeErrorMessage(result.error),
                })
                await closeChannelAndAbort('closed-by-plugin')
                return
              }
              if (!result.value.ok) {
                diag.warn('companion panel publishFrame failed', {
                  channelId,
                  seq,
                  code: result.value.code,
                })
                await closeChannelAndAbort('closed-by-plugin')
              }
            })
            publishChain = run.then(() => undefined, () => undefined)
            runDetached('companion panel publish frame', () => run, { diag })
          }

          const flushPending = (): void => {
            batchTimer = undefined
            if (closed || creating || instance === undefined || instanceDisposed) return
            const view = pendingView ?? committedView
            if (view === undefined) return
            pendingView = undefined
            enqueuePublish(view, wireTitle())
          }

          const schedulePublish = (): void => {
            if (closed || creating || instance === undefined || instanceDisposed) return
            if (batchTimer !== undefined) return
            batchTimer = setTimeout(() => {
              batchTimer = undefined
              flushPending()
            }, frameBatchMs)
          }

          const pushThemeTone = (): void => {
            if (closed || creating || instance === undefined || instanceDisposed) return
            if (latestSeq < 1 || committedView === undefined) return
            schedulePublish()
          }

          const activeEntry: ActiveChannelEntry = {
            channelId,
            panelId,
            registrationGeneration: record.registrationGeneration,
            closeChannelAndAbort,
            beginReplacementClose,
            pushThemeTone: () => { pushThemeTone() },
          }
          activeChannels.set(targetKey, activeEntry)
          attachTimer = setTimeout(() => {
            attachTimer = undefined
            if (!closed && instance === undefined) {
              runDetached(
                'companion panel attach timeout close',
                () => closeChannelAndAbort('attach-timeout'),
                { diag },
              )
            }
          }, Math.max(0, clientAttachTtlMs))

          runDetached('companion panel watchEvents', async () => {
            const handle = capability.watchEvents(channelId, channelAbort.signal)
            try {
              for await (const raw of handle) {
                if (closed) break
                const event = parseCompanionPanelUplinkEvent(raw)
                if (event === undefined) {
                  diag.warn('companion-panel: ignoring malformed uplink event', { channelId })
                  continue
                }
                if (event.kind === 'attached') {
                  if (instance !== undefined) continue
                  if (closed || disposed || entry.abort.signal.aborted || channelAbort.signal.aborted) {
                    await closeChannelAndAbort('closed-by-plugin')
                    break
                  }
                  if (attachTimer !== undefined) {
                    clearTimeout(attachTimer)
                    attachTimer = undefined
                  }
                  creating = true
                  selfClosed = false
                  const ctx: AdvancedCompanionPanelContext = {
                    width: Math.max(1, event.width),
                    height: Math.max(1, event.height),
                    mode: 'companion-pane',
                    themeTone: deps.getThemeTone(),
                    update: (view) => {
                      if (creating || closed || disposed || instanceDisposed || channelAbort.signal.aborted) return
                      let validation: ReturnType<typeof validateExtensionView>
                      try {
                        validation = validateExtensionView(view)
                      } catch (error) {
                        deps.recordError(healthRef, error)
                        return
                      }
                      if (closed || disposed || instanceDisposed || channelAbort.signal.aborted) return
                      if (!validation.ok) {
                        deps.recordError(healthRef, new Error(validation.reason))
                        return
                      }
                      deps.clearError(healthRef)
                      pendingView = validation.view
                      schedulePublish()
                    },
                    setTitle: (title) => {
                      if (creating || closed || disposed || instanceDisposed || channelAbort.signal.aborted) return
                      currentTitle = title
                      schedulePublish()
                    },
                    close: () => {
                      if (closed || disposed) return
                      if (creating) {
                        selfClosed = true
                        return
                      }
                      if (instanceDisposed) return
                      runDetached(
                        'companion panel close',
                        () => closeChannelAndAbort('closed-by-plugin'),
                        { diag },
                      )
                    },
                  }
                  let created: AdvancedCompanionPanelInstance | undefined
                  try {
                    const candidate = record.create(ctx, request.options?.params)
                    if (candidate === null || typeof candidate !== 'object') {
                      throw new Error('companion panel create() must return an object')
                    }
                    created = candidate
                  } catch (error) {
                    creating = false
                    if (closed || disposed || entry.abort.signal.aborted || channelAbort.signal.aborted) {
                      await closeChannelAndAbort('closed-by-plugin')
                      break
                    }
                    deps.recordError(healthRef, error)
                    await closeChannelAndAbort('create-failed')
                    break
                  } finally {
                    creating = false
                  }
                  instance = created
                  if (closed || disposed || instanceDisposed || entry.abort.signal.aborted || channelAbort.signal.aborted) {
                    disposeInstanceOnce()
                    await closeChannelAndAbort('closed-by-plugin')
                    break
                  }
                  if (selfClosed) {
                    await closeChannelAndAbort('closed-by-plugin')
                    break
                  }
                  let validation: ReturnType<typeof validateExtensionView>
                  try {
                    validation = validateExtensionView(instance.initialView)
                  } catch (error) {
                    validation = { ok: false, reason: safeErrorMessage(error) }
                  }
                  if (selfClosed) {
                    await closeChannelAndAbort('closed-by-plugin')
                    break
                  }
                  if (closed || disposed || instanceDisposed || channelAbort.signal.aborted) break
                  if (!validation.ok) {
                    deps.recordError(healthRef, new Error(validation.reason))
                    await closeChannelAndAbort('create-failed')
                    break
                  }
                  deps.clearError(healthRef)
                  enqueuePublish(validation.view, wireTitle())
                  continue
                }
                if (event.kind === 'input') {
                  if (creating || instance === undefined || instanceDisposed || closed) continue
                  const current = instance
                  try {
                    if (event.event.kind === 'resize') {
                      const width = event.event.width
                      const height = event.event.height
                      if (current.onResize !== undefined) {
                        current.onResize.call(current, width, height)
                      } else {
                        const callback = current.onInput
                        if (typeof callback === 'function') {
                          callback.call(current, { kind: 'resize', width, height })
                        }
                      }
                    } else {
                      const callback = current.onInput
                      if (typeof callback === 'function') callback.call(current, event.event)
                    }
                  } catch (error) {
                    deps.recordError(healthRef, error)
                  }
                  continue
                }
                if (event.kind === 'detached') {
                  await closeChannelAndAbort('companion-closed')
                  break
                }
                if (event.kind === 'closed') {
                  finishFromHostClosed()
                  break
                }
              }
              if (!closed && !channelAbort.signal.aborted) {
                await closeChannelAndAbort('companion-closed')
              }
            } catch (error) {
              if (!closed && !channelAbort.signal.aborted && !disposed && !entry.abort.signal.aborted) {
                diag.warn('companion panel watchEvents failed', {
                  channelId,
                  error: safeErrorMessage(error),
                })
                await closeChannelAndAbort('companion-closed')
              }
            } finally {
              handle.dispose()
            }
          }, { diag })

          return {
            payload: {
              kind: 'plugin-panel',
              channelId,
              panelId,
              title: panelTitle,
              slotClass: record.descriptor.slotClass,
              theme: deps.getThemeTone(),
            },
            rollback: async () => {
              try {
                await closeChannelAndAbort('split-rollback')
              } catch (error) {
                diag.warn('companion panel rollback failed', {
                  channelId,
                  error: safeErrorMessage(error),
                })
              }
            },
          }
        }

    const spec: CompanionTargetSpec = {
      targetKey,
      panelId: record.descriptor.panelId,
      slotClass: record.descriptor.slotClass,
      title: record.descriptor.label,
      ...(prepareCompanionSplit === undefined ? { prepareSplit: async () => undefined } : { prepareSplit: prepareCompanionSplit }),
      openFullscreen: async () => {
        if (disposed || entry.abort.signal.aborted) {
          fullscreenDisposed = true
          return
        }
        const previousChannel = activeChannels.get(targetKey)
        if (previousChannel !== undefined && companionPanel !== undefined) {
          deferredDisposals.push(previousChannel.beginReplacementClose().finish)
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
      for (;;) {
        const pendingClose = pendingChannelCloses.get(targetKey)
        if (pendingClose !== undefined) {
          await pendingClose
          if (disposed || entry.abort.signal.aborted) {
            return { kind: 'failed', reason: 'disposed' }
          }
          continue
        }
        routerResult = await deps.router.open(spec, {
          forceFullscreen: options?.forceFullscreen,
          signal: entry.abort.signal,
        })
        if (routerResult.kind === 'focused-existing') {
          const lateClose = pendingChannelCloses.get(targetKey)
          if (lateClose !== undefined) {
            await lateClose
            if (disposed || entry.abort.signal.aborted) {
              return { kind: 'failed', reason: 'disposed' }
            }
            continue
          }
        }
        break
      }
    } catch (error) {
      if (isCancellation(error) || fullscreenDisposed || entry.abort.signal.aborted || disposed) {
        return { kind: 'failed', reason: 'disposed' }
      }
      return { kind: 'failed', reason: 'create-failed', message: safeErrorMessage(error) }
    } finally {
      for (const finish of deferredDisposals.splice(0)) {
        try {
          finish()
        } catch (error) {
          companionPanel?.diag.warn('companion panel replacement dispose failed', {
            targetKey,
            error: safeErrorMessage(error),
          })
        }
      }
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
    reason: 'plugin-unloaded' | 'disposed',
  ): void => {
    const inFlight = [...inFlightOpens.values()].filter(
      item => item.panelId === panelId && item.registrationGeneration === registrationGeneration,
    )
    const active = [...activeFullscreen.entries()].filter(
      ([, item]) => item.panelId === panelId && item.registrationGeneration === registrationGeneration,
    )
    const activeChannelEntries = [...activeChannels.entries()].filter(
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
    if (companionPanel !== undefined) {
      for (const [, item] of activeChannelEntries) {
        runDetached(
          'companion panel closePanel',
          () => item.closeChannelAndAbort(
            reason === 'plugin-unloaded' ? 'plugin-unloaded' : 'closed-by-plugin',
          ),
          { diag: companionPanel.diag },
        )
      }
    }
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    const stop = stopThemeChanged
    stopThemeChanged = undefined
    if (stop !== undefined) {
      try {
        stop()
      } catch (error) {
        companionPanel?.diag.warn('companion panel theme listener dispose failed', {
          error: safeErrorMessage(error),
        })
      }
    }
    const inFlight = [...inFlightOpens.values()]
    const active = [...activeFullscreen.values()]
    const channels = [...activeChannels.values()]
    inFlightOpens.clear()
    activeFullscreen.clear()
    activeChannels.clear()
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
    if (companionPanel !== undefined) {
      for (const item of channels) {
        runDetached(
          'companion panel dispose close',
          () => item.closeChannelAndAbort('closed-by-plugin'),
          { diag: companionPanel.diag },
        )
      }
    }
  }

  return {
    openPanel,
    closePanel,
    dispose,
  }
}
