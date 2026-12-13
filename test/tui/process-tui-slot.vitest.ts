/**
 * Re-vendor lifecycle follow-up P3 gates: the vendored fork's
 * `getKeybindings()` singleton is PROCESS-GLOBAL, and a TuiApp's
 * HostKeybindingManager syncs `app.input.submit` → `tui.editor.submit`
 * into it on EVERY rebuild — the manager SURVIVES `stop()` (only final
 * `dispose()` ends the surface generation). The process slot therefore
 * protects the process-global KEYBINDING NAMESPACE, not terminal
 * raw-mode: it is claimed at the FIRST successful start, KEPT across
 * stop/start round-trips and fullscreen/external-editor screen swaps,
 * and released ONLY at the END of a completed final dispose
 * (fail-closed). See plan §9–§12, §17 and review-loop round 2.
 * @module @xmoon76/dsh-pi-tui/process-tui-slot.vitest
 */

import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { getKeybindings } from '@xmoon76/pi-tui'
import { TuiApp } from '../../src/tui-app.ts'
import { liveTuiCountForTest } from '../../src/tui/process-slot.ts'
import { parseUserKeybindings } from '../../src/tui/keybindings/config.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

function newApp(): TuiApp {
  return new TuiApp(new VirtualTerminal(80, 24), { onSubmit: () => {}, onExit: () => {} })
}

test('the live namespace survives stop, resume and screen swaps until final handover', () => {
  const a = newApp()
  const b = newApp()
  a.start()
  try {
    const generation = a.getSurfaceGeneration()
    assert.throws(() => b.start(), /one live TuiApp per process/)
    a.setFullscreen(true)
    assert.equal(a.getSurfaceGeneration(), generation)
    assert.throws(() => b.start(), /one live TuiApp per process/)
    a.setFullscreen(false)
    a.stop()
    a.stop()
    assert.equal(a.getSurfaceGeneration(), generation)
    a.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.input.submit': 'ctrl+x' }))
    assert.equal(getKeybindings().getUserBindings()['tui.editor.submit'], 'ctrl+x')
    assert.throws(() => b.start(), /one live TuiApp per process/)
    a.start()
    a.start()
    assert.equal(a.getSurfaceGeneration(), generation)
    assert.equal(getKeybindings().getUserBindings()['tui.editor.submit'], 'ctrl+x')
    a.dispose()
    assert.equal(a.getSurfaceGeneration(), generation + 1)
    b.start()
    assert.equal(getKeybindings().getUserBindings()['tui.editor.submit'], 'enter')
    a.dispose()
    assert.equal(a.getSurfaceGeneration(), generation + 1)
    assert.equal(liveTuiCountForTest(), 1, 'repeat dispose cannot release the successor')
  } finally {
    a.dispose()
    b.dispose()
  }
  assert.equal(liveTuiCountForTest(), 0)
})

test('a disposed TuiApp can never start again (no process-slot poisoning)', () => {
  const app = newApp()
  app.start()
  app.dispose()
  // start() after dispose is a misuse: the slot is already released and
  // dispose is latched, so a silent "start" would claim a slot nobody can
  // ever release (review-loop round 1).
  assert.throws(() => app.start(), /cannot start a disposed TuiApp/)
  assert.equal(liveTuiCountForTest(), 0, 'the failed start must not claim anything')
  // A fresh app still works afterwards.
  const next = newApp()
  next.start()
  assert.equal(liveTuiCountForTest(), 1)
  next.dispose()
  assert.equal(liveTuiCountForTest(), 0)
})

test('a constructed-but-not-started TuiApp never pollutes the shared global keybindings (review P2)', () => {
  const appA = newApp()
  appA.start()
  // A owns the process slot: its remap commits to the PROCESS-GLOBAL
  // fork keybindings (the shared resource the guard protects).
  appA.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.input.submit': 'ctrl+x' }))
  assert.equal(getKeybindings().getUserBindings()['tui.editor.submit'], 'ctrl+x', 'A must own the global submit binding')
  // B's CONSTRUCTION runs the HostKeybindingManager constructor, whose
  // initial onEditorSubmitSync used to repaint the singleton with the
  // builtin 'enter' — corrupting A BEFORE the start() guard ever ran.
  // The sync is now compute-only until the app owns the process slot.
  const appB = newApp()
  assert.equal(getKeybindings().getUserBindings()['tui.editor.submit'], 'ctrl+x', 'B construction must not touch the global binding')
  // B's own pre-start keybinding modifications are read/compute-only too.
  appB.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.input.submit': 'ctrl+l' }))
  assert.equal(getKeybindings().getUserBindings()['tui.editor.submit'], 'ctrl+x', 'a not-yet-started B must be read/compute-only')
  // The rejected start must not have polluted anything either.
  assert.throws(() => appB.start(), /one live TuiApp per process/)
  assert.equal(getKeybindings().getUserBindings()['tui.editor.submit'], 'ctrl+x')
  assert.equal(appB.keybindingsManager().keysFor('app.input.submit').join(','), 'ctrl+l', 'B keeps its own computed keymap')
  // After A's final dispose the slot is free: B starts and commits its
  // OWN effective keys into the global singleton exactly then.
  appA.dispose()
  appB.start()
  assert.equal(getKeybindings().getUserBindings()['tui.editor.submit'], 'ctrl+l', 'the owner commits its keys on the first start')
  appB.dispose()
})

/**
 * M3-6 PR3 terminal fail-closed case. This is the LAST test in the file: it
 * deliberately leaves the process slot claimed, and the native forks project runs each test
 * FILE in its own process with sequential top-level tests, so nothing in this
 * process can be poisoned. No product reset API is introduced.
 */
test('a failing final teardown keeps the process slot claimed (fail-closed)', () => {
  const app = newApp()
  app.start()
  assert.equal(liveTuiCountForTest(), 1, 'the started app owns the process slot')

  const failure = new Error('final teardown failed')
  // A controlled failure in the middle of the final batch: the later cleanup
  // (the generation retirement) must still run, and the disposal must report
  // the failure instead of silently finishing.
  vi.spyOn(app, 'stop').mockImplementation(() => { throw failure })
  const before = app.getSurfaceGeneration()

  assert.throws(() => app.dispose(), (error: unknown) => error === failure)
  assert.equal(app.isDisposed(), true, 'the disposed latch is committed')
  assert.ok(app.getSurfaceGeneration() > before,
    'the remaining final cleanup (the generation retirement) still ran')
  assert.equal(liveTuiCountForTest(), 1,
    'the process slot stays CLAIMED after a failed final teardown (fail-closed)')

  // A second TuiApp cannot become live while the failed surface still holds
  // the process-global keybinding namespace.
  const appB = newApp()
  assert.throws(() => appB.start(), /one live TuiApp per process/)
})
