/**
 * The application-level Main Session Worktree controller.
 *
 * It owns the single capability hint, the live `worktreeUi` follow, the
 * overlay page/draft/base-search state machine, and every explicit Host
 * action over the narrow {@link WorktreePort}. The Host worktree service and
 * its `worktreeUi` Remote are the only business authorities: this controller
 * keeps no second worktree state machine, never runs Git, and never retries an
 * indeterminate write.
 *
 * @module @xmoon76/dsh-pi-tui/app/worktree/controller
 */

import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { PluginManagerPort } from '../../runtime/plugin-manager-port.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { runSyncDisposalSteps } from '../../runtime/process/disposal.ts'
import type {
  WorktreeActionOutcome,
  WorktreeBases,
  WorktreeCleanup,
  WorktreeFollowHandle,
  WorktreePort,
  WorktreeReadOutcome,
  WorktreeUiState,
  WorktreeUiWorktree,
} from '../../runtime/worktree-port.ts'
import { SessionScopeSupersededError, type LiveSessionScope } from '../session/scope.ts'

/** The official worktree UI plugin module that proves the Host capability. */
export const WORKTREE_UI_MODULE = '@deepseek-ai/dsh-client-ui-worktree'

/** The same typing pause as the official base-branch list. */
const BASE_SEARCH_PAUSE_MS = 150

const UNAVAILABLE_TEXT = 'Worktree is unavailable for the current session'

/** One page the managed Worktree overlay paints. */
export type WorktreePanelPage =
  | 'setup'
  | 'bases'
  | 'name'
  | 'progress'
  | 'failed'
  | 'stopped'
  | 'missing'

export interface WorktreeNotice {
  readonly text: string
  readonly kind: 'info' | 'error'
}

/** The panel's read-only presentation DTO. */
export interface WorktreePanelView {
  readonly page: WorktreePanelPage
  readonly pending: boolean
  readonly notice: WorktreeNotice | undefined
  readonly state: WorktreeUiState
  readonly draftFrom: string | null
  readonly draftName: string | null
  readonly dirty: boolean
  readonly basesState: 'idle' | 'loading' | 'ready' | 'failed'
  readonly basesError: string | undefined
  readonly baseQuery: string
  readonly baseBases: WorktreeBases | undefined
  readonly baseLoading: boolean
  readonly baseError: string | undefined
  readonly renameRetry: boolean
}

/** The Dock's read-only presentation DTO. */
export interface WorktreeDockPresentation {
  readonly visible: boolean
  readonly title: string
  readonly subtitle?: string
  readonly action: 'none' | 'new' | 'manage' | 'requested'
  readonly tone?: 'normal' | 'error'
}

/** The renderer-side presentation sink. Exactly ONE surface is mounted. */
export interface WorktreePresentation {
  /** Commit the controller state to the dock and overlay. */
  present(): void
  /** The mounted surface is going away: close any overlay and dock rows. */
  retire(): void
  /** Whether a new overlay may open over the current surface chrome. */
  entryAllowed(): boolean
}

/** The controller's narrow injected dependencies (composition-owned). */
export interface WorktreeControllerDeps {
  readonly port: WorktreePort | undefined
  readonly pluginManager: PluginManagerPort
  readonly connectionGeneration?: {
    getSnapshot(): unknown | undefined
    subscribe(listener: () => void): () => void
  }
  readonly captureMainSessionId: () => string | undefined
  readonly observeMainBinding: (sessionId: string, listener: () => void) => () => void
  readonly isMainBindingOpen: (sessionId: string) => boolean
  readonly captureScope: () => LiveSessionScope | undefined
  readonly isScopeCurrent: (scope: LiveSessionScope) => boolean
  readonly captureTransportToken: (sessionId: string) => unknown
  readonly isTransportTokenCurrent: (sessionId: string, token: unknown) => boolean
  readonly isViewing: () => boolean
  readonly isSideActive: () => boolean
  readonly subscribeOwnership: (listener: () => void) => () => void
  readonly subscribeViewer: (listener: () => void) => () => void
  readonly subscribeSide: (listener: () => void) => () => void
  readonly withWriter: <T>(scope: LiveSessionScope, task: () => Promise<T>) => Promise<T>
  readonly withOrderedSessionWrite: <T>(scope: LiveSessionScope, task: () => Promise<T>) => Promise<T>
  readonly beginClientWrite: () => () => void
  readonly runOwned: (label: string, task: () => Promise<void>) => void
  readonly notify: (message: string, kind?: 'info' | 'error') => void
  readonly refreshCompletions: () => void
  readonly isCleanedUp?: () => boolean
}

interface ActiveFollow {
  readonly sessionId: string
  readonly generation: unknown
  readonly token: unknown
  readonly abort: AbortController
  readonly handle: WorktreeFollowHandle
  revisitInFlight: boolean
  revisitQueued: boolean
  pendingActionId: number | undefined
  stoppedAttemptKey: string | undefined
}

interface ActionContext {
  readonly sessionId: string
  readonly follow: ActiveFollow
  readonly scope: LiveSessionScope
  readonly token: unknown
  readonly overlayEpoch: number
}

interface ReadContext {
  readonly sessionId: string
  readonly follow: ActiveFollow
  readonly token: unknown
  readonly overlayEpoch: number
}

const HIDDEN_DOCK: WorktreeDockPresentation = { visible: false, title: '', action: 'none' }

function requestKey(request: { readonly from: string | null; readonly name: string | null } | null): string {
  return JSON.stringify([request?.from ?? null, request?.name ?? null])
}

function draftKey(from: string | null, name: string | null): string {
  return JSON.stringify([from, name])
}

/** The displayed base label: full local/remote refs drop their namespace; others stay verbatim. */
export function worktreeBranchLabel(ref: string | null): string {
  if (ref === null) return 'HEAD'
  for (const prefix of ['refs/heads/', 'refs/remotes/']) {
    if (ref.startsWith(prefix) && ref.length > prefix.length) return ref.slice(prefix.length)
  }
  return ref
}

function failureMessageOf(outcome: WorktreeActionOutcome): string | undefined {
  switch (outcome.kind) {
    case 'committed':
    case 'cancelled':
      return undefined
    case 'rejected':
    case 'unavailable':
    case 'denied':
    case 'indeterminate':
      return outcome.message
  }
}

