/**
 * The managed-overlay model (2026-09 revision): stable logical nodes with a
 * single suppressor, explicit visibility intent separate from suppression,
 * per-node focus intent, current logical z-order and physical rebinding across
 * a fullscreen swap. The surface-level lease capability is covered here too.
 * @module @xmoon76/dsh-pi-tui/overlay-broker.vitest
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test, vi } from 'vitest'
import { OverlayBroker, type OverlayBrokerDeps } from '../../src/tui/interaction/overlay-broker.ts'
import type { OverlayHandle } from '@xmoon76/pi-tui'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
interface DisposableApp { isDisposed(): boolean; dispose(): void }
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<DisposableApp>()
afterEach(() => {
  disposeStartedApps()
  fakeFocused = undefined
})

interface FakeHandle extends OverlayHandle {
  label: string
  hiddenLog: string[]
  focusLog: string[]
  /** The `preserveOrder` value of every focus() call (undefined = default). */
  focusOptionsLog: (boolean | undefined)[]
  /** The fork auto-focuses a hidden CAPTURING overlay when it is shown; those
   * implicit focuses are recorded separately from explicit focus() calls. */
  showFocusLog: string[]
  autoFocusOnShow: boolean
  isHandFocused(): boolean
}

/** The fork has exactly ONE physically focused component: the fake handles
 * share this registry so focusing one releases the previously focused one. */
let fakeFocused: FakeHandle | undefined

/** A fake raw overlay handle recording setHidden/hide/focus calls and
 * tracking its own physical focus (so the broker can rebind / restore). It
 * models the fork's `setHidden(false)` auto-focus for a capturing overlay and
 * the single-focused-component invariant. */
function fakeHandle(label: string): FakeHandle {
  let hidden = false
  const handle: FakeHandle = {
    label,
    hiddenLog: [] as string[],
    focusLog: [] as string[],
    focusOptionsLog: [] as (boolean | undefined)[],
    showFocusLog: [] as string[],
    autoFocusOnShow: false,
    isHandFocused: () => fakeFocused === handle,
    hide() {
      handle.hiddenLog.push('hide')
      hidden = false
      if (fakeFocused === handle) fakeFocused = undefined
    },
    setHidden(value: boolean, options?: { preserveOrder?: boolean; preserveFocus?: boolean }) {
      handle.hiddenLog.push(value ? 'hide-temp' : 'show')
      const wasHidden = hidden
      hidden = value
      if (value) {
        if (fakeFocused === handle) fakeFocused = undefined
        return
      }
      // The fork auto-focuses a shown capturing overlay unless the internal
      // restore asks it not to (X056 preserveFocus).
      if (wasHidden && handle.autoFocusOnShow && options?.preserveFocus !== true) {
        handle.showFocusLog.push('focus')
        fakeFocused = handle
      }
    },
    isHidden() { return hidden },
    focus(options?: Parameters<OverlayHandle['focus']>[0]) {
      handle.focusLog.push('focus')
      handle.focusOptionsLog.push(options?.preserveOrder)
      fakeFocused = handle
    },
    unfocus() { if (fakeFocused === handle) fakeFocused = undefined },
    isFocused() { return fakeFocused === handle },
    getBounds() { return undefined },
  }
  return handle
}

/** Emulate the host's two-phase mount: prepare (snapshot), fork mount WITHOUT
 * focus (initialFocus:false), commit (logical graph + the single physical
 * focus transition). */
function mountOverlay(
  broker: OverlayBroker,
  handle: OverlayHandle,
  options: { nonCapturing?: boolean; remountable?: boolean } = {},
): OverlayHandle {
  ;(handle as FakeHandle).autoFocusOnShow = options.nonCapturing !== true
  const prepared = broker.prepareMount(options)
  return broker.commitMount(prepared, handle)
}

test('OverlayBroker: a capturing overlay suppresses visible roots and restores them (with focus) on close', () => {
  const broker = new OverlayBroker()
  const a = fakeHandle('a')
  const b = fakeHandle('b')
  mountOverlay(broker, a)
  assert.equal(a.isFocused(), true)
  const bHandle = mountOverlay(broker, b)
  assert.equal(a.isHidden(), true, 'a is suppressed beneath b')
  assert.equal(broker.graphState().dependents, 1)
  // Close b: a is restored AND re-focused (it owned the keyboard before).
  broker.close(bHandle)
  assert.equal(a.isHidden(), false, 'a restored after b closes')
  assert.equal(a.isFocused(), true, 'a reclaims the keyboard')
  assert.equal(broker.graphState().handles, 1)
  assert.equal(broker.graphState().dependents, 0)
  broker.assertForest()
})

test('OverlayBroker: nonCapturing mounts neither suppress siblings nor steal focus', () => {
  const broker = new OverlayBroker()
  const a = fakeHandle('a')
  const hud = fakeHandle('hud')
  mountOverlay(broker, a)
  mountOverlay(broker, hud, { nonCapturing: true })
  assert.equal(a.isHidden(), false, 'a stays visible under a nonCapturing overlay')
  assert.equal(a.isFocused(), true, 'a keeps the keyboard')
  assert.equal(broker.graphState().dependents, 0)
})

test('OverlayBroker: each active modal suspends a previously focused root and restores its intent', () => {
  for (const modal of ['question', 'saveLocation', 'approval'] as const) {
    const suspension = { suspendedOverlays: new Set<OverlayHandle>() }
    let active = false
    const broker = new OverlayBroker({
      [modal]: () => active ? suspension : undefined,
      focusSeatOwner: () => { fakeFocused = undefined },
    })
    const a = fakeHandle(modal)
    const handle = mountOverlay(broker, a)
    assert.equal(a.isFocused(), true)
    active = true
    broker.suspendVisibleRoots(suspension)
    assert.equal(a.isHidden(), true)
    assert.equal(a.isFocused(), false)
    assert.deepEqual([...suspension.suspendedOverlays], [handle])
    active = false
    broker.resumeSuspendedRoots(suspension)
    assert.equal(a.isHidden(), false)
    assert.equal(a.isFocused(), true)
    assert.equal(suspension.suspendedOverlays.size, 0)
    broker.disposeAll()
  }
})

