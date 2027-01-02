/**
 * Hosted overlay kernel + Session Hub overrides regression suite (Phase 1A).
 *
 * Covers the four load-bearing invariants:
 * 1. a covered/resized HostedOverlaySlot keeps its stale committed geometry
 *    key and rebinds on reveal (RFL-W1BC-OV-001);
 * 2. a mount-time reentrant replacement releases the stale logical handle;
 * 3. SessionHubOverlayHost invalidates the old frame token on resize and its
 *    `disposeOnHide: true` teardown never triggers a spurious `external`
 *    retirement;
 * 4. the production geometry-sync registry runs the seven hooks in the exact
 *    fixed order.
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Component, OverlayHandle, OverlayOptions } from '@xmoon76/pi-tui'
import { OverlayBroker } from '../../src/tui/interaction/overlay-broker.ts'
import {
  HostedOverlayRegistry,
  HostedOverlaySlot,
  type OverlayMountHost,
  type OverlayScreenLike,
} from '../../src/tui/surface/kernel/hosted-overlay-registry.ts'
import { SessionHubOverlayHost } from '../../src/tui/surface/overlays/index.ts'
import {
  ResponsiveOverlayFrame,
  type ResponsiveOverlayGeometry,
} from '../../src/tui/components/frame.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

class FakeComponent implements Component {
  disposed = 0

  constructor(readonly name: string) {}

  render(): readonly string[] {
    return [this.name]
  }

  invalidate(): void {}

  dispose(): void {
    this.disposed += 1
  }
}

class FakeRawHandle implements OverlayHandle {
  hidden = false
  focused = false
  closed = false
  private focusHookFired = false

  constructor(
    private readonly env: FakeMountHost,
    readonly component: Component,
    readonly options: OverlayOptions,
  ) {}

  hide(): void {
    if (this.closed) return
    this.closed = true
    this.hidden = true
    this.focused = false
    this.env.screen.onRawHide?.(this)
    if (this.options.disposeOnHide === true) this.component.dispose?.()
  }

  setHidden(hidden: boolean): void {
    if (this.closed) return
    this.hidden = hidden
    if (hidden) this.focused = false
  }

  isHidden(): boolean {
    return this.closed || this.hidden
  }

  focus(): void {
    if (this.closed) return
    this.hidden = false
    this.focused = true
    if (!this.focusHookFired) {
      this.focusHookFired = true
      this.env.screen.onRawFocus?.(this)
    }
  }

  unfocus(): void {
    this.focused = false
  }

  isFocused(): boolean {
    return !this.closed && !this.hidden && this.focused
  }

  getBounds(): { row: number; col: number; width: number; height: number } | undefined {
    if (this.closed || this.hidden) return undefined
    return {
      row: 0,
      col: 0,
      width: typeof this.options.width === 'number' ? this.options.width : 0,
      height: typeof this.options.maxHeight === 'number' ? this.options.maxHeight : 0,
    }
  }
}

class FakeScreen implements OverlayScreenLike {
  readonly mounts: FakeRawHandle[] = []
  onRawFocus: ((raw: FakeRawHandle) => void) | undefined
  onRawHide: ((raw: FakeRawHandle) => void) | undefined

  constructor(private readonly env: FakeMountHost) {}

  showOverlay(component: Component, options: OverlayOptions = {}): OverlayHandle {
    const raw = new FakeRawHandle(this.env, component, options)
    this.mounts.push(raw)
    return raw
  }
}

class FakeMountHost implements OverlayMountHost {
  disposed = false
  columns: number
  rows: number
  readonly screen: FakeScreen
  broker: OverlayBroker = new OverlayBroker()
  readonly remounts = new Map<OverlayHandle, () => void>()
  readonly deleteRemountCalls: OverlayHandle[] = []
  readonly returnedHandles: OverlayHandle[] = []
  onDeleteRemount: ((handle: OverlayHandle) => void) | undefined
  requestRenderCalls = 0

  constructor(columns = 120, rows = 40) {
    this.columns = columns
    this.rows = rows
    this.screen = new FakeScreen(this)
  }

  isDisposed(): boolean {
    return this.disposed
  }

  activeScreen(): OverlayScreenLike {
    return this.screen
  }

  terminalSize(): { readonly columns: number; readonly rows: number } {
    return { columns: this.columns, rows: this.rows }
  }

  overlayBroker(): OverlayBroker {
    return this.broker
  }

  showOverlayOnHost(
    component: Component,
    options: OverlayOptions,
    ownership: { remountable?: boolean; remount?: (handle: OverlayHandle) => void } = {},
  ): OverlayHandle {
    const prepared = this.broker.prepareMount({
      nonCapturing: options.nonCapturing === true,
      remountable: ownership.remountable === true,
    })
    if (ownership.remount !== undefined) {
      this.remounts.set(prepared.node.wrapper, () => ownership.remount!(prepared.node.wrapper))
    }
    const merged: OverlayOptions = ownership.remountable === true
      ? { ...options, disposeOnHide: false }
      : { disposeOnHide: true, ...options }
    const raw = this.screen.showOverlay(component, { ...merged, initialFocus: false })
    const logical = this.broker.commitMount(prepared, raw)
    this.returnedHandles.push(logical)
    return logical
  }

  rebindOverlayRaw(handle: OverlayHandle, component: Component, options: OverlayOptions): void {
    const raw = this.screen.showOverlay(component, { ...options, disposeOnHide: false, initialFocus: false })
    this.broker.rebind(handle, raw)
  }

  deleteOverlayRemount(handle: OverlayHandle): void {
    this.onDeleteRemount?.(handle)
    this.deleteRemountCalls.push(handle)
    this.remounts.delete(handle)
  }

  requestRender(): void {
    this.requestRenderCalls += 1
  }
}

function slotGeometry(env: FakeMountHost): ResponsiveOverlayGeometry {
  const width = Math.min(72, Math.max(1, env.columns))
  const maxHeight = Math.max(1, Math.min(24, env.rows - 2))
  return { width, maxHeight, key: `${env.columns}:${env.rows}` }
}

function createSlot(env: FakeMountHost, onDispose?: (component: FakeComponent) => void): HostedOverlaySlot<FakeComponent> {
  return new HostedOverlaySlot<FakeComponent>(env, {
    computeGeometry: () => slotGeometry(env),
    createFrame: (component, geometry) => new ResponsiveOverlayFrame(
      component,
      () => slotGeometry(env),
      () => geometry,
    ),
    overlayOptions: geometry => ({ width: geometry.width, maxHeight: geometry.maxHeight }),
    disposeComponent: (component) => {
      onDispose?.(component)
      component.dispose()
    },
  })
}

test('a covered HostedOverlaySlot rebinds at the new geometry when revealed after a resize', () => {
  const env = new FakeMountHost(120, 40)
  const registry = new HostedOverlayRegistry()
  env.broker = new OverlayBroker({ reconcileFocusSeat: () => registry.syncAllGeometries() })
  const slot = createSlot(env)
  registry.registerGeometrySync('slot', () => slot.syncGeometry())

  const component = new FakeComponent('panel')
  const logical = slot.mount(component)
  assert.ok(logical !== undefined, 'fixture: the slot mounted')
  assert.equal(slot.handle, logical)
  assert.equal(slot.committedGeometryKey, '120:40')
  assert.equal(env.screen.mounts.length, 1)
  assert.equal(logical.isFocused(), true, 'fixture: the mounted slot owns focus')

  const coverComponent = new FakeComponent('cover')
  const cover = env.showOverlayOnHost(coverComponent, { width: 10, maxHeight: 5 }, { remountable: true })
  assert.equal(env.screen.mounts.length, 2, 'fixture: a capturing cover is mounted')
  assert.equal(slot.handle?.isHidden(), true, 'the cover suppresses the slot projection')

  // The terminal changes while the slot is covered. The committed key must
  // stay stale (a frame render-cache key would falsely advance).
  env.columns = 160
  env.rows = 50
  registry.syncAllGeometries()
  assert.equal(slot.committedGeometryKey, '120:40', 'a covered resize keeps the committed key stale')
  assert.equal(env.screen.mounts.length, 2, 'a covered projection is not rebound')
  // Rendering the covered frame advances its OWN render cache to the new
  // geometry; the slot's explicitly committed key must still remain stale.
  env.screen.mounts[0]!.component.render(100)
  assert.equal(slot.committedGeometryKey, '120:40', 'a covered frame render cannot advance the committed key')

  // Revealing the slot lets the broker reconciliation reach the slot and
  // apply the fresh geometry to a new physical projection.
  cover.hide()
  assert.equal(slot.handle, logical, 'the logical handle survives the rebind')
  assert.equal(slot.component, component)
  assert.equal(slot.screen, env.screen)
  assert.equal(slot.committedGeometryKey, '160:50', 'the revealed slot commits the live geometry')
  assert.equal(env.screen.mounts.length, 3, 'the reveal mounts a fresh physical projection')
  const oldRaw = env.screen.mounts[0]!
  const newRaw = env.screen.mounts[2]!
  assert.equal(oldRaw.closed, true, 'the previous physical projection is hidden last')
  assert.notEqual(newRaw.component, oldRaw.component, 'the fresh frame is a new projection')
  assert.equal(newRaw.options.disposeOnHide, false)
  assert.equal(newRaw.options.initialFocus, false)
  assert.equal(newRaw.options.width, 72)
  assert.equal(newRaw.options.maxHeight, 24)
  assert.equal(env.broker.rawOf(logical), newRaw, 'the broker points at the rebound projection')
  assert.equal(newRaw.isFocused(), true, 'the focused slot takes focus back after the rebind')
  assert.equal(logical.isFocused(), true)
})

test('a visible non-frontmost HostedOverlaySlot defers its resize rebind until promoted', () => {
  const env = new FakeMountHost(120, 40)
  const registry = new HostedOverlayRegistry()
  env.broker = new OverlayBroker({ reconcileFocusSeat: () => registry.syncAllGeometries() })
  const slot = createSlot(env)
  registry.registerGeometrySync('slot', () => slot.syncGeometry())

  const component = new FakeComponent('panel')
  const logical = slot.mount(component)
  assert.ok(logical !== undefined, 'fixture: the slot mounted')
  const hud = env.showOverlayOnHost(
    new FakeComponent('hud'),
    { width: 10, maxHeight: 2, nonCapturing: true },
    { remountable: true },
  )
  // Explicitly focusing a nonCapturing HUD promotes it without hiding the slot,
  // so the slot is visible but no longer the frontmost projection.
  hud.focus()
  assert.equal(logical.isHidden(), false, 'fixture: the slot is still visible')
  assert.equal(env.screen.mounts.length, 2)

  env.columns = 160
  env.rows = 50
  registry.syncAllGeometries()
  assert.equal(slot.committedGeometryKey, '120:40', 'a visible non-frontmost slot keeps its stale key')
  assert.equal(env.screen.mounts.length, 2, 'a non-frontmost slot is not rebound behind the HUD')

  // Promoting the slot above the HUD makes it frontmost; the next geometry
  // reconciliation must apply the fresh geometry.
  logical.focus()
  assert.equal(slot.handle, logical)
  assert.equal(slot.committedGeometryKey, '160:50', 'the promoted slot commits the live geometry')
  assert.equal(env.screen.mounts.length, 3, 'the promoted slot mounts a fresh projection')
  const promotedRaw = env.screen.mounts[2]!
  assert.equal(env.broker.rawOf(logical), promotedRaw)
  assert.equal(promotedRaw.isFocused(), true)
  assert.equal(env.screen.mounts[1]!.closed, false, 'the HUD remains mounted')
})

test('a mount-time reentrant replacement releases the stale logical handle', () => {
  const env = new FakeMountHost(120, 40)
  const registry = new HostedOverlayRegistry()
  env.broker = new OverlayBroker({ reconcileFocusSeat: () => registry.syncAllGeometries() })
  const slot = createSlot(env)
  registry.registerGeometrySync('slot', () => slot.syncGeometry())

  const first = new FakeComponent('first')
  const replacement = new FakeComponent('replacement')
  let inner: OverlayHandle | undefined
  let triggered = false
  env.screen.onRawFocus = () => {
    if (triggered) return
    triggered = true
    inner = slot.mount(replacement)
  }

  const outer = slot.mount(first)
  assert.equal(outer, undefined, 'the replaced mount returns no handle')
  assert.ok(inner !== undefined, 'the reentrant replacement mounted')
  assert.equal(slot.component, replacement)
  assert.equal(slot.handle, inner)
  assert.equal(slot.committedGeometryKey, '120:40')
  assert.equal(first.disposed, 1, 'the replaced component is disposed exactly once')
  assert.equal(replacement.disposed, 0)
  assert.equal(env.screen.mounts.length, 2)

  const staleLogical = env.returnedHandles.find(handle => handle !== inner)
  assert.ok(staleLogical !== undefined, 'fixture: the stale logical handle was returned')
  assert.equal(env.deleteRemountCalls.includes(staleLogical), true, 'the stale remount callback is dropped')
  assert.equal(env.remounts.has(staleLogical), false)
  assert.equal(env.remounts.has(inner), true)
  assert.equal(env.broker.handles().size, 1, 'only the replacement remains in the broker graph')
  assert.equal(env.broker.handles().has(inner), true)
  assert.equal(env.broker.rawOf(staleLogical), undefined)
  assert.equal(env.screen.mounts[0]!.closed, true, 'the stale physical projection is hidden')
  assert.equal(inner.isFocused(), true, 'the replacement keeps focus')
})

test('slot close clears identity before remount removal, hide and component disposal', () => {
  const env = new FakeMountHost(120, 40)
  env.broker = new OverlayBroker()
  const order: string[] = []
  const slot = createSlot(env, () => {
    assert.equal(slot.component, undefined)
    assert.equal(slot.handle, undefined)
    assert.equal(slot.screen, undefined)
    assert.equal(slot.committedGeometryKey, undefined)
    order.push('dispose')
  })
  const component = new FakeComponent('panel')
  const handle = slot.mount(component)
  assert.ok(handle !== undefined)

  env.onDeleteRemount = () => {
    assert.equal(slot.component, undefined, 'identity is cleared before remount removal')
    assert.equal(slot.handle, undefined)
    assert.equal(slot.screen, undefined)
    assert.equal(slot.committedGeometryKey, undefined)
    order.push('deleteRemount')
  }
  env.screen.onRawHide = () => {
    assert.equal(slot.component, undefined, 'identity is cleared before hide')
    order.push('hide')
  }
  slot.close()
  assert.deepEqual(order, ['deleteRemount', 'hide', 'dispose'])
  assert.equal(component.disposed, 1)
  assert.equal(handle.isHidden(), true)
})

test('SessionHubOverlayHost invalidates the old frame token on resize without spurious external retirement', () => {
  const env = new FakeMountHost(120, 40)
  env.broker = new OverlayBroker()
  const retired: string[] = []
  const hub = new SessionHubOverlayHost(env, {
    copySelection: () => undefined,
    runOwned: () => undefined,
    notify: () => {},
    isFullscreen: () => true,
  })

  const handle = hub.openSessionHub({
    initialTab: 'work',
    sidechatAvailable: false,
    terminalsAvailable: false,
    work: { items: [] },
    onSelect: () => 'keep-open',
    onCancel: () => {},
    onRetired: (reason) => { retired.push(reason) },
  })

  assert.equal(env.screen.mounts.length, 1)
  const firstRaw = env.screen.mounts[0]!
  assert.equal(firstRaw.options.disposeOnHide, true, 'the initial Session Hub projection disposes on hide')
  assert.equal(firstRaw.options.initialFocus, false)

  env.columns = 160
  env.rows = 50
  hub.syncSessionHubOverlayGeometry()

  assert.deepEqual(retired, [], 'the replaced projection tear-down does not retire the live record')
  assert.equal(env.screen.mounts.length, 2, 'the resize mounts a fresh projection')
  const secondRaw = env.screen.mounts[1]!
  assert.equal(firstRaw.closed, true, 'the old projection is disposed through disposeOnHide')
  assert.notEqual(secondRaw.component, firstRaw.component)
  assert.equal(secondRaw.options.disposeOnHide, true, 'the fresh projection also disposes on hide')
  assert.equal(secondRaw.options.initialFocus, false)
  assert.equal(secondRaw.options.width, 120)
  assert.equal(secondRaw.options.maxHeight, 37)
  assert.equal(secondRaw.isFocused(), true, 'the fresh projection restores focus')

  // Disposing the already-invalidated old frame must stay inert.
  firstRaw.component.dispose?.()
  assert.deepEqual(retired, [])

  // The explicit close retires the record exactly once, with the external reason.
  handle.close()
  assert.deepEqual(retired, ['external'])
  assert.equal(secondRaw.closed, true)
})

test('the production overlay registry runs the seven geometry sync hooks in the fixed order', () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  try {
    const appWithHosts = app as unknown as {
      hostedOverlayRegistry: HostedOverlayRegistry
      dockOverlays: {
        syncDeliveredFilesOverlayGeometry(): void
        syncWorktreeOverlayGeometry(): void
        syncTimelineOverlayGeometry(): void
        syncQueueInspectorOverlayGeometry(): void
      }
      actionCardsHost: {
        syncActionCardOverlayGeometry(): void
        syncAutoResumeOverlayGeometry(): void
      }
      sessionHubHost: {
        syncSessionHubOverlayGeometry(): void
      }
    }
    const calls: string[] = []
    appWithHosts.dockOverlays.syncDeliveredFilesOverlayGeometry = () => { calls.push('deliveredFiles') }
    appWithHosts.actionCardsHost.syncActionCardOverlayGeometry = () => { calls.push('actionCard') }
    appWithHosts.actionCardsHost.syncAutoResumeOverlayGeometry = () => { calls.push('autoResume') }
    appWithHosts.sessionHubHost.syncSessionHubOverlayGeometry = () => { calls.push('sessionHub') }
    appWithHosts.dockOverlays.syncWorktreeOverlayGeometry = () => { calls.push('worktree') }
    appWithHosts.dockOverlays.syncTimelineOverlayGeometry = () => { calls.push('timeline') }
    appWithHosts.dockOverlays.syncQueueInspectorOverlayGeometry = () => { calls.push('queueInspector') }

    appWithHosts.hostedOverlayRegistry.syncAllGeometries()
    assert.deepEqual(calls, [
      'deliveredFiles',
      'actionCard',
      'autoResume',
      'sessionHub',
      'worktree',
      'timeline',
      'queueInspector',
    ])
    assert.equal(calls.length, 7, 'exactly the seven production hooks are registered')
  } finally {
    app.dispose()
  }
})
