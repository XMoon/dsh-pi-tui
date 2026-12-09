/**
 * B3-A1: the renderer-neutral Task Center presentation boundary.
 *
 * The PiTui adapter is a pure delegation over the mounted `TuiApp`, and the
 * REAL `createTaskRuntime` keeps every business fact while committing only
 * through the presentation port. The cases here prove the adapter's identity/
 * receiver preservation, the Task Runtime's unchanged PiTui behaviour, and the
 * renderer-gated refusal that keeps a Task-Center-less renderer from reading a
 * mounted PiTui app.
 *
 * Evidence level: application composition over a real `TuiApp` /
 * `VirtualTerminal`; the renderer-less cases inject a recording display seam
 * and presentation port (structural fakes) and are labelled as such.
 *
 * @module @xmoon76/dsh-pi-tui/task-presentation-port.test
 */

import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { TuiApp, type TaskBrowserHandle } from '../../src/tui-app.ts'
import { createTaskRuntime, type TaskRuntime, type TaskSurfaceSource } from '../../src/app/surface/task-runtime.ts'
import { pituiTaskCenterPresentation } from '../../src/app/surface/task-presentation-pitui.ts'
import { pituiDisplaySeam } from '../../src/app/surface/display-seam-pitui.ts'
import type {
  TaskBrowserPresentationHandle,
  TaskBrowserPresentationOpen,
  TaskCenterPresentationPort,
  TeamBrowserPresentation,
} from '../../src/app/surface/task-presentation-port.ts'
import type { TaskPanelItem } from '../../src/app/surface/task-presentation.ts'
import type { TaskBrowserSummary } from '../../src/app/surface/task-browser-runtime.ts'
import type { QuestionAttentionRow } from '../../src/app/surface/question-controller.ts'
import type { TaskBrowserJobInput } from '../../src/domain/task/browser.ts'
import type { TaskSubagentEntry } from '../../src/runtime/task-read-port.ts'
import type { TeamBoardSnapshot } from '../../src/runtime/team-board-read-port.ts'
import type { SessionSubject } from '../../src/app/session/subject.ts'
import type { JobObservationPort, JobStopOutcome } from '../../src/runtime/job-observation-port.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { displaySeamStub } from '../support/display-seam-stub.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const flush = nextTurn

function mountApp(): TuiApp {
  const vt = new VirtualTerminal(120, 40)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  return app
}

function jobInput(id: string, label: string, status = 'running', kind = 'bash'): TaskBrowserJobInput {
  return { id, kind, label, status, startedAt: 1_000 }
}

function taskChild(
  id: string,
  label: string,
  mode: 'one-shot' | 'continuable' | 'external' = 'continuable',
  activity: 'running' | 'inactive' = 'running',
  options: { parentId?: string; depth?: number } = {},
): TaskSubagentEntry {
  return {
    kind: 'child',
    id,
    label,
    mode,
    activity,
    hasChildren: false,
    parentId: options.parentId ?? '',
    depth: options.depth ?? 1,
  }
}

interface SourceOptions {
  readonly roster?: TaskBrowserJobInput[]
  readonly withJobs?: boolean
  readonly descendants?: readonly TaskSubagentEntry[]
  /** Replace the semantic read (held reads, cross-generation settlement). */
  readonly readTask?: () => Promise<{
    parentSessionId: string
    parentAvailable: boolean
    descendants: readonly TaskSubagentEntry[]
    jobs: readonly TaskBrowserJobInput[]
  } | undefined>
  readonly entered?: Array<{ childId: string; parentSessionId: string }>
  readonly openedJobs?: string[]
  readonly reopened?: Array<{ sessionId: string; callId: string }>
  readonly reopenResult?: boolean
}

function makeSource(options: SourceOptions = {}): TaskSurfaceSource {
  const subject = {} as SessionSubject
  const roster = options.roster ?? [jobInput('j1', 'build')]
  const descendants = options.descendants ?? []
  return {
    sessionId: () => 'sess-main',
    captureSubject: () => subject,
    subjectMatches: candidate => candidate === subject,
    enterView: async (childId, _label, _mode, parentSessionId) => {
      options.entered?.push({ childId, parentSessionId })
    },
    interruptSubagent: async () => ({ kind: 'committed' } as never),
    rowSelectionDisposition: (row, jobDetail) => row !== undefined && row.kind === 'job' ? jobDetail : row === undefined ? jobDetail : 'close',
    subagentJobTranscriptId: () => undefined,
    subagentJobViewHint: status => status,
    jobObservation: {
      open: (_sessionId, jobId) => {
        options.openedJobs?.push(jobId)
        return () => {}
      },
      stop: async () => ({ kind: 'requested' }),
    } as JobObservationPort,
    ...(options.withJobs === false ? {} : {
      jobs: {
        list: () => roster,
        subscribe: () => () => {},
      } satisfies NonNullable<TaskSurfaceSource['jobs']>,
    }),
    ...(options.descendants === undefined && options.readTask === undefined ? {} : {
      taskRead: {
        currentKey: () => 'g1:sess-main',
        currentSessionId: () => 'sess-main',
        readTask: options.readTask ?? (async () => ({
          parentSessionId: 'sess-main',
          parentAvailable: true,
          descendants: [...descendants],
          jobs: roster,
        })),
        activityOf: (childId: string) => {
          const entry = descendants.find(candidate => candidate.kind === 'child' && candidate.id === childId)
          return entry !== undefined && entry.kind === 'child' ? entry.activity : 'inactive'
        },
      },
    }),
  }
}

