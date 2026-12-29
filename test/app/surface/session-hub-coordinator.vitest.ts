/**
 * Session Hub coordinator + real TuiApp/TaskRuntime integration (PR4).
 */

import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import type {
  TerminalCreateRequest,
  TerminalEnvironment,
  TerminalHandBackOutcome,
  TerminalShell,
  WebTerminalId,
  WebTerminalInfo,
} from '@deepseek-ai/dsh-api-terminal-controller/types'
import { TuiApp, type OwnedRunner } from '../../../src/tui-app.ts'
import { VirtualTerminal } from '../../support/virtual-terminal.ts'
import { waitForFrame } from '../../support/frame-wait.ts'
import { createDiag, type Diag } from '../../../src/runtime/process/diagnostics.ts'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { runOwned } from '../../../src/runtime/process/tasks.ts'
import { pituiDisplaySeam } from '../../../src/app/surface/display-seam-pitui.ts'
import { pituiTaskCenterPresentation } from '../../../src/app/surface/task-presentation-pitui.ts'
import { pituiSessionHubPresentation } from '../../../src/app/surface/session-hub-presentation-pitui.ts'
import {
  createSessionHubCoordinator,
  type SessionHubCoordinatorDeps,
  type SessionHubCoordinator,
  type SessionHubSideSurface,
  type SessionHubOwnership,
} from '../../../src/app/surface/session-hub-coordinator.ts'
import {
  createTaskRuntime,
  type TaskRuntime,
  type TaskSurfaceSource,
} from '../../../src/app/surface/task-runtime.ts'
import { SessionArchiveActionOwner } from '../../../src/app/command/session-archive-action.ts'
import type { WorkspaceArchiveObservation } from '../../../src/app/session/workspace-archive-observation.ts'
import type { SessionArchiveMutationPort } from '../../../src/runtime/session-archive-mutation-port.ts'
import type { SelectedSessionTitlePort, SelectedSessionTitleRequest, SelectedSessionTitleOutcome } from '../../../src/runtime/selected-session-title-port.ts'
import type { JobObservationPort, JobObservedSnapshot } from '../../../src/runtime/job-observation-port.ts'
import type {
  SidechatPort,
  SideConversationSummary,
  SideConversationsAvailability,
  SideConversationsSnapshot,
} from '../../../src/runtime/sidechat-port.ts'
import type { SideOperationResult } from '../../../src/app/surface/side-surface-runtime.ts'
import type { SessionSubject } from '../../../src/app/session/subject.ts'
import type { TaskSubagentEntry } from '../../../src/runtime/task-read-port.ts'
import type { TaskBrowserJobInput } from '../../../src/domain/task/browser.ts'
import { ALREADY_IN_SIDE_MESSAGE, SIDE_PLUGIN_INSTALL_MESSAGE } from '../../../src/app/surface/side-surface-runtime.ts'
import type { SessionHubSideRenameStart, SessionHubSideViewState } from '../../../src/app/surface/session-hub-presentation-port.ts'
import type {
  SessionHubOpenOptions,
  SessionHubTerminalAttachOutcome,
} from '../../../src/app/surface/session-hub-presentation-port.ts'
import type { TaskPanelItem } from '../../../src/app/surface/task-presentation.ts'
import type { TerminalPort } from '../../../src/runtime/terminal-port.ts'
import { TERMINAL_OPEN_FULLSCREEN_LABEL } from '../../../src/tui/keybindings/hints.ts'
import { createSurfaceRuntime, type SurfaceMountDeps } from '../../../src/app/surface/runtime.ts'
import { createPluginManagerWorkspacePanel } from '../../../src/tui/plugin-manager/workspace.ts'
import { installVirtualProcessTerminal } from '../../support/runner-harness.ts'

const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
const strip = (text: string): string => stripTerminalSequences(text)

const TERM_ID = 'term-1' as WebTerminalId
const AGENT_ID = 'term-agent' as WebTerminalId

function terminalInfo(overrides: Partial<WebTerminalInfo> = {}): WebTerminalInfo {
  return {
    id: TERM_ID,
    title: 'Build',
    shell: { path: '/bin/sh', args: [], name: 'sh' },
    cwd: '/workspace',
    cols: 80,
    rows: 24,
    state: 'running',
    exitCode: null,
    origin: 'user',
    control: 'user',
    ...overrides,
  }
}

class TestTerminalPort implements TerminalPort {
  terminals: WebTerminalInfo[] = []
  availableShells: readonly TerminalShell[] = [{ path: '/bin/zsh', args: [], name: 'zsh' }]
  watchCalls = 0
  watchSessionIds: string[] = []
  watchSignals: AbortSignal[] = []
  watchClosed = 0
  watchFailure: Error | undefined
  environmentCalls = 0
  shellsCalls = 0
  maxCols = 120
  maxRows = 40
  createCalls: TerminalCreateRequest[] = []
  createFailure: Error | undefined
  createWait: Promise<void> | undefined
  handBackCalls: Array<{ readonly sessionId: string; readonly terminalId: WebTerminalId; readonly confirmed: boolean }> = []
  handBackOutcomes: TerminalHandBackOutcome[] = ['returned']
  handBackFailure: Error | undefined
  handBackWait: Promise<void> | undefined
  closeCalls: Array<{ readonly sessionId: string; readonly terminalId: WebTerminalId }> = []
  closeFailure: Error | undefined
  closeWait: Promise<void> | undefined
  listCalls: Array<{ readonly sessionId: string; readonly signal: AbortSignal | undefined }> = []
  listFailure: Error | undefined
  listWait: Promise<void> | undefined
  listHandlerAbort = false
  private watchVersion = 0
  private readonly watchWaiters = new Set<() => void>()

  async environment(): Promise<TerminalEnvironment> {
    this.environmentCalls += 1
    return {
      cwd: '/workspace',
      maxInputBytes: 4096,
      maxBufferedBytes: 8192,
      maxCols: this.maxCols,
      maxRows: this.maxRows,
      scrollback: 1000,
    }
  }

  async shells(): Promise<readonly TerminalShell[]> {
    this.shellsCalls += 1
    return this.availableShells
  }

  async list(sessionId: string, signal?: AbortSignal): Promise<readonly WebTerminalInfo[]> {
    this.listCalls.push({ sessionId, signal })
    if (this.listWait !== undefined) await this.listWait
    if (this.listHandlerAbort) {
      const error = new Error('list aborted')
      error.name = 'AbortError'
      throw error
    }
    if (this.listFailure !== undefined) throw this.listFailure
    return this.terminals
  }

  async create(_sessionId: string, request: TerminalCreateRequest): Promise<WebTerminalInfo> {
    this.createCalls.push(request)
    if (this.createWait !== undefined) await this.createWait
    if (this.createFailure !== undefined) throw this.createFailure
    const created: WebTerminalInfo = {
      id: request.id,
      title: `New terminal ${this.createCalls.length}`,
      shell: { path: request.shellPath ?? '/bin/sh', args: [], name: 'shell' },
      cwd: '/workspace',
      cols: request.cols,
      rows: request.rows,
      state: 'running',
      exitCode: null,
      origin: 'user',
      control: 'user',
    }
    this.publish([...this.terminals, created])
    return created
  }

  watch(sessionId: string, signal: AbortSignal): AsyncIterable<readonly WebTerminalInfo[]> {
    this.watchCalls += 1
    this.watchSessionIds.push(sessionId)
    this.watchSignals.push(signal)
    const port = this
    return {
      [Symbol.asyncIterator]: async function* () {
        try {
          let version = port.watchVersion
          while (!signal.aborted) {
            if (port.watchFailure !== undefined) throw port.watchFailure
            yield port.terminals
            await port.waitForWatchChange(version, signal)
            version = port.watchVersion
          }
        } finally {
          port.watchClosed += 1
        }
      },
    }
  }

  publish(terminals: WebTerminalInfo[]): void {
    this.terminals = terminals
    this.watchVersion += 1
    for (const wake of [...this.watchWaiters]) wake()
  }

  attach(): never {
    throw new Error('attach is supplied through the Session Hub attach callback')
  }

  async handBack(
    sessionId: string,
    terminalId: WebTerminalId,
    confirmed: boolean,
  ): Promise<TerminalHandBackOutcome> {
    this.handBackCalls.push({ sessionId, terminalId, confirmed })
    if (this.handBackWait !== undefined) await this.handBackWait
    if (this.handBackFailure !== undefined) throw this.handBackFailure
    return this.handBackOutcomes.shift() ?? 'returned'
  }

  async close(sessionId: string, terminalId: WebTerminalId): Promise<void> {
    this.closeCalls.push({ sessionId, terminalId })
    if (this.closeWait !== undefined) await this.closeWait
    if (this.closeFailure !== undefined) throw this.closeFailure
  }

  dispose(): void {}

  private waitForWatchChange(version: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.watchVersion !== version) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const wake = (): void => {
        this.watchWaiters.delete(wake)
        signal.removeEventListener('abort', wake)
        resolve()
      }
      this.watchWaiters.add(wake)
      signal.addEventListener('abort', wake, { once: true })
    })
  }
}

