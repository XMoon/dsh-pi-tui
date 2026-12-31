/**
 * M6-2A daemon Coordinator: the pure helpers (envelope encode, child
 * environment, installed Client entry resolution) and the single child
 * lifecycle, exercised with an injected fake spawn.
 *
 * Evidence level: structural (L2/L3). It proves the Coordinator's contract, NOT
 * a real spawned Client process — that is the packed split smoke.
 * @module @xmoon76/dsh-pi-tui/m6-2a-daemon-launcher.test
 */

import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { EventEmitter } from 'node:events'
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AcpStdioRunner,
  DaemonControlRunner,
  DaemonCoordinator,
  apply,
  buildAcpStdioEnvironment,
  encodeLaunchEnvelope,
  buildChildEnvironment,
  resolveAcpStdioEntry,
  resolveClientEntry,
  writeQualificationDump,
  createLoaderDumpScheduler,
} from '../../src/app/remote-process/daemon-launcher.ts'
import { ensureInstalledProfileScopeDirectory, inspectProfileScope } from '../../src/app/remote-process/local-scope.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import {
  PROGRAM_RESUME_HANDOFF_ENV,
  PROGRAM_RESUME_HANDOFF_V2_ENV,
  PROGRAM_RESUME_TOKEN_ENV,
} from '../../src/client/program-resume/handoff.ts'
import {
  MANAGED_FAST_RETRY_HINT,
  managedOverlayFilename,
  serializeCanonicalManagedOverlay,
} from '../../src/client/supervisor-overlay/index.ts'


const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** Force `process.platform` for the duration of an async test (the launcher
 *  chooses its direct-child stop semantics from the live platform). */
async function withPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return await fn()
  } finally {
    Object.defineProperty(process, 'platform', descriptor)
  }
}

const silentDiag = {
  debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {},
} as unknown as Diag

const PROFILE = { name: 'pi-tui', dir: '/home/.dsh/profiles/pi-tui', home: '/home/.dsh', installAnchor: '/x/@deepseek-ai/dsh/package.json', cwd: '/work', overlayPaths: [] }

// ── pure helpers ─────────────────────────────────────────────────────────

test('encodes only the present public launch fields', () => {
  assert.deepEqual(JSON.parse(encodeLaunchEnvelope({ kind: 'client' })), { version: 1 })
  assert.deepEqual(
    JSON.parse(encodeLaunchEnvelope({ kind: 'client', sessionLaunch: { kind: 'continue' }, presetId: 'std' })),
    { version: 1, sessionLaunch: { kind: 'continue' }, presetId: 'std' },
  )
})

test('buildChildEnvironment strips SPLIT_PROCESS_* and role markers, sets the four facts', () => {
  const source: NodeJS.ProcessEnv = {
    SPLIT_PROCESS_CLIENT_RECORD_FILE: '/tmp/x',
    SPLIT_PROCESS_CLIENT_MODE: 'qualification',
    DSH_PI_TUI_ROLE: 'host',
    DSH_PI_TUI_HOST_ENTRY: '/x/local-host.mjs',
    DSH_PI_TUI_BACKEND: 'daemon',
    DSH_PI_TUI_PRESET: 'keep-me',
    PATH: '/usr/bin',
  }
  const env = buildChildEnvironment(PROFILE, 'ENVELOPE', source)
  assert.equal(env.SPLIT_PROCESS_CLIENT_RECORD_FILE, undefined, 'no record file is injected')
  assert.equal(env.DSH_PI_TUI_ROLE, undefined)
  assert.equal(env.DSH_PI_TUI_HOST_ENTRY, undefined)
  assert.equal(env.DSH_PI_TUI_BACKEND, undefined, 'the one-shot selector is not propagated')
  assert.equal(env.SPLIT_PROCESS_DSH_ANCHOR, PROFILE.installAnchor)
  assert.equal(env.SPLIT_PROCESS_PROFILE, 'pi-tui')
  assert.equal(env.SPLIT_PROCESS_CLIENT_MODE, 'surface')
  assert.equal(env.SPLIT_PROCESS_CLIENT_LAUNCH_V1, 'ENVELOPE')
  assert.equal(env.PATH, '/usr/bin', 'the ordinary environment is preserved')
  assert.equal(env.DSH_PI_TUI_PRESET, 'keep-me', 'the preset env is preserved')
})

test('the public child builder strips both OSC 7577 fields; ACP does too', () => {
  const source = {
    PATH: '/bin',
    [PROGRAM_RESUME_TOKEN_ENV]: 'inherited-token',
    [PROGRAM_RESUME_HANDOFF_ENV]: '{"stale":true}',
    [PROGRAM_RESUME_HANDOFF_V2_ENV]: '{"stale":true}',
  }
  const plain = buildChildEnvironment(PROFILE, 'ENVELOPE', source)
  assert.equal(plain[PROGRAM_RESUME_TOKEN_ENV], undefined)
  assert.equal(plain[PROGRAM_RESUME_HANDOFF_ENV], undefined)
  assert.equal(plain[PROGRAM_RESUME_HANDOFF_V2_ENV], undefined)
  assert.equal(source[PROGRAM_RESUME_TOKEN_ENV], 'inherited-token', 'the source environment is not mutated')

  const acp = buildAcpStdioEnvironment('/private/acp.sock', source)
  assert.equal(acp[PROGRAM_RESUME_TOKEN_ENV], undefined)
  assert.equal(acp[PROGRAM_RESUME_HANDOFF_ENV], undefined)
  assert.equal(acp[PROGRAM_RESUME_HANDOFF_V2_ENV], undefined)
})

