/**
 * Headless tests for Esc cancellation: a SINGLE Esc while the agent is
 * busy fires onCancel at once (pi parity); while idle a fast second Esc
 * fires it; overlays keep their own Esc. The PUBLIC `interruptAgent` helper
 * is covered below — its `keepInbox: true` preserves the pending queue (web
 * Stop parity), so an interrupt never destroys queued input. The production
 * Busy Esc path is the session control admission
 * (`SessionRuntime.interrupt` -> exact-owner cancel), not this helper. The
 * conversation-rewind mapping (idle + EMPTY editor + double-Esc → onRewind,
 * fork_rewind plan E01–E11) lives in the second half, including the headless
 * Esc-Esc → picker → select E2E.
 * @module @xmoon76/dsh-pi-tui/cancel.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test, vi } from 'vitest'
import type { SettingItem } from '@xmoon76/pi-tui'
import { interruptAgent } from '../../src/index.ts'
import { parseUserKeybindings } from '../../src/tui/keybindings/config.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

/** Re-vendor lifecycle follow-up P3: every TuiApp started in this file is
 * stopped after each test — the process's single-live-TUI slot (the
 * vendored keybindings are process-global) is held only by LIVE surfaces,
 * so a test that starts an app must not leak the slot into the next test
 * (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})


function startApp(): { vt: VirtualTerminal; app: TuiApp; cancels: number } {
  const vt = new VirtualTerminal(100, 24)
  let cancels = 0
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {}, onCancel: () => { cancels += 1 } })
  app.start()
  startedApps.add(app)
  return { vt, app, get cancels() { return cancels } }
}

/** A host WITH conversation rewind wired (the runner's onRewind). */
function startAppWithRewind(): { vt: VirtualTerminal; app: TuiApp; cancels: number; rewinds: number } {
  const vt = new VirtualTerminal(100, 24)
  let cancels = 0
  let rewinds = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onCancel: () => { cancels += 1 },
    onRewind: () => { rewinds += 1 },
  })
  app.start()
  startedApps.add(app)
  return { vt, app, get cancels() { return cancels }, get rewinds() { return rewinds } }
}

test('a fast second Esc cancels once', async () => {
  const surface = startApp()
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x1b')
  await surface.vt.waitForRender()
  assert.equal(surface.cancels, 0)
  surface.vt.sendInput('\x1b')
  await surface.vt.waitForRender()
  assert.equal(surface.cancels, 1)
  // A third Esc starts a fresh window; a fast fourth fires again.
  surface.vt.sendInput('\x1b')
  surface.vt.sendInput('\x1b')
  await surface.vt.waitForRender()
  assert.equal(surface.cancels, 2)
})

test('an overlay keeps Esc for itself', async () => {
  const surface = startApp()
  await surface.vt.waitForRender()
  const items: SettingItem[] = [{ id: 'a', label: 'alpha', currentValue: '', values: ['✓'] }]
  let closed = false
  surface.app.openSettings(items, () => {}, () => { closed = true })
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x1b')
  surface.vt.sendInput('\x1b')
  await surface.vt.waitForRender()
  assert.equal(surface.cancels, 0)
  assert.ok(closed, 'overlay cancel callback should have run')
})

// ── requirement 7: Ctrl+C pi parity + busy single-Esc ─────────────────────

function startAppWithExits(options: { exitConfirmWindowMs?: number } = {}): { vt: VirtualTerminal; app: TuiApp; cancels: number; exits: number } {
  const vt = new VirtualTerminal(100, 24)
  let cancels = 0
  let exits = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => { exits += 1 },
    onCancel: () => { cancels += 1 },
  }, options)
  app.start()
  startedApps.add(app)
  return { vt, app, get cancels() { return cancels }, get exits() { return exits } }
}

/** The footer's second line (the last non-empty viewport row). */
function footerLine(vt: VirtualTerminal): string {
  const lines = vt.getViewport()
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i]!.trim() !== '') return lines[i]!
  }
  return ''
}