class FakeSidechat implements SidechatPort {
  availableFlag = true
  snapshot: { availability: SideConversationsAvailability; items: SideConversationSummary[] } = { availability: 'ready', items: [] }
  readonly byParent = new Map<string, { availability: SideConversationsAvailability; items: SideConversationSummary[] }>()
  readonly listeners = new Set<() => void>()
  readonly subscriptionParents: string[] = []
  refreshCalls = 0
  available(): boolean { return this.availableFlag }
  async fork(): Promise<never> { throw new Error('unused') }
  async waitUntilListed(): Promise<'listed'> { return 'listed' }
  async archiveUnused(): Promise<never> { throw new Error('unused') }
  readSideConversations(parentSessionId: string): SideConversationsSnapshot {
    const snapshot = this.byParent.get(parentSessionId) ?? this.snapshot
    return { availability: snapshot.availability, items: [...snapshot.items] }
  }
  subscribeSideConversations(parentSessionId: string, listener: () => void): () => void {
    this.subscriptionParents.push(parentSessionId)
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  async refreshProjections(): Promise<void> { this.refreshCalls += 1 }
  dispose(): void { this.listeners.clear() }
  emit(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

function sideRow(index: number, overrides: Partial<SideConversationSummary> = {}): SideConversationSummary {
  return {
    sessionId: `side-${index}`,
    parentSessionId: 'main',
    title: `Old ${index}`,
    displayTitle: `Display ${index}`,
    updatedAt: Date.now() - index * 1000,
    running: false,
    status: 'idle',
    firstUseIndex: index,
    formatStatus: 'current',
    ...overrides,
  }
}

interface HarnessOptions {
  readonly columns?: number
  readonly rows?: number
  readonly fullscreen?: boolean
  readonly side?: FakeSidechat
  readonly activeSide?: { readonly sideSessionId: string; readonly parentSessionId: string; readonly viewerGeneration: number }
  readonly supportTaskCenter?: boolean
  readonly sidechatAvailable?: boolean
  readonly currentSessionId?: () => string | undefined
  readonly sideItems?: SideConversationSummary[]
  readonly sideAvailability?: SideConversationsAvailability
  readonly jobs?: TaskBrowserJobInput[]
  readonly descendants?: TaskSubagentEntry[]
  readonly copy?: (text: string) => Promise<boolean>
  readonly holdingRename?: { promise: Promise<SelectedSessionTitleOutcome>; signal?: AbortSignal }
  readonly onArchiveMutation?: (sessionId: string, stop?: boolean) => void
  readonly canSplitSide?: boolean
  readonly terminal?: TestTerminalPort
  readonly attachTerminal?: SessionHubCoordinatorDeps['attachTerminal']
  readonly canSplitRight?: () => boolean
  readonly failWorkAttach?: boolean
  readonly noSideSurface?: boolean
  readonly openExistingSide?: (parentSessionId: string, sideSessionId: string) => Promise<SideOperationResult>
  readonly diag?: Diag
}

interface Harness {
  readonly app: TuiApp
  readonly vt: VirtualTerminal
  readonly tasks: TaskRuntime
  readonly coordinator: SessionHubCoordinator
  readonly sidechat: FakeSidechat
  readonly openSessionHubCalls: () => number
  readonly openTasksBrowserCalls: () => number
  readonly notices: Array<{ readonly text: string; readonly kind: string | undefined }>
  readonly archived: Set<string>
  readonly archiveCalls: string[]
  readonly renameRequests: SelectedSessionTitleRequest[]
  readonly copied: string[]
  readonly exitCalls: string[]
  readonly jobOpened: Array<{ readonly sessionId: string | undefined; readonly jobId: string; readonly closed: number; readonly listener: (snapshot: JobObservedSnapshot) => void }>
  readonly sideSurface: SessionHubSideSurface & { activeSide: { readonly sideSessionId: string; readonly parentSessionId: string; readonly viewerGeneration: number } | undefined }
  readonly setOfficeAction: (sessionId: string) => void
  readonly emitObservation: (jobId: string, snapshot: JobObservedSnapshot) => void
  readonly revision: { value: number }
  readonly setRenameOutcome: (outcome: SelectedSessionTitleOutcome) => void
  readonly setRenameHold: (hold: { promise: Promise<SelectedSessionTitleOutcome>; signal?: AbortSignal } | undefined) => void
  readonly invalidateSubject: () => void
  readonly terminal: TestTerminalPort | undefined
  readonly quickItems: () => readonly TaskPanelItem[]
  readonly quickCommits: () => readonly (readonly TaskPanelItem[])[]
  readonly disposeAll: () => void
}

function harness(options: HarnessOptions = {}): Harness {
  const vt = new VirtualTerminal(options.columns ?? 120, options.rows ?? 36)
  const harnessDiag = options.diag ?? diag
  const owned: OwnedRunner = (label, task, settle) => runOwned(label, task, { ...settle, diag: harnessDiag })
  const notices: Array<{ readonly text: string; readonly kind: string | undefined }> = []
  const copied: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    runOwned: owned,
  }, {
    copySelection: options.copy ?? (async (text) => { copied.push(text); return true }),
  })
  app.start()
  const quickCommits: TaskPanelItem[][] = []
  const originalSetQuickTaskItems = app.setQuickTaskItems
  app.setQuickTaskItems = function (this: TuiApp, items: readonly TaskPanelItem[]): void {
    quickCommits.push(items.map(item => ({ ...item })))
    originalSetQuickTaskItems.call(this, items)
  }
  const originalNotify = app.notify
  app.notify = function (this: TuiApp, text, kind) {
    notices.push({ text, kind })
    originalNotify.call(this, text, kind)
  }
  let openSessionHubCalls = 0
  const originalOpenHub = app.openSessionHub
  app.openSessionHub = function (this: TuiApp, openOptions) {
    openSessionHubCalls += 1
    return originalOpenHub.call(this, openOptions)
  }
  if (options.fullscreen === true) {
    app.setFullscreen(true)
  }
  const sidechat = options.side ?? new FakeSidechat()
  if (options.sideItems !== undefined) {
    sidechat.snapshot = { availability: options.sideAvailability ?? 'ready', items: [...options.sideItems] }
  } else if (options.sideAvailability !== undefined) {
    sidechat.snapshot = { availability: options.sideAvailability, items: [...sidechat.snapshot.items] }
  }
  if (options.sidechatAvailable !== undefined) sidechat.availableFlag = options.sidechatAvailable
  const exitCalls: string[] = []
  const sideSurface = {
    activeSide: options.activeSide,
    activeSideRef() { return this.activeSide },
    read() { return this.activeSide === undefined ? undefined : { parentTitle: 'Parent Main' } },
    exitToMain(exitOptions?: { restoreMainDraft?: boolean }) {
      exitCalls.push(`exitToMain:${exitOptions?.restoreMainDraft}`)
      this.activeSide = undefined
      return true
    },
    openExistingSide(
      parentSessionId: string,
      sideSessionId: string,
      openOptions?: { readonly forceFullscreen?: boolean },
    ): Promise<SideOperationResult> {
      exitCalls.push(openOptions?.forceFullscreen === true
        ? `openExistingSide:${parentSessionId}:${sideSessionId}:fullscreen`
        : `openExistingSide:${parentSessionId}:${sideSessionId}`)
      if (options.openExistingSide !== undefined) return options.openExistingSide(parentSessionId, sideSessionId)
      return Promise.resolve({ kind: 'success' })
    },
    openNewSide(): Promise<SideOperationResult> {
      exitCalls.push('openNewSide')
      return Promise.resolve({ kind: 'success' })
    },
  }
  const archived = new Set<string>()
  const archiveCalls: string[] = []
  const revision = { value: 1 }
  const observation = {
    snapshot: () => ({
      state: 'ready' as const,
      revision: revision.value,
      items: [],
      archivedSessionIds: new Set(archived),
      pinnedSessionIds: [],
      generation: 1,
    }),
    archiveState: (sessionId: string) => archived.has(sessionId) ? 'archived' : 'current',
    revision: () => revision.value,
    subscribe: () => () => {},
    subscribeListener: (_listener: () => void) => () => {},
  }
  const mutation: SessionArchiveMutationPort = {
    archiveCurrentSupported: true,
    async archive(sessionId, opts) {
      archiveCalls.push(`archive:${sessionId}:${opts?.stopActivity === true}`)
      options.onArchiveMutation?.(sessionId, opts?.stopActivity === true)
      const item = sidechat.snapshot.items.find(row => row.sessionId === sessionId)
      if (item?.running === true && opts?.stopActivity !== true) {
        return { kind: 'active-refusal', activity: [{ kind: 'turn' }] }
      }
      archived.add(sessionId)
      return { kind: 'archived', stopRequested: opts?.stopActivity === true }
    },
    async unarchive(sessionId) {
      archiveCalls.push(`unarchive:${sessionId}`)
      archived.delete(sessionId)
      return { kind: 'unarchived' }
    },
    async pin() { return { kind: 'pinned' } },
    async unpin() { return { kind: 'unpinned' } },
    async renameWorkspace() { return { kind: 'indeterminate', message: 'unused' } },
    async removeWorkspace() { return { kind: 'indeterminate', message: 'unused' } },
    async archiveAllWorkspaceSessions() { return { kind: 'indeterminate', message: 'unused' } },
    async moveWorkspace() { return { kind: 'indeterminate', message: 'unused' } },
  }
  const renameRequests: SelectedSessionTitleRequest[] = []
  let renameOutcome: SelectedSessionTitleOutcome = { kind: 'committed', title: 'New title', seq: 1 }
  let renameHold: { promise: Promise<SelectedSessionTitleOutcome>; signal?: AbortSignal } | undefined
  const selectedTitle: SelectedSessionTitlePort = {
    admitCurrent: () => ({ kind: 'unavailable', message: 'unused current admission' }),
    admitNonCurrent: ({ sessionId }) => ({ kind: 'editable', authority: { sessionId, kind: 'non-current' } }),
    async renameCurrent() { return { kind: 'unavailable', message: 'unused current rename' } },
    async renameNonCurrent(request, _authority) {
      renameRequests.push(request)
      if (renameHold !== undefined) {
        const hold = renameHold
        hold.signal = request.signal
        return hold.promise
      }
      return renameOutcome
    },
  }
  const currentSessionId = (): string | undefined =>
    options.currentSessionId !== undefined ? options.currentSessionId() : 'main'
  const archiveOwner = new SessionArchiveActionOwner({
    mutation,
    observation: observation as unknown as WorkspaceArchiveObservation,
    hasUnresolvedContent: () => false,
    currentSessionId: () => currentSessionId(),
    selectedTitle,
    admitCurrent: () => ({ kind: 'unavailable', message: 'unused' }),
    currentRename: async () => ({ kind: 'unavailable', message: 'unused' }),
    diag: harnessDiag,
  })
  let subject = {} as SessionSubject
  let subjectCurrent = true
  const captureSubject = (): SessionSubject => {
    if (!subjectCurrent) {
      subject = {} as SessionSubject
      subjectCurrent = true
    }
    return subject
  }
  const ownership: SessionHubOwnership = {
    currentSessionId,
    captureSubject,
    isSubjectCurrent: candidate => candidate === subject && subjectCurrent,
  }
  let openTasksBrowserCalls = 0
  const jobOpened: Harness['jobOpened'] = []
  const previewJobObservation: JobObservationPort = {
    open(sessionId, jobId, listener) {
      if (jobId === 'job-err') throw new Error('observation open failed')
      const record = { sessionId, jobId, closed: 0, listener }
      jobOpened.push(record)
      return () => { record.closed += 1 }
    },
    async stop() { return { kind: 'requested' } },
  }
  const viewerJobObservation: JobObservationPort = {
    open() { return () => {} },
    async stop() { return { kind: 'requested' } },
  }
  const base = pituiTaskCenterPresentation(app)
  const coordinator = createSessionHubCoordinator({
    presentation: pituiSessionHubPresentation(app),
    sidechat,
    sideSurface: () => options.noSideSurface === true ? undefined : sideSurface,
    sessionArchiveAction: archiveOwner,
    workspaceArchive: observation as unknown as WorkspaceArchiveObservation,
    jobObservation: previewJobObservation,
    ownership,
    diag: harnessDiag,
    isCleanedUp: () => false,
    notify: (text, kind) => { notices.push({ text, kind }) },
    openTasksBrowser: () => {
      openTasksBrowserCalls += 1
      if (options.failWorkAttach === true) throw new Error('work attach failed')
      tasks.openTasksBrowser('full')
    },
    sideToggleKeyHint: () => 'Alt+S',
    display: () => ({ supportsTaskCenter: options.supportTaskCenter ?? true }),
    ...(options.canSplitSide === true ? { canSplitSide: () => true } : {}),
    ...(options.terminal === undefined ? {} : { terminal: options.terminal }),
    ...(options.canSplitRight === undefined ? {} : { canSplitRight: options.canSplitRight }),
    ...(options.attachTerminal === undefined ? {} : { attachTerminal: options.attachTerminal }),
  })
  const jobs: TaskBrowserJobInput[] = options.jobs ?? [
    { id: 'job-a', kind: 'bash', label: 'build', status: 'running', startedAt: Date.now() - 2_000 },
    { id: 'job-b', kind: 'bash', label: 'done', status: 'completed', startedAt: 1, finishedAt: 2 },
  ]
  const descendants = options.descendants ?? []
  const source: TaskSurfaceSource = {
    sessionId: currentSessionId,
    captureSubject: () => captureSubject(),
    subjectMatches: candidate => candidate === subject,
    enterView: async () => {},
    interruptSubagent: async () => ({ kind: 'committed' } as never),
    rowSelectionDisposition: (row, jobDetail) => row === undefined || row.kind === 'job' ? jobDetail : 'close',
    subagentJobTranscriptId: () => undefined,
    subagentJobViewHint: status => status,
    jobObservation: viewerJobObservation,
    jobs: { list: () => jobs, subscribe: () => () => {} },
    taskRead: {
      currentKey: () => `g1:${currentSessionId() ?? ''}`,
      currentSessionId,
      readTask: async () => ({
        parentSessionId: currentSessionId() ?? '',
        parentAvailable: true,
        descendants,
        jobs,
      }),
      activityOf: (childId: string) => {
        const entry = descendants.find(candidate => candidate.id === childId)
        return entry !== undefined && entry.kind === 'child' ? entry.activity : 'inactive'
      },
    },
    teamBoard: {
      read: () => ({ kind: 'ready', enabled: true, tasks: [] }),
      subscribe: () => () => {},
    },
  }
  const tasks = createTaskRuntime({
    mounted: () => app,
    display: () => pituiDisplaySeam(app),
    presentation: () => coordinator.asTaskCenterPresentation(base),
    isCleanedUp: () => false,
    attention: { rows: () => [], reconcile: () => {}, publish: () => {}, reopen: () => false },
    publishActivity: () => {},
    onJobViewerStateChange: open => coordinator.setJobViewerOpen(open),
  })
  tasks.attachTasks(source, { diag: harnessDiag, isCleanedUp: () => false })
  tasks.refreshTasks()
  const emitObservation = (jobId: string, snapshot: JobObservedSnapshot): void => {
    const record = jobOpened.find(entry => entry.jobId === jobId)
    record?.listener(snapshot)
  }
  return {
    app,
    vt,
    tasks,
    coordinator,
    sidechat,
    openSessionHubCalls: () => openSessionHubCalls,
    openTasksBrowserCalls: () => openTasksBrowserCalls,
    notices,
    archived,
    archiveCalls,
    renameRequests,
    copied,
    exitCalls,
    jobOpened,
    sideSurface,
    setOfficeAction: () => {},
    emitObservation,
    revision,
    setRenameOutcome: outcome => { renameOutcome = outcome },
    setRenameHold: hold => { renameHold = hold },
    invalidateSubject: () => { subjectCurrent = false },
    terminal: options.terminal,
    quickItems: () => quickCommits[quickCommits.length - 1] ?? [],
    quickCommits: () => quickCommits,
    disposeAll: () => {
      delete (app as unknown as Record<string, unknown>).setQuickTaskItems
      tasks.disposeTaskBrowser()
      coordinator.dispose()
      if (!app.isDisposed()) app.dispose()
      vi.restoreAllMocks()
    },
  }
}

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  vi.useRealTimers()
})
function withHarness(options: HarnessOptions = {}): Harness {
  const h = harness(options)
  disposers.push(h.disposeAll)
  return h
}

async function waitFrame(h: Harness, predicate: (frame: string) => boolean, reason: string): Promise<void> {
  return waitForFrame(() => h.vt.getViewport().join('\n'), predicate, () => h.vt.waitForRender(), reason)
}

test('/tasks opens Work with counts and Team; Tab cycles through Side/Team/Work on one overlay', async () => {
  const h = withHarness({
    sideItems: [sideRow(0, { status: 'attention', attentionKind: 'question' }), sideRow(1)],
    descendants: [{ kind: 'child', id: 'child-1', label: 'reviewer', mode: 'continuable', activity: 'running', hasChildren: false, parentId: '', depth: 1 }],
  })
  h.tasks.openTasksBrowser('full')
  await waitFrame(h, frame => frame.includes('[Work (2)]') && frame.includes('reviewer'), 'Work hub with Work count')
  assert.equal(h.openSessionHubCalls(), 1)
  const first = h.vt.getViewport().join('\n')
  assert.ok(first.includes('Side (2)') && first.includes('Team (0)') === false, `header tabs reflect data:\n${first}`)
  assert.ok(first.includes('‣ Running'), `Work row uses the shared status marker:\n${first}`)
  h.vt.sendInput('\t')
  await waitFrame(h, frame => frame.includes('[Side (2)]'), 'Tab switches to Side on the SAME overlay')
  assert.ok(h.vt.getViewport().join('\n').includes('Display 0'))
  h.vt.sendInput('\t')
  await waitFrame(h, frame => frame.includes('[Team'), 'Tab switches to Team')
  h.vt.sendInput('\t')
  await waitFrame(h, frame => frame.includes('[Work (2)]'), 'Tab cycles back to Work')
  assert.equal(h.openSessionHubCalls(), 1, 'all tab switches reuse the same overlay')
  assert.equal(h.app.overlayGraphState().handles, 1)
  // Workflow-scoped single-tab mode hides tabs and ignores Tab.
  h.tasks.handleWorkflowAction({ kind: 'open-run-agents', runId: 'r1', name: 'wf', childIds: ['child-1'] })
  await waitFrame(h, frame => frame.includes('Workflow · wf · 1 agent'), 'Workflow single-tab header')
  const workflow = h.vt.getViewport().join('\n')
  assert.ok(!workflow.includes('[Work (') && !workflow.includes('[Team'), `no extra tabs in Workflow mode:\n${workflow}`)
  h.vt.sendInput('\t')
  await h.vt.waitForRender()
  assert.ok(h.vt.getViewport().join('\n').includes('Workflow · wf · 1 agent'), 'Tab is inert in single-tab Workflow mode')
})