test('OverlayBroker: a hidden middle close reparents to its graph owner, never flattens into the modal', () => {
  for (const modal of ['question', 'saveLocation'] as const) {
    let suspension: { suspendedOverlays: Set<OverlayHandle> } | undefined
    const broker = new OverlayBroker(
      modal === 'question' ? { question: () => suspension } : { saveLocation: () => suspension },
    )
    const c = fakeHandle('c')
    const a = fakeHandle('a')
    const b = fakeHandle('b')
    const cHandle = mountOverlay(broker, c)
    const aHandle = mountOverlay(broker, a) // A suppresses C
    const bHandle = mountOverlay(broker, b) // B suppresses A
    assert.equal(broker.graphState().dependents, 2)

    suspension = { suspendedOverlays: new Set<OverlayHandle>() }
    broker.suspendVisibleRoots(suspension)
    assert.equal(suspension.suspendedOverlays.size, 1, `${modal}: only the visible front root is suspended`)

    broker.close(aHandle)
    assert.ok(!suspension.suspendedOverlays.has(cHandle), `${modal}: C must not flatten into the modal suspension`)
    assert.equal(broker.graphState().dependents, 1, `${modal}: B now owns C`)
    assert.equal(c.isHidden(), true, `${modal}: C stays hidden under B`)
    broker.assertForest()

    const settling = suspension
    suspension = undefined
    broker.resumeSuspendedRoots(settling)
    assert.equal(c.isHidden(), true, `${modal}: C stays hidden after the modal settles`)
    // The modal is over: closing B finally reveals C.
    broker.close(bHandle)
    assert.equal(c.isHidden(), false, `${modal}: C is revealed when its graph owner closes`)
  }
})

test('OverlayBroker: an explicit show() detaches a suppressed node (forest invariant)', () => {
  const broker = new OverlayBroker()
  const a = fakeHandle('a')
  const b = fakeHandle('b')
  const aHandle = mountOverlay(broker, a)
  mountOverlay(broker, b) // B suppresses A
  assert.equal(broker.graphState().dependents, 1)
  aHandle.setHidden(false) // explicit visibility override
  assert.equal(a.isHidden(), false)
  assert.equal(broker.graphState().dependents, 0, 'A detached from B — no stale parent')
  broker.assertForest()
  // A subsequent close of B must not touch A.
  const bHandle = [...broker.handles()].find(handle => handle !== aHandle)!
  broker.close(bHandle)
  assert.equal(a.isHidden(), false)
})

test('OverlayBroker: an explicit hide() survives its suppressor close (I3)', () => {
  const broker = new OverlayBroker()
  const a = fakeHandle('a')
  const b = fakeHandle('b')
  const aHandle = mountOverlay(broker, a)
  const bHandle = mountOverlay(broker, b)
  assert.equal(a.isHidden(), true)
  aHandle.setHidden(true) // the caller explicitly hides A while suppressed
  assert.equal(broker.graphState().dependents, 1, 'explicit hide keeps the suppression edge')
  broker.close(bHandle)
  assert.equal(a.isHidden(), true, 'the explicit hide must NOT be undone by the owner close')
  aHandle.setHidden(false)
  assert.equal(a.isHidden(), false, 'an explicit show reveals it')
})

test('OverlayBroker: a blur() while suppressed is honored when the owner closes (E)', () => {
  const broker = new OverlayBroker()
  const a = fakeHandle('a')
  const b = fakeHandle('b')
  const aHandle = mountOverlay(broker, a)
  const bHandle = mountOverlay(broker, b)
  const focusCount = a.focusLog.length
  aHandle.unfocus() // the plugin blurs A while it is hidden
  broker.close(bHandle)
  assert.equal(a.isHidden(), false, 'A is revealed')
  assert.equal(a.focusLog.length, focusCount, 'the blurred intent suppresses the restore focus')
})

test('OverlayBroker: hasVisibleModalOverlay tracks policy, hasFocusedOverlay tracks focus', () => {
  const broker = new OverlayBroker()
  const hud = fakeHandle('hud')
  const hudHandle = mountOverlay(broker, hud, { nonCapturing: true })
  assert.equal(broker.hasVisibleModalOverlay(), false, 'a nonCapturing notice is not modal')
  assert.equal(broker.hasFocusedOverlay(), false)
  const a = fakeHandle('a')
  const aHandle = mountOverlay(broker, a)
  assert.equal(broker.hasVisibleModalOverlay(), true)
  assert.equal(broker.hasFocusedOverlay(), true)
  assert.equal(hud.isHidden(), true)
  hudHandle.focus()
  assert.equal(hud.isHidden(), false)
  assert.equal(hud.isFocused(), true)
  assert.equal(broker.hasFocusedOverlay(), true, 'the explicitly focused nonCapturing notice owns the keyboard')
  assert.equal(broker.hasVisibleModalOverlay(), true)
  broker.close(aHandle)
  assert.equal(broker.hasVisibleModalOverlay(), false, 'only the (focused) nonCapturing notice remains')
  assert.equal(broker.hasFocusedOverlay(), true)
})

test('OverlayBroker: close is idempotent and a closed handle is inert', () => {
  const broker = new OverlayBroker()
  const a = fakeHandle('a')
  const aHandle = mountOverlay(broker, a)
  broker.close(aHandle)
  const log = [...a.hiddenLog]
  broker.close(aHandle) // no-op
  aHandle.focus()
  aHandle.setHidden(false)
  assert.deepEqual(a.hiddenLog, log)
  assert.equal(aHandle.isFocused(), false)
  assert.equal(broker.graphState().handles, 0)
  assert.equal(aHandle.isHidden(), true)
})

