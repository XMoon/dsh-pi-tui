/**
 * Fullscreen pointer route: the mounted `TuiApp` + `VirtualTerminal`
 * SGR mouse path through the REAL Task Center overlay and `SessionHubOverlay`.
 * Proves a press→repaint→release sequence still commits the pressed Team task
 * (the last-painted gesture identity survives the press-triggered repaint), and
 * the exits close through the painted `Esc close` spans.
 *
 * @module @xmoon76/dsh-pi-tui/task-center-pointer.vitest
 */

import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { waitForFrame } from '../support/frame-wait.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { createTaskRuntime, type TaskSurfaceSource } from '../../src/app/surface/task-runtime.ts'
import { pituiTaskCenterPresentation } from '../../src/app/surface/task-presentation-pitui.ts'
import { pituiDisplaySeam } from '../../src/app/surface/display-seam-pitui.ts'
import type { TaskSubagentEntry } from '../../src/runtime/task-read-port.ts'
import type { TaskBrowserJobInput } from '../../src/domain/task/browser.ts'
import type { JobObservedSnapshot } from '../../src/runtime/job-observation-port.ts'
import type { SessionSubject } from '../../src/app/session/subject.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeStartedApps() })

function waitFrame(vt: VirtualTerminal, predicate: (frame: string) => boolean, reason: string): Promise<void> {
  return waitForFrame(() => vt.getViewport().join('\n'), predicate, () => vt.waitForRender(), reason)
}

function taskSource(
  subject: SessionSubject,
  descendants: readonly TaskSubagentEntry[] = [],
): TaskSurfaceSource {
  return {
    sessionId: () => 'sess-main',
    captureSubject: () => subject,
    subjectMatches: candidate => candidate === subject,
    enterView: async () => {},
    interruptSubagent: async () => ({ kind: 'committed' } as never),
    rowSelectionDisposition: (_row, jobDetail) => jobDetail,
    subagentJobTranscriptId: () => undefined,
    subagentJobViewHint: status => status,
    jobObservation: {
      open: () => () => {},
      stop: async () => ({ kind: 'requested' as const }),
    },
    jobs: { list: () => [], subscribe: () => () => {} },
    taskRead: {
      currentKey: () => 'g1:sess-main',
      currentSessionId: () => 'sess-main',
      readTask: async () => ({ parentSessionId: 'sess-main', parentAvailable: true, descendants, jobs: [] }),
      // The fixture catalog is settled unless its own entry declares a live
      // activity; the root session (not a descendant) keeps its running fact.
      activityOf: (childId) => {
        const entry = descendants.find(candidate => candidate.id === childId)
        return entry?.kind === 'child' ? entry.activity : 'running'
      },
    },
    teamBoard: {
      read: () => ({
        kind: 'ready' as const,
        enabled: true,
        tasks: [{
          id: 'task-1', revision: 1, subject: 'Ship it', description: 'desc-pointer',
          status: 'pending' as const, ready: true, blockedBy: [], writeScopes: [], writeScopeWarnings: [],
        }],
      }),
      subscribe: () => () => {},
    },
  }
}

/** A REAL Job roster feed (mutable) + the external Job-observation recorder. */
function jobRosterSource(
  subject: SessionSubject,
  roster: { rows: TaskBrowserJobInput[]; listeners: Array<(event: { type: string }) => void> },
): {
  source: TaskSurfaceSource
  observation: { opens: string[]; closes: string[] }
} {
  const observation = { opens: [] as string[], closes: [] as string[] }
  const base = taskSource(subject)
  const snapshot = (job: TaskBrowserJobInput): JobObservedSnapshot => ({
    jobId: job.id,
    kind: job.kind,
    label: job.label,
    status: job.status,
    detail: job.detail,
    text: `retained output for ${job.id}`,
    gapBefore: false,
    settled: job.status === 'completed' || job.status === 'failed' || job.status === 'timed_out' || job.status === 'lost',
  })
  return {
    observation,
    source: {
      ...base,
      jobs: {
        list: () => roster.rows,
        subscribe: listener => { roster.listeners.push(listener); return () => {} },
      },
      taskRead: {
        ...base.taskRead!,
        readTask: async () => ({ parentSessionId: 'sess-main', parentAvailable: true, descendants: [], jobs: roster.rows }),
      },
      jobObservation: {
        open: (_sessionId, jobId, listener) => {
          observation.opens.push(jobId)
          const job = roster.rows.find(row => row.id === jobId)
          if (job !== undefined) listener(snapshot(job))
          return () => { observation.closes.push(jobId) }
        },
        stop: async () => ({ kind: 'requested' as const }),
      },
    },
  }
}