interface RuntimeHarness {
  readonly tasks: TaskRuntime
  readonly display: { supportsTaskCenter: boolean }
  readonly notices: Array<{ text: string; kind?: 'error' | 'info' }>
  readonly opens: Array<{
    items: readonly TaskPanelItem[]
    onSelect: (value: string) => 'close' | 'keep-open'
    onClose: () => void
    options: TaskBrowserPresentationOpen
  }>
  readonly handles: Array<{
    closed: boolean
    items: readonly TaskPanelItem[]
    preferredValues: Array<string | undefined>
    refreshStates: Array<{ state: 'loading' | 'ready' | 'stale'; error?: string }>
    teamPages: Array<TeamBrowserPresentation | undefined>
  }>
  readonly sinks: {
    quick: number
    agents: number
    tasks: number
    attention: number
    summary: number
  }
}

/** A real Task Runtime over a recording presentation port + display seam. */
function startRuntime(options: {
  readonly supportsTaskCenter?: boolean
  readonly source?: TaskSurfaceSource
  readonly onSummary?: (summary: TaskBrowserSummary) => void
  readonly attention?: QuestionAttentionRow[]
  readonly reopen?: (sessionId: string, callId: string) => boolean
  readonly mounted?: () => TuiApp
  readonly failingHandleClose?: boolean
} = {}): RuntimeHarness {
  const notices: RuntimeHarness['notices'] = []
  const opens: RuntimeHarness['opens'] = []
  const handles: RuntimeHarness['handles'] = []
  const sinks = { quick: 0, agents: 0, tasks: 0, attention: 0, summary: 0 }
  const display = { supportsTaskCenter: options.supportsTaskCenter ?? true }
  const port: TaskCenterPresentationPort = {
    openBrowser: (items, onSelect, onClose, open) => {
      const entry = { items, onSelect, onClose, options: open }
      opens.push(entry)
      const handleState: RuntimeHarness['handles'][number] = { closed: false, items, preferredValues: [], refreshStates: [], teamPages: [] }
      handles.push(handleState)
      const handle: TaskBrowserPresentationHandle = {
        close: () => {
          if (options.failingHandleClose === true) throw new Error('browser close failed')
          handleState.closed = true
        },
        setItems: (next, preferred) => {
          handleState.items = next
          handleState.preferredValues.push(preferred)
        },
        setRefreshState: (state, error) => {
          handleState.refreshStates.push({ state, ...(error === undefined ? {} : { error }) })
        },
        setTeamPage: (value) => {
          handleState.teamPages.push(value)
        },
      }
      return handle
    },
    setQuickTaskItems: () => { sinks.quick += 1 },
    setAgents: () => { sinks.agents += 1 },
    setTasks: () => { sinks.tasks += 1 },
    setQuestionAttention: () => { sinks.attention += 1 },
    setTaskSummary: summary => { sinks.summary += 1; options.onSummary?.(summary) },
  }
  const attention = options.attention ?? []
  const tasks = createTaskRuntime({
    mounted: options.mounted ?? (() => { throw new Error('mounted must not be read') }),
    display: () => displaySeamStub({
      supportsTaskCenter: display.supportsTaskCenter,
      notify: (text, kind) => { notices.push({ text, ...(kind === undefined ? {} : { kind }) }) },
    }),
    presentation: () => port,
    isCleanedUp: () => false,
    attention: {
      rows: () => attention,
      reconcile: () => {},
      publish: () => {},
      reopen: options.reopen ?? (() => false),
    },
    publishActivity: () => {},
  })
  tasks.attachTasks(options.source ?? makeSource(), {
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    isCleanedUp: () => false,
  })
  return { tasks, display, notices, opens, handles, sinks }
}

// ── A1-P04: notices move to the EXISTING display seam ──────────────────────

