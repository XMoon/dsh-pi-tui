import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { TuiApp, type OwnedRunner } from '../../../src/tui-app.ts'
import { VirtualTerminal } from '../../support/virtual-terminal.ts'
import { createDiag } from '../../../src/runtime/process/diagnostics.ts'
import { runOwned } from '../../../src/runtime/process/tasks.ts'
import { displaySeamStub } from '../../support/display-seam-stub.ts'
import {
  createTaskRuntime,
  type TaskRuntime,
  type TaskSurfaceSource,
} from '../../../src/app/surface/task-runtime.ts'
import { pituiTaskCenterPresentation } from '../../../src/app/surface/task-presentation-pitui.ts'
import type { TaskBrowserJobInput } from '../../../src/domain/task/browser.ts'
import type { JobObservationPort } from '../../../src/runtime/job-observation-port.ts'
import type { SessionSubject } from '../../../src/app/session/subject.ts'
import { JobInspectorPanel } from '../../../src/tui/panels/job-inspector-panel.ts'
import {
  createGatedCompanionRouter,
  type CompanionOpenRouter,
  type CompanionTargetSpec,
} from '../../../src/app/companion/open-router.ts'

const apps: TuiApp[] = []
afterEach(() => {
  for (const app of apps.splice(0)) {
    if (!app.isDisposed()) app.dispose()
  }
  vi.restoreAllMocks()
})

const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })

interface RouteCall {
  readonly spec: CompanionTargetSpec
  readonly options: { readonly forceFullscreen?: boolean } | undefined
}

async function harness(options: {
  readonly router: CompanionOpenRouter
  readonly currentTheme?: () => 'dark' | 'light' | undefined
  readonly jobKind?: string
  readonly jobStatus?: string
  readonly subagentChildSessionId?: string
  readonly includeJob?: boolean
  readonly descendants?: readonly {
    readonly kind: 'child'
    readonly id: string
    readonly label?: string
    readonly mode: 'one-shot' | 'continuable'
    readonly activity: 'running' | 'inactive'
    readonly hasChildren?: boolean
    readonly parentId?: string
    readonly depth: number
  }[]
}): Promise<{
  readonly app: TuiApp
  readonly vt: VirtualTerminal
  readonly tasks: TaskRuntime
  readonly opened: Array<{ readonly sessionId: string | undefined; readonly jobId: string; closed: number }>
  readonly notices: Array<{ readonly text: string; readonly kind: 'info' | 'error' | undefined }>
  readonly enteredViews: unknown[]
  readonly subject: SessionSubject
  readonly setSubjectCurrent: (value: boolean) => void
}> {
  const vt = new VirtualTerminal(140, 36)
  const owned: OwnedRunner = (label, task, settle) => runOwned(label, task, { ...settle, diag })
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {}, runOwned: owned }, {
    displayState: { preset: 'full' },
  })
  app.start()
  apps.push(app)
  const subject = {} as SessionSubject
  let subjectCurrent = true
  const opened: Array<{ readonly sessionId: string | undefined; readonly jobId: string; closed: number }> = []
  const notices: Array<{ readonly text: string; readonly kind: 'info' | 'error' | undefined }> = []
  const enteredViews: unknown[] = []
  const rows: TaskBrowserJobInput[] = options.includeJob === false
    ? []
    : [{
        id: 'job-1',
        kind: options.jobKind ?? 'bash',
        label: 'bash · build',
        status: options.jobStatus ?? 'running',
        detail: 'compile step',
        startedAt: Date.now() - 1_000,
      }]
  const jobObservation: JobObservationPort = {
    open(sessionId, jobId) {
      const record = { sessionId, jobId, closed: 0 }
      opened.push(record)
      return () => { record.closed += 1 }
    },
    stop: async () => ({ kind: 'requested' }),
  }
  const source: TaskSurfaceSource = {
    sessionId: () => 'sess-1',
    captureSubject: () => subject,
    subjectMatches: candidate => subjectCurrent && candidate === subject,
    enterView: async (...args: unknown[]) => { enteredViews.push(args) },
    interruptSubagent: async () => ({ kind: 'committed' } as never),
    rowSelectionDisposition: (row, jobDetail) => row === undefined || row.kind === 'job' ? jobDetail : 'close',
    subagentJobTranscriptId: () => options.subagentChildSessionId,
    subagentJobViewHint: status => status,
    jobObservation,
    jobs: {
      list: () => rows,
      subscribe: () => () => {},
    },
    ...(options.descendants === undefined ? {} : {
      taskRead: {
        currentKey: () => 'g1:sess-1',
        currentSessionId: () => 'sess-1',
        readTask: async () => ({
          parentSessionId: 'sess-1',
          parentAvailable: true,
          descendants: options.descendants as never,
          jobs: rows,
        }),
        activityOf: (childId: string) => options.descendants!.find(entry => entry.id === childId)?.activity,
      },
    }),
  }
  const tasks = createTaskRuntime({
    mounted: () => app,
    display: () => displaySeamStub({
      supportsTaskCenter: true,
      notify: (text, kind) => { notices.push({ text, kind }) },
    }),
    presentation: () => pituiTaskCenterPresentation(app),
    isCleanedUp: () => false,
    attention: {
      rows: () => [],
      reconcile: () => {},
      publish: () => {},
      reopen: () => true,
    },
    publishActivity: () => {},
    companionRouter: options.router,
    ...(options.currentTheme === undefined ? {} : { currentTheme: options.currentTheme }),
  })
  tasks.attachTasks(source, { diag, isCleanedUp: () => false })
  tasks.refreshTasks()
  if (options.descendants !== undefined) tasks.refreshAgents()
  await vi.waitFor(() => {
    assert.ok(tasks.globalRows().some(row => options.descendants === undefined ? row.kind === 'job' : row.kind === 'subagent'))
  })
  return {
    app,
    vt,
    tasks,
    opened,
    notices,
    enteredViews,
    subject,
    setSubjectCurrent: (value: boolean) => { subjectCurrent = value },
  }
}

