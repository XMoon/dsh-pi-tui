/**
 * Terminal focus tracking tests (plan §10.3): the tracker's state
 * machine (default focused, ESC[I/ESC[O flips, markFocused on user
 * activity) and the TuiApp-level interception — a focus report fires
 * the host's onTerminalFocus event and never reaches the keybinding
 * manager or autocomplete; in REGULAR mode the host consumes it before
 * the editor, in FULLSCREEN it passes through to the alt screen's
 * viewport listener (existing X036 pass-through — the focused
 * component may still receive it and ignores it). Ordinary input still
 * flows through the normal pipeline and fires the onUserInput seam.
 * @module @xmoon76/dsh-pi-tui/terminal-focus.test
 */

import assert from 'node:assert/strict'
import { TranscriptFolder } from '../../src/transcript.ts'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { createNotificationRuntime } from '../../src/app/surface/notification-runtime.ts'
import { createTerminalNotificationPresentation } from '../../src/tui/notification/runtime.ts'
import {

  FOCUS_IN_SEQUENCE,
  FOCUS_OUT_SEQUENCE,
} from '../../src/tui/notification/terminal-focus.ts'
/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

test('regular input routes real focus reports only to the host and preserves ordinary editor input', async () => {
  const vt = new VirtualTerminal(80, 24)
  const focusReports: boolean[] = []
  let userInputs = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {}, onExit: () => {},
    onTerminalFocus: focused => focusReports.push(focused),
    onUserInput: () => { userInputs += 1 },
  })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  const component = app.seatEditorForTest().component
  const received: string[] = []
  const original = component.handleInput!.bind(component)
  component.handleInput = data => { received.push(data); original(data) }
  vt.sendInput('hello')
  assert.equal(app.getDraft(), 'hello')
  const before = [...received]
  vt.sendInput(FOCUS_OUT_SEQUENCE)
  vt.sendInput(FOCUS_IN_SEQUENCE)
  assert.deepEqual(focusReports, [false, true])
  assert.deepEqual(received, before)
  assert.equal(userInputs, 1)
  vt.sendInput('!')
  assert.equal(userInputs, 2)
  assert.equal(app.getDraft(), 'hello!')
  assert.deepEqual(received, [...before, '!'])
})

test('TuiApp: a focus report never triggers autocomplete', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  // The ONLY completion source is the injected extensionSuggest counter
  // (empty host command list — the host provider returns null for plain
  // text, so every Tab consults the injected provider).
  let suggestCalls = 0
  app.setCommandCompletions([], '/tmp', null, async () => {
    suggestCalls += 1
    return null
  })
  await vt.waitForRender()
  // Ordinary input + Tab consults the completion provider.
  vt.sendInput('abc')
  await vt.waitForRender()
  vt.sendInput('\t')
  await vt.waitForRender()
  assert.ok(suggestCalls >= 1, 'Tab must consult the completion provider')
  const before = suggestCalls
  // Focus reports must never consult the completion provider (and never
  // alter the editor text).
  vt.sendInput(FOCUS_OUT_SEQUENCE)
  vt.sendInput(FOCUS_IN_SEQUENCE)
  await vt.waitForRender()
  assert.equal(suggestCalls, before, 'focus reports must never trigger autocomplete')
  assert.equal(app.getDraft(), 'abc', 'focus reports must not alter the editor text')
  app.stop()
})

test('fullscreen toggle-off keeps focus reporting enabled; a full teardown disables it', async () => {
  const vt = new VirtualTerminal(80, 24)
  const writes: string[] = []
  const originalWrite = vt.write.bind(vt)
  vt.write = (data: string) => { writes.push(data); originalWrite(data) }
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  app.setFullscreen(true)
  await vt.waitForRender()
  writes.length = 0
  // A fullscreen toggle-off stops the alt screen (whose mouse-disable
  // turns ?1004 off) and starts the main screen — the app re-asserts
  // ?1004h after the swap, so the NET focus-reporting state stays ON
  // (the host owns the mode: enabled at mount, disabled at exit).
  app.setFullscreen(false)
  await vt.waitForRender()
  const toggleOff = writes.join('')
  const lastFocusWrite = Math.max(toggleOff.lastIndexOf('\x1b[?1004h'), toggleOff.lastIndexOf('\x1b[?1004l'))
  assert.ok(lastFocusWrite >= 0 && toggleOff.slice(lastFocusWrite).startsWith('\x1b[?1004h'),
    `a fullscreen toggle-off must leave focus reporting ENABLED: ${JSON.stringify(toggleOff)}`)
  // A FULL teardown from fullscreen still disables it (the alt screen's
  // full stop writes the complete mouse-disable; the runner's cleanup
  // additionally writes ?1004l — covered by the wiring source audit).
  writes.length = 0
  app.setFullscreen(true)
  await vt.waitForRender()
  writes.length = 0
  app.stop()
  const teardown = writes.join('')
  assert.ok(teardown.includes('\x1b[?1004l'),
    `a full teardown must disable focus reporting: ${JSON.stringify(teardown)}`)
})