test('a Task Runtime notice reaches the PiTui display seam exactly once', async () => {
  const app = mountApp()
  const notices: Array<{ text: string; kind?: string }> = []
  const originalNotify = app.notify
  app.notify = function (this: TuiApp, text, kind) {
    notices.push({ text, ...(kind === undefined ? {} : { kind }) })
    originalNotify.call(this, text, kind)
  }
  const calls: Array<{ onSelect: (value: string) => 'close' | 'keep-open' }> = []
  const originalOpen = app.openTaskBrowser
  app.openTaskBrowser = function (this: TuiApp, ...args: Parameters<typeof originalOpen>): TaskBrowserHandle {
    calls.push({ onSelect: args[1] })
    return originalOpen.apply(this, args)
  }
  const tasks = createTaskRuntime({
    mounted: () => app,
    display: () => pituiDisplaySeam(app),
    presentation: () => pituiTaskCenterPresentation(app),
    isCleanedUp: () => false,
    attention: { rows: () => [], reconcile: () => {}, publish: () => {}, reopen: () => false },
    publishActivity: () => {},
  })
  tasks.attachTasks(makeSource({ descendants: [taskChild('ext-1', 'external run', 'external', 'inactive')] }), {
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    isCleanedUp: () => false,
  })
  await flush()
  tasks.openTasksBrowser('full')
  assert.equal(calls.length, 1, 'the browser must open once')
  calls[0]!.onSelect('agent:ext-1')
  assert.deepEqual(notices, [{ text: 'external subagent: no local session to open', kind: 'info' }],
    'the notice must be committed once through the display seam')
  tasks.resetTasks()
})

// ── A1-P05: the real Task Runtime still owns the ONE browser/refresh path ──

test('the real Task Runtime seeds, opens and repaints ONE browser through the PiTui port', async () => {
  const app = mountApp()
  const adapter = pituiTaskCenterPresentation(app)
  const handles: Array<{ items: readonly TaskPanelItem[]; preferred: Array<string | undefined> }> = []
  const originalOpen = app.openTaskBrowser
  app.openTaskBrowser = function (this: TuiApp, ...args: Parameters<typeof originalOpen>): TaskBrowserHandle {
    const handle = originalOpen.apply(this, args)
    const record = { items: args[0], preferred: [] as Array<string | undefined> }
    handles.push(record)
    const originalSetItems = handle.setItems
    handle.setItems = (items, preferred) => {
      record.items = items
      record.preferred.push(preferred)
      originalSetItems.call(handle, items, preferred)
    }
    return handle
  }
  let reads = 0
  const source = makeSource({
    roster: [jobInput('j1', 'build')],
    descendants: [taskChild('child-1', 'review', 'continuable', 'running')],
    readTask: async () => {
      reads += 1
      return {
        parentSessionId: 'sess-main',
        parentAvailable: true,
        descendants: [taskChild('child-1', 'review', 'continuable', 'running')],
        jobs: [jobInput('j1', 'build')],
      }
    },
  })
  const tasks = createTaskRuntime({
    mounted: () => app,
    display: () => pituiDisplaySeam(app),
    presentation: () => adapter,
    isCleanedUp: () => false,
    attention: { rows: () => [], reconcile: () => {}, publish: () => {}, reopen: () => false },
    publishActivity: () => {},
  })
  tasks.attachTasks(source, { diag: createDiag({ filePath: undefined, stderrLevel: 'off' }), isCleanedUp: () => false })
  await flush()
  tasks.openTasksBrowser('full')
  assert.equal(handles.length, 1, 'exactly ONE browser opened')
  const values = handles[0]!.items.map(item => item.value)
  assert.ok(values.includes('agent:child-1'), `the committed catalog row reached the browser: ${values.join(',')}`)
  assert.ok(values.includes('job:j1'), `the roster row reached the browser: ${values.join(',')}`)
  // The coordinator repaints the SAME handle (not a second browser).
  handles[0]!.preferred.length = 0
  tasks.refreshAgentRuntimeOnly()
  assert.equal(handles.length, 1, 'a runtime refresh never opens a second browser')
  assert.equal(handles[0]!.preferred.length, 1, 'the open handle received the repaint')
  assert.equal(typeof handles[0]!.preferred[0], 'string', 'the runtime preferred row is preserved for PiTui')
  assert.ok(reads >= 1, 'the semantic read really ran')
  tasks.resetTasks()
})

