/**
 * Application-level native Timeline controller.
 *
 * It owns the current display-subject observation, coalesced authoritative
 * projection reads, overlay lifecycle, writer-fenced official task actions and
 * the narrow presentation sink. Host projection, settings and official
 * `createTaskRequester` remain the business authorities.
 * @module @xmoon76/dsh-pi-tui/app/timeline/controller
 */

import type { PluginManagerPort } from '../../runtime/plugin-manager-port.ts'
import { runSyncDisposalSteps } from '../../runtime/process/disposal.ts'
import { peekTimelineHeadless } from '../../runtime/timeline/loader.ts'
import type {
  TimelineActiveRequester,
  TimelinePort,
  TimelineSettingsConfig,
  TimelineTaskActionInput,
} from '../../runtime/timeline/port.ts'
import type {
  TimelineAnnotationTargetView,
  TimelineControlTarget,
  TimelineDockSummary,
  TimelineNotice,
  TimelinePriority,
  TimelineReadOutcome,
  TimelineSettingsSnapshot,
  TimelineSubjectKind,
  TimelineViewSnapshot,
} from '../../domain/timeline/types.ts'
import type { LiveSessionScope } from '../session/scope.ts'

/** The displayed Session subject Timeline observes. */
export interface TimelineSubject {
  readonly kind: TimelineSubjectKind
  readonly sessionId: string
  readonly lockedCompanion: boolean
}

/** Renderer-side presentation sink. Exactly one surface is mounted. */
export interface TimelinePresentation {
  present(): void
  retire(): void
  entryAllowed(): boolean
}

/** Controller dependencies injected by the composition root. */
export interface TimelineControllerDeps {
  readonly port: TimelinePort | undefined
  readonly pluginManager: PluginManagerPort
  readonly connectionGeneration?: {
    getSnapshot(): unknown | undefined
    subscribe(listener: () => void): () => void
  }
  readonly resolveSubject: () => TimelineSubject | undefined
  readonly observeMainBinding: (sessionId: string, listener: () => void) => () => void
  readonly captureTransportToken: (sessionId: string) => unknown
  readonly isTransportTokenCurrent: (sessionId: string, token: unknown) => boolean
  readonly captureScope: () => LiveSessionScope | undefined
  readonly isScopeCurrent: (scope: LiveSessionScope) => boolean
  readonly subscribeOwnership: (listener: () => void) => () => void
  readonly subscribeViewer: (listener: () => void) => () => void
  readonly subscribeSide: (listener: () => void) => () => void
  readonly withWriter: <T>(scope: LiveSessionScope, task: () => Promise<T>) => Promise<T>
  readonly runOwned: (label: string, task: () => Promise<void>) => void
  readonly notify: (message: string, kind?: 'info' | 'error') => void
  readonly isCleanedUp: () => boolean
}

/** Read-only overlay state assembled for the panel renderer. */
export interface TimelineOverlayState {
  readonly status: 'absent' | 'ready' | 'schema-error' | 'unavailable' | 'rpc-error'
  readonly view: TimelineViewSnapshot | undefined
  readonly errorMessage: string | undefined
  readonly settings: TimelineSettingsSnapshot
  readonly writable: boolean
  readonly actionInFlight: boolean
  readonly notice: TimelineNotice | undefined
  readonly subjectKind: TimelineSubjectKind | undefined
}

type TimelineLoadState =
  | { readonly kind: 'absent' }
  | { readonly kind: 'ready'; readonly view: TimelineViewSnapshot }
  | { readonly kind: 'schema-error'; readonly message: string }
  | { readonly kind: 'unavailable'; readonly reason: 'migration-required' | 'not-sequenced' }
  | { readonly kind: 'rpc-error'; readonly message: string }

const DEFAULT_SETTINGS: TimelineSettingsSnapshot = {
  available: false,
  progressDecimals: 2,
  segmentedProgress: true,
  reportsEnabled: true,
}