/** The visible frame facts the transient-instruction contract must keep:
 * the Footer's physical row set and the Editor frame's top/bottom rows. */
function frameFacts(vt: VirtualTerminal, app: TuiApp): {
  footerRows: string[]
  editorTop: number
  editorBottom: number
} {
  const lines = vt.getViewport()
  const borderRows = lines
    .map((line, row) => (line.includes('─'.repeat(10)) ? row : -1))
    .filter(row => row >= 0)
  assert.ok(borderRows.length >= 2, `the editor frame must be painted:\n${lines.join('\n')}`)
  return {
    footerRows: app.footerRenderRowsForTest().map(row => row.replace(/\x1b\[[0-9;]*m/g, '')),
    editorTop: borderRows[0]!,
    editorBottom: borderRows[borderRows.length - 1]!,
  }
}

/** Poll until the predicate holds (bounded) — never a fixed sleep, which
 * would make the timer tests timing-sensitive (AGENTS.md trap). Flushes a
 * render between polls so the predicate sees settled frames. */
async function waitFor(predicate: () => boolean, vt: VirtualTerminal, timeoutMs = 1000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for the condition')
    await new Promise(resolve => setTimeout(resolve, 10))
    await vt.waitForRender()
  }
}

test('a second Ctrl+C within the window on the EMPTY editor exits', async () => {
  const surface = startAppWithExits()
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x03') // empty editor: record the time
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 0, 'the first empty-editor Ctrl+C only arms the chord')
  assert.match(footerLine(surface.vt), /Press Ctrl\+C again to exit/u)
  surface.vt.sendInput('\x03') // within the confirmation window: exit
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1)
  // A third press starts a fresh window: no immediate exit.
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1, 'after exiting the window resets')
})

// ── issue #8: the exit hint lives in the footer for EXACTLY the window ───

test('the exit hint renders in the FOOTER, never the transcript notify', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 200 })
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  const lines = surface.vt.getViewport()
  // The 100x24 layout: header (0), editor (1-3), then the footer rows. The
  // instruction transiently replaces the Footer's last EXISTING physical
  // row, so the hint is the viewport's LAST line without adding a row.
  assert.ok(footerLine(surface.vt).includes('Press Ctrl+C again to exit'),
    `the hint must sit in the footer's last line:\n${lines.join('\n')}`)
  assert.ok(!lines.slice(0, 4).join('\n').includes('Press Ctrl+C again to exit'),
    `the hint must never enter the transcript notify area:\n${lines.join('\n')}`)
})

test('the exit hint replaces the last Footer row without moving the Editor', async () => {
  // Zero-jitter contract: the armed hint is a transient overlay of the
  // Footer's last EXISTING physical row. The Footer row count and the
  // Editor's top/bottom coordinates are identical in the initial, armed and
  // expired frames; only the last Footer row changes, and the effective key
  // label is bold (never dimmed by the footer-wide pass).
  const surface = startAppWithExits({ exitConfirmWindowMs: 120 })
  surface.app.setStatus({
    model: 'deepseek/flash',
    cwd: '/home/x/project',
    branch: 'main',
    turns: 1,
    steps: 2,
    permission: 'workspace-write',
    contextTokens: 1000,
    contextWindow: 10000,
  })
  await surface.vt.waitForRender()
  const before = frameFacts(surface.vt, surface.app)

  surface.vt.sendInput('\x03') // empty editor: arm the window
  await surface.vt.waitForRender()
  const armed = frameFacts(surface.vt, surface.app)
  assert.equal(armed.footerRows.length, before.footerRows.length, 'the hint must not change the Footer height')
  assert.deepEqual(armed.footerRows.slice(0, -1), before.footerRows.slice(0, -1), 'earlier Footer rows stay unchanged')
  assert.ok(armed.footerRows[armed.footerRows.length - 1]!.includes('Press Ctrl+C again to exit'),
    `the hint must own the last Footer row:\n${armed.footerRows.join('\n')}`)
  assert.equal(armed.editorTop, before.editorTop, 'the Editor top must not move')
  assert.equal(armed.editorBottom, before.editorBottom, 'the Editor bottom must not move')
  const hintRow = surface.vt.getViewport().findIndex(line => line.includes('Press Ctrl+C again to exit'))
  assert.ok(hintRow >= 0, 'the hint must be painted in the viewport')
  const hintLine = surface.vt.getViewport()[hintRow]!
  const keyCol = hintLine.indexOf('Ctrl+C')
  assert.equal(surface.vt.getCellBold(hintRow, keyCol), true, 'the effective key label must be bold')
  assert.equal(surface.vt.getCellFgRgb(hintRow, keyCol), 0xF5F5F5, 'the effective key label uses textStrong')
  assert.notEqual(surface.vt.getCellFgRgb(hintRow, 0), 0x888888, 'the instruction row must not be dimmed')

  // Past the window: the ORIGINAL Footer comes back byte-identically and
  // the Editor geometry is still unchanged.
  await waitFor(() => !footerLine(surface.vt).includes('Press Ctrl+C again to exit'), surface.vt)
  const expired = frameFacts(surface.vt, surface.app)
  assert.deepEqual(expired, before, 'the expired frame must restore the initial Footer and Editor geometry')
})

