/**
 * Install-lifecycle integration tests (P1-A3) over a fake Host: request-id
 * correlation of the official install events, unrelated events excluded, the
 * bounded presentation log, and the close→reopen invariant that must never
 * increment the `installBundle()` call count.
 * @module @xmoon76/dsh-pi-tui/plugin-manager-install.test
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, onTestFinished, vi } from 'vitest'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { symbols } from '@deepseek-ai/cordis'
import { PluginManagerController } from '../../src/app/plugin-manager/controller.ts'
import { PluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { RemotePluginManagerPort } from '../../src/runtime/remote/plugin-manager-remote.ts'
import { createRemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import { createRemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import type {
  PluginBundleFact,
  PluginChangeFact,
  PluginInstallEvent,
  PluginManagerPort,
  PluginManagerSnapshot,
  PluginVersionListFact,
} from '../../src/runtime/plugin-manager-port.ts'
import { startLocalNpmRegistry, packFixturePackage } from '../support/local-npm-registry.ts'
import { createRemoteApplicationHostFixture } from '../support/remote-application-fixture.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

function emptySnapshot(): PluginManagerSnapshot {
  return {
    bundles: [],
    plugins: [],
    registries: { registry: null, fallbackRegistries: [], resolved: null },
    exemptions: [],
    exemptionWarnings: [],
  }
}

function change(overrides: Partial<PluginChangeFact> = {}): PluginChangeFact {
  return { changed: true, application: 'applied', stage: 'install', target: 'pkg', ...overrides }
}

function batchBundle(name: string, version: string, overrides: Partial<PluginBundleFact> = {}): PluginBundleFact {
  return {
    name,
    official: false,
    availability: 'profile',
    source: `https://registry.example/${name}`,
    enabled: false,
    installed: true,
    optional: false,
    removable: true,
    update: 'registry',
    version,
    rows: [],
    overrides: [],
    ...overrides,
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

async function flushInstallEvents(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve))
}

function harness(): { controller: PluginManagerController; installCalls: unknown[]; emit: (event: PluginInstallEvent) => void; gate: ReturnType<typeof deferred<PluginChangeFact>> } {
  const listeners = new Set<(event: PluginInstallEvent) => void>()
  const installCalls: unknown[] = []
  const gate = deferred<PluginChangeFact>()
  const snapshot = async () => emptySnapshot()
  const port: PluginManagerPort = {
    snapshot,
    readInventory: async () => {
      const { bundles, plugins } = await snapshot()
      return { bundles, plugins }
    },
    readPluginRows: async () => (await snapshot()).plugins,
    inspect: async () => ({ status: 'accepted', kind: 'registry', name: 'pkg', version: '1', bundle: true, registry: null }),
    setBundleEnabled: async () => change({ stage: 'enable' }),
    setPluginEnabled: async () => change({ stage: 'enable' }),
    removeBundle: async () => change({ stage: 'remove' }),
    startInstall: async (request) => { installCalls.push(request); return gate.promise },
    waitForInstall: async () => null,
    cancelInstall: async () => ({ status: 'not-running' }),
    subscribeInstall: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    listVersions: async () => ({ status: 'refused', problem: 'not-updatable', reason: 'the fixture has no updatable bundle', attempts: [] }),
    updateBundle: async () => { throw new Error('updateBundle is not used by this fixture') },
    subscribeUpdate: () => () => {},
    subscribeInvalidation: () => () => {},
  }
  const controller = new PluginManagerController(port, {
    requestRender: () => {},
    notify: () => {},
    isOpen: () => true,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
  }, { observations: () => [] })
  onTestFinished(() => controller.dispose())
  return { controller, installCalls, emit: event => { for (const listener of listeners) listener(event) }, gate }
}

function installPage(controller: PluginManagerController): PluginManagerWorkspacePanel {
  return granted(new PluginManagerWorkspacePanel(controller, {
    requestRender: () => {},
    onCopy: () => {},
    onYieldNavigation: () => {},
  }))
}

/**
 * The embedded page only handles input AFTER the Settings root granted its
 * local viewport (production order: grant -> sync focus -> forward). A direct
 * page fixture therefore installs the grant before its first key.
 */
function granted(
  page: PluginManagerWorkspacePanel,
  width = 120,
  rows = 40,
  allowDual = false,
): PluginManagerWorkspacePanel {
  page.setViewport({ width, rows, allowDual })
  return page
}

/** Plan the page at ONE local viewport, then paint that exact frame. */
function renderAt(
  page: PluginManagerWorkspacePanel,
  width: number,
  rows: number,
  allowDual = false,
): string[] {
  page.setViewport({ width, rows, allowDual })
  return page.render(width)
}

test('install events are correlated by request id and unrelated events are ignored', async () => {
  const { controller, installCalls, emit, gate } = harness()
  controller.beginManualInstall()
  controller.inspect('pkg', null)
  await flushInstallEvents()
  controller.confirmInstall()
  await flushInstallEvents()
  const requestId = (installCalls[0] as { requestId: string }).requestId

  emit({ kind: 'phase', phase: { requestId: 'someone-else', phase: 'installing' } })
  assert.equal(controller.installView()?.phase, 'starting')

  emit({ kind: 'log', log: { requestId: 'someone-else', jobId: 'j', stream: 'stdout', text: 'foreign' } })
  assert.deepEqual([...controller.installView()!.log], [])

  emit({ kind: 'phase', phase: { requestId, phase: 'installing', attempt: { registry: 'https://r', index: 1, total: 2 } } })
  assert.equal(controller.installView()?.phase, 'installing')
  assert.match(controller.installView()?.message ?? '', /1\/2/)

  emit({ kind: 'log', log: { requestId, jobId: 'job-a', stream: 'stdout', text: 'line one\n' } })
  emit({ kind: 'log', log: { requestId, jobId: 'job-b', stream: 'stderr', text: 'line two' } })
  assert.deepEqual([...controller.installView()!.log], ['line one', '! line two'])

  gate.resolve(change({ application: 'restart-required' }))
  await flushInstallEvents()
  assert.equal(controller.installView()?.phase, 'done')
})

test('the presentation log is bounded', async () => {
  const { controller, installCalls, emit, gate } = harness()
  controller.beginManualInstall()
  controller.inspect('pkg', null)
  await flushInstallEvents()
  controller.confirmInstall()
  await flushInstallEvents()
  const requestId = (installCalls[0] as { requestId: string }).requestId
  emit({ kind: 'phase', phase: { requestId, phase: 'installing' } })
  for (let i = 0; i < 200; i += 1) {
    emit({ kind: 'log', log: { requestId, jobId: 'j', stream: 'stdout', text: `line ${i}` } })
  }
  const log = controller.installView()!.log
  assert.ok(log.length <= 40, `bounded tail, got ${log.length}`)
  assert.equal(log[log.length - 1], 'line 199')
  gate.resolve(change())
  await flushInstallEvents()
})