test('OverlayBroker: disposeAll physically unmounts every node without restoring', () => {
  const broker = new OverlayBroker()
  const a = fakeHandle('a')
  const b = fakeHandle('b')
  mountOverlay(broker, a)
  mountOverlay(broker, b)
  broker.disposeAll()
  assert.deepEqual(a.hiddenLog, ['hide-temp', 'hide'], 'a is suppressed then physically unmounted')
  assert.deepEqual(b.hiddenLog, ['hide'], 'b is physically unmounted')
  assert.equal(broker.graphState().handles, 0)
  broker.disposeAll() // idempotent
  assert.deepEqual(a.hiddenLog, ['hide-temp', 'hide'])
})

test('a throwing physical hide cannot strand later hides and still clears the logical graph', () => {
  const broker = new OverlayBroker()
  const a = fakeHandle('a')
  const b = fakeHandle('b')
  const c = fakeHandle('c')
  mountOverlay(broker, a, { nonCapturing: true })
  mountOverlay(broker, b, { nonCapturing: true })
  mountOverlay(broker, c, { nonCapturing: true })
  const failure = new Error('hide failed')
  b.hide = () => { b.hiddenLog.push('hide'); throw failure }

  assert.throws(() => broker.disposeAll(), (error: unknown) => error === failure,
    'the collected physical-hide failure is observable')
  assert.deepEqual(a.hiddenLog, ['hide'], 'the hide before the throwing one ran')
  assert.deepEqual(b.hiddenLog, ['hide'], 'the throwing hide was attempted')
  assert.deepEqual(c.hiddenLog, ['hide'], 'the hide AFTER the throwing one still ran')
  assert.equal(broker.graphState().handles, 0,
    'the logical graph is emptied in the same batch even though disposeAll throws')

  broker.disposeAll()
  assert.equal(broker.graphState().handles, 0)
  assert.deepEqual(a.hiddenLog, ['hide'], 'a second disposeAll hides nothing (inert)')
})

test('OverlayBroker: detach + rebind preserves topology, visibility, focus intent and z-order', () => {
  const broker = new OverlayBroker()
  const a = fakeHandle('a')
  const b = fakeHandle('b')
  const aHandle = mountOverlay(broker, a, { remountable: true })
  mountOverlay(broker, b, { remountable: true })
  broker.detachPhysical()
  // Re-create the raw projections back → front by the CURRENT logical order.
  const order = broker.remountOrder()
  assert.equal(order.length, 2)
  const nextA = fakeHandle('a2')
  const nextB = fakeHandle('b2')
  broker.rebind(aHandle, nextA)
  broker.rebind(order[1]!, nextB)
  assert.equal(nextA.isHidden(), true, 'A stays suppressed after the rebind')
  assert.equal(nextB.isHidden(), false, 'B stays visible')
  assert.equal(nextB.isFocused(), false)
  broker.restoreFocusAfterSwap()
  assert.equal(nextB.isFocused(), true, 'the pre-swap keyboard owner is restored')
  broker.close(aHandle)
  assert.equal(broker.graphState().handles, 1)
})

test('OverlayBroker: detachPhysical closes non-remountable nodes', () => {
  const broker = new OverlayBroker()
  const a = fakeHandle('a')
  const b = fakeHandle('b')
  mountOverlay(broker, a) // non-remountable
  mountOverlay(broker, b, { remountable: true })
  broker.detachPhysical()
  assert.equal(broker.graphState().handles, 1, 'only the remountable node survives')
  assert.deepEqual(a.hiddenLog, ['hide-temp', 'hide'], 'the non-remountable overlay is closed')
})

// ── Surface-level: the managed overlay lease ───────────────────────────────

test('TuiApp: a plugin overlay lease mounts through the broker and closes idempotently', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  // A plugin overlay via the public lease API.
  const lease = app.showExtensionOverlay({
    kind: 'frame',
    child: { kind: 'text', spans: [{ text: 'plugin overlay' }] },
  })
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  let view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('plugin overlay'), `overlay content missing:\n${view}`)
  // The broker tracks it.
  assert.equal(app.overlayGraphState().handles, 1)
  assert.equal(app.ownedExtensionOverlayLeasesForTest(), 1)
  // hide/show toggles visibility without closing.
  lease.hide()
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(!view.includes('plugin overlay'), `hidden overlay still visible:\n${view}`)
  lease.show()
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('plugin overlay'), `re-shown overlay missing:\n${view}`)
  // close is idempotent and removes the overlay.
  lease.close()
  lease.close()
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(!view.includes('plugin overlay'), `closed overlay still visible:\n${view}`)
  assert.equal(app.overlayGraphState().handles, 0)
  assert.equal(app.ownedExtensionOverlayLeasesForTest(), 0)
  app.stop()
})

test('TuiApp: the surface dispose closes every still-owned plugin overlay lease', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  const lease = app.showExtensionOverlay({ kind: 'text', spans: [{ text: 'lease overlay' }] })
  await vt.waitForRender()
  app.dispose()
  lease.show()
  lease.hide()
  lease.close() // must not throw
  assert.equal(app.overlayGraphState().handles, 0)
  assert.equal(app.ownedExtensionOverlayLeasesForTest(), 0, 'dispose must drop every owned lease')
})

test('TuiApp: final dispose stops the output viewer refresh timer even without the closer (X007)', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    const vt = new VirtualTerminal(80, 24)
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
    app.start()
    startedApps.add(app)
    await vt.waitForRender()
    let refreshes = 0
    app.openOutputViewer({
      title: 'job output',
      initial: '',
      refresh: () => { refreshes += 1; return 'tick' },
      intervalMs: 10,
    })
    vi.advanceTimersByTime(10)
    assert.ok(refreshes >= 1, 'the viewer must refresh while open')
    app.dispose()
    const afterDispose = refreshes
    vi.advanceTimersByTime(1000)
    assert.equal(refreshes, afterDispose, 'the refresh timer must not fire after final dispose')
  } finally {
    vi.useRealTimers()
  }
})

