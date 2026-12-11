/**
 * B3-A2: the REAL Task Runtime → TSP Work Hub → read-only Reader composition.
 *
 * This suite closes the source → decision → sink chain the Reader must not
 * bypass: the production `createTaskRuntime` projects the current Task rows
 * through the production `TaskCenterPresentationPort`, the production
 * `TspWorkHub` resolves the CURRENT row, and `mountTspRenderer` opens the ONE
 * temporary Screen whose document is read back from the SDK wire.
 *
 * STANDS-IN: the tty is the scripted pane and the Host task source is a fixture
 * (the same narrow `TaskSurfaceSource` the Task Runtime tests use) — never a
 * re-implemented runtime. A3 makes the REAL TSP display seam the capability
 * truth: a pane that negotiated `picker` + the Reader's `col`/`row`/`text` and
 * `scroll` admits the production `/tasks` entry, and a pane missing any of them
 * is refused before the browser is mounted.
 *
 * @module @xmoon76/dsh-pi-tui/tern-tsp-work-reader-composition.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { connect } from '@stencil-hq/tern'
import { mountTspRenderer, type TspRenderer } from '../../src/tui/tsp/session.ts'
import { createTaskRuntime } from '../../src/app/surface/task-runtime.ts'
import type { TaskSurfaceSource } from '../../src/app/surface/task-runtime.ts'
import type { TaskBrowserJobInput } from '../../src/domain/task/browser.ts'
import type { TaskSubagentEntry } from '../../src/runtime/task-read-port.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { registerTasksCommand } from '../../src/tui/commands/tasks.ts'
import { emptyStatusSnapshot, type StatusSnapshot } from '../../src/domain/status/types.ts'
import type { QuestionAttentionRow } from '../../src/app/surface/question-controller.ts'
import { questionTaskRowValue } from '../../src/app/surface/task-attention.ts'
import { installTspPane, type TspPane } from '../support/tsp-terminal-fixture.ts'
import { waitUntil } from '../support/tsp-runner-harness.ts'
import {
  pickerNode,
  pickerProps,
  sendPickerAction,
  surfaceNodes,
  surfaceScrollOps,
  surfaceTexts,
} from '../support/tsp-picker-wire.ts'

const HUB = 'work-hub-'

/** Mouse PR4: the first-party Tasks segment's protocol action string. */
const TASKS_ACTION = 'dsh.footer.tasks.open'

interface Composition {
  readonly pane: TspPane
  renderer: TspRenderer
  tasks: ReturnType<typeof createTaskRuntime>
  readonly selects: string[]
  readonly stops: string[]
  /** Replace the Host's Job roster and re-read it through the REAL runtime. */
  setJobs(jobs: readonly TaskBrowserJobInput[]): void
  /** Replace the controller's detached Question attention rows. */
  setAttention(rows: readonly QuestionAttentionRow[]): void
  /** Mouse PR4: how many times the REAL registered `/tasks` handler ran. */
  readonly entryCalls: readonly number[]
  /** Mouse PR4: the registered handler's OWN Session admissions. */
  readonly openAdmissions: readonly number[]
  /** Mouse PR4: commit one status snapshot through the renderer's OWN display
   *  completion point (the same one the surface runtime calls). */
  commitStatus(snapshot: StatusSnapshot): void
  /** Mouse PR4: the visible Tasks badge carrying the click action, if any. */
  tasksActionId(): string | undefined
  readerId(): string | undefined
  /** The `scroll` targets one surface received, in order. */
  scrollOps(sf: string): string[]
  dispose(): Promise<void>
}

const JOBS: TaskBrowserJobInput[] = [
  { id: 'job-1', kind: 'bash', label: 'integration build', status: 'running', startedAt: 1_000 },
  { id: 'job-2', kind: 'pwsh', label: 'windows smoke', status: 'failed', startedAt: 2_000, finishedAt: 5_000, detail: 'exit code 1' },
]

const DESCENDANTS: TaskSubagentEntry[] = [
  {
    kind: 'child',
    id: 'child-1',
    label: 'integration review',
    mode: 'continuable',
    activity: 'running',
    hasChildren: false,
    parentId: '',
    depth: 1,
  },
]

/**
 * A catalog-v2 EXTERNAL leaf: the durable classification lives in the child
 * entry's own `mode`, never in a separate row kind.
 */