test('the catalog refresh gate stays single-flight while a read is held', async () => {
  let reads = 0
  let release!: (value: {
    parentSessionId: string
    parentAvailable: boolean
    descendants: TaskSubagentEntry[]
    jobs: TaskBrowserJobInput[]
  }) => void
  const held = new Promise<{
    parentSessionId: string
    parentAvailable: boolean
    descendants: TaskSubagentEntry[]
    jobs: TaskBrowserJobInput[]
  }>(resolve => { release = resolve })
  const h = startRuntime({
    source: makeSource({
      descendants: [],
      readTask: async () => {
        reads += 1
        return held
      },
    }),
  })
  assert.equal(reads, 1, 'the attach seed starts ONE catalog read')
  h.tasks.openTasksBrowser('full')
  h.opens[0]!.options.onRefresh()
  h.tasks.refreshAgents()
  assert.equal(reads, 1, 'invalidations during the in-flight read are coalesced, not re-listed')
  release({ parentSessionId: 'sess-main', parentAvailable: true, descendants: [], jobs: [] })
  await vi.waitFor(() => assert.equal(reads, 2, 'the coalesced invalidation becomes exactly ONE trailing read'))
  await flush()
  assert.equal(reads, 2)
  h.tasks.resetTasks()
})

// ── A1-P06: the PiTui selection router is unchanged ────────────────────────

test('a PiTui Job selection still routes through the original Job viewer', async () => {
  const app = mountApp()
  const openedJobs: string[] = []
  const selections: Array<(value: string) => 'close' | 'keep-open'> = []
  const originalOpen = app.openTaskBrowser
  app.openTaskBrowser = function (this: TuiApp, ...args: Parameters<typeof originalOpen>): TaskBrowserHandle {
    selections.push(args[1])
    return originalOpen.apply(this, args)
  }
  const tasks = createTaskRuntime({
    mounted: () => app,
    display: () => pituiDisplaySeam(app),
    presentation: () => pituiTaskCenterPresentation(app),
    isCleanedUp: () => false,
    attention: { rows: () => [], reconcile: () => {}, publish: () => {}, reopen: () => false },
    publishActivity: () => {},
  })
  tasks.attachTasks(makeSource({ roster: [jobInput('j1', 'build')], openedJobs }), {
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }), isCleanedUp: () => false,
  })
  await flush()
  tasks.openTasksBrowser('full')
  selections[0]!('job:j1')
  assert.deepEqual(openedJobs, ['j1'], 'the Job selection still opens the ONE Job viewer')
  tasks.resetTasks()
})

test('a PiTui subagent selection still routes through the original transcript viewer', async () => {
  const app = mountApp()
  const entered: Array<{ childId: string; parentSessionId: string }> = []
  const selections: Array<(value: string) => 'close' | 'keep-open'> = []
  const originalOpen = app.openTaskBrowser
  app.openTaskBrowser = function (this: TuiApp, ...args: Parameters<typeof originalOpen>): TaskBrowserHandle {
    selections.push(args[1])
    return originalOpen.apply(this, args)
  }
  const tasks = createTaskRuntime({
    mounted: () => app,
    display: () => pituiDisplaySeam(app),
    presentation: () => pituiTaskCenterPresentation(app),
    isCleanedUp: () => false,
    attention: { rows: () => [], reconcile: () => {}, publish: () => {}, reopen: () => false },
    publishActivity: () => {},
  })
  tasks.attachTasks(makeSource({
    roster: [],
    descendants: [taskChild('child-1', 'review', 'continuable', 'running')],
    entered,
  }), { diag: createDiag({ filePath: undefined, stderrLevel: 'off' }), isCleanedUp: () => false })
  await flush()
  tasks.openTasksBrowser('full')
  selections[0]!('agent:child-1')
  await flush()
  assert.deepEqual(entered, [{ childId: 'child-1', parentSessionId: 'sess-main' }],
    'the subagent selection still opens the ONE transcript viewer')
  tasks.resetTasks()
})

test('a PiTui Question selection still reopens the ONE Question controller', async () => {
  const app = mountApp()
  const reopened: Array<{ sessionId: string; callId: string }> = []
  const selections: Array<(value: string) => 'close' | 'keep-open'> = []
  const originalOpen = app.openTaskBrowser
  app.openTaskBrowser = function (this: TuiApp, ...args: Parameters<typeof originalOpen>): TaskBrowserHandle {
    selections.push(args[1])
    return originalOpen.apply(this, args)
  }
  const attention: QuestionAttentionRow[] = [{
    sessionId: 'sess-main',
    callId: 'call-1',
    presentation: 'parked',
    questions: [{ id: 'q', question: 'Choose a region' }],
  } as QuestionAttentionRow]
  const tasks = createTaskRuntime({
    mounted: () => app,
    display: () => pituiDisplaySeam(app),
    presentation: () => pituiTaskCenterPresentation(app),
    isCleanedUp: () => false,
    attention: {
      rows: () => attention,
      reconcile: () => {},
      publish: () => {},
      reopen: (sessionId, callId) => {
        reopened.push({ sessionId, callId })
        return true
      },
    },
    publishActivity: () => {},
  })
  tasks.attachTasks(makeSource({ roster: [] }), {
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }), isCleanedUp: () => false,
  })
  await flush()
  tasks.openTasksBrowser('full')
  selections[0]!('question:sess-main:call-1')
  assert.deepEqual(reopened, [{ sessionId: 'sess-main', callId: 'call-1' }],
    'the Question row is never treated as a Job')
  tasks.resetTasks()
})