const UNAVAILABLE_NOTICE = 'Timeline is unavailable for the current session.'

function subjectKeyOf(subject: TimelineSubject | undefined): string | undefined {
  return subject === undefined ? undefined : `${subject.kind}:${subject.sessionId}`
}

function settingsEqual(left: TimelineSettingsSnapshot, right: TimelineSettingsSnapshot): boolean {
  return left.available === right.available
    && left.progressDecimals === right.progressDecimals
    && left.segmentedProgress === right.segmentedProgress
    && left.reportsEnabled === right.reportsEnabled
}

export class TimelineController {
  private readonly deps: TimelineControllerDeps
  private presentation: TimelinePresentation | undefined
  private disposed = false
  private readonly unsubscribers: Array<() => void> = []
  private faceUnsubscribe: (() => void) | undefined
  private faceSessionId: string | undefined
  private faceToken: unknown
  private bindingObserverUnsubscribe: (() => void) | undefined
  private observedBindingSessionId: string | undefined
  private subject: TimelineSubject | undefined
  private subjectKey: string | undefined
  private state: TimelineLoadState = { kind: 'absent' }
  private settings: TimelineSettingsSnapshot = DEFAULT_SETTINGS
  private overlayOpen = false
  private overlayEpoch = 0
  private notice: TimelineNotice | undefined
  private actionInFlight = false
  private actionSequence = 0
  private activeRequester: TimelineActiveRequester | undefined
  private activeRequesterActionId: number | undefined
  private readAbort: AbortController | undefined
  private readToken = 0
  private refreshLoop: Promise<void> | undefined
  private refreshQueued = false
  private refreshForced = false

  constructor(deps: TimelineControllerDeps) {
    this.deps = deps
    if (deps.port !== undefined) this.settings = deps.port.settings.read()
    const port = deps.port
    if (port === undefined) return
    this.unsubscribers.push(port.settings.subscribe(() => { this.onSettingsInvalidated() }))
    this.unsubscribers.push(deps.pluginManager.subscribeInvalidation(() => { this.onExternalInvalidation() }))
    if (deps.connectionGeneration !== undefined) {
      let observed = deps.connectionGeneration.getSnapshot()
      this.unsubscribers.push(deps.connectionGeneration.subscribe(() => {
        const next = deps.connectionGeneration!.getSnapshot()
        if (Object.is(next, observed)) return
        observed = next
        this.cancelInFlightRead()
        this.syncFaceSubscription()
        this.invalidateAndRefresh()
      }))
    }
    this.unsubscribers.push(deps.subscribeOwnership(() => { this.onContextChanged() }))
    this.unsubscribers.push(deps.subscribeViewer(() => { this.onContextChanged() }))
    this.unsubscribers.push(deps.subscribeSide(() => { this.onContextChanged() }))
    this.onContextChanged()
  }

  private availablePort(): TimelinePort | undefined {
    return this.deps.port
  }

  /** Attach the mounted surface presentation. */
  attach(presentation: TimelinePresentation): void {
    if (this.presentation !== undefined && this.presentation !== presentation) {
      this.presentation.retire()
    }
    this.presentation = presentation
    presentation.present()
  }

  /** Detach one presentation (idempotent). */
  detach(presentation: TimelinePresentation): void {
    if (this.presentation !== presentation) return
    this.presentation = undefined
    if (this.overlayOpen) this.retireOverlay()
  }

  /** Whether the optional Timeline capability port exists. */
  isAvailable(): boolean {
    return !this.disposed && this.availablePort() !== undefined
  }

  /** The current display subject. */
  currentSubject(): TimelineSubject | undefined {
    return this.subject
  }

  /** Whether the current display subject may write Timeline actions. */
  isWritable(): boolean {
    const subject = this.subject
    if (this.disposed || subject === undefined) return false
    return subject.kind === 'main' || (subject.kind === 'side' && !subject.lockedCompanion)
  }