/** The REAL fullscreen Task Center over a real TuiApp + VirtualTerminal. */
async function startTasks(
  descendants: readonly TaskSubagentEntry[] = [],
  sourceOverride?: TaskSurfaceSource,
  columns = 100,
  terminalRows = 30,
): Promise<{
  vt: VirtualTerminal
  app: TuiApp
  tasks: ReturnType<typeof createTaskRuntime>
}> {
  const vt = new VirtualTerminal(columns, terminalRows)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {})
  app.start()
  startedApps.add(app)
  const subject = {} as SessionSubject
  const tasks = createTaskRuntime({
    mounted: () => app,
    display: () => pituiDisplaySeam(app),
    presentation: () => pituiTaskCenterPresentation(app),
    isCleanedUp: () => false,
    attention: { rows: () => [], reconcile: () => {}, publish: () => {}, reopen: () => false },
    publishActivity: () => {},
  })
  tasks.attachTasks(sourceOverride ?? taskSource(subject, descendants), { diag: createDiag({ filePath: undefined, stderrLevel: 'off' }), isCleanedUp: () => false })
  if (descendants.length > 0) {
    await vi.waitFor(() => assert.ok(descendants.every(entry => tasks.hasTask(entry.id))))
  }
  app.setFullscreen(true)
  await vt.waitForRender()
  tasks.openTasksBrowser('full')
  await waitFrame(vt, frame => frame.includes('Esc close'), 'the Task Center is mounted')
  return { vt, app, tasks }
}

/** One real SGR press+release on the first painted occurrence of `text`. */
async function clickText(vt: VirtualTerminal, text: string): Promise<void> {
  const viewport = vt.getViewport()
  const row = viewport.findIndex(line => line.includes(text))
  assert.ok(row >= 0, `the frame must paint '${text}':\n${viewport.join('\n')}`)
  const col = viewport[row]!.indexOf(text)
  assert.ok(col >= 0)
  vt.sendInput(`\x1b[<0;${col + 1};${row + 1}M`)
  await vt.waitForRender()
  vt.sendInput(`\x1b[<0;${col + 1};${row + 1}m`)
  await vt.waitForRender()
}

test('real Fullscreen SGR press → repaint → release expands the pressed Team task', async () => {
  const { vt, app } = await startTasks()
  vt.sendInput('\t') // Work → Team
  await vt.waitForRender()
  const viewport = vt.getViewport()
  const row = viewport.findIndex(line => line.includes('Ship it'))
  assert.ok(row >= 0, `the Team task row must be painted:\n${viewport.join('\n')}`)
  const x = viewport[row]!.indexOf('Ship it')
  assert.ok(x >= 0)
  // REAL SGR pointer route: press, wait for the press-triggered repaint, release.
  vt.sendInput(`\x1b[<0;${x + 1};${row + 1}M`)
  await vt.waitForRender()
  vt.sendInput(`\x1b[<0;${x + 1};${row + 1}m`)
  await vt.waitForRender()
  const after = vt.getViewport().join('\n')
  assert.ok(after.includes('desc-pointer'), `the release must expand the pressed Team task:\n${after}`)
  app.stop()
})