test('a second Ctrl+C after the window expired only re-arms, never exits', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 80 })
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.ok(footerLine(surface.vt).includes('Press Ctrl+C again to exit'), 'armed: hint visible')
  // Wait for the window to expire (poll, never a fixed sleep).
  await waitFor(() => !footerLine(surface.vt).includes('Press Ctrl+C again to exit'), surface.vt)
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 0, 'a slow second press must not exit')
  assert.ok(footerLine(surface.vt).includes('Press Ctrl+C again to exit'), 'the slow press re-arms the hint')
  // A fast third press now exits.
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1, 'a fast press after re-arming exits')
})

test('a successful exit clears the hint', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 200 })
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x03')
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1)
  assert.ok(!footerLine(surface.vt).includes('Press Ctrl+C again to exit'),
    `the hint must clear on exit:\n${surface.vt.getViewport().join('\n')}`)
})

test('a different exit key replaces the armed key (C → D)', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 200 })
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x03') // arm Ctrl+C
  await surface.vt.waitForRender()
  assert.ok(footerLine(surface.vt).includes('Press Ctrl+C again to exit'), 'armed before Ctrl+D')
  surface.vt.sendInput('\x04') // first Ctrl+D replaces the armed key
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 0, 'a cross-key press must not exit')
  assert.ok(footerLine(surface.vt).includes('Press Ctrl+D again to exit'), 'Ctrl+D must be armed')
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1, 'the same Ctrl+D confirms the exit')
})

test('Ctrl+D requires a same-key second press', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 200 })
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 0, 'the first Ctrl+D must only arm')
  assert.ok(footerLine(surface.vt).includes('Press Ctrl+D again to exit'))
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1)
})

test('Ctrl+D with a non-empty draft stays editor-owned for forward delete', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 200 })
  await surface.vt.waitForRender()
  surface.vt.sendInput('abc')
  surface.vt.sendInput('\x1b[H') // move the cursor to the start
  surface.vt.sendInput('\x04')
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.equal(surface.app.seatTextForTest(), 'c', 'Ctrl+D must delete forward in non-empty text')
  assert.equal(surface.exits, 0, 'editor-owned Ctrl+D must never exit')
  assert.ok(!footerLine(surface.vt).includes('Press Ctrl+D again to exit'),
    'editor-owned Ctrl+D must not arm Host exit confirmation')
})

test('Ctrl+D → Ctrl+C replaces the armed key without exiting', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 200 })
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 0)
  assert.ok(footerLine(surface.vt).includes('Press Ctrl+C again to exit'))
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1)
})

test('an ordinary editor key disarms the keyboard exit confirmation', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 200 })
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  surface.vt.sendInput('a')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 0, 'typing between exit presses must disarm')
  assert.equal(surface.app.seatTextForTest(), 'a', 'Ctrl+D must remain an editor key with text')
  assert.ok(!footerLine(surface.vt).includes('Press Ctrl+D again to exit'),
    'editor-owned Ctrl+D must not re-arm Host confirmation')
})