test('close then reopen never dispatches a second installBundle call', async () => {
  const { controller, installCalls, gate } = harness()
  controller.beginManualInstall()
  controller.inspect('pkg', null)
  await flushInstallEvents()
  controller.confirmInstall()
  await flushInstallEvents()
  assert.equal(installCalls.length, 1)
  controller.hideInstall()
  controller.beginManualInstall()
  controller.hideInstall()
  controller.beginManualInstall()
  await flushInstallEvents()
  assert.equal(installCalls.length, 1)
  assert.equal(controller.installView()?.requestId, (installCalls[0] as { requestId: string }).requestId)
  gate.resolve(change())
  await flushInstallEvents()
})

// ── interrupted-operation recovery (rc.2 P1-B, plan §14) ────────────────────

/** One install lifecycle over a scripted dispatch/recovery Host. */
function recoveryHarness(options: {
  startInstall: () => Promise<PluginChangeFact>
  waitForInstall?: (requestId: string) => Promise<PluginChangeFact | null>
}): {
  controller: PluginManagerController
  installCalls: unknown[]
  waitCalls: string[]
  cancelCalls: string[]
  counters: { snapshotCalls: number }
} {
  const installCalls: unknown[] = []
  const waitCalls: string[] = []
  const cancelCalls: string[] = []
  const counters = { snapshotCalls: 0 }
  const snapshot = async () => { counters.snapshotCalls += 1; return emptySnapshot() }
  const port: PluginManagerPort = {
    snapshot,
    readInventory: async () => {
      const { bundles, plugins } = await snapshot()
      return { bundles, plugins }
    },
    readPluginRows: async () => (await snapshot()).plugins,
    inspect: async () => ({ status: 'accepted', kind: 'registry', name: 'pkg', version: '1', bundle: true, registry: null }),
    setBundleEnabled: async () => change({ stage: 'enable' }),
    setPluginEnabled: async () => change({ stage: 'enable' }),
    removeBundle: async () => change({ stage: 'remove' }),
    startInstall: async (request) => { installCalls.push(request); return options.startInstall() },
    waitForInstall: async (requestId) => {
      waitCalls.push(String(requestId))
      return options.waitForInstall === undefined ? null : options.waitForInstall(String(requestId))
    },
    cancelInstall: async (requestId) => { cancelCalls.push(String(requestId)); return { status: 'cancelled' } },
    subscribeInstall: () => () => {},
    listVersions: async () => ({ status: 'refused', problem: 'not-updatable', reason: 'the fixture has no updatable bundle', attempts: [] }),
    updateBundle: async () => { throw new Error('updateBundle is not used by this fixture') },
    subscribeUpdate: () => () => {},
    subscribeInvalidation: () => () => {},
  }
  const controller = new PluginManagerController(port, {
    requestRender: () => {},
    notify: () => {},
    isOpen: () => true,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
  }, { observations: () => [] })
  onTestFinished(() => controller.dispose())
  return { controller, installCalls, waitCalls, cancelCalls, counters }
}

test('an interrupted install recovers through the official waitForInstall and never re-dispatches', async () => {
  const harness = recoveryHarness({
    startInstall: async () => { throw new Error('carrier lost') },
    waitForInstall: async () => change({ application: 'restart-required' }),
  })
  harness.controller.beginManualInstall()
  harness.controller.inspect('pkg', null)
  await flushInstallEvents()
  harness.controller.confirmInstall()
  await flushInstallEvents()
  assert.equal(harness.installCalls.length, 1, 'exactly one startInstall for one request id')
  assert.equal(harness.waitCalls.length, 1, 'the indeterminate dispatch recovers through the official waitForInstall')
  const view = harness.controller.installView()
  assert.equal(view?.phase, 'done')
  assert.equal(view?.outcome?.application, 'restart-required', 'the recovered official outcome is presented')
})

test('an interrupted install with no recoverable run reports unknown, refreshes inventory, and never retries', async () => {
  const harness = recoveryHarness({
    startInstall: async () => { throw new Error('carrier lost') },
    waitForInstall: async () => null,
  })
  harness.controller.beginManualInstall()
  harness.controller.inspect('pkg', null)
  await flushInstallEvents()
  harness.controller.confirmInstall()
  await flushInstallEvents()
  assert.equal(harness.installCalls.length, 1, 'recovery must never auto-retry installBundle')
  assert.equal(harness.waitCalls.length, 1)
  const view = harness.controller.installView()
  assert.equal(view?.phase, 'unknown')
  assert.match(view?.message ?? '', /not retried automatically/)
  assert.ok(harness.counters.snapshotCalls >= 1, 'the inventory is re-read authoritatively')
})

test('cancel delegates to the official cancelInstall for the active request id', async () => {
  const gate = deferred<PluginChangeFact>()
  const harness = recoveryHarness({ startInstall: () => gate.promise })
  harness.controller.beginManualInstall()
  harness.controller.inspect('pkg', null)
  await flushInstallEvents()
  harness.controller.confirmInstall()
  await flushInstallEvents()
  const requestId = String((harness.installCalls[0] as { requestId: unknown }).requestId)
  harness.controller.cancelInstall()
  await flushInstallEvents()
  assert.deepEqual(harness.cancelCalls, [requestId], 'cancel forwards the exact active request id')
  assert.equal(harness.controller.installView()?.phase, 'done')
  gate.resolve(change())
  await flushInstallEvents()
})

test('a whole-panel teardown then reopen preserves the in-flight install and never re-dispatches', async () => {
  const gate = deferred<PluginChangeFact>()
  const harness = recoveryHarness({ startInstall: () => gate.promise })
  // The first surface: open the install dialog, inspect and dispatch.
  const firstPanel = new PluginManagerWorkspacePanel(harness.controller, { requestRender: () => {}, onCopy: () => {}, onYieldNavigation: () => {} })
  harness.controller.beginManualInstall()
  harness.controller.inspect('pkg', null)
  await flushInstallEvents()
  harness.controller.confirmInstall()
  await flushInstallEvents()
  const requestId = String((harness.installCalls[0] as { requestId: unknown }).requestId)
  assert.equal(harness.controller.installView()?.phase, 'starting', 'the dispatch is in flight')

  // The WHOLE panel surface is torn down (e.g. the Settings parent overlay is
  // hidden): the panel releases its owner exactly once while the controller —
  // and therefore the official operation — survives.
  const released: number[] = []
  const ownedPanel = new PluginManagerWorkspacePanel(harness.controller, { requestRender: () => {}, onCopy: () => {}, onYieldNavigation: () => {} }, { onDispose: () => released.push(1) })
  firstPanel.dispose()
  ownedPanel.dispose()
  assert.deepEqual(released, [1], 'the panel teardown releases its surface owner exactly once')

  // Reopen the surface through the panel-open entry: a NEW panel over the SAME
  // controller starts on the list and `i` resumes the dispatched install with
  // the same request id.
  harness.controller.open()
  const reopened = granted(new PluginManagerWorkspacePanel(harness.controller, { requestRender: () => {}, onCopy: () => {}, onYieldNavigation: () => {} }, {}), 60, 24)
  await flushInstallEvents()
  assert.equal(reopened.currentView(), 'list', 'a reopened page starts on the list; the attempt is never auto-opened')
  assert.equal(harness.installCalls.length, 1, 'reopening the surface must not dispatch a second installBundle')
  reopened.handleInput('i')
  assert.equal(reopened.currentView(), 'install', 'i opens the resumed install view')
  assert.equal(harness.installCalls.length, 1, 'i on an existing attempt never dispatches a second installBundle')
  assert.equal(harness.controller.installView()?.requestId, requestId, 'the same request id is preserved')
  assert.equal(harness.controller.installView()?.phase, 'starting',
    'a dispatched install reopens as the same install view, never a fresh dialog')
  const resumed = renderAt(reopened, 60, 24)
  assert.equal(resumed.length, 24, 'the reopened panel renders its granted local viewport')
  assert.match(resumed.join('\n'), /starting/, 'the reopened panel paints the resumed install view')
  reopened.dispose()
  gate.resolve(change())
  await flushInstallEvents()
})