function recordingRouter(canSplit = true): {
  readonly router: CompanionOpenRouter
  readonly calls: RouteCall[]
} {
  const calls: RouteCall[] = []
  return {
    calls,
    router: {
      canSplitRight: () => canSplit,
      open: async (spec, openOptions) => {
        calls.push({ spec, options: openOptions })
        return { kind: 'opened-pane', host: 'tmux', paneId: '%1' }
      },
    },
  }
}

function gatedRecordingRouter(disabledPanels: ReadonlySet<string>): {
  readonly router: CompanionOpenRouter
  readonly calls: RouteCall[]
  readonly panelsChecked: Array<string | undefined>
} {
  const calls: RouteCall[] = []
  const panelsChecked: Array<string | undefined> = []
  return {
    calls,
    panelsChecked,
    router: {
      canSplitRight: (panelId?: string) => {
        panelsChecked.push(panelId)
        return panelId === undefined ? disabledPanels.size === 0 : !disabledPanels.has(panelId)
      },
      open: async (spec, openOptions) => {
        calls.push({ spec, options: openOptions })
        return { kind: 'opened-pane', host: 'tmux', paneId: '%1' }
      },
    },
  }
}

test('openJobView takes the split path, returns close, and captures theme/opening into the job payload', async () => {
  const { router, calls } = recordingRouter()
  const h = await harness({ router, currentTheme: () => 'light' })
  assert.equal(h.tasks.openJobView('job-1'), 'close')
  assert.equal(calls.length, 1)
  const { spec, options } = calls[0]!
  assert.equal(options, undefined)
  assert.equal(spec.targetKey, 'job:sess-1:job-1')
  assert.equal(spec.slotClass, 'readonly-inspector')
  assert.equal(spec.title, 'bash · build')
  assert.deepEqual(spec.payload, {
    kind: 'job',
    sessionId: 'sess-1',
    jobId: 'job-1',
    opening: { kind: 'bash', label: 'bash · build', status: 'running' },
    theme: 'light',
  })
  assert.equal(h.opened.length, 0, 'the split path does not open the local fullscreen inspector')
})