test('resolveClientEntry keeps the named dist entry for legal shared-store and symlinked layouts', (t: TestContext) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = realpathSync(life.tempDir('m62a-pkg-'))
  mkdirSync(join(root, 'dist'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@xmoon76/dsh-pi-tui', version: '0.5.4' }))
  const entry = join(root, 'dist', 'local-client.mjs')
  writeFileSync(entry, 'export {}\n')
  assert.equal(resolveClientEntry(root), entry)
  assert.throws(() => resolveClientEntry(join(root, 'nope')), /missing/u)

  // A symlinked entry file inside this package keeps the NAMED entry path so the
  // spawned Client can locate this package root from its invoked path.
  const shared = join(root, 'dist', 'shared-client.mjs')
  writeFileSync(shared, 'export {}\n')
  unlinkSync(entry)
  symlinkSync(shared, entry)
  assert.equal(resolveClientEntry(root), entry)

  // A shared build directory outside the package is a legal installed layout:
  // the named entry under <root>/dist still resolves <root>/package.json.
  const externalRoot = realpathSync(life.tempDir('m62a-external-root-'))
  writeFileSync(join(externalRoot, 'package.json'), JSON.stringify({ name: '@xmoon76/dsh-pi-tui', version: '0.5.4' }))
  const externalDist = realpathSync(life.tempDir('m62a-shared-dist-'))
  writeFileSync(join(externalDist, 'local-client.mjs'), 'export {}\n')
  symlinkSync(externalDist, join(externalRoot, 'dist'))
  assert.equal(resolveClientEntry(externalRoot), join(externalRoot, 'dist', 'local-client.mjs'))

  // A directory that merely carries the entry NAME is not a regular file.
  const directory = life.tempDir('m62a-dir-')
  mkdirSync(join(directory, 'dist', 'local-client.mjs'), { recursive: true })
  assert.throws(() => resolveClientEntry(directory), /regular file/u)
})

test('resolveAcpStdioEntry resolves only the installed internal acp-stdio artifact', (t: TestContext) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = realpathSync(life.tempDir('m62a-acp-pkg-'))
  mkdirSync(join(root, 'dist'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@xmoon76/dsh-pi-tui', version: '0.5.8' }))
  assert.throws(() => resolveAcpStdioEntry(root), /ACP stdio entry .* missing/u)
  const entry = join(root, 'dist', 'acp-stdio.mjs')
  writeFileSync(entry, 'export {}\n')
  assert.equal(resolveAcpStdioEntry(root), entry)
  unlinkSync(entry)
  mkdirSync(entry)
  assert.throws(() => resolveAcpStdioEntry(root), /regular file/u)
})

test('buildAcpStdioEnvironment strips every internal role fact and overwrites the socket target', () => {
  const source: NodeJS.ProcessEnv = {
    SPLIT_PROCESS_CLIENT_LAUNCH_V1: 'ENVELOPE',
    SPLIT_PROCESS_DSH_ANCHOR: '/x/@deepseek-ai/dsh/package.json',
    SPLIT_PROCESS_PROFILE: 'pi-tui',
    DSH_PI_TUI_ROLE: 'host',
    DSH_PI_TUI_HOST_ENTRY: '/x/local-host.mjs',
    DSH_PI_TUI_BACKEND: 'daemon',
    DSH_PI_TUI_ACP_STDIO_SOCKET_V1: '/foreign/acp.sock',
    split_process_client_launch_v1: 'ENVELOPE',
    dsh_pi_tui_role: 'host',
    dsh_pi_tui_acp_stdio_socket_v1: '/stale/lowercase.sock',
    DSH_PI_TUI_PRESET: 'keep-me',
    PATH: '/usr/bin',
  }
  const env = buildAcpStdioEnvironment('/profile/run/acp.sock', source)
  assert.equal(env.SPLIT_PROCESS_CLIENT_LAUNCH_V1, undefined)
  assert.equal(env.SPLIT_PROCESS_DSH_ANCHOR, undefined)
  assert.equal(env.SPLIT_PROCESS_PROFILE, undefined)
  assert.equal(env.DSH_PI_TUI_ROLE, undefined)
  assert.equal(env.DSH_PI_TUI_HOST_ENTRY, undefined)
  assert.equal(env.DSH_PI_TUI_BACKEND, undefined)
  assert.equal(env.DSH_PI_TUI_PRESET, 'keep-me', 'ordinary ambient environment is preserved')
  assert.equal(env.DSH_PI_TUI_ACP_STDIO_SOCKET_V1, '/profile/run/acp.sock', 'the Parent-supplied target wins')
  assert.equal(env.dsh_pi_tui_acp_stdio_socket_v1, undefined, 'a lowercase target variant must not survive the copy')
  assert.equal(env.split_process_client_launch_v1, undefined, 'the SPLIT_PROCESS_ prefix is stripped case-insensitively')
  assert.equal(env.dsh_pi_tui_role, undefined, 'internal role facts are stripped case-insensitively')
  assert.deepEqual(
    Object.keys(env).filter(key => key.toLowerCase() === 'dsh_pi_tui_acp_stdio_socket_v1'),
    ['DSH_PI_TUI_ACP_STDIO_SOCKET_V1'],
    'exactly one canonical target key remains',
  )
  assert.equal(env.PATH, '/usr/bin')
})

// ── the single child lifecycle ───────────────────────────────────────────

class FakeChild extends EventEmitter {
  /** A successful spawn has a pid; an asynchronous spawn failure has none. */
  pid: number | undefined = 1234
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  readonly kills: (NodeJS.Signals | undefined)[] = []
  autoExitSignal: NodeJS.Signals | undefined
  /** Windows `kill()` carries no signal: the OS forcibly terminates. */
  autoExitForced = false
  /** A refused OS kill: emits `error`, never `exit`, and leaves the child live. */
  killError = false
  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal)
    if (this.killError) {
      setImmediate(() => this.emit('error', Object.assign(new Error('kill failed'), { code: 'EACCES' })))
      return false
    }
    const forced = signal === undefined
    const signalExit = this.autoExitSignal !== undefined && this.autoExitSignal === signal
    if (((forced && this.autoExitForced) || signalExit)
      && this.exitCode === null && this.signalCode === null) {
      this.exitCode = signal === 'SIGKILL' || forced ? 1 : 0
      setImmediate(() => this.emit('exit', this.exitCode, null))
    }
    return true
  }
  finish(code: number): void { this.exitCode = code; this.emit('exit', code, null) }
  finishSignal(signal: NodeJS.Signals): void { this.signalCode = signal; this.emit('exit', null, signal) }
}

function fakeSpawn(withPid = true): { spawnImpl: typeof import('node:child_process').spawn; children: FakeChild[] } {
  const children: FakeChild[] = []
  const spawnImpl = (() => {
    const child = new FakeChild()
    if (!withPid) child.pid = undefined
    children.push(child)
    return child
  }) as unknown as typeof import('node:child_process').spawn
  return { spawnImpl, children }
}

function coordinator(children: FakeChild[], exitCodes: number[], spawnImpl?: typeof import('node:child_process').spawn, extra: Record<string, unknown> = {}): DaemonCoordinator {
  return new DaemonCoordinator({
    spawnImpl: spawnImpl ?? fakeSpawn().spawnImpl,
    entry: '/x/pkg/dist/local-client.mjs',
    // The production child env derivation, not a hand-written shape: the
    // Coordinator's fatal hint reads the Profile from this SAME controlled env.
    env: buildChildEnvironment(PROFILE, 'ENVELOPE'),
    appExit: code => { exitCodes.push(code) },
    diag: silentDiag,
    ...extra,
  })
}

