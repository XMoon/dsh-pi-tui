/**
 * Interactive (continuable) subagent viewer acceptance tests (plan M1–M3):
 * the editor is LIVE in a continuable viewer, Enter submits through
 * onSubagentSubmit (never the parent's onSubmit/steer/queue), the child
 * draft is isolated from the main draft and retained across visits, and
 * failed sends restore the text into the child's own slot without
 * polluting a switched/closed viewer.
 * @module @xmoon76/dsh-pi-tui/subagent-viewer-interactive.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test, vi } from 'vitest'
import {
  isEmptyAcceleratedViewerSubmit,
  TuiApp,
  type OwnedRunner,
  type SubagentViewerTarget,
  type TuiAppEventsBase,
} from '../../src/tui-app.ts'
import { viewerActionCapability } from '../../src/app/surface/viewer-policy.ts'
import type { TuiAction } from '../../src/extension/public-types.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { runOwned } from '../../src/runtime/process/tasks.ts'
import type { TranscriptMessage } from '../../src/transcript.ts'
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

const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
const owned: OwnedRunner = (label, task, options) => {
  runOwned(label, task, { ...options, diag })
}

const continuable = (overrides: Partial<SubagentViewerTarget> = {}): SubagentViewerTarget => ({
  parentSessionId: 'session-main',
  childSessionId: 'child-1',
  label: 'research',
  mode: 'continuable',
  activity: 'inactive',
  ...overrides,
})

const oneShot = (overrides: Partial<SubagentViewerTarget> = {}): SubagentViewerTarget => ({
  parentSessionId: 'session-main',
  childSessionId: 'child-1',
  label: 'research',
  mode: 'one-shot',
  activity: 'running',
  ...overrides,
})

test('viewer submit classification routes whitespace accelerated input to steer-all', () => {
  assert.equal(isEmptyAcceleratedViewerSubmit('', 'accelerated'), true)
  assert.equal(isEmptyAcceleratedViewerSubmit('   ', 'accelerated'), true)
  assert.equal(isEmptyAcceleratedViewerSubmit('!', 'accelerated'), false)
  assert.equal(isEmptyAcceleratedViewerSubmit('   ', 'enter'), false)
  assert.equal(isEmptyAcceleratedViewerSubmit('   ', 'explicit-queue'), false)
})

/** A bare app whose events are the CALLER's (a fresh object per test —
 * the harness never mutates the app's private state). */
async function startApp(
  events: {
    onSubmit?: (text: string) => void
    onExit?: () => void
    onSingleEscape?: () => boolean | void
    onSteer?: (text: string) => void
    onAcceleratedSubmit?: (text: string) => void
    onSubagentSubmit?: (request: { parentSessionId: string; childSessionId: string; text: string; gesture: 'enter' | 'accelerated' | 'explicit-queue' }) => void
    onFooterModelOpen?: () => void
    openExternalEditor?: (draft: string) => Promise<string>
  } = {},
): Promise<{ vt: VirtualTerminal; app: TuiApp }> {
  const vt = new VirtualTerminal(80, 24)
  const baseEvents: TuiAppEventsBase = {
    // The accelerated chord is a submission REQUEST (the runner resolves its
    // delivery mode): the harness splits it out for the chord assertions.
    onSubmit: (text, request) => {
      if (request === 'accelerated') { events.onAcceleratedSubmit?.(text); return }
      events.onSubmit?.(text)
    },
    onExit: events.onExit ?? (() => {}),
    onSingleEscape: events.onSingleEscape,
    onSteer: events.onSteer,
    onSubagentSubmit: events.onSubagentSubmit,
  }
  const app = new TuiApp(vt, events.openExternalEditor === undefined
    ? baseEvents
    : { ...baseEvents, openExternalEditor: events.openExternalEditor, runOwned: owned },
  events.onFooterModelOpen === undefined ? {} : { onFooterModelOpen: events.onFooterModelOpen })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  return { vt, app }
}

test('a continuable viewer opens an EDITABLE editor with the child placeholder hint', async () => {
  const { vt, app } = await startApp()
  app.setViewerMode(continuable())
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  // The retired header badge is gone; the subject bar renders only once the
  // runner commits the child as the display subject (covered by the
  // footer/subject-bar suites), not on a bare setViewerMode.
  assert.ok(!view.includes('[viewing subagent'), `the retired header badge must never render:\n${view}`)
  assert.ok(view.includes('Message research'), `empty-draft placeholder missing:\n${view}`)
  // Typing edits the CHILD draft (and hides the placeholder).
  vt.sendInput('hello child')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'hello child')
  view = vt.getViewport().join('\n')
  assert.ok(!view.includes('Message research'), `placeholder must vanish once the draft is non-empty:\n${view}`)
  app.stop()
})

