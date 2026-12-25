/**
 * M1 viewer-subject tests (plan §13.6): the footer layout does NOT change
 * when the user enters the subagent viewer — the SAME preset composes,
 * the view-scope item leads, and the data-source items (cwd/turns-steps/
 * stats-line) follow the display subject's section values. The parent's
 * model/permission/plan/task/context/branch/extension parts never leak in.
 * @module @xmoon76/dsh-pi-tui/footer-view-subject.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { FooterComposer } from '../../src/tui/footer/composer.ts'
import { createBuiltinFooterRegistry } from '../../src/tui/footer/builtin-items.ts'
import { DEFAULT_FOOTER_LAYOUT, VIEWER_DEFAULT_FOOTER_LAYOUT, VIEWER_COMPACT_FOOTER_LAYOUT } from '../../src/domain/footer/presets.ts'
import { StatusStore } from '../../src/domain/status/store.ts'
import { emptyStatusSnapshot, type StatusSnapshot } from '../../src/domain/status/types.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { parseUserKeybindings } from '../../src/tui/keybindings/config.ts'
import { enterChildDisplaySubject, exitChildDisplaySubject } from '../support/display-subject.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const composer = new FooterComposer(createBuiltinFooterRegistry())
const CONTEXT = { taskBrowserAvailable: true, extensionFooterText: '[EXT]' }

/** Deep-mutable build shape (the snapshot is deeply readonly). */
type DeepMutable<T> = { -readonly [K in keyof T]: DeepMutable<T[K]> }

/** A parent snapshot with every main-only fact set. */
function parentSnapshot(): StatusSnapshot {
  const snap = emptyStatusSnapshot() as DeepMutable<StatusSnapshot>
  snap.composition.model = { provider: 'deepseek', id: 'parent', displayName: 'parent' }
  snap.access.permissionPreset = { id: 'danger-full-access', label: 'danger-full-access', matched: true }
  snap.collaboration.plan.effective = true
  snap.activity.taskCount = 2
  snap.workspace = { cwd: '/parent/ws', branch: 'main' }
  snap.usage = {
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    performance: { llmMs: 8100, firstTokenMs: 0, tokensPerSec: 0 },
    turns: 9,
    steps: 9,
  }
  snap.usage.context = { usedTokens: 1000, windowTokens: 10000, percent: 10 }
  return snap
}

/** Switch the snapshot to the viewed child (the runner's ONE atomic
 *  display-subject commit: `view` + the child's OWN Session-owned sections). */
function enterViewer(snap: StatusSnapshot, mode: 'one-shot' | 'continuable', activity: 'running' | 'inactive'): void {
  const mutable = snap as DeepMutable<StatusSnapshot>
  mutable.view.subject = { kind: 'subagent', id: 'child-1', label: 'research', mode, activity }
  // The child's OWN Session-owned facts — never the parent's, which stay in
  // the sections the SAME atomic commit replaces.
  mutable.composition = {
    model: { provider: 'deepseek', id: 'child-model', displayName: 'child-model', reasoningEffort: 'high' },
    agentPreset: { id: 'child-preset', label: 'child-preset' },
  }
  mutable.access = { permissionPreset: { id: 'read-only', label: 'read-only', matched: true } }
  mutable.collaboration = { plan: { effective: false } }
  mutable.workspace = { cwd: '/child/ws', project: 'ws' }
  mutable.activity.todoCount = 2
  mutable.usage = {
    tokens: { input: 11, output: 5, cacheRead: 0, cacheWrite: 0 },
    performance: { llmMs: 12300, firstTokenMs: 12_300, tokensPerSec: 0 },
    turns: 3,
    steps: 5,
  }
  mutable.usage.context = { usedTokens: 100, windowTokens: 2000, percent: 5 }
}