test('start spawns exactly one child and a zero exit requests exit 0 once', () => {
  const { spawnImpl, children } = fakeSpawn()
  const exitCodes: number[] = []
  const c = coordinator(children, exitCodes, spawnImpl)
  c.start()
  c.start()
  assert.equal(children.length, 1, 'a second start never spawns again')
  assert.equal(c.spawnCount, 1)
  children[0].finish(0)
  children[0].finish(0)
  assert.deepEqual(exitCodes, [0], 'the exit is settled exactly once')
})

test('a signalled child maps to 128+signal', () => {
  const { spawnImpl, children } = fakeSpawn()
  const exitCodes: number[] = []
  const c = coordinator(children, exitCodes, spawnImpl)
  c.start()
  children[0].finishSignal('SIGSEGV')
  assert.deepEqual(exitCodes, [128 + 11])
})

test('a nonzero child exit maps to that code', () => {
  const { spawnImpl, children } = fakeSpawn()
  const exitCodes: number[] = []
  const c = coordinator(children, exitCodes, spawnImpl)
  c.start()
  children[0].finish(3)
  assert.deepEqual(exitCodes, [3])
})

test('a child that wrote its own fatal diagnostic settles exit 1 once without a guessed second reason', () => {
  const { spawnImpl, children } = fakeSpawn()
  const exitCodes: number[] = []
  const fatalLines: string[] = []
  const c = coordinator(children, exitCodes, spawnImpl, { reportFatal: (line: string) => { fatalLines.push(line) } })
  c.start()
  // The real Client already wrote its private diagnostics file and printed its
  // one terminal line; the parent only maps the real exit code.
  children[0].finish(1)
  assert.deepEqual(exitCodes, [1], 'the one-shot appExit settles exactly once')
  assert.equal(fatalLines.length, 0, 'the parent must not invent a second reason from exit 1')
})

test('a spawn throw fails closed with exit 1 and one sanitized fatal line', () => {
  const exitCodes: number[] = []
  const fatalLines: string[] = []
  const spawnError = Object.assign(new Error('spawn failed at /home/secret/dsh/lib/bin.js for http://10.0.0.1/x'), { code: 'ENOENT' })
  const spawnImpl = (() => { throw spawnError }) as unknown as typeof import('node:child_process').spawn
  const env = buildChildEnvironment({ ...PROFILE, name: 'tui-custom' }, 'ENVELOPE')
  const c = new DaemonCoordinator({ spawnImpl, entry: '/x/pkg/dist/local-client.mjs', env, appExit: code => { exitCodes.push(code) }, diag: silentDiag, reportFatal: line => { fatalLines.push(line) } })
  c.start()
  assert.deepEqual(exitCodes, [1])
  assert.equal(fatalLines.length, 1, 'exactly one fatal line')
  // R2-01: a safe errno name is allowed; the raw message/path/url is NOT.
  assert.match(fatalLines[0], /could not start the daemon Client process \(ENOENT\)/u)
  assert.match(fatalLines[0], /dsh --profile tui-custom$/u, 'the copy-paste hint must name the real Profile')
  assert.doesNotMatch(fatalLines[0], /--profile pi-tui/u, 'must not fabricate the default Profile')
  assert.ok(!fatalLines[0].includes('/home/secret') && !fatalLines[0].includes('10.0.0.1'), 'no path or URL leaks')
})

test('a spawn throw shell-quotes a Profile name with a single quote', () => {
  const exitCodes: number[] = []
  const fatalLines: string[] = []
  const spawnImpl = (() => { throw Object.assign(new Error('boom'), { code: 'EACCES' }) }) as unknown as typeof import('node:child_process').spawn
  const env = buildChildEnvironment({ ...PROFILE, name: "team's tui" }, 'ENVELOPE')
  const c = new DaemonCoordinator({ spawnImpl, entry: '/x/pkg/dist/local-client.mjs', env, appExit: code => { exitCodes.push(code) }, diag: silentDiag, reportFatal: line => { fatalLines.push(line) } })
  c.start()
  assert.deepEqual(exitCodes, [1])
  assert.equal(fatalLines.length, 1)
  assert.ok(fatalLines[0].includes("--profile 'team'\\''s tui'"), `the Profile must be one shell-safe argument: ${fatalLines[0]}`)
})

test('dispose before start cancels the spawn', () => {
  const { spawnImpl, children } = fakeSpawn()
  const exitCodes: number[] = []
  const c = coordinator(children, exitCodes, spawnImpl)
  c.dispose()
  c.start()
  assert.equal(children.length, 0, 'a disposed coordinator never spawns')
  assert.deepEqual(exitCodes, [])
})

test('dispose does NOT resolve until the child has actually exited', async () => {
  const { spawnImpl, children } = fakeSpawn()
  const exitCodes: number[] = []
  const c = coordinator(children, exitCodes, spawnImpl, { shutdownBudgetMs: 3000 })
  c.start()
  let resolved = false
  let value: boolean | undefined
  const pending = c.dispose().then(v => { resolved = true; value = v; return v })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(resolved, false, 'dispose must stay pending while the child is still alive')
  children[0].finish(0)
  assert.equal(await pending, true)
  assert.equal(value, true)
})

test('Windows dispose forcibly terminates the direct child once and waits for its real exit', async () => {
  const { spawnImpl, children } = fakeSpawn()
  const c = coordinator(children, [], spawnImpl, { shutdownBudgetMs: 200 })
  c.start()
  children[0].autoExitForced = true
  const disposition = await withPlatform('win32', () => c.dispose())
  assert.equal(disposition, true)
  assert.deepEqual(children[0].kills, [undefined], 'the OS forced termination is requested exactly once; no POSIX SIGTERM/SIGKILL sequence')
})

test('an unresponsive Windows child is an abnormal result, never a graceful claim', async () => {
  const { spawnImpl, children } = fakeSpawn()
  const fatalLines: string[] = []
  const c = coordinator(children, [], spawnImpl, {
    shutdownBudgetMs: 60,
    reportFatal: (line: string) => { fatalLines.push(line) },
  })
  c.start()
  const disposition = await withPlatform('win32', () => c.dispose())
  assert.equal(disposition, false)
  assert.deepEqual(children[0].kills, [undefined], 'one forced termination request, no fabricated escalation')
  assert.equal(fatalLines.length, 1)
  assert.match(fatalLines[0], /forced process termination/u)
  assert.doesNotMatch(fatalLines[0], /SIGKILL|SIGTERM/u)
})