  /** Whether the current view has a resolvable active tree. */
  hasActiveTree(): boolean {
    if (this.state.kind !== 'ready') return false
    const view = this.state.view
    return view.activeTreeId !== null && view.trees.some(tree => tree.id === view.activeTreeId)
  }

  /** Whether the managed Timeline overlay is logically open. */
  isOverlayOpen(): boolean {
    return this.overlayOpen
  }

  /** The single dock summary for the active tree, when one exists. */
  dockSummary(): TimelineDockSummary | undefined {
    if (this.disposed || this.state.kind !== 'ready') return undefined
    const view = this.state.view
    if (view.activeTreeId === null) return undefined
    const tree = view.trees.find(item => item.id === view.activeTreeId)
    if (tree === undefined) return undefined
    const headless = peekTimelineHeadless()
    if (headless === undefined) return undefined
    const overall = headless.measureAll(tree.tasks, this.settings.segmentedProgress).get(null)
    return {
      treeId: tree.id,
      title: tree.title,
      progress: overall?.progress ?? 0,
      status: overall?.status ?? 'pending',
      ...(overall?.parts === undefined ? {} : { parts: overall.parts }),
    }
  }

  /** Read-only overlay snapshot consumed by the panel. */
  overlayState(): TimelineOverlayState {
    const state = this.state
    return {
      status: state.kind,
      view: state.kind === 'ready' ? state.view : undefined,
      errorMessage: state.kind === 'schema-error' || state.kind === 'rpc-error'
        ? state.message
        : state.kind === 'unavailable'
          ? state.reason === 'migration-required'
            ? 'This session projection requires migration before Timeline can be viewed.'
            : 'Timeline is unavailable for this session.'
          : undefined,
      settings: this.settings,
      writable: this.isWritable(),
      actionInFlight: this.actionInFlight,
      notice: this.notice,
      subjectKind: this.subject?.kind,
    }
  }

  /** Current settings snapshot (also useful to the dock formatter). */
  settingsSnapshot(): TimelineSettingsSnapshot {
    return this.settings
  }

  /** Open the overlay from the dock / Ctrl+T when an active tree exists. */
  openFromDock(): void {
    if (this.disposed || this.overlayOpen) return
    if (!this.hasActiveTree()) return
    if (this.presentation === undefined || !this.presentation.entryAllowed()) return
    this.openOverlayInternal()
  }

  /**
   * Official `/timeline` command success hook: open the overlay for the still
   * current subject even when no active tree exists, after proving the
   * authoritative projection is not absent.
   */
  openFromCommand(scope: LiveSessionScope): void {
    if (this.disposed || this.availablePort() === undefined) return
    const subject = this.resolveSubjectNow()
    if (subject === undefined || subject.sessionId !== scope.sessionId) return
    if (!this.deps.isScopeCurrent(scope)) return
    const key = subjectKeyOf(subject)
    this.deps.runOwned('timeline command open', async () => {
      if (this.disposed) return
      if (this.subjectKey !== key || !this.deps.isScopeCurrent(scope)) return
      if (this.state.kind === 'absent' || this.state.kind === 'unavailable' || this.state.kind === 'rpc-error') {
        await this.requestRefresh(true)
      }
      if (this.disposed || this.subjectKey !== key || !this.deps.isScopeCurrent(scope)) return
      const current = this.deps.resolveSubject()
      if (subjectKeyOf(current) !== key) return
      if (this.state.kind === 'absent') return
      if (this.overlayOpen) return
      if (this.presentation === undefined || !this.presentation.entryAllowed()) return
      this.openOverlayInternal()
    })
  }

  /** Close the overlay without cancelling admitted Host work. */
  closeOverlay(): void {
    if (!this.overlayOpen) return
    this.retireOverlay()
    this.present()
  }

  /** Dispatch one pause/resume request through the official requester. */
  requestSend(
    action: 'pause' | 'resume',
    tree: { readonly id: string; readonly title: string },
    task?: { readonly id: string; readonly title: string },
  ): void {
    this.dispatchAction(
      { kind: 'send', action, tree, ...(task === undefined ? {} : { task }) },
      undefined,
    )
  }