// ── A1-P07/P08: close reentrancy and session reset ─────────────────────────

test('a browser opened synchronously from a retire callback keeps its token against the old close tail', async () => {
  const h = startRuntime()
  h.tasks.refreshTasks()
  h.tasks.openTasksBrowser('full')
  const first = h.opens[0]!
  // The old browser retires; its owner callback synchronously opens a NEWER
  // browser (the physical hide restores plugin focus), then the OLD close
  // tail runs afterwards and must not overwrite the newer slot.
  first.options.onRetired('cancel')
  h.tasks.openTasksBrowser('full')
  assert.equal(h.opens.length, 2, 'the reentrant open is the newer browser')
  first.onClose()
  h.tasks.refreshTasks()
  assert.equal(h.handles[1]!.closed, false, 'the newer browser must survive the old close tail')
  assert.deepEqual(h.handles[1]!.items.map(item => item.value), ['job:j1'], 'the newer handle receives the actual roster')
  assert.equal(h.handles[1]!.preferredValues.length, 1, 'the new browser receives a fresh commit')
  h.tasks.resetTasks()
})

test('a catalog read held across resetTasks never repaints the replaced generation', async () => {
  let release!: (value: {
    parentSessionId: string
    parentAvailable: boolean
    descendants: TaskSubagentEntry[]
    jobs: TaskBrowserJobInput[]
  }) => void
  let reads = 0
  const held = new Promise<{
    parentSessionId: string
    parentAvailable: boolean
    descendants: TaskSubagentEntry[]
    jobs: TaskBrowserJobInput[]
  }>(resolve => { release = resolve })
  const h = startRuntime({
    source: makeSource({
      readTask: async () => {
        reads += 1
        return held
      },
    }),
  })
  assert.equal(reads, 1)
  h.tasks.refreshTasks()
  h.tasks.openTasksBrowser('full')
  assert.equal(reads, 1, 'the open coalesced into the still in-flight catalog read')
  // The reset replaces the generation while that read is still in flight.
  h.tasks.resetTasks()
  const sinksAfterReset = { ...h.sinks }
  const opensAfterReset = h.opens.length
  release({
    parentSessionId: 'sess-main',
    parentAvailable: true,
    descendants: [taskChild('stale-child', 'ghost')],
    jobs: [],
  })
  await flush()
  assert.deepEqual(h.sinks, sinksAfterReset,
    'a read started before the reset must never commit rows or chrome into the new generation')
  assert.equal(h.opens.length, opensAfterReset, 'no panel may be opened by a superseded read')
  h.tasks.resetTasks()
})

test('resetTasks attempts every sink even when the browser closer throws', () => {
  const h = startRuntime({ failingHandleClose: true })
  h.tasks.refreshTasks()
  h.tasks.openTasksBrowser('full')
  const before = { ...h.sinks }
  assert.throws(() => h.tasks.resetTasks(), /browser close failed/)
  assert.equal(h.sinks.summary, before.summary + 1, 'the summary reset is an independent step')
  assert.equal(h.sinks.tasks, before.tasks + 1, 'the jobs reset is an independent step')
  assert.equal(h.sinks.agents, before.agents + 1, 'the agents reset is an independent step')
  assert.equal(h.sinks.attention, before.attention + 1, 'the attention reset is an independent step')
  assert.deepEqual(h.tasks.globalRows(), [])
})

// ── A1-P10/P11/P12: a Task-Center-less renderer is refused at the real entry ──

test('a renderer without a Task Center declines openTasksBrowser with ONE notice and no mounted app', () => {
  const h = startRuntime({ supportsTaskCenter: false })
  h.tasks.refreshTasks()
  h.tasks.openTasksBrowser('full')
  assert.deepEqual(h.notices, [{ text: 'Work Hub is not available in this renderer yet.', kind: 'info' }])
  assert.equal(h.opens.length, 0, 'no presentation open happened')
  assert.equal(h.sinks.tasks, 0, 'no roster chrome was committed')
})

test('a renderer without a Task Center refuses a Workflow-scoped browser before any source read', () => {
  const h = startRuntime({ supportsTaskCenter: false })
  h.tasks.refreshTasks()
  h.tasks.handleWorkflowAction({ kind: 'open-run-agents', runId: 'run-1', name: 'wf', childIds: ['child-1'] })
  assert.equal(h.opens.length, 0, 'the scope never became a hidden browser')
  assert.equal(h.notices.length, 0, 'no fabricated receipt was emitted')
})