test('an asynchronous spawn error still takes the spawn-failure path', () => {
  const { spawnImpl, children } = fakeSpawn(false)
  const fatalLines: string[] = []
  const exitCodes: number[] = []
  const c = coordinator(children, exitCodes, spawnImpl, { reportFatal: (line: string) => { fatalLines.push(line) } })
  c.start()
  children[0].emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))
  assert.deepEqual(exitCodes, [1], 'a never-spawned child still requests the spawn-failure exit')
  assert.equal(fatalLines.length, 1)
  assert.match(fatalLines[0], /could not start the daemon Client process \(ENOENT\)/u)
  assert.match(fatalLines[0], /Host was not started/u)
})

test('a refused Windows kill is not mistaken for an actual exit', async () => {
  const { spawnImpl, children } = fakeSpawn()
  const fatalLines: string[] = []
  const exitCodes: number[] = []
  const c = coordinator(children, exitCodes, spawnImpl, {
    shutdownBudgetMs: 60,
    reportFatal: (line: string) => { fatalLines.push(line) },
  })
  c.start()
  children[0].killError = true
  const disposition = await withPlatform('win32', () => c.dispose())
  assert.equal(disposition, false, 'an error event is not the actual exit required by the shutdown budget')
  assert.deepEqual(children[0].kills, [undefined], 'one forced termination request')
  assert.ok(!fatalLines.some(line => /could not start|Host was not started/u.test(line)), 'a post-spawn kill error is not a spawn failure')
  assert.deepEqual(exitCodes, [], 'the supervisor is not asked to exit on a post-spawn cleanup error')
  assert.ok(fatalLines.some(line => /did not exit after forced process termination/u.test(line)), 'the abnormal result is reported')
})

test('a Windows spawn throw prints the public rerun command without a backend override', async () => {
  const spawnImpl = (() => { throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' }) }) as unknown as typeof import('node:child_process').spawn
  const fatalLines: string[] = []
  const c = coordinator([], [], spawnImpl, { reportFatal: (line: string) => { fatalLines.push(line) } })
  await withPlatform('win32', async () => { c.start() })
  assert.equal(fatalLines.length, 1)
  assert.match(fatalLines[0], /dsh --profile pi-tui/u)
  assert.doesNotMatch(fatalLines[0], /DSH_PI_TUI_BACKEND/u)
})

// ── R7-01: qualification dump file safety + lifecycle ────────────────────

test('writeQualificationDump refuses a relative path', () => {
  assert.throws(() => writeQualificationDump('relative/dump.json', 'x'), /absolute/u)
})

test('writeQualificationDump writes a fresh 0600 file into an owned private dir', (t: TestContext) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('m62a-dump-')
  const target = join(dir, 'dump.json')
  writeQualificationDump(target, '[{"id":"session"}]')
  assert.equal(readFileSync(target, 'utf8'), '[{"id":"session"}]')
  assert.equal(statSync(target).mode & 0o777, 0o600)
})

test('writeQualificationDump NEVER overwrites an existing file', (t: TestContext) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('m62a-dump-existing-')
  const target = join(dir, 'dump.json')
  writeFileSync(target, 'ORIGINAL', { mode: 0o600 })
  assert.throws(() => writeQualificationDump(target, 'OVERWRITE'), /already exists/u)
  assert.equal(readFileSync(target, 'utf8'), 'ORIGINAL', 'the existing file must be untouched')
})

test('writeQualificationDump refuses a symlink target (no follow)', (t: TestContext) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('m62a-dump-symlink-')
  const real = join(dir, 'real.json')
  writeFileSync(real, 'REAL', { mode: 0o600 })
  const link = join(dir, 'link.json')
  symlinkSync(real, link)
  assert.throws(() => writeQualificationDump(link, 'X'))
  assert.equal(readFileSync(real, 'utf8'), 'REAL', 'the symlink target must be untouched')
})

test('a disposed LoaderDumpScheduler never writes (timers cancelled)', async () => {
  const writes: string[] = []
  const scheduler = createLoaderDumpScheduler(() => 'PAYLOAD', text => { writes.push(text) })
  scheduler.schedule(20)
  scheduler.dispose()
  await sleep(60)
  assert.deepEqual(writes, [], 'dispose must cancel the scheduled write')
  scheduler.flush()
  assert.deepEqual(writes, [], 'flush after dispose must not write')
})

test('a live LoaderDumpScheduler writes exactly once', async () => {
  const writes: string[] = []
  const scheduler = createLoaderDumpScheduler(() => 'PAYLOAD', text => { writes.push(text) })
  scheduler.schedule(10)
  scheduler.schedule(10)
  await sleep(60)
  scheduler.flush()
  assert.deepEqual(writes, ['PAYLOAD'], 'only ONE dump is written')
})

// ── the management operation lifecycle ───────────────────────────────────

test('a management operation writes its output and requests appExit exactly once', async () => {
  const exitCodes: number[] = []
  const stdout: string[] = []
  const stderr: string[] = []
  let exited: (() => void) | undefined
  const settled = new Promise<void>(resolve => { exited = resolve })
  const timers = trackTimers()
  try {
    const runner = new DaemonControlRunner({
      run: async () => ({ code: 0, stdout: 'profile=pi-tui\n', stderr: 'note\n' }),
      appExit: code => { exitCodes.push(code); exited?.() },
      writeStdout: text => { stdout.push(text) },
      writeStderr: text => { stderr.push(text) },
    })
    runner.start()
    runner.start()
    await settled
    assert.equal(runner.runCount, 1, 'a second start never runs another operation')
    assert.deepEqual(stdout, ['profile=pi-tui\n'])
    assert.deepEqual(stderr, ['note\n'])
    assert.deepEqual(exitCodes, [0])
    assert.equal(await runner.dispose(), true)
    assert.equal(timers.live(), 0)
  } finally {
    timers.restore()
  }
})

test('an unexpected management throw is a sanitized non-zero failure', async () => {
  const exitCodes: number[] = []
  const stderr: string[] = []
  let exited: (() => void) | undefined
  const settled = new Promise<void>(resolve => { exited = resolve })
  const runner = new DaemonControlRunner({
    run: async () => { throw new Error('raw secret at /home/u/.dsh') },
    appExit: code => { exitCodes.push(code); exited?.() },
    writeStdout: () => {},
    writeStderr: text => { stderr.push(text) },
  })
  runner.start()
  await settled
  assert.deepEqual(exitCodes, [4])
  assert.match(stderr.join(''), /MANAGER_OR_OS_FAILURE/u)
  assert.doesNotMatch(stderr.join(''), /raw secret|\/home\/u/u)
})