test('the child draft never mixes with the main draft: enter/exit round-trips both', async () => {
  const { vt, app } = await startApp()
  app.setDraft('main draft abc')
  await vt.waitForRender()
  assert.equal(app.mainDraft(), 'main draft abc', 'the main owner draft is readable before the viewer')
  // Enter the continuable viewer: the editor shows the (empty) child draft.
  app.setViewerMode(continuable())
  await vt.waitForRender()
  assert.equal(app.getDraft(), '', 'the main draft must NOT appear in the child editor')
  // SB-3: the archive posture reads the MAIN owner draft, never the visible
  // child draft. A nonempty main draft parked under an empty viewer must stay
  // visible to that read (otherwise an external archive could detach A and
  // lose it).
  assert.equal(app.mainDraft(), 'main draft abc',
    'the parked MAIN draft stays readable while the viewer owns the editor')
  vt.sendInput('child draft xyz')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'child draft xyz')
  assert.equal(app.mainDraft(), 'main draft abc', 'typing in the child never mutates the main draft read')
  // Exit: the main draft returns; the child draft is parked.
  app.setViewerMode(undefined)
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'main draft abc', 'the main draft must be restored exactly')
  assert.equal(app.mainDraft(), 'main draft abc', 'the main read follows the restored owner draft')
  // Re-enter the SAME child: the unsent child draft is back.
  app.setViewerMode(continuable())
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'child draft xyz', 'the child draft must be retained on re-entry')
  app.setViewerMode(undefined)
  app.stop()
})

test('Enter in a continuable viewer submits to onSubagentSubmit — never the parent', async () => {
  const parentSubmits: string[] = []
  const childSubmits: Array<{ parentSessionId: string; childSessionId: string; text: string }> = []
  const { vt, app } = await startApp({
    onSubmit: (text) => parentSubmits.push(text),
    onSubagentSubmit: (request) => childSubmits.push(request),
  })
  app.setViewerMode(continuable())
  await vt.waitForRender()
  vt.sendInput('focus on cancellation')
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.deepEqual(childSubmits, [{
    parentSessionId: 'session-main',
    childSessionId: 'child-1',
    text: 'focus on cancellation',
    gesture: 'enter',
  }], 'Enter must deliver exactly one subagent follow-up')
  assert.deepEqual(parentSubmits, [], 'the parent onSubmit must never fire from the viewer')
  assert.equal(app.getDraft(), '', 'the child draft clears after a submit (the runner restores on rejection)')
  // An EMPTY draft does not submit.
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.equal(childSubmits.length, 1, 'an empty draft must not submit')
  app.stop()
})

test('the accelerated steer gesture targets the interactive child, not the parent', async () => {
  const steered: string[] = []
  const childSubmits: unknown[] = []
  const accelerated: string[] = []
  const singleEscapes: number[] = []
  const { vt, app } = await startApp({
    onSteer: (text) => steered.push(text),
    onAcceleratedSubmit: (text) => accelerated.push(text),
    onSubagentSubmit: (request) => childSubmits.push(request),
    onSingleEscape: () => { singleEscapes.push(1); return true },
  })
  app.setViewerMode(continuable())
  await vt.waitForRender()
  vt.sendInput('draft text')
  await vt.waitForRender()
  // Ctrl+S is the accelerated gesture: it is consumed by the viewer and
  // retargeted to the child, never the parent.
  vt.sendInput('\x13') // ctrl+s
  await vt.waitForRender()
  vt.sendInput('\x1b[13;5u') // kitty ctrl+enter
  await vt.waitForRender()
  // Alt+↑ (dequeue), Shift+Tab (permission) and keyboard exit too.
  vt.sendInput('\x1b[1;3A') // alt+up
  await vt.waitForRender()
  vt.sendInput('\x1b[Z') // shift+tab
  await vt.waitForRender()
  vt.sendInput('\x03') // ctrl+c
  await vt.waitForRender()
  assert.deepEqual(steered, [], 'Ctrl+S must never steer the parent from the viewer')
  assert.deepEqual(accelerated, [], 'Ctrl+Enter must never submit to the parent from the viewer')
  assert.deepEqual(childSubmits, [{
    parentSessionId: 'session-main',
    childSessionId: 'child-1',
    text: 'draft text',
    gesture: 'accelerated',
  }], 'Ctrl+S must submit exactly once to the child as accelerated')
  assert.equal(singleEscapes.length, 0, 'Ctrl+C must not exit (and no accidental Esc)')
  // The child draft clears after the accepted gesture; blocked parent chords
  // do not create a parent side effect.
  assert.equal(app.getDraft(), '')
  // Esc still exits through onSingleEscape.
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(singleEscapes.length, 1, 'Esc must exit the viewer')
  app.stop()
})