test('the builtin viewer footer keeps the model and drops only the viewer identity block', () => {
  const snap = parentSnapshot()
  enterViewer(snap, 'one-shot', 'inactive')
  const text = composer.render({ snapshot: snap, layout: VIEWER_DEFAULT_FOOTER_LAYOUT, width: 100, context: CONTEXT })
  // Plan-owner revision: the footer keeps its FULL model capability (the bar
  // may show the same model — duplication is expected). Only the retired
  // viewer identity block (badge/label/activity) is gone.
  assert.ok(text.includes('deepseek/child-model'), `the child provider/model must render in the footer:\n${text}`)
  assert.ok(text.includes('@high'), `the child reasoning effort must render in the footer:\n${text}`)
  assert.ok(!text.includes('[subagent'), `the footer must not repeat the viewer badge:\n${text}`)
  assert.ok(!text.includes('research'), `the footer must not repeat the child label:\n${text}`)
  assert.ok(!text.includes('inactive'), `the footer must not repeat the activity:\n${text}`)
  // The child's OWN Session-owned facts render in the viewer layout.
  assert.ok(text.includes('[read-only]'), `the child permission must render:\n${text}`)
  assert.ok(text.includes('[child-preset]'), `the child preset must render:\n${text}`)
  assert.ok(text.includes('ws'), `the child cwd must render:\n${text}`)
  assert.ok(text.includes('t3/s5'), `the child counters must render:\n${text}`)
  assert.ok(text.includes('TTFB 12.3s'), `the child recent performance must render:\n${text}`)
  assert.ok(text.includes('↑11') && text.includes('↓5'), `the child token figures must render:\n${text}`)
  assert.ok(text.includes('5%'), `the child context pressure must render:\n${text}`)
  // No parent leakage or main-only presentation.
  assert.ok(!text.includes('parent'), `the parent model must not leak:\n${text}`)
  assert.ok(!text.includes('[yolo]'), `the parent permission must not leak:\n${text}`)
  assert.ok(!text.includes('[plan]'), `the parent plan badge must not leak:\n${text}`)
  assert.ok(!text.includes('task'), `the parent task badge must not leak:\n${text}`)
  assert.ok(!text.includes('main'), `the parent branch must not leak:\n${text}`)
  assert.ok(!text.includes('[EXT]'), `extension segments must not render while viewing:\n${text}`)
  // The child context (numerator/window from its own projection) renders; the
  // parent's 1000/10000 window is nowhere.
  assert.ok(!text.includes('10.0k'), `the parent context window must not leak:\n${text}`)
})

test('the builtin viewer compact layout keeps the child status row (with model) and drops the stats row', () => {
  const snap = parentSnapshot()
  enterViewer(snap, 'one-shot', 'inactive')
  const text = composer.render({ snapshot: snap, layout: VIEWER_COMPACT_FOOTER_LAYOUT, width: 100, context: CONTEXT })
  assert.ok(text.includes('[read-only]'), `the child permission must render:\n${text}`)
  assert.ok(text.includes('deepseek/child-model'), `compact must KEEP the child model:\n${text}`)
  assert.ok(text.includes('[child-preset]'), `the child preset must render:\n${text}`)
  assert.ok(text.includes('ws'), `the child cwd must render:\n${text}`)
  assert.ok(text.includes('t3/s5'), `the child counters must render:\n${text}`)
  assert.ok(!text.includes('TTFB'), `compact must drop the stats row:\n${text}`)
  assert.ok(!text.includes('[subagent'), `compact must not repeat the viewer badge:\n${text}`)
})

test('a legacy custom layout with view-scope still loads and renders inert', () => {
  const snap = parentSnapshot()
  enterViewer(snap, 'continuable', 'running')
  const custom = composer.render({
    snapshot: snap,
    layout: {
      schemaVersion: 1,
      rows: [{ left: [{ id: 'view-scope' }, { id: 'agent-preset' }, { id: 'cwd' }], right: [] }],
    },
    width: 100,
    context: CONTEXT,
  })
  assert.ok(!custom.includes('[subagent'), `the retired view-scope must not render:\n${custom}`)
  assert.ok(custom.includes('[child-preset]'), `the other custom items still render:\n${custom}`)
  assert.ok(custom.includes('ws'), `the child cwd still renders:\n${custom}`)
})

test('a custom layout renders the child’s own preset/branch/context where configured (M3-5 PR1 §5)', () => {
  const snap = parentSnapshot()
  enterViewer(snap, 'continuable', 'running')
  ;(snap as DeepMutable<StatusSnapshot>).workspace.branch = 'child-branch'
  const custom = composer.render({
    snapshot: snap,
    layout: {
      schemaVersion: 1,
      rows: [{
        left: [{ id: 'agent-preset' }, { id: 'model' }, { id: 'git-branch' }, { id: 'context', format: 'percent' }, { id: 'todo' }],
        right: [],
      }],
    },
    width: 140,
    context: CONTEXT,
  })
  assert.ok(custom.includes('[child-preset]'), `the configured child preset must render:\n${custom}`)
  assert.ok(custom.includes('[deepseek/child-model @high]'), `the child model must render:\n${custom}`)
  assert.ok(custom.includes('child-branch'), `the child branch must render:\n${custom}`)
  assert.ok(custom.includes('5%'), `the child context percent must render:\n${custom}`)
  assert.ok(custom.includes('2 todo'), `the child todo count must render:\n${custom}`)
  assert.ok(!custom.includes('parent'), `the parent model must not leak:\n${custom}`)
})

test('the effective footer layout stays the user preset while a child is displayed', () => {
  // The viewer counterpart is presentation-only: the configurator baseline and
  // the per-item command-runner reconciliation must keep reading the user's
  // own effective layout, never the builtin viewer layout.
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  startedApps.add(app)
  app.start()
  assert.deepEqual(app.getEffectiveFooterLayout(), DEFAULT_FOOTER_LAYOUT, 'main baseline first')
  enterChildDisplaySubject(app, {
    id: 'child-1', label: 'research', mode: 'one-shot', activity: 'running',
    cwd: '/child-ws', turns: 5, steps: 9,
  })
  assert.deepEqual(app.getEffectiveFooterLayout(), DEFAULT_FOOTER_LAYOUT,
    'the child display subject must not retarget the user/configurator layout')
  app.stop()
})