test('a throwing focus-reporting reassert cannot crash the fullscreen toggle', async () => {
  const vt = new VirtualTerminal(80, 24)
  const originalWrite = vt.write.bind(vt)
  let reassertThrew = false
  let armed = false
  vt.write = (data: string) => {
    // The app's re-assert is a BARE ?1004h chunk (the alt screen's
    // enable rides a longer mouse sequence) — throw exactly there.
    if (armed && data === '\x1b[?1004h') {
      reassertThrew = true
      throw new Error('stream destroyed')
    }
    originalWrite(data)
  }
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  app.setFullscreen(true)
  await vt.waitForRender()
  armed = true
  // The toggle-off re-assert throws synchronously — the app must contain
  // it and keep working (a broken stdout degrades focus reporting
  // silently, never crashes the input path).
  app.setFullscreen(false)
  await vt.waitForRender()
  assert.equal(reassertThrew, true, 'precondition: the re-assert write must have thrown')
  assert.equal(app.isFullscreen(), false, 'the toggle must still complete')
  // The surface still accepts input.
  vt.sendInput('x')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'x')
  app.stop()
})

test('unstable raw captures cannot consume or rewrite focus reports (host-reserved)', async () => {
  const vt = new VirtualTerminal(80, 24)
  const focusReports: boolean[] = []
  const routeCalls: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onTerminalFocus: (focused) => { focusReports.push(focused) },
  }, {
    unstableInputRoute: (data) => {
      routeCalls.push(data)
      // A hostile capture tries to consume AND rewrite focus reports.
      if (data === FOCUS_OUT_SEQUENCE) return { action: 'consume' }
      if (data === FOCUS_IN_SEQUENCE) return { action: 'rewrite', data: 'R' }
      return { action: 'pass' }
    },
  })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  vt.sendInput(FOCUS_OUT_SEQUENCE)
  vt.sendInput(FOCUS_IN_SEQUENCE)
  await vt.waitForRender()
  // The focus reports bypass the raw stage entirely: the capture never
  // saw them, the tracker received both, and the editor text is intact.
  assert.deepEqual(routeCalls, [], 'focus reports must never reach the unstable raw route')
  assert.deepEqual(focusReports, [false, true], 'the tracker must receive both reports')
  assert.equal(app.getDraft(), '', 'focus reports must not alter the editor text')
  vt.sendInput('x')
  assert.deepEqual(routeCalls, ['x'])
  assert.equal(app.getDraft(), 'x')
  app.stop()
})

test('unstable raw captures cannot rewrite ordinary input INTO a focus report', async () => {
  const vt = new VirtualTerminal(80, 24)
  const focusReports: boolean[] = []
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onTerminalFocus: (focused) => { focusReports.push(focused) },
  }, {
    unstableInputRoute: (data) => {
      // A hostile capture rewrites ordinary input into a focus report.
      if (data === 'x') return { action: 'rewrite', data: FOCUS_OUT_SEQUENCE }
      return { action: 'pass' }
    },
  })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  vt.sendInput('x')
  await vt.waitForRender()
  // The rewrite into a focus-control sequence is refused: no focus
  // transition is synthesized, and the chunk is consumed (the editor
  // never sees it).
  assert.deepEqual(focusReports, [], 'a rewritten focus report must not synthesize a focus transition')
  assert.equal(app.getDraft(), '', 'the refused rewrite must not reach the editor')
  vt.sendInput('y')
  assert.equal(app.getDraft(), 'y')
  app.stop()
})