test('an empty accelerated submit reaches the child steer-all boundary without an empty prompt', async () => {
  const childSubmits: unknown[] = []
  const { vt, app } = await startApp({
    onSubagentSubmit: (request) => childSubmits.push(request),
  })
  app.setViewerMode(continuable({ activity: 'running' }))
  await vt.waitForRender()
  vt.sendInput('\x13') // ctrl+s with an empty child draft
  await vt.waitForRender()
  assert.deepEqual(childSubmits, [{
    parentSessionId: 'session-main',
    childSessionId: 'child-1',
    text: '',
    gesture: 'accelerated',
  }], 'empty Ctrl+S must reach the child queue-steer boundary')
  app.stop()
})

test('a whitespace-only accelerated child draft still reaches the steer-all boundary', async () => {
  const childSubmits: unknown[] = []
  const { vt, app } = await startApp({
    onSubagentSubmit: (request) => childSubmits.push(request),
  })
  app.setViewerMode(continuable({ activity: 'running' }))
  app.setDraft('   ')
  await vt.waitForRender()
  vt.sendInput('\x13') // ctrl+s with whitespace-only child draft
  await vt.waitForRender()
  assert.deepEqual(childSubmits, [{
    parentSessionId: 'session-main',
    childSessionId: 'child-1',
    text: '   ',
    gesture: 'accelerated',
  }], 'whitespace-only Ctrl+S must not become an empty prompt')
  app.stop()
})

test('explicit queue from a continuable viewer preserves its queue intent for the runner', async () => {
  const childSubmits: unknown[] = []
  const { vt, app } = await startApp({
    onSubagentSubmit: (request) => childSubmits.push(request),
  })
  app.setViewerMode(continuable())
  await vt.waitForRender()
  vt.sendInput('queue this child prompt')
  await vt.waitForRender()
  app.submitDraft('explicit-queue')
  await vt.waitForRender()
  assert.deepEqual(childSubmits, [{
    parentSessionId: 'session-main',
    childSessionId: 'child-1',
    text: 'queue this child prompt',
    gesture: 'explicit-queue',
  }], 'the explicit queue gesture must cross the viewer boundary unchanged')
  assert.equal(app.getDraft(), '')
  app.stop()
})

test('a one-shot viewer cannot submit through the host path either (hard reject)', async () => {
  const parentSubmits: string[] = []
  const childSubmits: unknown[] = []
  const { vt, app } = await startApp({
    onSubmit: (text) => parentSubmits.push(text),
    onSubagentSubmit: (request) => childSubmits.push(request),
  })
  app.setViewerMode(oneShot())
  await vt.waitForRender()
  // Enter is consumed by the read-only guard; submitDraft (the plugin
  // path) is a defensive hard reject.
  vt.sendInput('x')
  vt.sendInput('\r')
  await vt.waitForRender()
  app.submitDraft('enter')
  await vt.waitForRender()
  assert.deepEqual(parentSubmits, [])
  assert.deepEqual(childSubmits, [])
  app.stop()
})

test('a NESTED continuable child is read-only from the root (plan §6.10)', async () => {
  // depth > 1 is read-only even when the child's MODE is continuable: the
  // nested descendant belongs to its exact parent, never to the root. The
  // viewer must show the REAL mode with the nested authority, and neither
  // Enter nor the plugin submit path may ever reach the child.
  const parentSubmits: string[] = []
  const childSubmits: unknown[] = []
  const { vt, app } = await startApp({
    onSubmit: (text) => parentSubmits.push(text),
    onSubagentSubmit: (request) => childSubmits.push(request),
  })
  app.setViewerMode({
    parentSessionId: 'session-main',
    childSessionId: 'session-grandchild',
    label: 'deep research',
    mode: 'continuable',
    activity: 'inactive',
    access: 'readonly-nested',
  })
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('nested · read-only'), `nested read-only must be advertised:\n${view}`)
  assert.ok(view.includes('continuable'), `the real mode must stay visible:\n${view}`)
  vt.sendInput('x')
  vt.sendInput('\r')
  await vt.waitForRender()
  app.submitDraft('enter')
  await vt.waitForRender()
  assert.deepEqual(parentSubmits, [], 'nested viewer must never submit to the parent')
  assert.deepEqual(childSubmits, [], 'nested viewer must never submit to the grandchild from the root')
  app.stop()
})

