/**
 * Session Hub coordinator + real TuiApp/TaskRuntime integration (PR4).
 */

import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { TuiApp, type OwnedRunner } from '../../../src/tui-app.ts'
import { VirtualTerminal } from '../../support/virtual-terminal.ts'
import { waitForFrame } from '../../support/frame-wait.ts'
import { createDiag } from '../../../src/runtime/process/diagnostics.ts'
import { runOwned } from '../../../src/runtime/process/tasks.ts'
import { pituiDisplaySeam } from '../../../src/app/surface/display-seam-pitui.ts'
import { pituiTaskCenterPresentation } from '../../../src/app/surface/task-presentation-pitui.ts'
import { pituiSessionHubPresentation } from '../../../src/app/surface/session-hub-presentation-pitui.ts'
import {
  createSessionHubCoordinator,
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
import type { TaskPanelItem } from '../../../src/app/surface/task-presentation.ts'

const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })

class FakeSidechat implements SidechatPort {
  availableFlag = true
  snapshot: { availability: SideConversationsAvailability; items: SideConversationSummary[] } = { availability: 'ready', items: [] }
  readonly listeners = new Set<() => void>()
  refreshCalls = 0
  available(): boolean { return this.availableFlag }
  async fork(): Promise<never> { throw new Error('unused') }
  async waitUntilListed(): Promise<'listed'> { return 'listed' }
  async archiveUnused(): Promise<never> { throw new Error('unused') }
  readSideConversations(_parent: string): SideConversationsSnapshot {
    return { availability: this.snapshot.availability, items: [...this.snapshot.items] }
  }
  subscribeSideConversations(_parent: string, listener: () => void): () => void {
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
  readonly disposeAll: () => void
}

function harness(options: HarnessOptions = {}): Harness {
  const vt = new VirtualTerminal(options.columns ?? 120, options.rows ?? 36)
  const owned: OwnedRunner = (label, task, settle) => runOwned(label, task, { ...settle, diag })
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
    diag,
  })
  const subject = {} as SessionSubject
  const ownership: SessionHubOwnership = {
    currentSessionId,
    captureSubject: () => subject,
    isSubjectCurrent: candidate => candidate === subject,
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
    sideSurface: () => sideSurface,
    sessionArchiveAction: archiveOwner,
    workspaceArchive: observation as unknown as WorkspaceArchiveObservation,
    jobObservation: previewJobObservation,
    ownership,
    diag,
    isCleanedUp: () => false,
    notify: (text, kind) => { notices.push({ text, kind }) },
    openTasksBrowser: () => {
      openTasksBrowserCalls += 1
      tasks.openTasksBrowser('full')
    },
    sideToggleKeyHint: () => 'Alt+S',
    display: () => ({ supportsTaskCenter: options.supportTaskCenter ?? true }),
    ...(options.canSplitSide === true ? { canSplitSide: () => true } : {}),
  })
  const jobs: TaskBrowserJobInput[] = options.jobs ?? [
    { id: 'job-a', kind: 'bash', label: 'build', status: 'running', startedAt: Date.now() - 2_000 },
    { id: 'job-b', kind: 'bash', label: 'done', status: 'completed', startedAt: 1, finishedAt: 2 },
  ]
  const descendants = options.descendants ?? []
  const source: TaskSurfaceSource = {
    sessionId: currentSessionId,
    captureSubject: () => subject,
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
  tasks.attachTasks(source, { diag, isCleanedUp: () => false })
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
    disposeAll: () => {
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
  assert.equal(h.sidechat.listeners.size, 0, 'closing releases the Side subscription')
})

test('150ms single-active Job preview: wide only, sanitized tail, quick Enter opens Inspector without a stream', async () => {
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

test('narrow (<108 cols) Work never opens a Job preview stream', async () => {
  const h = withHarness({ columns: 100, rows: 30, jobs: [{ id: 'job-a', kind: 'bash', label: 'build', status: 'running', startedAt: Date.now() - 2000 }] })
  h.tasks.openTasksBrowser('full')
  await waitFrame(h, frame => frame.includes('[Work (1)]'), 'hub mounted at 100 columns')
  await new Promise(resolve => setTimeout(resolve, 220)) // bounded window to prove no stream starts
  assert.equal(h.jobOpened.length, 0, 'single-column layout has no preview stream')
  assert.ok(!h.vt.getViewport().join('\n').includes('Preview ·'), 'single column has no preview pane')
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
  assert.equal(h.sidechat.listeners.size, 1)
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