test('the split controller fallback enforces the subject fence and opens the fullscreen Job inspector', async () => {
  const { router, calls } = recordingRouter()
  const h = await harness({ router })
  assert.equal(h.tasks.openJobView('job-1'), 'close')
  const spec = calls[0]!.spec
  h.setSubjectCurrent(false)
  await spec.openFullscreen()
  assert.equal(h.opened.length, 0, 'a stale subject never opens the fallback workspace')
  h.setSubjectCurrent(true)
  await spec.openFullscreen()
  assert.equal(h.opened.length, 1)
  await h.vt.waitForRender()
  assert.ok(h.app.focusedComponentForTest() instanceof JobInspectorPanel)
})

test('a blocking workspace makes the async fullscreen fallback degrade to a concise info notice', async () => {
  const { router, calls } = recordingRouter()
  const h = await harness({ router })
  const existing = h.app.openJobInspector({
    initial: { opening: { jobId: 'job-0', kind: 'bash', label: 'other', status: 'running' } },
    canStop: () => false,
    onStop: () => {},
    onClose: () => {},
  })
  try {
    assert.equal(h.tasks.openJobView('job-1'), 'close')
    await calls[0]!.spec.openFullscreen()
    assert.equal(h.notices.length, 1)
    assert.equal(h.notices[0]!.kind, 'info')
    assert.match(h.notices[0]!.text, /^Job view unavailable:/u)
  } finally {
    existing.close()
  }
})

test('forceFullscreen keeps the existing synchronous Job path and suppresses companion routing', async () => {
  const { router, calls } = recordingRouter()
  const h = await harness({ router })
  assert.equal(h.tasks.openJobView('job-1', { forceFullscreen: true }), 'keep-open')
  assert.equal(calls.length, 0)
  assert.equal(h.opened.length, 1)
  await h.vt.waitForRender()
  assert.ok(h.app.focusedComponentForTest() instanceof JobInspectorPanel)
})

test('Shift+F on a Task Center subagent row opens the fullscreen viewer instead of a companion split', async () => {
  const { router, calls } = recordingRouter()
  const h = await harness({
    router,
    includeJob: false,
    descendants: [{
      kind: 'child',
      id: 'child-1',
      label: 'research',
      mode: 'continuable',
      activity: 'running',
      parentId: 'sess-1',
      depth: 1,
    }],
  })
  h.tasks.openTasksBrowser('full')
  await vi.waitFor(() => {
    assert.ok(h.vt.getViewport().join('\n').includes('research'))
  })
  h.vt.sendInput('\x1b[102;2u')
  await vi.waitFor(() => assert.equal(h.enteredViews.length, 1))
  assert.equal(calls.length, 0, 'Shift+F must not hand a forceFullscreen request to the split router')
  assert.deepEqual(h.enteredViews[0], [
    'child-1', 'research', 'continuable', 'sess-1', 'running', 1,
  ])
})

test('Shift+F on a stable-child subagent Job row in Task Center opens fullscreen instead of a split', async () => {
  const { router, calls } = recordingRouter()
  const h = await harness({ router, jobKind: 'subagent', subagentChildSessionId: 'child-1' })
  h.tasks.openTasksBrowser('full')
  await vi.waitFor(() => {
    assert.ok(h.vt.getViewport().join('\n').includes('bash · build'))
  })
  h.vt.sendInput('\x1b[102;2u')
  await vi.waitFor(() => assert.equal(h.enteredViews.length, 1))
  assert.equal(calls.length, 0, 'Shift+F must not hand a forceFullscreen request to the split router')
  assert.deepEqual(h.enteredViews[0], [
    'child-1', 'bash · build', 'one-shot', 'sess-1', 'inactive', 1,
  ])
})

test('a subagent job row with a stable child session id routes through the companion split opener', async () => {
  const { router, calls } = recordingRouter()
  const h = await harness({ router, jobKind: 'subagent', subagentChildSessionId: 'child-1' })
  assert.equal(h.tasks.openJobView('job-1'), 'close')
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.spec.targetKey, 'subagent:sess-1:child-1')
  assert.equal(calls[0]!.spec.slotClass, 'readonly-inspector')
  assert.deepEqual(calls[0]!.spec.payload, {
    kind: 'subagent',
    parentSessionId: 'sess-1',
    childSessionId: 'child-1',
    mode: 'one-shot',
    depth: 1,
    label: 'bash · build',
    activity: 'inactive',
  })
  assert.equal(h.enteredViews.length, 0)
  assert.equal(h.opened.length, 0)
})