test('an unexpected management throw preserves safe errno and cause tokens', async () => {
  const exitCodes: number[] = []
  const stderr: string[] = []
  let exited: (() => void) | undefined
  const settled = new Promise<void>(resolve => { exited = resolve })
  const runner = new DaemonControlRunner({
    run: async () => {
      throw Object.assign(new Error('raw secret at /home/u/.dsh'), {
        code: 'EACCES',
        cause: Object.assign(new Error('inner failure at /private/secret'), { code: 'ENOENT' }),
      })
    },
    appExit: code => { exitCodes.push(code); exited?.() },
    writeStdout: () => {},
    writeStderr: text => { stderr.push(text) },
  })
  runner.start()
  await settled
  assert.deepEqual(exitCodes, [4])
  assert.equal(
    stderr.join(''),
    'dsh-pi-tui daemon: MANAGER_OR_OS_FAILURE: an unexpected local management failure occurred (EACCES <- ENOENT)\n',
  )
  assert.doesNotMatch(stderr.join(''), /raw secret|inner failure|\/home\/u|\/private/u)
})

test('the web-control runner uses its fixed WEB prefix for an unexpected throw', async () => {
  const exitCodes: number[] = []
  const stderr: string[] = []
  let exited: (() => void) | undefined
  const settled = new Promise<void>(resolve => { exited = resolve })
  const runner = new DaemonControlRunner({
    run: async () => { throw new Error('raw secret at /home/u/.dsh') },
    appExit: code => { exitCodes.push(code); exited?.() },
    writeStdout: () => {},
    writeStderr: text => { stderr.push(text) },
    fallback: {
      code: 4,
      stdout: '',
      stderr: 'dsh-pi-tui web: WEB_CLI_UNAVAILABLE: an unexpected local web CLI failure occurred\n',
    },
  })
  runner.start()
  await settled
  assert.deepEqual(exitCodes, [4])
  assert.match(stderr.join(''), /^dsh-pi-tui web: WEB_CLI_UNAVAILABLE: /u)
  assert.doesNotMatch(stderr.join(''), /daemon:|raw secret|\/home\/u/u)
})

test('the acp-control runner uses its fixed ACP prefix for an unexpected throw', async () => {
  const exitCodes: number[] = []
  const stderr: string[] = []
  let exited: (() => void) | undefined
  const settled = new Promise<void>(resolve => { exited = resolve })
  const runner = new DaemonControlRunner({
    run: async () => { throw new Error('raw secret at /home/u/.dsh') },
    appExit: code => { exitCodes.push(code); exited?.() },
    writeStdout: () => {},
    writeStderr: text => { stderr.push(text) },
    fallback: {
      code: 4,
      stdout: '',
      stderr: 'dsh-pi-tui acp: ACP_CLI_UNAVAILABLE: an unexpected local ACP CLI failure occurred\n',
    },
  })
  runner.start()
  await settled
  assert.deepEqual(exitCodes, [4])
  assert.match(stderr.join(''), /^dsh-pi-tui acp: ACP_CLI_UNAVAILABLE: /u)
  assert.doesNotMatch(stderr.join(''), /daemon:|acp stdio:|WEB_|raw secret|\/home\/u/u)
  assert.equal(stderr.join(''), 'dsh-pi-tui acp: ACP_CLI_UNAVAILABLE: an unexpected local ACP CLI failure occurred\n')
})

// ── trusted-profile ACP stdio launch lifecycle ────────────────────────────

function acpRunner(
  children: FakeChild[],
  exits: number[],
  stderr: string[],
  preflight: () => Promise<import('../../src/app/remote-process/local-daemon-control.ts').AcpStdioTarget>,
  extra: Partial<ConstructorParameters<typeof AcpStdioRunner>[0]> = {},
): AcpStdioRunner {
  const { spawnImpl } = fakeSpawn()
  return new AcpStdioRunner({
    profileName: 'pi-tui',
    preflight: async () => preflight(),
    resolveEntry: () => '/x/pkg/dist/acp-stdio.mjs',
    spawnImpl: extra.spawnImpl ?? spawnImpl,
    appExit: code => { exits.push(code) },
    diag: silentDiag,
    writeStderr: line => { stderr.push(line) },
    ...extra,
  })
}

async function waitForCondition(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return
    await sleep(10)
  }
  throw new Error(`timed out waiting for ${label}`)
}

test('AcpStdioRunner spawns exactly one ACP Adapter only after the cold-ready gate', async () => {
  const { spawnImpl, children } = fakeSpawn()
  const exits: number[] = []
  const stderr: string[] = []
  let preflightCalls = 0
  const runner = acpRunner(children, exits, stderr, async () => {
    preflightCalls += 1
    return { kind: 'ready', socketPath: '/scope/acp.sock', instanceId: 'instance-1' }
  }, { spawnImpl })
  runner.prepare()
  await sleep(30)
  assert.equal(preflightCalls, 0, 'the read-only preflight must wait for the real cold-ready gate')
  runner.start()
  runner.start()
  await waitForCondition(() => children.length === 1, 'the ONE ACP Adapter child')
  assert.equal(preflightCalls, 1)
  assert.equal(children.length, 1, 'a second start never spawns a second Adapter')
  children[0].finish(0)
  assert.deepEqual(exits, [0], 'the child exit maps to one appExit')
})

test('AcpStdioRunner dispose before readiness aborts the preflight and never spawns', async () => {
  const { spawnImpl, children } = fakeSpawn()
  const exits: number[] = []
  const stderr: string[] = []
  let preflightCalls = 0
  const runner = acpRunner(children, exits, stderr, async () => {
    preflightCalls += 1
    return { kind: 'ready', socketPath: '/scope/acp.sock', instanceId: 'instance-1' }
  }, { spawnImpl })
  runner.prepare()
  assert.equal(await runner.dispose(), true)
  runner.start()
  await sleep(30)
  assert.equal(preflightCalls, 0, 'a disposed runner never starts the preflight')
  assert.equal(children.length, 0, 'a disposed runner never spawns')
  assert.deepEqual(exits, [])
})

test('AcpStdioRunner maps each read-only target rejection to a stderr-only exit 3', async () => {
  const cases = [
    ['host-unavailable', 'ACP_STDIO_HOST_NOT_READY'],
    ['acp-disabled', 'ACP_STDIO_LISTENER_DISABLED'],
    ['acp-unavailable', 'ACP_STDIO_LISTENER_UNAVAILABLE'],
  ] as const
  for (const [kind, code] of cases) {
    const { spawnImpl, children } = fakeSpawn()
    const exits: number[] = []
    const stderr: string[] = []
    const runner = acpRunner(children, exits, stderr, async () => ({ kind }), { spawnImpl })
    runner.prepare()
    runner.start()
    await waitForCondition(() => exits.length === 1, `${kind} result`)
    assert.deepEqual(exits, [3], `${kind} must exit 3`)
    assert.equal(children.length, 0, `${kind} must not spawn a child`)
    assert.equal(stderr.length, 1)
    assert.match(stderr[0], new RegExp(`^dsh-pi-tui acp stdio: ${code}`, 'u'))
    assert.ok(!stderr[0].includes('/scope'), 'no private path is printed')
  }
})

