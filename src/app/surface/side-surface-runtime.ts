/**
 * SideSurfaceController: the ONE application owner of the fullscreen side
 * conversation lifetime.
 *
 * A side conversation is an independent Host Session (`origin === 'side'`),
 * never a subagent child. The controller owns:
 *
 * - the active side's retained Remote view, transcript fold, independent
 *   window controller, stats fold, streaming previews and compaction phase;
 * - the mutually exclusive secondary-view lifetime (never mounted beside a
 *   subagent viewer), the parent-main projection and the draft handoff;
 * - the `archiveUnused` single-Host-authority lifecycle, bounded at process
 *   exit;
 * - the Side write fence (`withSideWriter`) and subject-change notifications
 *   for interaction delivery and exit-intent currentness.
 *
 * @module @xmoon76/dsh-pi-tui/app/surface/side-surface-runtime
 */

import { randomUUID } from 'node:crypto'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { AssistantLiveInput } from '../../runtime/assistant-stream-port.ts'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { runDetached } from '../../runtime/process/tasks.ts'
import type { PendingInputReader } from '../../runtime/pending-input-reader-port.ts'
import type { SessionWriter, WriteOutcome } from '../../runtime/session-writer-port.ts'
import type { SidechatArchiveUnusedOutcome, SidechatPort } from '../../runtime/sidechat-port.ts'
import type { SessionScope, LiveSessionScope } from '../session/scope.ts'
import { SessionScopeSupersededError } from '../session/scope.ts'
import { SessionArchivedAdmissionError, sessionArchivedAdmissionNotice } from '../session/archive-admission.ts'
import { StatsFolder } from '../../domain/status/stats.ts'
import { TranscriptFolder } from '../../domain/transcript/folder.ts'
import { TranscriptWindowController } from '../../domain/transcript/window.ts'
import { eligibleFinalAssistant } from '../../domain/transcript/final-assistant.ts'
import type { SessionArchiveEligibility } from '../../runtime/session-workspace-facts-port.ts'
import {
  fullscreenOnlyCompanionRouter,
  type CompanionOpenRouter,
} from '../companion/open-router.ts'
import { foldCompactionEvent, compactionBracketFromLog, type CompactionPhase } from './compaction-presentation.ts'
import {
  applyAssistantLiveInput,
  type SessionPresentationEvent,
  TRANSCRIPT_WINDOW_STEP,
  TRANSCRIPT_WINDOW_TURNS,
} from './session-presentation.ts'
import {
  applyStreamingToolPreviewEvent,
  type StreamingToolPreview,
  type ToolSummaryKeys,
} from './streaming-tool-preparing.ts'
import type { RoutedSessionEvent, SurfaceRuntime, SurfaceViewedChildPresentation } from './runtime.ts'
import type { RemoteCompanionDraftCapability } from '../application-runtime.ts'
import { PI_TUI_COMPANION_DRAFT_MAX_TEXT_BYTES } from '../../runtime/remote/pi-tui-companion-draft-contract.ts'

/** The active side's stable write-fence identity. */
export interface ActiveSideRef {
  readonly sideSessionId: string
  readonly parentSessionId: string
  readonly viewerGeneration: number
}

/** The result vocabulary the command/event entrypoints render as notices. */
export interface SideOperationResult {
  readonly kind: 'success' | 'info' | 'error' | 'cancelled'
  readonly text?: string
}

/** Map one Side operation outcome onto the command result vocabulary, with
 *  normal-mode info notices explicitly owned at the composition boundary. */
export function mapSideCommandResult(
  result: SideOperationResult,
  notifyInfo?: (text: string) => void,
): CommandResult {
  if (result.kind === 'error') {
    return { kind: 'error', text: result.text ?? 'Side conversation failed.' }
  }
  if (result.kind === 'info' && result.text !== undefined && result.text !== '') {
    notifyInfo?.(result.text)
  }
  return { kind: 'success', ...(result.text === undefined || result.text === '' ? {} : { text: result.text }) }
}

/** One side snapshot read from the retained Remote view. */
export interface SideViewSnapshot<Event> {
  readonly durableEvents: readonly Event[]
  readonly liveInputs: readonly AssistantLiveInput[]
  readonly activity: 'idle' | 'running'
  readonly cwd: string
  readonly revision: number | undefined
  readonly hasMore?: boolean
  /** S3-R0 last-moment commit closure (identity + revision proof). */
  readonly commit?: (write: () => void) => boolean
}

/** The live sinks one side view publishes into the mounted surface. */
export interface SideViewLiveSinks<Event> {
  onDurableEvent(event: Event): void
  onLiveInput(input: AssistantLiveInput): void
  onWindowRefoldRequired(): void
  onSessionSnapshotChanged(): void
  onProjectionsChanged(changedKeys: readonly string[]): void
}

/** One acquired side view handle. Its release is idempotent and disposes any
 *  live ingress BEFORE releasing the retained Session reference. */
export interface SideView<Event> {
  readonly sideSessionId: string
  readonly parentSessionId: string
  readonly snapshot: SideViewSnapshot<Event>
  rehydrate(): Promise<SideViewSnapshot<Event> | undefined>
  loadOlder(): Promise<void>
  currentActivity(): 'idle' | 'running'
  subscribe(sinks: SideViewLiveSinks<Event>): { dispose(): void } | undefined
  release(): void
}

/** The narrow directory row facts the Side lifecycle reads. */
export interface SideSessionRowFacts {
  readonly origin?: 'subagent' | 'side' | 'rewind'
  readonly running: boolean
  readonly title?: string
}

/** The branch-specific Side view source (Remote in production). */
export interface SideViewSource<Event> {
  open(target: {
    readonly parentSessionId: string
    readonly sideSessionId: string
    readonly signal: AbortSignal
  }): Promise<SideView<Event> | undefined>
  pinGeneration(sessionId: string): { release(): void } | undefined
  withTransientOperationReference<T>(
    sessionId: string,
    signal: AbortSignal,
    task: () => Promise<T> | T,
  ): Promise<T>
  sessionRow(sessionId: string): SideSessionRowFacts | undefined
  subscribeSessions(listener: () => void): () => void
}

/** The side conversation's read model (the display-subject presentation
 *  authority; valid only while the side surface is mounted). */
export interface SideReadModel {
  readonly id: string
  readonly parentSessionId: string
  readonly parentTitle?: string
  readonly hasMore: boolean
  readonly activity: 'idle' | 'running'
  readonly compactionPhase: CompactionPhase
  readonly mainActivity: 'idle' | 'running' | 'waiting'
  readonly mainRunningElapsedMs?: number
  readonly cwd: string
  readonly folder: TranscriptFolder
  readonly window: TranscriptWindowController
  readonly stats: StatsFolder
  readonly previews: Map<string, StreamingToolPreview>
  readonly queuedCount: number
}