test('a stale send (close → reopen the SAME child) restores MAP-ONLY, never the visible editor', async () => {
  const { vt, app } = await startApp({ onSubagentSubmit: () => {} })
  app.setViewerMode(continuable())
  await vt.waitForRender()
  vt.sendInput('foo')
  await vt.waitForRender()
  // Submit, then close and REOPEN the same child while the send is in
  // flight: the reopened viewer is a NEW viewer session (its generation
  // moved on), so the late rejection must not touch its visible editor —
  // even though the child id is identical.
  vt.sendInput('\r')
  await vt.waitForRender()
  app.setViewerMode(undefined)
  await vt.waitForRender()
  app.setViewerMode(continuable())
  await vt.waitForRender()
  vt.sendInput('bar')
  await vt.waitForRender()
  app.restoreSubagentDraft('child-1', 'foo')
  await vt.waitForRender()
  assert.equal(app.seatTextForTest(), 'bar', 'the reopened viewer\u2019s visible editor must stay unpolluted')
  assert.equal(app.getDraft(), 'bar', 'getDraft reads the VISIBLE editor (the current session\u2019s truth)')
  // The stale merge lives in the child's slot: re-entering later shows it.
  app.setViewerMode(undefined)
  await vt.waitForRender()
  app.setViewerMode(continuable())
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'bar\n\nfoo')
  app.setViewerMode(undefined)
  app.stop()
})

test('a send that outlives a viewer switch restores into the OLD child slot only', async () => {
  const { vt, app } = await startApp()
  app.setViewerMode(continuable({ childSessionId: 'child-1' }))
  await vt.waitForRender()
  app.setViewerMode(continuable({ childSessionId: 'child-2', label: 'audit' }))
  await vt.waitForRender()
  vt.sendInput('new child draft')
  await vt.waitForRender()
  // The child-1 send failed AFTER the viewer switched: the text must land
  // in child-1's slot, never in the current surface.
  app.restoreSubagentDraft('child-1', 'old submission')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'new child draft', 'the current viewer must stay unpolluted')
  // Re-enter child-1: the restored text is there (merged with whatever
  // child-1 held — the cleared submit draft).
  app.setViewerMode(undefined)
  await vt.waitForRender()
  app.setViewerMode(continuable({ childSessionId: 'child-1' }))
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'old submission')
  app.stop()
})

test('a replacement editor that edits through its OWN handleInput submits the LATEST visible text', async () => {
  // The plugin editor mutates its buffer through its public handleInput
  // (semantic events) — the host onChange mirror never fires, so the
  // per-child slot lags. getDraft() must read the VISIBLE editor as the
  // authority, or a submit would send the stale slot text and lose the
  // user's latest input (round-3 finding 1).
  const { EditorRegistry } = await import('../../src/extension/internal/editor-registry.ts')
  const vt = new VirtualTerminal(80, 24)
  const registry = new EditorRegistry()
  let pluginText = ''
  const submits: Array<{ text: string }> = []
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onSubagentSubmit: (request) => submits.push(request),
  }, { editorRegistry: registry })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  registry.register({ id: 'vim', priority: 0, create: () => ({
    component: { kind: 'text', spans: [{ text: 'vim' }] },
    getText: () => pluginText,
    setText: (text) => { pluginText = text },
    handleInput: (event) => {
      if (event.kind === 'key' && event.key.key === 'x') {
        pluginText += 'x'
        return true
      }
      return false
    },
    getCursor: () => 0,
    setCursor: () => {},
    focused: true,
    dispose: () => {},
  }) }, 'plugin')
  app.reconcileEditorNow()
  await vt.waitForRender()
  app.setViewerMode(continuable())
  await vt.waitForRender()
  app.setEditorText('old')
  await vt.waitForRender()
  // The plugin edits through its OWN handleInput ('x' key) — the host
  // onChange never fires, so the per-child slot still holds 'old'.
  vt.sendInput('x')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'oldx', 'getDraft must read the VISIBLE editor in a continuable viewer')
  app.submitDraft('enter')
  await vt.waitForRender()
  assert.deepEqual(submits, [{ parentSessionId: 'session-main', childSessionId: 'child-1', text: 'oldx', gesture: 'enter' }], 'the latest visible text reaches the exact child')
  assert.equal(app.getDraft(), '')
  app.setViewerMode(undefined)
  app.setViewerMode(continuable())
  await vt.waitForRender()
  assert.equal(app.getDraft(), '', 'the accepted submit cleared the parked child slot too')
  app.stop()
})