test('/side list mounts Side without TaskRuntime activity and lazily attaches Work on the same overlay', async () => {
  const h = withHarness({
    sideItems: [sideRow(0), sideRow(1)],
    descendants: [{ kind: 'child', id: 'child-1', label: 'reviewer', mode: 'continuable', activity: 'running', hasChildren: false, parentId: '', depth: 1 }],
  })
  assert.equal(h.sidechat.listeners.size, 1, 'Quick owns the parent Side projection subscription')
  const result = h.coordinator.openSideList()
  assert.deepEqual(result, { kind: 'success' })
  await waitFrame(h, frame => frame.includes('[Side (2)]') && frame.includes('Display 0'), 'side list hub')
  assert.equal(h.openTasksBrowserCalls(), 0, '/side list never eagerly calls TaskRuntime.openTasksBrowser')
  assert.equal(h.openSessionHubCalls(), 1)
  h.vt.sendInput('\t') // Side -> Work (visible tabs Work, Side)
  await waitFrame(h, frame => frame.includes('[Work (2)]') && frame.includes('reviewer'), 'lazy Work attach repaints the same hub')
  assert.equal(h.openTasksBrowserCalls(), 1, 'lazy attach calls openTasksBrowser once')
  assert.equal(h.openSessionHubCalls(), 1, 'lazy attach reuses the existing overlay instance')
  assert.equal(h.app.overlayGraphState().handles, 1)
  h.vt.sendInput('\x1b')
  await waitFrame(h, frame => !frame.includes('[Work (2)]') && !frame.includes('reviewer'), 'Esc closes the hub')
  assert.equal(h.app.overlayGraphState().handles, 0)
  assert.equal(h.sidechat.listeners.size, 1, 'closing releases the Hub subscription while Quick keeps projecting')
})