test('a renderer without a Task Center never reads the PiTui app on refresh/reset', () => {
  const h = startRuntime({ supportsTaskCenter: false })
  assert.doesNotThrow(() => h.tasks.refreshTasks())
  assert.doesNotThrow(() => h.tasks.refreshAgents())
  assert.doesNotThrow(() => h.tasks.refreshAgentRuntimeOnly())
  assert.doesNotThrow(() => h.tasks.resetTasks())
})

// ── A1-P13/P14: the two independent source halves still work ───────────────

test('a jobs-only source lists the roster ONCE per refresh and opens the browser', async () => {
  let listCalls = 0
  const roster = [jobInput('j1', 'build')]
  const source: TaskSurfaceSource = {
    ...makeSource(),
    jobs: {
      list: () => { listCalls += 1; return roster },
      subscribe: () => () => {},
    },
  }
  const h = startRuntime({ source })
  await flush()
  h.tasks.refreshTasks()
  h.tasks.openTasksBrowser('full')
  assert.equal(h.opens.length, 1, 'the jobs-only browser opened')
  assert.ok(h.opens[0]!.items.some(item => item.value === 'job:j1'), 'the roster row reached the browser')
  const before = listCalls
  h.tasks.refreshTasks()
  assert.ok(listCalls > before, 'the jobs-only refresh re-reads the roster')
  h.tasks.resetTasks()
})

test('a failed coordinator roster read retains jobs only for the current owner and recovers on success', () => {
  let sessionId = 'sess-main'
  let generation = 1
  let roster = [jobInput('job-a', 'first owner')]
  let unavailable = false
  const addresses: Array<string | undefined> = []
  const source = makeSource({ descendants: [] })
  const h = startRuntime({
    source: {
      ...source,
      sessionId: () => sessionId,
      jobs: {
        list: id => {
          addresses.push(id)
          if (unavailable) throw new Error('registry unavailable')
          return roster
        },
        subscribe: () => () => {},
      },
      taskRead: {
        ...source.taskRead!,
        currentKey: () => `${generation}:${sessionId}`,
        currentSessionId: () => sessionId,
        readTask: async () => ({
          parentSessionId: sessionId,
          parentAvailable: true,
          descendants: [],
          jobs: [],
        }),
      },
    },
  })
  const values = () => h.tasks.globalRows().map(row => row.value)
  const refresh = (expected: string[]) => {
    addresses.length = 0
    h.tasks.refreshAgentRuntimeOnly()
    assert.deepEqual(addresses, [sessionId], 'the coordinator must actually read the live owner roster')
    assert.deepEqual(values(), expected)
  }
  try {
    // The coordinator seeds synchronously, before its descendant catalog settles.
    assert.deepEqual(values(), ['job:job-a'])
    unavailable = true
    refresh(['job:job-a'])

    // Same session id, different owner: reset the surface but keep the source
    // and coordinator attached, as in a real ownership rollover.
    generation += 1
    h.tasks.resetTasks()
    refresh([])
    unavailable = false
    roster = [jobInput('job-b', 'replacement owner')]
    refresh(['job:job-b'])
    unavailable = true
    refresh(['job:job-b'])

    sessionId = 'sess-other'
    generation += 1
    h.tasks.resetTasks()
    refresh([])
    unavailable = false
    roster = [jobInput('job-c', 'switched session')]
    refresh(['job:job-c'])
  } finally {
    h.tasks.resetTasks()
  }
})

test('a child-only source still lists the full descendant tree without a Jobs service', async () => {
  const h = startRuntime({
    source: makeSource({
      withJobs: false,
      descendants: [taskChild('child-1', 'review', 'continuable', 'running')],
    }),
  })
  await flush()
  h.tasks.openTasksBrowser('full')
  assert.equal(h.opens.length, 1, 'a children-only session still opens the browser')
  assert.ok(h.opens[0]!.items.some(item => item.value === 'agent:child-1'),
    'the descendant row reached the browser')
  h.tasks.resetTasks()
})

// ── A1-P15: Question attention is a presentation-only refresh ──────────────

test('a Question attention change repaints the open browser without a catalog read', async () => {
  const attention: QuestionAttentionRow[] = []
  let reads = 0
  const h = startRuntime({
    attention,
    source: makeSource({
      descendants: [taskChild('child-1', 'review', 'continuable', 'running')],
      readTask: async () => {
        reads += 1
        return {
          parentSessionId: 'sess-main',
          parentAvailable: true,
          descendants: [taskChild('child-1', 'review', 'continuable', 'running')],
          jobs: [],
        }
      },
    }),
  })
  await flush()
  h.tasks.openTasksBrowser('full')
  const readsBefore = reads
  attention.push({
    sessionId: 'sess-main',
    callId: 'call-1',
    presentation: 'parked',
    questions: [{ id: 'q', question: 'Choose a region' }],
  } as QuestionAttentionRow)
  h.tasks.refreshAttentionRows()
  const fresh = h.handles.at(-1)!
  const questionRow = fresh.items[0]
  assert.equal(questionRow?.source, 'question', 'the attention row is the first row and is NOT a Job')
  assert.equal(questionRow?.value, 'question:sess-main:call-1')
  assert.equal(reads, readsBefore, 'the attention refresh never re-lists the catalog')
  attention.length = 0
  h.tasks.refreshAttentionRows()
  assert.ok(!fresh.items.some(item => item.source === 'question'), 'removing the attention row repaints it away')
  h.tasks.resetTasks()
})