test('the FIRST frame after entering the viewer already shows the child subject', async () => {
  // The runner mounts the viewer by publishing the viewer identity and then
  // committing the display subject (view + the child's Session-owned sections)
  // in ONE atomic update. The paint must never precede the subject switch, so
  // even a bare display-subject commit (no runner ordering to rely on) shows
  // the child on the very first frame.
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  startedApps.add(app)
  app.start()
  app.setStatus({ model: 'p/m', cwd: '/parent-ws', turns: 2, steps: 3 })
  await vt.waitForRender()
  const before = vt.getViewport().join('\n')
  assert.ok(before.includes('p/m'), `the parent footer must be painted first:\n${before}`)
  enterChildDisplaySubject(app, {
    id: 'child-1', label: 'research', mode: 'one-shot', activity: 'running',
    cwd: '/child-ws', turns: 5, steps: 9,
  })
  // NO extra refresh: this is the first frame after the viewer opens.
  await vt.waitForRender()
  const first = vt.getViewport().join('\n')
  assert.ok(first.includes('‹ back'), `the first frame must show the subject-bar navigation:\n${first}`)
  assert.ok(first.includes('research'), `the first frame must show the child label:\n${first}`)
  assert.ok(first.includes('model ?'), `an absent child model renders the unknown token, never the parent's:\n${first}`)
  assert.ok(first.includes('child-ws'), `the first frame must show the child workspace:\n${first}`)
  assert.ok(!first.includes('p/m'), `the parent model must not leak into the first frame:\n${first}`)
  assert.ok(!first.includes('parent-ws'), `the parent cwd must not leak into the first frame:\n${first}`)
  exitChildDisplaySubject(app, { model: 'p/m', cwd: '/parent-ws', turns: 2, steps: 3 })
  await vt.waitForRender()
  const after = vt.getViewport().join('\n')
  assert.ok(after.includes('p/m'), `leaving the viewer must restore the parent footer immediately:\n${after}`)
  assert.ok(!after.includes('‹ back'), `leaving the viewer must clear the subject bar:\n${after}`)
  app.stop()
})

test('the viewer transition is ATOMIC in the StatusStore: no observer ever reads a mixed snapshot (review P2)', () => {
  // The store notifies its subscribers SYNCHRONOUSLY inside update(), so the
  // footer command runner's refresh reads EVERY published snapshot. The old
  // choreography published the view section alone (enter: `subagent` + the
  // parent's facts; exit: `main` + the child's facts) — a mixed snapshot an
  // observer can genuinely read and act on. The display-subject commit now
  // carries view + composition + access + workspace + usage in ONE update.
  // The test records EVERY post-update snapshot through the production-shaped
  // commit pair and asserts none of them is mixed.
  const snapshots: StatusSnapshot[] = []
  const store = new StatusStore(emptyStatusSnapshot())
  store.subscribe(() => { snapshots.push(store.snapshot()) })
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { statusStore: store })
  startedApps.add(app)
  app.start()
  app.setStatus({ model: 'p/m', cwd: '/parent-ws', turns: 2, steps: 3 })
  const parentCwd = '/parent-ws'
  const childCwd = '/child-ws'
  const childModel = { provider: 'deepseek', model: 'child' }
  const childPermission = 'read-only'
  // ENTER: the viewer identity then the display-subject commit carrying the
  // child's OWN Session-owned facts.
  enterChildDisplaySubject(app, {
    id: 'c1', label: 'research', mode: 'one-shot', activity: 'running',
    cwd: childCwd, turns: 5, steps: 9, model: childModel, permission: childPermission,
    todos: [{ content: 'child todo', status: 'in_progress' }],
    title: 'child session',
  })
  // EXIT.
  exitChildDisplaySubject(app, { model: 'p/m', cwd: parentCwd, turns: 2, steps: 3 })
  // Every observed snapshot is self-consistent: the subject kind matches the
  // workspace AND the Session-owned sections the SAME snapshot carries.
  for (const snap of snapshots) {
    if (snap.view.subject.kind === 'subagent') {
      assert.equal(snap.workspace.cwd, childCwd,
        `a subagent snapshot must carry the CHILD workspace, got ${snap.workspace.cwd}`)
      assert.equal(snap.composition.model?.id, childModel.model,
        `a subagent snapshot must carry the CHILD model: ${JSON.stringify(snap.composition)}`)
      assert.equal(snap.access.permissionPreset?.id, childPermission,
        `a subagent snapshot must carry the CHILD permission: ${JSON.stringify(snap.access)}`)
      assert.equal(snap.usage.turns, 5, 'the child turn count follows the child subject')
    } else {
      assert.notEqual(snap.workspace.cwd, childCwd,
        `a main snapshot must never carry the child workspace: ${JSON.stringify(snap.workspace)}`)
      assert.notEqual(snap.composition.model?.id, childModel.model,
        `a main snapshot must never carry the child model: ${JSON.stringify(snap.composition)}`)
    }
  }
  // The transition actually happened (the test is not vacuous).
  assert.ok(snapshots.some(snap => snap.view.subject.kind === 'subagent'), 'the enter was observed')
  assert.ok(snapshots.some(snap => snap.view.subject.kind === 'main' && snap.workspace.cwd === parentCwd),
    'the exit restores main + the parent workspace in one snapshot')
  app.stop()
})