const EXTERNAL: TaskSubagentEntry[] = [
  {
    kind: 'child',
    id: 'external-1',
    label: 'remote review',
    mode: 'external',
    activity: 'inactive',
    hasChildren: false,
    parentId: '',
    depth: 1,
  },
]

async function compose(
  t: { after(fn: () => unknown): void },
  descendants: readonly TaskSubagentEntry[],
  attentionRows: readonly QuestionAttentionRow[] = [],
  options: {
    readonly pane?: Parameters<typeof installTspPane>[0]
    /** Mouse PR4: leave the Hub closed so a case can open it by a real click. */
    readonly openHub?: boolean
  } = {},
): Promise<Composition> {
  const pane = installTspPane(options.pane ?? { sessionBrowser: true, workDetails: true })
  const session = await connect({ timeout: 500, exitHooks: false })
  assert.ok(session, 'the scripted pane must connect through the shipped SDK')
  let disposed = false
  t.after(() => { if (!disposed) pane.restore() })

  const selects: string[] = []
  const stops: string[] = []
  const entryCalls: number[] = []
  const openAdmissions: number[] = []
  let statusSnapshot: StatusSnapshot = emptyStatusSnapshot()
  const fatals: unknown[] = []
  const jobRoster: { jobs: readonly TaskBrowserJobInput[] } = { jobs: JOBS }
  const attention: { rows: readonly QuestionAttentionRow[] } = { rows: attentionRows }
  const subject = {}
  const composition: Composition = {
    pane,
    renderer: undefined as unknown as TspRenderer,
    tasks: undefined as unknown as ReturnType<typeof createTaskRuntime>,
    selects,
    stops,
    entryCalls,
    openAdmissions,
    commitStatus(snapshot) {
      statusSnapshot = snapshot
      composition.renderer.display.commitDisplaySubject({} as never, {}, undefined)
    },
    tasksActionId: () => {
      const node = surfaceNodes(pane, 's1').find(candidate => candidate.k === 'seg'
        && (candidate.p['actions'] as { readonly click?: unknown } | undefined)?.click === TASKS_ACTION)
      return node?.id
    },
    setJobs(jobs) {
      jobRoster.jobs = jobs
    },
    setAttention(rows) {
      attention.rows = rows
    },
    readerId: () => [...pane.openSurfaces()].reverse().find(entry => entry.mode === 'screen')?.id,
    scrollOps: sf => surfaceScrollOps(pane, sf).map(entry => entry.to),
    dispose: async () => {
      try {
        composition.tasks.resetTasks()
        await composition.renderer.dispose()
      } finally {
        disposed = true
        pane.restore()
      }
    },
  }
  const renderer = mountTspRenderer(session, { copyVisual: async () => false,
    requestExit() {},
    onFatal: (error) => { fatals.push(error) },
  })
  t.after(async () => { if (!disposed) await composition.dispose() })
  // Mouse PR4: the status reader is bound FIRST so the display completion
  // point has a snapshot to sample; nothing paints until a case commits one.
  renderer.bindStatusReader({ snapshot: () => statusSnapshot })
  // Mouse PR4: the REAL registered `/tasks` handler — the SAME body the typed
  // line and the `/subagents` alias run. Its business opener is the REAL
  // Task Runtime below, so a click reaches the production Hub.
  const registeredTasks = registerTasksCommand({
    runner: {
      requireLiveSessionScope: async () => {
        openAdmissions.push(1)
        return {} as never
      },
      openTasksBrowser: () => { composition.tasks.openTasksBrowser('full') },
    },
    registerTuiCommand: () => {},
  })
  renderer.bindInput({
    exit() {},
    cancel() {},
    submit: () => { throw new Error('the Reader path must never reach the composer') },
    steer() {},
    pasteMedia: () => {},
    pastedPath: () => {},
    admitPastedPathDelivery: () => true, shouldRememberInput: () => true,
    noteUserInput() {},
    listContinuedQuestions: () => [],
    reopenContinuedQuestion: () => false,
    openModelPicker() {}, openModelQuick() {}, openSessionBrowser() {}, sessionBrowserAvailable: () => true,
    openTasksBrowserUi: () => {
      entryCalls.push(1)
      void registeredTasks().catch(error => { fatals.push(error) })
    },
    tasksBrowserUiAvailable: () => true,
  })
  composition.renderer = renderer

  const source: TaskSurfaceSource = {
    sessionId: () => 'sess-main',
    captureSubject: () => subject as never,
    subjectMatches: candidate => candidate === subject,
    enterView: async childId => { selects.push('agent:' + childId) },
    interruptSubagent: async () => ({ kind: 'committed' } as never),
    rowSelectionDisposition: (row, jobDetail) => {
      selects.push(row?.kind ?? 'unknown')
      return jobDetail
    },
    subagentJobTranscriptId: () => undefined,
    subagentJobViewHint: status => status,
    jobObservation: {
      open: () => () => {},
      stop: async (value: string) => {
        stops.push(value)
        return { kind: 'requested' } as never
      },
    },
    jobs: { list: () => jobRoster.jobs, subscribe: () => () => {} },
    taskRead: {
      currentKey: () => 'g1:sess-main',
      currentSessionId: () => 'sess-main',
      readTask: async () => ({ parentSessionId: 'sess-main', parentAvailable: true, descendants, jobs: jobRoster.jobs }),
      activityOf: () => 'running',
    },
  }
  const tasks = createTaskRuntime({
    mounted: () => { throw new Error('the TSP branch must never read a mounted PiTui app') },
    // The PRODUCTION seam: the renderer's own `supportsTaskCenter` is the ONE
    // reachability truth, so `/tasks` is admitted exactly when this pane
    // negotiated the Hub + Reader capability.
    display: () => renderer.display,
    // The PRODUCTION sink: the surface wrapper over the internal Work Hub.
    presentation: () => renderer.taskPresentation,
    isCleanedUp: () => false,
    // The REAL attention projection (`fullQuestionRows`) is what turns these
    // rows into panel items; the Reader consumes the projected row only.
    attention: { rows: () => attention.rows, reconcile: () => {}, publish: () => {}, reopen: (sessionId, callId) => { selects.push(questionTaskRowValue(sessionId, callId)); return false } },
    publishActivity: () => {},
  })
  composition.tasks = tasks
  tasks.attachTasks(source, { diag: createDiag({ filePath: undefined, stderrLevel: 'off' }), isCleanedUp: () => false })
  if (options.openHub !== false) tasks.openTasksBrowser('full')
  if (options.openHub === false) {
    // Mouse PR4: the Hub stays closed so the case can open it through the REAL
    // status-segment click; the entry itself is still the production one.
  } else if (renderer.display.supportsTaskCenter) {
    await waitUntil('the real Task Runtime rows reach the Work Hub', () => pickerNode(pane, HUB) !== undefined)
  } else {
    // Only the REFUSAL branch needs a wait, and the thing to wait for is the
    // refusal text ITSELF — the production entry emits it with a synchronous
    // `notify()` (`src/app/surface/task-runtime.ts`), but the text reaches the
    // pane when the SDK flushes that View. Waiting for the exact text binds the
    // observation to the refusal, so this adds no unrelated notice on the
    // supported path and cannot be satisfied by another frame.
    await waitUntil('the refusal notice to reach the pane', () =>
      pane.output.text().includes('Work Hub is not available in this renderer yet.'))
  }
  // The browser's own `onSelect` is the BUSINESS router; the Reader must never use it.
  const presentation = renderer.taskPresentation
  assert.ok(typeof presentation.openBrowser === 'function')
  return composition
}

