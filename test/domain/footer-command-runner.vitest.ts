/**
 * Footer command runner: real
 * child processes prove success/empty/nonzero/timeout/output-cap/row-cap/
 * sanitization/coalescing/stale-result/fallback/recovery.
 * @module @xmoon76/dsh-pi-tui/footer-command-runner.vitest
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterAll, afterEach, beforeAll, test, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { getEventListeners } from 'node:events'
import { join } from 'node:path'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { FooterCommandRunner, KILL_GRACE_MS, type KernelIdentitySource } from '../../src/tui/footer/command-runner.ts'
import { readKernelProcess, sameKernelProcess, type KernelObservation, type KernelProcessIdentity } from '../../src/runtime/native-process/identity.ts'
import { installDarwinKoffiFixture } from '../support/darwin-koffi-fixture.ts'
import type { FooterCommandConfig } from '../../src/domain/footer/command-config.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { emptyStatusSnapshot } from '../../src/domain/status/types.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

let disposeFixture: (() => void | Promise<void>) | undefined
beforeAll(() => {
  installDarwinKoffiFixture({ after: dispose => { disposeFixture = dispose } })
})
afterAll(async () => { await disposeFixture?.() })

/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const CONFIG: FooterCommandConfig = {
  command: 'node -e "process.stdout.write(\'hello\\n\')"',
  timeoutMs: 1000,
  refreshIntervalMs: 1000,
  maxRows: 1,
}

/** Run one refresh and resolve with the first output. */
function runOnce(config: FooterCommandConfig, script: string): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    const runner = new FooterCommandRunner({
      config: { ...config, command: `node -e ${JSON.stringify(script)}` },
      snapshot: () => emptyStatusSnapshot(),
      width: () => 100,
      height: () => 30,
      onOutput: (rows) => {
        runner.dispose()
        resolve(rows)
      },
      signal: new AbortController().signal,
    })
    runner.requestRefresh()
  })
}

function isExecuting(identity: KernelProcessIdentity): boolean {
  const observed = readKernelProcess(identity.pid)
  const same = sameKernelProcess(identity, observed)
  assert.notEqual(same, 'unknown', 'fixture process identity must remain observable')
  return same === 'same' && !(observed.kind === 'alive'
    && observed.identity.platform === 'linux' && observed.identity.state === 'Z')
}

async function captureFixture(life: TestLifecycle, file: string, group?: number): Promise<KernelProcessIdentity> {
  let identity: KernelProcessIdentity | undefined
  await vi.waitFor(() => {
    const pid = Number(readFileSync(file, 'utf8').trim())
    assert.ok(Number.isSafeInteger(pid) && pid > 0)
    const observed = readKernelProcess(pid)
    assert.equal(observed.kind, 'alive')
    assert.notEqual(observed.identity.platform, 'win32')
    if (observed.identity.platform === 'win32') throw new Error('expected a POSIX fixture')
    assert.equal(observed.identity.pgid, group ?? pid)
    assert.equal(observed.identity.sid, group ?? pid)
    identity = observed.identity
  }, { timeout: 3000 })
  assert.ok(identity)
  const captured = identity
  life.defer(async () => {
    if (isExecuting(captured)) process.kill(captured.pid, 'SIGKILL')
    await vi.waitFor(() => assert.equal(isExecuting(captured), false), { timeout: 3000 })
  })
  return captured
}

/** The escalation grace plus a margin: after this the runner has either sent
 * SIGKILL or refused and reported the unproven group. */
const ESCALATION_WINDOW_MS = KILL_GRACE_MS + 1500

/** One scripted leader observation for injected-identity cases. */
function leaderObservation(pid: number, startTicks: string, ppid = process.pid): KernelObservation {
  return {
    kind: 'alive',
    identity: { platform: 'linux', pid, startTicks, ppid, pgid: pid, sid: pid, state: 'S' },
  }
}

/**
 * The injectable kernel-identity seam with a scripted leader observation and a
 * scripted member scan; the production `same` comparison is kept, so the tests
 * exercise the real classifier while simulating a reused pid, a different
 * parent, an unreadable identity or a lost witness.
 */
