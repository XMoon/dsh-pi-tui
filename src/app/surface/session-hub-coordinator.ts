/**
 * The Session Hub coordinator (PR4).
 *
 * One application owner bridges `/tasks` (TaskRuntime), `/side list`,
 * the SidechatPort projections, the session title/archive owner and the
 * selected-Job observation stream. It keeps all lifecycle, write-fence and
 * preview debounce decisions; the mounted renderer only receives semantic
 * presentation facts.
 *
 * @module @xmoon76/dsh-pi-tui/app/surface/session-hub-coordinator
 */

import { randomUUID } from 'node:crypto'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { WebTerminalId, WebTerminalInfo } from '@deepseek-ai/dsh-api-terminal-controller/types'
import { sanitizeDisplayText } from '../../domain/display/terminal-text.ts'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { runDetached, runOwned } from '../../runtime/process/tasks.ts'
import { runSyncDisposalSteps } from '../../runtime/process/disposal.ts'
import type { SidechatPort, SideConversationSummary } from '../../runtime/sidechat-port.ts'
import type { JobObservationPort } from '../../runtime/job-observation-port.ts'
import type { TerminalPort } from '../../runtime/terminal-port.ts'
import type { SessionSubject } from '../session/subject.ts'
import type { WorkspaceArchiveObservation } from '../session/workspace-archive-observation.ts'
import type {
  SessionArchiveActionOwner,
  SessionArchiveActionOutcome,
  SessionArchiveTarget,
  SessionRenameActionOutcome,
  SessionRenameIntent,
  SessionRenameAdmissionOutcome,
} from '../command/session-archive-action.ts'
import type { TaskCenterPresentationPort, TaskBrowserPresentationHandle, TaskBrowserPresentationOpen, TeamBrowserPresentation } from './task-presentation-port.ts'
import type { TaskPanelItem } from './task-presentation.ts'
import type { TaskBrowserViewState } from './task-runtime.ts'
import { ALREADY_IN_SIDE_MESSAGE, SIDE_PLUGIN_INSTALL_MESSAGE } from './side-surface-runtime.ts'
import type {
  SessionHubHandle,
  SessionHubJobPreviewState,
  SessionHubOpenOptions,
  SessionHubPresentationPort,
  SessionHubSideRenameStart,
  SessionHubSideViewState,
  SessionHubTabId,
  SessionHubTerminalAttachOutcome,
  SessionHubTerminalAttachResult,
  SessionHubTerminalsViewState,
  SessionHubViewContext,
  SessionHubWorkOpenOptions,
} from './session-hub-presentation-port.ts'

export interface SessionHubSideOperationResult {
  readonly kind: 'success' | 'info' | 'error' | 'cancelled'
  readonly text?: string
}

export interface SessionHubSideSurface {
  activeSideRef(): { readonly sideSessionId: string; readonly parentSessionId: string; readonly viewerGeneration: number } | undefined
  read(): { readonly parentTitle?: string } | undefined
  exitToMain(options?: { readonly restoreMainDraft?: boolean }): boolean
  openExistingSide(
    parentSessionId: string,
    sideSessionId: string,
    options?: { readonly forceFullscreen?: boolean },
  ): Promise<SessionHubSideOperationResult>
  openNewSide(): Promise<SessionHubSideOperationResult>
}

export interface SessionHubOwnership {
  currentSessionId(): string | undefined
  captureSubject(): SessionSubject | undefined
  isSubjectCurrent(subject: SessionSubject | undefined): boolean
}

export interface SessionHubDisplaySeam {
  readonly supportsTaskCenter: boolean
}

export interface SessionHubCoordinatorDeps {
  readonly presentation: SessionHubPresentationPort
  readonly sidechat: SidechatPort
  readonly sideSurface: () => SessionHubSideSurface | undefined
  readonly sessionArchiveAction: SessionArchiveActionOwner
  readonly workspaceArchive: WorkspaceArchiveObservation
  readonly jobObservation: JobObservationPort
  readonly ownership: SessionHubOwnership
  readonly diag: Diag
  readonly isCleanedUp: () => boolean
  readonly notify: (text: string, kind?: 'info' | 'error') => void
  readonly openTasksBrowser: () => void
  readonly sideToggleKeyHint: () => string | undefined
  readonly display: () => SessionHubDisplaySeam
  readonly canSplitSide?: () => boolean
  readonly terminal?: TerminalPort
  readonly canSplitRight?: () => boolean
  readonly attachTerminal?: (
    sessionId: string,
    terminalId: WebTerminalId,
    options?: { readonly forceFullscreen?: boolean; readonly title?: string },
  ) => Promise<SessionHubTerminalAttachOutcome>
}

export interface SessionHubCoordinator {
  /** Wrap the base PiTui presentation; only `openBrowser` is intercepted. */
  asTaskCenterPresentation(base: TaskCenterPresentationPort): TaskCenterPresentationPort
  /** Resync the Quick Side subscription and projection for the current parent. */
  syncQuickSession(): void
  /** Whether the on-demand single `TerminalPort.list()` probe is admissible. */
  canProbeQuickTerminals(): boolean
  /** Trigger or join one in-flight, abortable `TerminalPort.list()` probe. */
  probeQuickTerminals(mode: 'active' | 'probe', onSettled?: (found: boolean) => void): void
  /** Abort any in-flight probe and discard temporary terminal rows. */
  clearQuickTerminals(): void
  /** Unified Quick selection dispatch; `false` hands Work rows to TaskRuntime. */
  openQuickItem(value: string): boolean
  /** `/side list` entry. */
  openSideList(): CommandResult
  /** `/terminals` entry. */
  openTerminals(): CommandResult
  /** TaskRuntime's Job Inspector opened/closed notification. */
  setJobViewerOpen(open: boolean): void
  /** Session-generation reset / surface teardown entry points. */
  resetSession(): void
  dispose(): void
}

interface PreviewState {
  timer?: NodeJS.Timeout
  closer?: () => void
  key?: string
  state?: SessionHubJobPreviewState
}

interface QuickTerminalProbe {
  readonly seq: number
  readonly parentSessionId: string
  readonly sessionGeneration: number
  readonly abort: AbortController
  onSettled: ((found: boolean) => void) | undefined
}

function sideQuickStatus(item: SideConversationSummary): string {
  if (item.status !== 'attention') return 'running'
  switch (item.attentionKind) {
    case 'question': return 'awaiting answer'
    case 'approval': return 'awaiting approval'
    case 'plan-review': return 'plan review'
    default: return 'attention'
  }
}

function projectQuickHubItems(
  workItems: readonly TaskPanelItem[],
  sides: readonly SideConversationSummary[],
  terminals: readonly WebTerminalInfo[],
): TaskPanelItem[] {
  const items = [...workItems]
  for (const item of sides) {
    if (item.status !== 'attention' && item.status !== 'running') continue
    items.push({
      value: `side:${item.sessionId}`,
      label: item.displayTitle,
      suffix: 'side',
      status: sideQuickStatus(item),
      source: 'side',
      active: item.status === 'running',
      attention: item.status === 'attention',
      canOpen: true,
      canStop: false,
    })
  }
  for (const info of terminals) {
    items.push({
      value: `terminal:${info.id}`,
      label: sanitizeDisplayText(info.title).trim() || 'Untitled terminal',
      suffix: 'terminal',
      status: 'running',
      source: 'terminal',
      active: true,
      canOpen: true,
      canStop: false,
    })
  }
  return items
}

interface HubLease {
  readonly token: object
  readonly parentSessionId: string
  readonly parentSubject: SessionSubject | undefined
  readonly singleTabWork: boolean
  readonly sideAvailable: boolean
  handle: SessionHubHandle | undefined
  activeTab: SessionHubTabId
  viewContext: SessionHubViewContext | undefined
  workAttached: boolean
  workAttachInFlight: boolean
  workOnSelect: (
    value: string,
    options?: { readonly forceFullscreen?: boolean },
  ) => 'close' | 'keep-open'
  workOnClose: ((state: TaskBrowserViewState) => void) | undefined
  workOnRetired: ((reason: string) => void) | undefined
  workItems: TaskPanelItem[]
  sideSubscription: (() => void) | undefined
  sideRefreshStarted: boolean
  sideState: SessionHubSideViewState
  sideErrorMessage: string | undefined
  lastArchived: { readonly sessionId: string; readonly displayTitle: string } | undefined
  busySessionId: string | undefined
  pendingRename: {
    readonly sessionId: string
    readonly intent: SessionRenameIntent
    readonly abort: AbortController
    readonly initialTitle: string
  } | undefined
  pendingArchive: {
    readonly sessionId: string
    readonly target: SessionArchiveTarget
    readonly displayTitle: string
  } | undefined
  readonly preview: PreviewState
  readonly terminalAbort: AbortController
  readonly terminalsAvailable: boolean
  terminalWatchStarted: boolean
  terminalBusy: boolean
  terminalsState: SessionHubTerminalsViewState
  retired: boolean
}