test('AcpStdioRunner maps an unexpected preflight throw to ACP_STDIO_STATUS_UNAVAILABLE', async () => {
  const { spawnImpl, children } = fakeSpawn()
  const exits: number[] = []
  const stderr: string[] = []
  const runner = acpRunner(children, exits, stderr, async () => { throw new Error('raw secret at /home/private') }, { spawnImpl })
  runner.prepare()
  runner.start()
  await waitForCondition(() => exits.length === 1, 'status-unavailable result')
  assert.deepEqual(exits, [3])
  assert.equal(children.length, 0)
  assert.match(stderr.join(''), /ACP_STDIO_STATUS_UNAVAILABLE/u)
  assert.doesNotMatch(stderr.join(''), /raw secret|\/home\/private/u)
})

test('AcpStdioRunner maps a missing installed Adapter entry to ACP_STDIO_ENTRY_MISSING exit 4', async () => {
  const { spawnImpl, children } = fakeSpawn()
  const exits: number[] = []
  const stderr: string[] = []
  const runner = acpRunner(children, exits, stderr, async () => ({ kind: 'ready', socketPath: '/scope/acp.sock', instanceId: 'i' }), {
    spawnImpl,
    resolveEntry: () => { throw new Error('missing at /private/package/dist/acp-stdio.mjs') },
  })
  runner.prepare()
  runner.start()
  await waitForCondition(() => exits.length === 1, 'missing entry result')
  assert.deepEqual(exits, [4])
  assert.equal(children.length, 0)
  assert.match(stderr.join(''), /ACP_STDIO_ENTRY_MISSING/u)
  assert.doesNotMatch(stderr.join(''), /private\/package/u)
})

test('AcpStdioRunner maps a spawn throw to ACP_STDIO_SPAWN_FAILED exit 4', async () => {
  const exits: number[] = []
  const stderr: string[] = []
  const spawnImpl = (() => { throw Object.assign(new Error('spawn at /private/bin'), { code: 'ENOENT' }) }) as unknown as typeof import('node:child_process').spawn
  const runner = acpRunner([], exits, stderr, async () => ({ kind: 'ready', socketPath: '/scope/acp.sock', instanceId: 'i' }), { spawnImpl })
  runner.prepare()
  runner.start()
  await waitForCondition(() => exits.length === 1, 'spawn failure result')
  assert.deepEqual(exits, [4])
  assert.match(stderr.join(''), /ACP_STDIO_SPAWN_FAILED/u)
  assert.doesNotMatch(stderr.join(''), /private\/bin|spawn at/u)
})

test('AcpStdioRunner disposal after a live child uses the ONE coordinator stop owner', async () => {
  const { spawnImpl, children } = fakeSpawn()
  const exits: number[] = []
  const stderr: string[] = []
  const runner = acpRunner(children, exits, stderr, async () => ({ kind: 'ready', socketPath: '/scope/acp.sock', instanceId: 'i' }), { spawnImpl })
  runner.prepare()
  runner.start()
  await waitForCondition(() => children.length === 1, 'the live ACP child')
  children[0].autoExitSignal = 'SIGTERM'
  assert.equal(await runner.dispose(), true)
  assert.deepEqual(children[0].kills, ['SIGTERM'], 'dispose asks the ONE child to stop once')
})

// ── B3: the budget deadline is a fallback, never a lingering referenced timer ──

/**
 * Track timers created/cancelled during ONE operation (the local timer adapter).
 * A cleared timer disappears from `live` immediately, so the assertions prove
 * CANCELLATION of the deadline under test instead of relying on a process-wide
 * handle inspection.
 */
function trackTimers(): { live(): number; restore(): void } {
  const live = new Set<ReturnType<typeof setTimeout>>()
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  globalThis.setTimeout = ((handler: (...args: never[]) => void, timeout?: number, ...args: never[]) => {
    const handle = realSetTimeout(handler as never, timeout, ...args)
    live.add(handle)
    return handle
  }) as unknown as typeof setTimeout
  globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout> | number | string) => {
    if (handle !== undefined) live.delete(handle as ReturnType<typeof setTimeout>)
    return realClearTimeout(handle as ReturnType<typeof setTimeout>)
  }) as unknown as typeof clearTimeout
  return {
    live: () => live.size,
    restore: () => {
      globalThis.setTimeout = realSetTimeout
      globalThis.clearTimeout = realClearTimeout
    },
  }
}

test('SIGTERM cleanup is single-owner, idempotent, and releases its deadline', async () => {
  const { spawnImpl, children } = fakeSpawn()
  const exitCodes: number[] = []
  const timers = trackTimers()
  try {
    const c = coordinator(children, exitCodes, spawnImpl)
    const signalCounts = ['SIGTERM', 'SIGINT'].map(signal => process.listenerCount(signal))
    c.start()
    assert.deepEqual(['SIGTERM', 'SIGINT'].map(signal => process.listenerCount(signal)), signalCounts)
    children[0].autoExitSignal = 'SIGTERM'
    assert.equal(await c.dispose(), true)
    assert.equal(await c.dispose(), true)
    assert.equal(timers.live(), 0,
      'the losing SIGTERM-phase deadline must be cancelled after the child really exited')
    assert.deepEqual(children[0].kills, ['SIGTERM'], 'the early exit path never escalates')
  } finally {
    timers.restore()
  }
})

test('SIGKILL escalation releases both phase deadlines', async () => {
  const { spawnImpl, children } = fakeSpawn()
  const exitCodes: number[] = []
  const timers = trackTimers()
  try {
    const c = coordinator(children, exitCodes, spawnImpl, { shutdownBudgetMs: 80 })
    c.start()
    children[0].autoExitSignal = 'SIGKILL'
    assert.equal(await c.dispose(), true)
    assert.equal(timers.live(), 0, 'the escalated path leaves no phase deadline either')
    assert.deepEqual(children[0].kills, ['SIGTERM', 'SIGKILL'])
  } finally {
    timers.restore()
  }
})