test('parking keeps NEW replacement-editor text even when it is a SUBSTRING of the slotted map', async () => {
  // The plugin edited the draft down (abcdef → cdef) without the host
  // onChange mirror: parking must keep the CURRENT text, not classify it
  // as "already known" because it is a substring of the slotted value.
  const { EditorRegistry } = await import('../../src/extension/internal/editor-registry.ts')
  const vt = new VirtualTerminal(80, 24)
  const registry = new EditorRegistry()
  let pluginText = ''
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { editorRegistry: registry })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  registry.register({ id: 'vim', priority: 0, create: () => ({
    component: { kind: 'text', spans: [{ text: 'vim' }] },
    getText: () => pluginText,
    setText: (text) => { pluginText = text },
    getCursor: () => 0,
    setCursor: () => {},
    focused: true,
    dispose: () => {},
  }) }, 'plugin')
  app.reconcileEditorNow()
  await vt.waitForRender()
  app.setViewerMode(continuable())
  await vt.waitForRender()
  app.setEditorText('abcdef')
  await vt.waitForRender()
  // The plugin buffer shrinks (deletions) — host onChange never fires.
  pluginText = 'cdef'
  app.setViewerMode(undefined)
  await vt.waitForRender()
  // Re-enter: BOTH texts must be present (the map kept the older, the
  // visible parked the newer — nothing lost).
  app.setViewerMode(continuable())
  await vt.waitForRender()
  const draft = app.getDraft()
  assert.equal(draft, 'abcdef\n\ncdef', 'both the prior slot and the actual shortened editor buffer survive parking')
  app.stop()
})

test('the footer switches to the viewed child\u2019s identity and back on exit', async () => {
  const { vt, app } = await startApp()
  app.setStatus({ model: 'parent-model', cwd: '/parent', branch: '', turns: 9, steps: 9 })
  await vt.waitForRender()
  app.setViewerMode(continuable())
  await vt.waitForRender()
  // M1: the footer composes the child's stats line from the structured usage
  // facts of the display subject's own commit.
  enterChildDisplaySubject(app, {
    id: 'child-1', label: 'research', mode: 'continuable', activity: 'running',
    cwd: '/child-workspace', turns: 3, steps: 5,
    usage: {
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      performance: { llmMs: 12300, firstTokenMs: 12_300, tokensPerSec: 0 },
      turns: 3,
      steps: 5,
    },
  })
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  // The child identity lives in the subject bar; the viewer footer carries
  // the child's OWN usage facts (the model/identity is not duplicated).
  assert.ok(view.includes('‹ back'), `the subject-bar navigation is missing:\n${view}`)
  assert.ok(view.includes('research'), `child label missing from the subject bar:\n${view}`)
  assert.ok(view.includes('t3/s5'), `child turn/step counters missing:\n${view}`)
  assert.ok(view.includes('TTFB 12.3s'), `child stats line missing:\n${view}`)
  assert.ok(!view.includes('parent-model'), `the parent model must not leak into the viewer footer:\n${view}`)
  // Clearing restores the parent footer (the runner's exitView commits the
  // main display subject atomically).
  exitChildDisplaySubject(app, { model: 'parent-model', cwd: '/parent', turns: 9, steps: 9 })
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('parent-model'), `the parent footer must return:\n${view}`)
  assert.ok(!view.includes('‹ back'), `the subject bar must clear on exit:\n${view}`)
  assert.ok(!view.includes('[subagent'), `the retired viewer badge must never render:\n${view}`)
  app.stop()
})

test('the viewer footer never shows the parent keyboard exit hint (round-1 finding)', async () => {
  // The parent arms the exit window (Ctrl+C on a non-empty draft), then
  // the user opens a viewer before the timer expires: parent exit requests
  // are inert inside the viewer, so the confirmation hint must never render
  // there — the child's stats line shows instead.
  const { vt, app } = await startApp()
  vt.sendInput('\x03') // Ctrl+C arms the parent exit window
  await vt.waitForRender()
  assert.match(vt.getViewport().join('\n'), /Press Ctrl\+C again to exit/u, 'the parent exit hint was actually armed')
  app.setViewerMode(continuable())
  await vt.waitForRender()
  enterChildDisplaySubject(app, {
    id: 'child-1', label: 'research', mode: 'continuable', activity: 'running',
    cwd: '', turns: 1, steps: 1,
    usage: {
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      performance: { llmMs: 12300, firstTokenMs: 12_300, tokensPerSec: 0 },
      turns: 1,
      steps: 1,
    },
  })
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(!view.includes('again to exit'), `the parent exit hint must never leak into the viewer footer:\n${view}`)
  assert.ok(view.includes('TTFB 12.3s'), `the child stats line must show instead:\n${view}`)
  exitChildDisplaySubject(app)
  app.stop()
})

test('a plugin keybinding still REACHES the runner inside a continuable viewer (the capability gate is the guard)', async () => {
  // The raw-key guard consumes the parent chords, but a plugin binding
  // for a non-reserved chord (Ctrl+Alt+X) is routed through even while
  // viewing — the SEMANTIC gate in the runner (viewerActionCapability)
  // is what must block its parent side effects. This test pins the
  // ROUTING half: the action arrives, so the gate is the only defense.
  const actions: string[] = []
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onExtensionAction: (action) => actions.push(action),
  }, {
    pluginActionFor: (key) => {
      if (key.key === 'x' && key.ctrl && key.alt) return 'cancel-activity'
      return undefined
    },
  })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  app.setViewerMode(continuable())
  await vt.waitForRender()
  vt.sendInput('\x1b\x18') // Ctrl+Alt+X
  await vt.waitForRender()
  assert.deepEqual(actions, ['cancel-activity'],
    'the semantic action must reach the runner even inside the viewer (the gate blocks it there)')
  app.setViewerMode(undefined)
  app.stop()
})