test('real Fullscreen SGR clicks close the Work and Team Task Center through Esc close', async () => {
  const { vt, app, tasks } = await startTasks()
  const work = vt.getViewport().join('\n')
  assert.ok(work.includes('Esc close'), `the Work bar paints its close span:\n${work}`)
  await clickText(vt, 'Esc close')
  const closedWork = vt.getViewport().join('\n')
  assert.ok(!closedWork.includes('Ship it') && !closedWork.includes('[Work'),
    `the Work close span dismisses the Task Center:\n${closedWork}`)
  // Reopen through the real runtime entry, switch to Team, and close it through
  // the SAME painted span.
  tasks.openTasksBrowser('full')
  await vt.waitForRender()
  vt.sendInput('\t')
  await vt.waitForRender()
  const team = vt.getViewport().join('\n')
  assert.ok(team.includes('Members') && team.includes('Esc close'), `the Team bar paints its close span:\n${team}`)
  await clickText(vt, 'Esc close')
  const closedTeam = vt.getViewport().join('\n')
  assert.ok(!closedTeam.includes('Ship it') && !closedTeam.includes('Members') && !closedTeam.includes('[Team'),
    `the Team close span dismisses the Task Center:\n${closedTeam}`)
  app.stop()
})

test('real Fullscreen Tracked Work paints every retained settled Subagent branch in pre-order', async () => {
  const descendants: TaskSubagentEntry[] = [
    { kind: 'child', id: 'p', label: 'parent', mode: 'continuable', activity: 'inactive', hasChildren: true, parentId: '', depth: 1 },
    { kind: 'child', id: 'c', label: 'child', mode: 'one-shot', activity: 'inactive', hasChildren: true, parentId: 'p', depth: 2 },
    { kind: 'child', id: 'leaf', label: 'nested leaf', mode: 'one-shot', activity: 'inactive', hasChildren: false, parentId: 'c', depth: 3 },
  ]
  const { vt, app } = await startTasks(descendants)
  const collapsed = vt.getViewport().join('\n')
  assert.ok(collapsed.includes('Finished (3)'), `settled subagent branches fold into Finished:\n${collapsed}`)
  assert.ok(!collapsed.includes('parent'), 'collapsed Finished hides the settled branch')
  vt.sendInput('h')
  await vt.waitForRender()
  const viewport = vt.getViewport()
  const joined = viewport.join('\n')
  const parentIndex = viewport.findIndex(line => line.includes('parent') && line.includes('‣ Inactive'))
  const childIndex = viewport.findIndex(line => line.includes('child') && !line.includes('nested') && line.includes('‣ Inactive'))
  const leafIndex = viewport.findIndex(line => line.includes('nested leaf'))
  assert.ok(parentIndex >= 0 && childIndex > parentIndex && leafIndex > childIndex,
    `the settled tree paints in catalog pre-order:\n${joined}`)
  const finishedIndex = viewport.findIndex(line => line.includes('Finished (3)') && line.includes('h to hide'))
  assert.ok(finishedIndex >= 0 && finishedIndex < parentIndex,
    `the expanded Finished header sits above its rows:\n${joined}`)
  assert.ok(viewport[parentIndex]!.includes('continuable') && !viewport[parentIndex]!.includes('subagent · '),
    `the parent keeps its mode inline:\n${viewport[parentIndex]}`)
  assert.ok(viewport[childIndex]!.includes('one-shot') && !viewport[childIndex]!.includes('subagent · '),
    `the nested child keeps its mode inline:\n${viewport[childIndex]}`)
  app.stop()
})

// ── Real Fullscreen Job-history disclosure journey ────────────────────────

