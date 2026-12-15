import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, test, vi } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createFooterRuntime } from '../../src/tui/footer/runtime.ts'
import { FooterCommandRunner } from '../../src/tui/footer/command-runner.ts'
import { readKernelProcess, sameKernelProcess, type KernelProcessIdentity } from '../../src/runtime/native-process/identity.ts'
import { activeFooterItemIds, customCommandConfigOf, effectiveCustomCommandRefreshMs, effectiveCustomCommandTimeoutMs, type FooterCustomCommandItemSettings } from '../../src/domain/footer/custom-items.ts'
import { RemoteConfigPort } from '../../src/runtime/remote/config-remote.ts'
import { createSettingsRuntime } from '../../src/app/surface/settings-runtime.ts'
import type { FooterLayoutV1 } from '../../src/domain/footer/layout.ts'
import { emptyStatusSnapshot } from '../../src/domain/status/types.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { installDarwinKoffiFixture } from '../support/darwin-koffi-fixture.ts'

let disposeFixture: (() => void | Promise<void>) | undefined
beforeAll(() => {
  installDarwinKoffiFixture({ after: dispose => { disposeFixture = dispose } })
})
afterAll(async () => { await disposeFixture?.() })

function item(id: string, script: string, extra: Partial<FooterCustomCommandItemSettings> = {}): FooterCustomCommandItemSettings {
  return {
    schemaVersion: 1, id, kind: 'command',
    command: `node -e ${JSON.stringify(script)}`,
    refreshIntervalMs: 60000, timeoutMs: 1000, ...extra,
  }
}
const layout = (...ids: string[]): FooterLayoutV1 => ({
  schemaVersion: 1, rows: [{ left: ids.map(id => ({ id })), right: [] }],
})
const clock = 'user:clock'
const branch = 'user:branch'
const time = 'user:time'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** The real mounted-footer resource owner with external status and output sinks.
 * Real commands still execute through FooterCommandRunner. */
function harness() {
  const values = new Map<string, string | undefined>()
  const calls: { id: string; value: string | undefined }[] = []
  const whole: (string[] | undefined)[] = []
  const controller = new AbortController()
  let currentLayout = layout()
  let starts = 0
  let signalChange: (() => void) | undefined
  const runtime = createFooterRuntime({
    snapshot: () => { starts += 1; return emptyStatusSnapshot() },
    width: () => 100, height: () => 30,
    subscribeStatus: () => () => {},
    onCommandOutput: rows => { whole.push(rows); signalChange?.() },
    onCommandItemValue: (id, value) => { calls.push({ id, value }); values.set(id, value); signalChange?.() },
    onNotifyOnce: () => {},
    effectiveLayout: () => currentLayout,
  })
  const until = async (predicate: () => boolean): Promise<void> => {
    if (predicate()) return
    await new Promise<void>(resolve => {
      signalChange = () => { if (predicate()) { signalChange = undefined; resolve() } }
    })
  }
  return {
    runtime, values, calls, whole, controller,
    starts: () => starts,
    until,
    sync(definitions: readonly FooterCustomCommandItemSettings[], authorized: readonly string[], rendered = layout(...authorized)) {
      currentLayout = rendered
      runtime.syncCommandItems(definitions, new Set(authorized), controller.signal)
    },
  }
}

test('active ids include both zones and duplicate placements name one command owner', () => {
  assert.deepEqual([...activeFooterItemIds({
    schemaVersion: 1, rows: [{ left: [{ id: clock }], right: [{ id: branch }, { id: clock }] }],
  })].sort(), [branch, clock])
})

test('effective command settings use the same clamped config the runner receives', () => {
  const clamped = item(clock, 'console.log("tick")', { refreshIntervalMs: 100, timeoutMs: 5000 })
  assert.equal(effectiveCustomCommandRefreshMs(clamped), 1000)
  assert.equal(effectiveCustomCommandTimeoutMs(clamped), 1000)
  assert.deepEqual(customCommandConfigOf(clamped), { command: clamped.command, refreshIntervalMs: 1000, timeoutMs: 1000, maxRows: 1 })
  const minimum = { ...clamped, timeoutMs: 0 }
  assert.equal(effectiveCustomCommandTimeoutMs(minimum), 1)
  assert.equal(customCommandConfigOf(minimum)?.timeoutMs, 1)
})