test('semantic plugin actions admit only child or surface-local routes while viewing', () => {
  const allowed: TuiAction[] = ['submit-draft', 'queue-draft', 'toggle-fullscreen', 'open-search']
  const blocked: TuiAction[] = ['steer-draft', 'cancel-activity', 'cycle-permission']
  for (const action of [...allowed, ...blocked]) assert.equal(viewerActionCapability(action, undefined), true)
  for (const target of [continuable(), oneShot()]) {
    for (const action of allowed) assert.equal(viewerActionCapability(action, target), true, action)
    for (const action of blocked) assert.equal(viewerActionCapability(action, target), false, action)
  }
})

test('bare /model in an interactive viewer opens the child model picker instead of sending to the child', async () => {
  const parentSubmits: string[] = []
  const childSubmits: unknown[] = []
  const opens: number[] = []
  const { vt, app } = await startApp({
    onSubmit: (text) => parentSubmits.push(text),
    onSubagentSubmit: (request) => childSubmits.push(request),
    onFooterModelOpen: () => { opens.push(1) },
  })
  app.setViewerMode(continuable())
  await vt.waitForRender()
  vt.sendInput('/model')
  await vt.waitForRender()
  assert.equal(app.getDraft(), '/model')
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.equal(app.getDraft(), '', 'Enter clears the intercepted child draft')
  assert.deepEqual(childSubmits, [], 'the literal /model never reached the child prompt')
  assert.deepEqual(parentSubmits, [], 'the parent command never fired from the viewer')
  assert.deepEqual(opens, [1], 'the exact bare /model opened the model picker once')
  assert.equal(app.getDraft(), '', 'the child draft was cleared by the interception')
  // The per-child slot is empty too: closing and reopening shows no stale text.
  app.setViewerMode(undefined)
  await vt.waitForRender()
  app.setViewerMode(continuable())
  await vt.waitForRender()
  assert.equal(app.getDraft(), '')
  app.setViewerMode(undefined)

  // Text merely containing /model is not intercepted: the viewer's own submit
  // path remains the only route.
  app.setViewerMode(continuable())
  await vt.waitForRender()
  vt.sendInput('look at /model')
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.equal(opens.length, 1, 'text merely containing /model is not intercepted')
  assert.equal(childSubmits.length, 1, 'ordinary child text still goes to the child')

  // An explicit queue gesture is not the Enter-only bare /model interception.
  app.setEditorText('/model')
  await vt.waitForRender()
  app.submitDraft('explicit-queue')
  await vt.waitForRender()
  assert.equal(opens.length, 1, 'explicit-queue does not open the picker')
  assert.equal(childSubmits.length, 2, 'the explicit-queue gesture reaches the child')

  // Shell-mode input is never the bare prompt-mode /model command.
  vt.sendInput('!')
  await vt.waitForRender()
  assert.equal(app.inputModeForTest(), 'shell-context')
  vt.sendInput('/model')
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.equal(opens.length, 1, 'shell-mode /model never opens the picker')
  assert.equal(childSubmits.length, 3, 'shell-mode /model reaches the child as shell input')
  const lastChild = (childSubmits as unknown[]).at(-1) as { text: string } | undefined
  assert.equal(lastChild?.text, '!/model')
  app.setViewerMode(undefined)
  app.stop()
})

test('a one-shot viewer ignores the bare /model submit path', async () => {
  const childSubmits: unknown[] = []
  const opens: number[] = []
  const { vt, app } = await startApp({
    onSubagentSubmit: (request) => childSubmits.push(request),
    onFooterModelOpen: () => { opens.push(1) },
  })
  app.setViewerMode(oneShot())
  app.setEditorText('/model')
  await vt.waitForRender()
  assert.equal(app.getDraft(), '/model', 'the preserved one-shot draft really carries the bare command')
  app.submitDraft('enter')
  assert.deepEqual(opens, [], 'one-shot viewers never open the child model picker')
  assert.deepEqual(childSubmits, [])
  assert.equal(app.getDraft(), '/model', 'the read-only viewer never clears or submits its draft')
  app.setViewerMode(undefined)
  app.stop()
})