/** The Hub's projected item ids from the CURRENT wire frame. */
function hubItemIds(composition: Composition): string[] {
  const items = (pickerProps(composition.pane, HUB).items ?? []) as Array<{ readonly id: string }>
  return items.map(item => item.id)
}

/**
 * Wait for the Hub's OWN published readiness (`PickerProps.state === 'ready'`,
 * the presenter's projection of the read `TspWorkHub` owns) and, when given, for
 * a target row id to be PRESENT in that ready frame.
 *
 * Mounting the layer is not loading: `src/tui/tsp/work-hub.ts` paints `state:
 * 'loading'` with an EMPTY `items` array until the Task Runtime read commits, so
 * an `items` assertion taken on the mount frame is meaningless. A refusal
 * (`error`) is not a pass either, and the timeout prints the last frame so the
 * two are distinguishable.
 */
async function waitForHub(
  composition: Composition,
  label: string,
  rowId?: string,
): Promise<void> {
  const isReady = (): boolean => {
    const props = pickerProps(composition.pane, HUB)
    if (props.state !== 'ready') return false
    if (rowId === undefined) return true
    return hubItemIds(composition).includes(rowId)
  }
  try {
    if (rowId === undefined) {
      await waitUntil(`the Hub read to settle ready (${label})`, isReady)
    } else {
      await waitUntil(`the row ${rowId} to be painted in the ready Hub (${label})`, isReady)
    }
  } catch (error) {
    const props = pickerProps(composition.pane, HUB)
    throw new Error(`${(error as Error).message}; last Hub frame: ${JSON.stringify({
      state: props.state,
      items: hubItemIds(composition),
      message: props.message,
    })}`)
  }
}