function scriptedIdentity(
  read: (pid: number, call: number) => KernelObservation,
  listGroupMembers: (pgid: number) => KernelObservation[] | { readonly kind: 'unknown'; readonly code: string } = () => [],
): KernelIdentitySource {
  let calls = 0
  return { read: (pid: number) => read(pid, calls++), listGroupMembers, same: sameKernelProcess }
}

test('maxRows caps the output rows', async () => {
  // A generous timeout: the child is a trivial echo, but under the packed
  // packaging chain a spawn can exceed the 300ms PRODUCTION default — the
  // test must not hit the runner's own timeout (the timeout behavior is
  // covered by its own dedicated test).
  const rows = await runOnce({ ...CONFIG, maxRows: 2, timeoutMs: 1000 }, 'process.stdout.write("\\na\\n  \\nb\\nc\\n")')
  assert.deepEqual(rows, ['a', 'b'])
})

test('empty output falls back to the native surface (undefined)', async () => {
  const rows = await runOnce(CONFIG, 'process.stdout.write("\\n  \\n")')
  assert.equal(rows, undefined)
})

test('a non-zero exit falls back', async () => {
  const rows = await runOnce(CONFIG, 'process.exit(1)')
  assert.equal(rows, undefined)
})

test('a child that exits without consuming stdin settles without crashing', async () => {
  const rows = await new Promise<string[] | undefined>((resolve) => {
    const runner = new FooterCommandRunner({
      config: { ...CONFIG, command: 'true' },
      snapshot: () => emptyStatusSnapshot(),
      width: () => 100,
      height: () => 30,
      onOutput: (result) => { runner.dispose(); resolve(result) },
      signal: new AbortController().signal,
    })
    runner.requestRefresh()
  })
  assert.equal(rows, undefined)
})

const resistantCommand = (marker: string) => `node -e ${JSON.stringify(
  `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000)`
)}`

test('the verified TERM-resistant group leader is reclaimed on timeout', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const marker = join(life.tempDir('footer-kill-'), 'leader.pid')
  const outputs: (string[] | undefined)[] = []
  const notifications: string[] = []
  const runner = new FooterCommandRunner({
    config: { ...CONFIG, refreshIntervalMs: 60000, command: `exec ${resistantCommand(marker)}` },
    snapshot: () => emptyStatusSnapshot(), width: () => 100, height: () => 30,
    onOutput: rows => outputs.push(rows), onNotifyOnce: message => notifications.push(message),
    signal: new AbortController().signal,
  })
  life.defer(() => runner.dispose())
  runner.requestRefresh()
  const child = await captureFixture(life, marker)
  await vi.waitFor(() => assert.deepEqual(outputs, [undefined]), { timeout: 3000 })
  assert.ok(isExecuting(child), 'the fixture ignores TERM before escalation')
  await vi.waitFor(() => assert.equal(isExecuting(child), false), { timeout: ESCALATION_WINDOW_MS })
  assert.ok(notifications.every(message => !message.includes('could not be proven')))
})

test('a verified descendant witness reclaims the group after its leader exits', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('footer-desc-')
  const leaderMarker = join(dir, 'leader.pid')
  const descendantMarker = join(dir, 'descendant.pid')
  const outputs: (string[] | undefined)[] = []
  const notifications: string[] = []
  const runner = new FooterCommandRunner({
    config: { ...CONFIG, refreshIntervalMs: 60000,
      command: `${resistantCommand(descendantMarker)} </dev/null >/dev/null 2>&1 & echo $$ > "${leaderMarker}"; wait` },
    snapshot: () => emptyStatusSnapshot(), width: () => 100, height: () => 30,
    onOutput: rows => outputs.push(rows), onNotifyOnce: message => notifications.push(message),
    signal: new AbortController().signal,
  })
  life.defer(() => runner.dispose())
  runner.requestRefresh()
  const leader = await captureFixture(life, leaderMarker)
  const child = await captureFixture(life, descendantMarker, leader.pid)
  await vi.waitFor(() => assert.deepEqual(outputs, [undefined]), { timeout: 3000 })
  await vi.waitFor(() => assert.equal(isExecuting(leader), false), { timeout: ESCALATION_WINDOW_MS })
  assert.ok(isExecuting(child), 'the resistant descendant outlives its leader before escalation')
  await vi.waitFor(() => assert.equal(isExecuting(child), false), { timeout: ESCALATION_WINDOW_MS })
  assert.ok(notifications.every(message => !message.includes('could not be proven')))
})