/** The composition capabilities the Side controller consumes. */
export interface SideSurfaceDeps<Event extends SessionPresentationEvent & RoutedSessionEvent> {
  readonly surface: SurfaceRuntime<Event>
  readonly diag: Diag
  readonly isCleanedUp: () => boolean
  /** The runner lifetime signal (disposal/abort). */
  readonly signal: AbortSignal
  readonly sidechat: SidechatPort
  readonly sideView: SideViewSource<Event>
  readonly sessionWriter: SessionWriter
  readonly pendingInputReader: PendingInputReader
  readonly summaryKeys: ToolSummaryKeys
  readonly preparePrompt: (sessionId: string, text: string, requestId: string) => Promise<unknown>
  readonly copyToClipboard: (text: string) => Promise<boolean>
  readonly stripActionCardFences: (text: string) => string
  readonly workspaceArchive: {
    archiveState(sessionId: string): SessionArchiveEligibility
    subscribe(listener: () => void): () => void
  }
  readonly viewer: { isViewing(): boolean; exitView(): boolean }
  readonly parent: {
    captureScope(): SessionScope
    isScopeCurrent(scope: SessionScope): boolean
    currentSessionId(): string | undefined
    exists(sessionId: string): boolean
  }
  /** Re-derive the committed status/display subject (StatusRuntime.refresh). */
  readonly refreshStatus: () => void
  readonly restoreMainTranscriptAnchor: () => void
  readonly forwardedAnswerEligibility?: () => readonly {
    readonly sessionId: string
    readonly live?: boolean
  }[]
  readonly subscribeForwardedAnswerEligibility?: (listener: () => void) => () => void
  readonly notify: (text: string, kind?: 'info' | 'error') => void
  readonly now?: () => number
  /** The shared companion-open seam (PR 1); defaults to the fullscreen-only host. */
  readonly companionRouter?: CompanionOpenRouter
  /** Surface-tone hint for the split target payload. */
  readonly currentTheme?: () => 'dark' | 'light'
  /** The locked companion Side target, when this controller IS the companion. */
  readonly lockedCompanion?: {
    readonly parentSessionId: string
    readonly sideSessionId: string
    readonly onRequestExit: () => void
  }
  /** Companion Side only: the private cross-Pane main-draft relay capability. */
  readonly companionDraft?: RemoteCompanionDraftCapability
}

/** The Side controller as the rest of the application consumes it. */
export interface SideSurfaceController<Event> {
  read(): SideReadModel | undefined
  isActive(): boolean
  activeSideSessionId(): string | undefined
  activeSideRef(): ActiveSideRef | undefined
  isAttachedSession(sessionId: string): boolean
  isRefCurrent(ref: ActiveSideRef): boolean
  captureLiveScope(): LiveSessionScope | undefined
  ownsScope(scope: LiveSessionScope): boolean
  isScopeCurrent(scope: LiveSessionScope): boolean
  presentation(): SurfaceViewedChildPresentation<Event>
  pendingSubjectId(): string | undefined
  captureOwnerToken(): object | undefined
  isOwnerTokenCurrent(token: unknown): boolean
  withSideWriter<T>(ref: ActiveSideRef, task: () => Promise<T> | T): Promise<T>
  withScopeWriter<T>(scope: LiveSessionScope, task: () => Promise<T> | T): Promise<T>
  restoreDraft(ref: ActiveSideRef, text: string): 'merged-verbatim' | 'merged'
  setDraft(ref: ActiveSideRef, text: string): void
  interrupt(): Promise<WriteOutcome<undefined>>
  stopForExit(ref: ActiveSideRef, signal: AbortSignal): Promise<{ readonly kind: 'stopped' } | { readonly kind: 'unconfirmed'; readonly detail: string }>
  extendHistory(): Promise<void>
  subscribeSubjectChange(listener: () => void): () => void
  openNewSide(prompt?: string): Promise<SideOperationResult>
  openExistingSide(
    parentSessionId: string,
    sideSessionId: string,
    options?: { readonly forceFullscreen?: boolean },
  ): Promise<SideOperationResult>
  openLockedCompanion(parentSessionId: string, sideSessionId: string): Promise<SideOperationResult>
  toggle(): Promise<SideOperationResult>
  exitToMain(options?: { readonly restoreMainDraft?: boolean }): boolean
  quoteSideToMain(): Promise<SideOperationResult>
  lastSideAssistantText(ref?: ActiveSideRef, offset?: number): string | undefined
  teardownForSessionSwap(): void
  cleanupCreatedSidesOnExit(): Promise<void>
  cleanupLockedCompanionOnExit(): Promise<void>
  dispose(): void
}

interface ActiveSideState<Event> {
  ref: ActiveSideRef
  readonly parentScope: SessionScope
  readonly view: SideView<Event>
  readonly scope: LiveSessionScope
  readonly subject: object
  folder: TranscriptFolder
  window: TranscriptWindowController
  stats: StatsFolder
  previews: Map<string, StreamingToolPreview>
  activity: 'idle' | 'running'
  hasMore: boolean
  parentTitle: string | undefined
  cwd: string
  compactionPhase: CompactionPhase
  compactingId: string | undefined
  live: { dispose(): void } | undefined
}

interface PendingOpen {
  abort: AbortController
}

type OpenSideViewResult =
  | { readonly kind: 'opened-fullscreen' | 'opened-pane' | 'focused-existing' | 'deduped-in-flight' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'error'; readonly text: string }

export const SIDE_PLUGIN_INSTALL_MESSAGE =
  'Side conversations are unavailable. Install the side chat plugin with "dsh plugin add @deepseek-ai/dsh-client-ui-sidechat", then restart the Client to load it.'
export const ALREADY_IN_SIDE_MESSAGE =
  'Already in a side conversation; side conversations cannot be nested. Use Alt+S or /back to return to main.'
const ARCHIVE_TIMEOUT_MS = 1500
const LOCKED_COMPANION_ARCHIVE_TIMEOUT_MS = 2_000
const SIDE_VIEW_LOAD_MESSAGE =
  'Could not open the side conversation. Try again, or use /back to return to the main conversation.'