function readFailureMessageOf(outcome: WorktreeReadOutcome<unknown>): string | undefined {
  switch (outcome.kind) {
    case 'ok':
    case 'cancelled':
      return undefined
    case 'unavailable':
    case 'denied':
    case 'failed':
      return outcome.message
  }
}

function errorOutcome(error: unknown): WorktreeActionOutcome {
  return { kind: 'indeterminate', message: safeErrorMessage(error) }
}

function phaseLabel(phase: 'fetch' | 'prepare' | 'checkout'): string {
  switch (phase) {
    case 'fetch':
      return 'Fetching'
    case 'prepare':
      return 'Preparing'
    case 'checkout':
      return 'Checking out'
  }
}

type DispatchResult =
  | { readonly kind: 'outcome'; readonly outcome: WorktreeActionOutcome }
  | { readonly kind: 'rename-failed'; readonly outcome: WorktreeActionOutcome }
  | { readonly kind: 'rename-completed'; readonly request: WorktreeActionOutcome; readonly retry: WorktreeActionOutcome }

export class WorktreeController {
  private readonly deps: WorktreeControllerDeps
  private readonly portAvailable: boolean
  private presentation: WorktreePresentation | undefined
  private disposed = false
  private capability = false
  private capabilityProbeToken = 0
  private readonly unsubscribers: Array<() => void> = []
  private readonly cleanupInvalidationListeners = new Set<() => void>()
  private observeBindingUnsubscribe: (() => void) | undefined
  private observedMainSessionId: string | undefined
  private activeFollow: ActiveFollow | undefined
  private state: WorktreeUiState | undefined
  private followProven = false
  private followToken = 0
  private advertised = false
  private overlayOpen = false
  private overlayEpoch = 0
  private page: 'setup' | 'bases' | 'name' = 'setup'
  private hostRequestKey = requestKey(null)
  private draftFrom: string | null = null
  private draftName: string | null = null
  private draftFromTouched = false
  private notice: WorktreeNotice | undefined
  private setupBases: WorktreeBases | undefined
  private basesState: 'idle' | 'loading' | 'ready' | 'failed' = 'idle'
  private basesError: string | undefined
  private basesAbort: AbortController | undefined
  private basesReadToken = 0
  private baseQuery = ''
  private baseBases: WorktreeBases | undefined
  private baseLoading = false
  private baseError: string | undefined
  private baseAbort: AbortController | undefined
  private baseTimer: ReturnType<typeof setTimeout> | undefined
  private baseReadToken = 0
  private renameRetry = false
  private actionToken = 0

  constructor(deps: WorktreeControllerDeps) {
    this.deps = deps
    const port = deps.port
    this.portAvailable = port !== undefined && port.available()
    if (!this.portAvailable) return
    this.unsubscribers.push(deps.pluginManager.subscribeInvalidation(() => {
      this.capability = false
      this.withdrawActionable()
      this.notifyCleanupInvalidation()
      this.afterStateChanged()
      this.probeCapability()
    }))
    if (deps.connectionGeneration !== undefined) {
      let observed = deps.connectionGeneration.getSnapshot()
      this.unsubscribers.push(deps.connectionGeneration.subscribe(() => {
        const next = deps.connectionGeneration!.getSnapshot()
        if (Object.is(next, observed)) return
        observed = next
        this.capability = false
        this.withdrawActionable()
        this.notifyCleanupInvalidation()
        this.afterStateChanged()
        this.probeCapability()
      }))
    }
    this.unsubscribers.push(deps.subscribeOwnership(() => this.onContextChanged()))
    this.unsubscribers.push(deps.subscribeViewer(() => this.onContextChanged()))
    this.unsubscribers.push(deps.subscribeSide(() => this.onContextChanged()))
    this.syncMainBindingObserver()
    this.probeCapability()
  }

  /** Attach the mounted renderer's presentation. */
  attach(presentation: WorktreePresentation): void {
    if (this.presentation !== undefined && this.presentation !== presentation) {
      this.presentation.retire()
    }
    this.presentation = presentation
  }

  /** Detach ONE presentation (idempotent). */
  detach(presentation: WorktreePresentation): void {
    if (this.presentation !== presentation) return
    this.presentation = undefined
    if (this.overlayOpen) this.closeOverlayInternal()
  }

  /** Whether the Dock has rows and `/worktree` is advertised. */
  isAdvertisedAvailable(): boolean {
    return this.contextAvailable() && this.dockSpec().visible
  }

  /** The Dock presentation for the current Main Session. */
  dockPresentation(): WorktreeDockPresentation {
    if (!this.contextAvailable()) return HIDDEN_DOCK
    return this.dockSpec()
  }

  /** The overlay's read-only presentation DTO (undefined while closed). */
  panelView(): WorktreePanelView | undefined {
    if (!this.overlayOpen || this.state === undefined) return undefined
    const derived = this.derivedPage(this.state)
    if (derived === undefined) return undefined
    const page = (derived === 'setup' && (this.page === 'bases' || this.page === 'name'))
      || (derived === 'failed' && this.page === 'name' && this.renameRetry && this.renameRetryAllowed(this.state))
      ? this.page
      : derived
    return {
      page,
      pending: this.isPending(),
      notice: this.notice,
      state: this.state,
      draftFrom: this.draftFrom,
      draftName: this.draftName,
      dirty: draftKey(this.draftFrom, this.draftName) !== this.hostDraftKey(this.state.worktree.request),
      basesState: this.basesState,
      basesError: this.basesError,
      baseQuery: this.baseQuery,
      baseBases: this.baseBases,
      baseLoading: this.baseLoading,
      baseError: this.baseError,
      renameRetry: this.renameRetry,
    }
  }

  /** Whether the managed Worktree overlay is logically open. */
  isOverlayOpen(): boolean {
    return this.overlayOpen
  }

  /**
   * The ONE shared Worktree entry used by the Dock, `app.worktree.open` and
   * bare `/worktree`. It checks the shared admission predicate, toggles an
   * already-open overlay closed, and opens the Setup/Requested page for the
   * live Main binding.
   */
  openEntry(): CommandResult {
    if (this.disposed) return { kind: 'error', text: UNAVAILABLE_TEXT }
    if (this.overlayOpen) {
      this.closeOverlay()
      return { kind: 'success' }
    }
    if (!this.isAdvertisedAvailable()) return { kind: 'error', text: UNAVAILABLE_TEXT }
    if (this.presentation === undefined || !this.presentation.entryAllowed()) {
      return { kind: 'success' }
    }
    const state = this.state!
    this.overlayOpen = true
    this.overlayEpoch += 1
    this.resetOverlayLocalState()
    this.page = 'setup'
    this.hostRequestKey = this.hostDraftKey(state.worktree.request)
    this.draftFrom = state.worktree.request?.from ?? null
    this.draftName = state.worktree.request?.name ?? null
    this.draftFromTouched = false
    this.afterStateChanged()
    this.revisitIfFollowed()
    if (this.derivedPage(state) === 'setup'
      && !(state.worktree.request !== null && state.worktree.blocker !== null)) {
      this.loadSetupBases()
    }
    return { kind: 'success' }
  }