test('real Fullscreen job history: Show → history Job → Job Workspace → back → Hide → Close', async () => {
  const roster = {
    rows: [
      { id: 'job-1', kind: 'bash', label: 'bash · build', status: 'running', startedAt: 1 },
      { id: 'job-2', kind: 'bash', label: 'bash · lint', status: 'completed', startedAt: 2, finishedAt: 3 },
      { id: 'job-3', kind: 'bash', label: 'bash · failed', status: 'failed', startedAt: 4, finishedAt: 5 },
    ] as TaskBrowserJobInput[],
    listeners: [] as Array<(event: { type: string }) => void>,
  }
  const { source, observation } = jobRosterSource({} as SessionSubject, roster)
  const { vt, app } = await startTasks([], source)

  const collapsed = vt.getViewport().join('\n')
  assert.ok(collapsed.includes('Finished (2)') && collapsed.includes('h to show'), `the fixed Finished entry must paint:\n${collapsed}`)
  assert.ok(!collapsed.includes('bash · lint') && !collapsed.includes('bash · failed'),
    'terminal Job rows are NOT painted by default')
  assert.ok(collapsed.includes('!1 unreviewed'), 'the collapsed control surfaces unacknowledged failure attention')

  await clickText(vt, 'h to show')
  const expanded = vt.getViewport().join('\n')
  assert.ok(expanded.includes('h to hide'), `the real SGR release expands history:\n${expanded}`)
  assert.ok(expanded.includes('bash · lint') && expanded.includes('bash · failed'))
  const expandedLines = vt.getViewport()
  const hideIndex = expandedLines.findIndex(line => line.includes('h to hide'))
  const lintIndex = expandedLines.findIndex(line => line.includes('bash · lint'))
  assert.ok(hideIndex >= 0 && lintIndex > hideIndex,
    `the Finished toggle sits above the expanded history rows:\n${expanded}`)

  await clickText(vt, 'bash · failed')
  await waitFrame(vt, frame => frame.includes('Job · job-3 · bash'), 'the selected Job Workspace mounts')
  await vi.waitFor(() => assert.deepEqual(observation.opens, ['job-3']))
  const jobFrame = vt.getViewport().join('\n')
  assert.ok(jobFrame.includes('Job · job-3 · bash'), `clicking the history row opens the existing Job Workspace:\n${jobFrame}`)
  assert.deepEqual(observation.opens, ['job-3'])
  await clickText(vt, 'Back [Esc]') // the Job Action Bar's own complete Esc span
  await vt.waitForRender()
  const back = vt.getViewport().join('\n')
  assert.ok(back.includes('h to hide'), `Esc returns to the SAME expanded browser:\n${back}`)
  assert.ok(back.includes('bash · lint') && back.includes('bash · failed'))

  await clickText(vt, 'h to hide')
  const hidden = vt.getViewport().join('\n')
  assert.ok(hidden.includes('h to show'), `the real Finished span collapses history:\n${hidden}`)
  assert.ok(!hidden.includes('bash · lint') && !hidden.includes('bash · failed'))
  await clickText(vt, 'Esc close')
  assert.ok(!vt.getViewport().join('\n').includes('[Work'), 'the painted close span dismisses the browser')
  await vi.waitFor(() => assert.deepEqual(observation.closes, ['job-3'], 'the Job observer is released exactly once'))
  app.stop()
})

test('real Fullscreen 80x10: the painted Work/Team Header labels switch pages in both directions', async () => {
  const { vt, app } = await startTasks([], undefined, 80, 10)
  const before = vt.getViewport().join('\n')
  assert.ok(before.includes('[Work') && before.includes('Team'),
    `the short grant must paint both tabs before a pointer claim:\n${before}`)
  await clickText(vt, 'Team')
  const team = vt.getViewport().join('\n')
  assert.ok(team.includes('[Team'), `the painted Team label switches pages:\n${team}`)
  await clickText(vt, 'Work')
  const work = vt.getViewport().join('\n')
  assert.ok(work.includes('[Work'), `the painted Work label switches back:\n${work}`)
  app.stop()
})

test('real Fullscreen 80x10: the painted filter Cancel closes the filter without closing the browser', async () => {
  const { vt, app } = await startTasks([], undefined, 80, 10)
  vt.sendInput('f')
  await vt.waitForRender()
  const filter = vt.getViewport().join('\n')
  assert.ok(filter.includes('Type filter') && filter.includes('Esc cancel'),
    `the real short filter grant must paint the complete cancel span:\n${filter}`)
  await clickText(vt, 'Esc cancel')
  const after = vt.getViewport().join('\n')
  assert.ok(!after.includes('Type filter'), `the painted Cancel closes only the filter:\n${after}`)
  assert.ok(after.includes('[Work'), 'the Task Center remains open')
  app.stop()
})