test('openQuickTaskItem routes a running Job through the same split companion router', async () => {
  const { router, calls } = recordingRouter()
  const h = await harness({ router })
  assert.equal(h.tasks.openQuickTaskItem('job:job-1'), true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.spec.targetKey, 'job:sess-1:job-1')
  assert.equal(calls[0]!.spec.payload?.kind, 'job')
})

test('the Task Browser predicate shows split actions for ordinary Jobs and stable-child subagent Jobs alike', async () => {
  const { router } = recordingRouter()
  const h = await harness({ router })
  h.tasks.openTasksBrowser('full')
  await h.vt.waitForRender()
  const frame = h.vt.getViewport().join('\n')
  assert.ok(frame.includes('Enter open right'), `split-capable Job row advertises Open right:\n${frame}`)
  assert.ok(frame.includes('Shift+F fullscreen'), 'split-capable Job row advertises Fullscreen')
  h.tasks.disposeTaskBrowser()
  h.app.dispose()

  const stable = await harness({ router, jobKind: 'subagent', subagentChildSessionId: 'child-1' })
  stable.tasks.openTasksBrowser('full')
  await stable.vt.waitForRender()
  const stableFrame = stable.vt.getViewport().join('\n')
  assert.ok(stableFrame.includes('Enter open right'), `subagent Job row advertises Open right:\n${stableFrame}`)
  assert.ok(stableFrame.includes('Shift+F fullscreen'), 'subagent Job row advertises Fullscreen')
})

test('Task Quick opens a continuable direct subagent row in the interactive slot with theme and target facts', async () => {
  const { router, calls } = recordingRouter()
  const h = await harness({
    router,
    currentTheme: () => 'light',
    descendants: [{
      kind: 'child',
      id: 'child-1',
      label: 'research',
      mode: 'continuable',
      activity: 'running',
      parentId: 'sess-1',
      depth: 1,
    }],
  })
  assert.equal(h.tasks.openQuickTaskItem('agent:child-1'), true)
  assert.equal(calls.length, 1)
  const { spec, options } = calls[0]!
  assert.equal(options, undefined)
  assert.equal(spec.targetKey, 'subagent:sess-1:child-1')
  assert.equal(spec.slotClass, 'interactive')
  assert.equal(spec.title, 'research')
  assert.deepEqual(spec.payload, {
    kind: 'subagent',
    parentSessionId: 'sess-1',
    childSessionId: 'child-1',
    mode: 'continuable',
    depth: 1,
    label: 'research',
    activity: 'running',
    theme: 'light',
  })
  assert.equal(h.enteredViews.length, 0)
})

test('a nested or one-shot subagent row uses the readonly-inspector slot and falls back to enterView', async () => {
  const { router, calls } = recordingRouter()
  const h = await harness({
    router,
    descendants: [
      {
        kind: 'child',
        id: 'child-nested',
        label: 'nested',
        mode: 'continuable',
        activity: 'running',
        parentId: 'sess-1',
        depth: 2,
      },
      {
        kind: 'child',
        id: 'child-oneshot',
        label: 'oneshot',
        mode: 'one-shot',
        activity: 'running',
        parentId: 'sess-1',
        depth: 1,
      },
    ],
  })
  assert.equal(h.tasks.openQuickTaskItem('agent:child-nested'), true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.spec.slotClass, 'readonly-inspector')
  assert.deepEqual(calls[0]!.spec.payload, {
    kind: 'subagent',
    parentSessionId: 'sess-1',
    childSessionId: 'child-nested',
    mode: 'continuable',
    depth: 2,
    label: 'nested',
    activity: 'running',
  })
  assert.equal(h.tasks.openQuickTaskItem('agent:child-oneshot'), true)
  assert.equal(calls.length, 2)
  assert.equal(calls[1]!.spec.slotClass, 'readonly-inspector')
})