test('150ms single-active Job preview: wide layout, sanitized tail, quick Enter opens Inspector without a stream', async () => {
  const h = withHarness({ columns: 140, rows: 36, jobs: [{ id: 'job-a', kind: 'bash', label: 'build', status: 'running', startedAt: Date.now() - 2000 }] })
  h.tasks.openTasksBrowser('full')
  await waitFrame(h, frame => frame.includes('Preview · bash · build'), 'wide preview metadata')
  assert.equal(h.jobOpened.length, 0, 'no stream before the 150ms debounce')
  await vi.waitFor(() => assert.equal(h.jobOpened.length, 1), { timeout: 1500 })
  assert.equal(h.jobOpened[0]!.jobId, 'job-a')
  assert.equal(h.jobOpened[0]!.sessionId, 'main')
  h.emitObservation('job-a', {
    jobId: 'job-a', kind: 'bash', label: 'bash · build', status: 'running',
    text: 'retained first\n\x1b[31mRED line\x1b[0m\n\x1b]52;c;BAD\x07last retained line',
    gapBefore: false, settled: false,
  })
  await h.vt.waitForRender()
  const raw = h.vt.getViewport().join('\n')
  const plain = raw.replace(/\x1b\[[0-9;]*m/g, '')
  assert.ok(plain.includes('RED line') && plain.includes('last retained line'), `sanitized tail is painted:\n${plain}`)
  assert.ok(!raw.includes(']52;c;') && !raw.includes('BAD'), 'hostile OSC payload is stripped')
  // Quick Enter (<150ms) opens the Job Inspector and releases any preview stream.
  h.jobOpened.length = 0
  h.vt.sendInput('\r')
  await waitFrame(h, frame => frame.includes('Job · job-a'), 'Job Inspector opens')
  // bounded window to prove the quick Enter never starts a delayed preview stream
  await new Promise(resolve => setTimeout(resolve, 220))
  assert.equal(h.jobOpened.length, 0, 'opening the Inspector before 150ms never starts a preview stream')
  h.vt.sendInput('\x1b')
  await waitFrame(h, frame => frame.includes('Preview · bash · build'), 'Esc returns to the same Hub')
  await vi.waitFor(() => assert.equal(h.jobOpened.length, 1), { timeout: 1500 })
  const resumed = h.jobOpened[0]!
  assert.equal(resumed.closed, 0)
  h.vt.sendInput('\x1b')
  await waitFrame(h, frame => !frame.includes('Preview · bash · build'), 'Esc closes the hub')
  assert.equal(resumed.closed, 1, 'returned preview stream releases once on close')
})

test('stacked 100-column Work opens one Job preview stream, paints the sanitized tail and releases it once', async () => {
  const h = withHarness({
    columns: 100,
    rows: 30,
    jobs: [{ id: 'job-a', kind: 'bash', label: 'build', status: 'running', startedAt: Date.now() - 2000 }],
  })
  h.tasks.openTasksBrowser('full')
  await waitFrame(h, frame => frame.includes('[Work (1)]'), 'hub mounted at 100 columns')
  await waitFrame(h, frame => frame.includes('Preview · bash · build'), 'stacked preview metadata')
  assert.equal(h.jobOpened.length, 0, 'no stream before the 150ms debounce')
  await vi.waitFor(() => assert.equal(h.jobOpened.length, 1), { timeout: 1500 })
  assert.equal(h.jobOpened[0]!.jobId, 'job-a')
  assert.equal(h.jobOpened[0]!.sessionId, 'main')
  h.emitObservation('job-a', {
    jobId: 'job-a',
    kind: 'bash',
    label: 'bash · build',
    status: 'running',
    text: 'retained first\n\x1b[31mRED line\x1b[0m\n\x1b]52;c;BAD\x07last retained line',
    gapBefore: false,
    settled: false,
  })
  await h.vt.waitForRender()
  const raw = h.vt.getViewport().join('\n')
  const plain = strip(raw)
  assert.ok(plain.includes('RED line') && plain.includes('last retained line'), `sanitized tail is painted:\n${plain}`)
  assert.ok(!raw.includes(']52;c;') && !raw.includes('BAD'), 'hostile OSC payload is stripped')
  assert.ok(!plain.split('\n').some(line => line.includes('‣ Running') && line.includes('Preview · bash · build')),
    'the stacked preview sits below the list, not beside it')
  h.vt.sendInput('\x1b')
  await waitFrame(h, frame => !frame.includes('Preview · bash · build'), 'Esc closes the hub')
  assert.equal(h.jobOpened[0]!.closed, 1, 'the stacked preview stream releases once on close')
})

test('list-only 100x12 Work never opens a Job preview stream', async () => {
  const h = withHarness({
    columns: 100,
    rows: 12,
    jobs: [{ id: 'job-a', kind: 'bash', label: 'build', status: 'running', startedAt: Date.now() - 2000 }],
  })
  h.tasks.openTasksBrowser('full')
  await waitFrame(h, frame => frame.includes('[Work (1)]'), 'hub mounted at 100x12')
  await new Promise(resolve => setTimeout(resolve, 220)) // bounded window to prove no stream starts
  assert.equal(h.jobOpened.length, 0, 'a list-only layout has no preview stream')
  assert.ok(!h.vt.getViewport().join('\n').includes('Preview ·'), 'contentBudget < 7 has no preview pane')
})

test('real TuiApp percentage geometry switches between wide columns and stacked preview at 160x45, 120x36 and 44x24', async () => {
  {
    const h = withHarness({
      columns: 160,
      rows: 45,
      jobs: [{ id: 'job-a', kind: 'bash', label: 'build', status: 'running', startedAt: Date.now() - 2000 }],
    })
    h.tasks.openTasksBrowser('full')
    await waitFrame(h, frame => frame.includes('Preview · bash · build'), '160x45 wide preview')
    const lines = h.vt.getViewport().map(strip)
    const previewLine = lines.find(line => line.includes('Preview · bash · build'))
    assert.ok(previewLine !== undefined)
    assert.ok(previewLine.includes('‣ Running'), `outer 120x33 grants inner 116x31 side-by-side columns:\n${lines.join('\n')}`)
    const previewCol = previewLine.indexOf('Preview · bash · build')
    assert.ok(previewLine.slice(0, previewCol).endsWith('  '), 'the wide pair separates with a two-space gutter')
    h.disposeAll()
  }
  {
    const h = withHarness({
      columns: 120,
      rows: 36,
      jobs: [{ id: 'job-a', kind: 'bash', label: 'build', status: 'running', startedAt: Date.now() - 2000 }],
    })
    h.tasks.openTasksBrowser('full')
    await waitFrame(h, frame => frame.includes('Preview · bash · build'), '120x36 stacked preview')
    const lines = h.vt.getViewport().map(strip)
    const view = lines.join('\n')
    assert.ok(lines.some(line => line.includes('─'.repeat(92))), `inner width 92 paints the full list/preview divider:\n${view}`)
    assert.ok(!lines.some(line => line.includes('Preview · bash · build') && line.includes('‣ Running')),
      `${'outer 96x27 grants inner 92x25 stacked layout'}:\n${view}`)
    h.disposeAll()
  }
  {
    const h = withHarness({
      columns: 44,
      rows: 24,
      jobs: [{ id: 'job-a', kind: 'bash', label: 'build', status: 'running', startedAt: Date.now() - 2000 }],
    })
    h.tasks.openTasksBrowser('full')
    await waitFrame(h, frame => frame.includes('Preview · bash · build'), '44x24 stacked preview')
    const lines = h.vt.getViewport().map(strip)
    assert.ok(lines.every(line => visibleWidth(line) <= 44), `44x24 overflowed no row:\n${lines.join('\n')}`)
    assert.ok(lines.some(line => line.includes('Preview · bash · build')))
    assert.ok(!lines.some(line => line.includes('Preview · bash · build') && line.includes('‣ Running')),
      'outer 44x18 grants inner 40x16 stacked layout')
    h.disposeAll()
  }
})

test('wide mouse wheel moves the single Job preview to the newly selected row', async () => {
  const h = withHarness({
    fullscreen: true,
    columns: 140,
    rows: 36,
    jobs: [
      { id: 'job-a', kind: 'bash', label: 'build-a', status: 'running', startedAt: Date.now() - 2_000 },
      { id: 'job-b', kind: 'bash', label: 'build-b', status: 'running', startedAt: Date.now() - 1_000 },
    ],
  })
  h.tasks.openTasksBrowser('full')
  await waitFrame(h, frame => frame.includes('Preview · bash · build-a'), 'wide preview for the initially selected job')
  await vi.waitFor(() => assert.equal(h.jobOpened.length, 1), { timeout: 1500 })
  const first = h.jobOpened[0]!
  assert.equal(first.jobId, 'job-a')
  const viewportLines = h.vt.getViewport()
  const row = viewportLines.findIndex(line => line.includes('build-b'))
  assert.ok(row >= 0, 'the second Job row is painted')
  const col = viewportLines[row]!.indexOf('build-b')
  h.vt.sendInput(`\x1b[<65;${col + 1};${row + 1}M`)
  await waitFrame(h, frame => frame.includes('Preview · bash · build-b'), 'wheel moves Work selection to job B')
  await vi.waitFor(() => assert.equal(h.jobOpened.length, 2), { timeout: 1500 })
  const second = h.jobOpened[1]!
  assert.equal(second.jobId, 'job-b', 'the preview stream follows the pointer-selected Job')
  assert.equal(first.closed, 1, 'the old stream is released before job B opens')
  assert.equal(second.closed, 0)
  h.jobOpened.length = 2
  h.vt.sendInput('\x1b')
  await waitFrame(h, frame => !frame.includes('Preview · bash · build-b'), 'Esc closes the hub')
  assert.equal(second.closed, 1, 'the moved preview stream releases on close')
})

test('resetSession keeps a newer hub opened synchronously from the close callback', async () => {
  const h = withHarness({ sideItems: [sideRow(0)] })
  const originalOpen = h.app.openSessionHub
  let armWrapper = true
  let openedDuringClose = 0
  h.app.openSessionHub = function (this: TuiApp, options) {
    const handle = originalOpen.call(this, options)
    if (!armWrapper) return handle
    armWrapper = false
    return {
      ...handle,
      close: () => {
        handle.close()
        openedDuringClose += 1
        assert.deepEqual(h.coordinator.openSideList(), { kind: 'success' })
      },
    }
  }
  assert.deepEqual(h.coordinator.openSideList(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('[Side (1)]'), 'first Side hub mounted')
  const callsBefore = h.openSessionHubCalls()
  h.coordinator.resetSession()
  await h.vt.waitForRender()
  assert.equal(openedDuringClose, 1)
  assert.equal(h.openSessionHubCalls(), callsBefore + 1, 'the close callback opened one newer hub')
  assert.equal(h.app.overlayGraphState().handles, 1, 'the newer hub survives the outer resetSession')
  h.coordinator.openSideList()
  await h.vt.waitForRender()
  assert.equal(h.openSessionHubCalls(), callsBefore + 1, 'the newer hub is still tracked and reused')
  assert.equal(h.app.overlayGraphState().handles, 1)
  h.coordinator.dispose()
  assert.equal(h.app.overlayGraphState().handles, 0, 'dispose releases the surviving newer hub')
})

test('openBrowser does not overwrite a newer hub opened from the previous close callback', async () => {
  const h = withHarness({ sideItems: [sideRow(0)] })
  const originalOpen = h.app.openSessionHub
  let armWrapper = true
  let reopened = 0
  h.app.openSessionHub = function (this: TuiApp, options) {
    const handle = originalOpen.call(this, options)
    if (!armWrapper) return handle
    armWrapper = false
    return {
      ...handle,
      close: () => {
        handle.close()
        reopened += 1
        assert.deepEqual(h.coordinator.openSideList(), { kind: 'success' })
      },
    }
  }
  assert.deepEqual(h.coordinator.openSideList(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('[Side (1)]'), 'previous Side hub mounted')
  const callsBefore = h.openSessionHubCalls()
  h.tasks.openTasksBrowser('full')
  await h.vt.waitForRender()
  assert.equal(reopened, 1, 'the previous close callback mounted a newer Side hub')
  assert.equal(h.openSessionHubCalls(), callsBefore + 1, 'the outer openBrowser did not mount another hub')
  assert.equal(h.app.overlayGraphState().handles, 1, 'only the newer hub stays live')
  assert.ok(h.vt.getViewport().join('\n').includes('[Side (1)]'),
    'the newer Side hub remains the active surface')
  h.coordinator.openSideList()
  await h.vt.waitForRender()
  assert.equal(h.openSessionHubCalls(), callsBefore + 1, 'the newer hub is tracked and reused')
})

test('dispose during presentation mount closes the returned hub and rejects the open', () => {
  const h = withHarness({ sideItems: [sideRow(0)] })
  const originalOpen = h.app.openSessionHub
  let closes = 0
  h.app.openSessionHub = function (this: TuiApp, options) {
    const handle = originalOpen.call(this, options)
    h.coordinator.dispose()
    return {
      ...handle,
      close: () => {
        closes += 1
        handle.close()
      },
    }
  }
  assert.deepEqual(h.coordinator.openSideList(), {
    kind: 'error',
    text: 'Session Hub is unavailable.',
  })
  assert.equal(closes, 1, 'the stale mount handle is closed exactly once')
  assert.equal(h.app.overlayGraphState().handles, 0, 'no overlay survives the teardown')
})

test('dispose during previous close aborts the outer openBrowser', async () => {
  const h = withHarness({ sideItems: [sideRow(0)] })
  const originalOpen = h.app.openSessionHub
  let armWrapper = true
  h.app.openSessionHub = function (this: TuiApp, options) {
    const handle = originalOpen.call(this, options)
    if (!armWrapper) return handle
    armWrapper = false
    return {
      ...handle,
      close: () => {
        handle.close()
        h.coordinator.dispose()
      },
    }
  }
  assert.deepEqual(h.coordinator.openSideList(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('[Side (1)]'), 'previous Side hub mounted')
  const callsBefore = h.openSessionHubCalls()
  h.tasks.openTasksBrowser('full')
  await h.vt.waitForRender()
  assert.equal(h.openSessionHubCalls(), callsBefore, 'no second presentation mount runs after teardown')
  assert.equal(h.app.overlayGraphState().handles, 0, 'no overlay survives the teardown')
  assert.equal(h.coordinator.openSideList().kind, 'error')
})

test('resetSession during presentation mount cancels the stale open and allows a fresh hub', async () => {
  const h = withHarness({ sideItems: [sideRow(0)] })
  const originalOpen = h.app.openSessionHub
  let armWrapper = true
  let closes = 0
  h.app.openSessionHub = function (this: TuiApp, options) {
    const handle = originalOpen.call(this, options)
    if (!armWrapper) return handle
    armWrapper = false
    h.coordinator.resetSession()
    return {
      ...handle,
      close: () => {
        closes += 1
        handle.close()
      },
    }
  }
  assert.deepEqual(h.coordinator.openSideList(), {
    kind: 'error',
    text: 'Session Hub is unavailable.',
  })
  assert.equal(closes, 1, 'the reset stale mount is closed exactly once')
  assert.equal(h.app.overlayGraphState().handles, 0, 'the reset cancelled hub is gone')
  assert.deepEqual(h.coordinator.openSideList(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('[Side (1)]'), 'a fresh hub mounts after the reset')
  assert.equal(h.app.overlayGraphState().handles, 1)
})

test('Side rename start rejects a stale parent or busy lease before admitting an editor', async () => {
  let current = 'main'
  const h = withHarness({ sideItems: [sideRow(0)], currentSessionId: () => current })
  const originalOpen = h.app.openSessionHub
  let startRename: ((sessionId: string) => SessionHubSideRenameStart) | undefined
  h.app.openSessionHub = function (this: TuiApp, options) {
    startRename = options.onSideRenameStart
    return originalOpen.call(this, options)
  }
  assert.deepEqual(h.coordinator.openSideList(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('[Side (1)]'), 'Side hub mounted')
  assert.ok(startRename !== undefined)
  const before = h.renameRequests.length

  current = 'main-other'
  const stale = startRename!('side-0')
  assert.equal(stale.kind, 'notice', 'a stale parent subject cannot open the rename editor')
  assert.equal(h.renameRequests.length, before)

  current = 'main'
  const deferred = Promise.withResolvers<SelectedSessionTitleOutcome>()
  disposers.push(() => deferred.resolve({ kind: 'committed', title: 'Late', seq: 1 }))
  h.setRenameHold({ promise: deferred.promise })
  h.vt.sendInput('r')
  await waitFrame(h, frame => frame.includes('Rename: Old 0'), 'rename editor opens for the edit')
  h.vt.sendInput('X')
  h.vt.sendInput('\r')
  await vi.waitFor(() => assert.equal(h.renameRequests.length, before + 1))
  const pending = h.renameRequests[before]!
  const busy = startRename!('side-0')
  assert.equal(busy.kind, 'notice', 'a busy lease rejects another rename admission')
  assert.match((busy as { readonly notice: string }).notice, /still in progress/)
  assert.equal(h.renameRequests.length, before + 1, 'no second rename request was admitted')
  assert.equal(pending.signal?.aborted, false, 'the busy guard did not abort the active rename')
  h.vt.sendInput('\x1b')
  await waitFrame(h, frame => !frame.includes('[Side (1)]'), 'hub closes while rename is in flight')
  assert.equal(pending.signal?.aborted, true, 'closing the hub still aborts the active rename')
  deferred.resolve({ kind: 'committed', title: 'Late', seq: 1 })
  await h.vt.waitForRender()
})

test('Side rename uses title seed + admission fences; Enter commits, Esc cancels, close aborts in-flight', async () => {
  const h = withHarness({
    sideItems: [sideRow(0, { title: 'Durable title', displayTitle: 'Display label' })],
  })
  assert.equal(h.coordinator.openSideList().kind, 'success')
  await waitFrame(h, frame => frame.includes('Display label') && frame.includes('[Side (1)]'), 'side mounted')
  h.vt.sendInput('r')
  await waitFrame(h, frame => frame.includes('Rename: Durable title'), 'rename seeds row.title not displayTitle')
  h.vt.sendInput('X')
  h.vt.sendInput('\r')
  await vi.waitFor(() => assert.equal(h.renameRequests.length, 1))
  assert.equal(h.renameRequests[0]!.title, 'Durable titleX')
  assert.equal(h.renameRequests[0]!.sessionId, 'side-0')
  assert.equal(h.renameRequests[0]!.formatStatus, 'current')
  await vi.waitFor(() => assert.ok(h.notices.some(notice => notice.text === 'Session renamed' && notice.kind === 'info')))
  // Esc cancels the inline editor without dispatching a rename.
  h.vt.sendInput('r')
  await waitFrame(h, frame => frame.includes('Rename:'), 'rename opens again')
  h.vt.sendInput('\x1b')
  await waitFrame(h, frame => !frame.includes('Rename:') && frame.includes('Display label'), 'first Esc cancels only rename')
  assert.equal(h.renameRequests.length, 1)
  // In-flight rename aborts on hub close and late outcome is ignored.
  const deferred = Promise.withResolvers<SelectedSessionTitleOutcome>()
  disposers.push(() => deferred.resolve({ kind: 'committed', title: 'Late', seq: 2 }))
  h.setRenameHold({ promise: deferred.promise })
  h.vt.sendInput('r')
  await waitFrame(h, frame => frame.includes('Rename:'), 'rename opens for abort case')
  h.vt.sendInput('!')
  h.vt.sendInput('\r')
  await vi.waitFor(() => assert.equal(h.renameRequests.length, 2))
  assert.equal(h.renameRequests[1]!.signal?.aborted, false)
  h.vt.sendInput('\x1b') // busy/remote rename: close the hub
  await waitFrame(h, frame => !frame.includes('[Side (1)]'), 'Esc closes the hub while rename is in flight')
  assert.equal(h.renameRequests[1]!.signal?.aborted, true, 'pending rename AbortSignal is aborted on close')
  deferred.resolve({ kind: 'committed', title: 'Late', seq: 2 })
  // bounded window to prove the settled late result publishes no notice
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h.notices.filter(notice => notice.text === 'Session renamed').length, 1, 'late rename result publishes nothing')
})

test('Side archive confirms running work, records Undo only on success, and preserves lastArchived on failure', async () => {
  const h = withHarness({
    sideItems: [sideRow(0, { status: 'running', running: true })],
  })
  assert.equal(h.coordinator.openSideList().kind, 'success')
  await waitFrame(h, frame => frame.includes('Display 0'), 'side mounted')
  h.vt.sendInput('a')
  await waitFrame(h, frame => frame.includes('Archive Display 0?') && frame.includes('y confirm archive'), 'running archive shows 2-line confirmation')
  assert.deepEqual(h.archiveCalls, ['archive:side-0:false'])
  assert.deepEqual([...h.archived], [])
  h.vt.sendInput('y')
  await vi.waitFor(() => assert.deepEqual(h.archiveCalls, ['archive:side-0:false', 'archive:side-0:true']))
  assert.ok(h.archived.has('side-0'))
  await waitFrame(h, frame => frame.includes('u undo'), 'successful archive arms Undo')
  // Force the stale Undo path: the row is no longer archived -> stale, lastArchived stays.
  h.archived.delete('side-0')
  h.vt.sendInput('u')
  await waitFrame(h, frame => frame.includes('Session list changed — try again.'), 'stale Undo reports honestly')
  assert.ok(h.archiveCalls.filter(call => call.startsWith('unarchive:')).length === 0, 'stale target never dispatches')
  // Fresh Undo succeeds and clears lastArchived.
  h.archived.add('side-0')
  h.vt.sendInput('u')
  await vi.waitFor(() => assert.ok(h.archiveCalls.includes('unarchive:side-0')))
  assert.ok(!h.archived.has('side-0'))
})

test('active Side refuses archive with the dynamic key hint and refuses nested new; selecting another Side restores the parent draft first', async () => {
  const active = { sideSessionId: 'side-a', parentSessionId: 'main', viewerGeneration: 1 }
  const side = new FakeSidechat()
  side.snapshot = {
    availability: 'ready',
    items: [
      sideRow(0, { sessionId: 'side-a', displayTitle: 'Active side' }),
      sideRow(1, { sessionId: 'side-b', displayTitle: 'Other side' }),
    ],
  }
  const h = withHarness({ columns: 100, rows: 30, side, activeSide: active, sideItems: side.snapshot.items })
  assert.equal(h.coordinator.openSideList().kind, 'success')
  await waitFrame(h, frame => frame.includes('Active side') && frame.includes('Other side'), 'side list under active side parent')
  h.vt.sendInput('a')
  await waitFrame(h, frame => frame.includes('Switch back to main (Alt+S) before archiving the active side conversation.'), 'active side archive refusal')
  assert.equal(h.archiveCalls.length, 0)
  h.vt.sendInput('n')
  await waitFrame(h, frame => frame.includes('Already in a side conversation') && frame.includes('cannot be nested'), 'nested /side new refusal')
  assert.ok(h.vt.getViewport().join('\n').includes('Alt+S or /back'), 'nested refusal keeps the return hint')
  assert.ok(h.vt.getViewport().join('\n').includes('[Side (2)]'), 'hub stays open on nested refusal')
  // Move to other side and Enter: close hub -> exitToMain(restoreMainDraft:true) -> openExistingSide.
  h.vt.sendInput('\x1b[B')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await vi.waitFor(() => assert.deepEqual(h.exitCalls, ['exitToMain:true', 'openExistingSide:main:side-b']))
  await waitFrame(h, frame => !frame.includes('[Side (2)]'), 'hub closes before switching sides')
})

test('a split-capable Side hub advertises dual actions and Shift+F forwards forceFullscreen', async () => {
  const h = withHarness({ sideItems: [sideRow(0)], canSplitSide: true })
  assert.equal(h.coordinator.openSideList().kind, 'success')
  await waitFrame(
    h,
    frame => frame.includes('Enter open right') && frame.includes('Shift+F fullscreen'),
    'split-capable Side action bar',
  )
  h.vt.sendInput('\x1b[102;2u') // CSI-u Shift+F
  // Shift+F forwards forceFullscreen through TuiApp.openSessionHub to the Side controller.
  await vi.waitFor(() => assert.deepEqual(h.exitCalls, ['openExistingSide:main:side-0:fullscreen']))
})

test('side list sessionless/plugin/renderer guards and copy ID notice', async () => {
  const unavailable = withHarness({ sidechatAvailable: false })
  assert.deepEqual(unavailable.coordinator.openSideList(), { kind: 'error', text: SIDE_PLUGIN_INSTALL_MESSAGE })
  unavailable.disposeAll()
  const noRenderer = withHarness({ supportTaskCenter: false })
  assert.deepEqual(noRenderer.coordinator.openSideList(), { kind: 'error', text: 'Session Hub is unavailable in this renderer.' })
  noRenderer.disposeAll()
  const noSession = withHarness({ currentSessionId: () => undefined })
  assert.deepEqual(noSession.coordinator.openSideList(), { kind: 'success' })
  assert.ok(noSession.notices.some(notice => notice.text === 'No active session.' && notice.kind === 'info'))
  assert.equal(noSession.openSessionHubCalls(), 0, 'no session never mounts a Hub or creates one')
  assert.equal(noSession.openTasksBrowserCalls(), 0)
  assert.equal(noSession.sidechat.listeners.size, 0)
  noSession.disposeAll()

  const copy = withHarness({ sideItems: [sideRow(0)] })
  assert.equal(copy.coordinator.openSideList().kind, 'success')
  await waitFrame(copy, frame => frame.includes('Display 0'), 'side mounted for copy')
  copy.vt.sendInput('c')
  await vi.waitFor(() => assert.deepEqual(copy.copied, ['side-0']))
  await vi.waitFor(() => assert.ok(copy.notices.some(notice => notice.text === 'Session ID copied' && notice.kind === 'info')))
  copy.disposeAll()
})

test('resetSession and dispose release a Side-only hub once and late callbacks cannot repaint', async () => {
  const h = withHarness({ sideItems: [sideRow(0)] })
  assert.equal(h.coordinator.openSideList().kind, 'success')
  await waitFrame(h, frame => frame.includes('Display 0'), 'side mounted')
  assert.equal(h.sidechat.listeners.size, 2, 'the Quick subscription and the open Hub subscription are both active')
  h.coordinator.resetSession()
  await waitFrame(h, frame => !frame.includes('[Side (1)]'), 'reset retires the Side-only hub')
  assert.equal(h.sidechat.listeners.size, 0)
  assert.equal(h.app.overlayGraphState().handles, 0)
  h.sidechat.emit()
  h.coordinator.dispose()
  h.coordinator.dispose()
  h.tasks.resetTasks()
  assert.equal(h.app.overlayGraphState().handles, 0)
})

const dedupedAttach: SessionHubCoordinatorDeps['attachTerminal'] = async () => ({
  kind: 'pane',
  result: { kind: 'deduped-in-flight' },
})

test('/terminals without a live session notifies info without mounting a Hub or creating a session', () => {
  const port = new TestTerminalPort()
  let attachCalls = 0
  const h = withHarness({
    currentSessionId: () => undefined,
    terminal: port,
    attachTerminal: async () => {
      attachCalls += 1
      return { kind: 'pane', result: { kind: 'deduped-in-flight' } }
    },
  })
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  assert.ok(h.notices.some(notice =>
    notice.text === 'No active session. Start or open a session before managing terminals.'
    && notice.kind === 'info'))
  assert.equal(h.openSessionHubCalls(), 0)
  assert.equal(port.watchCalls, 0)
  assert.equal(attachCalls, 0)
})

test('openTerminals anchors its watch stream to the active Side parent session', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo()]
  const activeSide = { sideSessionId: 'side-a', parentSessionId: 'main-1', viewerGeneration: 1 }
  const h = withHarness({
    terminal: port,
    attachTerminal: dedupedAttach,
    activeSide,
    currentSessionId: () => 'side-a',
  })
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('[Terminals (1)]') && frame.includes('Build'), 'terminals mount under side parent')
  assert.deepEqual(port.watchSessionIds, ['main-1'])
  assert.equal(port.watchCalls, 1)
  assert.equal(h.openSessionHubCalls(), 1)
})

test('from /tasks Terminals watches lazily, keeps the stream across tabs and aborts once on close', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo()]
  const h = withHarness({
    terminal: port,
    attachTerminal: dedupedAttach,
    sideItems: [sideRow(0)],
  })
  let retired = 0
  let abortedInRetire = false
  const originalOpen = h.app.openSessionHub
  h.app.openSessionHub = function (this: TuiApp, openOptions: SessionHubOpenOptions) {
    return originalOpen.call(this, {
      ...openOptions,
      onRetired: (reason) => {
        openOptions.onRetired?.(reason)
        retired += 1
        abortedInRetire = port.watchSignals[0]?.aborted === true
      },
    })
  }
  h.tasks.openTasksBrowser('full')
  await waitFrame(h, frame => frame.includes('[Work (1)]'), 'work hub mounted')
  assert.equal(port.watchCalls, 0, '/tasks never eagerly subscribes to terminals')
  h.vt.sendInput('\t')
  await waitFrame(h, frame => frame.includes('[Side (1)]'), 'switch to Side')
  h.vt.sendInput('\t')
  await waitFrame(h, frame => frame.includes('[Terminals (1)]') && frame.includes('Build'), 'Terminals lazy watch')
  assert.equal(port.watchCalls, 1)
  assert.equal(port.watchSessionIds[0], 'main')
  const signal = port.watchSignals[0]!
  h.vt.sendInput('\t')
  await waitFrame(h, frame => frame.includes('[Team'), 'leave Terminals for Team')
  h.vt.sendInput('\t')
  await waitFrame(h, frame => frame.includes('[Work (1)]'), 'leave Team for Work')
  assert.equal(port.watchCalls, 1, 'leaving Terminals reuses the subscription')
  assert.equal(signal.aborted, false, 'the watch stream stays alive inside the lease')
  h.vt.sendInput('\x1b')
  await vi.waitFor(() => assert.equal(h.app.overlayGraphState().handles, 0))
  assert.equal(retired, 1, 'closing the Hub fires onRetired once')
  assert.equal(signal.aborted, true, 'closing the Hub aborts terminalAbort')
  assert.equal(abortedInRetire, true, 'the abort runs synchronously inside releaseLease')
  await vi.waitFor(() => assert.equal(port.watchClosed, 1))
})