test('real Fullscreen failure attention stays pending until the expanded Job row is painted in the virtual terminal', async () => {
  const roster = {
    rows: [
      { id: 'job-1', kind: 'bash', label: 'bash · build', status: 'running', startedAt: 1 },
    ] as TaskBrowserJobInput[],
    listeners: [] as Array<(event: { type: string }) => void>,
  }
  const { source } = jobRosterSource({} as SessionSubject, roster)
  const { vt, app, tasks } = await startTasks([], source)
  assert.ok(!vt.getViewport().join('\n').includes('bash · failed'))

  // The SAME running Job transitions to failed in the live roster.
  roster.rows[0] = { id: 'job-1', kind: 'bash', label: 'bash · failed', status: 'failed', startedAt: 2, finishedAt: 3 }
  for (const listener of roster.listeners) listener({ type: 'changed' })
  await waitFrame(vt, frame => frame.includes('!1 unreviewed') && frame.includes('! 1 failed'), 'failed row remains unreviewed while history is collapsed')
  const pending = vt.getViewport().join('\n')
  assert.ok(pending.includes('h to show') && pending.includes('!1 unreviewed'),
    `the failure is summarised on the control:\n${pending}`)
  assert.ok(pending.includes('! 1 failed'), 'the footer failure summary is still armed before any row is painted')

  await clickText(vt, 'h to show')
  await waitFrame(vt, frame => frame.includes('bash · failed') && !frame.includes('! 1 failed'), 'the expanded painted row acknowledges failure')
  const painted = vt.getViewport().join('\n')
  assert.ok(painted.includes('bash · failed'), 'the expanded row is painted')
  assert.ok(!painted.includes('!1 unreviewed'), 'the painted in the virtual terminal row is acknowledged exactly once')
  assert.ok(!painted.includes('! 1 failed'), 'the footer summary drops only after the row is really visible')

  // Collapsing and re-opening the acknowledged history never re-arms the
  // failure attention; an asynchronous roster update keeps the SAME id
  // acknowledged too.
  vt.sendInput('h')
  await vt.waitForRender()
  vt.sendInput('h')
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('bash · failed'), 'the history re-opens')
  assert.ok(!vt.getViewport().join('\n').includes('! 1 failed'), 'an acknowledged row is not a new attention event')
  roster.rows[0] = { ...roster.rows[0]!, label: 'bash · failed updated' }
  for (const listener of roster.listeners) listener({ type: 'changed' })
  await waitFrame(vt, frame => frame.includes('bash · failed updated'), 'the current roster refresh repaints the same id')
  assert.ok(!vt.getViewport().join('\n').includes('! 1 failed'), 'a same-id roster update never re-arms an acknowledged failure')

  // Session replacement must not leak the old failure id into the new session.
  tasks.resetTasks()
  assert.deepEqual(tasks.globalRows(), [], 'a reset drops the old roster/attention rows')
  app.stop()
})