test('a host action disarms the keyboard exit confirmation', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 200 })
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x0f') // Ctrl+O: transcript expansion action
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 0, 'a host action between presses must disarm')
})

test('a custom exit key uses dynamic same-key confirmation', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 200 })
  surface.app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.exit.request': 'ctrl+x' }))
  await surface.vt.waitForRender()
  surface.vt.sendInput('draft')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x18')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 0)
  assert.equal(surface.app.seatTextForTest(), 'draft', 'custom exit keys preserve the draft')
  assert.ok(footerLine(surface.vt).includes('Press Ctrl+X again to exit'))
  surface.vt.sendInput('\x18')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1)
})

test('an explicit Ctrl+D exit remap stays Host-owned with a non-empty draft', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 200 })
  surface.app.keybindingsManager().setUserConfiguration(parseUserKeybindings({ 'app.exit.request': 'ctrl+d' }))
  await surface.vt.waitForRender()
  surface.app.setDraft('draft')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.equal(surface.app.seatTextForTest(), 'draft', 'a custom Ctrl+D must preserve the draft')
  assert.equal(surface.exits, 0)
  assert.ok(footerLine(surface.vt).includes('Press Ctrl+D again to exit'))
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1, 'the custom Ctrl+D must confirm through the Host path')
})

test('Ctrl+D confirmation expires and must be re-armed', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 50 })
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.ok(footerLine(surface.vt).includes('Press Ctrl+D again to exit'))
  await waitFor(() => !footerLine(surface.vt).includes('Press Ctrl+D again to exit'), surface.vt)
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 0)
  assert.ok(footerLine(surface.vt).includes('Press Ctrl+D again to exit'))
})

test('a submit clears the armed exit confirmation', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 200 })
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x03') // arm
  await surface.vt.waitForRender()
  assert.ok(footerLine(surface.vt).includes('Press Ctrl+C again to exit'), 'armed before submit')
  surface.vt.sendInput('hello')
  surface.vt.sendInput('\r') // submit
  await surface.vt.waitForRender()
  assert.ok(!footerLine(surface.vt).includes('Press Ctrl+C again to exit'),
    `a fresh explicit action must disarm the chord:\n${surface.vt.getViewport().join('\n')}`)
})

test('dispose clears the exit timer (no stale timer fires into a dead surface)', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 50 })
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x03') // arm
  await surface.vt.waitForRender()
  surface.app.dispose()
  // Past the window: the timer was cleared by dispose — nothing fires, no
  // crash, no exit. There is no rendered state to poll after dispose, so
  // the bounded wait only gives a stale timer a chance to fire (an
  // unhandled error would fail the test); the assertion itself is not
  // timing-sensitive.
  const deadline = Date.now() + 100
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
    await surface.vt.waitForRender()
  }
  assert.equal(surface.exits, 0)
})

test('stop/start cannot carry an armed exit confirmation forward', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 200 })
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.ok(footerLine(surface.vt).includes('Press Ctrl+D again to exit'))

  surface.app.stop()
  surface.app.start()
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 0, 'the first press after restart must re-arm')
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1, 'only the post-restart second press may exit')
})

test('a session transition clears the armed exit confirmation', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 200 })
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  surface.app.clearExitConfirmation()
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 0, 'a stale first press must not exit the new session')
  surface.vt.sendInput('\x04')
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1)
})

test('the compact footer preset still shows the armed hint', async () => {
  const surface = startAppWithExits({ exitConfirmWindowMs: 200 })
  await surface.vt.waitForRender()
  surface.app.setFooterPreset('compact')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x03')
  await surface.vt.waitForRender()
  assert.ok(footerLine(surface.vt).includes('Press Ctrl+C again to exit'),
    `compact must not hide the armed hint (the user just triggered it):\n${surface.vt.getViewport().join('\n')}`)
})