for (const [reason, recheck] of [
  ['reused group identity', (pid: number): KernelObservation => leaderObservation(pid, 'theirs')],
  ['different parent with the same start time', (pid: number): KernelObservation => leaderObservation(pid, 'ours', process.pid + 1)],
  ['missing readable identity', (): KernelObservation => ({ kind: 'unknown', code: 'READ_FAILED' })],
] as const) {
  test(`escalation refuses a ${reason} and reports the still-running group`, async (t) => {
    const life = testLifecycle({ after: t.onTestFinished })
    const marker = join(life.tempDir('footer-unproven-'), 'leader.pid')
    const notifications: string[] = []
    const outputs: (string[] | undefined)[] = []
    const identity = scriptedIdentity((pid, call) => call === 0 ? leaderObservation(pid, 'ours') : recheck(pid))
    const runner = new FooterCommandRunner({
      config: { ...CONFIG, refreshIntervalMs: 60000, command: `exec ${resistantCommand(marker)}` },
      snapshot: () => emptyStatusSnapshot(), width: () => 100, height: () => 30,
      kernelIdentity: identity, onOutput: rows => outputs.push(rows),
      onNotifyOnce: message => notifications.push(message), signal: new AbortController().signal,
    })
    life.defer(() => runner.dispose())
    runner.requestRefresh()
    const child = await captureFixture(life, marker)
    await vi.waitFor(() => assert.deepEqual(outputs, [undefined]), { timeout: 3000 })
    await vi.waitFor(() => assert.ok(notifications.some(message => message.includes('could not be proven'))), { timeout: ESCALATION_WINDOW_MS })
    assert.ok(isExecuting(child), 'the exact recorded fixture must remain alive after refusal')
  })
}

test('malicious escapes are sanitized before the sink', async () => {
  const rows = await runOnce(CONFIG, 'process.stdout.write("\\x1b[31mred\\x1b[0m\\x1b[2Jclear\\n")')
  assert.deepEqual(rows, ['\x1b[31mred\x1b[0mclear'])
})

test('refresh requests coalesce and the idle command periodically reads the newest input', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  let width = 100
  const sampledWidths: number[] = []
  const outputs: (string[] | undefined)[] = []
  let resolveOutput: (() => void) | undefined
  const nextOutput = () => new Promise<void>(resolve => { resolveOutput = resolve })
  const runner = new FooterCommandRunner({
    config: { ...CONFIG, command: 'node -e "const input=JSON.parse(require(\'fs\').readFileSync(0,\'utf8\')); console.log(input.surface.width)"' },
    snapshot: () => { sampledWidths.push(width); return emptyStatusSnapshot() },
    width: () => width,
    height: () => 30,
    onOutput: rows => { outputs.push(rows); resolveOutput?.() },
    signal: new AbortController().signal,
  })
  try {
    const first = nextOutput()
    runner.requestRefresh()
    width = 120
    runner.requestRefresh()
    width = 140
    runner.requestRefresh()
    await first
    assert.deepEqual(outputs, [['100']])
    vi.advanceTimersByTime(999)
    assert.deepEqual(sampledWidths, [100], 'no early refresh')
    const second = nextOutput()
    vi.advanceTimersByTime(1)
    await second
    assert.deepEqual(outputs, [['100'], ['140']])
    assert.deepEqual(sampledWidths, [100, 140], 'exactly one coalesced refresh')
    width = 160
    const third = nextOutput()
    vi.advanceTimersByTime(1000)
    await third
    assert.deepEqual(outputs, [['100'], ['140'], ['160']], 'periodic refresh needs no new request')
  } finally {
    runner.dispose()
    vi.useRealTimers()
  }
})