test('TuiApp: openOutputViewer after final dispose mints no refresh timer (round-1 P1)', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    const vt = new VirtualTerminal(80, 24)
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
    app.start()
    startedApps.add(app)
    await vt.waitForRender()
    app.dispose()
    let refreshes = 0
    const closer = app.openOutputViewer({
      title: 'job output',
      initial: '',
      refresh: () => { refreshes += 1; return 'tick' },
      intervalMs: 10,
    })
    closer() // must be inert
    vi.advanceTimersByTime(1000)
    assert.equal(refreshes, 0, 'a disposed surface must not mint a refresh timer')
  } finally {
    vi.useRealTimers()
  }
})

test('TuiApp: final dispose leaves the terminal cursor VISIBLE (every overlay unmount runs before stop)', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  app.openOutputViewer({ title: 'job output', initial: '', refresh: () => 'tick' })
  await vt.waitForRender()
  app.dispose()
  assert.equal(vt.cursorWrites.at(-1), '\x1b[?25h', 'the final cursor sequence must be SHOW')
})

test('TuiApp: a plugin overlay lease survives a fullscreen toggle (round-1 finding 2)', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  const lease = app.showExtensionOverlay({ kind: 'text', spans: [{ text: 'fs overlay' }] })
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  let view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('fs overlay'), 'the overlay renders in regular mode')
  app.setFullscreen(true)
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('fs overlay'), `the overlay must survive into fullscreen:\n${view}`)
  lease.hide()
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(!view.includes('fs overlay'), 'the lease hide must work in fullscreen')
  lease.show()
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('fs overlay'), 'the lease show must restore it in fullscreen')
  app.setFullscreen(false)
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('fs overlay'), `the overlay must survive back into regular:\n${view}`)
  lease.close()
  await vt.waitForRender()
  view = vt.getViewport().map(strip).join('\n')
  assert.ok(!view.includes('fs overlay'), 'close must remove the overlay')
  app.stop()
})

test('TuiApp: a LATE showExtensionOverlay after dispose is inert — no new lease, no revived overlay (P1-09)', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  app.dispose()
  assert.equal(app.ownedExtensionOverlayLeasesForTest(), 0, 'dispose leaves zero owned leases')
  const late = app.showExtensionOverlay({ kind: 'text', spans: [{ text: 'too late' }] })
  assert.equal(app.ownedExtensionOverlayLeasesForTest(), 0, 'a late overlay must not mint a new lease')
  assert.equal(app.overlayGraphState().handles, 0, 'a late overlay must not revive the broker graph')
  late.show()
  late.hide()
  late.close()
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(!view.includes('too late'), 'a late overlay never renders')
  app.dispose() // idempotent
})

test('TuiApp: closing a capturing overlay restores the underlying overlay seat AND physical focus (shared close invariant)', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  const view = (): string => vt.getViewport().map(strip).join('\n')

  const a = app.openPicker([{ value: 'a', label: 'overlay A' }], () => {}, () => {})
  await vt.waitForRender()
  const b = app.openPicker([{ value: 'b', label: 'overlay B' }], () => {}, () => {})
  await vt.waitForRender()
  assert.ok(view().includes('overlay B'), `B must be visible:\n${view()}`)
  assert.equal(app.focusSeatForTest(), 'overlay')

  b.close?.()
  await vt.waitForRender()
  assert.ok(view().includes('overlay A'), `A must be restored:\n${view()}`)
  assert.ok(!view().includes('overlay B'), `B must be gone:\n${view()}`)
  assert.equal(app.focusSeatForTest(), 'overlay', 'the restored A owns the derived seat')
  assert.notEqual(app.focusedComponentForTest(), app.seatEditorForTest().component,
    'the restored A holds physical focus, not the editor')
  assert.equal(app.overlayGraphState().handles, 1, 'only A remains tracked')

  a.close?.()
  await vt.waitForRender()
  assert.equal(app.focusSeatForTest(), 'editor')
  assert.equal(app.focusedComponentForTest(), app.seatEditorForTest().component,
    'the editor regains physical focus when the stack empties')
  assert.equal(app.overlayGraphState().handles, 0)
  app.stop()
})

test('TuiApp: a stable capturing overlay hide()/show() moves the keyboard seat', async () => {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()

  const lease = app.showExtensionOverlay({ kind: 'text', spans: [{ text: 'stable overlay' }] })
  await vt.waitForRender()
  assert.equal(app.focusSeatForTest(), 'overlay')
  assert.notEqual(app.focusedComponentForTest(), app.seatEditorForTest().component,
    'a capturing lease takes physical focus on mount')

  lease.hide()
  await vt.waitForRender()
  assert.equal(app.focusedComponentForTest(), app.seatEditorForTest().component,
    'hiding the lease returns physical focus to the editor')
  assert.equal(app.focusSeatForTest(), 'editor', 'a hidden capturing overlay must not own the seat')

  lease.show()
  await vt.waitForRender()
  assert.equal(app.focusSeatForTest(), 'overlay')
  assert.notEqual(app.focusedComponentForTest(), app.seatEditorForTest().component)
  lease.close()
  app.stop()
})

test('OverlayBroker: an explicit focus() on a suppressed nonCapturing node detaches and focuses it (F)', () => {
  const broker = new OverlayBroker()
  const hud = fakeHandle('hud')
  const b = fakeHandle('b')
  const hudHandle = mountOverlay(broker, hud, { nonCapturing: true })
  mountOverlay(broker, b) // B suppresses the HUD (it was a visible root)
  assert.equal(hud.isHidden(), true)
  assert.equal(broker.graphState().dependents, 1)

  hudHandle.focus()
  assert.equal(hud.isHidden(), false, 'the explicit focus reveals it')
  assert.equal(hud.isFocused(), true, 'a nonCapturing node can own the keyboard on request')
  assert.equal(broker.graphState().dependents, 0, 'it detached from B')
  assert.equal(broker.hasFocusedOverlay(), true)
  broker.assertForest()
})