test('a settled install triggers an authoritative inventory refresh', async () => {
  const harness = recoveryHarness({ startInstall: async () => change() })
  harness.controller.beginManualInstall()
  harness.controller.inspect('pkg', null)
  await flushInstallEvents()
  const before = harness.counters.snapshotCalls
  harness.controller.confirmInstall()
  await flushInstallEvents()
  assert.ok(harness.counters.snapshotCalls > before, 'settlement re-reads the official inventory')
})

test('install inspection metadata and progress rows fold hostile values onto ONE physical row', async () => {
  const hostile = 'First\nSecond\r\nThird\tTabbed\u001b]52;c;YXR0YWNr\u0007tail'
  const collapsed = 'First Second Third   Tabbedtail'
  const listeners = new Set<(event: PluginInstallEvent) => void>()
  const installCalls: unknown[] = []
  const gate = deferred<PluginChangeFact>()
  const snapshot = async () => emptySnapshot()
  const port: PluginManagerPort = {
    snapshot,
    readInventory: async () => {
      const { bundles, plugins } = await snapshot()
      return { bundles, plugins }
    },
    readPluginRows: async () => (await snapshot()).plugins,
    inspect: async () => ({
      status: 'accepted',
      kind: hostile,
      name: hostile,
      version: hostile,
      description: hostile,
      bundle: true,
      registry: hostile,
      host: hostile,
    }),
    setBundleEnabled: async () => change({ stage: 'enable' }),
    setPluginEnabled: async () => change({ stage: 'enable' }),
    removeBundle: async () => change({ stage: 'remove' }),
    startInstall: async (request) => { installCalls.push(request); return gate.promise },
    waitForInstall: async () => null,
    cancelInstall: async () => ({ status: 'not-running' }),
    subscribeInstall: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    listVersions: async () => ({ status: 'refused', problem: 'not-updatable', reason: 'the fixture has no updatable bundle', attempts: [] }),
    updateBundle: async () => { throw new Error('updateBundle is not used by this fixture') },
    subscribeUpdate: () => () => {},
    subscribeInvalidation: () => () => {},
  }
  const controller = new PluginManagerController(port, {
    requestRender: () => {},
    notify: () => {},
    isOpen: () => true,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
  }, { observations: () => [] })
  const panel = granted(new PluginManagerWorkspacePanel(controller, {
    requestRender: () => {},
    onCopy: () => {},
    onYieldNavigation: () => {},
  }), 160, 40)
  const assertPhysicalRows = (rendered: readonly string[], where: string): string => {
    const text = rendered.map(line => line.replace(/\x1b\[[0-9;]*m/g, '')).join('\n')
    for (const line of rendered) {
      assert.ok(!line.includes('\n') && !line.includes('\r'),
        `${where}: a rendered row carries an embedded line break: ${JSON.stringify(line)}`)
      assert.ok(!line.includes('YXR0YWNr'), `${where}: the OSC payload reaches a row`)
      assert.ok(!line.includes('\u001b]52') && !line.includes('\u009b'), `${where}: a raw control introducer reaches a row`)
    }
    return text
  }

  panel.handleInput('i')
  controller.inspect('pkg', null)
  await flushInstallEvents()
  assert.equal(controller.installView()?.phase, 'confirm')
  const confirmText = assertPhysicalRows(renderAt(panel, 160, 40), 'confirm')
  assert.ok(confirmText.includes(collapsed), `the collapsed inspection metadata survives:\n${confirmText}`)

  controller.confirmInstall()
  await flushInstallEvents()
  const requestId = String((installCalls[0] as { requestId: unknown }).requestId)
  const emit = (event: PluginInstallEvent): void => { for (const listener of listeners) listener(event) }
  emit({ kind: 'phase', phase: { requestId, phase: 'installing', attempt: { registry: hostile, index: 1, total: 2 } } })
  emit({ kind: 'log', log: { requestId, jobId: 'j', stream: 'stdout', text: `progress\r\n\t${hostile}` } })
  const runningText = assertPhysicalRows(renderAt(panel, 160, 40), 'running')
  // The phase message carries the attempt registry on ONE row; the log is
  // line-oriented (the controller splits LF), so its own hostile TAB/OSC/C1
  // element must also stay on one row.
  assert.ok(runningText.includes(`installing from ${collapsed} (1/2)`),
    `the collapsed progress message survives:\n${runningText}`)
  assert.ok(runningText.includes('Third   Tabbedtail'), `the collapsed log row survives:\n${runningText}`)

  gate.resolve(change())
  await flushInstallEvents()
  panel.dispose()
})


test('a failed install reopens with the same request id and New install is explicit', async () => {
  const { controller, installCalls, gate } = harness()
  controller.beginManualInstall()
  controller.inspect('pkg', null)
  await flushInstallEvents()
  controller.confirmInstall()
  await flushInstallEvents()
  const requestId = (installCalls[0] as { requestId: string }).requestId
  gate.resolve(change({ application: 'failed', pendingBuilds: ['evil-pkg'] }))
  await flushInstallEvents()
  assert.equal(controller.installView()?.phase, 'failed')
  assert.equal(controller.installView()?.requestId, requestId)

  const page = installPage(controller)
  assert.equal(page.currentView(), 'list', 'a new page always starts on the list')
  page.handleInput('i')
  assert.equal(page.currentView(), 'install', 'i reopens the failed attempt')
  assert.equal(controller.installView()?.requestId, requestId, 'i reopens the SAME failed request')
  assert.equal(installCalls.length, 1, 'reopening a failed attempt never dispatches a second install')
  const failedFrame = renderAt(page, 120, 40).join('\n')
  assert.match(failedFrame, /Approve and retry evil-pkg/)
  assert.match(failedFrame, /New install/, 'the explicit new-install action is visible')

  const short = granted(new PluginManagerWorkspacePanel(controller, {
    requestRender: () => {},
    onCopy: () => {},
    onYieldNavigation: () => {},
  }), 80, 6)
  short.handleInput('i')
  // The embedded page no longer plans the retired full-screen Header/Meta/Rule
  // rows (4), so the old 80x10 full-screen frame is the same body budget at a
  // 80x6 LOCAL viewport.
  const shortFrame = renderAt(short, 80, 6).join('\n')
  assert.match(shortFrame, /Build scripts blocked/, 'the risk names remain visible in the short local frame')
  assert.doesNotMatch(shortFrame, /Approve/, 'approval is not offered when its risk cannot be fully shown')
  short.handleInput('\r')
  await flushInstallEvents()
  assert.equal(installCalls.length, 1, 'Enter on the short frame cannot approve a hidden risk')
  short.dispose()

  const tall = granted(new PluginManagerWorkspacePanel(controller, {
    requestRender: () => {},
    onCopy: () => {},
    onYieldNavigation: () => {},
  }), 80, 24)
  tall.handleInput('i')
  const tallFrame = renderAt(tall, 80, 24).join('\n')
  assert.match(tallFrame, /Approve and retry evil-pkg/)
  assert.match(tallFrame, /execute scripts with your user privileges/, 'both risk facts and approval are visible at 80x24')
  tall.dispose()
  const narrow = granted(new PluginManagerWorkspacePanel(controller, { requestRender: () => {}, onCopy: () => {}, onYieldNavigation: () => {} }), 44, 20)
  narrow.handleInput('i')
  const narrowFrame = renderAt(narrow, 44, 20).join('\n')
  assert.match(narrowFrame, /Approve and retry/)
  assert.match(narrowFrame, /execute scripts with your[\s\S]*user privileges/)
  narrow.dispose()

  // Another official card's Install action must not bypass recovery and replace
  // this terminal record; New install is the explicit replacement path.
  assert.equal(controller.beginOfficialInstall('another-official-card'), false)
  assert.equal(controller.installView()?.requestId, requestId)
  assert.match(controller.notice() ?? '', /install result is still open/)

  page.handleInput('\x1b') // hide the install view
  await flushInstallEvents()
  assert.equal(page.currentView(), 'list')
  page.handleInput('i') // reopen, never replace
  await flushInstallEvents()
  assert.equal(page.currentView(), 'install')
  assert.equal(controller.installView()?.requestId, requestId, 'i preserves the original request id')
  assert.equal(controller.installView()?.phase, 'failed')

  page.handleInput('n') // explicit new
  await flushInstallEvents()
  assert.equal(page.currentView(), 'install')
  assert.equal(controller.installView()?.phase, 'editing')
  assert.notEqual(controller.installView()?.requestId, requestId, 'n creates a genuinely new request')
  page.dispose()
})

test('an install result explains the restart reason and keeps the fallback when none is reported', async () => {
  const cases = [
    [
      change({ application: 'restart-required', restartReason: 'host-module' }),
      /Restart required — Changed a module already loaded by the Host\. Restart DSH to apply\./u,
    ],
    [
      change({ application: 'restart-required' }),
      /Restart required — the change is not active until DSH restarts\./u,
    ],
  ] as const
  for (const [outcome, expected] of cases) {
    const { controller, gate } = harness()
    controller.beginManualInstall()
    controller.inspect('pkg', null)
    await flushInstallEvents()
    controller.confirmInstall()
    await flushInstallEvents()
    gate.resolve(outcome)
    await flushInstallEvents()
    const page = installPage(controller)
    page.handleInput('i')
    const frame = renderAt(page, 120, 40).join('\n')
    assert.match(frame, expected)
    page.dispose()
  }
})

test('install results reveal the full log path only when output was truncated or the install failed', async () => {
  const logPath = '/tmp/dsh-profile/logs/pnpm-install-123.log'
  const cases = [
    {
      outcome: change({
        application: 'restart-required',
        packageResult: { exitCode: 1, output: 'line\ntail', truncated: true, logPath },
      }),
      shown: true,
    },
    {
      outcome: change({
        application: 'failed',
        packageResult: { exitCode: 1, output: '', truncated: false, logPath, kind: 'network' },
      }),
      shown: true,
    },
    {
      outcome: change({
        application: 'applied',
        packageResult: { exitCode: 0, output: 'ok', truncated: false, logPath },
      }),
      shown: false,
    },
  ]
  for (const { outcome, shown } of cases) {
    const { controller, gate } = harness()
    controller.beginManualInstall()
    controller.inspect('pkg', null)
    await flushInstallEvents()
    controller.confirmInstall()
    await flushInstallEvents()
    gate.resolve(outcome)
    await flushInstallEvents()
    const page = installPage(controller)
    page.handleInput('i')
    const frame = renderAt(page, 120, 40).join('\n')
    if (shown) assert.ok(frame.includes(`Full log: ${logPath}`), `the complete log path must be shown:\n${frame}`)
    else assert.doesNotMatch(frame, /Full log:/u)
    page.dispose()
  }
})

test('an unknown restart reason is sanitized and width-bounded in the install warning', async () => {
  const { controller, gate } = harness()
  controller.beginManualInstall()
  controller.inspect('pkg', null)
  await flushInstallEvents()
  controller.confirmInstall()
  await flushInstallEvents()
  gate.resolve(change({
    application: 'restart-required',
    restartReason: `future\u001b]52;c;YXR0YWNr\u0007\n${'detail '.repeat(30)}`,
  }))
  await flushInstallEvents()
  const page = installPage(controller)
  page.handleInput('i')
  const frame = renderAt(page, 120, 40)
  const line = frame.find(candidate => stripTerminalSequences(candidate).includes('Restart required — future'))
  assert.ok(line !== undefined, `the sanitized restart warning is painted:\n${frame.join('\n')}`)
  assert.ok(!line.includes('YXR0YWNr'), 'no raw OSC payload reaches the warning row')
  assert.ok(stripTerminalSequences(line).includes('…'), 'the long warning is truncated within the row width')
  assert.ok(visibleWidth(line) <= 120, 'the warning stays inside the frame width')
  page.dispose()
})

test('a recently completed install also reopens without a new request', async () => {
  const { controller, installCalls, gate } = harness()
  controller.beginManualInstall()
  controller.inspect('pkg', null)
  await flushInstallEvents()
  controller.confirmInstall()
  await flushInstallEvents()
  const requestId = (installCalls[0] as { requestId: string }).requestId
  gate.resolve(change({ application: 'applied' }))
  await flushInstallEvents()
  assert.equal(controller.installView()?.phase, 'done')

  const page = installPage(controller)
  assert.equal(page.currentView(), 'list', 'a new page always starts on the list')
  page.handleInput('i')
  await flushInstallEvents()
  assert.equal(page.currentView(), 'install', 'i reopens the recently completed attempt')
  assert.equal(controller.installView()?.requestId, requestId, 'i reopens the SAME request id')
  assert.equal(installCalls.length, 1, 'reopening a done result never dispatches another install')
  page.handleInput('\x1b')
  await flushInstallEvents()
  assert.equal(page.currentView(), 'list')
  page.handleInput('i')
  await flushInstallEvents()
  assert.equal(page.currentView(), 'install')
  assert.equal(controller.installView()?.requestId, requestId)
  assert.equal(installCalls.length, 1)
  page.dispose()
})

test('every pending package name must be fully visible before Approve is admitted', async () => {
  const pending = ['@vendor/' + 'a'.repeat(40), '@other/' + 'b'.repeat(40)]
  const { controller, installCalls, gate } = harness()
  controller.beginManualInstall()
  controller.inspect('pkg', null)
  await flushInstallEvents()
  controller.confirmInstall()
  await flushInstallEvents()
  gate.resolve(change({ application: 'failed', pendingBuilds: pending }))
  await flushInstallEvents()

  const tall = granted(new PluginManagerWorkspacePanel(controller, {
    requestRender: () => {},
    onCopy: () => {},
    onYieldNavigation: () => {},
  }), 80, 24)
  tall.handleInput('i')
  const tallFrame = renderAt(tall, 80, 24).join('\n')
  for (const name of pending) {
    assert.ok(tallFrame.includes(`- ${name}`), `the full pending name is visible: ${name}`)
  }
  assert.match(tallFrame, /execute scripts with your user privileges/)
  assert.match(tallFrame, /Approve and retry/)
  tall.dispose()

  const short = granted(new PluginManagerWorkspacePanel(controller, {
    requestRender: () => {},
    onCopy: () => {},
    onYieldNavigation: () => {},
  }), 80, 6)
  short.handleInput('i')
  // Same body budget as the retired 80x10 full-screen frame (see above).
  const shortFrame = renderAt(short, 80, 6).join('\n')
  assert.doesNotMatch(shortFrame, /Approve/, 'a truncated package list removes Approve')
  short.handleInput('\r')
  await flushInstallEvents()
  assert.equal(installCalls.length, 1, 'the short frame cannot authorize hidden package scripts')
  short.dispose()
})

test('an unknown install reopens with its request id and reconciliation action', async () => {
  const rejected = new PluginManagerController({
    snapshot: async () => emptySnapshot(),
    readInventory: async () => {
      const { bundles, plugins } = emptySnapshot()
      return { bundles, plugins }
    },
    readPluginRows: async () => emptySnapshot().plugins,
    inspect: async () => ({ status: 'accepted', kind: 'registry', name: 'pkg', version: '1', bundle: true, registry: null }),
    setBundleEnabled: async () => change({ stage: 'enable' }),
    setPluginEnabled: async () => change({ stage: 'enable' }),
    removeBundle: async () => change({ stage: 'remove' }),
    startInstall: async () => { throw new Error('host lost') },
    waitForInstall: async () => null,
    cancelInstall: async () => ({ status: 'not-running' }),
    subscribeInstall: () => () => {},
    listVersions: async () => ({ status: 'refused', problem: 'not-updatable', reason: 'the fixture has no updatable bundle', attempts: [] }),
    updateBundle: async () => { throw new Error('updateBundle is not used by this fixture') },
    subscribeUpdate: () => () => {},
    subscribeInvalidation: () => () => {},
  }, {
    requestRender: () => {},
    notify: () => {},
    isOpen: () => true,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
  }, { observations: () => [] })
  rejected.beginManualInstall()
  rejected.inspect('pkg', null)
  await flushInstallEvents()
  rejected.confirmInstall()
  await flushInstallEvents()
  const unknownId = rejected.installView()?.requestId
  assert.equal(rejected.installView()?.phase, 'unknown')
  const page = installPage(rejected)
  assert.equal(page.currentView(), 'list', 'a new page always starts on the list')
  page.handleInput('i')
  assert.equal(page.currentView(), 'install', 'i reopens the unknown attempt')
  assert.equal(rejected.installView()?.requestId, unknownId, 'i reopens the SAME unknown request')
  const unknownFrame = renderAt(page, 120, 40).join('\n')
  assert.match(unknownFrame, /Check installation status/)
  assert.doesNotMatch(unknownFrame, /New install/, 'unknown must not offer a replacement request')
  page.handleInput('\x1b')
  await flushInstallEvents()
  assert.equal(page.currentView(), 'list')
  page.handleInput('i')
  await flushInstallEvents()
  assert.equal(page.currentView(), 'install')
  assert.equal(rejected.installView()?.requestId, unknownId)
  assert.equal(rejected.installView()?.phase, 'unknown')
  page.handleInput('n')
  await flushInstallEvents()
  assert.equal(rejected.installView()?.requestId, unknownId, 'n cannot replace an unknown request')
  assert.equal(rejected.beginManualInstall(), false)
  assert.equal(rejected.beginOfficialInstall('another-official-card'), false)
  assert.equal(rejected.installView()?.requestId, unknownId)
  page.dispose()
  rejected.dispose()
})

test('a zero-row body revokes build-script approval until an explicit re-selection', async () => {
  const { controller, installCalls, gate } = harness()
  controller.beginManualInstall()
  controller.inspect('pkg', null)
  await flushInstallEvents()
  controller.confirmInstall()
  await flushInstallEvents()
  gate.resolve(change({ application: 'failed', pendingBuilds: ['evil-pkg'] }))
  await flushInstallEvents()
  assert.equal(controller.installView()?.phase, 'failed')

  let rows = 24
  const page = granted(new PluginManagerWorkspacePanel(controller, {
    requestRender: () => {},
    onCopy: () => {},
    onYieldNavigation: () => {},
  }), 80, 24)
  page.handleInput('i')
  assert.match(renderAt(page, 80, rows).join('\n'), /Approve and retry evil-pkg/)
  // A 1-row LOCAL viewport is the semantic bar alone: the business body is
  // zero rows (the retired full-screen 2-row frame left no body either).
  rows = 1
  renderAt(page, 80, rows)
  page.handleInput('\r')
  await flushInstallEvents()
  assert.equal(installCalls.length, 1, 'Enter on a zero-row install frame cannot approve')
  assert.equal(controller.installView()?.phase, 'failed')

  rows = 24
  const restored = renderAt(page, 80, rows).join('\n').replace(/\x1b\[[0-9;]*m/g, '')
  assert.match(restored, /Approve and retry evil-pkg/)
  assert.match(restored, /^> Back\s*$/mu, 'the restored selection is the safe last action, not Approve')
  assert.equal(installCalls.length, 1)
  page.handleInput('\x1b[A') // Back -> New install
  page.handleInput('\x1b[A') // New install -> Check installation status
  page.handleInput('\x1b[A') // Check -> Approve
  renderAt(page, 80, rows)
  page.handleInput('\r')
  await flushInstallEvents()
  assert.equal(installCalls.length, 2, 'only the explicit re-selection approves')
  page.dispose()
})

// ── S5 / PR-E: real official Host install lifecycle (A09 / A10) ─────────────
//
// PRODUCTION PREREQUISITES REPRODUCED
//   The real `@deepseek-ai/dsh-plugin-manager` Host service over the official
//   base-owned `profileContext` + Loader, driven through the production
//   `DirectPluginManagerPort`, `PluginManagerController` and workspace panel.
//   The package source is a loopback npm registry; pnpm is the real binary and
//   writes a real profile.
// TEST STAND-INS
//   The loopback registry and the tiny audit package/tarball created under the
//   test lifecycle root.
// DELIBERATELY ABSENT
//   The public npm registry, the developer's real HOME/DSH_HOME/credential
//   store, unknown third-party code, and any paid/native provider.

async function waitForState(label: string, predicate: () => boolean | Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise<void>(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** Unwrap a Cordis traceable service proxy to the implementation that owns the
 *  method (the proxy refuses property writes). */
function serviceImplementation<T>(value: unknown): T {
  const original = (value as Record<symbol, unknown>)[symbols.original]
  return (original ?? value) as T
}

interface RealHostInstallFixture {
  readonly host: Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>
  readonly controller: PluginManagerController
  readonly profileDir: string
  /** A new panel over the SAME controller (the surface is disposable; the
   *  controller/install request outlives it). */
  panelAt(rows: number, width?: number): PluginManagerWorkspacePanel
  /** Own one cleanup on the fixture lifecycle. Its disposers run LIFO BEFORE
   *  the Host/controller disposal, so a held test gate can never block
   *  teardown when an assertion fails before the normal release. */
  defer(cleanup: () => unknown): void
}

/** Boot the real Host + the production controller/panel over an isolated,
 *  empty managed profile. */
async function startRealInstallFixture(
  life: TestLifecycle,
  presetId: string,
  options: {
    /** Optional test seam over the REAL Remote adapter (e.g. to delay one
     *  presentation event while the Host already advanced). */
    readonly portFactory?: (remotePort: RemotePluginManagerPort) => PluginManagerPort
  } = {},
): Promise<RealHostInstallFixture> {
  const host = await createRemoteApplicationHostFixture(life, presetId, {
    pluginManagerProfile: { emptyProfile: true },
    isolateHome: true,
  })
  assert.ok(host.pluginManager !== undefined)
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(() => client.dispose())
  const remotePort = new RemotePluginManagerPort(client.remote, client.connection.generation)
  const port = options.portFactory?.(remotePort) ?? remotePort
  const controller = new PluginManagerController(port, {
    requestRender: () => {},
    notify: () => {},
    isOpen: () => true,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
  }, { observations: () => [] })
  life.defer(() => controller.dispose())
  controller.open()
  await waitForState('the real Host inventory', () => controller.status().state === 'ready')
  return {
    host,
    controller,
    profileDir: host.pluginManager.profileDir,
    defer: cleanup => { life.defer(cleanup) },
    panelAt(rows: number, width = 80): PluginManagerWorkspacePanel {
      const panel = new PluginManagerWorkspacePanel(controller, {
        requestRender: () => {},
        onCopy: () => {},
        onYieldNavigation: () => {},
      })
      // The page plans against the LOCAL viewport the Settings root grants it;
      // this fixture grants that viewport directly (there is no TuiApp root
      // here), so the local frame width/rows are the requested ones.
      panel.setViewport({ width, rows, allowDual: false })
      life.defer(() => panel.dispose())
      return panel
    },
  }
}

test('the controller renders the real Host too-late response and the one install settles', { timeout: 180_000 }, async (t) => {
  // Deterministic race window: the Host advances to `applying` and emits the
  // official phase event, but this test-local PORT WRAPPER withholds that ONE
  // presentation event until the user's Stop has already been dispatched. The
  // wrapper delegates every operation to the real Direct adapter/Host; it is
  // not a fake Host and it fabricates no result.
  let inner: RemotePluginManagerPort | undefined
  let releaseApplying!: () => void
  const applyingGate = new Promise<void>(resolve => { releaseApplying = resolve })
  let markApplyingSeen!: () => void
  const applyingSeen = new Promise<void>(resolve => { markApplyingSeen = resolve })
  // Teardown fallback: these releases run LIFO before the Host/controller
  // disposal even when an assertion fails before the normal release.
  // The applying gate is created BEFORE the fixture boot.
  const fixture = await startRealInstallFixture(testLifecycle({ after: t.onTestFinished }), 's5-pr-e-a09-too-late', {
    portFactory: (remotePort) => {
      inner = remotePort
      const wrapper: PluginManagerPort = {
        snapshot: () => remotePort.snapshot(),
        readInventory: () => remotePort.readInventory(),
        readPluginRows: () => remotePort.readPluginRows(),
        inspect: (spec, registry, signal) => remotePort.inspect(spec, registry, signal),
        setBundleEnabled: (name, enabled) => remotePort.setBundleEnabled(name, enabled),
        setPluginEnabled: (id, enabled) => remotePort.setPluginEnabled(id, enabled),
        removeBundle: (name) => remotePort.removeBundle(name),
        startInstall: (request) => remotePort.startInstall(request),
        waitForInstall: (requestId) => remotePort.waitForInstall(requestId),
        cancelInstall: (requestId) => remotePort.cancelInstall(requestId),
        subscribeInstall: (listener) => remotePort.subscribeInstall(event => {
          if (event.kind === 'phase' && event.phase.phase === 'applying') {
            markApplyingSeen()
            void applyingGate.then(() => listener(event))
            return
          }
          listener(event)
        }),
        listVersions: (name, signal) => remotePort.listVersions(name, signal),
        updateBundle: (name, version, registry, requestId) => remotePort.updateBundle(name, version, registry, requestId),
        subscribeUpdate: (listener) => remotePort.subscribeUpdate(listener),
        subscribeInvalidation: (listener) => remotePort.subscribeInvalidation(listener),
      }
      return wrapper
    },
  })
  const { host, controller, profileDir } = fixture
  assert.ok(inner !== undefined)
  fixture.defer(() => releaseApplying())
  const hostService = serviceImplementation<{
    installBundle(spec: string, options?: unknown): Promise<unknown>
    publishAndReload(ids?: unknown): Promise<unknown>
  }>(host.ctx.get('pluginManager'))
  const originalInstall = hostService.installBundle
  let dispatches = 0
  hostService.installBundle = function patchedInstall(this: unknown, spec: string, options?: unknown): Promise<unknown> {
    dispatches += 1
    return originalInstall.call(this, spec, options)
  }
  fixture.defer(() => { hostService.installBundle = originalInstall })

  // Hold the official apply step AFTER the Host announced `applying`, so the
  // window is stable until the controller has handled the real too-late reply.
  const originalPublish = hostService.publishAndReload
  let releaseApply!: () => void
  const applyGate = new Promise<void>(resolve => { releaseApply = resolve })
  fixture.defer(() => releaseApply())
  hostService.publishAndReload = async function patchedPublish(this: unknown, ids?: unknown): Promise<unknown> {
    await applyGate
    return originalPublish.call(this, ids)
  }
  fixture.defer(() => { hostService.publishAndReload = originalPublish })

  const manifest = { name: '@s5-fixture/too-late', version: '0.0.1', dsh: { bundle: { patch: [] } } }
  const packed = packFixturePackage(join(host.workRoot, 'a09-too-late-package'), {
    name: manifest.name,
    version: manifest.version,
    manifest,
  })
  const registry = await startLocalNpmRegistry(packed, { manifest })
  fixture.defer(() => registry.close())

  controller.beginManualInstall()
  const panel = fixture.panelAt(24, 80)
  panel.render(80)
  panel.handleInput('i')
  controller.inspect(manifest.name, registry.url)
  await waitForState('the accepted inspection', () => controller.installView()?.phase === 'confirm')
  controller.confirmInstall()
  // The Host reached applying, but the controller still sees `installing`
  // because the presentation event is deliberately withheld.
  await applyingSeen
  assert.equal(controller.installView()?.phase, 'installing',
    'the controller has not yet observed the applying event')
  panel.render(80)
  panel.handleInput('s') // the real user Stop path: controller.cancelInstall()
  await waitForState('the controller renders the real Host too-late response', () => {
    const view = controller.installView()
    return view?.phase === 'applying' && /too late/.test(view.message ?? '')
  })
  assert.equal(controller.installView()?.phase, 'applying', 'too-late never fabricates a cancelled view')
  assert.match(controller.installView()?.message ?? '', /too late/)
  releaseApplying()
  releaseApply()
  await waitForState('the one install settles', () => controller.installView()?.phase === 'done', 60_000)
  const outcome = controller.installView()?.outcome
  assert.notEqual(outcome?.application, 'cancelled', 'the Host final outcome is observed, never faked')
  assert.notEqual(outcome?.application, 'failed')
  assert.equal(dispatches, 1, 'the too-late attempt never starts a second install')
  const profile = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
    dsh?: { profile?: { bundles?: string[] } }
  }
  assert.ok(profile.dependencies?.[manifest.name] !== undefined, 'the applied install lands in the profile manifest')
  assert.ok(profile.dsh?.profile?.bundles?.includes(manifest.name), 'the applied bundle is selected')
  const requestId = controller.installView()!.requestId!
  await waitForState('the settled request leaves the installs map', async () => (await inner!.waitForInstall(requestId)) === null)
})

test('a superseding batch check aborts the previous read and authoritative reads prune stale outcomes', async () => {
  let bundles: PluginBundleFact[] = [
    batchBundle('alpha', '1.0.0'),
    batchBundle('beta', '2.0.0'),
  ]
  const calls: Array<{ name: string; signal?: AbortSignal }> = []
  const gates: Array<{
    name: string
    gate: ReturnType<typeof deferred<PluginVersionListFact>>
    signal?: AbortSignal
  }> = []
  const snapshot = async () => ({
    bundles,
    plugins: [],
    registries: { registry: null, fallbackRegistries: [], resolved: null },
    exemptions: [],
    exemptionWarnings: [],
  })
  const port: PluginManagerPort = {
    snapshot,
    readInventory: async () => {
      const { bundles, plugins } = await snapshot()
      return { bundles, plugins }
    },
    readPluginRows: async () => (await snapshot()).plugins,
    inspect: async () => ({ status: 'refused', problem: 'unknown', reason: 'not used by this fixture', attempts: [] }),
    setBundleEnabled: async () => change({ stage: 'enable' }),
    setPluginEnabled: async () => change({ stage: 'enable' }),
    removeBundle: async () => change({ stage: 'remove' }),
    startInstall: async () => change(),
    waitForInstall: async () => null,
    cancelInstall: async () => ({ status: 'not-running' }),
    subscribeInstall: () => () => {},
    listVersions: (name, signal) => {
      const gate = deferred<PluginVersionListFact>()
      calls.push({ name, ...(signal === undefined ? {} : { signal }) })
      gates.push({ name, gate, ...(signal === undefined ? {} : { signal }) })
      return gate.promise
    },
    updateBundle: async () => { throw new Error('updateBundle is not used by this fixture') },
    subscribeUpdate: () => () => {},
    subscribeInvalidation: () => () => {},
  }
  const controller = new PluginManagerController(port, {
    requestRender: () => {},
    notify: () => {},
    isOpen: () => true,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
  }, { observations: () => [] })
  onTestFinished(() => controller.dispose())

  controller.open()
  await vi.waitFor(() => assert.equal(controller.status().state, 'ready'))
  controller.startBatchUpdateCheck()
  assert.deepEqual(calls.map(call => call.name), ['alpha'])
  gates[0]!.gate.resolve({
    status: 'listed',
    installed: '1.0.0',
    registry: null,
    attempts: [],
    versions: [{ version: '1.1.0', tags: ['latest'], prerelease: false, bundle: true }],
    omitted: 0,
  })
  await vi.waitFor(() => assert.deepEqual(calls.map(call => call.name), ['alpha', 'beta']))
  gates[1]!.gate.resolve({
    status: 'listed',
    installed: '2.0.0',
    registry: null,
    attempts: [],
    versions: [],
    omitted: 0,
  })
  await vi.waitFor(() => assert.equal(controller.batchUpdateCheckView()?.running, false))
  assert.deepEqual([...controller.batchUpdateCheckView()!.outcomes], [
    ['alpha', { kind: 'updates', count: 1 }],
    ['beta', { kind: 'up-to-date' }],
  ])

  // A changed installed version and a lost updatable capability each retire
  // their derived outcome on the next authoritative inventory commit.
  bundles = bundles.map(bundle => bundle.name === 'alpha' ? { ...bundle, version: '1.1.0' } : bundle)
  controller.refresh()
  await vi.waitFor(() => {
    assert.equal(controller.status().state, 'ready')
    assert.equal(controller.card('bundle:alpha')?.version, '1.1.0')
  })
  assert.deepEqual([...controller.batchUpdateCheckView()!.outcomes], [
    ['beta', { kind: 'up-to-date' }],
  ])
  assert.equal(controller.notice(), 'Checked 2 bundles · 1 stale, recheck')
  bundles = bundles.map(bundle => bundle.update === 'registry' ? { ...bundle, update: 'git' as const } : bundle)
  controller.refresh()
  await vi.waitFor(() => {
    assert.equal(controller.status().state, 'ready')
    assert.equal(controller.card('bundle:beta')?.updatable, false)
  })
  assert.equal(controller.batchUpdateCheckView()!.outcomes.size, 0)
  assert.equal(controller.notice(), 'Checked 2 bundles · 2 stale, recheck')

  // With no registry-updatable bundle, U starts no read and states why.
  const callsBeforeEmpty = calls.length
  controller.startBatchUpdateCheck()
  assert.equal(calls.length, callsBeforeEmpty)
  assert.equal(controller.batchUpdateCheckView(), undefined)
  assert.equal(controller.notice(), 'No registry-updatable bundles installed')

  bundles = bundles.map(bundle => ({ ...bundle, update: 'registry' as const }))
  controller.refresh()
  await vi.waitFor(() => {
    assert.equal(controller.status().state, 'ready')
    assert.equal(controller.card('bundle:beta')?.updatable, true)
  })
  const pendingBefore = gates.length
  controller.startBatchUpdateCheck()
  await vi.waitFor(() => assert.equal(gates.length, pendingBefore + 1))
  const superseded = gates[pendingBefore]!
  assert.equal(superseded.name, 'alpha')
  assert.equal(superseded.signal?.aborted, false)
  controller.startBatchUpdateCheck()
  assert.equal(superseded.signal?.aborted, true, 'a newer U aborts the unfinished previous read')
  await vi.waitFor(() => assert.equal(gates.length, pendingBefore + 2))
  const current = gates[pendingBefore + 1]!
  assert.equal(current.name, 'alpha')
  assert.equal(current.signal?.aborted, false)

  // The superseded read settling late must never overwrite the newer round.
  superseded.gate.resolve({
    status: 'listed',
    installed: '1.1.0',
    registry: null,
    attempts: [],
    versions: [{ version: '1.2.0', tags: ['latest'], prerelease: false, bundle: true }],
    omitted: 0,
  })
  await flushInstallEvents()
  assert.equal(gates.length, pendingBefore + 2, 'the superseded check never advances to beta')
  assert.equal(controller.batchUpdateCheckView()?.running, true)
  assert.equal(controller.batchUpdateCheckView()?.checked, 0)
  assert.equal(controller.batchUpdateCheckView()?.outcomes.size, 0)
  assert.equal(current.signal?.aborted, false)

  current.gate.resolve({
    status: 'listed',
    installed: '1.1.0',
    registry: null,
    attempts: [],
    versions: [],
    omitted: 0,
  })
  await vi.waitFor(() => assert.equal(gates.length, pendingBefore + 3))
  const beta = gates[pendingBefore + 2]!
  assert.equal(beta.name, 'beta')
  assert.equal(controller.batchUpdateCheckView()?.checked, 1)
  controller.dispose()
  assert.equal(beta.signal?.aborted, true, 'dispose aborts the unfinished batch read')
  assert.equal(controller.batchUpdateCheckView(), undefined)
  beta.gate.resolve({
    status: 'listed',
    installed: '2.0.0',
    registry: null,
    attempts: [],
    versions: [{ version: '2.1.0', tags: ['latest'], prerelease: false, bundle: true }],
    omitted: 0,
  })
  await flushInstallEvents()
  assert.equal(controller.batchUpdateCheckView(), undefined, 'a late result cannot resurrect a disposed check')
})

test('a batch check invalidated mid-run never reports all up to date', async () => {
  let bundles: PluginBundleFact[] = [
    batchBundle('alpha', '1.0.0'),
    batchBundle('beta', '2.0.0'),
  ]
  const calls: string[] = []
  const pending = new Map<string, ReturnType<typeof deferred<PluginVersionListFact>>>()
  const snapshot = async () => ({
    bundles,
    plugins: [],
    registries: { registry: null, fallbackRegistries: [], resolved: null },
    exemptions: [],
    exemptionWarnings: [],
  })
  const port: PluginManagerPort = {
    snapshot,
    readInventory: async () => {
      const { bundles, plugins } = await snapshot()
      return { bundles, plugins }
    },
    readPluginRows: async () => (await snapshot()).plugins,
    inspect: async () => ({ status: 'refused', problem: 'unknown', reason: 'not used by this fixture', attempts: [] }),
    setBundleEnabled: async () => change({ stage: 'enable' }),
    setPluginEnabled: async () => change({ stage: 'enable' }),
    removeBundle: async () => change({ stage: 'remove' }),
    startInstall: async () => change(),
    waitForInstall: async () => null,
    cancelInstall: async () => ({ status: 'not-running' }),
    subscribeInstall: () => () => {},
    listVersions: (name) => {
      calls.push(name)
      const gate = deferred<PluginVersionListFact>()
      pending.set(name, gate)
      return gate.promise
    },
    updateBundle: async () => { throw new Error('updateBundle is not used by this fixture') },
    subscribeUpdate: () => () => {},
    subscribeInvalidation: () => () => {},
  }
  const controller = new PluginManagerController(port, {
    requestRender: () => {},
    notify: () => {},
    isOpen: () => true,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
  }, { observations: () => [] })
  onTestFinished(() => controller.dispose())

  controller.open()
  await vi.waitFor(() => assert.equal(controller.status().state, 'ready'))
  controller.startBatchUpdateCheck()
  await vi.waitFor(() => assert.deepEqual(calls, ['alpha']))
  pending.get('alpha')!.resolve({
    status: 'listed',
    installed: '1.0.0',
    registry: null,
    attempts: [],
    versions: [],
    omitted: 0,
  })
  await vi.waitFor(() => assert.deepEqual(calls, ['alpha', 'beta']))
  pending.get('beta')!.resolve({
    status: 'listed',
    installed: '2.0.0',
    registry: null,
    attempts: [],
    versions: [],
    omitted: 0,
  })
  await vi.waitFor(() => assert.equal(controller.batchUpdateCheckView()?.running, false))
  assert.equal(controller.notice(), 'Checked 2 bundles · all up to date')

  pending.clear()
  calls.length = 0
  controller.startBatchUpdateCheck()
  await vi.waitFor(() => assert.deepEqual(calls, ['alpha']))
  pending.get('alpha')!.resolve({
    status: 'listed',
    installed: '1.0.0',
    registry: null,
    attempts: [],
    versions: [{ version: '1.1.0', tags: ['latest'], prerelease: false, bundle: true }],
    omitted: 0,
  })
  await vi.waitFor(() => assert.deepEqual(calls, ['alpha', 'beta']))
  assert.equal(controller.batchUpdateCheckView()?.outcomes.size, 1)
  bundles = bundles.map(bundle => bundle.name === 'alpha' ? { ...bundle, version: '1.1.0' } : bundle)
  controller.refresh()
  await vi.waitFor(() => {
    assert.equal(controller.status().state, 'ready')
    assert.equal(controller.card('bundle:alpha')?.version, '1.1.0')
  })
  assert.equal(controller.batchUpdateCheckView()?.outcomes.size, 0)
  pending.get('beta')!.resolve({
    status: 'listed',
    installed: '2.0.0',
    registry: null,
    attempts: [],
    versions: [],
    omitted: 0,
  })
  await vi.waitFor(() => assert.equal(controller.batchUpdateCheckView()?.running, false))
  const view = controller.batchUpdateCheckView()!
  assert.equal(view.checked, 2)
  assert.deepEqual([...view.outcomes], [['beta', { kind: 'up-to-date' }]])
  assert.doesNotMatch(controller.notice() ?? '', /all up to date/)
  assert.equal(controller.notice(), 'Checked 2 bundles · 1 stale, recheck')
})