/** Create the Side surface controller over the composed application surface. */
export function createSideSurfaceController<Event extends SessionPresentationEvent & RoutedSessionEvent>(
  deps: SideSurfaceDeps<Event>,
): SideSurfaceController<Event> {
  let active: ActiveSideState<Event> | undefined
  let pendingOpen: PendingOpen | undefined
  const activeSideByParent = new Map<string, string>()
  const createdSideIds = new Set<string>()
  const indeterminateSubmitSideIds = new Set<string>()
  const subjectListeners = new Set<() => void>()
  const refreshedProjectionParents = new Set<string>()
  let mainRunningSince: number | undefined
  const activityListeners = new Set<() => void>()
  let refoldInFlight: { readonly target: ActiveSideState<Event>; readonly view: SideView<Event> } | undefined
  let refoldPending: { readonly target: ActiveSideState<Event>; readonly view: SideView<Event> } | undefined
  let cleanupPromise: Promise<void> | undefined
  let lockedCleanupPromise: Promise<void> | undefined
  let lockedCompanionMounted = false
  let disposed = false
  const now = deps.now ?? Date.now
  const companionRouter = deps.companionRouter ?? fullscreenOnlyCompanionRouter

  const emitSubjectChange = (): void => {
    for (const listener of [...subjectListeners]) {
      try {
        listener()
      } catch (error) {
        deps.diag.warn('side subject listener failed', { error: safeErrorMessage(error) })
      }
    }
  }

  const isParentCurrent = (scope: SessionScope, parentSessionId: string): boolean => {
    const locked = deps.lockedCompanion
    if (locked !== undefined) {
      return !disposed
        && !deps.isCleanedUp()
        && !deps.signal.aborted
        && parentSessionId === locked.parentSessionId
    }
    return !deps.isCleanedUp()
      && !deps.signal.aborted
      && scope.sessionId === parentSessionId
      && deps.parent.isScopeCurrent(scope)
      && deps.parent.currentSessionId() === parentSessionId
  }

  const isActiveView = (target: ActiveSideState<Event>, view: SideView<Event> = target.view): boolean =>
    !deps.isCleanedUp() && active === target && target.view === view

  const parentActivity = (parentSessionId: string): 'idle' | 'running' | 'waiting' => {
    const eligible = deps.forwardedAnswerEligibility?.() ?? []
    if (eligible.some(entry => entry.live === true && entry.sessionId === parentSessionId)) return 'waiting'
    return deps.sideView.sessionRow(parentSessionId)?.running === true ? 'running' : 'idle'
  }

  const sampleParentRunning = (parentSessionId: string): number | undefined => {
    if (parentActivity(parentSessionId) !== 'running') {
      mainRunningSince = undefined
      return undefined
    }
    if (mainRunningSince === undefined) mainRunningSince = now()
    return Math.max(0, now() - mainRunningSince)
  }

  const read = (): SideReadModel | undefined => {
    const current = active
    if (current === undefined) return undefined
    const mainActivity = parentActivity(current.ref.parentSessionId)
    const mainRunningElapsedMs = sampleParentRunning(current.ref.parentSessionId)
    const parentTitle = deps.sideView.sessionRow(current.ref.parentSessionId)?.title
    return {
      id: current.ref.sideSessionId,
      parentSessionId: current.ref.parentSessionId,
      ...(parentTitle === undefined ? {} : { parentTitle }),
      hasMore: current.hasMore,
      activity: current.activity,
      compactionPhase: current.compactionPhase,
      mainActivity,
      ...mainRunningElapsedMs === undefined ? {} : { mainRunningElapsedMs },
      cwd: current.cwd,
      folder: current.folder,
      window: current.window,
      stats: current.stats,
      previews: current.previews,
      queuedCount: deps.pendingInputReader.snapshot(current.ref.sideSessionId)?.items
        .filter(item => item.placement === 'queued').length ?? 0,
    }
  }

  const activeRefCurrent = (ref: ActiveSideRef): ActiveSideState<Event> | undefined => {
    const current = active
    if (current === undefined) return undefined
    if (current.ref !== ref) return undefined
    if (current.ref.viewerGeneration !== ref.viewerGeneration) return undefined
    if (deps.lockedCompanion !== undefined
      && current.ref.sideSessionId !== deps.lockedCompanion.sideSessionId) return undefined
    if (!isParentCurrent(current.parentScope, current.ref.parentSessionId)) return undefined
    return current
  }

  const removeActiveByChild = (childId: string): void => {
    for (const [parentId, sideId] of [...activeSideByParent.entries()]) {
      if (sideId === childId) activeSideByParent.delete(parentId)
    }
  }

  const ownsRefold = (work: { readonly target: ActiveSideState<Event>; readonly view: SideView<Event> }): boolean =>
    !deps.isCleanedUp() && active === work.target && work.target.view === work.view

  const rehydrateSide = async (work: { readonly target: ActiveSideState<Event>; readonly view: SideView<Event> }): Promise<void> => {
    if (!ownsRefold(work)) return
    const snapshot = await work.view.rehydrate()
    if (snapshot === undefined) return
    if (!ownsRefold(work)) return
    // Build the new folds BEFORE the synchronous commit closure so no
    // half-built state is ever visible to a concurrent reader.
    const nextFolder = new TranscriptFolder()
    nextFolder.hydrate(snapshot.durableEvents)
    const nextStats = new StatsFolder()
    nextStats.hydrate(snapshot.durableEvents)
    const nextPreviews = new Map<string, StreamingToolPreview>()
    for (const input of snapshot.liveInputs) {
      applyAssistantLiveInput(nextFolder, nextStats, nextPreviews, input, deps.summaryKeys)
    }
    const bracket = compactionBracketFromLog(snapshot.durableEvents)
    const commitWrite = (): void => {
      work.target.window.setTurns(nextFolder.groupedTurns())
      work.target.folder = nextFolder
      work.target.stats = nextStats
      work.target.previews = nextPreviews
      work.target.cwd = snapshot.cwd
      work.target.activity = snapshot.activity
      work.target.hasMore = snapshot.hasMore === true
      work.target.parentTitle = deps.sideView.sessionRow(work.target.ref.parentSessionId)?.title
      work.target.compactionPhase = bracket.phase
      work.target.compactingId = bracket.id
    }
    const committed = snapshot.commit === undefined
      ? (commitWrite(), true)
      : snapshot.commit(commitWrite)
    if (!committed) return
    if (refoldPending?.target === work.target && refoldPending.view === work.view) refoldPending = undefined
    deps.refreshStatus()
    deps.surface.repaint()
  }

  const pumpRefold = (): void => {
    if (refoldInFlight !== undefined) return
    const work = refoldPending
    if (work === undefined) return
    refoldPending = undefined
    refoldInFlight = work
    runDetached('side conversation refold', async () => {
      try {
        await rehydrateSide(work)
      } finally {
        if (refoldInFlight === work) refoldInFlight = undefined
        if (refoldPending !== undefined) pumpRefold()
      }
    }, { diag: deps.diag, sessionId: () => work.target.ref.sideSessionId })
  }

  const requestRefold = (work: { readonly target: ActiveSideState<Event>; readonly view: SideView<Event> }): void => {
    if (!ownsRefold(work)) return
    const busy = refoldInFlight
    if (busy?.target === work.target && busy.view === work.view) {
      refoldPending = work
      return
    }
    if (refoldPending?.target === work.target && refoldPending.view === work.view) return
    refoldPending = work
    pumpRefold()
  }

  /** Release the mounted side exactly once, in the required order: dispose
   *  the live ingress FIRST, then release the retained Session reference. */
  const releaseSide = (leaving: ActiveSideState<Event>): void => {
    const live = leaving.live
    leaving.live = undefined
    try {
      live?.dispose()
    } catch (error) {
      deps.diag.warn('side conversation live disposal failed', { error: safeErrorMessage(error) })
    }
    try {
      leaving.view.release()
    } catch (error) {
      deps.diag.warn('side conversation reference release failed', { error: safeErrorMessage(error) })
    }
  }

  const mountSide = (
    view: SideView<Event>,
    parentSessionId: string,
    parentScope: SessionScope,
  ): SideOperationResult => {
    const folder = new TranscriptFolder()
    folder.hydrate(view.snapshot.durableEvents)
    const stats = new StatsFolder()
    stats.hydrate(view.snapshot.durableEvents)
    const previews = new Map<string, StreamingToolPreview>()
    for (const input of view.snapshot.liveInputs) {
      applyAssistantLiveInput(folder, stats, previews, input, deps.summaryKeys)
    }
    const window = newSideWindow(folder)
    const bracket = compactionBracketFromLog(view.snapshot.durableEvents)
    const initialRef: ActiveSideRef = Object.freeze({
      sideSessionId: view.sideSessionId,
      parentSessionId,
      viewerGeneration: 0,
    })
    const subject = Object.freeze({ session: Object.freeze({ id: view.sideSessionId }) })
    const scope = { sessionId: view.sideSessionId, subject } as unknown as LiveSessionScope
    const parentTitle = deps.sideView.sessionRow(parentSessionId)?.title
    const target: ActiveSideState<Event> = {
      ref: initialRef,
      parentScope,
      view,
      scope,
      subject,
      folder,
      window,
      stats,
      previews,
      activity: view.snapshot.activity,
      hasMore: view.snapshot.hasMore === true,
      parentTitle,
      cwd: view.snapshot.cwd,
      compactionPhase: bracket.phase,
      compactingId: bracket.id,
      live: undefined,
    }
    active = target
    deps.surface.withdrawReplacedPresentation()
    deps.surface.repaint()
    deps.surface.app.setSideMode({
      parentSessionId,
      sideSessionId: view.sideSessionId,
      ...(parentTitle === undefined ? {} : { parentTitle }),
    })
    // A returning side gets a fresh viewer generation; publish the reference
    // with its real generation AFTER the app switch so async callers can pin
    // the exact mounted lifetime.
    const generation = deps.surface.app.getViewerGeneration()
    target.ref = Object.freeze({
      sideSessionId: view.sideSessionId,
      parentSessionId,
      viewerGeneration: generation,
    })
    deps.refreshStatus()
    deps.surface.refreshPendingInput()
    emitSubjectChange()
    const live = view.subscribe({
      onDurableEvent: (event) => {
        if (!isActiveView(target)) return
        const folded = foldCompactionEvent({ id: target.compactingId }, event as never)
        target.compactingId = folded.id
        if (folded.phase !== undefined) target.compactionPhase = folded.phase
        if (folded.clear) target.compactionPhase = 'idle'
        deps.surface.routeSessionEvent({ id: target.ref.sideSessionId }, event)
      },
      onLiveInput: (input) => {
        if (!isActiveView(target)) return
        applyAssistantLiveInput(target.folder, target.stats, target.previews, input, deps.summaryKeys)
        deps.surface.schedulePaint()
      },
      onWindowRefoldRequired: () => {
        if (!isActiveView(target)) return
        requestRefold({ target, view })
      },
      onSessionSnapshotChanged: () => {
        if (!isActiveView(target)) return
        target.activity = view.currentActivity()
        for (const listener of [...activityListeners]) listener()
        deps.refreshStatus()
        deps.surface.refreshPendingInput()
      },
      onProjectionsChanged: (changedKeys) => {
        if (!isActiveView(target)) return
        deps.refreshStatus()
        if (changedKeys.includes('inbox')) deps.surface.refreshPendingInput()
      },
    })
    if (active === target) target.live = live
    else live?.dispose()
    return { kind: 'success' }
  }

  const beginOpen = (): PendingOpen | undefined => {
    if (pendingOpen !== undefined) return undefined
    const next: PendingOpen = { abort: new AbortController() }
    pendingOpen = next
    return next
  }

  const finishOpen = (op: PendingOpen): void => {
    if (pendingOpen === op) pendingOpen = undefined
  }

  const openAlive = (op: PendingOpen): boolean =>
    pendingOpen === op && !op.abort.signal.aborted && !deps.isCleanedUp() && !deps.signal.aborted

  const openSideView = async (
    parentSessionId: string,
    sideSessionId: string,
    parentScope: SessionScope,
    op: PendingOpen,
    options?: { readonly forceFullscreen?: boolean },
  ): Promise<OpenSideViewResult> => {
    try {
      const signal = AbortSignal.any([deps.signal, op.abort.signal])
      let outcome: SideOperationResult | undefined
      const title = 'Side conversation'
      const theme = deps.currentTheme?.()
        ?? (deps.surface.app.currentTheme() === 'light' ? 'light' as const : 'dark' as const)
      const routerResult = await companionRouter.open({
        targetKey: `side:${parentSessionId}:${sideSessionId}`,
        panelId: 'side',
        slotClass: 'interactive',
        title,
        payload: { kind: 'side', parentSessionId, sideSessionId, title, theme },
        openFullscreen: async () => {
          let view: SideView<Event> | undefined
          try {
            view = await deps.sideView.open({ parentSessionId, sideSessionId, signal })
          } catch (error) {
            if (!openAlive(op)) {
              outcome = { kind: 'cancelled' }
              return
            }
            outcome = { kind: 'error', text: `${SIDE_VIEW_LOAD_MESSAGE} ${safeErrorMessage(error)}` }
            return
          }
          if (view === undefined) {
            outcome = { kind: 'cancelled' }
            return
          }
          if (!openAlive(op) || !isParentCurrent(parentScope, parentSessionId) || active !== undefined) {
            view.release()
            outcome = { kind: 'cancelled' }
            return
          }
          outcome = mountSide(view, parentSessionId, parentScope)
          if (outcome.kind === 'success'
            && parentActivity(parentSessionId) === 'running' && mainRunningSince === undefined) {
            mainRunningSince = now()
          }
          if (outcome.kind === 'success') activeSideByParent.set(parentSessionId, sideSessionId)
        },
      }, { ...options, signal })
      if (!openAlive(op) || !isParentCurrent(parentScope, parentSessionId)) {
        return { kind: 'cancelled' }
      }
      if (outcome !== undefined) {
        if (outcome.kind === 'error') return { kind: 'error', text: outcome.text ?? SIDE_VIEW_LOAD_MESSAGE }
        if (outcome.kind === 'cancelled') return { kind: 'cancelled' }
        return { kind: 'opened-fullscreen' }
      }
      if (routerResult.kind === 'opened-pane') {
        createdSideIds.delete(sideSessionId)
      }
      return { kind: routerResult.kind }
    } catch (error) {
      if (!openAlive(op)) return { kind: 'cancelled' }
      return { kind: 'error', text: `${SIDE_VIEW_LOAD_MESSAGE} ${safeErrorMessage(error)}` }
    } finally {
      finishOpen(op)
    }
  }

  const submitFirstPrompt = async (prompt: string): Promise<SideOperationResult> => {
    const current = active
    if (current === undefined) return { kind: 'cancelled' }
    if (prompt.trim() === '') return { kind: 'success' }
    const requestId = randomUUID()
    let prepared: unknown
    try {
      prepared = await deps.preparePrompt(current.ref.sideSessionId, prompt, requestId)
    } catch (error) {
      deps.surface.app.setSideDraft(current.ref.sideSessionId, prompt)
      return { kind: 'error', text: `Could not send the first side message: ${safeErrorMessage(error)}` }
    }
    let outcome: WriteOutcome
    try {
      outcome = await withSideWriter(current.ref, () =>
        deps.sessionWriter.prompt(current.ref.sideSessionId, prepared, 'queue'))
    } catch (error) {
      if (error instanceof SessionScopeSupersededError) {
        deps.surface.app.restoreSideDraft(current.ref.sideSessionId, prompt)
        return { kind: 'cancelled' }
      }
      deps.surface.app.setSideDraft(current.ref.sideSessionId, prompt)
      const text = error instanceof SessionArchivedAdmissionError
        ? sessionArchivedAdmissionNotice(error)
        : `Could not send the first side message: ${safeErrorMessage(error)}`
      return { kind: 'error', text }
    }
    if (outcome.kind === 'committed') {
      deps.surface.refreshPendingInput()
      return { kind: 'success' }
    }
    if (outcome.kind === 'indeterminate') {
      indeterminateSubmitSideIds.add(current.ref.sideSessionId)
      deps.surface.app.setSideDraft(current.ref.sideSessionId, prompt)
      deps.surface.refreshPendingInput()
      return {
        kind: 'error',
        text: 'The first side message was dispatched but its result is unknown — it was kept in the side draft; do not retry automatically.',
      }
    }
    deps.surface.app.setSideDraft(current.ref.sideSessionId, prompt)
    deps.surface.refreshPendingInput()
    if (outcome.kind === 'cancelled') return { kind: 'cancelled' }
    const detail = outcome.kind === 'rejected'
      ? outcome.error.message
      : outcome.reason
    return { kind: 'error', text: `Could not send the first side message: ${detail}` }
  }

  const submitFirstPromptToRemoteSide = async (
    sideSessionId: string,
    prompt: string,
  ): Promise<SideOperationResult> => {
    const withFallback = async (summary: string, uncertain = false): Promise<SideOperationResult> => {
      let copied = false
      try {
        copied = await deps.copyToClipboard(prompt)
      } catch (error) {
        deps.diag.warn('side first prompt clipboard fallback failed', { error: safeErrorMessage(error) })
      }
      if (!copied) {
        return {
          kind: 'error',
          text: `${summary}${uncertain ? ' Do not retry automatically.' : ''} Copying the prompt to the clipboard also failed.`,
        }
      }
      return {
        kind: 'error',
        text: `${summary}${uncertain ? ' Do not retry automatically.' : ''} The prompt was copied to the clipboard.`,
      }
    }
    const requestId = randomUUID()
    let prepared: unknown
    try {
      prepared = await deps.preparePrompt(sideSessionId, prompt, requestId)
    } catch (error) {
      return await withFallback(`Could not prepare the first side message: ${safeErrorMessage(error)}.`)
    }
    let outcome: WriteOutcome
    try {
      outcome = await deps.sideView.withTransientOperationReference(sideSessionId, deps.signal, () =>
        deps.sessionWriter.prompt(sideSessionId, prepared, 'queue'))
    } catch (error) {
      return await withFallback(`Could not send the first side message: ${safeErrorMessage(error)}.`)
    }
    if (outcome.kind === 'committed') {
      deps.surface.refreshPendingInput()
      return { kind: 'success' }
    }
    deps.surface.refreshPendingInput()
    if (outcome.kind === 'indeterminate') {
      return await withFallback(
        'The first side message was dispatched but its result is unknown.',
        true,
      )
    }
    const detail = outcome.kind === 'rejected'
      ? outcome.error.message
      : outcome.kind === 'cancelled'
        ? 'the request was cancelled before it was confirmed'
        : outcome.reason
    return await withFallback(`Could not send the first side message: ${detail}.`)
  }

  const openNewSide = async (prompt?: string): Promise<SideOperationResult> => {
    if (deps.lockedCompanion !== undefined) {
      return { kind: 'error', text: 'Side conversations are locked to this companion pane. Use /side quote or /back.' }
    }
    if (disposed || deps.isCleanedUp()) return { kind: 'error', text: 'The surface is shutting down.' }
    if (deps.sidechat.available() !== true) return { kind: 'error', text: SIDE_PLUGIN_INSTALL_MESSAGE }
    if (active !== undefined) return { kind: 'error', text: ALREADY_IN_SIDE_MESSAGE }
    if (deps.viewer.isViewing()) deps.viewer.exitView()
    const parentScope = deps.parent.captureScope()
    const parentSessionId = parentScope.sessionId
    if (parentSessionId === undefined) {
      return { kind: 'error', text: 'Open a conversation before starting a side conversation.' }
    }
    if (deps.workspaceArchive.archiveState(parentSessionId) !== 'current') {
      return { kind: 'error', text: 'The current conversation is archived or unavailable; return to an active conversation before starting a side conversation.' }
    }
    const op = beginOpen()
    if (op === undefined) return { kind: 'info', text: 'A side conversation is already opening.' }
    const signal = AbortSignal.any([deps.signal, op.abort.signal])
    let outcome: Awaited<ReturnType<SidechatPort['fork']>>
    try {
      outcome = await deps.sidechat.fork(parentSessionId, { titlePrefix: 'Side', signal })
    } catch (error) {
      finishOpen(op)
      return { kind: 'error', text: `Could not start a side conversation: ${safeErrorMessage(error)}` }
    }
    if (outcome.kind === 'cancelled') {
      finishOpen(op)
      return { kind: 'cancelled' }
    }
    if (outcome.kind === 'unavailable') {
      finishOpen(op)
      return { kind: 'error', text: SIDE_PLUGIN_INSTALL_MESSAGE }
    }
    if (outcome.kind !== 'forked' && outcome.kind !== 'forked-workspace-attach-failed') {
      finishOpen(op)
      const message = 'message' in outcome && typeof outcome.message === 'string' && outcome.message !== ''
        ? outcome.message
        : 'The side conversation could not be started.'
      return { kind: 'error', text: message }
    }
    const childId = outcome.sessionId
    // The Host already created the Side when fork resolves: track it BEFORE
    // any cancellation/currentness return so exit cleanup can never lose it.
    createdSideIds.add(childId)
    if (!openAlive(op) || !isParentCurrent(parentScope, parentSessionId)) {
      finishOpen(op)
      maybeArchiveUnused(childId)
      return { kind: 'cancelled' }
    }
    const attachWarning = outcome.kind === 'forked-workspace-attach-failed' ? outcome.message : undefined
    activeSideByParent.set(parentSessionId, childId)
    let listed: Awaited<ReturnType<SidechatPort['waitUntilListed']>>
    try {
      listed = await deps.sidechat.waitUntilListed(childId, signal)
    } catch (error) {
      finishOpen(op)
      maybeArchiveUnused(childId)
      return { kind: 'error', text: `Could not start a side conversation: ${safeErrorMessage(error)}` }
    }
    if (!openAlive(op) || !isParentCurrent(parentScope, parentSessionId)) {
      finishOpen(op)
      maybeArchiveUnused(childId)
      return { kind: 'cancelled' }
    }
    if (listed !== 'listed') {
      finishOpen(op)
      maybeArchiveUnused(childId)
      return listed === 'cancelled'
        ? { kind: 'cancelled' }
        : { kind: 'error', text: 'The side conversation could not be listed — check the connection and try again.' }
    }
    if (active !== undefined) {
      finishOpen(op)
      maybeArchiveUnused(childId)
      return { kind: 'error', text: ALREADY_IN_SIDE_MESSAGE }
    }
    const opened = await openSideView(parentSessionId, childId, parentScope, op)
    if (opened.kind === 'error') {
      maybeArchiveUnused(childId)
      return { kind: 'error', text: opened.text }
    }
    if (opened.kind === 'cancelled') {
      maybeArchiveUnused(childId)
      return { kind: 'cancelled' }
    }
    if (opened.kind === 'deduped-in-flight') {
      return { kind: 'info', text: 'A side conversation is already opening.' }
    }
    if (attachWarning !== undefined && attachWarning !== '') {
      deps.notify(`Side conversation opened, but its workspace could not be attached: ${attachWarning}. You can still continue chatting.`, 'error')
    }
    if (prompt !== undefined && prompt.trim() !== '') {
      return opened.kind === 'opened-pane'
        ? submitFirstPromptToRemoteSide(childId, prompt)
        : submitFirstPrompt(prompt)
    }
    return { kind: 'success' }
  }

  const openExistingSide = async (
    parentSessionId: string,
    sideSessionId: string,
    options?: { readonly forceFullscreen?: boolean },
  ): Promise<SideOperationResult> => {
    if (deps.lockedCompanion !== undefined) {
      return { kind: 'error', text: 'Side conversations are locked to this companion pane. Use /side quote or /back.' }
    }
    if (disposed || deps.isCleanedUp()) return { kind: 'error', text: 'The surface is shutting down.' }
    if (deps.sidechat.available() !== true) return { kind: 'error', text: SIDE_PLUGIN_INSTALL_MESSAGE }
    if (active !== undefined) return { kind: 'error', text: ALREADY_IN_SIDE_MESSAGE }
    if (deps.viewer.isViewing()) deps.viewer.exitView()
    const parentScope = deps.parent.captureScope()
    if (parentScope.sessionId !== parentSessionId || !deps.parent.isScopeCurrent(parentScope)) {
      return { kind: 'cancelled' }
    }
    const row = deps.sideView.sessionRow(sideSessionId)
    if (row === undefined || row.origin !== 'side') {
      return { kind: 'error', text: 'The side conversation is no longer available.' }
    }
    if (deps.workspaceArchive.archiveState(sideSessionId) !== 'current') {
      return { kind: 'error', text: 'The side conversation is archived or unavailable.' }
    }
    const op = beginOpen()
    if (op === undefined) return { kind: 'cancelled' }
    const opened = await openSideView(parentSessionId, sideSessionId, parentScope, op, options)
    if (opened.kind === 'error') return { kind: 'error', text: opened.text }
    if (opened.kind === 'cancelled') return { kind: 'cancelled' }
    if (opened.kind === 'deduped-in-flight') return { kind: 'info', text: 'A side conversation is already opening.' }
    return { kind: 'success' }
  }

  const openLockedCompanion = async (
    parentSessionId: string,
    sideSessionId: string,
  ): Promise<SideOperationResult> => {
    const locked = deps.lockedCompanion
    if (locked === undefined) {
      return { kind: 'error', text: 'This surface is not a locked companion side conversation.' }
    }
    if (locked.parentSessionId !== parentSessionId || locked.sideSessionId !== sideSessionId) {
      return { kind: 'error', text: 'The side conversation does not match this companion pane.' }
    }
    if (disposed || deps.isCleanedUp()) return { kind: 'error', text: 'The surface is shutting down.' }
    if (deps.signal.aborted) return { kind: 'cancelled' }
    if (active !== undefined) return { kind: 'error', text: ALREADY_IN_SIDE_MESSAGE }
    if (deps.sidechat.available() !== true) return { kind: 'error', text: SIDE_PLUGIN_INSTALL_MESSAGE }
    let view: SideView<Event> | undefined
    try {
      view = await deps.sideView.open({
        parentSessionId,
        sideSessionId,
        signal: deps.signal,
      })
    } catch (error) {
      if (deps.signal.aborted || deps.isCleanedUp()) return { kind: 'cancelled' }
      return { kind: 'error', text: `${SIDE_VIEW_LOAD_MESSAGE} ${safeErrorMessage(error)}` }
    }
    if (view === undefined) {
      return deps.signal.aborted || deps.isCleanedUp()
        ? { kind: 'cancelled' }
        : { kind: 'error', text: SIDE_VIEW_LOAD_MESSAGE }
    }
    let released = false
    const releaseCancelled = (): void => {
      if (released) return
      released = true
      view!.release()
    }
    if (deps.signal.aborted || deps.isCleanedUp()) {
      releaseCancelled()
      return { kind: 'cancelled' }
    }
    if (active !== undefined) {
      releaseCancelled()
      return { kind: 'error', text: ALREADY_IN_SIDE_MESSAGE }
    }
    const parentScope = { sessionId: parentSessionId } as SessionScope
    const mounted = mountSide(view, parentSessionId, parentScope)
    if (mounted.kind === 'success') lockedCompanionMounted = true
    return mounted
  }

  const toggle = async (): Promise<SideOperationResult> => {
    if (deps.lockedCompanion !== undefined) {
      return { kind: 'error', text: 'Side conversations are locked to this companion pane. Use /side quote or /back.' }
    }
    if (disposed || deps.isCleanedUp()) return { kind: 'error', text: 'The surface is shutting down.' }
    if (active !== undefined) {
      exitToMain({ restoreMainDraft: true })
      return { kind: 'success' }
    }
    if (deps.sidechat.available() !== true) return { kind: 'error', text: SIDE_PLUGIN_INSTALL_MESSAGE }
    if (pendingOpen !== undefined) return { kind: 'cancelled' }
    const parentScope = deps.parent.captureScope()
    const parentSessionId = parentScope.sessionId
    if (parentSessionId === undefined || !deps.parent.isScopeCurrent(parentScope)) {
      return { kind: 'info', text: 'No active side conversation for this session. Use /side to start one.' }
    }
    if (deps.viewer.isViewing()) deps.viewer.exitView()
    const remembered = activeSideByParent.get(parentSessionId)
    if (remembered !== undefined
      && deps.sideView.sessionRow(remembered)?.origin === 'side'
      && deps.workspaceArchive.archiveState(remembered) === 'current') {
      return openExistingSide(parentSessionId, remembered)
    }
    let snapshot = deps.sidechat.readSideConversations(parentSessionId)
    if (snapshot.availability === 'projection-missing' && !refreshedProjectionParents.has(parentSessionId)) {
      refreshedProjectionParents.add(parentSessionId)
      const op = beginOpen()
      if (op === undefined) return { kind: 'cancelled' }
      try {
        await deps.sidechat.refreshProjections(parentSessionId)
      } catch (error) {
        deps.diag.warn('side conversation projection refresh failed', {
          parent: parentSessionId,
          error: safeErrorMessage(error),
        })
      } finally {
        finishOpen(op)
      }
      if (!deps.parent.isScopeCurrent(parentScope) || active !== undefined) return { kind: 'cancelled' }
      snapshot = deps.sidechat.readSideConversations(parentSessionId)
    }
    if (snapshot.availability === 'ready' && snapshot.items.length > 0) {
      const first = snapshot.items[0]!
      activeSideByParent.set(parentSessionId, first.sessionId)
      return openExistingSide(parentSessionId, first.sessionId)
    }
    return { kind: 'info', text: 'No active side conversation for this session. Use /side to start one.' }
  }

  const exitToMain = (options?: { readonly restoreMainDraft?: boolean }): boolean => {
    const leaving = active
    if (leaving === undefined) return false
    // Commit the logical intent first: every synchronous callback below sees
    // the side surface already inactive.
    active = undefined
    mainRunningSince = undefined
    refoldPending = undefined
    deps.surface.withdrawReplacedPresentation()
    deps.surface.app.setSideMode(undefined, { restoreMainDraft: options?.restoreMainDraft !== false })
    releaseSide(leaving)
    deps.refreshStatus()
    deps.surface.repaint()
    deps.restoreMainTranscriptAnchor()
    deps.surface.refreshPendingInput()
    emitSubjectChange()
    if (deps.lockedCompanion === undefined) maybeArchiveUnused(leaving.ref.sideSessionId)
    else deps.lockedCompanion.onRequestExit()
    return true
  }

  const withSideWriter = async <T>(ref: ActiveSideRef, task: () => Promise<T> | T): Promise<T> => {
    const current = activeRefCurrent(ref)
    if (current === undefined) throw new SessionScopeSupersededError()
    const sideSessionId = current.ref.sideSessionId
    const archive = deps.workspaceArchive.archiveState(sideSessionId)
    if (archive !== 'current') throw new SessionArchivedAdmissionError(sideSessionId, archive)
    const pin = deps.sideView.pinGeneration(sideSessionId)
    if (pin === undefined) throw new SessionScopeSupersededError()
    try {
      if (activeRefCurrent(ref) === undefined) throw new SessionScopeSupersededError()
      return await task()
    } finally {
      pin.release()
    }
  }

  const maybeArchiveUnused = (sideSessionId: string): void => {
    if (deps.sidechat.available() !== true) return
    if (indeterminateSubmitSideIds.has(sideSessionId)) return
    if (deps.workspaceArchive.archiveState(sideSessionId) !== 'current') return
    const row = deps.sideView.sessionRow(sideSessionId)
    if (row === undefined || row.origin !== 'side' || row.running) return
    runDetached('side archive unused', async () => {
      let outcome: SidechatArchiveUnusedOutcome
      try {
        outcome = await deps.sidechat.archiveUnused(sideSessionId, { signal: deps.signal })
      } catch (error) {
        deps.diag.warn('side archiveUnused request failed', {
          side: sideSessionId,
          error: safeErrorMessage(error),
        })
        return
      }
      if (outcome.kind === 'archived') {
        createdSideIds.delete(sideSessionId)
        indeterminateSubmitSideIds.delete(sideSessionId)
        removeActiveByChild(sideSessionId)
        return
      }
      if (outcome.kind === 'kept') return
      deps.diag.warn('side archiveUnused did not archive', { side: sideSessionId, outcome: outcome.kind })
    }, { diag: deps.diag, sessionId: () => sideSessionId })
  }

  const quoteSideToMain = async (): Promise<SideOperationResult> => {
    const current = active
    if (current === undefined) {
      return { kind: 'error', text: '/side quote can only be used inside a side conversation.' }
    }
    const raw = lastAssistantTextOf(current.folder)
    const cleaned = raw === undefined ? '' : deps.stripActionCardFences(raw).trim()
    if (cleaned === '') {
      return { kind: 'error', text: 'There is no completed assistant reply to quote.' }
    }
    const quoted = cleaned.split('\n').map(line => line === '' ? '>' : `> ${line}`).join('\n')
    const parentId = current.ref.parentSessionId
    const parentCurrent = deps.parent.exists(parentId)
      && deps.workspaceArchive.archiveState(parentId) === 'current'
    if (parentCurrent) {
      if (deps.lockedCompanion !== undefined) {
        const fallbackCopy = async (): Promise<SideOperationResult> => {
          const copied = await deps.copyToClipboard(cleaned)
          if (!copied) {
            return {
              kind: 'error',
              text: 'The main conversation is unavailable, and copying the side reply to the clipboard failed.',
            }
          }
          return {
            kind: 'info',
            text: 'Main conversation unavailable — copied quote to clipboard.',
          }
        }
        if (new TextEncoder().encode(quoted).byteLength > PI_TUI_COMPANION_DRAFT_MAX_TEXT_BYTES) {
          return await fallbackCopy()
        }
        if (deps.companionDraft === undefined) return await fallbackCopy()
        let relayed: Awaited<ReturnType<RemoteCompanionDraftCapability['insertQuote']>>
        try {
          relayed = await deps.companionDraft.insertQuote({
            requestId: randomUUID(),
            targetSessionId: parentId,
            sourceSessionId: current.ref.sideSessionId,
            text: quoted,
          }, deps.signal)
        } catch (error) {
          deps.diag.debug('companion quote relay failed', { error: safeErrorMessage(error) })
          return await fallbackCopy()
        }
        if (relayed.ok && relayed.value.outcome === 'inserted') {
          return { kind: 'success', text: 'Quoted into main conversation.' }
        }
        return await fallbackCopy()
      }
      deps.surface.app.appendToMainDraft(quoted)
      exitToMain({ restoreMainDraft: true })
      return { kind: 'success', text: 'Quoted the side reply into the main draft.' }
    }
    const copied = await deps.copyToClipboard(cleaned)
    if (!copied) {
      return { kind: 'error', text: 'The main conversation is archived or unavailable, and copying the side reply to the clipboard failed.' }
    }
    return {
      kind: 'info',
      text: 'The main conversation is archived or unavailable — the side reply was copied to the clipboard.',
    }
  }

  const reconcileArchive = (): void => {
    const current = active
    if (current === undefined || disposed) return
    if (deps.workspaceArchive.archiveState(current.ref.sideSessionId) !== 'archived') return
    removeActiveByChild(current.ref.sideSessionId)
    const parentId = current.ref.parentSessionId
    const parentCurrent = deps.parent.exists(parentId)
      && deps.workspaceArchive.archiveState(parentId) === 'current'
    exitToMain({ restoreMainDraft: parentCurrent })
    deps.notify(
      deps.lockedCompanion === undefined
        ? 'The side conversation was archived — returned to the main conversation.'
        : 'The side conversation was archived — closing pane.',
      'info',
    )
  }

  const refreshSideState = (): void => {
    if (disposed || active === undefined) return
    const parentTitle = deps.sideView.sessionRow(active.ref.parentSessionId)?.title
    const parentTitleChanged = parentTitle !== active.parentTitle
    if (parentTitleChanged) active.parentTitle = parentTitle
    deps.refreshStatus()
    if (parentTitleChanged) deps.surface.repaint()
  }

  const unsubscribers: Array<() => void> = []
  unsubscribers.push(deps.workspaceArchive.subscribe(reconcileArchive))
  unsubscribers.push(deps.sideView.subscribeSessions(refreshSideState))
  if (deps.subscribeForwardedAnswerEligibility !== undefined) {
    unsubscribers.push(deps.subscribeForwardedAnswerEligibility(refreshSideState))
  }

  function teardownForSessionSwap(): void {
    pendingOpen?.abort.abort()
    pendingOpen = undefined
    if (active !== undefined) exitToMain({ restoreMainDraft: false })
    refreshedProjectionParents.clear()
  }

  const cleanupCreatedSidesOnExit = (): Promise<void> => {
    if (cleanupPromise !== undefined) return cleanupPromise
    cleanupPromise = (async () => {
      if (deps.sidechat.available() !== true) return
      const candidates = [...createdSideIds].filter((sideSessionId) => {
        if (indeterminateSubmitSideIds.has(sideSessionId)) return false
        if (deps.workspaceArchive.archiveState(sideSessionId) !== 'current') return false
        const row = deps.sideView.sessionRow(sideSessionId)
        return row !== undefined && row.origin === 'side' && !row.running
      })
      if (candidates.length === 0) return
      const controller = new AbortController()
      let timedOut = false
      let resolveTimeout!: () => void
      const timeout = new Promise<void>((resolve) => { resolveTimeout = resolve })
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        resolveTimeout()
      }, ARCHIVE_TIMEOUT_MS)
      timer.unref?.()
      const work = Promise.allSettled(candidates.map(async (sideSessionId) => {
        try {
          const outcome = await deps.sidechat.archiveUnused(sideSessionId, { signal: controller.signal })
          if (outcome.kind === 'archived') {
            createdSideIds.delete(sideSessionId)
            indeterminateSubmitSideIds.delete(sideSessionId)
            removeActiveByChild(sideSessionId)
            return
          }
          if (outcome.kind === 'kept' || outcome.kind === 'cancelled' || outcome.kind === 'unavailable') return
          deps.diag.warn('side exit archiveUnused did not archive', { side: sideSessionId, outcome: outcome.kind })
        } catch (error) {
          deps.diag.warn('side exit archiveUnused request failed', {
            side: sideSessionId,
            error: safeErrorMessage(error),
          })
        }
      }))
      try {
        await Promise.race([work, timeout])
      } finally {
        clearTimeout(timer)
      }
      if (timedOut) deps.diag.warn('side exit cleanup timed out', { count: candidates.length })
    })()
    return cleanupPromise
  }

  const cleanupLockedCompanionOnExit = (): Promise<void> => {
    if (lockedCleanupPromise !== undefined) return lockedCleanupPromise
    lockedCleanupPromise = (async () => {
      if (!lockedCompanionMounted) return
      const locked = deps.lockedCompanion
      if (locked === undefined) return
      const sideSessionId = locked.sideSessionId
      if (deps.sidechat.available() !== true) return
      if (indeterminateSubmitSideIds.has(sideSessionId)) return
      if (deps.workspaceArchive.archiveState(sideSessionId) !== 'current') return
      const row = deps.sideView.sessionRow(sideSessionId)
      if (row?.running === true) return
      const controller = new AbortController()
      let timedOut = false
      let resolveTimeout!: () => void
      const timeout = new Promise<void>((resolve) => { resolveTimeout = resolve })
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        resolveTimeout()
      }, LOCKED_COMPANION_ARCHIVE_TIMEOUT_MS)
      timer.unref?.()
      const work = (async () => {
        try {
          const outcome = await deps.sidechat.archiveUnused(sideSessionId, { signal: controller.signal })
          if (outcome.kind === 'archived') {
            indeterminateSubmitSideIds.delete(sideSessionId)
            removeActiveByChild(sideSessionId)
            return
          }
          if (outcome.kind === 'kept' || outcome.kind === 'cancelled' || outcome.kind === 'unavailable') return
          deps.diag.warn('locked companion exit archiveUnused did not archive', {
            side: sideSessionId,
            outcome: outcome.kind,
          })
        } catch (error) {
          deps.diag.warn('locked companion exit archiveUnused request failed', {
            side: sideSessionId,
            error: safeErrorMessage(error),
          })
        }
      })()
      try {
        await Promise.race([work, timeout])
      } finally {
        clearTimeout(timer)
      }
      if (timedOut) deps.diag.warn('locked companion exit cleanup timed out', { side: sideSessionId })
    })()
    return lockedCleanupPromise
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    pendingOpen?.abort.abort()
    pendingOpen = undefined
    for (const unsubscribe of unsubscribers.splice(0)) {
      try {
        unsubscribe()
      } catch (error) {
        deps.diag.warn('side surface unsubscribe failed', { error: safeErrorMessage(error) })
      }
    }
    subjectListeners.clear()
    const leaving = active
    active = undefined
    refoldPending = undefined
    if (leaving !== undefined) {
      releaseSide(leaving)
    }
    if (refoldInFlight !== undefined) refoldInFlight = undefined
  }

  const presentation = (): SurfaceViewedChildPresentation<Event> => ({
    get id() { return requireActive().ref.sideSessionId },
    get folder() { return requireActive().folder },
    get stats() { return requireActive().stats },
    get window() { return requireActive().window },
    get previews() { return requireActive().previews },
    applyToolPreview: (event) => { applyStreamingToolPreviewEvent(requireActive().previews, event) },
    beginTurn: () => {
      requireActive().activity = 'running'
      for (const listener of [...activityListeners]) listener()
    },
    endTurn: () => {
      requireActive().activity = 'idle'
      for (const listener of [...activityListeners]) listener()
    },
    refreshFooter: () => { deps.refreshStatus() },
  })

  const requireActive = (): ActiveSideState<Event> => {
    const current = active
    if (current === undefined) throw new Error('the side conversation surface is not mounted')
    return current
  }

  const activeSideRef = (): ActiveSideRef | undefined => active?.ref
  const activeSideSessionId = (): string | undefined => active?.ref.sideSessionId

  const controller: SideSurfaceController<Event> = {
    read,
    isActive: () => active !== undefined,
    activeSideSessionId,
    activeSideRef,
    isAttachedSession: sessionId => active?.ref.sideSessionId === sessionId,
    isRefCurrent: ref => activeRefCurrent(ref) !== undefined,
    captureLiveScope: () => active?.scope,
    ownsScope: scope => active !== undefined && active.scope === scope,
    isScopeCurrent: scope => active !== undefined && active.scope === scope
      && isParentCurrent(active.parentScope, active.ref.parentSessionId),
    presentation,
    pendingSubjectId: () => active?.ref.sideSessionId,
    captureOwnerToken: () => active?.subject,
    isOwnerTokenCurrent: token => active !== undefined && active.subject === token
      && isParentCurrent(active.parentScope, active.ref.parentSessionId),
    withSideWriter,
    withScopeWriter: (scope, task) => {
      const current = active
      if (current === undefined || current.scope !== scope) return Promise.reject(new SessionScopeSupersededError())
      return withSideWriter(current.ref, task)
    },
    restoreDraft: (ref, text) => {
      if (deps.isCleanedUp()) return 'merged'
      return deps.surface.app.restoreSideDraft(ref.sideSessionId, text)
    },
    setDraft: (ref, text) => {
      if (deps.isCleanedUp()) return
      deps.surface.app.setSideDraft(ref.sideSessionId, text)
    },
    interrupt: async () => {
      const current = active
      if (current === undefined) return { kind: 'cancelled' }
      try {
        return await withSideWriter(current.ref, () => deps.sessionWriter.cancel(current.ref.sideSessionId))
      } catch (error) {
        if (error instanceof SessionArchivedAdmissionError) {
          return { kind: 'rejected', error: { code: 'session/archived', message: sessionArchivedAdmissionNotice(error) } }
        }
        if (error instanceof SessionScopeSupersededError) return { kind: 'cancelled' }
        throw error
      }
    },
    stopForExit: async (ref, signal) => {
      if (activeRefCurrent(ref) === undefined && active === undefined) return { kind: 'stopped' }
      if (activeRefCurrent(ref) === undefined) return { kind: 'unconfirmed', detail: 'The side conversation was replaced before it could be stopped.' }
      let outcome: WriteOutcome
      try {
        outcome = await withSideWriter(ref, () => deps.sessionWriter.cancel(ref.sideSessionId))
      } catch (error) {
        if (error instanceof SessionScopeSupersededError) return { kind: 'stopped' }
        if (error instanceof SessionArchivedAdmissionError) {
          return { kind: 'unconfirmed', detail: sessionArchivedAdmissionNotice(error) }
        }
        return { kind: 'unconfirmed', detail: `The side stop request failed: ${safeErrorMessage(error)}` }
      }
      if (outcome.kind !== 'committed') {
        return {
          kind: 'unconfirmed',
          detail: outcome.kind === 'rejected'
            ? outcome.error.message
            : outcome.kind === 'indeterminate'
              ? 'The side stop request was dispatched but its result could not be confirmed.'
              : outcome.kind === 'cancelled'
                ? 'The side stop request was cancelled before the session confirmed it.'
                : outcome.reason,
        }
      }
      const idle = await waitForIdle()
      if (!idle) {
        return { kind: 'unconfirmed', detail: 'The wait for the side conversation to become idle was aborted.' }
      }
      return { kind: 'stopped' }

      function waitForIdle(): Promise<boolean> {
        return new Promise<boolean>((resolve) => {
          if (signal.aborted) {
            resolve(false)
            return
          }
          if (activeRefCurrent(ref) === undefined || active === undefined || active.activity !== 'running') {
            resolve(true)
            return
          }
          let done = false
          const cleanup = (): void => {
            done = true
            activityListeners.delete(check)
            signal.removeEventListener('abort', onAbort)
          }
          const check = (): void => {
            if (done) return
            if (activeRefCurrent(ref) === undefined || active === undefined || active.activity !== 'running') {
              cleanup()
              resolve(true)
            }
          }
          const onAbort = (): void => {
            if (done) return
            cleanup()
            resolve(false)
          }
          activityListeners.add(check)
          signal.addEventListener('abort', onAbort, { once: true })
        })
      }
    },
    extendHistory: async () => {
      const current = active
      if (current === undefined || deps.isCleanedUp()) return
      await current.view.loadOlder()
    },
    subscribeSubjectChange: (listener) => {
      subjectListeners.add(listener)
      return () => { subjectListeners.delete(listener) }
    },
    openNewSide,
    openExistingSide,
    openLockedCompanion,
    toggle,
    exitToMain,
    quoteSideToMain,
    lastSideAssistantText: (ref, offset) => {
      if (ref !== undefined && activeRefCurrent(ref) === undefined) return undefined
      const current = active
      return current === undefined ? undefined : lastAssistantTextOf(current.folder, offset)
    },
    teardownForSessionSwap,
    cleanupCreatedSidesOnExit,
    cleanupLockedCompanionOnExit,
    dispose,
  }
  return controller
}


function lastAssistantTextOf(folder: TranscriptFolder, offset = 1): string | undefined {
  if (!Number.isInteger(offset) || offset < 1) return undefined
  const turns = [...folder.turnActivities().entries()].sort((left, right) => right[0] - left[0])
  if (turns.length === 0) return undefined
  const messages = folder.messages()
  let seen = 0
  for (const [turn, activity] of turns) {
    const group = messages.filter(message => 'turn' in message && message.turn === turn)
    const eligible = eligibleFinalAssistant(activity, group)
    if (eligible === undefined) continue
    seen += 1
    if (seen === offset) return eligible.message.text
  }
  return undefined
}

function newSideWindow(folder: TranscriptFolder): TranscriptWindowController {
  return new TranscriptWindowController({
    windowTurns: TRANSCRIPT_WINDOW_TURNS,
    stepTurns: TRANSCRIPT_WINDOW_STEP,
    turns: folder.groupedTurns(),
  })
}