/** Select one real projected row in the Hub. */
async function selectRow(composition: Composition, value: string): Promise<void> {
  composition.pane.event({
    ev: 'select',
    sf: 's1',
    id: pickerNode(composition.pane, HUB)!.id,
    item: value,
  })
  await waitUntil(`the row ${value} is selected`, () => pickerProps(composition.pane, HUB).selected === value)
}

/** Enter the Reader for the current row. */
async function enterReader(composition: Composition): Promise<string> {
  composition.pane.key('\r')
  await waitUntil('the Reader document is mounted', () => {
    const id = composition.readerId()
    return id !== undefined && surfaceNodes(composition.pane, id).length > 0
  })
  return composition.readerId()!
}

test('a pane WITHOUT the negotiated Hub+Reader capability refuses the production /tasks entry', async (t) => {
  // The REAL TSP display seam is installed in the Task Runtime, so this is the
  // production reachability truth (not a stub): the default HELLO advertises
  // neither `picker` nor the Reader's kinds/feature, so `/tasks` must stay
  // explicit-unavailable, mount no browser and acquire no Screen. The
  // `mounted()` callback throws for any PiTui read, which never happens here.
  const composition = await compose({ after: t.onTestFinished }, DESCENDANTS, [], { pane: {} })
  assert.equal(composition.renderer.display.supportsTaskCenter, false,
    'an unnegotiated pane declares no Task Center')
  const hubKeys = composition.pane.frames().flatMap(frame => frame.ops)
    .filter(op => op[0] === 'add')
    .map(op => String((op[4] as unknown as { p?: { key?: string } }).p?.key ?? ''))
    .filter(key => key.startsWith(HUB))
  assert.deepEqual(hubKeys, [], 'the refused /tasks entry mounted NO Work Hub')
  assert.equal(composition.pane.openSurfaces().filter(entry => entry.mode === 'screen').length, 0,
    'no Reader can be reached without the Work Hub')
  // The refusal is expressed to the user, never a silent no-op.
  assert.ok(composition.pane.output.text().includes('Work Hub is not available in this renderer yet.'),
    'the refused entry states itself once')
})

test('a pane without the Reader kinds refuses the production entry even with the Picker', async (t) => {
  // `picker`/`row` present but `text` is missing: the Hub would mount a Reader
  // it cannot read, so /tasks stays refused (both halves of the one capability).
  const composition = await compose({ after: t.onTestFinished }, DESCENDANTS, [], {
    pane: { kinds: ['col', 'card', 'section', 'md', 'code', 'badge', 'tool', 'picker', 'row'], features: ['flow', 'styles', 'scroll'] },
  })
  assert.equal(composition.renderer.display.supportsTaskCenter, false,
    'a half-capable pane declares no Task Center')
  assert.equal(composition.pane.openSurfaces().filter(entry => entry.mode === 'screen').length, 0)
  assert.ok(pickerNode(composition.pane, HUB) === undefined, 'no Hub is mounted on a half-capable pane')
})