test('Ctrl+C clears text first, THEN a fast second press exits', async () => {
  const surface = startAppWithExits()
  await surface.vt.waitForRender()
  surface.vt.sendInput('hello world')
  await surface.vt.waitForRender()
  assert.match(surface.vt.getViewport().join('\n'), /hello world/u)
  surface.vt.sendInput('\x03') // clear and arm
  await surface.vt.waitForRender()
  assert.equal(surface.app.seatTextForTest(), '')
  assert.doesNotMatch(surface.vt.getViewport().join('\n'), /hello world/u)
  assert.match(footerLine(surface.vt), /Press Ctrl\+C again to exit/u)
  assert.equal(surface.exits, 0)
  assert.equal(surface.cancels, 0)
  surface.vt.sendInput('\x03') // empty + within the window: exit
  await surface.vt.waitForRender()
  assert.equal(surface.exits, 1, 'same-key confirmation preserves the pi chord')
})

test('a single Esc cancels an active user Shell run without interrupting an Agent Turn', async () => {
  const vt = new VirtualTerminal(100, 24)
  let shellRunning = true
  let shellCancels = 0
  let agentCancels = 0
  let rewinds = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onCancel: () => { agentCancels += 1 },
    onRewind: () => { rewinds += 1 },
    cancelLocalShellIfRunning: () => {
      if (!shellRunning) return false
      shellRunning = false
      shellCancels += 1
      return true
    },
  })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(shellCancels, 1, 'the active Host Shell run is cancelled on the first Esc')
  assert.equal(agentCancels, 0, 'the Agent Turn interrupt remains untouched')
  assert.equal(rewinds, 0, 'the user gesture is not interpreted as rewind')
  vt.sendInput('\x1b')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(shellCancels, 1, 'later idle Esc does not re-cancel the finished Shell')
  assert.equal(agentCancels, 0)
  assert.equal(rewinds, 1, 'ordinary idle double-Esc rewind is preserved after Shell settlement')
})

// ── conversation rewind (fork_rewind plan): idle empty double-Esc ─────────

test('an idle EMPTY double-Esc opens rewind, never cancel', async () => {
  const surface = startAppWithRewind()
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x1b')
  await surface.vt.waitForRender()
  assert.equal(surface.rewinds, 0)
  assert.equal(surface.cancels, 0)
  surface.vt.sendInput('\x1b')
  await surface.vt.waitForRender()
  assert.equal(surface.rewinds, 1, 'empty editor + fast second Esc must rewind')
  assert.equal(surface.cancels, 0)
})

test('an idle NON-EMPTY double-Esc keeps the cancel semantics', async () => {
  const surface = startAppWithRewind()
  await surface.vt.waitForRender()
  surface.vt.sendInput('half-written draft')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x1b')
  surface.vt.sendInput('\x1b')
  await surface.vt.waitForRender()
  assert.equal(surface.rewinds, 0, 'a non-empty draft must never open rewind')
  assert.equal(surface.cancels, 1, 'the historical idle double-Esc cancel stays')
})

test('a slow second Esc never rewinds', async () => {
  const surface = startAppWithRewind()
  await surface.vt.waitForRender()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
  try {
    surface.vt.sendInput('\x1b')
    clock.mockReturnValue(1500)
    surface.vt.sendInput('\x1b')
    await surface.vt.waitForRender()
    assert.equal(surface.rewinds, 0)
    assert.equal(surface.cancels, 0)
  } finally { clock.mockRestore() }
})

test('an intervening key press disarms the double-Esc window', async () => {
  const surface = startAppWithRewind()
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x1b') // arm
  surface.vt.sendInput('\x1b[D') // Left between the presses: disarms
  surface.vt.sendInput('\x1b') // a third Esc within the window: re-arms only
  await surface.vt.waitForRender()
  assert.equal(surface.rewinds, 0, 'Esc + Left + Esc must NOT rewind')
  assert.equal(surface.cancels, 0, 'Esc + Left + Esc must NOT cancel either')
  // A clean consecutive double-Esc after the disarm still fires.
  surface.vt.sendInput('\x1b')
  await surface.vt.waitForRender()
  assert.equal(surface.rewinds, 1, 'a clean consecutive double-Esc still rewinds')
})