test('Ctrl+T toggles the viewed child todo panel in interactive and read-only viewers', async () => {
  for (const target of [
    continuable(),
    oneShot(),
    continuable({ childSessionId: 'child-nested', label: 'nested research', access: 'readonly-nested' }),
  ]) {
    const { vt, app } = await startApp()
    app.setTodoSummary([{ content: 'parent todo', status: 'in_progress' }])
    app.setViewerMode(target)
    app.commitDisplaySubject(
      {
        view: {
          subject: {
            kind: 'subagent',
            id: target.childSessionId,
            label: target.label,
            mode: target.mode,
            activity: target.activity,
          },
        },
      } as never,
      {},
      {
        sessionId: target.childSessionId,
        workspaceRoot: '/child-ws',
        title: target.label,
        todos: [{ content: 'child todo', status: 'in_progress' }],
        goal: undefined,
      },
    )
    await vt.waitForRender()
    assert.equal(app.isTodoPanelVisible(), false)

    vt.sendInput('\x14') // Ctrl+T
    await vt.waitForRender()
    assert.equal(app.isTodoPanelVisible(), true, `${target.label}: Ctrl+T opens the todo panel`)
    const view = vt.getViewport().join('\n')
    assert.ok(view.includes('child todo'), `${target.label}: the panel shows the viewed child's todos:\n${view}`)
    assert.equal(view.includes('parent todo'), false, `${target.label}: the parent todo list stays out of the viewer`)

    vt.sendInput('\x14')
    await vt.waitForRender()
    assert.equal(app.isTodoPanelVisible(), false, `${target.label}: Ctrl+T closes the todo panel`)
    app.setViewerMode(undefined)
    app.dispose()
  }
})

test('Alt+T toggles child Thinking detail in interactive and read-only viewers', async () => {
  for (const target of [
    continuable(),
    oneShot(),
    continuable({ childSessionId: 'child-nested', label: 'nested research', access: 'readonly-nested' }),
  ]) {
    const { vt, app } = await startApp()
    const messages: TranscriptMessage[] = [
      { kind: 'thinking', turn: 0, text: 'child thought alpha\nchild thought omega' },
      { kind: 'assistant', turn: 0, text: 'child answer' },
    ]
    app.setViewerMode(target)
    app.setThinkingExpanded(false)
    app.setTranscript(messages)
    await vt.waitForRender()
    assert.equal(app.isThinkingExpanded(), false)

    vt.sendInput('\x1bt') // Alt+T
    await vt.waitForRender()
    assert.equal(app.isThinkingExpanded(), true, `${target.label}: Alt+T expands thinking detail`)
    assert.ok(vt.getViewport().join('\n').includes('child thought omega'),
      `${target.label}: the expanded child Thinking body is rendered`)

    vt.sendInput('\x1bt')
    await vt.waitForRender()
    assert.equal(app.isThinkingExpanded(), false, `${target.label}: Alt+T collapses thinking detail`)
    app.setViewerMode(undefined)
    app.dispose()
  }
})

test('app.editor.external edits a continuable child draft and persists it in the child slot', async () => {
  const launches: string[] = []
  let release!: (text: string) => void
  const gate = new Promise<string>(resolve => { release = resolve })
  const { vt, app } = await startApp({
    openExternalEditor: async (draft) => {
      launches.push(draft)
      return await gate
    },
  })
  app.setDraft('main draft')
  app.setViewerMode(continuable())
  await vt.waitForRender()
  vt.sendInput('child draft')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'child draft')
  assert.equal(app.mainDraft(), 'main draft')

  vt.sendInput('\x07') // Ctrl+G
  await vi.waitFor(() => assert.deepEqual(launches, ['child draft'],
    'the child draft, not the main draft, reaches the external editor'))
  assert.equal(app.mainDraft(), 'main draft', 'the external editor leave the parked main draft untouched')
  release('edited child')
  await vi.waitFor(() => assert.equal(app.getDraft(), 'edited child',
    'the saved edit writes back into the visible child editor'))
  assert.equal((app as unknown as { subagentDrafts: Map<string, string> }).subagentDrafts.get('child-1'),
    'edited child', 'the saved edit synchronizes into the child-owned draft slot')

  app.setViewerMode(undefined)
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'main draft', 'leaving the viewer restores the untouched main draft')
  app.setViewerMode(continuable())
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'edited child', 're-entering the child restores the edited child draft')
  app.setViewerMode(undefined)
  app.stop()
})

test('read-only and nested viewers hard-reject the external editor from key and direct calls', async () => {
  for (const target of [
    oneShot(),
    continuable({ childSessionId: 'child-nested', label: 'nested research', access: 'readonly-nested' }),
  ]) {
    const launches: string[] = []
    const { vt, app } = await startApp({
      openExternalEditor: async (draft) => {
        launches.push(draft)
        return 'should not happen'
      },
    })
    app.setViewerMode(target)
    await vt.waitForRender()
    const placeholder = app.getDraft()
    vt.sendInput('\x07') // Ctrl+G must be inert
    await vt.waitForRender()
    await app.launchExternalEditor() // direct entry must refuse too
    await vt.waitForRender()
    assert.deepEqual(launches, [], `${target.label}: the external editor is never launched`)
    assert.equal(app.getDraft(), placeholder, `${target.label}: the read-only placeholder is never edited`)
    app.setViewerMode(undefined)
    app.dispose()
  }
})

