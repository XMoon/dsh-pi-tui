/**
 * Phase 2 tests (plan §14): the ADVANCED editor controls — get/set/insert/
 * paste/focus through the host's editor seat, state preserved across seat
 * handoff, and stale-host inertness.
 * @module @xmoon76/dsh-pi-tui/advanced-editor.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
interface DisposableApp { isDisposed(): boolean; dispose(): void }
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<DisposableApp>()
afterEach(() => {
  disposeStartedApps()
})

test('advanced editor controls: get/set/cursor/insert/paste through the seat', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  const controls = app.advancedEditorControls()
  // getEditorState reflects the live seat.
  assert.deepEqual(controls.getEditorState(), { text: '', cursor: 0, focused: true, replacementId: undefined, composing: false })
  // setEditorText replaces the draft.
  controls.setEditorText('hello')
  assert.equal(app.seatTextForTest(), 'hello')
  assert.equal(controls.getEditorState().text, 'hello')
  // setEditorCursor moves the cursor.
  controls.setEditorCursor(2)
  assert.equal(controls.getEditorState().cursor, 2)
  // insertEditorText inserts at the cursor by default.
  controls.insertEditorText('XX')
  assert.equal(app.seatTextForTest(), 'heXXllo')
  assert.equal(controls.getEditorState().cursor, 4)
  // insertEditorText at an explicit offset.
  controls.insertEditorText('!', 0)
  assert.equal(app.seatTextForTest(), '!heXXllo')
  // pasteToEditor inserts at the cursor.
  controls.setEditorCursor(0)
  controls.pasteToEditor('P')
  assert.equal(app.seatTextForTest(), 'P!heXXllo')
  app.stop()
})

test('advanced editor controls: state is preserved across a plugin-editor seat handoff', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const { EditorRegistry } = await import('../../src/extension/internal/editor-registry.ts')
  const vt = new VirtualTerminal(80, 24)
  const registry = new EditorRegistry()
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { editorRegistry: registry })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  const controls = app.advancedEditorControls()
  controls.setEditorText('draft before handoff')
  // A plugin editor wins the seat (the atomic handoff transfers the draft).
  let pluginText = ''
  registry.register({
    id: 'plugin-editor',
    priority: 1,
    create: () => ({
      component: { kind: 'text', spans: [{ text: pluginText }] },
      getText: () => pluginText,
      setText: (text) => { pluginText = text },
      getCursor: () => 0,
      setCursor: () => {},
      dispose: () => {},
    }),
  }, 'plugin')
  app.reconcileEditorNow()
  assert.equal(app.seatEditorForTest().id, 'plugin-editor')
  assert.equal(app.seatTextForTest(), 'draft before handoff', 'the draft survived the handoff')
  // The advanced controls now drive the PLUGIN editor through the seat.
  controls.setEditorText('driven by advanced')
  assert.equal(pluginText, 'driven by advanced')
  assert.equal(controls.getEditorState().text, 'driven by advanced')
  // Winner unload restores the host default, preserving the draft.
  registry.dispose('plugin-editor')
  app.reconcileEditorNow()
  assert.equal(app.seatEditorForTest().id, 'host')
  assert.equal(app.seatTextForTest(), 'driven by advanced', 'the draft survived the restore')
  app.stop()
})

test('advanced editor controls: a disposed surface is inert', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  const controls = app.advancedEditorControls()
  controls.setEditorText('before disposal')
  assert.equal(controls.getEditorState().text, 'before disposal')
  app.dispose()
  const disposedState = controls.getEditorState()
  // Every control must be a safe no-op on the dead surface.
  controls.setEditorText('late')
  controls.setEditorCursor(1)
  controls.insertEditorText('x')
  controls.pasteToEditor('y')
  controls.requestEditorFocus()
  assert.deepEqual(controls.getEditorState(), disposedState)
})

test('advanced editor controls: requestEditorFocus is a no-op while a capturing flow owns the seat', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  const controls = app.advancedEditorControls()
  // An ADVANCED interactive overlay owns the seat: requestEditorFocus must
  // not steal focus from it.
  const lease = app.showAdvancedInteractiveOverlay({
    render: () => ({ kind: 'text', spans: [{ text: 'overlay' }] }),
    dispose: () => {},
  })
  await vt.waitForRender()
  assert.equal(lease.focused, true, 'the interactive overlay owns focus')
  controls.requestEditorFocus()
  assert.equal(lease.focused, true, 'requestEditorFocus must not steal the overlay focus')
  lease.close()
  await vt.waitForRender()
  controls.requestEditorFocus()
  vt.sendInput('restored')
  assert.equal(controls.getEditorState().text, 'restored')
  assert.equal(controls.getEditorState().focused, true)
  app.stop()
})