test('busy Esc stays a pure cancel — a quick second Esc never rewinds a half turn', async () => {
  const surface = startAppWithRewind()
  await surface.vt.waitForRender()
  surface.app.setBusy(true)
  surface.vt.sendInput('\x1b')
  await surface.vt.waitForRender()
  assert.equal(surface.cancels, 1, 'first busy Esc cancels immediately')
  surface.vt.sendInput('\x1b')
  await surface.vt.waitForRender()
  assert.equal(surface.cancels, 2, 'busy: every Esc cancels at once')
  assert.equal(surface.rewinds, 0, 'busy Esc must never open rewind')
})

test('an open autocomplete owns Esc (closes it, never rewinds)', async () => {
  const surface = startAppWithRewind()
  await surface.vt.waitForRender()
  surface.app.setCommandCompletions(
    [{ name: 'rewind', description: 'Fork this conversation from an earlier user turn', argumentHint: '' }],
    '/ws',
  )
  surface.vt.sendInput('/')
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x1b')
  surface.vt.sendInput('\x1b')
  await surface.vt.waitForRender()
  assert.equal(surface.rewinds, 0, 'autocomplete Esc must close the dropdown, never rewind')
  assert.equal(surface.cancels, 0)
})

test('the subagent viewer owns its Esc (exits, never rewinds)', async () => {
  const vt = new VirtualTerminal(100, 24)
  let cancels = 0
  let rewinds = 0
  let singleEscapes = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onCancel: () => { cancels += 1 },
    onRewind: () => { rewinds += 1 },
    // The runner's viewer exit hook consumes the first Esc.
    onSingleEscape: () => { singleEscapes += 1; return true },
  })
  app.start()

  startedApps.add(app)
  app.setViewerMode({
    parentSessionId: 'session-parent',
    childSessionId: 'session-child',
    label: 'research',
    mode: 'one-shot',
    activity: 'inactive',
  })
  await vt.waitForRender()
  vt.sendInput('\x1b')
  vt.sendInput('\x1b')
  await vt.waitForRender()
  assert.equal(singleEscapes, 2, 'every viewer Esc exits through the single-Esc hook')
  assert.equal(rewinds, 0, 'the viewer owns Esc — rewind must never fire')
  assert.equal(cancels, 0)
})

test('Kitty release/repeat escapes never count toward the double-Esc window', async () => {
  const surface = startAppWithRewind()
  await surface.vt.waitForRender()
  surface.vt.sendInput('\x1b[27;1:3u') // release
  surface.vt.sendInput('\x1b[27;1:2u') // repeat
  await surface.vt.waitForRender()
  assert.equal(surface.rewinds, 0)
  assert.equal(surface.cancels, 0)
  // Real presses still arm and fire the window.
  surface.vt.sendInput('\x1b')
  surface.vt.sendInput('\x1b')
  await surface.vt.waitForRender()
  assert.equal(surface.rewinds, 1, 'release/repeat noise must not break real presses')
})

// Public convenience forwards exact Session identity and the writer's real
// admission outcome. The writer's keepInbox behavior is separately exercised
// by session-writer-port and the mounted Remote submission lifecycle.
test('public interrupt addresses the live id regardless of activity and forwards settlement; absent owner does not write', async () => {
  const calls: string[] = []
  const writer = {
    async cancel(sessionId: string) {
      calls.push(sessionId)
      return { kind: 'indeterminate' as const, error: { code: 'gateway/unknown', message: 'unknown' } }
    },
  }
  for (const status of ['running', 'idle']) {
    const agent = { session: { id: status }, status, cancel: () => assert.fail('the public adapter must use the writer') }
    assert.deepEqual(await interruptAgent(agent, writer), { kind: 'indeterminate', error: { code: 'gateway/unknown', message: 'unknown' } })
  }
  assert.deepEqual(await interruptAgent(undefined, writer), { kind: 'committed', value: undefined })
  assert.deepEqual(calls, ['running', 'idle'])
})