test('an unresponsive child remains an abnormal cleanup after escalation', async () => {
  const { spawnImpl, children } = fakeSpawn()
  const exitCodes: number[] = []
  const fatalLines: string[] = []
  const timers = trackTimers()
  try {
    const c = coordinator(children, exitCodes, spawnImpl, { shutdownBudgetMs: 60, reportFatal: (line: string) => { fatalLines.push(line) } })
    c.start()
    assert.equal(await c.dispose(), false, 'the timeout path must NOT report success')
    assert.deepEqual(children[0].kills, ['SIGTERM', 'SIGKILL'])
    assert.equal(timers.live(), 0, 'even a fired budget deadline is cleared after the race settles')
    assert.equal(fatalLines.length, 1)
    assert.match(fatalLines[0], /did not exit after SIGKILL/u)
  } finally {
    timers.restore()
  }
})

test('management timeout releases its deadline and suppresses a late result', async () => {
  const exitCodes: number[] = []
  const fatalLines: string[] = []
  const output: string[] = []
  let release!: (result: { code: number; stdout: string; stderr: string }) => void
  const timers = trackTimers()
  try {
    const runner = new DaemonControlRunner({
      run: () => new Promise(resolve => { release = resolve }),
      appExit: code => { exitCodes.push(code) },
      writeStdout: text => { output.push(text) },
      writeStderr: text => { output.push(text) },
      reportFatal: line => { fatalLines.push(line) },
      shutdownBudgetMs: 20,
    })
    runner.start()
    assert.equal(await runner.dispose(), false)
    assert.equal(timers.live(), 0, 'the fired deadline is released after the abnormal result')
    release({ code: 0, stdout: 'late', stderr: 'late' })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(output, [])
    assert.equal(exitCodes.length, 0, 'a late operation never requests an exit after disposal')
    assert.equal(fatalLines.length, 1)
    assert.match(fatalLines[0], /did not settle within the shutdown budget/u)
  } finally {
    timers.restore()
  }
})

test('apply resolves packageRoot/dshVersion lazily for control while sibling entrypoints fail eagerly', async (t: TestContext) => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('m62a-apply-lazy-')
  const home = join(root, 'dsh-home')
  const profileDir = join(root, 'profiles', 'pi-tui')
  const missingAnchor = join(root, 'missing-dsh', 'package.json')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  // An unrelated profile manifest prevents Node's package self-reference from
  // resolving @xmoon76/dsh-pi-tui through the checkout when the temp root is
  // located inside the worktree.
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'fixture-profile', private: true }))

  const scope = ensureInstalledProfileScopeDirectory(inspectProfileScope({ dshHome: home, profileDir }))
  writeFileSync(join(scope.dir, 'host.log'), 'host booted cleanly\n', { mode: 0o600 })

  const profileContext = {
    name: 'pi-tui',
    dir: profileDir,
    home,
    installAnchor: missingAnchor,
    overlayPaths: [],
    cwd: root,
  }
  const disposers: Array<() => unknown> = []
  let exitCode: number | undefined
  let exited!: () => void
  const done = new Promise<void>(resolve => { exited = resolve })

  const fakeCtx = (startup: unknown, appExit: (code: number) => void) => ({
    get(key: string): unknown {
      if (key === 'tuiDaemonStartup') return startup
      if (key === 'appExit') return appExit
      if (key === 'profileContext') return profileContext
      return undefined
    },
    effect(fn: () => () => unknown): void {
      disposers.push(fn())
    },
  })

  const stdoutChunks: string[] = []
  const stderrChunks: string[] = []
  const realStdoutWrite = process.stdout.write.bind(process.stdout)
  const realStderrWrite = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((chunk: unknown): boolean => {
    stdoutChunks.push(String(chunk))
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: unknown): boolean => {
    stderrChunks.push(String(chunk))
    return true
  }) as typeof process.stderr.write

  try {
    apply(fakeCtx({ kind: 'control', control: { verb: 'logs' } }, code => {
      exitCode = code
      exited()
    }) as never)
    await done
    for (const dispose of disposers) await dispose()
  } finally {
    process.stdout.write = realStdoutWrite
    process.stderr.write = realStderrWrite
  }

  assert.equal(exitCode, 0, 'daemon logs must succeed even when profile packageRoot and installAnchor are unreadable')
  assert.match(stdoutChunks.join(''), /host booted cleanly/u)
  assert.match(stderrChunks.join(''), /best-effort sanitized/u)

  for (const sibling of [
    { kind: 'web-control', control: { verb: 'status' } },
    { kind: 'acp-control', control: { verb: 'status' } },
    { kind: 'remote-control', control: { verb: 'status' } },
    { kind: 'acp-stdio' },
  ] as const) {
    assert.throws(
      () => apply(fakeCtx(sibling, () => {}) as never),
      /package\.json|ENOENT|does not resolve/iu,
      `${sibling.kind} must keep eager profile packageRoot/dshVersion validation`,
    )
  }
})