test('a successful refresh clears failure notification suppression without changing config', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  let healthy = false
  let notifyCount = 0
  let resolveOutput: ((value: string[] | undefined) => void) | undefined
  const nextOutput = () => new Promise<string[] | undefined>(resolve => { resolveOutput = resolve })
  const runner = new FooterCommandRunner({
    config: { ...CONFIG, command: 'node -e "const input=JSON.parse(require(\'fs\').readFileSync(0,\'utf8\')); if(input.surface.width===100) process.exit(1); console.log(\'ok\')"' },
    snapshot: () => emptyStatusSnapshot(), width: () => healthy ? 120 : 100, height: () => 30,
    onOutput: rows => resolveOutput?.(rows), onNotifyOnce: () => { notifyCount += 1 },
    signal: new AbortController().signal,
  })
  try {
    const first = nextOutput()
    runner.requestRefresh()
    assert.equal(await first, undefined)
    assert.equal(notifyCount, 1)
    const refresh = () => {
      const result = nextOutput()
      vi.advanceTimersByTime(1000)
      return result
    }
    assert.equal(await refresh(), undefined)
    assert.equal(notifyCount, 1)
    healthy = true
    assert.deepEqual(await refresh(), ['ok'])
    assert.equal(notifyCount, 1)
    healthy = false
    assert.equal(await refresh(), undefined)
    assert.equal(notifyCount, 2)
  } finally {
    runner.dispose()
    vi.useRealTimers()
  }
})

test('the app renders the command surface; the Host instruction replaces its last row', async () => {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.setFooterCommandRows(['\x1b[31mred\x1b[0m line'])
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('red line'), `the command surface must render:\n${view}`)
  // With an EMPTY editor, the Ctrl+D exit hint (Host-owned) replaces the
  // command surface's last visible row — the command can never hide it and
  // the Footer height stays unchanged.
  vt.sendInput('\x04')
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('Press Ctrl+D again'), `the Host instruction must survive the command surface:\n${view}`)
  assert.ok(!view.includes('red line'), `the covered command row must not be painted:\n${view}`)
  // Clearing the command surface restores the native composer; clear the
  // exit confirmation first so the native rows are not covered by the hint.
  app.clearExitConfirmation()
  app.setFooterCommandRows(undefined)
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('t0/s0'), `the native surface must return:\n${view}`)
  app.stop()
})

test('command rows are width-truncated ANSI-safely before the sink', async () => {
  const { visibleWidth } = await import('@xmoon76/pi-tui')
  // A generous timeout: the test proves OUTPUT semantics (truncation),
  // never the timeout behavior — under the packed parallel suite a spawn
  // can exceed the 300ms production default (the maxRows-test pattern).
  const rows = await runOnce({ ...CONFIG, maxRows: 1, timeoutMs: 1000 }, 'process.stdout.write("x".repeat(500) + "\\n")')
  assert.ok(rows !== undefined)
  // The runner's width is 100: the row must be truncated to 100 VISIBLE
  // cells (the JS length includes the ANSI resets).
  assert.ok(visibleWidth(rows[0]!) <= 100, `the row must be width-truncated: ${visibleWidth(rows[0]!)}`)
  assert.ok(rows[0]!.includes('…'), 'the truncation must carry the ellipsis')
})

test('a byte-budget slice never emits U+FFFD replacement characters', async () => {
  // A huge width so the width truncation cannot hide the byte-cap issue:
  // 6000 CJK chars = 18000 UTF-8 bytes; the cap cuts mid-stream. The
  // StringDecoder must never emit a replacement char. Generous timeout —
  // the test proves byte semantics, never the timeout behavior.
  const rows = await new Promise<string[] | undefined>((resolve) => {
    const runner = new FooterCommandRunner({
      config: { ...CONFIG, timeoutMs: 1000, command: 'node -e "process.stdout.write(\'\\u4f60\'.repeat(6000) + \'\\n\')"' },
      snapshot: () => emptyStatusSnapshot(),
      width: () => 20000,
      height: () => 30,
      onOutput: (out) => {
        runner.dispose()
        resolve(out)
      },
      signal: new AbortController().signal,
    })
    runner.requestRefresh()
  })
  assert.ok(rows !== undefined)
  assert.ok(!rows[0]!.includes('\uFFFD'), 'a split multibyte sequence must never emit U+FFFD')
  assert.deepEqual(rows, ['你'.repeat(Math.floor((16 * 1024) / 3))], 'the consumed-byte cap cuts only the incomplete final code point')
})