test('a failed lazy Work attach from /side list falls back to Side instead of Terminals', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo()]
  const h = withHarness({
    terminal: port,
    attachTerminal: dedupedAttach,
    sideItems: [sideRow(0)],
    failWorkAttach: true,
  })
  assert.deepEqual(h.coordinator.openSideList(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('[Side (1)]') && frame.includes('Display 0'), 'Side hub mounted')
  h.vt.sendInput('\x1b[Z')
  await vi.waitFor(() => assert.equal(h.openTasksBrowserCalls(), 1))
  await h.vt.waitForRender()
  const view = h.vt.getViewport().join('\n')
  assert.ok(view.includes('[Side (1)]'), `Side remains the active tab:\n${view}`)
  assert.equal(view.includes('[Terminals'), false, 'the fallback never jumps to Terminals')
  assert.equal(view.includes('[Work'), false)
  assert.equal(port.watchCalls, 0)
})

test('openTerminals replaces a single-tab Work hub with a Terminals hub', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo()]
  const h = withHarness({
    terminal: port,
    attachTerminal: dedupedAttach,
    descendants: [{
      kind: 'child',
      id: 'child-1',
      label: 'reviewer',
      mode: 'continuable',
      activity: 'running',
      hasChildren: false,
      parentId: '',
      depth: 1,
    }],
  })
  h.tasks.handleWorkflowAction({ kind: 'open-run-agents', runId: 'r1', name: 'wf', childIds: ['child-1'] })
  await waitFrame(h, frame => frame.includes('Workflow · wf · 1 agent'), 'workflow single-tab hub mounted')
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('[Terminals (1)]') && frame.includes('Build'), 'terminals replaces the single-tab hub')
  assert.equal(h.app.overlayGraphState().handles, 1)
  assert.equal(port.watchCalls, 1)
})

test('openTerminals remounts under a different parent session', async () => {
  let current = 'main'
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ title: 'Build' })]
  const h = withHarness({
    currentSessionId: () => current,
    terminal: port,
    attachTerminal: dedupedAttach,
  })
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('Build'), 'first parent terminals')
  assert.deepEqual(port.watchSessionIds, ['main'])
  const firstSignal = port.watchSignals[0]!
  current = 'main-2'
  port.publish([terminalInfo({ id: 'term-2' as WebTerminalId, title: 'Other' })])
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('Other'), 'second parent terminals')
  assert.equal(port.watchCalls, 2)
  assert.deepEqual(port.watchSessionIds, ['main', 'main-2'])
  assert.equal(firstSignal.aborted, true)
  assert.equal(h.app.overlayGraphState().handles, 1)
})

test('openTerminals remounts when the existing parent subject is stale', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo()]
  const h = withHarness({ terminal: port, attachTerminal: dedupedAttach })
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('Build'), 'terminals mounted')
  assert.equal(port.watchCalls, 1)
  const firstSignal = port.watchSignals[0]!
  h.invalidateSubject()
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await vi.waitFor(() => assert.equal(port.watchCalls, 2))
  assert.equal(firstSignal.aborted, true)
  assert.equal(port.watchSignals[1]!.aborted, false)
  assert.equal(h.app.overlayGraphState().handles, 1)
})

test('watch failures render inline while write failures notify without overwriting the failure or locking busy', async () => {
  const port = new TestTerminalPort()
  port.watchFailure = new Error('watch boom')
  const h = withHarness({ terminal: port, attachTerminal: dedupedAttach })
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('Terminal list unavailable: watch boom'), 'inline watch failure')
  assert.equal(h.notices.some(notice => notice.text.includes('Terminal list unavailable')), false)
  port.createFailure = new Error('create boom')
  h.vt.sendInput('n')
  await vi.waitFor(() => assert.ok(h.notices.some(notice =>
    notice.text === 'terminals create failed: create boom' && notice.kind === 'error')))
  await h.vt.waitForRender()
  assert.ok(h.vt.getViewport().join('\n').includes('Terminal list unavailable: watch boom'),
    'a write failure never overwrites the watch failure')
  port.createFailure = undefined
  h.vt.sendInput('n')
  await vi.waitFor(() => assert.equal(port.createCalls.length, 2))
})

test('close failures notify and unlock busy through result, error and cancellation paths', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo()]
  const h = withHarness({ terminal: port, attachTerminal: dedupedAttach })
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('Build') && frame.includes('x close'), 'terminal row mounted')
  port.closeFailure = new Error('close boom')
  h.vt.sendInput('x')
  await waitFrame(h, frame => frame.includes('Close "Build"?'), 'close confirmation')
  h.vt.sendInput('y')
  await vi.waitFor(() => assert.ok(h.notices.some(notice =>
    notice.text === 'terminals close failed: close boom' && notice.kind === 'error')))
  await h.vt.waitForRender()
  let view = h.vt.getViewport().join('\n')
  assert.ok(view.includes('Build') && view.includes('x close'), 'error unlocks the action bar')
  assert.equal(view.includes('Terminal list unavailable:'), false)

  port.closeFailure = undefined
  h.vt.sendInput('x')
  await waitFrame(h, frame => frame.includes('Close "Build"?'), 'second close confirmation')
  h.vt.sendInput('y')
  await vi.waitFor(() => assert.ok(h.notices.some(notice =>
    notice.text === 'Terminal closed.' && notice.kind === 'info')))
  assert.equal(port.closeCalls.length, 2)
  await h.vt.waitForRender()
  assert.ok(h.vt.getViewport().join('\n').includes('x close'), 'result unlocks the action bar')

  port.closeFailure = Object.assign(new Error('cancelled close'), { name: 'AbortError' })
  const noticesBefore = h.notices.length
  h.vt.sendInput('x')
  await waitFrame(h, frame => frame.includes('Close "Build"?'), 'third close confirmation')
  h.vt.sendInput('y')
  await waitFrame(h, frame => frame.includes('Build') && frame.includes('x close'), 'cancellation unlocks the action bar')
  assert.equal(h.notices.slice(noticesBefore).some(notice => notice.text.includes('terminals close failed')), false)
  h.vt.sendInput('n')
  await vi.waitFor(() => assert.equal(port.createCalls.length, 1))
})

test('hand back confirms and reports outcomes while abort/error paths always settle as handled', async () => {
  const port = new TestTerminalPort()
  const agentTerm = terminalInfo({ id: AGENT_ID, title: 'Agent term', origin: 'agent', control: 'user' })
  port.terminals = [agentTerm]
  port.handBackOutcomes = ['needs-confirmation', 'returned']
  let handBackHandler: SessionHubOpenOptions['onTerminalHandBack'] | undefined
  const h = withHarness({ terminal: port, attachTerminal: dedupedAttach })
  const originalOpen = h.app.openSessionHub
  h.app.openSessionHub = function (this: TuiApp, openOptions: SessionHubOpenOptions) {
    handBackHandler = openOptions.onTerminalHandBack
    return originalOpen.call(this, openOptions)
  }
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('Agent term'), 'agent terminal listed')
  h.vt.sendInput('h')
  await waitFrame(h, frame => frame.includes('Hand back "Agent term" to the Agent?'), 'hand-back confirmation')
  assert.deepEqual(port.handBackCalls[0], { sessionId: 'main', terminalId: AGENT_ID, confirmed: false })
  h.vt.sendInput('y')
  await vi.waitFor(() => assert.ok(h.notices.some(notice =>
    notice.text === 'Terminal returned to the Agent.' && notice.kind === 'info')))
  assert.deepEqual(port.handBackCalls[1], { sessionId: 'main', terminalId: AGENT_ID, confirmed: true })
  assert.ok(handBackHandler !== undefined)

  port.handBackOutcomes = ['returned']
  port.handBackFailure = new Error('hand back boom')
  const settled: string[] = []
  handBackHandler!(AGENT_ID, result => { settled.push(result) })
  await vi.waitFor(() => assert.deepEqual(settled, ['handled']))
  assert.ok(h.notices.some(notice =>
    notice.text === 'terminals hand back failed: hand back boom' && notice.kind === 'error'))

  const gate = Promise.withResolvers<void>()
  port.handBackWait = gate.promise
  port.handBackFailure = new Error('late failure')
  try {
    handBackHandler!(AGENT_ID, result => { settled.push(result) })
    await vi.waitFor(() => assert.equal(port.handBackCalls.length, 4))
    h.vt.sendInput('\x1b')
    await vi.waitFor(() => assert.equal(h.app.overlayGraphState().handles, 0))
  } finally {
    gate.resolve()
  }
  await vi.waitFor(() => assert.deepEqual(settled, ['handled', 'handled']))
})

test('creating a terminal clamps to Host limits and selects the newly created terminal', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ id: TERM_ID, title: 'Build' })]
  const h = withHarness({ terminal: port, attachTerminal: dedupedAttach })
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('[Terminals (1)]') && frame.includes('> Build'), 'existing terminal selected')
  h.vt.sendInput('n')
  await waitFrame(h, frame => frame.includes('[Terminals (2)]') && frame.includes('> New terminal 1'), 'new terminal selected')
  assert.equal(port.createCalls.length, 1)
  assert.equal(port.createCalls[0]!.shellPath, '/bin/zsh')
  assert.equal(port.createCalls[0]!.cols, 80)
  assert.equal(port.createCalls[0]!.rows, 24)
  assert.equal(typeof port.createCalls[0]!.id, 'string')

  port.availableShells = []
  port.maxCols = 40
  port.maxRows = 10
  h.vt.sendInput('n')
  await waitFrame(h, frame => frame.includes('[Terminals (3)]') && frame.includes('> New terminal 2'), 'second terminal selected')
  assert.equal(port.createCalls.length, 2)
  assert.equal('shellPath' in port.createCalls[1]!, false, 'an empty shell list omits shellPath')
  assert.equal(port.createCalls[1]!.cols, 40)
  assert.equal(port.createCalls[1]!.rows, 10)
  assert.notEqual(port.createCalls[1]!.id, port.createCalls[0]!.id)
})

test('Attach closes the Hub before dispatching split via CompanionOpenRouter without a fake failure notice', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ title: 'Build', cwd: '/workspace' })]
  const attachCalls: Array<{
    readonly sessionId: string
    readonly terminalId: WebTerminalId
    readonly options?: { readonly forceFullscreen?: boolean; readonly title?: string }
  }> = []
  const h = withHarness({
    fullscreen: true,
    canSplitRight: () => true,
    terminal: port,
    attachTerminal: async (sessionId, terminalId, options) => {
      attachCalls.push({ sessionId, terminalId, ...(options === undefined ? {} : { options }) })
      return { kind: 'pane', result: { kind: 'opened-pane', host: 'tmux', paneId: '%1' } }
    },
  })
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('Build'), 'terminal listed')
  const signal = port.watchSignals[0]!
  h.vt.sendInput('\r')
  await vi.waitFor(() => assert.equal(attachCalls.length, 1))
  assert.deepEqual(attachCalls[0], {
    sessionId: 'main',
    terminalId: TERM_ID,
    options: { title: 'Build' },
  })
  await vi.waitFor(() => assert.equal(h.app.overlayGraphState().handles, 0))
  assert.equal(signal.aborted, true, 'Hub lease closed before dispatching the attach')
  assert.equal(h.notices.some(notice => /Detached from terminal|busy or disposed|Terminal attach failed/u.test(notice.text)), false,
    'a pane result never fabricates a fullscreen failure notice')

  await h.vt.waitForRender()
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('[Terminals (1)]') && frame.includes('Build'), 'terminals reopened')
  h.vt.sendInput('F')
  await vi.waitFor(() => assert.equal(attachCalls.length, 2))
  assert.deepEqual(attachCalls[1], {
    sessionId: 'main',
    terminalId: TERM_ID,
    options: { forceFullscreen: true, title: 'Build' },
  })
})