test('a real Job row reaches the temporary Reader with its own facts and no business selection', async (t) => {
  const composition = await compose({ after: t.onTestFinished }, DESCENDANTS)
  // The Task Runtime read commits into the Hub; its READY frame is the only one
  // whose roster means anything (the loading frame carries an empty list).
  await waitForHub(composition, 'the real active Job reaches the Hub', 'job:job-1')
  // The failed Job is retained history under PR3: reveal it through the SAME
  // native disclosure the user gets, then select its real row.
  sendPickerAction(composition.pane, 'jobs-history', HUB)
  await waitForHub(composition, 'a real retained Job row reaches the Reader', 'job:job-2')
  const ids = hubItemIds(composition)
  assert.ok(ids.includes('job:job-2'), `the real projected Job row is present: ${ids.join(',')}`)
  await selectRow(composition, 'job:job-2')
  const reader = await enterReader(composition)

  const content = surfaceTexts(composition.pane, reader)
  assert.equal(content[0], '← Work')
  assert.ok(content.some(line => line.includes('windows smoke')),
    `the Job label is the real projected label: ${content.join(' | ')}`)
  assert.ok(content.includes('Job · failed'), 'the real Job status is stated')
  assert.ok(content.includes('Stable ID job:job-2'), 'the durable Job id is the identity')
  assert.ok(content.includes('Type      pwsh'), 'the real Job kind is projected as a fact')
  assert.ok(content.includes('exit code 1'), 'the real Job detail is projected')
  assert.ok(content.includes('Started   1970-01-01T00:00:02.000Z'), 'the real start time is UTC ISO 8601')
  assert.ok(content.includes('Finished  1970-01-01T00:00:05.000Z'), 'the real finish time is UTC ISO 8601')
  assert.deepEqual(composition.scrollOps(reader), ['start'], 'the reading starts once at the top')
  assert.equal(composition.renderer.display.supportsTaskCenter, true,
    'a fully negotiated pane keeps the production Task Center capability')

  // Back returns to the SAME real Hub with the same row.
  composition.pane.key('\u001b')
  await waitUntil('the Reader closed', () => composition.pane.closedSurfaceIds().includes(reader))
  assert.equal(pickerProps(composition.pane, HUB).selected, 'job:job-2')
  assert.deepEqual(composition.stops, [], 'reading a Job never stops it')
  assert.deepEqual(composition.selects, [], 'reading a Job never calls the business selection router')
})

test('a real continuable Subagent row is read as a subagent fact set, not as a Job', async (t) => {
  const composition = await compose({ after: t.onTestFinished }, DESCENDANTS)
  await waitForHub(composition, 'a continuable Subagent row', 'agent:child-1')
  await selectRow(composition, 'agent:child-1')
  const reader = await enterReader(composition)
  const content = surfaceTexts(composition.pane, reader)
  assert.ok(content.includes('Subagent · running'), 'the classification is the row kind')
  assert.ok(content.includes('Stable ID agent:child-1'))
  assert.ok(content.includes('Mode      continuable'), 'the durable mode is stated')
  assert.ok(content.includes('Depth     1'))
  assert.ok(!content.some(line => line.startsWith('Type      bash')), 'no Job kind is borrowed')
  assert.deepEqual(composition.stops, [], 'reading a subagent never interrupts it')
  assert.deepEqual(composition.selects, [], 'reading a subagent never calls the business selection router')
  composition.pane.key('\u001b')
  await waitUntil('the Reader closed', () => composition.pane.closedSurfaceIds().includes(reader))
})

test('a real external leaf is read truthfully and offers no local viewer authority', async (t) => {
  const composition = await compose({ after: t.onTestFinished }, [...DESCENDANTS, ...EXTERNAL])
  await waitForHub(composition, 'an external leaf', 'agent:external-1')
  const ids = hubItemIds(composition)
  const externalId = ids.find(id => id.includes('external-1'))
  assert.ok(externalId !== undefined, `the external leaf is a projected row: ${ids.join(',')}`)
  await selectRow(composition, externalId)
  const reader = await enterReader(composition)
  const content = surfaceTexts(composition.pane, reader)
  assert.ok(content.includes('External'), 'the external classification is stated')
  assert.ok(content.includes('Mode      external'), 'the durable external mode is a fact')
  assert.ok(!content.some(line => line.startsWith('Access')), 'no local access is invented')
  assert.ok(!JSON.stringify(surfaceNodes(composition.pane, reader)).includes('interactive-direct-child'),
    'the external row never claims a local child Session')
  composition.pane.key('\u001b')
  await waitUntil('the Reader closed', () => composition.pane.closedSurfaceIds().includes(reader))
})