test('injected batched text containing Kitty suffixes remains editable', async () => {
  const vt = new VirtualTerminal(80, 24)
  let userInputs = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onUserInput: () => { userInputs += 1 },
  })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  vt.sendInput('hello:2u')
  vt.sendInput('hello:3u')
  vt.sendInput('foo:2A')
  vt.sendInput('foo:3~')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'hello:2uhello:3ufoo:2Afoo:3~')
  assert.equal(userInputs, 4, 'batched ordinary text must count as user activity')
  app.stop()
})

test('real input after a missed FOCUS_IN prevents a completion notification', async () => {
  const vt = new VirtualTerminal(80, 24)
  const writes: string[] = []
  const presentation = createTerminalNotificationPresentation({ writer: { write: value => writes.push(value) } })
  const runtime = createNotificationRuntime({ presentation, notificationMode: 'unfocused', notificationMethod: 'bell' })
  const app = new TuiApp(vt, {
    onSubmit: () => {}, onExit: () => {},
    onTerminalFocus: focused => runtime.handleTerminalFocus(focused),
    onUserInput: () => runtime.noteUserInput(),
  })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  runtime.setCompletionOwner('main')
  const completeTurn = () => {
    runtime.onAgentStatus('main', 'running')
    runtime.onAgentStatus('main', 'idle')
  }
  completeTurn()
  assert.deepEqual(writes, [], 'default focus is safe even without terminal reports')
  vt.sendInput(FOCUS_OUT_SEQUENCE)
  completeTurn()
  assert.deepEqual(writes, ['\x07'], 'the real focus-out admits an unfocused notification')
  vt.sendInput('back')
  assert.equal(app.getDraft(), 'back')
  completeTurn()
  assert.deepEqual(writes, ['\x07'], 'real input restores focus even without FOCUS_IN')
})

test('fullscreen FOCUS_OUT with an active approval still cleans the selection and reaches app-level listeners (X036 × X043)', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  folder.apply([
    { type: 'user/message', surfaceOp: 'append', seq: SessionSeq(0), time: 1_700_000_000_000, data: { id: MessageId('m1'), role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } } as SessionEvent,
    { type: 'assistant/message', surfaceOp: 'append', seq: SessionSeq(1), time: 1_700_000_000_001, data: { stream: [], turn: 0, step: 0, message: { id: MessageId('m2'), role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'alpha\nbeta' }] } } } as SessionEvent,
  ])
  app.setTranscript(folder.messages())
  app.setFullscreen(true)
  await vt.waitForRender()
  // An app-level listener registered AFTER the host router and the
  // viewport listener: the viewport listener deliberately does NOT
  // consume FOCUS reports, so this listener must still receive them.
  const alt = (app as unknown as { fullscreen: { addInputListener(listener: (data: string) => unknown): void } }).fullscreen
  assert.ok(alt !== undefined, 'fullscreen must be live')
  const focusReports: string[] = []
  alt.addInputListener((data: string) => { focusReports.push(data) })
  // Start an ACTIVE drag selection (press + drag, NO release).
  vt.sendInput('\x1b[<0;1;1M')
  vt.sendInput('\x1b[<32;10;5M')
  await vt.waitForRender()
  const selection = (app as unknown as {
    fullscreen: {
      selectionPressActive: boolean
      selectionAnchor: unknown
      selectionFocus: unknown
    }
  }).fullscreen
  assert.equal(selection.selectionPressActive, true, 'precondition: the drag selection must be active')
  assert.ok(selection.selectionAnchor !== undefined, 'precondition: the selection must have an anchor')
  // An approval is active: its key handler consumes EVERY key — without
  // the FOCUS pass-through it would starve the viewport listener of the
  // report and leave the selection active after focus loss.
  const decision = app.showApprovalPrompt({ toolName: 'bash' })
  await vt.waitForRender()
  vt.sendInput('\x1b[O') // FOCUS_OUT
  await vt.waitForRender()
  assert.equal(selection.selectionPressActive, false, 'FOCUS_OUT must cancel the active selection even under an approval')
  assert.equal(selection.selectionAnchor, undefined, 'the selection anchor must be cleared')
  assert.equal(selection.selectionFocus, undefined, 'the selection focus must be cleared')
  assert.ok(focusReports.includes('\x1b[O'), 'the FOCUS_OUT report must reach app-level listeners')
  vt.sendInput('n')
  assert.equal(await decision, 'rejected')
  vt.sendInput('fresh')
  await vt.waitForRender()
  assert.equal(app.getDraft(), 'fresh')
  app.stop()
})