test('OverlayBroker: an explicit show() of a nonCapturing node does not fabricate focus (B)', () => {
  const broker = new OverlayBroker()
  const hud = fakeHandle('hud')
  const b = fakeHandle('b')
  const hudHandle = mountOverlay(broker, hud, { nonCapturing: true })
  mountOverlay(broker, b) // B suppresses the HUD
  assert.equal(hud.isHidden(), true)

  hudHandle.setHidden(false)
  assert.equal(hud.isHidden(), false, 'the explicit show reveals it')
  assert.equal(hud.isFocused(), false, 'a nonCapturing show must not fabricate keyboard focus')
  assert.equal(broker.graphState().dependents, 0, 'it detached from B')
  assert.equal(b.isFocused(), true, 'B keeps the keyboard')
})

test('OverlayBroker: a node mounted under a modal becomes a root when the modal settles (reviewer P1)', () => {
  const suspension = { suspendedOverlays: new Set<OverlayHandle>() }
  let modalActive = false
  const broker = new OverlayBroker({ saveLocation: () => modalActive ? suspension : undefined })
  const a = fakeHandle('a')
  const aHandle = mountOverlay(broker, a)
  assert.equal(a.isFocused(), true)
  modalActive = true
  broker.suspendVisibleRoots(suspension)
  const b = fakeHandle('b')
  const bHandle = mountOverlay(broker, b) // mounted while the modal owns the seat
  assert.equal(b.isHidden(), true)
  assert.deepEqual([...suspension.suspendedOverlays], [aHandle, bHandle])
  assert.equal(broker.graphState().dependents, 0)
  modalActive = false
  broker.resumeSuspendedRoots(suspension)
  assert.equal(a.isHidden(), false)
  assert.equal(b.isHidden(), false, 'the node mounted under the modal is revealed')
  assert.equal(b.isFocused(), true)

  const c = fakeHandle('c')
  mountOverlay(broker, c) // a new capturing overlay must suppress BOTH resumed roots
  assert.equal(a.isHidden(), true)
  assert.equal(b.isHidden(), true, 'the resumed node must participate in suppression')
  assert.equal(broker.graphState().dependents, 2)
  broker.assertForest()
})

test('OverlayBroker: children re-homed into a modal suspension still become roots (reviewer P1)', () => {
  const suspension = { suspendedOverlays: new Set<OverlayHandle>() }
  let modalActive = false
  const broker = new OverlayBroker({ question: () => modalActive ? suspension : undefined })
  const b = fakeHandle('b')
  const a = fakeHandle('a')
  mountOverlay(broker, b) // root B
  const aHandle = mountOverlay(broker, a) // A suppresses B
  assert.equal(a.isFocused(), true)
  modalActive = true
  broker.suspendVisibleRoots(suspension) // suspends the visible front root A only
  broker.close(aHandle) // B is re-homed into the modal suspension
  modalActive = false
  broker.resumeSuspendedRoots(suspension)
  assert.equal(b.isHidden(), false, 'the re-homed child is revealed')
  assert.equal(b.isFocused(), true)

  const c = fakeHandle('c')
  mountOverlay(broker, c)
  assert.equal(b.isHidden(), true, 'the re-homed child must participate in suppression')
  assert.equal(broker.graphState().dependents, 1)
  broker.assertForest()
})

test('OverlayBroker: an explicitly focused nonCapturing node keeps focus across an overlay suppression (reviewer P1-2)', () => {
  const broker = new OverlayBroker()
  const hud = fakeHandle('hud')
  const hudHandle = mountOverlay(broker, hud, { nonCapturing: true })
  hudHandle.focus()
  assert.equal(hud.isFocused(), true)

  const b = fakeHandle('b')
  const bHandle = mountOverlay(broker, b) // suppresses the focused HUD
  assert.equal(hud.isHidden(), true)
  broker.close(bHandle)
  assert.equal(hud.isHidden(), false)
  assert.equal(hud.isFocused(), true, 'the explicit focus intent survives the suppression')
  assert.equal(broker.hasFocusedOverlay(), true)
})

test('OverlayBroker: an explicitly focused nonCapturing node keeps focus across a modal suspension (reviewer P1-2)', () => {
  const suspension = { suspendedOverlays: new Set<OverlayHandle>() }
  let modalActive = false
  const broker = new OverlayBroker({ saveLocation: () => modalActive ? suspension : undefined })
  const hud = fakeHandle('hud')
  const hudHandle = mountOverlay(broker, hud, { nonCapturing: true })
  hudHandle.focus()
  assert.equal(hud.isFocused(), true)
  modalActive = true
  broker.suspendVisibleRoots(suspension)
  assert.equal(hud.isHidden(), true)
  modalActive = false
  broker.resumeSuspendedRoots(suspension)
  assert.equal(hud.isHidden(), false)
  assert.equal(hud.isFocused(), true, 'the saved focus intent must not be vetoed by the mount policy')
  assert.equal(broker.hasFocusedOverlay(), true)
})

test('OverlayBroker: closing a directly modal-suspended overlay never steals the modal seat (reviewer P1-3)', () => {
  for (const modal of ['question', 'saveLocation', 'approval'] as const) {
    const suspension = { suspendedOverlays: new Set<OverlayHandle>() }
    let active = false
    let calls = 0
    const broker = new OverlayBroker({
      [modal]: () => active ? suspension : undefined,
      focusSeatOwner: () => { calls += 1 },
    })
    const a = fakeHandle('a')
    mountOverlay(broker, a)
    assert.equal(a.isFocused(), true)
    active = true
    broker.suspendVisibleRoots(suspension)
    const b = fakeHandle('b')
    const bHandle = mountOverlay(broker, b) // direct-suspended under the active modal
    calls = 0
    broker.close(bHandle)
    assert.equal(calls, 0, `${modal}: the modal frame keeps physical focus`)
    assert.equal(broker.graphState().dependents, 0)
    assert.equal(a.isHidden(), true, `${modal}: the existing suspension is untouched`)
  }
})