test('task browser keeps the selected row and hint visible after a height shrink', async () => {
  const vt = new VirtualTerminal(80, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  vt.resize(80, 30)
  await vt.waitForRender()
  app.openTaskBrowser(
    Array.from({ length: 24 }, (_, index) => ({
      value: `task-${index}`,
      label: `task ${index}`,
      status: 'running',
      group: 'jobs',
    // A tiny-grant fallback must keep the selected Work row visible.
      detail: `detail line ${index}`,
    })),
    () => 'close',
    () => {},
    { mode: 'full', header: 'Tasks', maxVisible: 10, enableSearch: true, noMatchText: 'no matching tasks' },
  )
  await vt.waitForRender()
  for (let index = 0; index < 17; index += 1) vt.sendInput('\x1b[B')
  await vt.waitForRender()
  vt.resize(80, 10)
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('task 17'), `selected task main row must remain visible after shrink:\n${view}`)
  assert.ok(view.includes('Esc close'), `task hint must remain visible after shrink:\n${view}`)
  vt.sendInput('/')
  await vt.waitForRender()
  const searching = vt.getViewport().join('\n')
  assert.ok(searching.includes(' / search…'), `search mode paints the input row:\n${searching}`)
  vt.resize(80, 8)
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('task 17'))
  for (const key of 'zzzz') vt.sendInput(key)
  await vt.waitForRender()
  const empty = vt.getViewport().join('\n')
  assert.ok(empty.includes('no matching tasks'))
  assert.ok(empty.includes('Esc back'))
  assert.ok(empty.includes('╰'))
  vt.sendInput('\x1b')
  await vt.waitForRender()
})

test('Quick Tasks: S then a single Esc returns to the editor (original regression)', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.setEditorText('draft')
  await vt.waitForRender()
  app.openTaskBrowser(
    [{ value: 'job:1', label: 'bash · build', status: 'running', active: true, source: 'job', type: 'bash', canStop: true, startedAt: Date.now(), group: 'jobs' }],
    () => 'close',
    () => {},
    { mode: 'full', header: 'Tasks', enableSearch: true, maxVisible: 8 },
  )
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
  // B4-B: this surface is the FULL browser now — S arms the destructive
  // chord (the Full contract; the retired Quick ignored it), Esc cancels the
  // chord, and the SECOND Esc closes the browser back to the editor.
  vt.sendInput('S')
  await vt.waitForRender()
  assert.ok(/confirm stop/iu.test(vt.getViewport().map(strip).join('\n')),
    'S arms the stop chord (never confirms without Y)')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.ok(!/confirm stop/iu.test(vt.getViewport().map(strip).join('\n')),
    'Esc cancels the armed chord')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.ok(!vt.getViewport().map(strip).join('\n').includes('[Work'),
    'the second Esc closes the browser')
  vt.sendInput('Z')
  await vt.waitForRender()
  assert.equal(app.seatTextForTest(), 'draftZ', 'the editor owns input again after Esc')
  app.stop()
})

test('openTaskBrowser repaints a subagent row in place on runtime re-projection (running -> inactive)', async () => {
  // The runner's agent/status path: the TaskBrowserRuntime re-projects
  // the CACHED catalog from the Agent registry and commits through
  // handle.setItems — the open browser must flip the SAME row's status
  // word to inactive WITHOUT closing (plan §6.2 Case A), repainting the
  // shared marker and semantic word together.
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const handle = app.openTaskBrowser(
    [{
      value: 'agent:child-1',
      label: 'subagent · research',
      suffix: 'continuable',
      status: 'running',
      group: 'subagents',
      treePrefix: '├─ ',
      canStop: true,
      type: 'subagent',
    }],
    () => 'close',
    () => {},
    { mode: 'full', header: 'tasks · subagents', enableSearch: true },
  )
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
  let view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('‣ Running'), `a running row must paint the shared marker and word:\n${view}`)
  // The child's driver goes idle: the runtime-only commit re-projects
  // the row (SAME value, new status) — this is exactly what the runner's
  // commitRows hook does on agent/status.
  handle.setItems([{
    value: 'agent:child-1',
    label: 'subagent · research',
    suffix: 'continuable',
    status: 'inactive',
    group: 'subagents',
    treePrefix: '├─ ',
    canStop: false,
    type: 'subagent',
  }])
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('Finished (1)'), `the now-terminal row folds into Finished:\n${view}`)
  vt.sendInput('h')
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('‣ Inactive'), `an idle row must paint the shared marker and word:\n${view}`)
  assert.ok(!view.includes('‣ Running'), `the old status marker/word must be gone:\n${view}`)
  assert.ok(view.includes('[Work'), `the browser must stay open:\n${view}`)
  app.stop()
})