test('terminal split capability is read live without a watch state push', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ title: 'Build' })]
  let canSplit = false
  const attachCalls: Array<{
    readonly sessionId: string
    readonly terminalId: WebTerminalId
    readonly options?: { readonly forceFullscreen?: boolean; readonly title?: string }
  }> = []
  const h = withHarness({
    terminal: port,
    canSplitRight: () => canSplit,
    attachTerminal: async (sessionId, terminalId, options) => {
      attachCalls.push({ sessionId, terminalId, ...(options === undefined ? {} : { options }) })
      return { kind: 'pane', result: { kind: 'deduped-in-flight' } }
    },
  })
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('Build') && frame.includes('Enter attach') && !frame.includes('Enter open right'),
    'fullscreen-only action bar')
  canSplit = true
  h.vt.sendInput('\x1b[B')
  await waitFrame(h, frame => frame.includes('Enter open right') && frame.includes(`${TERMINAL_OPEN_FULLSCREEN_LABEL} fullscreen`),
    'widening the live capability updates the action bar without a watch push')
  assert.equal(port.watchCalls, 1, 'no second watch subscription was created')
  h.vt.sendInput('F')
  await vi.waitFor(() => assert.equal(attachCalls.length, 1))
  assert.deepEqual(attachCalls[0], {
    sessionId: 'main',
    terminalId: TERM_ID,
    options: { forceFullscreen: true, title: 'Build' },
  })
  await vi.waitFor(() => assert.equal(h.app.overlayGraphState().handles, 0))
  await h.vt.waitForRender()

  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('Build') && frame.includes('Enter open right'), 'reopened while split-capable')
  canSplit = false
  h.vt.sendInput('\x1b[B')
  await waitFrame(h, frame => frame.includes('Enter attach') && !frame.includes('Enter open right'),
    'narrowing the live capability removes the split action without a watch push')
  h.vt.sendInput('F')
  await h.vt.waitForRender()
  assert.equal(attachCalls.length, 1, 'Shift+F is rejected again while split is unavailable')
})

test('a rejected attachTerminal reports the failure notice and closes the Hub', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ title: 'Build' })]
  const h = withHarness({
    terminal: port,
    attachTerminal: async () => {
      throw new Error('attach boom')
    },
  })
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('Build'), 'terminal listed')
  h.vt.sendInput('\r')
  await vi.waitFor(() => assert.ok(h.notices.some(notice =>
    notice.text === 'Terminal attach failed: attach boom' && notice.kind === 'error')))
  await vi.waitFor(() => assert.equal(h.app.overlayGraphState().handles, 0))
  assert.equal(h.notices.some(notice => /Detached from terminal|busy or disposed/u.test(notice.text)), false)
})

for (const lifecycle of ['resetSession', 'dispose'] as const) {
  for (const settlement of ['reject', 'resolve'] as const) {
    test(`a late attach ${settlement} after ${lifecycle} emits no notice`, async () => {
      const port = new TestTerminalPort()
      port.terminals = [terminalInfo({ title: 'Build' })]
      const pending = Promise.withResolvers<SessionHubTerminalAttachOutcome>()
      let attachCalls = 0
      const h = withHarness({
        terminal: port,
        attachTerminal: async () => {
          attachCalls += 1
          return pending.promise
        },
      })
      assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
      await waitFrame(h, frame => frame.includes('Build'), 'terminal listed before attach')
      h.vt.sendInput('\r')
      await vi.waitFor(() => assert.equal(attachCalls, 1))
      await vi.waitFor(() => assert.equal(h.app.overlayGraphState().handles, 0))
      const before = h.notices.length
      if (lifecycle === 'resetSession') h.coordinator.resetSession()
      else h.coordinator.dispose()
      if (settlement === 'reject') pending.reject(new Error('late attach failure'))
      else pending.resolve({ kind: 'fullscreen', outcome: { ok: true, value: { reason: 'detached' } } })
      // Bounded window: the late settlement must emit no notice once the lease generation ended.
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(h.notices.length, before)
    })
  }
}

for (const settlement of ['reject', 'resolve'] as const) {
  test(`an in-flight attach still notifies after a new Hub mounts (${settlement})`, async () => {
    const port = new TestTerminalPort()
    port.terminals = [terminalInfo({ title: 'Build' })]
    const pending = Promise.withResolvers<SessionHubTerminalAttachOutcome>()
    let attachCalls = 0
    const h = withHarness({
      terminal: port,
      attachTerminal: async () => {
        attachCalls += 1
        return pending.promise
      },
    })
    assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
    await waitFrame(h, frame => frame.includes('Build'), 'terminal listed before attach')
    h.vt.sendInput('\r')
    await vi.waitFor(() => assert.equal(attachCalls, 1))
    await vi.waitFor(() => assert.equal(h.app.overlayGraphState().handles, 0))
    assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
    await waitFrame(h, frame => frame.includes('Build') && frame.includes('[Terminals (1)]'), 'reopened Hub while attach is in flight')
    if (settlement === 'reject') {
      pending.reject(new Error('late attach failure'))
      await vi.waitFor(() => assert.ok(h.notices.some(notice =>
        notice.text === 'Terminal attach failed: late attach failure' && notice.kind === 'error')))
    } else {
      pending.resolve({ kind: 'fullscreen', outcome: { ok: true, value: { reason: 'detached' } } })
      await vi.waitFor(() => assert.ok(h.notices.some(notice =>
        notice.text === 'Detached from terminal.' && notice.kind === 'info')))
    }
  })
}

test('a watch error after the parent subject becomes stale keeps the frame and emits no notice', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ title: 'Build' })]
  const h = withHarness({ terminal: port, attachTerminal: dedupedAttach })
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('Build'), 'terminal listed')
  const before = h.notices.length
  h.invalidateSubject()
  port.watchFailure = new Error('late watch failure')
  port.publish([terminalInfo({ title: 'Changed' })])
  await vi.waitFor(() => assert.equal(port.watchClosed, 1))
  await h.vt.waitForRender()
  const view = h.vt.getViewport().join('\n')
  assert.equal(view.includes('Terminal list unavailable: late watch failure'), false)
  assert.ok(view.includes('Build'))
  assert.equal(h.notices.length, before)
})

test('an in-flight close error after the parent subject becomes stale neither notifies nor unlocks the bar', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ title: 'Build' })]
  const h = withHarness({ terminal: port, attachTerminal: dedupedAttach })
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('Build'), 'terminal listed')
  const gate = Promise.withResolvers<void>()
  port.closeWait = gate.promise
  h.vt.sendInput('x')
  await waitFrame(h, frame => frame.includes('Close "Build"?'), 'close confirmation')
  h.vt.sendInput('y')
  await waitFrame(h, frame => frame.includes('Esc close') && !frame.includes('x close'), 'close action busy')
  const before = h.notices.length
  try {
    h.invalidateSubject()
    gate.reject(new Error('late close boom'))
    // Bounded window: the stale completion must not notify or repaint the unlocked bar.
    await new Promise(resolve => setTimeout(resolve, 20))
  } finally {
    gate.resolve()
  }
  await h.vt.waitForRender()
  const view = h.vt.getViewport().join('\n')
  assert.equal(h.notices.length, before)
  assert.ok(view.includes('Esc close') && !view.includes('x close'))
})

test('an in-flight hand back resolving after the parent subject becomes stale settles handled without notifying', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ id: AGENT_ID, title: 'Agent term', origin: 'agent', control: 'user' })]
  port.handBackOutcomes = ['returned']
  let handBackHandler: SessionHubOpenOptions['onTerminalHandBack'] | undefined
  const h = withHarness({ terminal: port, attachTerminal: dedupedAttach })
  const originalOpen = h.app.openSessionHub
  h.app.openSessionHub = function (this: TuiApp, openOptions: SessionHubOpenOptions) {
    handBackHandler = openOptions.onTerminalHandBack
    return originalOpen.call(this, openOptions)
  }
  assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
  await waitFrame(h, frame => frame.includes('Agent term'), 'agent terminal listed')
  assert.ok(handBackHandler !== undefined)
  const gate = Promise.withResolvers<void>()
  port.handBackWait = gate.promise
  const settled: string[] = []
  try {
    handBackHandler!(AGENT_ID, result => { settled.push(result) })
    await vi.waitFor(() => assert.equal(port.handBackCalls.length, 1))
    h.invalidateSubject()
    gate.resolve()
    await vi.waitFor(() => assert.deepEqual(settled, ['handled']))
  } finally {
    gate.resolve()
  }
  await h.vt.waitForRender()
  assert.equal(h.notices.some(notice => notice.text === 'Terminal returned to the Agent.'), false)
})

test('fullscreen Attach reports every attachNotice branch and sanitizes hostile failures', async () => {
  const port = new TestTerminalPort()
  const build = terminalInfo({ title: 'Build' })
  port.terminals = [build]
  let outcome: Awaited<ReturnType<NonNullable<SessionHubCoordinatorDeps['attachTerminal']>>> = {
    kind: 'fullscreen',
    outcome: { ok: false },
  }
  const h = withHarness({
    terminal: port,
    attachTerminal: async () => outcome,
  })
  const cases: Array<{
    readonly next: typeof outcome
    readonly text: string
    readonly kind: 'info' | 'error'
  }> = [
    { next: { kind: 'fullscreen', outcome: { ok: false } }, text: 'The terminal surface is busy or disposed; attach was not started.', kind: 'error' },
    { next: { kind: 'fullscreen', outcome: { ok: true, value: { reason: 'not-tty' } } }, text: 'Attaching a terminal requires an interactive TTY.', kind: 'error' },
    { next: { kind: 'fullscreen', outcome: { ok: true, value: { reason: 'detached' } } }, text: 'Detached from terminal.', kind: 'info' },
    {
      next: { kind: 'fullscreen', outcome: { ok: true, value: { reason: 'detached', info: { ...build, origin: 'agent', control: 'user' } } } },
      text: 'Detached from terminal. Run /terminals to hand control back to the Agent.',
      kind: 'info',
    },
    { next: { kind: 'fullscreen', outcome: { ok: true, value: { reason: 'exited', info: { ...build, state: 'exited', exitCode: 3 } } } }, text: 'Terminal exited (3).', kind: 'info' },
    { next: { kind: 'fullscreen', outcome: { ok: true, value: { reason: 'exited', info: { ...build, state: 'exited', exitCode: null } } } }, text: 'Terminal exited.', kind: 'info' },
    {
      next: { kind: 'fullscreen', outcome: { ok: true, value: { reason: 'exited', info: { ...build, state: 'failed', exitCode: 1 }, error: 'failed \x1b[31mred\x1b[0m' } } },
      text: 'Terminal failed: failed red',
      kind: 'error',
    },
    {
      next: { kind: 'fullscreen', outcome: { ok: true, value: { reason: 'carrier-lost', error: 'carrier \x07boom' } } },
      text: 'Terminal connection lost: carrier boom',
      kind: 'error',
    },
    { next: { kind: 'fullscreen', outcome: { ok: true, value: { reason: 'input-overflow' } } }, text: 'Terminal detached: input exceeded the Host flow-control window.', kind: 'error' },
  ]
  for (const entry of cases) {
    outcome = entry.next
    if (h.app.overlayGraphState().handles === 0) {
      assert.deepEqual(h.coordinator.openTerminals(), { kind: 'success' })
    }
    await waitFrame(h, frame => frame.includes('[Terminals (1)]') && frame.includes('Build'), 'terminals for attach branch')
    const before = h.notices.length
    h.vt.sendInput('\r')
    await vi.waitFor(() => assert.ok(h.notices.length > before))
    assert.deepEqual(h.notices.at(-1), { text: entry.text, kind: entry.kind })
    await vi.waitFor(() => assert.equal(h.app.overlayGraphState().handles, 0))
    await h.vt.waitForRender()
  }
})

/** Let already-resolved probe promises run their callbacks. */
const flushMicrotasks = async (): Promise<void> => {
  await new Promise<void>(resolve => setImmediate(resolve))
}

test('Quick projection merges Work, active Sides and probed running terminals in order', async () => {
  const port = new TestTerminalPort()
  port.terminals = [
    terminalInfo({ id: 'term-run' as WebTerminalId, title: '  Build shell  ', state: 'running' }),
    terminalInfo({ id: 'term-exit' as WebTerminalId, title: 'Finished', state: 'exited' }),
    terminalInfo({ id: 'term-untitled' as WebTerminalId, title: '   ', state: 'running' }),
  ]
  const h = withHarness({
    terminal: port,
    attachTerminal: async () => ({ kind: 'fullscreen', outcome: { ok: false } }),
    jobs: [{ id: 'job-a', kind: 'bash', label: 'running job', status: 'running', startedAt: 1 }],
    sideItems: [
      sideRow(0, { sessionId: 'side-idle', status: 'idle' }),
      sideRow(1, { sessionId: 'side-question', status: 'attention', attentionKind: 'question', displayTitle: 'Question side' }),
      sideRow(2, { sessionId: 'side-running', status: 'running', running: true, displayTitle: 'Running side' }),
      sideRow(3, { sessionId: 'side-approval', status: 'attention', attentionKind: 'approval', displayTitle: 'Approval side' }),
      sideRow(4, { sessionId: 'side-attention', status: 'attention', displayTitle: 'Attention side' }),
      sideRow(5, { sessionId: 'side-plan', status: 'attention', attentionKind: 'plan-review', displayTitle: 'Plan side' }),
    ],
  })
  const initial = h.quickItems()
  assert.deepEqual(initial.map(item => item.value), [
    'job:job-a',
    'side:side-question',
    'side:side-running',
    'side:side-approval',
    'side:side-attention',
    'side:side-plan',
  ], 'Work first, then active Sides in authoritative SidechatPort order')
  const byValue = new Map(initial.map(item => [item.value, item]))
  assert.deepEqual(
    [byValue.get('side:side-question')!.label, byValue.get('side:side-question')!.suffix, byValue.get('side:side-question')!.status,
      byValue.get('side:side-question')!.source, byValue.get('side:side-question')!.active, byValue.get('side:side-question')!.attention,
      byValue.get('side:side-question')!.canOpen, byValue.get('side:side-question')!.canStop],
    ['Question side', 'side', 'awaiting answer', 'side', false, true, true, false],
  )
  assert.equal(byValue.get('side:side-running')!.status, 'running')
  assert.equal(byValue.get('side:side-running')!.active, true)
  assert.equal(byValue.get('side:side-running')!.attention, false)
  assert.equal(byValue.get('side:side-approval')!.status, 'awaiting approval')
  assert.equal(byValue.get('side:side-attention')!.status, 'attention')
  assert.equal(byValue.get('side:side-plan')!.status, 'plan review')
  assert.ok(!initial.some(item => item.value === 'side:side-idle'), 'idle Sides never join Quick')

  const settled: boolean[] = []
  h.coordinator.probeQuickTerminals('active', found => settled.push(found))
  await vi.waitFor(() => assert.deepEqual(settled, [true]))
  assert.equal(port.listCalls.length, 1)
  assert.equal(port.listCalls[0]!.sessionId, 'main')
  assert.equal(port.watchCalls, 0, 'Quick uses one list probe, never a persistent watch')
  const merged = h.quickItems()
  assert.deepEqual(merged.map(item => item.value), [
    ...initial.map(item => item.value),
    'terminal:term-run',
    'terminal:term-untitled',
  ])
  const run = merged.find(item => item.value === 'terminal:term-run')!
  assert.deepEqual(
    [run.label, run.suffix, run.status, run.source, run.active, run.attention, run.canOpen, run.canStop],
    ['Build shell', 'terminal', 'running', 'terminal', true, undefined, true, false],
  )
  assert.equal(merged.find(item => item.value === 'terminal:term-untitled')!.label, 'Untitled terminal')
})