test('OverlayBroker: closing a hidden root never steals a surviving front overlay keyboard (P1-1)', () => {
  const broker = new OverlayBroker()
  const c = fakeHandle('c')
  const a = fakeHandle('a')
  mountOverlay(broker, c, { remountable: true })
  const aHandle = mountOverlay(broker, a, { remountable: true }) // A suppresses C
  aHandle.setHidden(true) // A temporarily hidden while C stays under it
  const b = fakeHandle('b')
  const bHandle = mountOverlay(broker, b, { remountable: true }) // an independent, focused front root
  assert.equal(b.isFocused(), true)
  const cFocusCalls = c.focusLog.length

  broker.close(aHandle)
  assert.equal(c.isHidden(), false, 'C is revealed')
  assert.equal(c.focusLog.length, cFocusCalls, 'the reveal must not focus C over the surviving B')
  assert.equal(b.isFocused(), true, 'B keeps the keyboard')
  const order = broker.remountOrder()
  assert.ok(order[order.length - 1] === bHandle, 'B stays the current front')
})

test('OverlayBroker: reveal is an internal restore that preserves the current order (P2-3)', () => {
  const broker = new OverlayBroker()
  const c = fakeHandle('c')
  const h = fakeHandle('h')
  const cHandle = mountOverlay(broker, c, { remountable: true })
  const hHandle = mountOverlay(broker, h, { nonCapturing: true, remountable: true })
  cHandle.unfocus() // C blurred but still visible; H is the visual front
  const a = fakeHandle('a')
  const aHandle = mountOverlay(broker, a, { remountable: true }) // A suppresses C and H
  broker.close(aHandle) // reveals C (capturing) and H
  const order = broker.remountOrder()
  assert.equal(order.length, 2)
  assert.ok(order[order.length - 1] === hHandle,
    'the internal restore must NOT promote the capturing C above the HUD')
  assert.ok(order[0] === cHandle)
})

test('OverlayBroker: a rebind restore focuses the surviving owner without promoting it', () => {
  const broker = new OverlayBroker()
  const a = fakeHandle('a')
  const aHandle = mountOverlay(broker, a, { nonCapturing: true, remountable: true })
  aHandle.focus() // explicit focus: A owns the keyboard and is promoted
  const h = fakeHandle('h')
  const hHandle = mountOverlay(broker, h, { nonCapturing: true, remountable: true }) // later HUD, higher z
  const before = broker.remountOrder()
  assert.ok(before[before.length - 1] === hHandle, 'the later HUD is the front before the swap')

  broker.detachPhysical()
  const nextA = fakeHandle('a2')
  const nextH = fakeHandle('h2')
  broker.rebind(aHandle, nextA)
  broker.rebind(hHandle, nextH)
  assert.equal(nextA.isFocused(), false, 'a nonCapturing show does not focus')
  assert.equal(nextH.isFocused(), false)

  broker.restoreFocusAfterSwap()
  assert.equal(nextA.isFocused(), true, 'the surviving owner regains the keyboard')
  assert.deepEqual(nextA.focusOptionsLog, [true],
    'the rebind restore must pass preserveOrder to the fork')
  const after = broker.remountOrder()
  assert.ok(after[after.length - 1] === hHandle,
    'the rebind restore must NOT promote the owner above the higher-z HUD')
})

test('OverlayBroker: a nested mount during the mount focus keeps the logical front order', () => {
  const broker = new OverlayBroker()
  let cHandle: OverlayHandle | undefined
  const b = fakeHandle('b')
  const baseFocus = b.focus.bind(b)
  // B's focus callback mounts a nested nonCapturing HUD (the atomic commit
  // focuses AFTER registering the graph, so this runs inside commitMount).
  b.focus = (options?: Parameters<OverlayHandle['focus']>[0]) => {
    baseFocus(options)
    if (cHandle === undefined) {
      cHandle = mountOverlay(broker, fakeHandle('c'), { nonCapturing: true, remountable: true })
    }
  }
  mountOverlay(broker, b, { remountable: true })
  const order = broker.remountOrder()
  assert.equal(order.length, 2)
  assert.ok(order[order.length - 1] === cHandle,
    'the nested HUD mounted later and must stay the logical front')
  assert.ok(order[0] !== cHandle)
})

test('OverlayBroker: an explicit focus whose show callback mounts a nested capture keeps the front order', () => {
  const broker = new OverlayBroker()
  let cHandle: OverlayHandle | undefined
  const a = fakeHandle('a')
  const baseSetHidden = a.setHidden.bind(a)
  a.setHidden = (value: boolean, options?: { preserveOrder?: boolean; preserveFocus?: boolean }) => {
    baseSetHidden(value, options)
    // A's capturing show focuses it, and its onFocus mounts a nested capture C
    // that suppresses and hides A again.
    if (value === false && cHandle === undefined && a.autoFocusOnShow) {
      cHandle = mountOverlay(broker, fakeHandle('c'), { remountable: true })
    }
  }
  const aHandle = mountOverlay(broker, a, { remountable: true })
  aHandle.setHidden(true) // A is a hidden root
  assert.equal(a.isHidden(), true)

  aHandle.focus() // explicit focus → show → nested C suppresses A
  assert.ok(cHandle !== undefined, 'the nested capture mounted')
  assert.equal(a.isHidden(), true, 'C hid A')
  const order = broker.remountOrder()
  assert.equal(order.length, 2)
  assert.ok(order[order.length - 1] === cHandle, 'the nested capture owns the logical front')
  assert.ok(order[0] === aHandle)
})

test('OverlayBroker: a blur inside the focus callback keeps the released intent', () => {
  const broker = new OverlayBroker()
  const a = fakeHandle('a')
  const aHandle = mountOverlay(broker, a)
  // Simulate the plugin's onFocus calling blur(): the raw focus() re-enters
  // unfocus() with the node's own stable handle.
  const baseFocus = a.focus.bind(a)
  let reenter = false
  a.focus = (options?: Parameters<OverlayHandle['focus']>[0]) => {
    baseFocus(options)
    if (reenter) {
      reenter = false
      broker.unfocus(aHandle)
    }
  }
  aHandle.unfocus()
  assert.equal(a.isFocused(), false)
  reenter = true
  aHandle.focus() // the callback blurs it again

  // A nonCapturing sibling does not re-derive A's intent from physical focus,
  // so a stale logical intent would wrongly resurrect A when the sibling
  // closes.
  const bHandle = mountOverlay(broker, fakeHandle('b'), { nonCapturing: true })
  bHandle.focus()
  assert.equal(broker.hasFocusedOverlay(), true)
  broker.close(bHandle)
  assert.equal(a.isFocused(), false, 'the released intent must win over the stale focus request')
  assert.equal(broker.hasFocusedOverlay(), false)
})