  /** Close the overlay without aborting any admitted Host work. */
  closeOverlay(): void {
    if (!this.overlayOpen) return
    this.closeOverlayInternal()
    this.afterStateChanged()
  }

  /** Retire the overlay when the display subject is no longer a live Main binding. */
  retireIfStale(): void {
    if (!this.overlayOpen) return
    if (this.isAdvertisedAvailable()) return
    this.closeOverlay()
  }

  /** Focus In / explicit open: ask the Host to inspect the followed checkout again. */
  revisitIfFollowed(): void {
    if (this.disposed) return
    const follow = this.activeFollow
    if (follow === undefined || !this.followProven) return
    this.runRevisit(follow)
  }

  /** Enter the Base branch subpage. */
  openBasePage(): void {
    if (this.page !== 'setup' || this.state === undefined || this.deps.isViewing() || this.deps.isSideActive()) return
    if (!this.state.worktree.editable
      || this.state.worktree.created !== null
      || this.state.worktree.creation !== null
      || this.state.worktree.restoration !== null
      || this.state.worktree.waiting !== null) return
    this.page = 'bases'
    this.notice = undefined
    this.baseQuery = ''
    this.baseBases = this.setupBases
    this.baseError = undefined
    this.baseLoading = true
    this.loadBaseSearch('', { immediate: true, keepBases: this.setupBases !== undefined })
  }

  /** Update the Base search text; the read is debounced and abortable. */
  setBaseQuery(query: string): void {
    if (this.page !== 'bases' || this.baseQuery === query) return
    this.baseQuery = query
    this.baseLoading = true
    this.baseError = undefined
    this.loadBaseSearch(query, { immediate: query === '' })
  }

  /** Retry the current Base subpage read. */
  retryBaseRead(): void {
    if (this.page !== 'bases') return
    this.baseError = undefined
    this.baseLoading = true
    this.loadBaseSearch(this.baseQuery, { immediate: true })
  }

  /** Retry the Setup/Requested base listing. */
  retrySetupBases(): void {
    this.loadSetupBases()
  }

  /** Pick one full base ref into the local draft and return to Setup. */
  selectBase(ref: string): void {
    if (this.page !== 'bases' || this.isPending()) return
    this.draftFrom = ref
    this.draftFromTouched = true
    this.page = 'setup'
    this.notice = undefined
    this.cancelBaseWork()
    this.baseQuery = ''
    this.baseBases = undefined
    this.baseLoading = false
    this.baseError = undefined
    this.ensureSetupBasesLoaded()
    this.afterStateChanged()
  }

  /** Open the Name subpage (normal draft edit or failed rename-retry). */
  openNamePage(renameRetry = false): void {
    if (this.isPending() || this.state === undefined) return
    if (renameRetry) {
      const failure = this.state.worktree.failure
      const request = this.state.worktree.request
      if (this.state.worktree.waiting !== 'creation'
        || this.state.worktree.creation !== null
        || failure === null
        || !failure.exists
        || request === null
        || request.name === null) return
      this.renameRetry = true
      this.draftName = request.name
    } else {
      if (this.page !== 'setup' || this.state.worktree.waiting !== null) return
      this.renameRetry = false
    }
    this.page = 'name'
    this.notice = undefined
    this.afterStateChanged()
  }

  /** Commit the local Name input (or run the failed rename-and-retry sequence). */
  applyName(rawValue: string): void {
    if (this.page !== 'name' || this.isPending()) return
    const name = rawValue.trim() === '' ? null : rawValue
    if (!this.renameRetry) {
      this.draftName = name
      this.page = 'setup'
      this.notice = undefined
      this.afterStateChanged()
      return
    }
    const request = this.state?.worktree.request
    if (request === null || request === undefined) {
      this.renameRetry = false
      this.page = 'setup'
      this.afterStateChanged()
      return
    }
    const from = request.from
    this.runAction('worktree rename retry', 'ordered', async (ctx, port) => {
      let requestOutcome: WorktreeActionOutcome
      try {
        requestOutcome = await port.requestWorktree(ctx.sessionId, from, name)
      } catch (error) {
        return { kind: 'rename-failed', outcome: errorOutcome(error) }
      }
      if (requestOutcome.kind !== 'committed') {
        return { kind: 'rename-failed', outcome: requestOutcome }
      }
      if (!this.isActionContextCurrent(ctx)) {
        return { kind: 'rename-completed', request: requestOutcome, retry: { kind: 'cancelled' } }
      }
      let retryOutcome: WorktreeActionOutcome
      try {
        retryOutcome = await port.retryWorktree(ctx.sessionId, true)
      } catch (error) {
        retryOutcome = errorOutcome(error)
      }
      return { kind: 'rename-completed', request: requestOutcome, retry: retryOutcome }
    }, (result, stillCurrent, overlayStillCurrent, ctx) => {
      if (!stillCurrent) return
      if (result.kind === 'rename-failed') {
        const message = failureMessageOf(result.outcome)
        if (message !== undefined) this.reportActionFailure(message, overlayStillCurrent)
        return
      }
      if (result.kind !== 'rename-completed') return
      this.renameRetry = false
      this.page = 'setup'
      if (result.retry.kind === 'committed') this.clearStoppedMarker(ctx.follow)
      const failure = failureMessageOf(result.retry)
      if (failure !== undefined) this.reportActionFailure(failure, overlayStillCurrent)
    })
  }

  /** Return from a subpage without committing any local draft edit. */
  backSubpage(): void {
    if (this.page === 'bases') {
      this.cancelBaseWork()
      this.baseQuery = ''
      this.baseBases = undefined
      this.baseLoading = false
      this.baseError = undefined
      this.page = 'setup'
      this.notice = undefined
      this.ensureSetupBasesLoaded()
      this.afterStateChanged()
      return
    }
    if (this.page === 'name') {
      if (this.renameRetry) {
        this.renameRetry = false
        this.draftName = this.state?.worktree.request?.name ?? null
      }
      this.page = 'setup'
      this.notice = undefined
      this.afterStateChanged()
    }
  }