test('command items cache the first non-empty line, preserve unchanged owners and reconcile changed or removed identities', async (t) => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const h = harness()
  t.onTestFinished(() => h.runtime.dispose())
  const first = item(clock, 'process.stdout.write("\nfirst\nsecond\n")')
  const other = item(branch, 'process.stdout.write("main")')
  h.sync([first, other], [clock, branch])
  await h.until(() => h.values.get(clock) === 'first' && h.values.get(branch) === 'main')
  assert.equal(h.starts(), 2)
  const settled = h.calls.length
  h.sync([first, other], [clock, branch])
  assert.equal(h.starts(), 2, 'unchanged definitions do not re-arm')
  assert.equal(h.calls.length, settled, 'unchanged definitions retain cached values')

  const changed = item(clock, 'process.stdout.write("new")')
  h.sync([changed, other], [clock, branch])
  assert.equal(h.values.get(clock), undefined, 'config replacement clears the old value immediately')
  assert.equal(h.values.get(branch), 'main')
  assert.equal(h.starts(), 3, 'only the changed command is re-armed')
  await h.until(() => h.values.get(clock) === 'new')

  // The authorized but unrendered branch retires; re-add starts a fresh owner.
  h.sync([changed, other], [clock, branch], layout(clock))
  assert.equal(h.values.get(branch), undefined)
  h.sync([changed, other], [clock, branch])
  await h.until(() => h.values.get(branch) === 'main')
  const renamed = item(time, 'process.stdout.write("time")')
  h.sync([renamed, other], [time, branch])
  assert.equal(h.values.get(clock), undefined)
  await h.until(() => h.values.get(time) === 'time')
  assert.equal(h.values.get(branch), 'main')

  // A deleted/kind-changed definition cannot keep executing even while its id
  // remains authorized and referenced. The remaining item still refreshes.
  h.sync([renamed], [time, branch])
  assert.equal(h.values.get(branch), undefined)
  const before = h.starts()
  vi.advanceTimersByTime(60000)
  await h.until(() => h.calls.filter(call => call.id === time && call.value === 'time').length === 2)
  assert.equal(h.starts(), before + 1, 'only the surviving item refreshes; retired identities have no timer')
})

test('arming the whole-footer command suspends item resources; native reapply re-arms and disposal ends all cadence', async (t) => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const h = harness()
  t.onTestFinished(() => h.runtime.dispose())
  const definition = item(clock, 'process.stdout.write("tick")')
  h.sync([definition], [clock])
  await h.until(() => h.values.get(clock) === 'tick')
  h.runtime.armCommand({ command: 'printf whole', timeoutMs: 1000, refreshIntervalMs: 60000, maxRows: 1 }, h.controller.signal)
  assert.equal(h.values.get(clock), undefined)
  await h.until(() => h.whole.some(rows => rows?.[0] === 'whole'))
  const suspended = h.starts()
  vi.advanceTimersByTime(60000)
  await h.until(() => h.whole.filter(rows => rows?.[0] === 'whole').length === 2)
  assert.equal(h.starts(), suspended + 1, 'only the whole-footer command refreshes')
  assert.equal(h.values.get(clock), undefined)

  h.runtime.disableCommand()
  assert.equal(h.whole.at(-1), undefined)
  h.sync([definition], [clock])
  await h.until(() => h.values.get(clock) === 'tick')
  h.runtime.dispose()
  assert.equal(h.values.get(clock), undefined)
  const disposed = h.starts()
  const calls = h.calls.length
  vi.advanceTimersByTime(120000)
  assert.equal(h.starts(), disposed, 'the disposed owner has no periodic command left')
  assert.equal(h.calls.length, calls)
})