test('an in-flight external editor write-back is discarded by auto-pop and child switch', async () => {
  // Auto-pop (viewer exit): the main draft restored on exit must never be
  // overwritten by the child editor's late saved text.
  {
    const launches: string[] = []
    let release!: (text: string) => void
    const gate = new Promise<string>(resolve => { release = resolve })
    const { vt, app } = await startApp({
      openExternalEditor: async (draft) => {
        launches.push(draft)
        return await gate
      },
    })
    app.setDraft('main draft')
    app.setViewerMode(continuable())
    await vt.waitForRender()
    vt.sendInput('child draft')
    await vt.waitForRender()
    vt.sendInput('\x07')
    await vi.waitFor(() => assert.deepEqual(launches, ['child draft']))
    app.setViewerMode(undefined)
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'main draft')
    release('stale edit')
    await vi.waitFor(() => assert.equal(
      (app as unknown as { exclusiveTerminalInFlight: boolean }).exclusiveTerminalInFlight, false))
    assert.equal(app.getDraft(), 'main draft', 'the stale child editor result never overwrites main')
    app.setViewerMode(continuable())
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'child draft', 'the original child draft remains intact')
    app.setViewerMode(undefined)
    app.dispose()
  }

  // Child switch: the stale result must not land in the new child's editor.
  {
    const launches: string[] = []
    let release!: (text: string) => void
    const gate = new Promise<string>(resolve => { release = resolve })
    const { vt, app } = await startApp({
      openExternalEditor: async (draft) => {
        launches.push(draft)
        return await gate
      },
    })
    app.setViewerMode(continuable())
    await vt.waitForRender()
    vt.sendInput('child one draft')
    await vt.waitForRender()
    vt.sendInput('\x07')
    await vi.waitFor(() => assert.deepEqual(launches, ['child one draft']))
    app.setViewerMode(continuable({ childSessionId: 'child-2', label: 'audit' }))
    await vt.waitForRender()
    app.setDraft('child two draft')
    release('stale edit')
    await vi.waitFor(() => assert.equal(
      (app as unknown as { exclusiveTerminalInFlight: boolean }).exclusiveTerminalInFlight, false))
    assert.equal(app.getDraft(), 'child two draft', 'the stale result never overwrites the new child draft')
    app.setViewerMode(undefined)
    await vt.waitForRender()
    assert.equal(app.getDraft(), '', 'the untouched main draft is empty')
    app.setViewerMode(continuable())
    await vt.waitForRender()
    assert.equal(app.getDraft(), 'child one draft', 'the old child draft is preserved on re-entry')
    app.setViewerMode(undefined)
    app.dispose()
  }
})

test('no-op viewer and side transitions discard an in-flight external editor write-back', async () => {
  for (const transition of ['viewer', 'side'] as const) {
    let release!: (text: string) => void
    const gate = new Promise<string>(resolve => { release = resolve })
    const { vt, app } = await startApp({
      openExternalEditor: async () => await gate,
    })
    app.setDraft('main draft')
    vt.sendInput('\x07')
    assert.equal((app as unknown as { exclusiveTerminalInFlight: boolean }).exclusiveTerminalInFlight, true)
    if (transition === 'viewer') app.setViewerMode(undefined)
    else app.setSideMode(undefined)
    release('stale edit')
    await vi.waitFor(() => assert.equal(
      (app as unknown as { exclusiveTerminalInFlight: boolean }).exclusiveTerminalInFlight, false))
    assert.equal(app.getDraft(), 'main draft', `${transition}: the no-op transition still fences the write-back`)
    app.dispose()
  }
})

test('switching to a side conversation discards an in-flight external editor write-back', async () => {
  let release!: (text: string) => void
  const gate = new Promise<string>(resolve => { release = resolve })
  const { vt, app } = await startApp({
    openExternalEditor: async () => await gate,
  })
  app.setDraft('main draft')
  vt.sendInput('\x07')
  assert.equal((app as unknown as { exclusiveTerminalInFlight: boolean }).exclusiveTerminalInFlight, true)
  app.setSideMode({ parentSessionId: 'session-main', sideSessionId: 'side-1' })
  app.setDraft('side draft')
  release('stale edit')
  await vi.waitFor(() => assert.equal(
    (app as unknown as { exclusiveTerminalInFlight: boolean }).exclusiveTerminalInFlight, false))
  assert.equal(app.getDraft(), 'side draft', 'the stale main editor result never overwrites the side draft')
  app.setSideMode(undefined)
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'main draft', 'leaving the side restores the untouched main draft')
  app.stop()
})