test('OverlayBroker: a blur inside an explicit focus callback keeps the node unfocused', () => {
  const broker = new OverlayBroker()
  const a = fakeHandle('a')
  const aHandle = mountOverlay(broker, a)
  // A is hidden; its explicit show focuses it and the plugin's onFocus blurs it
  // again (A stays visible, but the released intent must win).
  let reenter = false
  const baseSetHidden = a.setHidden.bind(a)
  a.setHidden = (value: boolean, options?: { preserveOrder?: boolean; preserveFocus?: boolean }) => {
    baseSetHidden(value, options)
    if (value === false && reenter) {
      reenter = false
      broker.unfocus(aHandle)
    }
  }
  aHandle.setHidden(true)
  assert.equal(a.isHidden(), true)
  reenter = true
  aHandle.focus()
  assert.equal(a.isFocused(), false, 'the callback blur must win over the explicit focus')

  // A nonCapturing sibling does not re-derive A's intent, so nothing may
  // resurrect the released A afterwards.
  const bHandle = mountOverlay(broker, fakeHandle('b'), { nonCapturing: true })
  bHandle.focus()
  broker.close(bHandle)
  assert.equal(a.isFocused(), false, 'the released intent must survive the sibling close')
})

test('OverlayBroker: a mount focus callback that closes, hides or unfocuses the overlay keeps focusedSeat aligned', () => {
  for (const action of ['close', 'hide', 'unfocus'] as const) {
    let seat: 'editor' | 'overlay' = 'editor'
    const deps = {
      focusSeatOwner: () => { fakeFocused = undefined },
      reconcileFocusSeat: () => { seat = broker.hasFocusedOverlay() ? 'overlay' : 'editor' },
    } as OverlayBrokerDeps & { setFocusSeat?: (seat: 'overlay') => void }
    // The pre-fix mount wrote this coarse seat after the callback; keep the
    // legacy dependency observable so the regression is a real seat mismatch,
    // not merely a call-count assertion.
    deps.setFocusSeat = () => { seat = 'overlay' }
    const broker = new OverlayBroker(deps)
    const prepared = broker.prepareMount()
    const raw = fakeHandle(action)
    const handle = prepared.node.wrapper
    const baseFocus = raw.focus.bind(raw)
    raw.focus = (options?: Parameters<OverlayHandle['focus']>[0]) => {
      baseFocus(options)
      if (action === 'close') broker.close(handle)
      else if (action === 'hide') broker.setExplicitHidden(handle, true)
      else broker.unfocus(handle)
    }
    broker.commitMount(prepared, raw)
    assert.equal(raw.isFocused(), false, `${action}: the callback released the new overlay`)
    assert.equal(broker.hasFocusedOverlay(), false)
    assert.equal(seat, 'editor', `${action}: commitMount must not re-assert the overlay seat after the callback`)
  }
})

test('OverlayBroker: an old overlay blur callback that unfocuses the mounting overlay keeps focusedSeat aligned', () => {
  let seat: 'editor' | 'overlay' = 'editor'
  const deps = {
    focusSeatOwner: () => { fakeFocused = undefined },
    reconcileFocusSeat: () => { seat = broker.hasFocusedOverlay() ? 'overlay' : 'editor' },
  } as OverlayBrokerDeps & { setFocusSeat?: (seat: 'overlay') => void }
  deps.setFocusSeat = () => { seat = 'overlay' }
  const broker = new OverlayBroker(deps)
  mountOverlay(broker, fakeHandle('old'))
  assert.equal(seat, 'overlay')

  const prepared = broker.prepareMount()
  const next = fakeHandle('next')
  const nextHandle = prepared.node.wrapper
  const baseFocus = next.focus.bind(next)
  next.focus = (options?: Parameters<OverlayHandle['focus']>[0]) => {
    baseFocus(options)
    // The fork blurs the previous owner synchronously during focusPhysical;
    // its plugin callback releases the incoming overlay again.
    broker.unfocus(nextHandle)
  }
  broker.commitMount(prepared, next)
  assert.equal(next.isFocused(), false)
  assert.equal(broker.hasFocusedOverlay(), false)
  assert.equal(seat, 'editor', 'the blur callback wins over the mount seat assertion')
})

test('OverlayBroker: a hidden capturing focus whose show mounts a nonCapturing HUD keeps the HUD in front', () => {
  const broker = new OverlayBroker()
  const a = fakeHandle('a')
  const aHandle = mountOverlay(broker, a, { remountable: true })
  let hudHandle: OverlayHandle | undefined
  const baseSetHidden = a.setHidden.bind(a)
  a.setHidden = (value: boolean, options?: { preserveOrder?: boolean; preserveFocus?: boolean }) => {
    baseSetHidden(value, options)
    // The capturing show focuses A; its onFocus then mounts a nonCapturing HUD
    // that must keep the higher z (it mounted later).
    if (value === false && hudHandle === undefined) {
      hudHandle = mountOverlay(broker, fakeHandle('h'), { nonCapturing: true, remountable: true })
    }
  }
  aHandle.setHidden(true) // A is a hidden capturing root
  assert.equal(a.isHidden(), true)

  aHandle.focus() // show already focuses A → onFocus mounts H
  assert.ok(hudHandle !== undefined, 'the nested HUD mounted from onFocus')
  assert.equal(a.isFocused(), true, 'A owns the keyboard')
  const order = broker.remountOrder()
  assert.equal(order.length, 2)
  assert.ok(order[order.length - 1] === hudHandle,
    'the later nonCapturing HUD must keep the logical front')
  assert.ok(order[0] === aHandle)
})