test('separate stdout writes preserve the complete multibyte character', async () => {
  // The child writes the first byte of a CJK char, pauses, then the rest —
  // separate writes (the OS may coalesce reads). The width is huge so the width truncation
  // cannot hide the byte-cap behavior. Generous timeout — byte semantics,
  // never the timeout behavior.
  const rows = await new Promise<string[] | undefined>((resolve) => {
    const runner = new FooterCommandRunner({
      config: { ...CONFIG, timeoutMs: 1000, command: 'node -e "process.stdout.write(Buffer.from([0xe4])); setTimeout(() => { process.stdout.write(Buffer.from([0xbd, 0xa0])); process.stdout.write(\'\\n\') }, 50)"' },
      snapshot: () => emptyStatusSnapshot(),
      width: () => 20000,
      height: () => 30,
      onOutput: (out) => {
        runner.dispose()
        resolve(out)
      },
      signal: new AbortController().signal,
    })
    runner.requestRefresh()
  })
  assert.ok(rows !== undefined)
  assert.ok(!rows[0]!.includes('\uFFFD'), 'a split multibyte sequence must never emit U+FFFD')
  assert.deepEqual(rows, ['你'], 'the complete multibyte text must survive')
})

test('a retired child completing successfully cannot commit its old output', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('footer-retired-result-')
  const ready = join(dir, 'ready.pid')
  const terminated = join(dir, 'terminated')
  const script = `const fs=require('fs'); process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(terminated)}, 'term'); process.stdout.write('old', () => process.exit(0)) }); fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid)); setInterval(() => {}, 1000)`
  const outputs: (string[] | undefined)[] = []
  const runner = new FooterCommandRunner({
    config: { ...CONFIG, refreshIntervalMs: 60000, command: `exec node -e ${JSON.stringify(script)}` },
    snapshot: () => emptyStatusSnapshot(), width: () => 100, height: () => 30,
    onOutput: rows => outputs.push(rows), signal: new AbortController().signal,
  })
  life.defer(() => runner.dispose())
  runner.requestRefresh()
  const old = await captureFixture(life, ready)
  assert.deepEqual(outputs, [])
  runner.setConfig({ ...CONFIG, refreshIntervalMs: 60000, command: 'printf new' })
  await vi.waitFor(() => assert.equal(readFileSync(terminated, 'utf8'), 'term'), { timeout: 3000 })
  await vi.waitFor(() => assert.equal(isExecuting(old), false), { timeout: ESCALATION_WINDOW_MS })
  await vi.waitFor(() => assert.deepEqual(outputs, [undefined, ['new']]), { timeout: 3000 })
})

test('a retired child timeout cannot terminate its replacement', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const marker = join(life.tempDir('footer-stale-'), 'old.pid')
  const outputs: (string[] | undefined)[] = []
  const runner = new FooterCommandRunner({
    config: { ...CONFIG, timeoutMs: 500, refreshIntervalMs: 60000, command: `exec ${resistantCommand(marker)}` },
    snapshot: () => emptyStatusSnapshot(), width: () => 100, height: () => 30,
    onOutput: rows => outputs.push(rows), signal: new AbortController().signal,
  })
  life.defer(() => runner.dispose())
  runner.requestRefresh()
  const old = await captureFixture(life, marker)
  assert.deepEqual(outputs, [], 'the retired child timeout has not yet fired')
  runner.setConfig({ ...CONFIG, refreshIntervalMs: 60000,
    // reason: the real replacement child must still be executing when the retired 500ms timeout fires.
    command: 'node -e "setTimeout(() => process.stdout.write(\'new\\n\'), 600)"' })
  assert.deepEqual(outputs, [undefined])
  assert.ok(isExecuting(old), 'the old TERM-resistant birth remains alive at replacement')
  await vi.waitFor(() => assert.deepEqual(outputs, [undefined, ['new']]), { timeout: 3000 })
  await vi.waitFor(() => assert.equal(isExecuting(old), false), { timeout: ESCALATION_WINDOW_MS })
})