test('a legacy parent setStatus while viewing never clobbers the child subject', async () => {
  // The runner's display-subject commit projects the DISPLAY SUBJECT (the
  // viewed child) into the store BEFORE the legacy setStatus call repaints the
  // footer. A setStatus carrying the parent's cwd/model must not overwrite the
  // child's committed sections — the legacy writer is gated on the store's own
  // `view` subject.
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  startedApps.add(app)
  app.start()
  enterChildDisplaySubject(app, {
    id: 'child-1', label: 'child', mode: 'one-shot', activity: 'inactive',
    cwd: '/child-ws', turns: 5, steps: 9,
  })
  // Then the legacy parent-status update (the runner's setStatus): the
  // parent's cwd/model must NOT clobber the child's subject.
  app.setStatus({ model: 'p/m', cwd: '/parent-ws', branch: 'main', turns: 2, steps: 3 })
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('child-ws'), `the child workspace must stay:\n${view}`)
  assert.ok(!view.includes('parent-ws'), `the parent cwd must not leak in:\n${view}`)
  // Leaving the viewer restores the parent facts.
  exitChildDisplaySubject(app, { model: 'p/m', cwd: '/parent-ws', branch: 'main', turns: 2, steps: 3 })
  await vt.waitForRender()
  const restored = vt.getViewport().join('\n')
  assert.ok(restored.includes('parent-ws'), `the parent workspace must return:\n${restored}`)
  app.stop()
})

test('absent child usage never leaks the PARENT token figures into the child stats line', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  startedApps.add(app)
  app.start()
  // Paint the parent's STRUCTURED usage facts first (real token figures) —
  // these are what the stats-line item composes from.
  app.setStatus({ model: 'p/m', cwd: '/parent-ws', turns: 2, steps: 3, usage: {
    tokens: { input: 9999, output: 8888, cacheRead: 0, cacheWrite: 0 },
    performance: { llmMs: 120000, firstTokenMs: 2000, tokensPerSec: 40 },
    turns: 2,
    steps: 3,
  } })
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  // 9999 formats as 10.0k, 8888 as 8.9k (pi's formatTokens) — the parent
  // figures must be painted first (precondition).
  assert.ok(view.includes('↑10.0k'), `the parent token figures must be painted first (precondition):\n${view}`)
  assert.ok(view.includes('↓8.9k'), `the parent output figures must be painted first (precondition):\n${view}`)
  // Enter the viewer WITHOUT structured usage: the child's stats line must not
  // show the parent's token figures (the child's own zeroed fold instead).
  enterChildDisplaySubject(app, {
    id: 'child-1', label: 'child', mode: 'one-shot', activity: 'inactive',
    cwd: '/child-ws', turns: 5, steps: 9,
  })
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(!view.includes('10.0k'), `the parent input-token figure must not leak:\n${view}`)
  assert.ok(!view.includes('8.9k'), `the parent output-token figure must not leak:\n${view}`)
  // The child's official cumulative usage is UNAVAILABLE (mirroring the
  // production projection-absent disposition): the section OMITS the token
  // figures entirely — neither a zeroed stand-in nor the parent's numbers.
  assert.ok(!view.includes('↑'), `no input-token figure may render when the official child usage is unavailable:\n${view}`)
  assert.ok(!view.includes('↓'), `no output-token figure may render when the official child usage is unavailable:\n${view}`)
  // The child's own turns/steps still show via the viewer identity.
  assert.ok(view.includes('child-ws'), `the child workspace must show:\n${view}`)
  assert.ok(view.includes('t5/s9'), `the child counters must show:\n${view}`)
  // Leaving the viewer restores the parent surface.
  exitChildDisplaySubject(app, { model: 'p/m', cwd: '/parent-ws', branch: 'main', turns: 2, steps: 3 })
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('parent-ws'), `the parent workspace must return:\n${view}`)
  assert.ok(!view.includes('child-ws'), `the child workspace must clear:\n${view}`)
  app.stop()
})

