/**
 * WorkspaceLeaseHost kernel regressions (Phase 1B).
 *
 * Covers the four load-bearing invariants of the extracted host:
 * 1. mutual exclusion leaves an active lease intact when a second lease is refused;
 * 2. close is single-shot and a stale handle cannot clear a replacement lease;
 * 3. a frozen transition refuses leases without restoring the return surface,
 *    and nested freeze/unfreeze pairs restore availability;
 * 4. workspace close hooks fire once and can be unregistered.
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Component, TuiInputListenerResult, TuiMainScreen } from '@xmoon76/pi-tui'
import { WorkspaceLeaseHost, type WorkspaceLeaseHostDeps } from '../../src/tui/surface/kernel/workspace-lease-host.ts'
import type { WorkspaceLeasePanel, WorkspaceLeaseRecord } from '../../src/tui/app/types.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

class FakePanel implements WorkspaceLeasePanel {
  readonly label: string
  disposed = 0
  invalidated = 0

  constructor(label: string) {
    this.label = label
  }

  render(): readonly string[] {
    return [this.label]
  }

  invalidate(): void {
    this.invalidated += 1
  }

  dispose(): void {
    this.disposed += 1
  }
}

class FakeReturnScreen {
  starts = 0
  stops = 0
  focused: Component | null = null

  start(): void {
    this.starts += 1
  }

  stop(_options?: { preserveScreen?: boolean }): void {
    this.stops += 1
  }

  getFocusedComponent(): Component | null {
    return this.focused
  }

  setFocus(component: Component | null): void {
    this.focused = component
  }
}

interface Harness {
  readonly host: WorkspaceLeaseHost
  readonly returnScreen: FakeReturnScreen
  readonly notify: string[]
  readonly failures: Array<{ readonly label: string; readonly error: unknown }>
  readonly presentation: {
    leave: number
    enter: number
    invalidateAutoThemeObservation: number
    completeScreenHandoff: number
    refreshSchemeRegistrations: number
  }
}

function createHarness(): Harness {
  const terminal = new VirtualTerminal(80, 24)
  const returnScreen = new FakeReturnScreen()
  const notify: string[] = []
  const failures: Array<{ readonly label: string; readonly error: unknown }> = []
  const presentation = {
    leave: 0,
    enter: 0,
    invalidateAutoThemeObservation: 0,
    completeScreenHandoff: 0,
    refreshSchemeRegistrations: 0,
  }
  const deps: WorkspaceLeaseHostDeps = {
    terminal,
    tui: returnScreen as unknown as TuiMainScreen,
    fullscreen: () => undefined,
    activeScreen: () => returnScreen as unknown as TuiMainScreen,
    altScreenImageProtocol: () => undefined,
    sixelScreenPort: () => undefined,
    copySelection: () => undefined,
    wheelScrollLines: () => 1,
    isDisposed: () => false,
    blockingModalActive: () => false,
    taskQuick: {
      focused: () => false,
      leave: () => {},
    },
    closeTransientOverlays: () => {},
    clearFullscreenPointerGestures: () => {},
    presentation: {
      leave: () => { presentation.leave += 1 },
      enter: () => { presentation.enter += 1 },
      invalidateAutoThemeObservation: () => { presentation.invalidateAutoThemeObservation += 1 },
      isTrackingTerminalTheme: () => false,
      completeScreenHandoff: () => { presentation.completeScreenHandoff += 1 },
      refreshSchemeRegistrations: () => { presentation.refreshSchemeRegistrations += 1 },
    },
    requestRender: () => {},
    routeInput: (): TuiInputListenerResult => undefined,
    protocolSinkFence: (): TuiInputListenerResult => undefined,
    routeTerminalSettlementFailure: (label, error) => { failures.push({ label, error }) },
    currentNotice: () => undefined,
    runOwned: () => undefined,
    notify: (text) => { notify.push(text) },
  }
  return { host: new WorkspaceLeaseHost(deps), returnScreen, notify, failures, presentation }
}

test('a second workspace lease is refused without disturbing the active lease', () => {
  const h = createHarness()
  const firstPanel = new FakePanel('first')
  const secondPanel = new FakePanel('second')
  const lease = h.host.leaseWorkspaceScreen('settings', firstPanel)

  assert.equal(h.host.currentWorkspaceLease(), lease)
  assert.equal(h.host.hasActiveWorkspace(), true)
  assert.throws(
    () => h.host.leaseWorkspaceScreen('sessions', secondPanel),
    /a workspace screen is already leased/,
  )
  assert.equal(h.host.currentWorkspaceLease(), lease, 'the original lease stays current')
  assert.equal(secondPanel.disposed, 0, 'the refused candidate is never disposed by the host')
  assert.equal(firstPanel.disposed, 0)

  lease.close()
  assert.equal(h.host.currentWorkspaceLease(), undefined)
  assert.equal(firstPanel.disposed, 1)
})

test('a stale close cannot clear the replacement lease opened by its own close callback', () => {
  const h = createHarness()
  const firstPanel = new FakePanel('first')
  const replacementPanel = new FakePanel('replacement')
  let closes = 0
  let replacement: WorkspaceLeaseRecord | undefined
  const lease = h.host.leaseWorkspaceScreen('settings', firstPanel, () => {
    closes += 1
    replacement = h.host.leaseWorkspaceScreen('image', replacementPanel)
  })

  lease.close()
  assert.equal(closes, 1, 'the owner notification fires exactly once')
  assert.equal(firstPanel.disposed, 1)
  assert.ok(replacement !== undefined, 'the close callback opened the replacement lease')
  assert.equal(h.host.currentWorkspaceLease(), replacement)

  lease.close()
  assert.equal(closes, 1, 'a repeated close is a strict no-op')
  assert.equal(firstPanel.disposed, 1)
  assert.equal(h.host.currentWorkspaceLease(), replacement, 'the stale handle cannot clear the replacement')

  replacement.close()
  assert.equal(h.host.currentWorkspaceLease(), undefined)
  assert.equal(replacementPanel.disposed, 1)
})

test('nested freeze windows refuse leases without restoring the return surface and unfreeze in pairs', () => {
  const h = createHarness()
  const panel = new FakePanel('frozen')

  h.host.freezeWorkspaceLeases()
  h.host.freezeWorkspaceLeases()
  assert.equal(h.host.isWorkspaceFreezeActive(), true)
  assert.throws(
    () => h.host.leaseWorkspaceScreen('settings', panel),
    /while the surface is completing a transition/,
  )
  assert.equal(h.returnScreen.starts, 0, 'a refused frozen lease never restores the return surface')
  assert.equal(h.returnScreen.stops, 0, 'a refused frozen lease never stops the return surface')
  assert.equal(h.host.currentWorkspaceLease(), undefined)

  h.host.unfreezeWorkspaceLeases()
  assert.equal(h.host.isWorkspaceFreezeActive(), true, 'one nested window still holds the freeze')
  h.host.unfreezeWorkspaceLeases()
  assert.equal(h.host.isWorkspaceFreezeActive(), false, 'paired unfreeze windows restore availability')

  const lease = h.host.leaseWorkspaceScreen('settings', panel)
  lease.close()
  assert.equal(h.host.currentWorkspaceLease(), undefined)
  assert.equal(h.returnScreen.starts, 1)
})

test('an armed workspace close hook fires once and its unregister removes it', () => {
  const h = createHarness()
  let removedCalls = 0
  const remove = h.host.armWorkspaceCloseHook(() => { removedCalls += 1 })
  remove()

  let calls = 0
  h.host.armWorkspaceCloseHook(() => { calls += 1 })
  const first = h.host.leaseWorkspaceScreen('settings', new FakePanel('first'))
  first.close()
  assert.equal(removedCalls, 0, 'the unregistered hook never runs')
  assert.equal(calls, 1, 'the armed hook runs on the next physical workspace close')

  const second = h.host.leaseWorkspaceScreen('settings', new FakePanel('second'))
  second.close()
  assert.equal(calls, 1, 'the one-shot hook is cleared after firing')
})