test('a real parked Question row is read as human attention and offers no answer control', async (t) => {
  const composition = await compose({ after: t.onTestFinished }, DESCENDANTS, [
    {
      sessionId: 'sess-main',
      callId: 'call-1',
      presentation: 'parked',
      questions: [{ id: 'q1', header: 'Choose a deployment region', question: 'Which region should ship?' }],
    },
  ])
  // The Question identity is KNOWN (session `sess-main`, call `call-1`) and the
  // production builder owns its row value, so the gate names the exact row a
  // second Question could never satisfy.
  const questionId = questionTaskRowValue('sess-main', 'call-1')
  await waitForHub(composition, 'the parked Question row', questionId)
  await selectRow(composition, questionId)
  const reader = await enterReader(composition)
  const content = surfaceTexts(composition.pane, reader)
  assert.ok(content.includes('Question · awaiting answer'), 'the row is classified as human attention')
  assert.ok(content.some(line => line.startsWith('Stable ID question:')), 'the row identity is the authority value')
  const wire = JSON.stringify(surfaceNodes(composition.pane, reader))
  for (const control of ['Answer', 'Respond', 'Skip', 'Awaiting input']) {
    assert.ok(!wire.includes(`"${control}"`), `the Reader paints no ${control} control`)
  }
  assert.deepEqual(composition.stops, [], 'reading a Question never stops it')
  assert.deepEqual(composition.selects, [], 'reading a Question never reopens the controller')
  composition.pane.key('\u001b')
  await waitUntil('the Reader closed', () => composition.pane.closedSurfaceIds().includes(reader))
})

test('a real background Job update repaints the open Reader without a new reading', async (t) => {
  const composition = await compose({ after: t.onTestFinished }, DESCENDANTS)
  await waitForHub(composition, 'the first reading of a background Job', 'job:job-1')
  // Keep the terminal history expanded so the background status change keeps
  // the row in the visible projection while the Reader is open.
  sendPickerAction(composition.pane, 'jobs-history', HUB)
  await waitForHub(composition, 'the retained history is expanded', 'job:job-2')
  await selectRow(composition, 'job:job-1')
  const reader = await enterReader(composition)
  assert.ok(surfaceTexts(composition.pane, reader).includes('Job · running'))
  const openedScreens = composition.pane.openSurfaces().filter(entry => entry.mode === 'screen').length

  composition.setJobs([
    { id: 'job-1', kind: 'bash', label: 'integration build', status: 'failed', startedAt: 1_000, finishedAt: 9_000, detail: 'exit code 2' },
    JOBS[1]!,
  ])
  composition.tasks.openTasksBrowser('full')
  await waitUntil('the reader repaints the real status change', () =>
    surfaceTexts(composition.pane, reader).includes('Job · failed'))

  const content = surfaceTexts(composition.pane, reader)
  assert.ok(content.includes('exit code 2'), 'the new real detail is projected')
  assert.ok(content.includes('Finished  1970-01-01T00:00:09.000Z'), 'the real finish time reaches the Reader')
  assert.deepEqual(composition.scrollOps(reader), ['start'], 'the repaint never resets the reading anchor')
  assert.equal(composition.pane.openSurfaces().filter(entry => entry.mode === 'screen').length, openedScreens,
    'no second Screen was acquired for the update')
  assert.deepEqual(composition.stops, [], 'a failed Job is never stopped by rendering it')
})

// ── Mouse PR4: the Tasks status segment reaches the SAME business entry ──────

/** The status snapshot whose real Task facts paint the attention badge. */
function runningTasksSnapshot(): StatusSnapshot {
  const base = emptyStatusSnapshot()
  return {
    ...base,
    activity: {
      ...base.activity,
      taskCount: 2,
      taskTotalCount: 3,
      childAgentCount: 0,
      childAgentTotalCount: 0,
    },
  } as unknown as StatusSnapshot
}

/** Fire one real wire action event at the base surface. */
function sendAction(composition: Composition, id: string, act: string = TASKS_ACTION): void {
  composition.pane.event({ ev: 'action', sf: 's1', id, act })
}