test('the display-subject commit re-projects the activity todo count and an ALREADY-OPEN todo panel (M3-5 PR1 review R1)', async () => {
  // The production-reachable leak: the todo panel is opened on the MAIN
  // subject, then the user enters the child viewer. The display-subject commit
  // must publish the child's todo count in the SAME store update AND refresh
  // the already-rendered panel — not wait for an unrelated setTodoSummary /
  // resize / toggle. The same must hold for child A → child B, a child todo
  // change while open, and the exit back to main.
  const snapshots: StatusSnapshot[] = []
  const store = new StatusStore(emptyStatusSnapshot())
  store.subscribe(() => { snapshots.push(store.snapshot()) })
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { statusStore: store })
  startedApps.add(app)
  app.start()
  app.setStatus({ model: 'p/m', cwd: '/parent-ws', turns: 2, steps: 3 })
  app.setTodoSummary([
    { content: 'PARENT-TODO-1', status: 'in_progress' },
    { content: 'PARENT-TODO-2', status: 'pending' },
  ])
  // The panel is OPENED on the main subject, BEFORE the viewer transition.
  app.toggleTodoPanel()
  await vt.waitForRender()
  assert.equal(store.snapshot().activity.todoCount, 2, 'the main todo count is committed first')
  assert.ok(vt.getViewport().join('\n').includes('PARENT-TODO-1'), 'the open panel shows the main list')

  // ENTER: the child's own single todo replaces the subject everywhere.
  enterChildDisplaySubject(app, {
    id: 'child-1', label: 'child', mode: 'one-shot', activity: 'running',
    cwd: '/child-ws', turns: 5, steps: 9,
    todos: [
      { content: 'CHILD-A-TODO-1', status: 'in_progress' },
      { content: 'CHILD-A-TODO-2', status: 'pending' },
      { content: 'CHILD-A-TODO-3', status: 'pending' },
    ],
  })
  await vt.waitForRender()
  assert.equal(store.snapshot().activity.todoCount, 3,
    'the child todo count must be committed with the subject (not left at the parent’s)')
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('CHILD-A-TODO-1'), `the already-open panel must re-render the child list:\n${view}`)
  assert.ok(!view.includes('PARENT-TODO'), `the parent list must not survive in the open panel:\n${view}`)

  // The SAME child's todo list changes while the panel is open: the re-commit
  // (StatusRuntime re-reads SessionStatus(child) on the next child refresh)
  // follows it, and the panel re-renders.
  enterChildDisplaySubject(app, {
    id: 'child-1', label: 'child', mode: 'one-shot', activity: 'running',
    cwd: '/child-ws', turns: 5, steps: 9,
    todos: [{ content: 'CHILD-A-TODO-NEW', status: 'in_progress' }],
  })
  await vt.waitForRender()
  assert.equal(store.snapshot().activity.todoCount, 1, 'the same child’s new count must be committed')
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('CHILD-A-TODO-NEW'), `the open panel must follow the same child’s new list:\n${view}`)
  assert.ok(!view.includes('CHILD-A-TODO-1'), `the same child’s stale list must be replaced:\n${view}`)

  // A main todo write while the child is displayed must not replace the child
  // projection (neither the count nor the panel).
  app.setTodoSummary([{ content: 'PARENT-TODO-V2', status: 'pending' }])
  await vt.waitForRender()
  assert.equal(store.snapshot().activity.todoCount, 1, 'the hidden main write must not become the visible count')
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('CHILD-A-TODO-NEW'), `the open panel must keep the child list:\n${view}`)
  assert.ok(!view.includes('PARENT-TODO-V2'), `the hidden main write must not reach the child panel:\n${view}`)

  // A child A → B switch while the panel stays open.
  enterChildDisplaySubject(app, {
    id: 'child-2', label: 'child two', mode: 'continuable', activity: 'running',
    cwd: '/child-2-ws', turns: 1, steps: 1,
    todos: [{ content: 'CHILD-B-TODO-1', status: 'pending' }],
  })
  await vt.waitForRender()
  assert.equal(store.snapshot().activity.todoCount, 1, 'the B todo count must replace A’s')
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('CHILD-B-TODO-1'), `the open panel must show B’s list:\n${view}`)
  assert.ok(!view.includes('CHILD-A-TODO'), `A’s list must not survive into B:\n${view}`)

  // EXIT while the panel stays open: the LATEST main list returns.
  app.setTodoSummary([
    { content: 'PARENT-TODO-V3', status: 'in_progress' },
    { content: 'PARENT-TODO-V4', status: 'pending' },
    { content: 'PARENT-TODO-V5', status: 'pending' },
    { content: 'PARENT-TODO-V6', status: 'pending' },
  ])
  exitChildDisplaySubject(app, { model: 'p/m', cwd: '/parent-ws', turns: 2, steps: 3 })
  await vt.waitForRender()
  assert.equal(store.snapshot().activity.todoCount, 4, 'the latest main count must return')
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('PARENT-TODO-V3'), `the latest main list must return in the open panel:\n${view}`)
  assert.ok(!view.includes('CHILD-B-TODO'), `the child list must clear:\n${view}`)

  // Every published snapshot stays subject-consistent: the view subject and
  // the activity todo count travel together. The parent list lengths are 2 and
  // 4 while every child list length is 3 or 1, so a mixed snapshot is
  // unambiguous; the id membership check pins the subject to the child ids.
  for (const snap of snapshots) {
    if (snap.view.subject.kind === 'subagent') {
      assert.ok(snap.view.subject.id === 'child-1' || snap.view.subject.id === 'child-2',
        `a subagent snapshot must name a child session: ${JSON.stringify(snap.view.subject)}`)
      assert.ok(snap.activity.todoCount === 3 || snap.activity.todoCount === 1,
        `a child snapshot must carry a CHILD todo count: ${JSON.stringify(snap.activity)}`)
    } else {
      assert.ok(snap.activity.todoCount === 0 || snap.activity.todoCount === 2 || snap.activity.todoCount === 4,
        `a main snapshot must carry a MAIN todo count: ${JSON.stringify(snap.activity)}`)
    }
  }
  app.stop()
})