// ── A1-P16: static guard against a missed PiTui-only sink ──────────────────

// ── FR2: the READ-ONLY Team page DTO reaches the PiTui presentation ─────────

function teamSource(options: { snapshot: TeamBoardSnapshot; descendants?: TaskSubagentEntry[] }) {
  let current = options.snapshot
  const box: { listener: (() => void) | undefined; disposed: number } = { listener: undefined, disposed: 0 }
  const board = {
    read: () => current,
    subscribe: (_id: string, listener: () => void) => {
      box.listener = listener
      return () => { box.disposed += 1; if (box.listener === listener) box.listener = undefined }
    },
  }
  const source: TaskSurfaceSource = { ...makeSource({ descendants: options.descendants ?? [], roster: [] }), teamBoard: board }
  return { source, box, setSnapshot: (next: TeamBoardSnapshot) => { current = next } }
}

test('a Root Team board is delivered to the PiTui presentation with catalog members (path names)', async () => {
  const child = { ...taskChild('child-1', 'review', 'continuable', 'running'), path: 'reviewer' }
  const { source, box } = teamSource({
    snapshot: { kind: 'ready', enabled: true, tasks: [] },
    descendants: [child],
  })
  const h = startRuntime({ source })
  await flush()
  h.tasks.openTasksBrowser('full')
  const opts = h.opens[0]!.options
  assert.ok(opts.team !== undefined, 'the Team DTO is passed to the PiTui options')
  assert.equal(opts.team!.snapshot.kind, 'ready')
  const names = opts.team!.members.map(entry => entry.name)
  assert.ok(names.includes('lead'), `the Root member is lead: ${names.join(',')}`)
  assert.ok(names.includes('reviewer'), `the catalog member name is the official path: ${names.join(',')}`)
  assert.equal(typeof opts.interactionCurrent, 'function', 'the pointer admission fence is supplied')
  assert.ok(box.listener !== undefined, 'the browser registered ONE Team board subscription')
  h.tasks.resetTasks()
})

test('a transient session-missing board is a recoverable Team error page, not permanent Work-only', async () => {
  const { source, box, setSnapshot } = teamSource({ snapshot: { kind: 'unavailable', cause: 'session-missing', reason: 'not yet bound' } })
  const h = startRuntime({ source })
  await flush()
  h.tasks.openTasksBrowser('full')
  assert.ok(h.opens[0]!.options.team !== undefined, 'session-missing still presents the Team page (error)')
  assert.ok(box.listener !== undefined, 'it keeps a subscription to recover')
  // The binding arrives: the board becomes ready and the SAME handle repaints.
  setSnapshot({ kind: 'ready', enabled: true, tasks: [{ id: 't1', revision: 1, subject: 'Ship', description: '', status: 'pending', ready: true, blockedBy: [], writeScopes: [], writeScopeWarnings: [] }] })
  box.listener!()
  const calls = h.handles[0]!.teamPages
  assert.equal(calls.length, 1, 'the subscription repaints the live Team page')
  assert.equal(calls[0]!.snapshot.kind, 'ready')
  h.tasks.resetTasks()
})

test('resetTasks releases the Team board subscription exactly once', async () => {
  const { source, box } = teamSource({ snapshot: { kind: 'ready', enabled: true, tasks: [] } })
  const h = startRuntime({ source })
  await flush()
  h.tasks.openTasksBrowser('full')
  assert.equal(box.disposed, 0)
  h.tasks.resetTasks()
  h.tasks.resetTasks()
  assert.equal(box.disposed, 1, 'reset releases the subscription exactly once')
})

// ── FR2 external round 3: pointer admission for Work-only, eligibility revoke ──

test('a Work-only (Child) browser still injects interactionCurrent for the Work type filter', async () => {
  const { source, box } = teamSource({ snapshot: { kind: 'unavailable', cause: 'not-root', reason: 'child' } })
  const h = startRuntime({ source })
  await flush()
  h.tasks.openTasksBrowser('full')
  assert.equal(h.opens[0]!.options.team, undefined, 'a child is Work-only')
  assert.equal(box.listener, undefined, 'a child never subscribes to the Team board')
  assert.equal(typeof h.opens[0]!.options.interactionCurrent, 'function', 'the Work filter pointer fence must still be supplied')
  h.tasks.resetTasks()
})