test('Quick Side projection never triggers refreshProjections and honours non-ready availability', async () => {
  const h = withHarness({ sideAvailability: 'projection-missing', sideItems: [sideRow(0, { status: 'running', running: true })] })
  for (const availability of ['projection-missing', 'disconnected', 'loading', 'unavailable'] as const) {
    h.sidechat.snapshot = { availability, items: [sideRow(0, { status: 'running', running: true })] }
    h.coordinator.syncQuickSession()
    assert.ok(!h.quickItems().some(item => item.source === 'side'), `${availability} contributes no Side rows`)
    h.sidechat.emit()
    assert.equal(h.sidechat.refreshCalls, 0, `${availability} never triggers refreshProjections`)
  }
  h.sidechat.snapshot = { availability: 'ready', items: [sideRow(0, { status: 'running', running: true })] }
  h.sidechat.emit()
  assert.ok(h.quickItems().some(item => item.value === 'side:side-0'), 'a ready push projects without extra IO')
  assert.equal(h.sidechat.refreshCalls, 0)
  h.disposeAll()
  const unavailable = withHarness({ sidechatAvailable: false, sideItems: [sideRow(1, { status: 'running', running: true })] })
  assert.equal(unavailable.sidechat.listeners.size, 0)
  assert.ok(!unavailable.quickItems().some(item => item.source === 'side'))
})

test('Quick terminal probe is single-flight and settles onSettled once across every path', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ id: 'term-1' as WebTerminalId })]
  let release!: () => void
  port.listWait = new Promise<void>(resolve => { release = resolve })
  const diagCalls: Array<{ readonly level: 'debug' | 'info' | 'warn' | 'error'; readonly message: string }> = []
  const recordingDiag: Diag = {
    debug: message => { diagCalls.push({ level: 'debug', message }) },
    info: message => { diagCalls.push({ level: 'info', message }) },
    warn: message => { diagCalls.push({ level: 'warn', message }) },
    error: message => { diagCalls.push({ level: 'error', message }) },
    dispose: () => {},
  }
  const h = withHarness({
    terminal: port,
    jobs: [],
    attachTerminal: async () => ({ kind: 'fullscreen', outcome: { ok: false } }),
    diag: recordingDiag,
  })
  assert.deepEqual(h.quickItems(), [])
  const first: boolean[] = []
  const second: boolean[] = []
  h.coordinator.probeQuickTerminals('probe', found => first.push(found))
  h.coordinator.probeQuickTerminals('probe', found => second.push(found))
  assert.equal(port.listCalls.length, 1, 'repeated ↓ shares the in-flight list RPC')
  assert.deepEqual(first, [false], 'the replaced callback is settled once')
  release()
  await vi.waitFor(() => assert.deepEqual(second, [true]))
  assert.deepEqual(first, [false])
  assert.deepEqual(h.quickItems().map(item => item.value), ['terminal:term-1'])
  assert.equal(port.watchCalls, 0)

  let releaseActive!: () => void
  port.listWait = new Promise<void>(resolve => { releaseActive = resolve })
  const probeCall: boolean[] = []
  const activeCall: boolean[] = []
  h.coordinator.probeQuickTerminals('probe', found => probeCall.push(found))
  h.coordinator.probeQuickTerminals('active', found => activeCall.push(found))
  assert.equal(port.listCalls.length, 2)
  assert.deepEqual(probeCall, [false])
  releaseActive()
  await vi.waitFor(() => assert.ok(h.quickItems().some(item => item.value === 'terminal:term-1')))
  assert.deepEqual(probeCall, [false])
  assert.deepEqual(activeCall, [])

  h.coordinator.clearQuickTerminals()
  assert.deepEqual(h.quickItems(), [])
  port.listFailure = new Error('list offline')
  port.listWait = undefined
  const failed: boolean[] = []
  const noticesBefore = h.notices.length
  diagCalls.length = 0
  h.coordinator.probeQuickTerminals('probe', found => failed.push(found))
  await vi.waitFor(() => assert.deepEqual(failed, [false]))
  assert.equal(h.notices.length, noticesBefore, 'a failed list stays silent')
  assert.ok(diagCalls.some(call => call.level === 'debug' && call.message === 'quick terminals list unavailable'),
    'a failed optional probe records debug diagnostics')
  assert.equal(diagCalls.some(call => call.level === 'error' || call.level === 'warn'), false,
    'a failed optional probe never records error/warn diagnostics')
  port.listFailure = undefined
  port.listHandlerAbort = true
  const cancelled: boolean[] = []
  h.coordinator.probeQuickTerminals('probe', found => cancelled.push(found))
  await vi.waitFor(() => assert.deepEqual(cancelled, [false]))
  assert.equal(h.notices.length, noticesBefore, 'a cancelled list stays silent')
  assert.equal(diagCalls.some(call => call.level === 'error' || call.level === 'warn'), false,
    'a rejected list probe never records error/warn diagnostics')
  port.listHandlerAbort = false

  port.terminals = [terminalInfo({ id: 'term-2' as WebTerminalId, state: 'running' })]
  const populated: boolean[] = []
  h.coordinator.probeQuickTerminals('probe', found => populated.push(found))
  await vi.waitFor(() => assert.deepEqual(populated, [true]))
  assert.ok(h.quickItems().some(item => item.value === 'terminal:term-2'))
  port.terminals = []
  const empty: boolean[] = []
  h.coordinator.probeQuickTerminals('probe', found => empty.push(found))
  await vi.waitFor(() => assert.deepEqual(empty, [false]))
  assert.deepEqual(h.quickItems(), [], 'an empty running set removes stale temporary terminals')

  let releaseAbort!: () => void
  port.terminals = [terminalInfo({ id: 'term-3' as WebTerminalId })]
  port.listWait = new Promise<void>(resolve => { releaseAbort = resolve })
  const aborted: boolean[] = []
  h.coordinator.probeQuickTerminals('probe', found => aborted.push(found))
  const signal = port.listCalls.at(-1)!.signal!
  h.coordinator.clearQuickTerminals()
  assert.equal(signal.aborted, true)
  assert.deepEqual(aborted, [false])
  releaseAbort()
  await flushMicrotasks()
  assert.deepEqual(h.quickItems(), [])
  assert.deepEqual(aborted, [false], 'a late result never re-settles onSettled')
})

test('canProbeQuickTerminals requires terminal, attach, Task Center support and a live parent', async () => {
  const noTerminal = withHarness({ jobs: [] })
  assert.equal(noTerminal.coordinator.canProbeQuickTerminals(), false)
  const refused: boolean[] = []
  noTerminal.coordinator.probeQuickTerminals('probe', found => refused.push(found))
  assert.deepEqual(refused, [false])
  noTerminal.disposeAll()

  const port = new TestTerminalPort()
  const noAttach = withHarness({ terminal: port, jobs: [] })
  assert.equal(noAttach.coordinator.canProbeQuickTerminals(), false)
  const refused2: boolean[] = []
  noAttach.coordinator.probeQuickTerminals('probe', found => refused2.push(found))
  assert.deepEqual(refused2, [false])
  assert.equal(port.listCalls.length, 0)
  noAttach.disposeAll()

  const noRenderer = withHarness({ terminal: port, jobs: [], supportTaskCenter: false, attachTerminal: async () => ({ kind: 'fullscreen', outcome: { ok: false } }) })
  assert.equal(noRenderer.coordinator.canProbeQuickTerminals(), false)
  noRenderer.disposeAll()

  const noParent = withHarness({ terminal: port, jobs: [], currentSessionId: () => undefined, attachTerminal: async () => ({ kind: 'fullscreen', outcome: { ok: false } }) })
  assert.equal(noParent.coordinator.canProbeQuickTerminals(), false)
  noParent.disposeAll()

  const ready = withHarness({ terminal: port, jobs: [], attachTerminal: async () => ({ kind: 'fullscreen', outcome: { ok: false } }) })
  assert.equal(ready.coordinator.canProbeQuickTerminals(), true)
})

test('openQuickItem routes Side rows with currentness fences and unavailable-surface reporting', async () => {
  const sidechat = new FakeSidechat()
  sidechat.snapshot = {
    availability: 'ready',
    items: [
      sideRow(0, { sessionId: 'side-run', status: 'running', running: true }),
      sideRow(1, { sessionId: 'side-attn', status: 'attention', attentionKind: 'approval' }),
      sideRow(2, { sessionId: 'side-idle', status: 'idle' }),
    ],
  }
  const h = withHarness({ side: sidechat })
  assert.equal(h.coordinator.openQuickItem('job:job-a'), false)
  assert.equal(h.coordinator.openQuickItem('agent:child-1'), false)
  assert.equal(h.coordinator.openQuickItem('question:sess:call'), false)
  assert.equal(h.coordinator.openQuickItem('side:side-run'), true)
  await vi.waitFor(() => assert.ok(h.exitCalls.includes('openExistingSide:main:side-run')))
  const callsBefore = h.exitCalls.length
  const noticesBefore = h.notices.length
  assert.equal(h.coordinator.openQuickItem('side:side-idle'), true)
  assert.equal(h.coordinator.openQuickItem('side:missing'), true)
  assert.equal(h.exitCalls.length, callsBefore)
  assert.equal(h.notices.length, noticesBefore)
  h.sideSurface.activeSide = { sideSessionId: 'side-run', parentSessionId: 'main', viewerGeneration: 1 }
  assert.equal(h.coordinator.openQuickItem('side:side-run'), true)
  assert.equal(h.exitCalls.length, callsBefore, 'already active target is a no-op')
  h.sideSurface.activeSide = { sideSessionId: 'side-other', parentSessionId: 'main', viewerGeneration: 1 }
  assert.equal(h.coordinator.openQuickItem('side:side-attn'), true)
  await vi.waitFor(() => assert.ok(h.exitCalls.includes('openExistingSide:main:side-attn')))
  assert.ok(h.exitCalls.includes('exitToMain:true'), 'switching from another Side restores the main draft first')
  const callsAfter = h.exitCalls.length
  sidechat.availableFlag = false
  assert.equal(h.coordinator.openQuickItem('side:side-run'), true)
  assert.equal(h.exitCalls.length, callsAfter)
  h.disposeAll()

  const missingChat = new FakeSidechat()
  missingChat.snapshot = { availability: 'ready', items: [sideRow(0, { sessionId: 'side-1', status: 'running', running: true })] }
  const missing = withHarness({ side: missingChat, noSideSurface: true })
  assert.equal(missing.coordinator.openQuickItem('side:side-1'), true)
  assert.deepEqual(missing.notices.at(-1), { text: 'Side conversations are unavailable.', kind: 'error' })
  missing.disposeAll()

  let outcome: SideOperationResult = { kind: 'error', text: 'Could not open that Side.' }
  const outcomesChat = new FakeSidechat()
  outcomesChat.snapshot = { availability: 'ready', items: [sideRow(0, { sessionId: 'side-1', status: 'running', running: true })] }
  const outcomes = withHarness({ side: outcomesChat, openExistingSide: async () => outcome })
  assert.equal(outcomes.coordinator.openQuickItem('side:side-1'), true)
  await vi.waitFor(() => assert.deepEqual(outcomes.notices.at(-1), { text: 'Could not open that Side.', kind: 'error' }))
  outcome = { kind: 'info', text: 'Opened the Side.' }
  outcomes.notices.length = 0
  assert.equal(outcomes.coordinator.openQuickItem('side:side-1'), true)
  await vi.waitFor(() => assert.deepEqual(outcomes.notices.at(-1), { text: 'Opened the Side.', kind: 'info' }))
  outcome = { kind: 'cancelled' }
  outcomes.notices.length = 0
  assert.equal(outcomes.coordinator.openQuickItem('side:side-1'), true)
  await flushMicrotasks()
  assert.deepEqual(outcomes.notices, [])
  outcomes.disposeAll()

  let resolveStale!: (result: SideOperationResult) => void
  const staleChat = new FakeSidechat()
  staleChat.snapshot = { availability: 'ready', items: [sideRow(0, { sessionId: 'side-2', status: 'running', running: true })] }
  const stale = withHarness({ side: staleChat, openExistingSide: () => new Promise(resolve => { resolveStale = resolve }) })
  assert.equal(stale.coordinator.openQuickItem('side:side-2'), true)
  await vi.waitFor(() => assert.equal(typeof resolveStale, 'function'))
  stale.invalidateSubject()
  resolveStale({ kind: 'error', text: 'stale failure' })
  await flushMicrotasks()
  assert.equal(stale.notices.some(notice => notice.text === 'stale failure'), false)
  stale.disposeAll()
})