test('the daemon launcher appends the --no-fast hint only when the launch carried a managed fast overlay path', async (t: TestContext) => {
  const reason = process.platform === 'win32' ? 'POSIX deleted-cwd spawn failure' : false
  if (reason) {
    t.skip(reason)
    return
  }
  const life = testLifecycle({ after: t.onTestFinished })
  const root = realpathSync(life.tempDir('m62a-managed-fast-'))
  const packageRoot = join(root, 'pkg')
  mkdirSync(join(packageRoot, 'dist'), { recursive: true })
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({
    name: '@xmoon76/dsh-pi-tui',
    version: '0.0.0-test',
  }))
  writeFileSync(join(packageRoot, 'dist', 'local-client.mjs'), 'export {}\n')
  const installAnchor = join(root, 'dsh-install', 'package.json')
  const content = serializeCanonicalManagedOverlay([
    { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', disabled: true },
  ])
  const managedFilename = managedOverlayFilename(content)

  interface Scenario {
    readonly name: string
    readonly expectHint: boolean
    readonly overlayPaths: (profileDir: string) => readonly string[]
  }
  function writeManagedFile(name: string): string {
    const dir = join(root, name, 'dsh-pi-ctl', 'startup-overlays', 'v1')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
    const path = join(dir, managedFilename)
    writeFileSync(path, content)
    chmodSync(path, 0o600)
    return path
  }
  const scenarios: Scenario[] = [
    {
      name: 'managed fast overlay path',
      expectHint: true,
      overlayPaths: () => [writeManagedFile('managed')],
    },
    {
      name: 'normal launch',
      expectHint: false,
      overlayPaths: () => [],
    },
    {
      name: 'user overlay',
      expectHint: false,
      overlayPaths: () => {
        const path = join(root, 'user-overlay.patch.yml')
        writeFileSync(path, '[]\n')
        return [path]
      },
    },
    {
      name: 'managed namespace with non-overlay filename',
      expectHint: false,
      overlayPaths: () => [join(root, 'bad-name', 'dsh-pi-ctl', 'startup-overlays', 'v1', 'file.json')],
    },
    {
      name: 'managed filename outside the former namespace',
      expectHint: true,
      overlayPaths: profileDir => {
        const dir = join(profileDir, 'flat-overlays')
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        const path = join(dir, managedFilename)
        writeFileSync(path, content)
        chmodSync(path, 0o600)
        return [path]
      },
    },
  ]

  const originalCwd = process.cwd()
  const originalToken = process.env[PROGRAM_RESUME_TOKEN_ENV]
  const originalV1 = process.env[PROGRAM_RESUME_HANDOFF_ENV]
  const originalV2 = process.env[PROGRAM_RESUME_HANDOFF_V2_ENV]
  try {
    delete process.env[PROGRAM_RESUME_TOKEN_ENV]
    delete process.env[PROGRAM_RESUME_HANDOFF_ENV]
    delete process.env[PROGRAM_RESUME_HANDOFF_V2_ENV]
    for (const [index, scenario] of scenarios.entries()) {
      const profileDir = join(root, `profile-${index}`)
      mkdirSync(join(profileDir, 'node_modules', '@xmoon76'), { recursive: true })
      writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'fixture-profile', private: true }))
      symlinkSync(packageRoot, join(profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui'), 'dir')
      const overlayPaths = scenario.overlayPaths(profileDir)
      process.env[PROGRAM_RESUME_TOKEN_ENV] = 'dummy-token-replace-me'
      const disposers: Array<() => unknown> = []
      let exitCode: number | undefined
      let exited!: () => void
      const done = new Promise<void>(resolve => { exited = resolve })
      const fakeCtx = {
        get(key: string): unknown {
          if (key === 'tuiDaemonStartup') return { kind: 'client' }
          if (key === 'appExit') return (code: number) => { exitCode = code; exited() }
          if (key === 'profileContext') {
            return {
              name: 'pi-tui',
              dir: profileDir,
              home: root,
              installAnchor,
              overlayPaths,
              cwd: root,
            }
          }
          return undefined
        },
        effect(fn: () => () => unknown): void {
          disposers.push(fn())
        },
      }
      const stderrChunks: string[] = []
      const realStderrWrite = process.stderr.write.bind(process.stderr)
      const deletedCwd = realpathSync(life.tempDir('m62a-deleted-cwd-'))
      try {
        process.stderr.write = ((chunk: unknown): boolean => {
          stderrChunks.push(String(chunk))
          return true
        }) as typeof process.stderr.write
        process.chdir(deletedCwd)
        rmSync(deletedCwd, { recursive: true })
        apply(fakeCtx as never)
        await done
      } finally {
        process.chdir(originalCwd)
        process.stderr.write = realStderrWrite
        delete process.env[PROGRAM_RESUME_TOKEN_ENV]
        for (const dispose of disposers) await dispose()
      }
      const lines = stderrChunks.join('').split('\n').filter(line => line !== '')
      assert.equal(exitCode, 1, scenario.name)
      assert.equal(lines.length, 1, `${scenario.name}: one sanitized fatal line`)
      const line = lines[0] as string
      assert.match(line, /^dsh-pi-tui: could not start the daemon Client process \(ENOENT\); the Host was not started\./u, scenario.name)
      assert.match(line, /dsh --profile pi-tui/u, scenario.name)
      assert.equal(line.includes(root), false, `${scenario.name}: no path leaks`)
      if (scenario.expectHint) {
        assert.equal(
          line,
          `dsh-pi-tui: could not start the daemon Client process (ENOENT); the Host was not started. Reinstall the profile and re-run: dsh --profile pi-tui ${MANAGED_FAST_RETRY_HINT}`,
          scenario.name,
        )
      } else {
        assert.equal(
          line,
          'dsh-pi-tui: could not start the daemon Client process (ENOENT); the Host was not started. Reinstall the profile and re-run: dsh --profile pi-tui',
          scenario.name,
        )
        assert.equal(line.includes('--no-fast'), false, `${scenario.name}: no fast hint`)
      }
    }
  } finally {
    process.chdir(originalCwd)
    if (originalToken === undefined) delete process.env[PROGRAM_RESUME_TOKEN_ENV]
    else process.env[PROGRAM_RESUME_TOKEN_ENV] = originalToken
    if (originalV1 === undefined) delete process.env[PROGRAM_RESUME_HANDOFF_ENV]
    else process.env[PROGRAM_RESUME_HANDOFF_ENV] = originalV1
    if (originalV2 === undefined) delete process.env[PROGRAM_RESUME_HANDOFF_V2_ENV]
    else process.env[PROGRAM_RESUME_HANDOFF_V2_ENV] = originalV2
  }
})

test('daemon port failure preserves sanitized errno without leaking paths', async (t: TestContext) => {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('m62a-port-errno-')
  const missingAnchor = join(root, 'missing-dsh', 'package.json')
  const disposers: Array<() => unknown> = []
  let exitCode: number | undefined
  let exited!: () => void
  const done = new Promise<void>(resolve => { exited = resolve })
  const fakeCtx = {
    get(key: string): unknown {
      if (key === 'tuiDaemonStartup') return { kind: 'control', control: { verb: 'port' } }
      if (key === 'appExit') return (code: number) => { exitCode = code; exited() }
      if (key === 'profileContext') {
        return {
          name: 'pi-tui',
          dir: join(root, 'profile'),
          home: root,
          installAnchor: missingAnchor,
          overlayPaths: [],
          cwd: root,
        }
      }
      return undefined
    },
    effect(fn: () => () => unknown): void {
      disposers.push(fn())
    },
  }
  const stdoutChunks: string[] = []
  const stderrChunks: string[] = []
  const realStdoutWrite = process.stdout.write.bind(process.stdout)
  const realStderrWrite = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((chunk: unknown): boolean => {
    stdoutChunks.push(String(chunk))
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: unknown): boolean => {
    stderrChunks.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    apply(fakeCtx as never)
    await done
    for (const dispose of disposers) await dispose()
  } finally {
    process.stdout.write = realStdoutWrite
    process.stderr.write = realStderrWrite
  }
  assert.equal(exitCode, 4)
  assert.equal(stdoutChunks.join(''), '')
  assert.equal(
    stderrChunks.join(''),
    'dsh-pi-tui daemon: MANAGER_OR_OS_FAILURE: the profile Host port policy could not be read (ENOENT)\n',
  )
  assert.equal(stderrChunks.join('').includes(root), false, 'the fallback never leaks the profile path')
})