test('the subject bar renders the committed child title and never a title naming another child', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  startedApps.add(app)
  app.start()
  enterChildDisplaySubject(app, {
    id: 'child-A', label: 'alpha', mode: 'one-shot', activity: 'running',
    cwd: '/a', turns: 1, steps: 1, title: 'Alpha audit',
  })
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('Alpha audit'),
    'the matching committed child title must render in the subject bar')
  // Re-commit the SAME displayed child but with a presentation naming a
  // DIFFERENT session: the foreign title must never render. The label change
  // guarantees the store actually notifies (a content-equal view would not).
  app.commitDisplaySubject(
    {
      view: {
        subject: { kind: 'subagent', id: 'child-A', label: 'alpha-renamed', mode: 'one-shot', activity: 'running' },
      },
    },
    {},
    { sessionId: 'child-B', workspaceRoot: '/b', title: 'Foreign title', todos: [], goal: undefined },
  )
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('alpha-renamed'), `the renamed label must render (precondition):\n${view}`)
  assert.ok(!view.includes('Foreign title'), `a title naming another session must never render:\n${view}`)
  app.stop()
})

test('a presentation-only child title change refreshes the bar with no store churn', async () => {
  // The child title lives in the DisplaySubjectPresentation, NOT in a
  // StatusStore section: a lone session/title update produces a
  // content-equal view patch, so the store must NOT notify (no churn) — yet
  // the bar must still follow the new/removed title.
  const store = new StatusStore(emptyStatusSnapshot())
  const vt = new VirtualTerminal(120, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { statusStore: store })
  startedApps.add(app)
  app.start()
  const subject = { kind: 'subagent', id: 'child-1', label: 'research', mode: 'continuable', activity: 'running' } as const
  const commitTitle = (title: string): void => {
    app.commitDisplaySubject({ view: { subject } }, {}, {
      sessionId: 'child-1', workspaceRoot: '/c', title, todos: [], goal: undefined,
    })
  }
  enterChildDisplaySubject(app, {
    id: 'child-1', label: 'research', mode: 'continuable', activity: 'running',
    cwd: '/c', turns: 1, steps: 1, title: 'Alpha',
  })
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('Alpha'),
    'the initial child title renders (precondition)')
  const revision = store.revision()
  commitTitle('Beta')
  await vt.waitForRender()
  const updated = vt.getViewport().join('\n')
  assert.ok(updated.includes('Beta'), `a lone title update must reach the bar:\n${updated}`)
  assert.ok(!updated.includes('Alpha'), `the old title must leave the bar:\n${updated}`)
  assert.equal(store.revision(), revision, 'a title-only change must not churn the store')
  commitTitle('')
  await vt.waitForRender()
  const cleared = vt.getViewport().join('\n')
  assert.ok(!cleared.includes('Beta'), `a title removal must reach the bar:\n${cleared}`)
  assert.equal(store.revision(), revision, 'a title removal must not churn the store')
  app.stop()
})

test('a positive main schedule count stays out of child snapshots and returns with the main subject commit', async () => {
  const store = new StatusStore(emptyStatusSnapshot())
  const vt = new VirtualTerminal(120, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { statusStore: store })
  startedApps.add(app)
  app.start()
  const seen: StatusSnapshot[] = []
  const unsubscribe = store.subscribe(snapshot => { seen.push(snapshot) })
  app.setScheduledTaskCount(3)
  assert.equal(store.snapshot().activity.scheduledTaskCount, 3)

  enterChildDisplaySubject(app, {
    id: 'child-1', label: 'research', mode: 'continuable', activity: 'running',
    cwd: '/c', turns: 1, steps: 1, title: 'Alpha',
  })
  await vt.waitForRender()
  assert.equal(store.snapshot().view.subject.kind, 'subagent')
  assert.equal(store.snapshot().activity.scheduledTaskCount, undefined,
    'the main schedule count must not leak into a child subject snapshot')

  const revision = store.revision()
  app.commitDisplaySubject({ view: {
    subject: { kind: 'subagent', id: 'child-1', label: 'research', mode: 'continuable', activity: 'running' },
  } }, {}, {
    sessionId: 'child-1', workspaceRoot: '/c', title: 'Beta', todos: [], goal: undefined,
  })
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('Beta'))
  assert.equal(store.revision(), revision, 'a positive main schedule count must not churn title-only child updates')
  assert.equal(store.snapshot().activity.scheduledTaskCount, undefined)

  seen.length = 0
  exitChildDisplaySubject(app, { model: 'p/m', cwd: '/parent-ws', turns: 2, steps: 3 })
  await vt.waitForRender()
  const firstMain = seen.find(snapshot => snapshot.view.subject.kind === 'main')
  assert.ok(firstMain !== undefined, 'the exit commit publishes a main subject snapshot')
  assert.equal(firstMain.activity.scheduledTaskCount, 3,
    'the same main-subject commit restores the scheduled count')
  assert.equal(store.snapshot().activity.scheduledTaskCount, 3)
  unsubscribe()
})