  /** Enable the requested worktree or apply changed Setup draft fields. */
  enableOrApply(): void {
    if (this.page !== 'setup' || this.isPending() || this.state === undefined) return
    if (this.state.worktree.waiting !== null || this.state.worktree.editable !== true) return
    if (this.basesState !== 'ready') return
    if (this.state.worktree.blocker !== null
      || this.state.checkout.state !== 'ready'
      || this.state.checkout.checkout.commit === null) return
    const request = this.state.worktree.request
    const dirty = draftKey(this.draftFrom, this.draftName) !== this.hostDraftKey(request)
    if (request !== null && !dirty) return
    const from = this.draftFrom
    const name = this.draftName
    this.runAction('worktree request', 'ordered', async (ctx, port) => {
      try {
        return { kind: 'outcome', outcome: await port.requestWorktree(ctx.sessionId, from, name) }
      } catch (error) {
        return { kind: 'outcome', outcome: errorOutcome(error) }
      }
    }, (result, stillCurrent, overlayStillCurrent, ctx) => {
      if (!stillCurrent || result.kind !== 'outcome') return
      if (result.outcome.kind === 'committed') {
        this.clearStoppedMarker(ctx.follow)
        if (overlayStillCurrent) this.closeOverlayInternal()
        return
      }
      const message = failureMessageOf(result.outcome)
      if (message !== undefined) this.reportActionFailure(message, overlayStillCurrent)
    })
  }

  /** Disable the open request (withdraw it so a waiting message proceeds). */
  disableWorktree(): void {
    if (this.isPending() || this.state === undefined) return
    if (this.state.worktree.request === null) return
    this.cancelWorktree()
  }

  /** Withdraw the open request through the ordered admission. */
  cancelWorktree(): void {
    if (this.isPending() || this.state === undefined || this.state.worktree.request === null) return
    this.runAction('worktree cancel', 'ordered', async (ctx, port) => {
      try {
        return { kind: 'outcome', outcome: await port.cancelWorktree(ctx.sessionId) }
      } catch (error) {
        return { kind: 'outcome', outcome: errorOutcome(error) }
      }
    }, (result, stillCurrent, overlayStillCurrent, ctx) => {
      if (!stillCurrent || result.kind !== 'outcome') return
      if (result.outcome.kind === 'committed') {
        this.clearStoppedMarker(ctx.follow)
        if (overlayStillCurrent) this.closeOverlayInternal()
        return
      }
      const message = failureMessageOf(result.outcome)
      if (message !== undefined) this.reportActionFailure(message, overlayStillCurrent)
    })
  }

  /** Stop the creation a message waits for; the request stays open. */
  stopCreation(): void {
    if (this.isPending() || this.state === undefined) return
    if (this.state.worktree.creation?.held !== true) return
    this.runAction('worktree stop creation', 'recovery', async (ctx, port) => {
      try {
        return { kind: 'outcome', outcome: await port.stopCreation(ctx.sessionId) }
      } catch (error) {
        return { kind: 'outcome', outcome: errorOutcome(error) }
      }
    }, (result, stillCurrent, overlayStillCurrent, ctx) => {
      if (!stillCurrent || result.kind !== 'outcome') return
      if (result.outcome.kind === 'committed') {
        const state = this.state
        if (state !== undefined && state.worktree.waiting === 'creation' && state.worktree.request !== null) {
          ctx.follow.stoppedAttemptKey = requestKey(state.worktree.request)
        }
        return
      }
      const message = failureMessageOf(result.outcome)
      if (message !== undefined) this.reportActionFailure(message, overlayStillCurrent)
    })
  }

  /** Retry the worktree a waiting message waits for. */
  retryWorktree(fetch: boolean): void {
    if (this.isPending() || this.state === undefined) return
    const state = this.state.worktree
    if (state.waiting !== 'creation' || state.creation !== null) return
    if (!fetch) {
      if (state.failure === null
        || state.failure.phase !== 'fetch'
        || state.failure.from?.startsWith('refs/remotes/') !== true) return
    }
    this.runAction('worktree retry', 'recovery', async (ctx, port) => {
      try {
        return { kind: 'outcome', outcome: await port.retryWorktree(ctx.sessionId, fetch) }
      } catch (error) {
        return { kind: 'outcome', outcome: errorOutcome(error) }
      }
    }, (result, stillCurrent, overlayStillCurrent, ctx) => {
      if (!stillCurrent || result.kind !== 'outcome') return
      if (result.outcome.kind === 'committed') {
        this.clearStoppedMarker(ctx.follow)
        return
      }
      const message = failureMessageOf(result.outcome)
      if (message !== undefined) this.reportActionFailure(message, overlayStillCurrent)
    })
  }

  /** Restore a missing created worktree at its recorded directory. */
  restoreWorktree(): void {
    if (this.isPending() || this.state === undefined) return
    const state = this.state.worktree
    if (state.missing === null || state.created === null || state.restoration !== null) return
    this.runAction('worktree restore', 'recovery', async (ctx, port) => {
      try {
        return { kind: 'outcome', outcome: await port.restoreWorktree(ctx.sessionId) }
      } catch (error) {
        return { kind: 'outcome', outcome: errorOutcome(error) }
      }
    }, (result, stillCurrent, overlayStillCurrent) => {
      if (!stillCurrent || result.kind !== 'outcome') return
      if (result.outcome.kind === 'committed') return
      const message = failureMessageOf(result.outcome)
      if (message !== undefined) this.reportActionFailure(message, overlayStillCurrent)
    })
  }

  /** Move the Session from its missing worktree back to the source checkout. */
  continueInProject(): void {
    if (this.isPending() || this.state === undefined) return
    const state = this.state.worktree
    if (state.missing === null || state.created === null || state.restoration !== null) return
    this.runAction('worktree continue in project', 'recovery', async (ctx, port) => {
      try {
        return { kind: 'outcome', outcome: await port.continueInProject(ctx.sessionId) }
      } catch (error) {
        return { kind: 'outcome', outcome: errorOutcome(error) }
      }
    }, (result, stillCurrent, overlayStillCurrent) => {
      if (!stillCurrent || result.kind !== 'outcome') return
      if (result.outcome.kind === 'committed') {
        if (overlayStillCurrent) this.closeOverlayInternal()
        return
      }
      const message = failureMessageOf(result.outcome)
      if (message !== undefined) this.reportActionFailure(message, overlayStillCurrent)
    })
  }