const WAIT_FOR_JOB_PREVIEW_MS = 150
const CREATE_TERMINAL_COLS = 80
const CREATE_TERMINAL_ROWS = 24

function terminalAttachNotice(
  terminal: WebTerminalInfo,
  outcome:
    | { readonly ok: true; readonly value: SessionHubTerminalAttachResult }
    | { readonly ok: false },
): readonly [string, 'info' | 'error'] {
  if (!outcome.ok) return ['The terminal surface is busy or disposed; attach was not started.', 'error']
  const result = outcome.value
  switch (result.reason) {
    case 'not-tty':
      return ['Attaching a terminal requires an interactive TTY.', 'error']
    case 'detached': {
      const info = result.info ?? terminal
      if (info.origin === 'agent' && info.control === 'user') {
        return ['Detached from terminal. Run /terminals to hand control back to the Agent.', 'info']
      }
      return ['Detached from terminal.', 'info']
    }
    case 'exited': {
      if (result.info?.state === 'failed') {
        const message = result.error ?? result.info.error ?? 'terminal process failed'
        return [`Terminal failed: ${sanitizeDisplayText(message)}`, 'error']
      }
      const code = result.info?.exitCode
      return [code === undefined || code === null ? 'Terminal exited.' : `Terminal exited (${code}).`, 'info']
    }
    case 'carrier-lost':
      return [`Terminal connection lost: ${sanitizeDisplayText(result.error ?? 'carrier lost')}`, 'error']
    case 'input-overflow':
      return ['Terminal detached: input exceeded the Host flow-control window.', 'error']
  }
}