test('the viewer default layout restores display-preset and stays inside the 44-column floor', () => {
  assert.deepEqual(VIEWER_DEFAULT_FOOTER_LAYOUT.rows[0]!.right.map(ref => ref.id), ['display-preset'])
  assert.deepEqual(VIEWER_COMPACT_FOOTER_LAYOUT.rows[0]!.right, [])
  assert.deepEqual(DEFAULT_FOOTER_LAYOUT.rows[0]!.right.map(ref => ref.id), ['plan-state', 'display-preset'])
  const snap = parentSnapshot()
  enterViewer(snap, 'one-shot', 'inactive')
  for (const preset of ['full', 'focus', 'compact'] as const) {
    ;(snap as DeepMutable<StatusSnapshot>).interaction.displayPreset = preset
    const wide = composer.render({ snapshot: snap, layout: VIEWER_DEFAULT_FOOTER_LAYOUT, width: 100, context: CONTEXT })
    assert.ok(wide.split('\n')[0]!.includes(preset), `the viewer default shows the active display preset ${preset}:\n${wide}`)
    const narrow = composer.render({ snapshot: snap, layout: VIEWER_DEFAULT_FOOTER_LAYOUT, width: 44, context: CONTEXT })
    for (const line of narrow.split('\n')) {
      assert.ok(visibleWidth(line) <= 44, `the viewer default must fit 44 columns:\n${line}`)
    }
  }
})

test('a subagent custom layout renders its own reasoning, access and run facts without the main-only items', () => {
  const snap = parentSnapshot()
  enterViewer(snap, 'continuable', 'running')
  const mutable = snap as DeepMutable<StatusSnapshot>
  mutable.access.sandbox = { mode: 'workspace-write' }
  mutable.access.approval = { policy: 'ask' }
  mutable.activity.phase = 'working'
  mutable.activity.queuedCount = 1
  mutable.activity.taskCount = 9
  mutable.activity.childAgentCount = 9
  mutable.activity.scheduledTaskCount = 4
  mutable.activity.questionAttentionCount = 4
  mutable.activity.failedTaskCount = 4
  mutable.collaboration.plan.effective = true
  const text = composer.render({
    snapshot: snap,
    layout: {
      schemaVersion: 1,
      rows: [{
        left: [
          { id: 'reasoning' },
          { id: 'sandbox-mode' },
          { id: 'approval-policy' },
          { id: 'run-state' },
          { id: 'queue' },
          { id: 'plan-state' },
          { id: 'tasks' },
          { id: 'agents' },
          { id: 'ext:*' },
        ],
        right: [],
      }],
    },
    width: 220,
    context: CONTEXT,
  })
  const plain = stripTerminalSequences(text)
  assert.ok(plain.includes('@high'), `the child reasoning effort renders:\n${plain}`)
  assert.ok(plain.includes('workspace-write'), `the child sandbox mode renders:\n${plain}`)
  assert.ok(/(^|\s)ask(\s|$)/.test(plain), `the child approval policy renders:\n${plain}`)
  assert.ok(plain.includes('working'), `the child run phase renders:\n${plain}`)
  assert.ok(plain.includes('1 queued'), `the child queue count renders:\n${plain}`)
  assert.ok(!plain.includes('[plan]'), `the main-only plan state stays hidden:\n${plain}`)
  assert.ok(!plain.includes('[EXT]'), `the main-only extension bridge stays hidden:\n${plain}`)
  assert.ok(!plain.includes('tracked jobs'), `the main task badge stays hidden:\n${plain}`)
  assert.ok(!plain.includes('agents'), `the main child-agent badge stays hidden:\n${plain}`)
  assert.ok(!plain.includes('parent'), `the parent model must not leak:\n${plain}`)
  assert.ok(!plain.includes('[yolo]'), `the parent permission must not leak:\n${plain}`)
})