test('Mouse PR4 L6: a click on the visible Tasks badge runs the registered /tasks handler and opens the real Work Hub', async (t) => {
  const composition = await compose({ after: t.onTestFinished }, DESCENDANTS, [], {
    pane: { sessionBrowser: true, workDetails: true },
    openHub: false,
  })
  composition.commitStatus(runningTasksSnapshot())
  await waitUntil('the badge paints its click action', () => composition.tasksActionId() !== undefined)
  const badge = composition.tasksActionId()!

  sendAction(composition, badge)
  await waitForHub(composition, 'the real click opened the Hub', 'job:job-1')
  assert.equal(composition.entryCalls.length, 1, 'the UI entry ran exactly once')
  assert.equal(composition.openAdmissions.length, 1, 'the registered handler ran its Session admission exactly once')
  assert.deepEqual(hubItemIds(composition).filter(id => id.startsWith('job:')), ['job:job-1'],
    'the default Hub view folds the retained failed Job')
  sendPickerAction(composition.pane, 'jobs-history', HUB)
  await waitForHub(composition, 'the disclosure reveals the retained Job', 'job:job-2')
  assert.deepEqual(hubItemIds(composition).filter(id => id.startsWith('job:')), ['job:job-1', 'job:job-2'],
    'the SAME Task Runtime roster is revealed by the native disclosure — no second source')

  // While the Hub owns the seat the background badge must stay inert: a second
  // action on the committed id is dropped, never a nested browser open.
  sendAction(composition, badge)
  composition.pane.key('w')
  await waitUntil('the later Hub query crossed the same input loop', () => pickerProps(composition.pane, HUB).query === 'w')
  assert.equal(composition.entryCalls.length, 1, 'an occupied presenter seat refuses the background click')
})

test('a Workflow scoped browse action opens the real TaskRuntime Hub with the current exact childIds', async (t) => {
  const descendants: TaskSubagentEntry[] = [
    { kind: 'child', id: 'child-1', label: 'prepare-1', mode: 'one-shot', activity: 'running', hasChildren: false, parentId: '', depth: 1 },
    { kind: 'child', id: 'child-2', label: 'prepare-2', mode: 'one-shot', activity: 'running', hasChildren: false, parentId: '', depth: 1 },
    { kind: 'child', id: 'other', label: 'not-in-phase', mode: 'one-shot', activity: 'running', hasChildren: false, parentId: '', depth: 1 },
  ]
  const action = {
    kind: 'open-phase-agents',
    runId: 'run-1',
    name: 'deploy',
    phaseLabel: 'Prepare',
    childIds: ['child-1', 'child-2'],
  } as const
  const composition = await compose({ after: t.onTestFinished }, descendants, [], {
    pane: { sessionBrowser: true, workDetails: true },
    openHub: false,
  })
  composition.tasks.handleWorkflowAction(action)
  await waitForHub(composition, 'the scoped Workflow Hub', 'agent:child-1')
  const ids = hubItemIds(composition)
  assert.deepEqual(ids.filter(id => id.startsWith('agent:')), ['agent:child-1', 'agent:child-2'],
    'the exact childIds scope excludes unrelated agents')
  await selectRow(composition, 'agent:child-1')
  const reader = await enterReader(composition)
  assert.equal(surfaceTexts(composition.pane, reader)[0], '← Work')
  assert.equal(composition.stops.length, 0, 'the read-only scope never offers or runs a Stop')
  assert.equal(composition.selects.length, 0, 'the Reader did not reach the business selection router')
})

test('Mouse PR4 L6: the open Reader keeps the background Tasks badge inert', async (t) => {
  const composition = await compose({ after: t.onTestFinished }, DESCENDANTS, [], {
    pane: { sessionBrowser: true, workDetails: true },
    openHub: false,
  })
  composition.commitStatus(runningTasksSnapshot())
  await waitUntil('the badge paints its click action', () => composition.tasksActionId() !== undefined)
  const badge = composition.tasksActionId()!
  sendAction(composition, badge)
  await waitForHub(composition, 'the Hub after the real click', 'job:job-1')
  await selectRow(composition, 'job:job-1')
  const reader = await enterReader(composition)

  sendAction(composition, badge)
  composition.pane.key('\u001b[6~')
  await waitUntil('the later Reader scroll crossed the same input loop', () => composition.scrollOps(reader).includes('page-down'))
  assert.equal(composition.entryCalls.length, 1, 'the Reader seat refuses the background status action')
  assert.equal(composition.pane.openSurfaces().filter(entry => entry.mode === 'screen').length, 1,
    'no second Screen was acquired')
})