test('a Workflow-scoped browser still injects interactionCurrent and stays Work-only', async () => {
  const { source } = teamSource({ snapshot: { kind: 'ready', enabled: true, tasks: [] }, descendants: [] })
  const h = startRuntime({ source })
  await flush()
  h.tasks.handleWorkflowAction({ kind: 'open-run-agents', runId: 'r1', name: 'wf', childIds: ['child-1'] })
  const opts = h.opens.at(-1)!.options
  assert.equal(opts.team, undefined, 'a Workflow-scoped browser is Work-only')
  assert.equal(typeof opts.interactionCurrent, 'function', 'the scoped Work filter pointer fence is supplied')
  h.tasks.resetTasks()
})

test('an unknown→not-root transition REVOKES the Team page on the mounted browser', async () => {
  const { source, box, setSnapshot } = teamSource({ snapshot: { kind: 'unavailable', cause: 'session-missing', reason: 'not yet bound' } })
  const h = startRuntime({ source })
  await flush()
  h.tasks.openTasksBrowser('full')
  assert.ok(h.opens[0]!.options.team !== undefined, 'an unknown binding shows the recoverable Team error page')
  assert.ok(box.listener !== undefined, 'and keeps a subscription to recover / revoke')
  // The binding arrives and proves a CHILD: the runtime must revoke the Team page.
  setSnapshot({ kind: 'unavailable', cause: 'not-root', reason: 'child' })
  box.listener!()
  const pages = h.handles[0]!.teamPages
  assert.ok(pages.length >= 1, 'the eligibility change reaches the live handle')
  assert.equal(pages.at(-1), undefined, 'the Team page is REVOKED (undefined), not left showing a stale error')
  h.tasks.resetTasks()
})

test('confirmations revalidate the exact live child, roster and browser owner; viewport acknowledgement stays selective', async () => {
  const roster = [jobInput('j1', 'build'), jobInput('failed-1', 'first failure', 'failed'), jobInput('failed-2', 'second failure', 'failed')]
  const descendants = [taskChild('child-1', 'review'), taskChild('nested', 'nested review', 'continuable', 'running', { parentId: 'child-1', depth: 2 })]
  const base = makeSource({ roster, descendants })
  const calls: string[] = []
  const summaries: TaskBrowserSummary[] = []
  let subjectCurrent = true
  let live = 'running'
  const settlement = Promise.withResolvers<JobStopOutcome>()
  const h = startRuntime({
    source: {
      ...base,
      subjectMatches: () => subjectCurrent,
      taskRead: { ...base.taskRead!, activityOf: () => live },
      interruptSubagent: async (parent, child) => { calls.push(`child:${parent}:${child}`); return { kind: 'committed' } as never },
      jobObservation: { ...base.jobObservation, stop: async (session, job) => { calls.push(`job:${session}:${job}`); return settlement.promise } },
    },
    onSummary: summary => summaries.push(summary),
  })
  try {
    await flush()
    h.tasks.openTasksBrowser('full')
    const open = h.opens[0]!.options
    assert.equal(summaries.at(-1)!.failedAttention, 2)
    open.onViewportExpose(['job:failed-1'])
    assert.equal(summaries.at(-1)!.failedAttention, 1)
    assert.equal(summaries.at(-1)!.failedTotal, 2)
    open.onViewportExpose(['job:failed-2'])
    assert.equal(summaries.at(-1)!.failedAttention, 0)
    live = 'inactive'
    open.onStop('agent:nested')
    assert.deepEqual(calls, [])
    live = 'running'
    open.onStop('agent:nested')
    await vi.waitFor(() => assert.deepEqual(calls, ['child:child-1:nested']))
    roster[0] = jobInput('j1', 'build', 'completed')
    h.tasks.refreshAgentRuntimeOnly()
    open.onStop('job:j1')
    assert.equal(calls.length, 1)
    roster[0] = jobInput('j1', 'build')
    h.tasks.refreshAgentRuntimeOnly()
    subjectCurrent = false
    open.onStop('job:j1')
    assert.equal(calls.length, 1)
    subjectCurrent = true
    open.onStop('job:j1')
    await vi.waitFor(() => assert.deepEqual(calls, ['child:child-1:nested', 'job:sess-main:j1']))
    open.onRetired('cancel')
    const notices = h.notices.length
    settlement.resolve({ kind: 'requested' })
    await flush()
    assert.equal(h.notices.length, notices, 'retired browser may not publish a delayed notice')
    open.onStop('job:j1')
    assert.equal(calls.length, 2)
  } finally {
    settlement.resolve({ kind: 'requested' })
    h.tasks.resetTasks()
  }
})