test('OverlayBroker: a newer focus from the release callback survives a stale blur', () => {
  const broker = new OverlayBroker()
  const a = fakeHandle('a')
  const aHandle = mountOverlay(broker, a)
  const b = fakeHandle('b')
  mountOverlay(broker, b) // B suppresses A
  aHandle.setHidden(false) // A explicit show: detach + focus A
  assert.equal(a.isFocused(), true)
  // B's focus (the release target) re-enters A.focus().
  const baseFocus = b.focus.bind(b)
  let reenter = false
  b.focus = (options?: Parameters<OverlayHandle['focus']>[0]) => {
    baseFocus(options)
    if (reenter) {
      reenter = false
      aHandle.focus()
    }
  }
  reenter = true
  aHandle.unfocus() // release → focus B → B.onFocus → A.focus()
  assert.equal(a.isFocused(), true, 'the callback focus is newer than the blur')
  assert.equal(broker.hasFocusedOverlay(), true)
})

test('OverlayBroker: a newer focus from the release callback survives a stale hide', () => {
  const broker = new OverlayBroker()
  const a = fakeHandle('a')
  const aHandle = mountOverlay(broker, a)
  const b = fakeHandle('b')
  mountOverlay(broker, b)
  aHandle.setHidden(false)
  assert.equal(a.isFocused(), true)
  const baseFocus = b.focus.bind(b)
  let reenter = false
  b.focus = (options?: Parameters<OverlayHandle['focus']>[0]) => {
    baseFocus(options)
    if (reenter) {
      reenter = false
      aHandle.focus()
    }
  }
  reenter = true
  aHandle.setHidden(true) // release → focus B → B.onFocus → A.focus()
  assert.equal(a.isHidden(), false, 'the callback focus re-showed A')
  assert.equal(a.isFocused(), true)
  assert.equal(broker.hasFocusedOverlay(), true)
})

test('OverlayBroker: a re-show during the suspend release wins over the suspension', () => {
  const suspension = { suspendedOverlays: new Set<OverlayHandle>() }
  let modalActive = false
  let bHandle: OverlayHandle | undefined
  const broker = new OverlayBroker({
    question: () => modalActive ? suspension : undefined,
    // The release (focusing the seat owner) synchronously lets a plugin issue
    // a NEWER explicit show on a sibling.
    focusSeatOwner: () => { bHandle?.setHidden(false) },
  })
  const a = fakeHandle('a')
  const aHandle = mountOverlay(broker, a)
  const b = fakeHandle('b')
  bHandle = mountOverlay(broker, b, { nonCapturing: true })
  assert.equal(a.isFocused(), true)

  modalActive = true
  broker.suspendVisibleRoots(suspension)
  assert.equal(b.isHidden(), false, 'the callback re-show must keep B visible')
  assert.equal(a.isHidden(), true, 'A is still suspended')
  assert.ok(suspension.suspendedOverlays.has(aHandle))
  assert.ok(!suspension.suspendedOverlays.has(bHandle), 'the newer show detached B from the suspension')
})

test('OverlayBroker: a newer focus from the detach seat release is restored after the swap', () => {
  const a = fakeHandle('a')
  const b = fakeHandle('b')
  let bHandle: OverlayHandle | undefined
  let released = false
  const broker = new OverlayBroker({
    // The seat handoff blurs A, whose onBlur issues a newer B.focus().
    focusSeatOwner: () => {
      if (!released && bHandle !== undefined) {
        released = true
        bHandle.focus()
      }
    },
  })
  const aHandle = mountOverlay(broker, a, { remountable: true })
  bHandle = mountOverlay(broker, b, { nonCapturing: true, remountable: true })
  assert.equal(a.isFocused(), true)

  broker.detachPhysical()
  const nextA = fakeHandle('a2')
  const nextB = fakeHandle('b2')
  broker.rebind(aHandle, nextA)
  broker.rebind(bHandle, nextB)
  broker.restoreFocusAfterSwap()
  assert.equal(nextB.isFocused(), true, 'the newer owner wins after the swap')
  assert.equal(nextA.isFocused(), false, 'the stale pre-swap owner is not restored')
})

test('OverlayBroker: a newer focus during the modal release wins on settle', () => {
  const suspension = { suspendedOverlays: new Set<OverlayHandle>() }
  let modalActive = false
  let bHandle: OverlayHandle | undefined
  let released = false
  const broker = new OverlayBroker({
    question: () => modalActive ? suspension : undefined,
    focusSeatOwner: () => {
      if (!released && bHandle !== undefined) {
        released = true
        bHandle.focus() // A NEWER explicit focus during the suspension release
      }
    },
  })
  const a = fakeHandle('a')
  mountOverlay(broker, a)
  const b = fakeHandle('b')
  bHandle = mountOverlay(broker, b, { nonCapturing: true })

  modalActive = true
  broker.suspendVisibleRoots(suspension)
  assert.equal(suspension.suspendedOverlays.has(bHandle), false, 'B detached from the suspension')
  assert.equal(a.isHidden(), true)
  modalActive = false
  broker.resumeSuspendedRoots(suspension)
  assert.equal(b.isFocused(), true, 'the newer B wins on settle')
  assert.equal(a.isFocused(), false, 'A is not re-focused over the newer owner')
})

test('OverlayBroker: an explicit unfocus target set from onFocus is not overridden', () => {
  let seatCalls = 0
  const broker = new OverlayBroker({ focusSeatOwner: () => { seatCalls += 1 } })
  const b = fakeHandle('b')
  let bHandle: OverlayHandle | undefined
  let arm = false
  const baseFocus = b.focus.bind(b)
  b.focus = (options?: Parameters<OverlayHandle['focus']>[0]) => {
    baseFocus(options)
    if (arm) {
      arm = false
      bHandle?.unfocus({ target: null })
    }
  }
  bHandle = mountOverlay(broker, b)
  bHandle.unfocus()
  seatCalls = 0
  arm = true
  bHandle.focus() // onFocus forwards an explicit unfocus target
  assert.equal(seatCalls, 0, 'the caller-supplied target must not be overridden by the seat fallback')
})