  /** Dispatch one priority change through the official requester. */
  requestPriority(tree: string, task: string, priority: TimelinePriority): void {
    this.dispatchAction({ kind: 'priority', tree, task, priority }, undefined)
  }

  /** Dispatch one discussion annotation; `onSettled(true)` clears the draft. */
  requestAnnotation(
    id: string,
    target: TimelineAnnotationTargetView,
    text: string,
    onSettled: (saved: boolean) => void,
  ): void {
    this.dispatchAction({ kind: 'annotate', id, target, text }, onSettled)
  }

  /** Release every subscription, in-flight read and pending action requester. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.readToken += 1
    this.overlayEpoch += 1
    this.actionSequence += 1
    this.actionInFlight = false
    this.overlayOpen = false
    this.refreshForced = false
    this.cancelInFlightRead()
    const unsubscribers = this.unsubscribers.splice(0)
    runSyncDisposalSteps('timeline controller disposal', [
      ...unsubscribers.map(unsubscribe => () => { unsubscribe() }),
      () => {
        this.faceUnsubscribe?.()
        this.faceUnsubscribe = undefined
        this.faceSessionId = undefined
        this.faceToken = undefined
      },
      () => {
        this.bindingObserverUnsubscribe?.()
        this.bindingObserverUnsubscribe = undefined
        this.observedBindingSessionId = undefined
      },
      () => { this.closeActiveRequester() },
      () => { this.presentation?.retire() },
    ])
    this.presentation = undefined
    this.state = { kind: 'absent' }
    this.notice = undefined
  }

  private resolveSubjectNow(): TimelineSubject | undefined {
    const subject = this.deps.resolveSubject()
    if (subject === undefined) {
      this.subject = undefined
      this.subjectKey = undefined
      return undefined
    }
    this.subject = subject
    this.subjectKey = subjectKeyOf(subject)
    return subject
  }

  private onContextChanged(): void {
    if (this.disposed) return
    const previousKey = this.subjectKey
    const previousSubject = this.subject
    const next = this.resolveSubjectNow()
    const nextKey = subjectKeyOf(next)
    const changed = previousKey !== nextKey
      || (previousSubject !== undefined && next !== undefined
        && previousSubject.lockedCompanion !== next.lockedCompanion)
    if (changed) {
      this.resetSubjectState()
      this.present()
      if (next === undefined) {
        return
      }
    }
    this.syncBindingObserver()
    this.syncFaceSubscription()
    this.invalidateAndRefresh()
  }

  private resetSubjectState(): void {
    this.readToken += 1
    this.cancelInFlightRead()
    this.actionSequence += 1
    this.actionInFlight = false
    this.closeActiveRequester()
    this.overlayOpen = false
    this.overlayEpoch += 1
    this.notice = undefined
    this.state = { kind: 'absent' }
    this.faceUnsubscribe?.()
    this.faceUnsubscribe = undefined
    this.faceSessionId = undefined
    this.faceToken = undefined
    this.refreshForced = false
  }

  private cancelInFlightRead(): void {
    this.readAbort?.abort()
    this.readAbort = undefined
  }

  private syncBindingObserver(): void {
    const subject = this.subject
    const sessionId = subject?.sessionId
    if (sessionId === this.observedBindingSessionId) return
    this.bindingObserverUnsubscribe?.()
    this.bindingObserverUnsubscribe = undefined
    this.observedBindingSessionId = sessionId
    if (sessionId === undefined) return
    this.bindingObserverUnsubscribe = this.deps.observeMainBinding(sessionId, () => {
      if (this.disposed) return
      this.syncFaceSubscription()
      this.invalidateAndRefresh()
    })
  }

  private syncFaceSubscription(): void {
    const port = this.availablePort()
    const subject = this.subject
    if (port === undefined || subject === undefined) {
      this.faceUnsubscribe?.()
      this.faceUnsubscribe = undefined
      this.faceSessionId = undefined
      this.faceToken = undefined
      return
    }
    if (this.faceSessionId === subject.sessionId
      && this.faceUnsubscribe !== undefined
      && this.deps.isTransportTokenCurrent(subject.sessionId, this.faceToken)) return
    this.faceUnsubscribe?.()
    this.faceUnsubscribe = undefined
    this.faceSessionId = undefined
    this.faceToken = undefined
    const token = this.deps.captureTransportToken(subject.sessionId)
    const unsubscribe = port.subscribeFaceInvalidation(subject.sessionId, () => {
      if (this.disposed) return
      this.invalidateAndRefresh()
    })
    if (unsubscribe === undefined) return
    this.faceUnsubscribe = unsubscribe
    this.faceSessionId = subject.sessionId
    this.faceToken = token
  }

  private onSettingsInvalidated(): void {
    if (this.disposed) return
    const port = this.availablePort()
    if (port === undefined) return
    const next = port.settings.read()
    if (!settingsEqual(this.settings, next)) {
      this.settings = next
      this.present()
    }
    this.invalidateAndRefresh()
  }

  private onExternalInvalidation(): void {
    if (this.disposed) return
    this.invalidateAndRefresh()
  }

  private shouldRead(): boolean {
    const port = this.availablePort()
    if (port === undefined) return false
    const subject = this.subject
    if (subject === undefined) return false
    if (port.available()) return true
    if (port.hasFaceSnapshot(subject.sessionId)) return true
    if (this.state.kind !== 'absent' || this.overlayOpen) return true
    return false
  }

  private invalidateAndRefresh(): void {
    if (this.disposed) return
    if (!this.shouldRead()) return
    this.deps.runOwned('timeline refresh', async () => {
      await this.requestRefresh()
    })
  }

  private requestRefresh(force = false): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (force) this.refreshForced = true
    if (this.refreshLoop !== undefined) {
      this.refreshQueued = true
      return this.refreshLoop
    }
    const loop = this.runRefreshLoop().finally(() => {
      if (this.refreshLoop === loop) this.refreshLoop = undefined
    })
    this.refreshLoop = loop
    return loop
  }

  private async runRefreshLoop(): Promise<void> {
    do {
      const forced = this.refreshForced
      this.refreshForced = false
      this.refreshQueued = false
      if (!this.disposed && (forced || this.shouldRead())) {
        await this.performRefresh()
      }
    } while ((this.refreshQueued || this.refreshForced) && !this.disposed && (this.refreshForced || this.shouldRead()))
  }

  private async performRefresh(): Promise<void> {
    const port = this.availablePort()
    if (port === undefined || this.disposed) return
    const subject = this.resolveSubjectNow()
    if (subject === undefined) {
      this.applyState({ kind: 'absent' })
      return
    }
    const sessionId = subject.sessionId
    const key = subjectKeyOf(subject)
    const token = this.deps.captureTransportToken(sessionId)
    const generation = this.deps.connectionGeneration?.getSnapshot()
    const readToken = ++this.readToken
    const controller = new AbortController()
    this.cancelInFlightRead()
    this.readAbort = controller
    let outcome: TimelineReadOutcome
    try {
      outcome = await port.readFreshView(sessionId, controller.signal)
    } catch {
      outcome = { kind: 'rpc-error', message: UNAVAILABLE_NOTICE }
    }
    if (this.readAbort === controller) this.readAbort = undefined
    if (this.disposed || readToken !== this.readToken) return
    if (subjectKeyOf(this.deps.resolveSubject()) !== key || this.subjectKey !== key) return
    if (this.deps.connectionGeneration !== undefined
      && !Object.is(generation, this.deps.connectionGeneration.getSnapshot())) return
    if (!this.deps.isTransportTokenCurrent(sessionId, token)) return
    if (outcome.kind === 'cancelled') return
    if (outcome.kind === 'ready') {
      this.applyState({ kind: 'ready', view: outcome.view })
      return
    }
    if (outcome.kind === 'absent') {
      this.withdrawToAbsent()
      return
    }
    if (outcome.kind === 'schema-error') {
      this.applyState({ kind: 'schema-error', message: outcome.message })
      return
    }
    if (outcome.kind === 'unavailable') {
      this.applyState({ kind: 'unavailable', reason: outcome.reason })
      return
    }
    this.applyState({ kind: 'rpc-error', message: outcome.message })
  }

  private withdrawToAbsent(): void {
    if (this.overlayOpen) this.retireOverlay()
    this.closeActiveRequester()
    this.applyState({ kind: 'absent' })
  }

  private applyState(state: TimelineLoadState): void {
    this.state = state
    this.present()
  }

  private retireOverlay(): void {
    this.overlayOpen = false
    this.overlayEpoch += 1
    this.notice = undefined
    this.actionSequence += 1
    this.actionInFlight = false
    this.closeActiveRequester()
  }

  private openOverlayInternal(): void {
    this.overlayOpen = true
    this.overlayEpoch += 1
    this.notice = undefined
    this.present()
  }

  private closeActiveRequester(): void {
    const requester = this.activeRequester
    this.activeRequester = undefined
    this.activeRequesterActionId = undefined
    if (requester === undefined) return
    this.deps.runOwned('timeline close', async () => {
      await requester.close()
    })
  }

  private dispatchAction(
    action: TimelineTaskActionInput,
    onAnnotationSettled: ((saved: boolean) => void) | undefined,
  ): void {
    if (this.disposed) {
      onAnnotationSettled?.(false)
      return
    }
    const port = this.availablePort()
    if (port === undefined || !this.isWritable()) {
      this.reportNotice(UNAVAILABLE_NOTICE, 'error')
      onAnnotationSettled?.(false)
      return
    }
    if (this.actionInFlight) {
      onAnnotationSettled?.(false)
      return
    }
    if (this.state.kind !== 'ready') {
      this.reportNotice(UNAVAILABLE_NOTICE, 'error')
      onAnnotationSettled?.(false)
      return
    }
    const subject = this.resolveSubjectNow()
    if (subject === undefined) {
      this.reportNotice(UNAVAILABLE_NOTICE, 'error')
      onAnnotationSettled?.(false)
      return
    }
    const scope = this.deps.captureScope()
    if (scope === undefined || scope.sessionId !== subject.sessionId || !this.deps.isScopeCurrent(scope)) {
      this.reportNotice(UNAVAILABLE_NOTICE, 'error')
      onAnnotationSettled?.(false)
      return
    }
    const transportToken = this.deps.captureTransportToken(subject.sessionId)
    if (!this.deps.isTransportTokenCurrent(subject.sessionId, transportToken)) {
      this.reportNotice(UNAVAILABLE_NOTICE, 'error')
      onAnnotationSettled?.(false)
      return
    }
    const generation = this.deps.connectionGeneration?.getSnapshot()
    const key = subjectKeyOf(subject)
    const actionId = ++this.actionSequence
    this.actionInFlight = true
    this.notice = undefined
    this.present()

    const isCurrent = (): boolean => {
      if (this.disposed || actionId !== this.actionSequence || this.actionInFlight !== true) return false
      if (this.subjectKey !== key) return false
      const current = this.deps.resolveSubject()
      if (subjectKeyOf(current) !== key) return false
      if (!this.deps.isScopeCurrent(scope)) return false
      if (!this.deps.isTransportTokenCurrent(subject.sessionId, transportToken)) return false
      if (this.deps.connectionGeneration !== undefined
        && !Object.is(generation, this.deps.connectionGeneration.getSnapshot())) return false
      return true
    }

    this.deps.runOwned('timeline action', async () => {
      let result: Awaited<ReturnType<TimelinePort['executeAction']>> | undefined
      let failure: unknown
      try {
        result = await this.deps.withWriter(scope, async () => {
          if (!isCurrent()) throw new Error(UNAVAILABLE_NOTICE)
          return await port.executeAction({
            sessionId: subject.sessionId,
            assertCurrent: () => {
              if (!isCurrent()) throw new Error(UNAVAILABLE_NOTICE)
            },
            setActiveRequester: (requester) => {
              if (requester === undefined) {
                if (this.activeRequesterActionId === actionId) {
                  this.activeRequester = undefined
                  this.activeRequesterActionId = undefined
                }
                return
              }
              this.activeRequester = requester
              this.activeRequesterActionId = actionId
            },
          }, action)
        })
      } catch (error) {
        failure = error
      }
      if (this.disposed || actionId !== this.actionSequence) {
        if (result?.kind === 'annotate' || failure !== undefined) onAnnotationSettled?.(false)
        return
      }
      try {
        if (failure === undefined && result !== undefined) {
          await this.requestRefresh()
          if (this.disposed || actionId !== this.actionSequence) {
            if (result.kind === 'annotate') onAnnotationSettled?.(false)
            return
          }
          this.settleActionSuccess(action, result, onAnnotationSettled)
        } else {
          this.settleActionFailure(action, onAnnotationSettled)
        }
      } finally {
        if (actionId === this.actionSequence) {
          this.actionInFlight = false
          this.activeRequester = undefined
          this.activeRequesterActionId = undefined
        }
        this.present()
      }
    })
  }

  private settleActionSuccess(
    action: TimelineTaskActionInput,
    result: Awaited<ReturnType<TimelinePort['executeAction']>>,
    onAnnotationSettled: ((saved: boolean) => void) | undefined,
  ): void {
    if (result.kind === 'send' && action.kind === 'send') {
      let deliveryUnknown = result.promptDeliveryFailed
      if (!deliveryUnknown && this.state.kind === 'ready') {
        const headless = peekTimelineHeadless()
        if (headless !== undefined) {
          const target: TimelineControlTarget = action.task === undefined
            ? { kind: 'tree', tree: action.tree.id }
            : { kind: 'task', tree: action.tree.id, task: action.task.id }
          const latest = headless.latestControl(this.state.view.annotations, target)
          deliveryUnknown = latest?.control?.delivery === 'unknown'
        }
      }
      if (deliveryUnknown) {
        this.reportNotice('Request saved; delivery to conversation unconfirmed. Check the conversation before retrying.', 'error')
      } else {
        this.reportNotice(action.action === 'pause' ? 'Pause requested' : 'Continue requested', 'info')
      }
      return
    }
    if (result.kind === 'priority') {
      this.reportNotice('Priority updated', 'info')
      return
    }
    if (result.kind === 'annotate' && action.kind === 'annotate') {
      if (result.notified) {
        this.reportNotice('Discussion saved and posted to the conversation.', 'info')
        onAnnotationSettled?.(true)
      } else {
        this.reportNotice('Discussion saved. Notification was not confirmed; check the conversation.', 'error')
        onAnnotationSettled?.(true)
      }
    }
  }

  private settleActionFailure(
    action: TimelineTaskActionInput,
    onAnnotationSettled: ((saved: boolean) => void) | undefined,
  ): void {
    if (action.kind === 'send') {
      this.reportNotice('Could not confirm the request. Check the conversation before retrying.', 'error')
      return
    }
    if (action.kind === 'priority') {
      this.reportNotice('Could not confirm the priority change. Check the current value before retrying.', 'error')
      return
    }
    this.reportNotice('Could not confirm the save. Your draft is retained; check for a saved discussion before retrying.', 'error')
    onAnnotationSettled?.(false)
  }

  private reportNotice(text: string, kind: 'info' | 'error'): void {
    this.notice = { text, kind }
    this.deps.notify(text, kind)
    this.present()
  }

  private present(): void {
    if (this.disposed) return
    this.presentation?.present()
  }
}