  /** Read the archive cleanup state for the selected archived Session. */
  worktreeCleanupAvailable(): boolean {
    return !this.disposed && this.portAvailable && this.capability
  }

  /** Subscribe to capability invalidation for the archived cleanup observation. */
  subscribeWorktreeCleanupInvalidation(listener: () => void): () => void {
    if (this.disposed) return () => {}
    this.cleanupInvalidationListeners.add(listener)
    return () => { this.cleanupInvalidationListeners.delete(listener) }
  }

  /** Read the archive cleanup state for the selected archived Session. */
  async worktreeCleanup(sessionId: string, revision: number | null): Promise<WorktreeReadOutcome<WorktreeCleanup | null>> {
    const port = this.deps.port
    if (!this.worktreeCleanupAvailable() || port === undefined || !port.available()) {
      return { kind: 'unavailable', message: UNAVAILABLE_TEXT }
    }
    return await port.worktreeCleanup(sessionId, revision)
  }

  /** Release every subscription, stream, timer and pending overlay. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.capability = false
    this.capabilityProbeToken += 1
    this.actionToken += 1
    this.presentation = undefined
    this.overlayOpen = false
    this.overlayEpoch += 1
    runSyncDisposalSteps('worktree controller disposal', [
      () => {
        for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe()
      },
      () => {
        this.observeBindingUnsubscribe?.()
        this.observeBindingUnsubscribe = undefined
        this.observedMainSessionId = undefined
      },
      () => { this.retireFollow() },
      () => { this.cancelBaseWork() },
      () => { this.resetOverlayLocalState() },
      () => {
        this.notifyCleanupInvalidation()
        this.cleanupInvalidationListeners.clear()
      },
    ])
    this.advertised = false
  }

  private contextAvailable(): boolean {
    if (this.disposed || !this.portAvailable || !this.capability) return false
    if (this.deps.isViewing() || this.deps.isSideActive()) return false
    const sessionId = this.deps.captureMainSessionId()
    if (sessionId === undefined) return false
    if (this.deps.connectionGeneration !== undefined && this.deps.connectionGeneration.getSnapshot() === undefined) return false
    if (!this.deps.isMainBindingOpen(sessionId)) return false
    const follow = this.activeFollow
    if (follow === undefined || follow.sessionId !== sessionId || !this.followProven || this.state === undefined) return false
    return this.deps.isTransportTokenCurrent(sessionId, follow.token)
  }

  private dockSpec(): WorktreeDockPresentation {
    const state = this.state
    if (state === undefined) return HIDDEN_DOCK
    const worktree = state.worktree
    if (worktree.creation !== null) {
      return { visible: true, title: `Worktree · ${phaseLabel(worktree.creation.phase)}…`, action: 'manage' }
    }
    if (worktree.restoration !== null) {
      return {
        visible: true,
        title: `Worktree · Restoring (${phaseLabel(worktree.restoration.phase)})…`,
        action: 'manage',
      }
    }
    if (worktree.waiting === 'creation' && worktree.failure !== null) {
      return {
        visible: true,
        title: 'Worktree · Failed',
        subtitle: '  Message waiting for worktree',
        action: 'manage',
        tone: 'error',
      }
    }
    if (worktree.waiting === 'creation' && worktree.failure === null) {
      const follow = this.activeFollow
      const stopped = follow !== undefined
        && follow.stoppedAttemptKey !== undefined
        && requestKey(worktree.request) === follow.stoppedAttemptKey
      return {
        visible: true,
        title: `Worktree · ${stopped ? 'Stopped' : 'Waiting'}`,
        subtitle: '  Message waiting for worktree',
        action: 'manage',
      }
    }
    if (worktree.missing !== null && worktree.created !== null) {
      return {
        visible: true,
        title: 'Worktree · Missing',
        ...(worktree.waiting === 'restoration' ? { subtitle: '  Message waiting for worktree' } : {}),
        action: 'manage',
        tone: 'error',
      }
    }
    if (worktree.editable && worktree.created === null) {
      if (worktree.request !== null) {
        return {
          visible: true,
          title: `Worktree Requested · ${worktreeBranchLabel(worktree.request.from)}`,
          action: 'requested',
        }
      }
      if (state.checkout.state === 'ready'
        && state.checkout.checkout.commit !== null
        && worktree.blocker === null) {
        return { visible: true, title: 'New Worktree', action: 'new' }
      }
    }
    return HIDDEN_DOCK
  }

  private derivedPage(state: WorktreeUiState): WorktreePanelPage | undefined {
    const worktree = state.worktree
    if (worktree.creation !== null || worktree.restoration !== null) return 'progress'
    if (worktree.waiting === 'creation') return worktree.failure !== null ? 'failed' : 'stopped'
    if (worktree.missing !== null && worktree.created !== null && worktree.restoration === null) return 'missing'
    if (worktree.editable
      && worktree.created === null
      && worktree.creation === null
      && worktree.restoration === null
      && worktree.waiting === null
      && (worktree.request !== null
        || (state.checkout.state === 'ready'
          && state.checkout.checkout.commit !== null
          && worktree.blocker === null))) return 'setup'
    return undefined
  }

  private renameRetryAllowed(state: WorktreeUiState): boolean {
    const worktree = state.worktree
    return worktree.waiting === 'creation'
      && worktree.creation === null
      && worktree.failure !== null
      && worktree.failure.exists
      && worktree.request !== null
      && worktree.request.name !== null
  }

  private hostDraftKey(request: { readonly from: string | null; readonly name: string | null } | null): string {
    return draftKey(request?.from ?? null, request?.name ?? null)
  }

  private syncMainBindingObserver(): void {
    const nextId = this.deps.captureMainSessionId()
    if (nextId === this.observedMainSessionId) return
    this.observeBindingUnsubscribe?.()
    this.observeBindingUnsubscribe = undefined
    this.observedMainSessionId = nextId
    if (nextId !== undefined) {
      this.observeBindingUnsubscribe = this.deps.observeMainBinding(nextId, () => {
        this.reconcileFollow()
      })
    }
  }

  private onContextChanged(): void {
    if (this.disposed) return
    this.syncMainBindingObserver()
    this.reconcileFollow()
  }

  private probeCapability(): void {
    if (this.disposed || !this.portAvailable) return
    const token = ++this.capabilityProbeToken
    this.deps.runOwned('worktree capability probe', async () => {
      let next = false
      try {
        const snapshot = await this.deps.pluginManager.snapshot()
        next = snapshot.plugins.some(row =>
          row.moduleName === WORKTREE_UI_MODULE && row.enabled === true && row.fiberPhase === 'active')
      } catch {
        next = false
      }
      if (this.disposed || token !== this.capabilityProbeToken) return
      const changed = next !== this.capability
      this.capability = next
      if (changed) this.notifyCleanupInvalidation()
      if (!next) {
        this.withdrawActionable()
      } else {
        this.reconcileFollow()
      }
      if (changed || next) this.afterStateChanged()
    })
  }

  private withdrawActionable(): void {
    this.retireFollow()
    this.closeOverlayInternal()
  }

  private notifyCleanupInvalidation(): void {
    for (const listener of [...this.cleanupInvalidationListeners]) listener()
  }

  private retireFollow(): void {
    const follow = this.activeFollow
    if (follow === undefined) return
    this.activeFollow = undefined
    this.followProven = false
    this.state = undefined
    this.followToken += 1
    if (!follow.abort.signal.aborted) follow.abort.abort()
    follow.handle.dispose()
  }

  private reconcileFollow(): void {
    if (this.disposed || !this.portAvailable || !this.capability) {
      const hadFollow = this.activeFollow !== undefined
      this.retireFollow()
      if (hadFollow) {
        this.closeOverlayInternal()
        this.afterStateChanged()
      }
      return
    }
    const sessionId = this.deps.captureMainSessionId()
    const generation = this.deps.connectionGeneration?.getSnapshot()
    const mainVisible = sessionId !== undefined
      && generation !== undefined
      && !this.deps.isViewing()
      && !this.deps.isSideActive()
      && this.deps.isMainBindingOpen(sessionId)
    const token = mainVisible ? this.deps.captureTransportToken(sessionId) : undefined
    const active = this.activeFollow
    let retired = false
    if (active !== undefined) {
      const current = mainVisible
        && sessionId !== undefined
        && active.sessionId === sessionId
        && Object.is(active.generation, generation)
        && this.deps.isTransportTokenCurrent(active.sessionId, active.token)
      if (!current) {
        this.retireFollow()
        retired = true
      }
    }
    if (!mainVisible || sessionId === undefined || generation === undefined || token === undefined) {
      if (retired) {
        this.closeOverlayInternal()
        this.afterStateChanged()
      }
      return
    }
    if (this.activeFollow !== undefined) return
    const port = this.deps.port
    if (port === undefined || !port.available()) return
    const abort = new AbortController()
    let handle: WorktreeFollowHandle
    try {
      handle = port.follow(sessionId, abort.signal)
    } catch {
      if (retired) {
        this.closeOverlayInternal()
        this.afterStateChanged()
      }
      return
    }
    const follow: ActiveFollow = {
      sessionId,
      generation,
      token,
      abort,
      handle,
      revisitInFlight: false,
      revisitQueued: false,
      pendingActionId: undefined,
      stoppedAttemptKey: undefined,
    }
    this.activeFollow = follow
    this.followProven = false
    this.state = undefined
    const followId = ++this.followToken
    this.closeOverlayInternal()
    this.afterStateChanged()
    this.deps.runOwned('worktree follow', async () => {
      try {
        for await (const state of handle) {
          if (this.disposed || this.activeFollow !== follow || this.followToken !== followId) return
          if (!this.isFollowCurrent(follow)) {
            this.onFollowLost(follow)
            return
          }
          this.followProven = true
          this.state = state
          this.applyStateUpdate(state)
          this.afterStateChanged()
        }
        if (this.activeFollow === follow && this.followToken === followId) this.onFollowLost(follow)
      } catch {
        if (this.activeFollow === follow && this.followToken === followId) this.onFollowLost(follow)
      }
    })
  }

  private isFollowCurrent(follow: ActiveFollow): boolean {
    if (this.disposed || !this.portAvailable || !this.capability) return false
    if (this.deps.isViewing() || this.deps.isSideActive()) return false
    if (this.deps.captureMainSessionId() !== follow.sessionId) return false
    if (!this.deps.isMainBindingOpen(follow.sessionId)) return false
    if (this.deps.connectionGeneration !== undefined
      && !Object.is(follow.generation, this.deps.connectionGeneration.getSnapshot())) return false
    return this.deps.isTransportTokenCurrent(follow.sessionId, follow.token)
  }

  private onFollowLost(follow: ActiveFollow): void {
    if (this.activeFollow !== follow) return
    this.retireFollow()
    this.closeOverlayInternal()
    this.afterStateChanged()
  }

  private applyStateUpdate(next: WorktreeUiState): void {
    const follow = this.activeFollow
    if (follow !== undefined && follow.stoppedAttemptKey !== undefined) {
      const worktree = next.worktree
      if (worktree.waiting !== 'creation'
        || worktree.failure !== null
        || requestKey(worktree.request) !== follow.stoppedAttemptKey) {
        follow.stoppedAttemptKey = undefined
      }
    }
    if (!this.overlayOpen) {
      this.hostRequestKey = this.hostDraftKey(next.worktree.request)
      return
    }
    const derived = this.derivedPage(next)
    if (derived === undefined) {
      this.closeOverlayInternal()
      return
    }
    const keepRenamePage = this.page === 'name' && this.renameRetry && this.renameRetryAllowed(next)
    if (derived !== 'setup' && !keepRenamePage && (this.page === 'bases' || this.page === 'name')) {
      this.cancelBaseWork()
      this.page = 'setup'
      this.renameRetry = false
      this.notice = undefined
    }
    if (this.page === 'setup' || this.page === 'bases' || this.page === 'name') {
      const previousHostKey = this.hostRequestKey
      if (draftKey(this.draftFrom, this.draftName) === previousHostKey) {
        this.draftFrom = next.worktree.request?.from ?? null
        this.draftName = next.worktree.request?.name ?? null
        this.draftFromTouched = false
      }
    }
    this.hostRequestKey = this.hostDraftKey(next.worktree.request)
    if (next.worktree.request === null
      && this.basesState === 'ready'
      && !this.draftFromTouched
      && this.setupBases !== undefined) {
      this.draftFrom = this.setupBases.current?.ref ?? null
    }
    if (this.renameRetry) {
      if (!this.renameRetryAllowed(next)) {
        this.renameRetry = false
        this.page = 'setup'
      }
    }
    if (derived === 'setup'
      && this.overlayOpen
      && this.basesState === 'idle'
      && !(next.worktree.request !== null && next.worktree.blocker !== null)) {
      this.loadSetupBases()
    }
  }

  private closeOverlayInternal(): void {
    if (!this.overlayOpen) return
    this.overlayOpen = false
    this.overlayEpoch += 1
    this.resetOverlayLocalState()
  }

  private resetOverlayLocalState(): void {
    this.cancelBaseWork()
    this.setupBases = undefined
    this.basesState = 'idle'
    this.basesError = undefined
    this.baseQuery = ''
    this.baseBases = undefined
    this.baseLoading = false
    this.baseError = undefined
    this.page = 'setup'
    this.renameRetry = false
    this.notice = undefined
    this.draftFrom = null
    this.draftName = null
    this.draftFromTouched = false
    this.hostRequestKey = requestKey(null)
  }

  private cancelBaseWork(): void {
    if (this.baseTimer !== undefined) {
      clearTimeout(this.baseTimer)
      this.baseTimer = undefined
    }
    this.baseReadToken += 1
    this.baseAbort?.abort()
    this.baseAbort = undefined
    const hadBasesRead = this.basesAbort !== undefined
    this.basesReadToken += 1
    this.basesAbort?.abort()
    this.basesAbort = undefined
    if (hadBasesRead && this.basesState === 'loading') {
      this.basesState = 'idle'
      this.basesError = undefined
    }
  }

  private ensureSetupBasesLoaded(): void {
    if (!this.overlayOpen
      || this.page !== 'setup'
      || this.basesState !== 'idle'
      || this.state === undefined
      || (this.state.worktree.request !== null && this.state.worktree.blocker !== null)) return
    this.loadSetupBases()
  }

  private isPending(): boolean {
    return this.activeFollow?.pendingActionId !== undefined
  }

  private clearStoppedMarker(follow: ActiveFollow | undefined = this.activeFollow): void {
    if (follow !== undefined) follow.stoppedAttemptKey = undefined
  }

  private syncAdvertised(): void {
    const next = this.isAdvertisedAvailable()
    if (next === this.advertised) return
    this.advertised = next
    this.deps.refreshCompletions()
  }

  private afterStateChanged(): void {
    if (this.disposed) return
    this.syncAdvertised()
    this.presentation?.present()
  }

  private captureReadContext(): ReadContext | undefined {
    const follow = this.activeFollow
    if (follow === undefined || !this.followProven || this.state === undefined) return undefined
    const sessionId = follow.sessionId
    if (this.deps.captureMainSessionId() !== sessionId || this.deps.isViewing() || this.deps.isSideActive()) return undefined
    const token = this.deps.captureTransportToken(sessionId)
    if (!this.deps.isTransportTokenCurrent(sessionId, token)) return undefined
    return { sessionId, follow, token, overlayEpoch: this.overlayEpoch }
  }

  private isReadContextCurrent(ctx: ReadContext): boolean {
    if (this.disposed || !this.overlayOpen || this.overlayEpoch !== ctx.overlayEpoch) return false
    return this.isActionContextBaseCurrent(ctx.sessionId, ctx.follow, ctx.token)
  }

  private isActionContextBaseCurrent(sessionId: string, follow: ActiveFollow, token: unknown): boolean {
    if (this.disposed || this.activeFollow !== follow || !this.followProven || this.state === undefined) return false
    if (this.deps.captureMainSessionId() !== sessionId) return false
    if (this.deps.isViewing() || this.deps.isSideActive()) return false
    if (!this.deps.isMainBindingOpen(sessionId)) return false
    const port = this.deps.port
    if (port === undefined || !port.available()) return false
    if (this.deps.connectionGeneration !== undefined
      && !Object.is(follow.generation, this.deps.connectionGeneration.getSnapshot())) return false
    return this.deps.isTransportTokenCurrent(sessionId, token)
  }

  private captureActionContext(): ActionContext | undefined {
    const follow = this.activeFollow
    if (follow === undefined || !this.followProven || this.state === undefined) return undefined
    const sessionId = follow.sessionId
    const token = this.deps.captureTransportToken(sessionId)
    if (!this.isActionContextBaseCurrent(sessionId, follow, token)) return undefined
    const scope = this.deps.captureScope()
    if (scope === undefined || scope.sessionId !== sessionId || !this.deps.isScopeCurrent(scope)) return undefined
    return { sessionId, follow, scope, token, overlayEpoch: this.overlayEpoch }
  }

  private isActionContextCurrent(ctx: ActionContext): boolean {
    if (!this.deps.isScopeCurrent(ctx.scope)) return false
    return this.isActionContextBaseCurrent(ctx.sessionId, ctx.follow, ctx.token)
  }

  private runAction(
    label: string,
    mode: 'ordered' | 'recovery',
    dispatch: (ctx: ActionContext, port: WorktreePort) => Promise<DispatchResult>,
    settle: (result: DispatchResult, stillCurrent: boolean, overlayStillCurrent: boolean, ctx: ActionContext) => void,
  ): void {
    if (this.isPending()) return
    const ctx = this.captureActionContext()
    const port = this.deps.port
    if (ctx === undefined || port === undefined || !port.available()) {
      if (this.overlayOpen) {
        this.notice = { text: UNAVAILABLE_TEXT, kind: 'error' }
        this.afterStateChanged()
      } else {
        this.deps.notify(UNAVAILABLE_TEXT, 'error')
      }
      return
    }
    const actionId = ++this.actionToken
    const overlayEpoch = this.overlayEpoch
    ctx.follow.pendingActionId = actionId
    this.notice = undefined
    this.afterStateChanged()
    this.deps.runOwned(label, async () => {
      let result: DispatchResult
      let dispatched = false
      const releaseWrite = mode === 'recovery' ? this.deps.beginClientWrite() : undefined
      try {
        const task = async (): Promise<DispatchResult> => {
          if (!this.isActionContextCurrent(ctx)) throw new SessionScopeSupersededError()
          dispatched = true
          return await dispatch(ctx, port)
        }
        if (mode === 'ordered') {
          result = await this.deps.withOrderedSessionWrite(ctx.scope, task)
        } else {
          result = await this.deps.withWriter(ctx.scope, task)
        }
      } catch (error) {
        if (error instanceof SessionScopeSupersededError) {
          result = { kind: 'outcome', outcome: { kind: 'cancelled' } }
        } else {
          result = { kind: 'outcome', outcome: errorOutcome(error) }
        }
      } finally {
        releaseWrite?.()
      }
      if (this.disposed) return
      if (ctx.follow.pendingActionId === actionId) ctx.follow.pendingActionId = undefined
      const stillCurrent = this.isActionContextCurrent(ctx)
      const overlayStillCurrent = this.overlayOpen && this.overlayEpoch === overlayEpoch
      if (stillCurrent) {
        settle(result, true, overlayStillCurrent, ctx)
      } else if (dispatched && this.deps.captureMainSessionId() === ctx.sessionId) {
        this.notifyDetachedOutcome(result)
      }
      this.afterStateChanged()
    })
  }

  private notifyDetachedOutcome(result: DispatchResult): void {
    if (result.kind === 'rename-completed') {
      if (result.retry.kind === 'committed') return
      const reason = failureMessageOf(result.retry)
      this.deps.notify(
        reason === undefined
          ? 'The Worktree request was updated, but the retry did not complete because the Session changed.'
          : `The Worktree request was updated, but the retry did not complete: ${reason}`,
        'error',
      )
      return
    }
    const outcome = result.outcome
    if (outcome.kind !== 'rejected'
      && outcome.kind !== 'unavailable'
      && outcome.kind !== 'denied'
      && outcome.kind !== 'indeterminate') return
    const message = failureMessageOf(outcome)
    if (message !== undefined) this.deps.notify(message, 'error')
  }

  private reportActionFailure(message: string, overlayStillCurrent: boolean): void {
    if (overlayStillCurrent) {
      this.notice = { text: message, kind: 'error' }
    } else {
      this.deps.notify(message, 'error')
    }
  }

  private loadSetupBases(): void {
    if (!this.overlayOpen) return
    this.basesAbort?.abort()
    const abort = new AbortController()
    this.basesAbort = abort
    const token = ++this.basesReadToken
    const ctx = this.captureReadContext()
    const port = this.deps.port
    if (ctx === undefined || port === undefined || !port.available()) {
      this.basesState = 'failed'
      this.basesError = UNAVAILABLE_TEXT
      this.afterStateChanged()
      return
    }
    this.basesState = 'loading'
    this.setupBases = undefined
    this.basesError = undefined
    this.afterStateChanged()
    this.deps.runOwned('worktree bases', async () => {
      let outcome: WorktreeReadOutcome<WorktreeBases>
      try {
        outcome = await port.worktreeBases(ctx.sessionId, '', abort.signal)
      } catch (error) {
        outcome = { kind: 'failed', message: safeErrorMessage(error) }
      }
      if (this.disposed || token !== this.basesReadToken || !this.isReadContextCurrent(ctx)) return
      if (outcome.kind === 'ok') {
        this.setupBases = outcome.value
        this.basesState = 'ready'
        this.basesError = undefined
        if (this.state?.worktree.request === null && !this.draftFromTouched) {
          this.draftFrom = outcome.value.current?.ref ?? null
        }
      } else if (outcome.kind === 'cancelled') {
        this.basesState = 'failed'
        this.basesError = 'Base branch read was cancelled'
      } else {
        this.basesState = 'failed'
        this.basesError = readFailureMessageOf(outcome) ?? UNAVAILABLE_TEXT
      }
      this.afterStateChanged()
    })
  }

  private loadBaseSearch(
    query: string,
    options: { readonly immediate?: boolean; readonly keepBases?: boolean },
  ): void {
    if (this.baseTimer !== undefined) {
      clearTimeout(this.baseTimer)
      this.baseTimer = undefined
    }
    this.baseReadToken += 1
    this.baseAbort?.abort()
    this.baseAbort = undefined
    const token = this.baseReadToken
    if (!this.overlayOpen || this.page !== 'bases') return
    const ctx = this.captureReadContext()
    const port = this.deps.port
    if (ctx === undefined || port === undefined || !port.available()) {
      this.baseLoading = false
      this.baseError = UNAVAILABLE_TEXT
      this.afterStateChanged()
      return
    }
    if (options.keepBases !== true) this.baseBases = undefined
    const abort = new AbortController()
    this.baseAbort = abort
    const delay = options.immediate === true || query === '' ? 0 : BASE_SEARCH_PAUSE_MS
    this.baseLoading = true
    this.baseError = undefined
    this.afterStateChanged()
    this.baseTimer = setTimeout(() => {
      this.baseTimer = undefined
      if (this.disposed || token !== this.baseReadToken) return
      this.deps.runOwned('worktree base search', async () => {
        let outcome: WorktreeReadOutcome<WorktreeBases>
        try {
          outcome = await port.worktreeBases(ctx.sessionId, query, abort.signal)
        } catch (error) {
          outcome = { kind: 'failed', message: safeErrorMessage(error) }
        }
        if (this.disposed || token !== this.baseReadToken || !this.isReadContextCurrent(ctx)) return
        if (this.page !== 'bases' || this.baseQuery !== query) return
        this.baseLoading = false
        if (outcome.kind === 'ok') {
          this.baseBases = outcome.value
          this.baseError = undefined
        } else if (outcome.kind === 'cancelled') {
          this.baseError = 'Base branch read was cancelled'
        } else {
          this.baseError = readFailureMessageOf(outcome) ?? UNAVAILABLE_TEXT
        }
        this.afterStateChanged()
      })
    }, delay)
  }

  private runRevisit(follow: ActiveFollow): void {
    if (this.disposed || follow !== this.activeFollow) return
    if (follow.revisitInFlight) {
      follow.revisitQueued = true
      return
    }
    const port = this.deps.port
    if (port === undefined || !port.available()) return
    follow.revisitInFlight = true
    this.deps.runOwned('worktree revisit', async () => {
      try {
        if (follow === this.activeFollow && !this.disposed && port.available()) {
          await port.revisit(follow.sessionId, follow.abort.signal)
        }
      } catch {
        // Revisit is an ACK-only inspection request; the follow stream remains
        // the sole state authority and a failed ACK is never retried here.
      } finally {
        follow.revisitInFlight = false
        const again = follow.revisitQueued
        follow.revisitQueued = false
        if (again && follow === this.activeFollow && this.followProven && !this.disposed) {
          this.runRevisit(follow)
        }
      }
    })
  }
}