export function createSessionHubCoordinator(deps: SessionHubCoordinatorDeps): SessionHubCoordinator {
  let disposed = false
  let previewPaused = false
  let activeHub: HubLease | undefined
  let pendingAttachHub: HubLease | undefined
  let mountSequence = 0
  // Fences in-flight terminal attaches across session reset/dispose; Hub remounts keep them valid.
  let sessionGeneration = 0
  let quickPresentationSink: TaskCenterPresentationPort | undefined
  let lastWorkQuickItems: TaskPanelItem[] = []
  let activeQuickTerminals: readonly WebTerminalInfo[] = []
  let quickSideSubscription: { readonly parentSessionId: string; readonly unsubscribe: () => void } | undefined
  let quickTerminalProbeSeq = 0
  let quickTerminalProbe: QuickTerminalProbe | undefined

  const parentOf = (): string | undefined => {
    const side = deps.sideSurface()
    const active = side?.activeSideRef()
    return active?.parentSessionId ?? deps.ownership.currentSessionId()
  }

  const settleQuickTerminalProbe = (probe: QuickTerminalProbe, found: boolean): void => {
    const onSettled = probe.onSettled
    if (onSettled === undefined) return
    probe.onSettled = undefined
    onSettled(found)
  }

  const releaseQuickSideSubscription = (): void => {
    const subscription = quickSideSubscription
    quickSideSubscription = undefined
    subscription?.unsubscribe()
  }

  const publishMergedQuickItems = (): void => {
    if (disposed || deps.isCleanedUp() || quickPresentationSink === undefined) return
    const parentId = parentOf()
    if (parentId === undefined) {
      quickPresentationSink.setQuickTaskItems([...lastWorkQuickItems])
      return
    }
    let sides: readonly SideConversationSummary[] = []
    if (deps.sidechat.available()) {
      const snapshot = deps.sidechat.readSideConversations(parentId)
      if (snapshot.availability === 'ready') sides = snapshot.items
    }
    quickPresentationSink.setQuickTaskItems(projectQuickHubItems(lastWorkQuickItems, sides, activeQuickTerminals))
  }

  const syncQuickSideSubscription = (): void => {
    const parentId = parentOf()
    if (!deps.sidechat.available() || parentId === undefined || disposed || deps.isCleanedUp()) {
      releaseQuickSideSubscription()
      return
    }
    if (quickSideSubscription?.parentSessionId === parentId) return
    releaseQuickSideSubscription()
    const unsubscribe = deps.sidechat.subscribeSideConversations(parentId, () => {
      if (disposed || deps.isCleanedUp() || parentOf() !== parentId) return
      publishMergedQuickItems()
    })
    quickSideSubscription = { parentSessionId: parentId, unsubscribe }
  }

  const syncQuickSession = (): void => {
    if (disposed || deps.isCleanedUp()) return
    syncQuickSideSubscription()
    publishMergedQuickItems()
  }

  const canProbeQuickTerminals = (): boolean =>
    !disposed
    && !deps.isCleanedUp()
    && deps.display().supportsTaskCenter
    && deps.terminal !== undefined
    && deps.attachTerminal !== undefined
    && parentOf() !== undefined

  const probeQuickTerminals = (mode: 'active' | 'probe', onSettled?: (found: boolean) => void): void => {
    if (!canProbeQuickTerminals()) {
      onSettled?.(false)
      return
    }
    const parentSessionId = parentOf()!
    const parentSubject = deps.ownership.captureSubject()
    const probeGeneration = sessionGeneration
    const existing = quickTerminalProbe
    if (existing !== undefined
      && existing.parentSessionId === parentSessionId
      && existing.sessionGeneration === probeGeneration) {
      if (mode === 'active') {
        settleQuickTerminalProbe(existing, false)
        return
      }
      if (onSettled !== undefined) {
        const previous = existing.onSettled
        existing.onSettled = undefined
        previous?.(false)
        existing.onSettled = onSettled
      }
      return
    }
    if (existing !== undefined) {
      quickTerminalProbe = undefined
      settleQuickTerminalProbe(existing, false)
      existing.abort.abort()
    }
    const abort = new AbortController()
    const seq = ++quickTerminalProbeSeq
    const probe: QuickTerminalProbe = {
      seq,
      parentSessionId,
      sessionGeneration: probeGeneration,
      abort,
      onSettled,
    }
    quickTerminalProbe = probe
    const probeCurrent = (): boolean =>
      !disposed
      && !deps.isCleanedUp()
      && !abort.signal.aborted
      && sessionGeneration === probeGeneration
      && quickTerminalProbeSeq === seq
      && parentOf() === parentSessionId
      && (parentSubject === undefined || deps.ownership.isSubjectCurrent(parentSubject))
    runOwned('quick terminals list', async (): Promise<
      | { readonly ok: true; readonly value: readonly WebTerminalInfo[] }
      | { readonly ok: false; readonly error: unknown }
    > => {
      try {
        return { ok: true, value: await deps.terminal!.list(parentSessionId, abort.signal) }
      } catch (error) {
        return { ok: false, error }
      }
    }, {
      diag: deps.diag,
      sessionId: () => parentSessionId,
      onResult: (outcome) => {
        if (!outcome.ok) {
          if (quickTerminalProbe?.seq === seq) quickTerminalProbe = undefined
          deps.diag.debug('quick terminals list unavailable', { error: safeErrorMessage(outcome.error) })
          settleQuickTerminalProbe(probe, false)
          return
        }
        const terminals = outcome.value
        if (quickTerminalProbe?.seq === seq) quickTerminalProbe = undefined
        if (!probeCurrent()) {
          settleQuickTerminalProbe(probe, false)
          return
        }
        const running = terminals.filter(info => info.state === 'running')
        if (running.length === 0) {
          if (activeQuickTerminals.length > 0) {
            activeQuickTerminals = []
            publishMergedQuickItems()
          }
          settleQuickTerminalProbe(probe, false)
          return
        }
        activeQuickTerminals = running
        publishMergedQuickItems()
        settleQuickTerminalProbe(probe, probeCurrent())
      },
      onError: (error) => {
        if (quickTerminalProbe?.seq === seq) quickTerminalProbe = undefined
        deps.diag.debug('quick terminals list unavailable', { error: safeErrorMessage(error) })
        settleQuickTerminalProbe(probe, false)
      },
    })
  }

  const clearQuickTerminals = (): void => {
    quickTerminalProbeSeq += 1
    const probe = quickTerminalProbe
    quickTerminalProbe = undefined
    if (probe !== undefined) {
      probe.abort.abort()
      settleQuickTerminalProbe(probe, false)
    }
    if (activeQuickTerminals.length > 0) {
      activeQuickTerminals = []
      publishMergedQuickItems()
    }
  }

  const openQuickItem = (value: string): boolean => {
    if (disposed || deps.isCleanedUp() || !deps.display().supportsTaskCenter) return false
    if (value.startsWith('side:')) {
      const sideSessionId = value.slice('side:'.length)
      const parentSessionId = parentOf()
      if (parentSessionId === undefined || !deps.sidechat.available()) return true
      const snapshot = deps.sidechat.readSideConversations(parentSessionId)
      if (snapshot.availability !== 'ready') return true
      const target = snapshot.items.find(item => item.sessionId === sideSessionId)
      if (target === undefined || (target.status !== 'attention' && target.status !== 'running')) return true
      const surface = deps.sideSurface()
      if (surface === undefined) {
        deps.notify('Side conversations are unavailable.', 'error')
        return true
      }
      if (surface.activeSideRef()?.sideSessionId === sideSessionId) return true
      const openGeneration = sessionGeneration
      const parentSubject = deps.ownership.captureSubject()
      const wasInSide = surface.activeSideRef() !== undefined
      const openCurrent = (): boolean =>
        !disposed
        && !deps.isCleanedUp()
        && sessionGeneration === openGeneration
        && parentOf() === parentSessionId
        && (parentSubject === undefined || deps.ownership.isSubjectCurrent(parentSubject))
      runOwned('side quick open conversation', (): Promise<SessionHubSideOperationResult> => {
        if (wasInSide) {
          if (deps.sideSurface()?.activeSideRef() !== undefined) {
            deps.sideSurface()?.exitToMain({ restoreMainDraft: true })
          }
        }
        const currentSurface = deps.sideSurface()
        if (currentSurface === undefined) {
          return Promise.resolve({ kind: 'error' as const, text: 'Side conversations are unavailable.' })
        }
        return currentSurface.openExistingSide(parentSessionId, sideSessionId)
      }, {
        diag: deps.diag,
        sessionId: () => parentSessionId,
        onResult: (result) => {
          if (!openCurrent()) return
          if (result.kind === 'error') deps.notify(result.text ?? 'Could not open the side conversation.', 'error')
          else if (result.kind === 'info' && result.text !== undefined) deps.notify(result.text, 'info')
        },
        onError: (error) => {
          if (!openCurrent()) return
          deps.notify(`Could not open the side conversation: ${safeErrorMessage(error)}`, 'error')
        },
      })
      return true
    }
    if (value.startsWith('terminal:')) {
      const terminalId = value.slice('terminal:'.length) as WebTerminalId
      const target = activeQuickTerminals.find(info => info.id === terminalId && info.state === 'running')
      const parentSessionId = parentOf()
      const attach = deps.attachTerminal
      if (target === undefined || parentSessionId === undefined || attach === undefined) {
        activeQuickTerminals = []
        publishMergedQuickItems()
        return true
      }
      activeQuickTerminals = []
      publishMergedQuickItems()
      const attachGeneration = sessionGeneration
      const parentSubject = deps.ownership.captureSubject()
      const attachCurrent = (): boolean =>
        !disposed
        && !deps.isCleanedUp()
        && sessionGeneration === attachGeneration
        && parentOf() === parentSessionId
        && (parentSubject === undefined || deps.ownership.isSubjectCurrent(parentSubject))
      runOwned('companion open terminal', () => attach(parentSessionId, terminalId, { title: target.title }), {
        diag: deps.diag,
        sessionId: () => parentSessionId,
        isCancellation: () => !attachCurrent(),
        onResult: (outcome) => {
          if (!attachCurrent()) return
          if (outcome.kind === 'fullscreen') deps.notify(...terminalAttachNotice(target, outcome.outcome))
        },
        onError: (error) => {
          if (!attachCurrent()) return
          deps.notify(`Terminal attach failed: ${safeErrorMessage(error)}`, 'error')
        },
      })
      return true
    }
    return false
  }

  const isLeaseCurrent = (lease: HubLease): boolean =>
    !disposed && !lease.retired && activeHub === lease

  const parentCurrent = (lease: HubLease): boolean => {
    if (disposed || deps.isCleanedUp()) return false
    if (parentOf() !== lease.parentSessionId) return false
    return lease.parentSubject === undefined || deps.ownership.isSubjectCurrent(lease.parentSubject)
  }

  const sideParentTitle = (): string | undefined => {
    const surface = deps.sideSurface()
    const active = surface?.activeSideRef()
    if (active === undefined) return undefined
    return surface?.read()?.parentTitle
  }

  const readSideState = (lease: HubLease): SessionHubSideViewState => {
    if (!lease.sideAvailable) {
      return { availability: 'unavailable', items: [], renameAvailable: deps.sessionArchiveAction.renameAvailable }
    }
    const snapshot = deps.sidechat.readSideConversations(lease.parentSessionId)
    const activeSide = deps.sideSurface()?.activeSideRef()
    const parentTitle = sideParentTitle()
    return {
      availability: snapshot.availability,
      items: snapshot.items,
      ...(activeSide === undefined ? {} : { activeSideSessionId: activeSide.sideSessionId }),
      ...(parentTitle === undefined ? {} : { parentTitle }),
      renameAvailable: deps.sessionArchiveAction.renameAvailable,
      ...(lease.busySessionId === undefined ? {} : { busySessionId: lease.busySessionId }),
      ...(lease.lastArchived === undefined ? {} : { lastArchived: lease.lastArchived }),
      ...(lease.sideErrorMessage === undefined ? {} : { errorMessage: lease.sideErrorMessage }),
    }
  }

  const pushSideState = (lease: HubLease): void => {
    if (!isLeaseCurrent(lease)) return
    lease.sideState = readSideState(lease)
    lease.handle?.setSideState(lease.sideState)
  }

  const pushTerminalsState = (lease: HubLease): void => {
    if (!isLeaseCurrent(lease) || !parentCurrent(lease)) return
    const state: SessionHubTerminalsViewState = {
      ...lease.terminalsState,
      canSplitRight: deps.canSplitRight?.() === true,
    }
    if (state.preferredTerminalId !== undefined
      && state.items.some(item => item.id === state.preferredTerminalId)) {
      lease.terminalsState = { ...state, preferredTerminalId: undefined }
    }
    lease.handle?.setTerminalsState(state)
  }

  const ensureTerminalsWatch = (lease: HubLease): void => {
    const port = deps.terminal
    if (!isLeaseCurrent(lease) || !parentCurrent(lease) || !lease.terminalsAvailable
      || lease.terminalWatchStarted || port === undefined) return
    lease.terminalWatchStarted = true
    const signal = lease.terminalAbort.signal
    runOwned('terminals watch', async () => {
      for await (const terminals of port.watch(lease.parentSessionId, signal)) {
        if (!isLeaseCurrent(lease) || !parentCurrent(lease) || signal.aborted || deps.isCleanedUp()) return
        lease.terminalsState = {
          ...lease.terminalsState,
          loading: false,
          items: [...terminals],
          failure: undefined,
        }
        pushTerminalsState(lease)
      }
    }, {
      diag: deps.diag,
      sessionId: () => lease.parentSessionId,
      isCancellation: () => !isLeaseCurrent(lease) || !parentCurrent(lease) || signal.aborted || deps.isCleanedUp(),
      onError: (error) => {
        if (!isLeaseCurrent(lease) || !parentCurrent(lease) || signal.aborted || deps.isCleanedUp()) return
        lease.terminalsState = {
          ...lease.terminalsState,
          loading: false,
          failure: `Terminal list unavailable: ${safeErrorMessage(error)}`,
        }
        pushTerminalsState(lease)
      },
    })
  }

  const runTerminalAction = <T>(
    lease: HubLease,
    label: string,
    task: (signal: AbortSignal) => Promise<T>,
    onSuccess: (value: T) => void,
    onSettledAbortOrError?: () => void,
  ): void => {
    if (!isLeaseCurrent(lease) || !parentCurrent(lease) || lease.terminalBusy || deps.terminal === undefined) return
    lease.terminalBusy = true
    lease.terminalsState = { ...lease.terminalsState, busy: true }
    pushTerminalsState(lease)
    const finish = (): void => {
      lease.terminalBusy = false
      if (!isLeaseCurrent(lease) || !parentCurrent(lease) || deps.isCleanedUp()) return
      lease.terminalsState = { ...lease.terminalsState, busy: false }
      pushTerminalsState(lease)
    }
    runOwned(label, () => task(lease.terminalAbort.signal), {
      diag: deps.diag,
      sessionId: () => lease.parentSessionId,
      isCancellation: () => !isLeaseCurrent(lease) || !parentCurrent(lease) || lease.terminalAbort.signal.aborted || deps.isCleanedUp(),
      onResult: (value) => {
        try {
          if (isLeaseCurrent(lease) && parentCurrent(lease) && !deps.isCleanedUp()) onSuccess(value)
          else onSettledAbortOrError?.()
        } finally {
          finish()
        }
      },
      onCancel: () => {
        try {
          onSettledAbortOrError?.()
        } finally {
          finish()
        }
      },
      onError: (error) => {
        try {
          if (isLeaseCurrent(lease) && parentCurrent(lease) && !deps.isCleanedUp()) {
            deps.notify(`${label} failed: ${safeErrorMessage(error)}`, 'error')
          }
          onSettledAbortOrError?.()
        } finally {
          finish()
        }
      },
    })
  }

  const handleTerminalCreate = (lease: HubLease): void => {
    const port = deps.terminal
    if (port === undefined) return
    runTerminalAction(lease, 'terminals create', async (signal) => {
      const [environment, shells] = await Promise.all([
        port.environment(lease.parentSessionId, signal),
        port.shells(lease.parentSessionId, signal),
      ])
      const shellPath = shells[0]?.path
      return port.create(lease.parentSessionId, {
        id: randomUUID() as WebTerminalId,
        cols: Math.min(CREATE_TERMINAL_COLS, environment.maxCols),
        rows: Math.min(CREATE_TERMINAL_ROWS, environment.maxRows),
        ...(shellPath === undefined ? {} : { shellPath }),
      }, signal)
    }, (created) => {
      lease.terminalsState = { ...lease.terminalsState, preferredTerminalId: created.id }
      pushTerminalsState(lease)
    })
  }

  const notifyHandBackOutcome = (outcome: Awaited<ReturnType<TerminalPort['handBack']>>): void => {
    if (outcome === 'returned') deps.notify('Terminal returned to the Agent.', 'info')
    else deps.notify('This terminal cannot be handed back right now.', 'info')
  }

  const handleTerminalHandBack = (
    lease: HubLease,
    terminalId: WebTerminalId,
    settled: (result: 'confirm' | 'handled') => void,
  ): void => {
    const port = deps.terminal
    if (!isLeaseCurrent(lease) || !parentCurrent(lease) || lease.terminalBusy || port === undefined) {
      settled('handled')
      return
    }
    runTerminalAction(lease, 'terminals hand back', signal => port.handBack(
      lease.parentSessionId,
      terminalId,
      false,
      signal,
    ), (outcome) => {
      if (outcome === 'needs-confirmation') {
        settled('confirm')
        return
      }
      notifyHandBackOutcome(outcome)
      settled('handled')
    }, () => {
      settled('handled')
    })
  }

  const handleTerminalHandBackConfirm = (lease: HubLease, terminalId: WebTerminalId): void => {
    const port = deps.terminal
    if (port === undefined) return
    runTerminalAction(lease, 'terminals hand back', signal => port.handBack(
      lease.parentSessionId,
      terminalId,
      true,
      signal,
    ), notifyHandBackOutcome)
  }

  const handleTerminalClose = (lease: HubLease, terminalId: WebTerminalId): void => {
    const port = deps.terminal
    if (port === undefined) return
    runTerminalAction(lease, 'terminals close', signal => port.close(
      lease.parentSessionId,
      terminalId,
      signal,
    ), () => {
      deps.notify('Terminal closed.', 'info')
    })
  }

  const handleTerminalAttach = (
    lease: HubLease,
    terminalId: WebTerminalId,
    options?: { readonly forceFullscreen?: boolean },
  ): void => {
    const attach = deps.attachTerminal
    if (!isLeaseCurrent(lease) || !parentCurrent(lease) || lease.terminalBusy || attach === undefined) return
    const target = lease.terminalsState.items.find(candidate => candidate.id === terminalId)
    if (target === undefined || target.state !== 'running') return
    const attachGeneration = sessionGeneration
    lease.terminalBusy = true
    lease.handle?.close()
    const attachCurrent = (): boolean =>
      sessionGeneration === attachGeneration && parentCurrent(lease)
    runOwned('companion open terminal', () => attach(lease.parentSessionId, terminalId, {
      ...(options?.forceFullscreen === true ? { forceFullscreen: true } : {}),
      title: target.title,
    }), {
      diag: deps.diag,
      sessionId: () => lease.parentSessionId,
      isCancellation: () => !attachCurrent(),
      onResult: (outcome) => {
        if (!attachCurrent()) return
        if (outcome.kind === 'fullscreen') deps.notify(...terminalAttachNotice(target, outcome.outcome))
      },
      onError: (error) => {
        if (!attachCurrent()) return
        deps.notify(`Terminal attach failed: ${safeErrorMessage(error)}`, 'error')
      },
    })
  }

  const releasePreview = (lease: HubLease): void => {
    const preview = lease.preview
    if (preview.timer !== undefined) {
      clearTimeout(preview.timer)
      preview.timer = undefined
    }
    const closer = preview.closer
    preview.closer = undefined
    preview.key = undefined
    preview.state = undefined
    closer?.()
  }

  const previewEligible = (lease: HubLease, key: string): boolean => {
    if (!isLeaseCurrent(lease) || previewPaused || deps.isCleanedUp()) return false
    const context = lease.viewContext
    if (context === undefined || context.activeTab !== 'work' || !context.previewVisible || context.workBlocksPreview) return false
    if (lease.preview.key !== key) return false
    const selected = context.selectedWorkValue
    if (selected === undefined) return false
    const item = lease.workItems.find(candidate => candidate.value === selected)
    if (item === undefined || item.source !== 'job' || !item.value.startsWith('job:')) return false
    return `job:${lease.parentSessionId}:${item.value.slice('job:'.length)}` === key
  }

  const schedulePreview = (lease: HubLease): void => {
    if (!isLeaseCurrent(lease)) return
    const context = lease.viewContext
    const selected = context?.selectedWorkValue
    const item = selected === undefined ? undefined : lease.workItems.find(candidate => candidate.value === selected)
    const eligible = context !== undefined
      && context.activeTab === 'work'
      && context.previewVisible
      && !previewPaused
      && !context.workBlocksPreview
      && !deps.isCleanedUp()
      && item !== undefined
      && item.source === 'job'
      && item.value.startsWith('job:')
      && lease.parentSessionId !== undefined
    if (!eligible || item === undefined) {
      releasePreview(lease)
      lease.handle?.setJobPreview(undefined)
      return
    }
    const jobId = item.value.slice('job:'.length)
    const key = `job:${lease.parentSessionId}:${jobId}`
    if (lease.preview.key === key) return
    releasePreview(lease)
    lease.preview.key = key
    const initial: SessionHubJobPreviewState = {
      jobId,
      kind: item.type ?? 'job',
      label: item.label,
      status: item.status,
      ...(item.detail === undefined ? {} : { detail: item.detail }),
    }
    lease.preview.state = initial
    lease.handle?.setJobPreview(initial)
    const timer = setTimeout(() => {
      lease.preview.timer = undefined
      if (!previewEligible(lease, key)) return
      try {
        const closer = deps.jobObservation.open(lease.parentSessionId, jobId, (snapshot) => {
          if (!previewEligible(lease, key)) return
          const next: SessionHubJobPreviewState = {
            ...(lease.preview.state ?? initial),
            ...(snapshot.label === '' ? {} : { label: snapshot.label }),
            ...(snapshot.kind === '' ? {} : { kind: snapshot.kind }),
            ...(snapshot.status === '' ? {} : { status: snapshot.status }),
            ...(snapshot.detail === undefined ? {} : { detail: snapshot.detail }),
            observed: snapshot,
          }
          lease.preview.state = next
          lease.handle?.setJobPreview(next)
        })
        if (!previewEligible(lease, key)) {
          closer()
          return
        }
        lease.preview.closer = closer
      } catch (error) {
        if (!previewEligible(lease, key)) return
        const failed: SessionHubJobPreviewState = {
          ...(lease.preview.state ?? initial),
          observationError: safeErrorMessage(error),
        }
        lease.preview.state = failed
        lease.handle?.setJobPreview(failed)
      }
    }, WAIT_FOR_JOB_PREVIEW_MS)
    timer.unref()
    lease.preview.timer = timer
  }

  const maybeRefreshProjections = (lease: HubLease): void => {
    if (!isLeaseCurrent(lease) || !lease.sideAvailable || lease.sideRefreshStarted) return
    if (deps.sidechat.readSideConversations(lease.parentSessionId).availability !== 'projection-missing') return
    lease.sideRefreshStarted = true
    const parentSessionId = lease.parentSessionId
    runDetached('session hub side projection refresh', async () => {
      try {
        await deps.sidechat.refreshProjections(parentSessionId)
      } finally {
        if (isLeaseCurrent(lease) && !deps.isCleanedUp()) pushSideState(lease)
      }
    }, {
      diag: deps.diag,
      sessionId: () => parentSessionId,
    })
  }

  const ensureSideSubscription = (lease: HubLease): void => {
    if (!isLeaseCurrent(lease) || !lease.sideAvailable || lease.sideSubscription !== undefined) return
    if (!deps.sidechat.available()) return
    const listener = (): void => {
      if (!isLeaseCurrent(lease) || deps.isCleanedUp()) return
      pushSideState(lease)
      maybeRefreshProjections(lease)
    }
    lease.sideSubscription = deps.sidechat.subscribeSideConversations(lease.parentSessionId, listener)
    pushSideState(lease)
    maybeRefreshProjections(lease)
  }

  const releaseLease = (lease: HubLease, reason: string): void => {
    if (lease.retired) return
    lease.retired = true
    if (activeHub === lease) activeHub = undefined
    if (pendingAttachHub === lease) pendingAttachHub = undefined
    const timer = lease.preview.timer
    lease.preview.timer = undefined
    const closer = lease.preview.closer
    lease.preview.closer = undefined
    lease.preview.key = undefined
    lease.preview.state = undefined
    const sideUnsubscribe = lease.sideSubscription
    lease.sideSubscription = undefined
    const renameAbort = lease.pendingRename?.abort
    lease.pendingRename = undefined
    lease.pendingArchive = undefined
    const workOnRetired = lease.workOnRetired
    lease.workOnRetired = undefined
    lease.workOnSelect = () => 'keep-open'
    runSyncDisposalSteps('session hub retire', [
      () => { if (timer !== undefined) clearTimeout(timer) },
      () => closer?.(),
      () => sideUnsubscribe?.(),
      () => renameAbort?.abort(),
      () => lease.terminalAbort.abort(),
      () => workOnRetired?.(reason),
    ])
  }

  const mountHub = (args: {
    readonly initialTab: SessionHubTabId
    readonly singleTabWork: boolean
    readonly sideAvailable: boolean
    readonly terminalsAvailable: boolean
    readonly work?: SessionHubWorkOpenOptions
    readonly workOnSelect?: HubLease['workOnSelect']
    readonly workOnClose?: (state: TaskBrowserViewState) => void
    readonly workOnRetired?: (reason: string) => void
  }): HubLease | undefined => {
    if (disposed) return undefined
    const parentSessionId = parentOf()
    if (parentSessionId === undefined) return undefined
    const parentSubject = deps.ownership.captureSubject()
    const lease: HubLease = {
      token: {},
      parentSessionId,
      parentSubject,
      singleTabWork: args.singleTabWork,
      sideAvailable: args.sideAvailable,
      handle: undefined,
      activeTab: args.initialTab,
      viewContext: undefined,
      workAttached: args.work !== undefined,
      workAttachInFlight: false,
      workOnSelect: args.workOnSelect ?? (() => 'keep-open'),
      workOnClose: args.workOnClose,
      workOnRetired: args.workOnRetired,
      workItems: args.work === undefined ? [] : [...args.work.items],
      sideSubscription: undefined,
      sideRefreshStarted: false,
      sideState: { availability: 'unavailable', items: [], renameAvailable: deps.sessionArchiveAction.renameAvailable },
      sideErrorMessage: undefined,
      lastArchived: undefined,
      busySessionId: undefined,
      pendingRename: undefined,
      pendingArchive: undefined,
      preview: {},
      terminalAbort: new AbortController(),
      terminalsAvailable: args.terminalsAvailable,
      terminalWatchStarted: false,
      terminalBusy: false,
      terminalsState: {
        loading: true,
        items: [],
        canSplitRight: deps.canSplitRight?.() === true,
        busy: false,
      },
      retired: false,
    }
    lease.sideState = readSideState(lease)
    const openOptions: SessionHubOpenOptions = {
      initialTab: args.initialTab,
      sidechatAvailable: args.sideAvailable,
      side: lease.sideState,
      terminalsAvailable: args.terminalsAvailable,
      terminals: lease.terminalsState,
      ...(deps.canSplitRight === undefined ? {} : { canSplitRight: deps.canSplitRight }),
      ...(args.work === undefined ? {} : { work: args.work }),
      onSelect: (value, options) => {
        if (!isLeaseCurrent(lease) || deps.isCleanedUp()) return 'keep-open'
        return lease.workOnSelect(value, options)
      },
      onCancel: (state) => {
        lease.workOnClose?.(state)
      },
      onRetired: (reason) => {
        releaseLease(lease, reason)
      },
      onViewContextChange: (context) => {
        if (!isLeaseCurrent(lease)) return
        const previousTab = lease.activeTab
        lease.viewContext = context
        lease.activeTab = context.activeTab
        if (context.activeTab === 'side') ensureSideSubscription(lease)
        if (context.activeTab === 'terminals') ensureTerminalsWatch(lease)
        if ((context.activeTab === 'work' || context.activeTab === 'team') && !lease.workAttached && !lease.workAttachInFlight) {
          lease.workAttachInFlight = true
          pendingAttachHub = lease
          try {
            deps.openTasksBrowser()
          } catch (error) {
            deps.diag.warn('session hub lazy work attach failed', { error: safeErrorMessage(error) })
          } finally {
            if (pendingAttachHub === lease) pendingAttachHub = undefined
            lease.workAttachInFlight = false
          }
          if (isLeaseCurrent(lease) && !lease.workAttached && lease.activeTab === 'work') {
            const fallback: SessionHubTabId = previousTab === 'side' && lease.sideAvailable
              ? 'side'
              : previousTab === 'terminals' && lease.terminalsAvailable
                ? 'terminals'
                : lease.sideAvailable
                  ? 'side'
                  : lease.terminalsAvailable
                    ? 'terminals'
                    : 'work'
            lease.handle?.setActiveTab(fallback)
          }
        }
        schedulePreview(lease)
      },
      onSideOpen: (sessionId, options) => handleSideOpen(lease, sessionId, options),
      ...(deps.canSplitSide === undefined ? {} : { canSplitSide: () => deps.canSplitSide?.() === true }),
      onSideNew: () => handleSideNew(lease),
      onSideRenameStart: (sessionId) => handleSideRenameStart(lease, sessionId),
      onSideRenameCommit: (sessionId, title) => handleSideRenameCommit(lease, sessionId, title),
      onSideRenameCancel: (sessionId) => handleSideRenameCancel(lease, sessionId),
      onSideArchive: (sessionId, settled) => handleSideArchive(lease, sessionId, settled),
      onSideArchiveConfirm: (sessionId) => handleSideArchiveConfirm(lease, sessionId),
      onSideArchiveCancel: (sessionId) => handleSideArchiveCancel(lease, sessionId),
      onSideUndo: () => handleSideUndo(lease),
      onTerminalAttach: (terminalId, attachOptions) => handleTerminalAttach(lease, terminalId, attachOptions),
      onTerminalCreate: () => handleTerminalCreate(lease),
      onTerminalHandBack: (terminalId, settled) => handleTerminalHandBack(lease, terminalId, settled),
      onTerminalHandBackConfirm: (terminalId) => handleTerminalHandBackConfirm(lease, terminalId),
      onTerminalClose: (terminalId) => handleTerminalClose(lease, terminalId),
    }
    const myMountSequence = ++mountSequence
    const handle = deps.presentation.openSessionHub(openOptions)
    lease.handle = handle
    if (lease.retired || disposed || mountSequence !== myMountSequence) {
      handle.close()
      return undefined
    }
    activeHub = lease
    if (args.initialTab === 'side') {
      ensureSideSubscription(lease)
      pushSideState(lease)
    }
    if (args.initialTab === 'terminals') ensureTerminalsWatch(lease)
    handle.refreshViewContext()
    return lease
  }

  const workOptionsOf = (
    items: readonly TaskPanelItem[],
    options: TaskBrowserPresentationOpen,
  ): SessionHubWorkOpenOptions => ({
    items,
    header: options.header,
    enableSearch: options.enableSearch,
    maxVisible: options.maxVisible,
    scope: options.scope,
    expandedIds: options.expandedIds,
    collapsedIds: options.collapsedIds,
    preferredValue: options.preferredValue,
    loading: options.loading,
    groupLabels: options.groupLabels,
    onRefresh: options.onRefresh,
    onStop: options.onStop,
    ...(options.canSplitRow === undefined ? {} : { canSplitRow: options.canSplitRow }),
    onViewportExpose: options.onViewportExpose,
    ...(options.team === undefined ? {} : { team: options.team }),
    ...(options.interactionCurrent === undefined ? {} : { interactionCurrent: options.interactionCurrent }),
    ...(options.singleTabWork === true ? { singleTabWork: true } : {}),
  })

  const makePresentationHandle = (
    lease: HubLease,
    onSelect: HubLease['workOnSelect'],
    onClose: (state: TaskBrowserViewState) => void,
    options: TaskBrowserPresentationOpen,
  ): TaskBrowserPresentationHandle => {
    lease.workAttached = true
    lease.workAttachInFlight = false
    lease.workOnSelect = onSelect
    lease.workOnClose = onClose
    lease.workOnRetired = options.onRetired
    return {
      close: () => {
        if (lease.retired) return
        lease.handle?.close()
      },
      setItems: (items, preferred) => {
        if (!isLeaseCurrent(lease)) return
        lease.workItems = [...items]
        lease.handle?.setItems(items, preferred)
        schedulePreview(lease)
      },
      setRefreshState: (state, error) => {
        if (!isLeaseCurrent(lease)) return
        lease.handle?.setRefreshState(state, error)
      },
      setTeamPage: (value) => {
        if (!isLeaseCurrent(lease)) return
        lease.handle?.setTeamPage(value)
      },
    }
  }

  const openBrowser: TaskCenterPresentationPort['openBrowser'] = (items, onSelect, onClose, options) => {
    if (disposed) {
      return {
        close: () => {},
        setItems: () => {},
        setRefreshState: () => {},
        setTeamPage: () => {},
      }
    }
    const pending = pendingAttachHub
    if (pending !== undefined && isLeaseCurrent(pending)) {
      pendingAttachHub = undefined
      const work = workOptionsOf(items, options)
      pending.workItems = [...items]
      pending.workOnSelect = onSelect
      pending.workOnClose = onClose
      pending.workOnRetired = options.onRetired
      pending.handle?.setWorkBinding(work)
      pending.workAttached = true
      pending.workAttachInFlight = false
      schedulePreview(pending)
      pending.handle?.refreshViewContext()
      return makePresentationHandle(pending, onSelect, onClose, options)
    }
    const previous = activeHub
    if (previous !== undefined && !previous.retired) {
      const beforeClose = mountSequence
      previous.handle?.close()
      if (disposed || mountSequence !== beforeClose) {
        return {
          close: () => {},
          setItems: () => {},
          setRefreshState: () => {},
          setTeamPage: () => {},
        }
      }
    }
    const singleTabWork = options.singleTabWork === true
    const sideAvailable = !singleTabWork && deps.sidechat.available()
    const terminalsAvailable = !singleTabWork && deps.terminal !== undefined && deps.attachTerminal !== undefined
    const work = workOptionsOf(items, options)
    const lease = mountHub({
      initialTab: 'work',
      singleTabWork,
      sideAvailable,
      terminalsAvailable,
      work,
      workOnSelect: onSelect,
      workOnClose: onClose,
      workOnRetired: options.onRetired,
    })
    if (lease === undefined) {
      return {
        close: () => {},
        setItems: () => {},
        setRefreshState: () => {},
        setTeamPage: () => {},
      }
    }
    return makePresentationHandle(lease, onSelect, onClose, options)
  }

  // ── Side actions ────────────────────────────────────────────────────────

  const announceOperation = (
    result: SessionHubSideOperationResult,
    fallbackError: string,
    parentSessionId: string,
  ): void => {
    if (disposed || deps.isCleanedUp()) return
    if ((deps.sideSurface()?.activeSideRef()?.parentSessionId ?? deps.ownership.currentSessionId()) !== parentSessionId) return
    if (result.kind === 'error') deps.notify(result.text ?? fallbackError, 'error')
    else if (result.kind === 'info' && result.text !== undefined) deps.notify(result.text, 'info')
  }

  const handleSideOpen = (
    lease: HubLease,
    sessionId: string,
    options?: { readonly forceFullscreen?: boolean },
  ): void => {
    if (!isLeaseCurrent(lease) || !parentCurrent(lease)) return
    const surface = deps.sideSurface()
    const activeSide = surface?.activeSideRef()
    const parentSessionId = lease.parentSessionId
    if (activeSide?.sideSessionId === sessionId) {
      lease.handle?.close()
      return
    }
    const wasInSide = activeSide !== undefined
    lease.handle?.close()
    if (surface === undefined) {
      deps.notify('Side conversations are unavailable.', 'error')
      return
    }
    runOwned('side hub open conversation', (): Promise<SessionHubSideOperationResult> => {
      if (wasInSide) {
        if (deps.sideSurface()?.activeSideRef() !== undefined) {
          deps.sideSurface()?.exitToMain({ restoreMainDraft: true })
        }
      }
      const currentSurface = deps.sideSurface()
      if (currentSurface === undefined) {
        return Promise.resolve({ kind: 'error' as const, text: 'Side conversations are unavailable.' })
      }
      return currentSurface.openExistingSide(parentSessionId, sessionId, options)
    }, {
      diag: deps.diag,
      sessionId: () => parentSessionId,
      onResult: (result) => announceOperation(result, 'Could not open the side conversation.', parentSessionId),
      onError: (error) => {
        if (disposed || deps.isCleanedUp()) return
        if ((deps.sideSurface()?.activeSideRef()?.parentSessionId ?? deps.ownership.currentSessionId()) !== parentSessionId) return
        deps.notify(`Could not open the side conversation: ${safeErrorMessage(error)}`, 'error')
      },
    })
  }

  const handleSideNew = (lease: HubLease): void => {
    if (!isLeaseCurrent(lease) || !parentCurrent(lease)) return
    const surface = deps.sideSurface()
    if (surface?.activeSideRef() !== undefined) {
      lease.sideErrorMessage = ALREADY_IN_SIDE_MESSAGE
      pushSideState(lease)
      return
    }
    const parentSessionId = lease.parentSessionId
    lease.handle?.close()
    if (surface === undefined) {
      deps.notify('Side conversations are unavailable.', 'error')
      return
    }
    runOwned('side hub new conversation', () => surface.openNewSide(), {
      diag: deps.diag,
      sessionId: () => parentSessionId,
      onResult: (result) => announceOperation(result, 'Could not start a side conversation.', parentSessionId),
      onError: (error) => {
        if (disposed || deps.isCleanedUp()) return
        if ((deps.sideSurface()?.activeSideRef()?.parentSessionId ?? deps.ownership.currentSessionId()) !== parentSessionId) return
        deps.notify(`Could not start a side conversation: ${safeErrorMessage(error)}`, 'error')
      },
    })
  }

  const handleSideRenameStart = (lease: HubLease, sessionId: string): SessionHubSideRenameStart => {
    if (!isLeaseCurrent(lease) || !parentCurrent(lease)) {
      return { kind: 'notice', notice: 'The Session Hub is no longer available.' }
    }
    if (lease.busySessionId !== undefined) {
      return { kind: 'notice', notice: 'Another side conversation operation is still in progress.' }
    }
    const row = lease.sideState.items.find(candidate => candidate.sessionId === sessionId)
    if (row === undefined) {
      const notice = 'The side conversation is no longer available.'
      lease.sideErrorMessage = notice
      pushSideState(lease)
      return { kind: 'notice', notice }
    }
    if (lease.pendingRename !== undefined) lease.pendingRename.abort.abort()
    lease.pendingRename = undefined
    const admission: SessionRenameAdmissionOutcome = deps.sessionArchiveAction.renameAdmission({
      sessionId,
      viewRevision: deps.workspaceArchive.snapshot().revision,
      ...(row.formatStatus === undefined ? {} : { formatStatus: row.formatStatus }),
    })
    if (admission.kind !== 'editable') {
      const notice = admission.kind === 'stale' ? 'Session list changed — try again.' : admission.notice
      lease.sideErrorMessage = notice
      pushSideState(lease)
      return { kind: 'notice', notice }
    }
    const abort = new AbortController()
    const initialTitle = row.title ?? ''
    lease.pendingRename = { sessionId, intent: admission.intent, abort, initialTitle }
    lease.sideErrorMessage = undefined
    pushSideState(lease)
    return { kind: 'edit', sessionId, initialTitle }
  }

  const describeRenameOutcome = (outcome: SessionRenameActionOutcome): { readonly success: boolean; readonly notice: string } => {
    if (outcome.kind === 'renamed' || outcome.kind === 'committed-with-cleanup-issue') {
      return { success: true, notice: outcome.notice }
    }
    if (outcome.kind === 'stale') return { success: false, notice: 'Session list changed — try again.' }
    return { success: false, notice: outcome.notice }
  }

  const handleSideRenameCommit = (lease: HubLease, sessionId: string, title: string): void => {
    if (!isLeaseCurrent(lease)) return
    const pending = lease.pendingRename
    if (pending === undefined || pending.sessionId !== sessionId) return
    const trimmed = title.trim()
    if (trimmed === '') return
    lease.busySessionId = sessionId
    lease.sideErrorMessage = undefined
    pushSideState(lease)
    const liveAdmission = (): boolean => isLeaseCurrent(lease) && parentCurrent(lease)
    runOwned('side hub rename conversation', () =>
      deps.sessionArchiveAction.rename(pending.intent, trimmed, liveAdmission, pending.abort.signal), {
      diag: deps.diag,
      sessionId: () => lease.parentSessionId,
      isCancellation: error => pending.abort.signal.aborted,
      onResult: (outcome) => {
        if (lease.pendingRename === pending) lease.pendingRename = undefined
        if (!isLeaseCurrent(lease)) return
        lease.busySessionId = undefined
        const described = describeRenameOutcome(outcome)
        if (described.success) {
          lease.sideErrorMessage = undefined
          deps.notify(described.notice, 'info')
        } else {
          lease.sideErrorMessage = described.notice
        }
        pushSideState(lease)
      },
      onCancel: () => {
        if (lease.pendingRename === pending) lease.pendingRename = undefined
        if (!isLeaseCurrent(lease)) return
        lease.busySessionId = undefined
        pushSideState(lease)
      },
      onError: (error) => {
        if (lease.pendingRename === pending) lease.pendingRename = undefined
        if (!isLeaseCurrent(lease)) return
        lease.busySessionId = undefined
        lease.sideErrorMessage = `Could not rename the side conversation: ${safeErrorMessage(error)}`
        pushSideState(lease)
      },
    })
  }

  const handleSideRenameCancel = (lease: HubLease, sessionId: string): void => {
    if (lease.pendingRename?.sessionId !== sessionId) return
    lease.pendingRename.abort.abort()
    lease.pendingRename = undefined
  }

  const describeArchiveOutcome = (outcome: SessionArchiveActionOutcome): { readonly success: boolean; readonly notice?: string; readonly confirm?: boolean } => {
    if (outcome.kind === 'archived') return { success: true, notice: outcome.notice }
    if (outcome.kind === 'needs-confirmation') return { success: false, confirm: true }
    if (outcome.kind === 'stale') return { success: false, notice: 'Session list changed — try again.' }
    return { success: false, notice: outcome.notice }
  }

  const finishArchiveResult = (
    lease: HubLease,
    outcome: SessionArchiveActionOutcome,
    sessionId: string,
    displayTitle: string,
    target: SessionArchiveTarget,
  ): boolean => {
    if (!isLeaseCurrent(lease)) return false
    lease.busySessionId = undefined
    const described = describeArchiveOutcome(outcome)
    if (described.confirm === true) {
      lease.pendingArchive = {
        sessionId,
        target,
        displayTitle,
      }
      pushSideState(lease)
      return true
    }
    if (described.success) {
      lease.lastArchived = { sessionId, displayTitle }
      lease.pendingArchive = undefined
      lease.sideErrorMessage = undefined
      if (described.notice !== undefined) deps.notify(described.notice, 'info')
    } else {
      lease.sideErrorMessage = described.notice ?? 'The side conversation could not be archived.'
    }
    pushSideState(lease)
    return false
  }

  const handleSideArchive = (lease: HubLease, sessionId: string, settled: (result: 'confirm' | 'handled') => void): void => {
    if (!isLeaseCurrent(lease) || !parentCurrent(lease) || lease.busySessionId !== undefined) {
      settled('handled')
      return
    }
    const row = lease.sideState.items.find(candidate => candidate.sessionId === sessionId)
    if (row === undefined) {
      lease.sideErrorMessage = 'The side conversation is no longer available.'
      pushSideState(lease)
      settled('handled')
      return
    }
    const activeSide = deps.sideSurface()?.activeSideRef()
    if (activeSide?.sideSessionId === sessionId || lease.sideState.activeSideSessionId === sessionId) {
      const hint = deps.sideToggleKeyHint() ?? ''
      const backCue = hint === '' ? '(/back)' : `(${hint})`
      lease.sideErrorMessage = `Switch back to main ${backCue} before archiving the active side conversation.`
      pushSideState(lease)
      settled('handled')
      return
    }
    const target: SessionArchiveTarget = {
      sessionId,
      viewRevision: deps.workspaceArchive.snapshot().revision,
    }
    lease.busySessionId = sessionId
    lease.sideErrorMessage = undefined
    pushSideState(lease)
    runOwned('side hub archive conversation', () => deps.sessionArchiveAction.archive(target), {
      diag: deps.diag,
      sessionId: () => lease.parentSessionId,
      onResult: (outcome) => {
        if (!isLeaseCurrent(lease)) {
          settled('handled')
          return
        }
        const needsConfirm = finishArchiveResult(lease, outcome, sessionId, row.displayTitle, target)
        settled(needsConfirm ? 'confirm' : 'handled')
      },
      onCancel: () => {
        if (!isLeaseCurrent(lease)) {
          settled('handled')
          return
        }
        lease.busySessionId = undefined
        pushSideState(lease)
        settled('handled')
      },
      onError: (error) => {
        if (!isLeaseCurrent(lease)) {
          settled('handled')
          return
        }
        lease.busySessionId = undefined
        lease.sideErrorMessage = `Could not archive the side conversation: ${safeErrorMessage(error)}`
        pushSideState(lease)
        settled('handled')
      },
    })
  }

  const handleSideArchiveConfirm = (lease: HubLease, sessionId: string): void => {
    if (!isLeaseCurrent(lease) || !parentCurrent(lease)) return
    const pending = lease.pendingArchive
    if (pending === undefined || pending.sessionId !== sessionId) return
    lease.pendingArchive = undefined
    lease.busySessionId = sessionId
    lease.sideErrorMessage = undefined
    pushSideState(lease)
    runOwned('side hub confirm archive', () => deps.sessionArchiveAction.confirmStop(pending.target), {
      diag: deps.diag,
      sessionId: () => lease.parentSessionId,
      onResult: (outcome) => {
        if (!isLeaseCurrent(lease)) return
        finishArchiveResult(lease, outcome, sessionId, pending.displayTitle, pending.target)
      },
      onCancel: () => {
        if (!isLeaseCurrent(lease)) return
        lease.busySessionId = undefined
        pushSideState(lease)
      },
      onError: (error) => {
        if (!isLeaseCurrent(lease)) return
        lease.busySessionId = undefined
        lease.sideErrorMessage = `Could not archive the side conversation: ${safeErrorMessage(error)}`
        pushSideState(lease)
      },
    })
  }

  const handleSideArchiveCancel = (lease: HubLease, sessionId: string): void => {
    if (lease.pendingArchive?.sessionId === sessionId) lease.pendingArchive = undefined
  }

  const handleSideUndo = (lease: HubLease): void => {
    if (!isLeaseCurrent(lease) || !parentCurrent(lease) || lease.busySessionId !== undefined) return
    const last = lease.lastArchived
    if (last === undefined) return
    const target: SessionArchiveTarget = {
      sessionId: last.sessionId,
      viewRevision: deps.workspaceArchive.snapshot().revision,
    }
    lease.busySessionId = last.sessionId
    lease.sideErrorMessage = undefined
    pushSideState(lease)
    runOwned('side hub unarchive conversation', () => deps.sessionArchiveAction.unarchive(target), {
      diag: deps.diag,
      sessionId: () => lease.parentSessionId,
      onResult: (outcome) => {
        if (!isLeaseCurrent(lease)) return
        lease.busySessionId = undefined
        if (outcome.kind === 'unarchived') {
          lease.lastArchived = undefined
          lease.sideErrorMessage = undefined
          deps.notify(outcome.notice, 'info')
        } else if (outcome.kind === 'stale') {
          lease.sideErrorMessage = 'Session list changed — try again.'
        } else if ('notice' in outcome) {
          lease.sideErrorMessage = outcome.notice
        } else {
          lease.sideErrorMessage = 'The side conversation could not be restored.'
        }
        pushSideState(lease)
      },
      onCancel: () => {
        if (!isLeaseCurrent(lease)) return
        lease.busySessionId = undefined
        pushSideState(lease)
      },
      onError: (error) => {
        if (!isLeaseCurrent(lease)) return
        lease.busySessionId = undefined
        lease.sideErrorMessage = `Could not restore the side conversation: ${safeErrorMessage(error)}`
        pushSideState(lease)
      },
    })
  }

  // ── Public coordinator surface ──────────────────────────────────────────

  return {
    asTaskCenterPresentation(base) {
      quickPresentationSink = base
      return {
        ...base,
        openBrowser,
        setQuickTaskItems: (items) => {
          if (disposed) return
          lastWorkQuickItems = [...items]
          syncQuickSideSubscription()
          publishMergedQuickItems()
        },
      }
    },
    syncQuickSession,
    canProbeQuickTerminals,
    probeQuickTerminals,
    clearQuickTerminals,
    openQuickItem,
    openSideList() {
      if (disposed) return { kind: 'error', text: 'Session Hub is unavailable.' }
      if (!deps.display().supportsTaskCenter) {
        return { kind: 'error', text: 'Session Hub is unavailable in this renderer.' }
      }
      if (!deps.sidechat.available()) {
        return { kind: 'error', text: SIDE_PLUGIN_INSTALL_MESSAGE }
      }
      const activeSide = deps.sideSurface()?.activeSideRef()
      const parentSessionId = activeSide?.parentSessionId ?? deps.ownership.currentSessionId()
      if (parentSessionId === undefined) {
        deps.notify('No active session.', 'info')
        return { kind: 'success' }
      }
      const existing = activeHub
      if (existing !== undefined && isLeaseCurrent(existing)) {
        if (!existing.singleTabWork) {
          existing.handle?.setActiveTab('side')
          ensureSideSubscription(existing)
          pushSideState(existing)
          return { kind: 'success' }
        }
        const beforeClose = mountSequence
        existing.handle?.close()
        if (disposed || mountSequence !== beforeClose) {
          return { kind: 'error', text: 'Session Hub is unavailable.' }
        }
      }
      const lease = mountHub({
        initialTab: 'side',
        singleTabWork: false,
        sideAvailable: true,
        terminalsAvailable: deps.terminal !== undefined && deps.attachTerminal !== undefined,
      })
      if (lease === undefined) return { kind: 'error', text: 'Session Hub is unavailable.' }
      ensureSideSubscription(lease)
      maybeRefreshProjections(lease)
      pushSideState(lease)
      return { kind: 'success' }
    },
    openTerminals() {
      if (disposed) return { kind: 'error', text: 'Session Hub is unavailable.' }
      if (!deps.display().supportsTaskCenter) {
        return { kind: 'error', text: 'Session Hub is unavailable in this renderer.' }
      }
      const parentSessionId = parentOf()
      if (parentSessionId === undefined) {
        deps.notify('No active session. Start or open a session before managing terminals.', 'info')
        return { kind: 'success' }
      }
      if (deps.terminal === undefined || deps.attachTerminal === undefined) {
        return { kind: 'error', text: 'Session Hub is unavailable.' }
      }
      const existing = activeHub
      if (existing !== undefined && isLeaseCurrent(existing)) {
        if (!existing.singleTabWork && existing.terminalsAvailable
          && existing.parentSessionId === parentSessionId && parentCurrent(existing)) {
          existing.handle?.setActiveTab('terminals')
          ensureTerminalsWatch(existing)
          return { kind: 'success' }
        }
        const beforeClose = mountSequence
        existing.handle?.close()
        if (disposed || mountSequence !== beforeClose) {
          return { kind: 'error', text: 'Session Hub is unavailable.' }
        }
      }
      const lease = mountHub({
        initialTab: 'terminals',
        singleTabWork: false,
        sideAvailable: deps.sidechat.available(),
        terminalsAvailable: true,
      })
      if (lease === undefined) return { kind: 'error', text: 'Session Hub is unavailable.' }
      return { kind: 'success' }
    },
    setJobViewerOpen(open) {
      if (disposed) return
      if (!open && (disposed || deps.isCleanedUp())) return
      if (deps.isCleanedUp()) return
      previewPaused = open
      if (activeHub === undefined) return
      if (open) {
        releasePreview(activeHub)
        activeHub.handle?.setJobPreview(undefined)
      } else {
        schedulePreview(activeHub)
      }
    },
    resetSession() {
      if (disposed) return
      mountSequence += 1
      sessionGeneration += 1
      pendingAttachHub = undefined
      previewPaused = false
      quickTerminalProbeSeq += 1
      const probe = quickTerminalProbe
      quickTerminalProbe = undefined
      if (probe !== undefined) {
        probe.abort.abort()
        settleQuickTerminalProbe(probe, false)
      }
      activeQuickTerminals = []
      lastWorkQuickItems = []
      releaseQuickSideSubscription()
      if (quickPresentationSink !== undefined) quickPresentationSink.setQuickTaskItems([])
      const lease = activeHub
      if (lease !== undefined && !lease.retired) {
        lease.handle?.close()
        if (!lease.retired) releaseLease(lease, 'external')
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      mountSequence += 1
      sessionGeneration += 1
      pendingAttachHub = undefined
      quickTerminalProbeSeq += 1
      const probe = quickTerminalProbe
      quickTerminalProbe = undefined
      if (probe !== undefined) {
        probe.abort.abort()
        settleQuickTerminalProbe(probe, false)
      }
      activeQuickTerminals = []
      lastWorkQuickItems = []
      releaseQuickSideSubscription()
      const lease = activeHub
      activeHub = undefined
      if (lease !== undefined) {
        try {
          lease.handle?.close()
        } finally {
          releaseLease(lease, 'external')
        }
      }
    },
  }
}