test('config replacement clears the previous cadence and arms the new command immediately', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const outputs: (string[] | undefined)[] = []
  let starts = 0
  let notifications = 0
  let resolveOutput: (() => void) | undefined
  const nextOutput = () => new Promise<void>(resolve => { resolveOutput = resolve })
  const runner = new FooterCommandRunner({
    config: { ...CONFIG, refreshIntervalMs: 60000, command: 'printf old' },
    snapshot: () => { starts += 1; return emptyStatusSnapshot() },
    width: () => 100,
    height: () => 30,
    onOutput: rows => { outputs.push(rows); if (rows !== undefined) resolveOutput?.() },
    onNotifyOnce: () => { notifications += 1 },
    signal: new AbortController().signal,
  })
  try {
    const first = nextOutput()
    runner.requestRefresh()
    runner.requestRefresh()
    await first
    vi.advanceTimersByTime(59000)
    const second = nextOutput()
    runner.setConfig({ ...CONFIG, refreshIntervalMs: 2000, command: 'printf new' })
    assert.deepEqual(outputs, [['old'], undefined], 'old committed output clears synchronously')
    await second
    assert.equal(notifications, 0, 'config replacement is not a command failure')
    assert.deepEqual(outputs, [['old'], undefined, ['new']])
    assert.equal(starts, 2)
    vi.advanceTimersByTime(1000)
    assert.equal(starts, 2, 'the retired 60s timer cannot spawn the current command early')
    const third = nextOutput()
    vi.advanceTimersByTime(1000)
    await third
    assert.deepEqual(outputs, [['old'], undefined, ['new'], ['new']])
    assert.equal(starts, 3)
  } finally {
    runner.dispose()
    vi.useRealTimers()
  }
})

test('an already-aborted signal never spawns a child', () => {
  const signal = new AbortController()
  signal.abort()
  let outputs = 0
  let starts = 0
  const runner = new FooterCommandRunner({
    config: CONFIG,
    snapshot: () => { starts += 1; return emptyStatusSnapshot() },
    width: () => 100,
    height: () => 30,
    onOutput: () => { outputs += 1 },
    signal: signal.signal,
  })
  runner.requestRefresh()
  runner.requestRefresh()
  assert.equal(starts, 0, 'an aborted runner never reads spawn input')
  assert.equal(outputs, 0, 'an aborted runner must never spawn')
  runner.dispose()
})

test('a child writing LOTS of stderr completes (the pipe is drained, never misjudged as a timeout)', async () => {
  const rows = await runOnce(
    { ...CONFIG, timeoutMs: 1000 },
    'for (let i = 0; i < 400; i++) process.stderr.write("s".repeat(4096)); process.stdout.write("ok\\n")',
  )
  assert.deepEqual(rows, ['ok'], `the child must not block on a full stderr pipe:\n${JSON.stringify(rows)}`)
})

test('dispose REMOVES the abort listener (a process-wide signal must not retain disposed runners)', () => {
  // The review's P2: command-mode toggling disposes a runner per arm; if
  // dispose() kept the abort listener, the long-lived process signal
  // would retain every disposed runner until the process aborts.
  const controller = new AbortController()
  const runner = new FooterCommandRunner({
    config: CONFIG,
    snapshot: () => emptyStatusSnapshot(),
    width: () => 100,
    height: () => 30,
    onOutput: () => {},
    signal: controller.signal,
  })
  const listenersBefore = getEventListeners(controller.signal, 'abort').length
  assert.equal(listenersBefore, 1, 'the runner must hold exactly one abort listener while live')
  runner.dispose()
  const listenersAfter = getEventListeners(controller.signal, 'abort').length
  assert.equal(listenersAfter, 0, 'dispose must release the abort listener')
  // An abort after dispose is a harmless no-op (idempotent dispose).
  controller.abort()
})