test('disposing a mounted footer revokes the in-flight item before its child can commit', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('footer-item-disposal-')
  const ready = join(dir, 'child.pid')
  const terminated = join(dir, 'terminated')
  const script = `const fs=require('fs'); process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(terminated)}, 'term'); process.stdout.write('late', () => process.exit(0)) }); fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid)); setInterval(() => {}, 1000)`
  const h = harness()
  life.defer(() => h.runtime.dispose())
  h.sync([item(clock, script, { command: `exec node -e ${JSON.stringify(script)}` })], [clock])
  let identity: KernelProcessIdentity | undefined
  await vi.waitFor(() => {
    const pid = Number(readFileSync(ready, 'utf8').trim())
    assert.ok(Number.isSafeInteger(pid) && pid > 0)
    const observed = readKernelProcess(pid)
    assert.equal(observed.kind, 'alive')
    assert.notEqual(observed.identity.platform, 'win32')
    if (observed.identity.platform === 'win32') throw new Error('expected a POSIX child')
    assert.equal(observed.identity.pgid, pid)
    assert.equal(observed.identity.sid, pid)
    identity = observed.identity
  }, { timeout: 3000 })
  assert.ok(identity)
  const child = identity
  const exited = () => sameKernelProcess(child, readKernelProcess(child.pid))
  life.defer(async () => {
    const current = exited()
    assert.notEqual(current, 'unknown', 'the fixture identity must remain observable')
    if (current === 'same') process.kill(child.pid, 'SIGKILL')
    await vi.waitFor(() => assert.ok(['gone', 'different'].includes(exited())), { timeout: 3000 })
  })
  assert.deepEqual(h.calls, [], 'the real child is still in flight')
  h.runtime.dispose()
  await vi.waitFor(() => assert.equal(readFileSync(terminated, 'utf8'), 'term'), { timeout: 3000 })
  await vi.waitFor(() => assert.ok(['gone', 'different'].includes(exited())), { timeout: 3000 })
  assert.deepEqual(h.calls, [{ id: clock, value: undefined }], 'only the revocation clear reaches the cache')
})

test('an empty or failed item becomes unavailable and a later successful result recovers', async (t) => {
  const h = harness()
  t.onTestFinished(() => h.runtime.dispose())
  h.sync([item(clock, 'process.stdout.write("\n  \n")')], [clock])
  await h.until(() => h.calls.length === 1)
  assert.equal(h.values.get(clock), undefined)
  h.sync([item(clock, 'process.stdout.write("ok")')], [clock])
  await h.until(() => h.values.get(clock) === 'ok')
  const settled = h.calls.length
  h.sync([item(clock, 'process.exit(1)')], [clock])
  await h.until(() => h.calls.length >= settled + 2)
  assert.equal(h.values.get(clock), undefined, 'the failed child settled after the synchronous clear')
})

type FooterDoc = {
  footer: string
  footerLayout?: FooterLayoutV1
  footerFallbackMode?: string
  footerCustomItems?: readonly FooterCustomCommandItemSettings[]
}

const attackId = 'user:deploy'
const visible = layout(attackId)
const hidden = layout('model')

/** Drive the real Settings owner, Direct descriptor adapter, mounted PiTui
 * runtime and command process. Only the external settings service is controlled.
 * The admission observation calls through to the production runner; a positive
 * command marker plus the live cache independently prove actual execution. */