test('a disabled split router opens the subagent directly in fullscreen', async () => {
  const fallback = await harness({
    router: { canSplitRight: () => false, open: async () => { throw new Error('must not route') } },
    descendants: [{
      kind: 'child',
      id: 'child-1',
      label: 'research',
      mode: 'continuable',
      activity: 'running',
      parentId: 'sess-1',
      depth: 1,
    }],
  })
  assert.equal(fallback.tasks.openQuickTaskItem('agent:child-1'), true)
  await vi.waitFor(() => assert.equal(fallback.enteredViews.length, 1))
  assert.deepEqual(fallback.enteredViews[0], [
    'child-1', 'research', 'continuable', 'sess-1', 'running', 1,
  ])
})

test('the companion subagent fullscreen fallback is fenced by the captured viewer subject', async () => {
  const { router, calls } = recordingRouter()
  const h = await harness({
    router,
    descendants: [{
      kind: 'child',
      id: 'child-1',
      label: 'research',
      mode: 'continuable',
      activity: 'running',
      parentId: 'sess-1',
      depth: 1,
    }],
  })
  assert.equal(h.tasks.openQuickTaskItem('agent:child-1'), true)
  const spec = calls[0]!.spec
  h.setSubjectCurrent(false)
  await spec.openFullscreen()
  assert.equal(h.enteredViews.length, 0, 'a stale subject never opens the fallback viewer')
  h.setSubjectCurrent(true)
  await spec.openFullscreen()
  await vi.waitFor(() => assert.equal(h.enteredViews.length, 1))
})

test('Workflow open-member routes a running direct member through the same companion opener', async () => {
  const { router, calls } = recordingRouter()
  const h = await harness({
    router,
    descendants: [{
      kind: 'child',
      id: 'child-1',
      label: 'wf member',
      mode: 'one-shot',
      activity: 'running',
      parentId: 'sess-1',
      depth: 1,
    }],
  })
  h.tasks.handleWorkflowAction({ kind: 'open-member', runId: 'run-1', seq: 1, childId: 'child-1' })
  await vi.waitFor(() => assert.equal(calls.length, 1))
  assert.equal(calls[0]!.spec.targetKey, 'subagent:sess-1:child-1')
  assert.equal(calls[0]!.spec.slotClass, 'readonly-inspector')
  assert.deepEqual(calls[0]!.spec.payload, {
    kind: 'subagent',
    parentSessionId: 'sess-1',
    childSessionId: 'child-1',
    mode: 'one-shot',
    depth: 1,
    label: 'wf member',
    activity: 'running',
  })
})

test('a TSP-gated router falls back to the fullscreen-only path while the renderer flag is active', async () => {
  const { router, calls } = recordingRouter()
  let blocked = true
  const gated = createGatedCompanionRouter(() => router, () => blocked)
  assert.equal(gated.canSplitRight(), false)
  const h = await harness({ router: gated })
  assert.equal(h.tasks.openJobView('job-1'), 'keep-open')
  assert.equal(calls.length, 0)
  assert.equal(h.opened.length, 1)
  await h.vt.waitForRender()
  assert.ok(h.app.focusedComponentForTest() instanceof JobInspectorPanel)

  let fullscreenCalls = 0
  const spec: CompanionTargetSpec = {
    targetKey: 'job:sess-1:job-1',
    panelId: 'job',
    slotClass: 'readonly-inspector',
    title: 'job',
    payload: { kind: 'job', sessionId: 'sess-1', jobId: 'job-1' },
    openFullscreen: async () => { fullscreenCalls += 1 },
  }
  const fallback = await gated.open(spec)
  assert.equal(fallback.kind, 'opened-fullscreen')
  assert.equal(fullscreenCalls, 1)
  assert.equal(calls.length, 0, 'the blocked TSP renderer never reaches the companion controller')

  blocked = false
  assert.equal(gated.canSplitRight(), true)
  const delegated = await gated.open(spec)
  assert.deepEqual(delegated, { kind: 'opened-pane', host: 'tmux', paneId: '%1' })
  assert.equal(calls.length, 1)
  assert.equal(fullscreenCalls, 1, 'the unblocked controller owns the open')
})

