/**
 * M0 contract gate: the final surface lifetime boundary. A surface
 * GENERATION is created once and outlives every transient screen mode —
 * `start()`, `stop()`, fullscreen toggles and the external-editor
 * stop/start round-trip MUST NOT create a new generation; only a final
 * `dispose()` bumps it. After disposal, old-generation callbacks are
 * benign no-ops, never crashes.
 * @module @xmoon76/dsh-pi-tui/surface-input-lifecycle.vitest
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test, vi } from 'vitest'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

function startApp(): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

test('the external-editor round-trip does not bump the surface generation', async () => {
  const vt = new VirtualTerminal(80, 24)
  let calls = 0
  const app: TuiApp = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    openExternalEditor: async (draft: string): Promise<string> => {
      calls += 1
      // The TUI is stopped while the editor is open (raw mode released).
      assert.equal(app.isDisposed(), false)
      return `${draft} edited`
    },
    runOwned: () => {},
  })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  const initial = app.getSurfaceGeneration()
  app.setDraft('hello')
  const start = vi.spyOn(vt, 'start')
  await app.launchExternalEditor()
  assert.equal(start.mock.calls.length, 1, 'terminal input was reinstalled')
  await vt.waitForRender()
  assert.equal(calls, 1, 'the editor round-trip ran')
  assert.equal(app.getSurfaceGeneration(), initial, 'the external-editor stop/start round-trip must not bump the generation')
  assert.equal(app.getDraft(), 'hello edited')
  app.stop()
})

test('a pending external-editor round-trip finishing after dispose restarts nothing', async () => {
  const vt = new VirtualTerminal(80, 24)
  let release!: (text: string) => void
  const gate = new Promise<string>(resolve => { release = resolve })
  let opens = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    openExternalEditor: () => { opens += 1; return gate },
    runOwned: () => {},
  })
  app.start()
  startedApps.add(app)
  app.setDraft('before')
  let pending: Promise<void> | undefined
  let primaryFailed = false
  const restores: Array<() => void> = []
  try {
    const editing = app.launchExternalEditor()
    pending = editing
    assert.equal(opens, 1, 'the editor callback is in flight')
    const approval = app.showApprovalPrompt({ toolName: 'bash', reason: 'pending while editor is open' })
    const writesBeforeDispose = vt.writes.length
    const cursorBeforeDispose = vt.cursorWrites.length
    const stop = vi.spyOn(vt, 'stop')
    restores.push(() => stop.mockRestore())
    const start = vi.spyOn(vt, 'start')
    restores.push(() => start.mockRestore())
    app.dispose()
    assert.equal(await approval, 'cancelled', 'disposal still settles the pending modal')
    assert.equal(stop.mock.calls.length, 0, 'dispose skips physical screen stops during the held handoff')
    assert.equal(vt.writes.length, writesBeforeDispose, 'dispose emits no terminal writes while the handoff is held')
    assert.equal(vt.cursorWrites.length, cursorBeforeDispose, 'dispose does not reset the cursor while held')
    release('late edit')
    await editing
    assert.equal(app.isDisposed(), true)
    assert.equal(start.mock.calls.length, 0, 'late editor completion never reinstalls input')
    assert.equal(stop.mock.calls.length, 0, 'late completion never stops the screen again')
    assert.equal(vt.writes.length, writesBeforeDispose, 'late completion emits no terminal writes')
    assert.equal(vt.cursorWrites.length, cursorBeforeDispose, 'late completion moves no cursor')
    assert.notEqual(app.getDraft(), 'late edit')
  } catch (error) {
    primaryFailed = true
    throw error
  } finally {
    try {
      release('late edit')
      if (pending !== undefined) {
        try {
          await pending
        } catch (error) {
          if (!primaryFailed) throw error
        }
      }
    } finally {
      for (const restore of restores) restore()
    }
  }
})

test('a pending external-editor round-trip stopped during handoff keeps physical output quiet and settles modal cleanup', async () => {
  const vt = new VirtualTerminal(80, 24)
  let release!: (text: string) => void
  const gate = new Promise<string>(resolve => { release = resolve })
  let opens = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    openExternalEditor: () => { opens += 1; return gate },
    runOwned: () => {},
  })
  app.start()
  startedApps.add(app)
  app.setDraft('before')
  let pending: Promise<void> | undefined
  let primaryFailed = false
  const restores: Array<() => void> = []
  try {
    const editing = app.launchExternalEditor()
    pending = editing
    assert.equal(opens, 1, 'the editor callback is in flight')
    const question = app.askQuestions([{ id: 'q1', question: 'still open?' }])
    const questionSettled = Promise.allSettled([question])
    const writesBeforeStop = vt.writes.length
    const cursorBeforeStop = vt.cursorWrites.length
    const stop = vi.spyOn(vt, 'stop')
    restores.push(() => stop.mockRestore())
    const start = vi.spyOn(vt, 'start')
    restores.push(() => start.mockRestore())
    app.stop()
    assert.equal((await questionSettled)[0]?.status, 'rejected', 'stop still settles the pending question')
    assert.equal(stop.mock.calls.length, 0, 'stop skips physical screen stops during the held handoff')
    assert.equal(vt.writes.length, writesBeforeStop, 'stop emits no terminal writes while the handoff is held')
    assert.equal(vt.cursorWrites.length, cursorBeforeStop, 'stop does not reset the cursor while held')
    release('late edit')
    await editing
    assert.equal(start.mock.calls.length, 0, 'late editor completion never reinstalls input')
    assert.equal(stop.mock.calls.length, 0, 'late completion never stops the screen again')
    assert.equal(vt.writes.length, writesBeforeStop, 'late completion emits no terminal writes')
    assert.equal(vt.cursorWrites.length, cursorBeforeStop, 'late completion moves no cursor')
    assert.equal(app.getDraft(), 'before', 'late editor write-back is refused after stop')
  } catch (error) {
    primaryFailed = true
    throw error
  } finally {
    try {
      release('late edit')
      if (pending !== undefined) {
        try {
          await pending
        } catch (error) {
          if (!primaryFailed) throw error
        }
      }
    } finally {
      for (const restore of restores) restore()
    }
  }
})

test('final disposal drains active and queued input requests and rejects late arrivals', async () => {
  const { vt, app } = startApp()
  const prompts = Array.from({ length: 5 }, (_, index) =>
    app.showApprovalPrompt({ toolName: 'read', reason: 'ask ' + index }))
  const question = app.askQuestions([{ id: 'q1', question: 'proceed?' }])
  const questionResult = Promise.allSettled([question])
  await vt.waitForRender()
  app.dispose()
  assert.deepEqual(await Promise.all(prompts), Array(5).fill('cancelled'))
  assert.equal((await questionResult)[0]?.status, 'rejected')
  assert.equal(await app.showApprovalPrompt({ toolName: 'read', reason: 'late' }), 'cancelled')
  await assert.rejects(app.askQuestions([{ id: 'late', question: 'late?' }]))
})

test('one throwing tracked keybinding-editor disposal cannot strand its siblings', () => {
  // Not started: this exercises the final-dispose teardown without claiming the
  // process slot, so the failing panel can never poison the shared slot (the
  // same isolation rule as the final-dispose case above).
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  const disposed: string[] = []
  const first = { dispose: () => { disposed.push('first'); throw new Error('first panel dispose failed') } } as never
  const second = { dispose: () => { disposed.push('second') } } as never
  app.trackKeybindingEditor(first)
  app.trackKeybindingEditor(second)

  assert.throws(() => app.dispose(), /first panel dispose failed/)
  assert.deepEqual(disposed, ['first', 'second'],
    'the later tracked panel was still disposed after the first threw')

  app.dispose()
  assert.deepEqual(disposed, ['first', 'second'], 'a second dispose is inert')
})