test('the default viewer footer paints display-preset and follows the active display preset', async () => {
  const vt = new VirtualTerminal(120, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  startedApps.add(app)
  app.start()
  enterChildDisplaySubject(app, {
    id: 'child-1', label: 'research', mode: 'one-shot', activity: 'inactive',
    cwd: '/child-ws', turns: 1, steps: 1, model: { provider: 'deepseek', model: 'child-model' },
  })
  await vt.waitForRender()
  const footerRow = (): string => vt.getViewport()
    .map(row => stripTerminalSequences(row).trimEnd())
    .filter(row => row.includes('child-ws') && row.includes('deepseek/child-model'))
    .at(-1) ?? ''
  assert.ok(footerRow().endsWith('full'), `the viewer footer must paint display-preset:\n${footerRow()}`)
  assert.equal(app.setDisplayPreset('compact').kind, 'applied')
  await vt.waitForRender()
  assert.ok(footerRow().endsWith('compact'), `the viewer footer must follow the display preset:\n${footerRow()}`)
  assert.equal(app.setDisplayPreset('full').kind, 'applied')
  await vt.waitForRender()
  assert.ok(footerRow().endsWith('full'))
  app.stop()
})

test('a subagent display subject derives its own activity and never leaks main working, compaction or task counts', async () => {
  const store = new StatusStore(emptyStatusSnapshot())
  const vt = new VirtualTerminal(120, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { statusStore: store })
  startedApps.add(app)
  app.start()
  app.setWorking(true)
  app.setBusy(true)
  app.setCompactionPhase('summarizing')
  app.setTaskSummary({ runningAgents: 3, totalAgents: 4, runningJobs: 4, totalJobs: 5, failedAttention: 2, failedTotal: 3 })
  app.setScheduledTaskCount(2)
  app.setQuestionAttention(1)
  app.setTodoSummary([{ content: 'PARENT-TODO', status: 'in_progress' }])
  assert.equal(store.snapshot().activity.phase, 'compacting', 'precondition: the main subject shows its own compaction')

  const child = {
    id: 'child-1', label: 'research', mode: 'continuable' as const,
    cwd: '/child-ws', turns: 1, steps: 1,
    todos: [{ content: 'CHILD-TODO', status: 'in_progress' as const }],
  }
  enterChildDisplaySubject(app, { ...child, activity: 'inactive' })
  await vt.waitForRender()
  let activity = store.snapshot().activity
  assert.equal(store.snapshot().view.subject.kind, 'subagent')
  assert.equal(activity.phase, 'idle')
  assert.equal(activity.busy, false)
  assert.equal(activity.taskCount, 0)
  assert.equal(activity.childAgentCount, 0)
  assert.equal(activity.queuedCount, 0)
  assert.equal(activity.scheduledTaskCount, undefined)
  assert.equal(activity.taskTotalCount, undefined)
  assert.equal(activity.childAgentTotalCount, undefined)
  assert.equal(activity.failedTaskCount, undefined)
  assert.equal(activity.questionAttentionCount, undefined)
  assert.equal(activity.todoCount, 1)
  assert.ok(!vt.getViewport().join('\n').includes('Compacting'), 'the main compaction row must not leak into the idle child viewer')

  enterChildDisplaySubject(app, { ...child, activity: 'running' })
  await vt.waitForRender()
  activity = store.snapshot().activity
  assert.equal(activity.phase, 'working')
  assert.equal(activity.busy, true)
  assert.equal(activity.taskCount, 0, 'a running child never adopts the main task counts')

  exitChildDisplaySubject(app, { model: 'p/m', cwd: '/parent-ws', turns: 2, steps: 3 })
  await vt.waitForRender()
  activity = store.snapshot().activity
  assert.equal(activity.phase, 'compacting', 'the main activity returns with its own compaction fact')
  assert.equal(activity.busy, true)
  assert.equal(activity.taskCount, 4)
  assert.equal(activity.childAgentCount, 3)
  assert.equal(activity.scheduledTaskCount, 2)
  assert.equal(activity.questionAttentionCount, 1)
  app.stop()
})

test('a continuable subagent shows the leader which-key hint while a read-only subagent shows none', async () => {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  startedApps.add(app)
  app.start()
  app.keybindingsManager().setUserConfiguration(parseUserKeybindings({
    leader: 'ctrl+x',
    bindings: { 'app.transcript.toggleFullscreen': '<leader>n' },
  }))
  await vt.waitForRender()
  enterChildDisplaySubject(app, {
    id: 'child-1', label: 'research', mode: 'continuable', activity: 'running',
    cwd: '/child-ws', turns: 1, steps: 1,
  })
  await vt.waitForRender()
  vt.sendInput('\x18')
  await vt.waitForRender()
  assert.ok(vt.getViewport().join('\n').includes('Leader: waiting for key'),
    'a continuable viewer shows its pending leader hint')
  assert.equal(app.keybindingsManager().leaderMachine()?.pending, true)

  exitChildDisplaySubject(app, { model: 'p/m', cwd: '/parent-ws', turns: 1, steps: 1 })
  await vt.waitForRender()
  enterChildDisplaySubject(app, {
    id: 'child-2', label: 'readonly', mode: 'one-shot', activity: 'inactive',
    cwd: '/child-ws', turns: 1, steps: 1,
  })
  await vt.waitForRender()
  vt.sendInput('\x18')
  await vt.waitForRender()
  assert.equal(app.keybindingsManager().leaderMachine()?.pending, false,
    'the read-only viewer consumes the leader prefix')
  assert.ok(!vt.getViewport().join('\n').includes('Leader: waiting for key'),
    'a read-only viewer never shows the leader hint')
  app.stop()
})