test('canSplitRow and open routing honor job-disabled with subagent-enabled panel ids', async () => {
  const plain = gatedRecordingRouter(new Set(['job']))
  const plainHarness = await harness({ router: plain.router })
  plainHarness.tasks.openTasksBrowser('full')
  await plainHarness.vt.waitForRender()
  assert.equal(plainHarness.vt.getViewport().join('\n').includes('Enter open right'), false,
    'a plain Job row is disabled with the job panel')
  assert.ok(plain.panelsChecked.includes('job'))
  plainHarness.tasks.disposeTaskBrowser()
  plainHarness.app.dispose()

  const routed = gatedRecordingRouter(new Set(['job']))
  const routedHarness = await harness({
    router: routed.router,
    jobKind: 'subagent',
    subagentChildSessionId: 'child-1',
  })
  routedHarness.tasks.openTasksBrowser('full')
  await routedHarness.vt.waitForRender()
  assert.ok(routedHarness.vt.getViewport().join('\n').includes('Enter open right'),
    'a subagent Job with a stable transcript id routes through the enabled subagent panel')
  assert.ok(routed.panelsChecked.includes('subagent'))
  assert.equal(routed.panelsChecked.includes('job'), false)
  assert.equal(routedHarness.tasks.openJobView('job-1'), 'close')
  assert.equal(routed.calls.length, 1)
  assert.equal(routed.calls[0]!.spec.panelId, 'subagent')
  routedHarness.tasks.disposeTaskBrowser()
  routedHarness.app.dispose()

  const childless = gatedRecordingRouter(new Set(['job']))
  const childlessHarness = await harness({ router: childless.router, jobKind: 'subagent' })
  childlessHarness.tasks.openTasksBrowser('full')
  await childlessHarness.vt.waitForRender()
  assert.equal(childlessHarness.vt.getViewport().join('\n').includes('Enter open right'), false,
    'a subagent Job without a transcript id falls back to the disabled job panel')
  assert.ok(childless.panelsChecked.includes('job'))
  assert.equal(childlessHarness.tasks.openJobView('job-1'), 'keep-open')
  assert.equal(childless.calls.length, 0)
  assert.equal(childlessHarness.opened.length, 1)
  childlessHarness.tasks.disposeTaskBrowser()
  childlessHarness.app.dispose()
})

test('canSplitRow and open routing honor job-enabled with subagent-disabled panel ids', async () => {
  const plain = gatedRecordingRouter(new Set(['subagent']))
  const plainHarness = await harness({ router: plain.router })
  plainHarness.tasks.openTasksBrowser('full')
  await plainHarness.vt.waitForRender()
  assert.ok(plainHarness.vt.getViewport().join('\n').includes('Enter open right'),
    'the enabled job panel still advertises split for a plain Job row')
  assert.equal(plainHarness.tasks.openJobView('job-1'), 'close')
  assert.equal(plain.calls.length, 1)
  assert.equal(plain.calls[0]!.spec.panelId, 'job')
  plainHarness.tasks.disposeTaskBrowser()
  plainHarness.app.dispose()

  const routed = gatedRecordingRouter(new Set(['subagent']))
  const routedHarness = await harness({
    router: routed.router,
    jobKind: 'subagent',
    subagentChildSessionId: 'child-1',
  })
  routedHarness.tasks.openTasksBrowser('full')
  await routedHarness.vt.waitForRender()
  assert.equal(routedHarness.vt.getViewport().join('\n').includes('Enter open right'), false,
    'a subagent Job with a transcript id is disabled with the subagent panel')
  assert.equal(routedHarness.tasks.openJobView('job-1'), 'close')
  assert.equal(routed.calls.length, 0)
  await vi.waitFor(() => assert.equal(routedHarness.enteredViews.length, 1))
  routedHarness.tasks.disposeTaskBrowser()
  routedHarness.app.dispose()

  const childless = gatedRecordingRouter(new Set(['subagent']))
  const childlessHarness = await harness({ router: childless.router, jobKind: 'subagent' })
  childlessHarness.tasks.openTasksBrowser('full')
  await childlessHarness.vt.waitForRender()
  assert.ok(childlessHarness.vt.getViewport().join('\n').includes('Enter open right'),
    'a subagent Job without a transcript id inherits the enabled job panel')
  assert.equal(childlessHarness.tasks.openJobView('job-1'), 'close')
  assert.equal(childless.calls.length, 1)
  assert.equal(childless.calls[0]!.spec.panelId, 'job')
  childlessHarness.tasks.disposeTaskBrowser()
  childlessHarness.app.dispose()
})