test('openQuickItem attaches probed terminals once, clears rows immediately and fences stale outcomes', async () => {
  const port = new TestTerminalPort()
  port.terminals = [
    terminalInfo({ id: 'term-attach' as WebTerminalId, title: 'Attach me' }),
    terminalInfo({ id: 'term-gone' as WebTerminalId, title: 'Gone', state: 'exited' }),
  ]
  const attachCalls: Array<{ readonly sessionId: string; readonly terminalId: WebTerminalId; readonly title: string | undefined }> = []
  let resolveAttach!: (outcome: SessionHubTerminalAttachOutcome) => void
  const h = withHarness({
    terminal: port,
    jobs: [],
    attachTerminal: async (sessionId, terminalId, options) => {
      attachCalls.push({ sessionId, terminalId, title: options?.title })
      return new Promise(resolve => { resolveAttach = resolve })
    },
  })
  assert.equal(h.coordinator.openQuickItem('terminal:term-attach'), true)
  await flushMicrotasks()
  assert.equal(attachCalls.length, 0, 'a terminal absent from the current probe never attaches')
  assert.deepEqual(h.quickItems(), [])

  const populated: boolean[] = []
  h.coordinator.probeQuickTerminals('active', found => populated.push(found))
  await vi.waitFor(() => assert.deepEqual(populated, [true]))
  assert.ok(h.quickItems().some(item => item.value === 'terminal:term-attach'))
  assert.equal(h.coordinator.openQuickItem('terminal:term-attach'), true)
  await vi.waitFor(() => assert.equal(attachCalls.length, 1))
  assert.deepEqual(attachCalls[0], { sessionId: 'main', terminalId: 'term-attach', title: 'Attach me' })
  assert.deepEqual(h.quickItems(), [], 'temporary terminal rows clear at dispatch')
  resolveAttach({ kind: 'fullscreen', outcome: { ok: true, value: { reason: 'detached' } } })
  await vi.waitFor(() => assert.deepEqual(h.notices.at(-1), { text: 'Detached from terminal.', kind: 'info' }))

  port.terminals = [terminalInfo({ id: 'term-fail' as WebTerminalId, title: 'Fail attach' })]
  const populated2: boolean[] = []
  h.coordinator.probeQuickTerminals('active', found => populated2.push(found))
  await vi.waitFor(() => assert.deepEqual(populated2, [true]))
  assert.equal(h.coordinator.openQuickItem('terminal:term-fail'), true)
  await vi.waitFor(() => assert.equal(attachCalls.length, 2))
  resolveAttach({ kind: 'fullscreen', outcome: { ok: false } })
  await vi.waitFor(() => assert.deepEqual(h.notices.at(-1), {
    text: 'The terminal surface is busy or disposed; attach was not started.',
    kind: 'error',
  }))

  port.terminals = [terminalInfo({ id: 'term-stale' as WebTerminalId, title: 'Stale attach' })]
  const populated3: boolean[] = []
  h.coordinator.probeQuickTerminals('active', found => populated3.push(found))
  await vi.waitFor(() => assert.deepEqual(populated3, [true]))
  assert.equal(h.coordinator.openQuickItem('terminal:term-stale'), true)
  await vi.waitFor(() => assert.equal(attachCalls.length, 3))
  const noticesBefore = h.notices.length
  h.invalidateSubject()
  resolveAttach({ kind: 'fullscreen', outcome: { ok: true, value: { reason: 'detached' } } })
  await flushMicrotasks()
  assert.equal(h.notices.length, noticesBefore)
})

test('resetSession and dispose clear Quick state, release Side subscriptions and fence pending probes', async () => {
  const port = new TestTerminalPort()
  port.terminals = [terminalInfo({ id: 'term-r' as WebTerminalId })]
  const h = withHarness({
    terminal: port,
    attachTerminal: async () => ({ kind: 'fullscreen', outcome: { ok: false } }),
    jobs: [{ id: 'job-a', kind: 'bash', label: 'running job', status: 'running', startedAt: 1 }],
    sideItems: [sideRow(0, { status: 'running', running: true, displayTitle: 'Running side' })],
  })
  const populated: boolean[] = []
  h.coordinator.probeQuickTerminals('active', found => populated.push(found))
  await vi.waitFor(() => assert.deepEqual(populated, [true]))
  assert.ok(h.quickItems().some(item => item.source === 'terminal'))
  assert.ok(h.quickItems().some(item => item.source === 'side'))
  assert.equal(h.sidechat.listeners.size, 1)

  let release!: () => void
  port.listWait = new Promise<void>(resolve => { release = resolve })
  const pending: boolean[] = []
  h.coordinator.probeQuickTerminals('probe', found => pending.push(found))
  const signal = port.listCalls.at(-1)!.signal!
  h.coordinator.resetSession()
  assert.equal(signal.aborted, true)
  assert.deepEqual(pending, [false])
  assert.equal(h.sidechat.listeners.size, 0)
  assert.deepEqual(h.quickItems(), [], 'resetSession commits an empty Quick projection directly')
  const commitsAfterReset = h.quickCommits().length
  h.sidechat.emit()
  release()
  await flushMicrotasks()
  assert.equal(h.quickCommits().length, commitsAfterReset, 'an old Side push or late probe cannot resurrect Quick')
  assert.deepEqual(h.quickItems(), [])

  h.coordinator.syncQuickSession()
  await vi.waitFor(() => assert.ok(h.quickItems().some(item => item.source === 'side')))
  assert.equal(h.sidechat.listeners.size, 1)
  port.listWait = undefined
  let releaseDispose!: () => void
  port.listWait = new Promise<void>(resolve => { releaseDispose = resolve })
  port.terminals = [terminalInfo({ id: 'term-d' as WebTerminalId })]
  const pendingDispose: boolean[] = []
  h.coordinator.probeQuickTerminals('probe', found => pendingDispose.push(found))
  const disposeSignal = port.listCalls.at(-1)!.signal!
  const commitsBeforeDispose = h.quickCommits().length
  h.coordinator.dispose()
  assert.equal(disposeSignal.aborted, true)
  assert.deepEqual(pendingDispose, [false])
  assert.equal(h.sidechat.listeners.size, 0)
  releaseDispose()
  await flushMicrotasks()
  assert.equal(h.quickCommits().length, commitsBeforeDispose, 'a disposed coordinator never publishes')
})

test('real SurfaceRuntime composition wires initial Quick sync, reset/refresh and terminal probe attach', async () => {
  const vt = new VirtualTerminal(120, 36)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  const surface = createSurfaceRuntime({
    tuiVersion: '0.0.0-test',
    notificationPresentation: {
      handleFocusReport: () => {},
      markFocused: () => {},
      focusState: () => 'focused' as const,
      notify: () => {},
      enableFocusReporting: () => {},
      disableFocusReporting: () => {},
    } as never,
    notificationMode: undefined,
    notificationMethod: undefined,
    terminalProgress: undefined,
    mainProgressAuthority: 'local-events',
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
  })
  const sessions = { current: 'sess-old' as string | undefined, subject: {} as SessionSubject }
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  const sidechat = new FakeSidechat()
  sidechat.byParent.set('sess-old', {
    availability: 'ready',
    items: [sideRow(0, { sessionId: 'side-old', parentSessionId: 'sess-old', status: 'attention', attentionKind: 'question', displayTitle: 'Old side' })],
  })
  sidechat.byParent.set('sess-new', {
    availability: 'ready',
    items: [sideRow(1, { sessionId: 'side-new', parentSessionId: 'sess-new', status: 'running', running: true, displayTitle: 'New side' })],
  })
  const jobsBySession = new Map<string, TaskBrowserJobInput[]>([
    ['sess-old', [{ id: 'job-old', kind: 'bash', label: 'old work', status: 'running', startedAt: 1 }]],
    ['sess-new', []],
  ])
  const terminal = new TestTerminalPort()
  terminal.terminals = [terminalInfo({ id: 'term-real' as WebTerminalId, title: 'Real shell' })]
  const attachCalls: Array<{ readonly sessionId: string; readonly terminalId: WebTerminalId; readonly title?: string }> = []
  const sideCalls: string[] = []
  let activeSide: { readonly sideSessionId: string; readonly parentSessionId: string; readonly viewerGeneration: number } | undefined
  const sideSurface: SessionHubSideSurface = {
    activeSideRef: () => activeSide,
    read: () => undefined,
    exitToMain: () => {
      sideCalls.push('exit')
      activeSide = undefined
      return true
    },
    openExistingSide: async (parentSessionId, sideSessionId) => {
      sideCalls.push(`open:${parentSessionId}:${sideSessionId}`)
      activeSide = { sideSessionId, parentSessionId, viewerGeneration: 1 }
      return { kind: 'success' }
    },
    openNewSide: async () => ({ kind: 'success' }),
  }
  const tasksSource: TaskSurfaceSource = {
    sessionId: () => sessions.current,
    captureSubject: () => sessions.subject,
    subjectMatches: candidate => candidate === sessions.subject,
    enterView: async () => {},
    interruptSubagent: async () => ({ kind: 'committed' } as never),
    rowSelectionDisposition: (_row, jobDetail) => jobDetail,
    subagentJobTranscriptId: () => undefined,
    subagentJobViewHint: status => status,
    jobObservation: { open: () => () => {}, stop: async () => ({ kind: 'requested' }) } as unknown as JobObservationPort,
    jobs: {
      list: sessionId => jobsBySession.get(sessionId ?? sessions.current ?? '') ?? [],
      subscribe: () => () => {},
    },
  }
  const quickCommits: TaskPanelItem[][] = []
  let originalSetQuickTaskItems: TuiApp['setQuickTaskItems'] | undefined
  try {
    surface.start({
      events: { onSubmit: () => {}, onExit: () => {} },
      workspaceRoot: '/tmp',
      iconStyle: 'emoji',
      displayState: { preset: 'compact' },
      readImage: () => Promise.reject(new Error('not exercised')),
      imageScope: () => undefined,
      present: { call: () => undefined, result: () => undefined },
      captureHistoryScope: () => ({ sessionId: sessions.current ?? 'none', isCurrent: () => true }),
      onTerminalResize: () => {},
      copySelection: async () => false,
      deliveredFiles: { snapshot: () => undefined, isCurrent: () => false },
      openExternalUrl: () => {},
      readClipboardText: async () => undefined,
      imageFallbackColor: (text: string) => text,
    } as SurfaceMountDeps)
    const app = surface.app
    originalSetQuickTaskItems = app.setQuickTaskItems
    app.setQuickTaskItems = function (this: TuiApp, items: readonly TaskPanelItem[]): void {
      quickCommits.push(items.map(item => ({ ...item })))
      originalSetQuickTaskItems!.call(this, items)
    }
    surface.attachTasks(tasksSource, { diag, isCleanedUp: () => false } as never)
    const beforeHub = quickCommits.at(-1) ?? []
    assert.deepEqual(beforeHub.map(item => item.value), ['job:job-old'], 'before attachSessionHub only Work is mounted')
    surface.attachSessionHub({
      sidechat,
      sideSurface: () => sideSurface,
      sessionArchiveAction: { renameAvailable: false } as never,
      workspaceArchive: { snapshot: () => ({ state: 'ready', revision: 0 }) } as never,
      jobObservation: { open: () => () => {}, stop: async () => ({ kind: 'requested' }) } as never,
      ownership: {
        currentSessionId: () => sessions.current,
        captureSubject: () => sessions.subject,
        isSubjectCurrent: (candidate: SessionSubject) => candidate === sessions.subject,
      } as never,
      diag,
      terminal,
      attachTerminal: async (sessionId, terminalId, options) => {
        attachCalls.push({ sessionId, terminalId, ...(options?.title === undefined ? {} : { title: options.title }) })
        return { kind: 'fullscreen', outcome: { ok: true, value: { reason: 'detached' } } }
      },
    })
    const afterHub = quickCommits.at(-1) ?? []
    assert.deepEqual(afterHub.map(item => item.value), ['job:job-old', 'side:side-old'],
      'attachSessionHub republishes already-committed Work together with active Side')
    assert.equal(app.taskQuickItemCountForTest(), 2)

    surface.resetTasks()
    assert.deepEqual(quickCommits.at(-1), [], 'resetTasks clears Quick regardless of the old parent binding')
    assert.equal(sidechat.listeners.size, 0, 'resetTasks releases the old parent Side subscription')
    const commitsAfterReset = quickCommits.length
    sidechat.emit()
    assert.equal(quickCommits.length, commitsAfterReset, 'old Side pushes cannot replay')
    await vt.waitForRender()

    sessions.current = 'sess-new'
    surface.refreshTasks()
    assert.deepEqual((quickCommits.at(-1) ?? []).map(item => item.value), ['side:side-new'],
      'a 0-Work new session still syncs its active Side')
    assert.equal(sidechat.listeners.size, 1)
    assert.equal(sidechat.subscriptionParents.at(-1), 'sess-new')
    await vt.waitForRender()

    vt.sendInput('\x1b[B')
    await waitForFrame(() => strip(vt.getViewport().join('\n')), frame => app.taskQuickFocusedForTest() && frame.includes('New side'),
      () => vt.waitForRender(), 'real ↓ opens Side-only Quick')
    vt.sendInput('\r')
    await vi.waitFor(() => assert.ok(sideCalls.includes('open:sess-new:side-new')))
    await vt.waitForRender()
    assert.equal(app.taskQuickFocusedForTest(), false)

    activeSide = undefined
    sidechat.byParent.set('sess-new', { availability: 'ready', items: [] })
    sidechat.emit()
    await vi.waitFor(() => assert.equal(app.taskQuickItemCountForTest(), 0))
    const probeCallsBefore = terminal.listCalls.length
    vt.sendInput('\x1b[B')
    await waitForFrame(() => strip(vt.getViewport().join('\n')),
      frame => app.taskQuickFocusedForTest() && frame.includes('Real shell'),
      () => vt.waitForRender(), 'real SurfaceRuntime empty Quick probes terminals')
    assert.equal(terminal.listCalls.length, probeCallsBefore + 1)
    assert.equal(terminal.listCalls.at(-1)!.sessionId, 'sess-new')
    assert.equal(terminal.watchCalls, 0)
    vt.sendInput('\r')
    await vi.waitFor(() => assert.equal(attachCalls.length, 1))
    assert.deepEqual(attachCalls[0], { sessionId: 'sess-new', terminalId: 'term-real', title: 'Real shell' })
    await waitForFrame(() => strip(vt.getViewport().join('\n')),
      frame => !app.taskQuickFocusedForTest() && !frame.includes('Real shell'),
      () => vt.waitForRender(), 'real Attach leaves Quick and clears temporary rows')
    assert.equal(app.taskQuickItemCountForTest(), 0)
  } finally {
    if (originalSetQuickTaskItems !== undefined) {
      delete (surface.app as unknown as Record<string, unknown>).setQuickTaskItems
    }
    surface.dispose()
    restoreTerminal()
  }
})