for (const attack of [
  { name: 'a project-only definition', user: (command: FooterCustomCommandItemSettings): FooterDoc => ({ footer: 'custom', footerLayout: visible, footerCustomItems: [] }), merged: (command: FooterCustomCommandItemSettings): FooterDoc => ({ footer: 'custom', footerLayout: visible, footerCustomItems: [command] }) },
  { name: 'a project layout activating a dormant user command', user: (command: FooterCustomCommandItemSettings): FooterDoc => ({ footer: 'default', footerCustomItems: [command] }), merged: (command: FooterCustomCommandItemSettings): FooterDoc => ({ footer: 'custom', footerLayout: visible, footerCustomItems: [command] }) },
  { name: 'a stale user layout under default mode', user: (command: FooterCustomCommandItemSettings): FooterDoc => ({ footer: 'default', footerLayout: visible, footerCustomItems: [command] }), merged: (command: FooterCustomCommandItemSettings): FooterDoc => ({ footer: 'custom', footerLayout: visible, footerCustomItems: [command] }) },
  { name: 'an authorized command hidden by the rendered layout', user: (command: FooterCustomCommandItemSettings): FooterDoc => ({ footer: 'custom', footerLayout: visible, footerCustomItems: [command] }), merged: (command: FooterCustomCommandItemSettings): FooterDoc => ({ footer: 'custom', footerLayout: hidden, footerCustomItems: [command] }) },
  { name: 'a project-forced command mode using stale fallback metadata', user: (command: FooterCustomCommandItemSettings): FooterDoc => ({ footer: 'default', footerFallbackMode: 'custom', footerLayout: visible, footerCustomItems: [command] }), merged: (command: FooterCustomCommandItemSettings): FooterDoc => ({ footer: 'command', footerFallbackMode: 'custom', footerLayout: visible, footerCustomItems: [command] }) },
]) {
  test(`Settings refuses ${attack.name} and admits an explicitly user-owned layout`, async (t) => {
    const life = testLifecycle({ after: t.onTestFinished })
    const marker = join(life.tempDir('footer-authority-'), 'executed')
    const command = item(attackId, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'executed'); console.log('trusted-result')`)
    let user = attack.user(command)
    let merged = attack.merged(command)
    const generation = { id: 1 }
    const port = new RemoteConfigPort({
      connection: { generation: { getSnapshot: () => generation, subscribe: () => () => {} } },
      remote: {
        $on: () => () => {},
        settings: {
          describe: async () => ({ ok: true, value: { writable: true, hasDocument: true, namespaces: [{ ns: 'pi-tui-preferences', value: merged, user }] } }),
          mutate: async () => ({ ok: true, value: { revision: 1 } }),
        },
        llm: { listConfigurableProviders: async () => ({ ok: true, value: [] }) },
        permissionPresets: { catalog: async () => ({ ok: true, value: { options: [] } }) },
        agentPresets: { list: async () => ({ ok: true, value: { presets: [] } }) },
      },
    } as never)
    await port.describe()
    const vt = new VirtualTerminal(100, 24)
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
    app.start()
    life.defer(() => app.dispose())
    const controller = new AbortController()
    life.defer(() => controller.abort())
    const noop = () => {}
    const runtime = createSettingsRuntime({
      surface: { app, status: { snapshot: emptyStatusSnapshot, subscribe: () => noop } },
      signal: controller.signal, tuiSettings: undefined, settingsForms: undefined,
      isCleanedUp: () => false, backend: { config: port },
      diag: { debug: noop, info: noop, warn: noop, error: noop, dispose: noop } as never,
      status: { refresh: noop }, extensions: () => undefined,
    })
    life.defer(() => runtime.disposeFooterCommand())
    // This is the actual synchronous process admission, not a replacement
    // trust calculation or a guessed delay after applying settings.
    const refresh = vi.spyOn(FooterCommandRunner.prototype, 'requestRefresh')
    runtime.applyFooterSettings(merged)
    assert.equal(refresh.mock.calls.length, 0, 'no command runner is admitted by these settings')
    assert.equal(app.getFooterCommandItemValue(attackId), undefined)
    assert.equal(existsSync(marker), false)

    assert.equal(existsSync(marker), false)
    user = { ...merged, footerCustomItems: [command], footerLayout: visible }
    merged = user
    await port.describe()
    runtime.applyFooterSettings(merged)
    await vi.waitFor(() => assert.equal(app.getFooterCommandItemValue(attackId), 'trusted-result'), { timeout: 3000 })
    assert.equal(readFileSync(marker, 'utf8'), 'executed')
    assert.ok(refresh.mock.calls.length > 0)
  })
}
