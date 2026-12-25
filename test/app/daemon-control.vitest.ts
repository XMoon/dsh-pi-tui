/**
 * Daemon management control plane: the read-only status classification, the
 * fixed error/exit taxonomy, the explicit install/stop/restart/uninstall
 * actions and the log source rules, exercised with injected OS/discovery seams.
 *
 * Evidence level: structural (L1-L3). These prove the control module's
 * source -> decision -> sink contract; the real systemd/independent-process OS
 * evidence lives in the selectable split-process lane, never here.
 * @module @xmoon76/dsh-pi-tui/daemon-control.test
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import {
  bindDarwinKernelSeat,
  darwinHostProfileSeatDir,
  inspectInstalledProfileScope,
  LOCAL_PROTOCOL,
  LocalScopeError,
  materializeBuild,
  parseProcessStat,
  readLinuxStarttime,
  type LocalScope,
} from '../../src/app/remote-process/local-scope.ts'
import {
  buildUnitName,
  collectUnitFacts,
  encodeUnitValue,
  renderUnitContent,
  type SystemctlResult,
} from '../../src/app/remote-process/local-host-manager.ts'
import {
  buildLaunchdLabel,
  launchdLogPaths,
  launchdPlistName,
  renderLaunchdPlist,
  type LaunchctlResult,
  type LaunchctlRunner,
  type LaunchdUnitFacts,
} from '../../src/app/remote-process/local-host-launchd.ts'
import {
  DaemonControlError,
  formatDaemonStatus,
  LOG_TRUNCATION_MARKER,
  readAcpStdioTarget,
  runDaemonControl,
  type DaemonControlDeps,
  type DaemonControlProfile,
} from '../../src/app/remote-process/local-daemon-control.ts'
import {
  inspectHostProcess,
  type DarwinLocalInstanceRecord,
  type LinuxLocalInstanceRecord,
  type LocalInstanceRecord,
} from '../../src/app/remote-process/local-discovery.ts'
import { darwinAcpSocketPaths } from '../../src/app/remote-process/local-acp-listener.ts'
import { acpPipeAddress } from '../../src/app/remote-process/local-acp-endpoint.ts'
import type { DarwinKernelProcessIdentity, KernelObservation } from '../../src/runtime/native-process/identity.ts'

const DARWIN_SKIP = process.platform !== 'darwin' ? 'the launchd manager uses the macOS native plist decoder' : false

const DSH_VERSION = '0.2.2-rc.3'
const UUID = '11111111-1111-4111-8111-111111111111'

function exited(code: number, stdout = '', stderr = ''): SystemctlResult {
  return { kind: 'exited', code, stdout, stderr }
}

function linuxKernel(pid: number, startTicks = '12345', state = 'S'): KernelObservation {
  return {
    kind: 'alive',
    identity: {
      platform: 'linux',
      pid,
      startTicks,
      ppid: 1,
      pgid: pid,
      sid: pid,
      state,
    },
  }
}

interface Fixture {
  readonly profile: DaemonControlProfile
  readonly scope: LocalScope
  /** The stable lexical Profile entry a fresh unit launches. */
  readonly stableEntry: string
  readonly unitDir: string
  readonly unitName: string
  /** Test account home for the Darwin admin seat (production resolves the OS
   *  account home, never `$HOME`/`DSH_HOME`). */
  readonly accountHome: string
}

function fixture(t: TestContext): Fixture {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('m62c-control-')
  const home = join(root, 'dsh-home')
  const profileDir = join(root, 'profiles', 'pi-tui')
  const packageRoot = join(root, 'package')
  const anchor = join(root, 'dsh', 'package.json')
  const accountHome = join(root, 'account-home')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  mkdirSync(join(packageRoot, 'dist'), { recursive: true, mode: 0o700 })
  mkdirSync(join(root, 'dsh'), { recursive: true, mode: 0o700 })
  mkdirSync(accountHome, { recursive: true, mode: 0o700 })
  writeFileSync(join(packageRoot, 'package.json'), `${JSON.stringify({ name: '@xmoon76/dsh-pi-tui', version: '0.5.7' })}\n`)
  writeFileSync(join(packageRoot, 'dist', 'index.mjs'), 'export const value = 1\n')
  writeFileSync(join(packageRoot, 'dist', 'local-host.mjs'), 'process.exit(0)\n')
  // The official Profile layout: this lexical entry is what a fresh unit/plist
  // writes.
  const scopePackageDir = join(profileDir, 'node_modules', '@xmoon76')
  mkdirSync(scopePackageDir, { recursive: true, mode: 0o700 })
  symlinkSync(packageRoot, join(scopePackageDir, 'dsh-pi-tui'))
  writeFileSync(anchor, `${JSON.stringify({ name: '@deepseek-ai/dsh', version: DSH_VERSION })}\n`, { mode: 0o644 })
  const profile: DaemonControlProfile = {
    name: 'pi-tui',
    dir: profileDir,
    home,
    installAnchor: anchor,
    packageRoot,
    dshVersion: DSH_VERSION,
  }
  const scope = materializeBuild(inspectInstalledProfileScope({ dshHome: home, profileDir, packageRoot, dshVersion: DSH_VERSION }), packageRoot)
  const unitDir = join(root, 'user-units')
  mkdirSync(unitDir, { recursive: true, mode: 0o700 })
  return {
    profile,
    scope,
    stableEntry: join(scopePackageDir, 'dsh-pi-tui', 'dist', 'local-host.mjs'),
    unitDir,
    unitName: buildUnitName(profile.name, scope.scopeId),
    accountHome,
  }
}

function recordOf(scope: LocalScope, overrides: Partial<LinuxLocalInstanceRecord> = {}): LinuxLocalInstanceRecord {
  return {
    schema: 1,
    scopeId: scope.scopeId,
    profileRealpath: scope.profileRealpath,
    instanceId: UUID,
    hostPid: 4242,
    hostStarttime: '12345',
    origin: 'http://127.0.0.1:4517',
    protocol: LOCAL_PROTOCOL,
    bundleVersion: scope.bundleVersion,
    dshVersion: scope.dshVersion,
    buildId: scope.buildId,
    ...overrides,
  }
}

/** One structurally valid Darwin kernel identity for a synthetic Host PID. */
function darwinIdentityOf(pid: number, overrides: Partial<DarwinKernelProcessIdentity> = {}): DarwinKernelProcessIdentity {
  return {
    platform: 'darwin',
    pid,
    bootUUID: '11111111-1111-4111-8111-111111111111',
    uniqueId: '9001',
    parentUniqueId: '1',
    processUUID: '22222222222222222222222222222222',
    startSec: '1700000000',
    startUsec: '123456',
    ppid: 1,
    pgid: pid,
    sid: pid,
    uid: process.getuid?.() ?? 501,
    state: 2,
    ...overrides,
  }
}

function darwinRecordOf(scope: LocalScope, overrides: Partial<DarwinLocalInstanceRecord> = {}): DarwinLocalInstanceRecord {
  const hostPid = overrides.hostPid ?? 4242
  return {
    schema: 2,
    scopeId: scope.scopeId,
    profileRealpath: scope.profileRealpath,
    instanceId: UUID,
    hostPid,
    origin: 'http://127.0.0.1:4517',
    protocol: LOCAL_PROTOCOL,
    bundleVersion: scope.bundleVersion,
    dshVersion: scope.dshVersion,
    buildId: scope.buildId,
    hostKernelIdentity: darwinIdentityOf(hostPid),
    ...overrides,
  }
}

function writeOwnedUnit(fx: Fixture): { readonly path: string; readonly content: string } {
  const content = renderUnitContent({
    dshHome: fx.scope.dshHome,
    profileRealpath: fx.scope.profileRealpath,
    profile: fx.profile.name,
    scopeId: fx.scope.scopeId,
    nodePath: process.execPath,
    hostEntryPath: fx.stableEntry,
    dshAnchor: fx.profile.installAnchor,
  })
  const path = join(fx.unitDir, fx.unitName)
  writeFileSync(path, content, { mode: 0o600 })
  return { path, content }
}

interface UnitState {
  loadState?: string
  activeState?: string
  mainPid?: number
  unitFileState?: string
  fragmentPath?: string
  stopResult?: SystemctlResult
  startResult?: SystemctlResult
  reloadResult?: SystemctlResult
  unitPathResult?: SystemctlResult
  enableResult?: SystemctlResult
  disableResult?: SystemctlResult
  /** The MainPID the real manager would assign when `start` is accepted. */
  startPid?: number
  resetFailedResult?: SystemctlResult
  afterReload?: {
    readonly loadState?: string
    readonly activeState?: string
    readonly mainPid?: number
    readonly fragmentPath?: string
  }
  afterResetFailed?: {
    readonly loadState?: string
    readonly activeState?: string
    readonly mainPid?: number
  }
}

function unitSystemctl(path: string, initial: UnitState = {}) {
  const state = {
    loadState: initial.loadState ?? 'loaded',
    activeState: initial.activeState ?? 'active',
    mainPid: initial.mainPid ?? 4242,
    unitFileState: initial.unitFileState ?? 'disabled',
    fragmentPath: initial.fragmentPath ?? path,
  }
  const calls: string[][] = []
  const run = async (args: readonly string[]): Promise<SystemctlResult> => {
    calls.push([...args])
    if (args.includes('UnitPath')) {
      return initial.unitPathResult ?? exited(0, join(path, '..'))
    }
    if (args.includes('daemon-reload')) {
      Object.assign(state, { loadState: 'loaded' }, initial.afterReload ?? {})
      return initial.reloadResult ?? exited(0)
    }
    if (args.includes('enable')) {
      if (initial.enableResult !== undefined) return initial.enableResult
      state.unitFileState = 'enabled'
      return exited(0)
    }
    if (args.includes('disable')) {
      if (initial.disableResult !== undefined) return initial.disableResult
      state.unitFileState = 'disabled'
      return exited(0)
    }
    if (args.includes('stop')) {
      if (initial.stopResult !== undefined) return initial.stopResult
      state.activeState = 'inactive'
      state.mainPid = 0
      return exited(0)
    }
    if (args.includes('start')) {
      if (initial.startResult !== undefined) return initial.startResult
      // The real manager runs the unit: `ActiveState=active` and its MainPID is
      // the process it started. A test models the started Host via `startPid`.
      state.loadState = 'loaded'
      state.activeState = 'active'
      if (initial.startPid !== undefined) state.mainPid = initial.startPid
      return exited(0)
    }
    if (args.includes('reset-failed')) {
      if (initial.resetFailedResult !== undefined) return initial.resetFailedResult
      Object.assign(state, { activeState: 'inactive', mainPid: 0 }, initial.afterResetFailed ?? {})
      return exited(0)
    }
    if (args.includes('show')) {
      return exited(0, [
        `LoadState=${state.loadState}`,
        `ActiveState=${state.activeState}`,
        `FragmentPath=${state.loadState === 'not-found' ? '' : state.fragmentPath}`,
        'DropInPaths=',
        `MainPID=${String(state.mainPid)}`,
        `UnitFileState=${state.unitFileState}`,
        '',
      ].join('\n'))
    }
    return exited(0)
  }
  return { run, calls }
}

function depsOf(fx: Fixture, overrides: Partial<DaemonControlDeps> = {}): DaemonControlDeps {
  return {
    platform: 'linux',
    uid: process.getuid?.() ?? 1000,
    unitDir: fx.unitDir,
    darwinAccountHome: fx.accountHome,
    readRecord: () => undefined,
    inspectProcess: () => 'dead',
    // Synthetic Host records do not own a live ACP HTTP endpoint. Tests of
    // ACP observation supply their own result through this existing seam.
    observeAcpStatus: async () => undefined,
    ...overrides,
  }
}

function darwinDepsOf(fx: Fixture, overrides: Partial<DaemonControlDeps> = {}): DaemonControlDeps {
  return {
    platform: 'darwin',
    uid: process.getuid?.() ?? 1000,
    unitDir: fx.unitDir,
    darwinAccountHome: fx.accountHome,
    readRecord: () => undefined,
    inspectProcess: () => 'dead',
    observeAcpStatus: async () => undefined,
    ...overrides,
  }
}

const UID = process.getuid?.() ?? 1000

/** The same validated launchd facts the Darwin management path derives. */
function launchdFactsOf(fx: Fixture): LaunchdUnitFacts {
  const base = collectUnitFacts({
    scope: fx.scope,
    hostEntryPath: join(fx.profile.packageRoot, 'dist', 'local-host.mjs'),
    dshAnchor: fx.profile.installAnchor,
    profile: fx.profile.name,
  })
  return {
    ...base,
    scopeDir: fx.scope.dir,
  }
}

function launchdPlistPathOf(fx: Fixture): string {
  return join(fx.accountHome, 'Library', 'LaunchAgents', launchdPlistName(fx.scope.scopeId))
}

function writeOwnedLaunchd(fx: Fixture): { readonly path: string; readonly content: string; readonly facts: LaunchdUnitFacts } {
  const facts = launchdFactsOf(fx)
  const path = launchdPlistPathOf(fx)
  mkdirSync(join(fx.accountHome, 'Library', 'LaunchAgents'), { recursive: true, mode: 0o700 })
  const content = renderLaunchdPlist(facts)
  writeFileSync(path, content, { mode: 0o600 })
  return { path, content, facts }
}

/** Retired metadata values that earlier readers treated as ownership/build proof. */
function withRetiredUnitMetadata(content: string): string {
  return content.replace('StartLimitIntervalSec=60s', [
    'X-DshPiTuiProfileIdentity=not-a-digest',
    'X-DshPiTuiInstallBuild=retired-and-meaningless',
    'StartLimitIntervalSec=60s',
  ].join('\n'))
}

function withRetiredPlistMetadata(content: string): string {
  return content.replace('  <key>StandardOutPath</key>', [
    '  <key>X-DshPiTuiProfileIdentity</key>',
    '  <string>not-a-digest</string>',
    '  <key>X-DshPiTuiInstallBuild</key>',
    '  <string>retired-and-meaningless</string>',
    '  <key>StandardOutPath</key>',
  ].join('\n'))
}

function exitedLaunchctl(code: number, stdout = '', stderr = ''): LaunchctlResult {
  return { kind: 'exited', code, stdout, stderr }
}

interface FakeLaunchdJob {
  loaded: boolean
  state: string
  pid?: number
  path: string
  program: string
  arguments: readonly string[]
  workingDirectory: string
  stdoutPath: string
  stderrPath: string
  environment: Readonly<Record<string, string>>
}

interface FakeLaunchdOptions {
  loaded?: boolean
  state?: string
  pid?: number
  path?: string
  program?: string
  arguments?: readonly string[]
  workingDirectory?: string
  stdoutPath?: string
  stderrPath?: string
  environment?: Readonly<Record<string, string>>
  domainCode?: number
  onBootout?: () => void
}

/** One real-format `launchctl print` answer for the narrow structural seam. */
function launchdPrint(fx: Fixture, job: FakeLaunchdJob): string {
  const label = buildLaunchdLabel(fx.scope.scopeId)
  const args = job.arguments.map(value => `\t\t${value}`).join('\n')
  const env = Object.entries(job.environment).map(([key, value]) => `\t\t${key} => ${value}`).join('\n')
  return [
    `gui/${String(UID)}/${label} = {`,
    '\tactive count = 1',
    `\tpath = ${job.path}`,
    '\ttype = LaunchAgent',
    `\tstate = ${job.state}`,
    '',
    `\tprogram = ${job.program}`,
    '\targuments = {',
    args,
    '\t}',
    '',
    `\tworking directory = ${job.workingDirectory}`,
    '',
    `\tstdout path = ${job.stdoutPath}`,
    `\tstderr path = ${job.stderrPath}`,
    '',
    '\tenvironment = {',
    env,
    '\t}',
    '',
    ...(job.pid === undefined ? [] : [`\tpid = ${String(job.pid)}`]),
    '\truns = 1',
    '\tlast exit code = (never exited)',
    '\tproperties = partial import | inferred program',
    '}',
    '',
  ].join('\n')
}

function fakeLaunchd(fx: Fixture, options: FakeLaunchdOptions = {}) {
  const facts = launchdFactsOf(fx)
  const logs = launchdLogPaths(facts.scopeDir)
  const label = buildLaunchdLabel(fx.scope.scopeId)
  const job: FakeLaunchdJob = {
    loaded: options.loaded ?? false,
    state: options.state ?? 'not running',
    ...(options.pid === undefined ? {} : { pid: options.pid }),
    path: options.path ?? launchdPlistPathOf(fx),
    program: options.program ?? facts.nodePath,
    arguments: options.arguments ?? [facts.nodePath, facts.hostEntryPath],
    workingDirectory: options.workingDirectory ?? facts.profileRealpath,
    stdoutPath: options.stdoutPath ?? logs.stdout,
    stderrPath: options.stderrPath ?? logs.stderr,
    environment: options.environment ?? {
      DSH_HOME: facts.dshHome,
      SPLIT_PROCESS_DSH_ANCHOR: facts.dshAnchor,
      SPLIT_PROCESS_PROFILE: facts.profile,
    },
  }
  const calls: string[][] = []
  const run: LaunchctlRunner = async args => {
    calls.push([...args])
    if (args[0] === 'print' && args[1] === `gui/${String(UID)}`) {
      return (options.domainCode ?? 0) === 0 ? exitedLaunchctl(0, `gui/${String(UID)} = {\n}\n`) : exitedLaunchctl(options.domainCode as number, '', 'domain unavailable')
    }
    if (args[0] === 'print' && args[1] === `gui/${String(UID)}/${label}`) {
      return job.loaded ? exitedLaunchctl(0, launchdPrint(fx, job)) : exitedLaunchctl(113, '', `Could not find service "${label}"`)
    }
    if (args[0] === 'bootstrap') {
      job.loaded = true
      job.state = 'not running'
      delete job.pid
      return exitedLaunchctl(0)
    }
    if (args[0] === 'kickstart') {
      job.loaded = true
      job.state = 'running'
      job.pid = 4242
      return exitedLaunchctl(0)
    }
    if (args[0] === 'bootout') {
      if (!job.loaded) return exitedLaunchctl(3, '', 'No such process')
      job.loaded = false
      job.state = 'not running'
      delete job.pid
      options.onBootout?.()
      return exitedLaunchctl(0)
    }
    return exitedLaunchctl(2, '', 'unexpected launchctl verb')
  }
  return { run, calls, job }
}

function assertCode(result: { code: number; stdout: string; stderr: string }, code: number, pattern?: RegExp): void {
  assert.equal(result.code, code, `expected exit ${String(code)}, got ${String(result.code)}; stderr=${result.stderr}`)
  if (pattern !== undefined) assert.match(`${result.stdout}${result.stderr}`, pattern)
}

// ── status: read-only classification ────────────────────────────────────────

test('status with no Host and no unit reports stopped and never queries the manager', async t => {
  const fx = fixture(t)
  symlinkSync(join(fx.profile.home, 'missing-payload.mjs'), join(fx.profile.packageRoot, 'dist', 'broken.mjs'))
  const systemctl = unitSystemctl(join(fx.unitDir, fx.unitName))
  const meta = trackedBrokenMetadataProfile(fx, { label: 'stopped status' })
  let acpObservations = 0
  assert.equal(existsSync(fx.scope.dir), false, 'the fixture must start without a run directory')
  const result = await runDaemonControl({ verb: 'status' }, meta.profile, depsOf(fx, {
    systemctl: systemctl.run,
    observeAcpStatus: async () => { acpObservations += 1; return { state: 'enabled' } },
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^profile=pi-tui$/mu)
  assert.match(result.stdout, /^manager=unmanaged$/mu)
  assert.match(result.stdout, /^user-manager=not-checked$/mu)
  assert.match(result.stdout, /^host=stopped$/mu)
  assert.match(result.stdout, /^unit=none$/mu)
  assert.match(result.stdout, /^unit-state=not-found$/mu)
  assert.match(result.stdout, /^compatibility=none$/mu)
  assert.doesNotMatch(result.stderr, /fingerprint unavailable/u, 'with no comparison target status performs no build walk')
  assert.match(result.stdout, /^acp=unavailable$/mu, 'no live Host can never prove the ACP listener state')
  assert.doesNotMatch(result.stdout, /^acp-socket=/mu, 'an unproven ACP state prints no endpoint')
  assert.doesNotMatch(result.stdout, /^port=/mu, 'a non-ready Host must never print a configured or historical port')
  assert.doesNotMatch(result.stdout, /^bind-host=/mu, 'a non-ready Host must never print a bind address')
  assert.equal(existsSync(fx.scope.dir), false, 'status must never create the scope run directory')
  assert.deepEqual(systemctl.calls, [], 'no installed unit means NO systemctl call at all')
  assert.equal(acpObservations, 0)
  assert.equal(meta.packageReads(), 0)
  assert.equal(meta.dshReads(), 0)
})

test('status reports an enabled live ACP listener and the Linux logical socket', async t => {
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  const observed: Array<{ readonly cookie: string; readonly instanceId: string }> = []
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'signed-cookie', identity: record }),
    observeAcpStatus: async verified => {
      observed.push({ cookie: verified.cookie, instanceId: verified.identity.instanceId })
      return { state: 'enabled' }
    },
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^host=ready$/mu)
  assert.match(result.stdout, /^acp=enabled$/mu)
  assert.equal(result.stdout.trimEnd().split('\n').at(-1), 'port=4517',
    'ready status appends the authenticated actual port after the existing fields')
  const socket = join(fx.scope.dir, 'acp.sock')
  assert.ok(
    result.stdout.split('\n').includes(`acp-socket=${socket}`),
    `the enabled listener prints its public logical socket:\n${result.stdout}`,
  )
  assert.deepEqual(observed, [{ cookie: 'signed-cookie', instanceId: record.instanceId }],
    'the observation uses the SAME authenticated Host/cookie exactly once')
  const lines = result.stdout.trimEnd().split('\n')
  const bindHostLine = lines.findIndex(line => line.startsWith('bind-host='))
  assert.equal(lines[bindHostLine], 'bind-host=127.0.0.1')
  assert.equal(bindHostLine, lines.indexOf(`acp-socket=${socket}`) + 1,
    'bind-host follows acp-socket')
  assert.equal(bindHostLine, lines.length - 2, 'bind-host comes immediately before the final port')
  assert.doesNotMatch(result.stderr, /acp/u)
})

test('authenticated ready status prints a bare IPv6 bind-host before the final port', async t => {
  const fx = fixture(t)
  const record = recordOf(fx.scope, { origin: 'http://[::1]:4517' })
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    observeAcpStatus: async () => ({ state: 'disabled' }),
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^bind-host=::1$/mu)
  assert.doesNotMatch(result.stdout, /^bind-host=\[::1\]$/mu)
  assert.equal(result.stdout.trimEnd().split('\n').at(-1), 'port=4517')
})

test('status reports a disabled listener with no endpoint', async t => {
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    observeAcpStatus: async () => ({ state: 'disabled' }),
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^acp=disabled$/mu)
  assert.doesNotMatch(result.stdout, /^acp-socket=/mu, 'only an enabled listener exposes an endpoint')
})

test('status reports port 80 for the canonical loopback origin that omits the default port', async t => {
  const fx = fixture(t)
  const record = recordOf(fx.scope, { origin: 'http://127.0.0.1' })
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    observeAcpStatus: async () => ({ state: 'disabled' }),
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^host=ready$/mu)
  assert.equal(result.stdout.trimEnd().split('\n').at(-1), 'port=80',
    'an omitted HTTP port in the authenticated origin is the actual default port')
})

test('status maps changing, unavailable and an unreadable observation to unavailable', async t => {
  const fx = fixture(t)
  for (const observation of [
    { state: 'changing' as const },
    { state: 'unavailable' as const, reason: 'listener is closing' },
    undefined,
  ]) {
    const record = recordOf(fx.scope)
    const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
      readRecord: () => record,
      inspectProcess: () => 'alive',
      authenticate: async () => ({ record, cookie: 'c', identity: record }),
      observeAcpStatus: async () => observation,
    }))
    assertCode(result, 0)
    assert.match(result.stdout, /^host=ready$/mu, 'the ACP failure never changes the Host verdict')
    assert.match(result.stdout, /^acp=unavailable$/mu, `an unprovable state is never reported as disabled: ${JSON.stringify(observation)}`)
    assert.doesNotMatch(result.stdout, /^acp-socket=/mu)
  }
})

test('status derives the Darwin public endpoint from the frozen path helper', async t => {
  const fx = fixture(t)
  const record = darwinRecordOf(fx.scope)
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, darwinDepsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    launchctl: async () => { throw new Error('an independent Host needs no launchctl query') },
    observeAcpStatus: async () => ({ state: 'enabled' }),
  }))
  assertCode(result, 0)
  const expected = darwinAcpSocketPaths(fx.scope, UID).publicPath
  assert.ok(result.stdout.split('\n').includes(`acp-socket=${expected}`),
    `the Darwin enabled listener prints the public logical endpoint:\n${result.stdout}`)
  assert.ok(expected.startsWith('/private/tmp/dpt-'), 'the example is the frozen public Darwin path')
})

test('status reports an enabled Windows ACP listener and the canonical local Named Pipe', async t => {
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    platform: 'win32',
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    observeAcpStatus: async () => ({ state: 'enabled' }),
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^host=ready$/mu)
  assert.match(result.stdout, /^acp=enabled$/mu)
  const endpoint = acpPipeAddress(fx.scope.scopeId)
  assert.ok(result.stdout.split('\n').includes(`acp-socket=${endpoint}`),
    `the Windows enabled listener prints its local Named Pipe:\n${result.stdout}`)
  assert.doesNotMatch(result.stdout, new RegExp(`acp-socket=.*acp\\.sock`, 'u'), 'Windows never prints a POSIX socket path')
})

test('the status formatter keeps the pre-ACP bytes and prints the ACP fields only when supplied', () => {
  const base = {
    profile: 'pi-tui',
    manager: 'process' as const,
    userManager: 'not-checked' as const,
    host: 'ready' as const,
    unit: 'none' as const,
    unitState: 'not-found' as const,
    compatibility: 'compatible' as const,
    pid: 4242,
    instance: 'abcdef12',
  }
  assert.equal(
    formatDaemonStatus(base),
    'profile=pi-tui\nmanager=process\nuser-manager=not-checked\nhost=ready\nunit=none\nunit-state=not-found\ncompatibility=compatible\npid=4242\ninstance=abcdef12\n',
    'an observation without the optional ACP fields is byte-identical to the pre-ACP output',
  )
  assert.equal(
    formatDaemonStatus({ ...base, acp: 'disabled' }),
    'profile=pi-tui\nmanager=process\nuser-manager=not-checked\nhost=ready\nunit=none\nunit-state=not-found\ncompatibility=compatible\npid=4242\ninstance=abcdef12\nacp=disabled\n',
  )
  assert.equal(
    formatDaemonStatus({ ...base, acp: 'enabled', acpSocket: '/home/user/.dsh/run/dsh-pi-tui/scope/acp.sock' }),
    'profile=pi-tui\nmanager=process\nuser-manager=not-checked\nhost=ready\nunit=none\nunit-state=not-found\ncompatibility=compatible\npid=4242\ninstance=abcdef12\nacp=enabled\nacp-socket=/home/user/.dsh/run/dsh-pi-tui/scope/acp.sock\n',
  )
  assert.equal(
    formatDaemonStatus({
      ...base,
      acp: 'enabled',
      acpSocket: '/home/user/.dsh/run/dsh-pi-tui/scope/acp.sock',
      bindHost: '127.0.0.1',
      port: 4517,
    }),
    'profile=pi-tui\nmanager=process\nuser-manager=not-checked\nhost=ready\nunit=none\nunit-state=not-found\ncompatibility=compatible\npid=4242\ninstance=abcdef12\nacp=enabled\nacp-socket=/home/user/.dsh/run/dsh-pi-tui/scope/acp.sock\nbind-host=127.0.0.1\nport=4517\n',
  )
  assert.equal(
    formatDaemonStatus({ ...base, bindHost: '::1', port: 4517 }),
    'profile=pi-tui\nmanager=process\nuser-manager=not-checked\nhost=ready\nunit=none\nunit-state=not-found\ncompatibility=compatible\npid=4242\ninstance=abcdef12\nbind-host=::1\nport=4517\n',
    'the IPv6 bind address is printed as one bare literal',
  )
})

test('status keeps the authenticated actual port when native manager inspection fails', async t => {
  const fx = fixture(t)
  writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    systemctl: async (args: readonly string[]) => args.includes('show')
      ? exited(1, '', 'bus is broken')
      : exited(0),
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    observeAcpStatus: async () => ({ state: 'disabled' }),
  }))
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.match(result.stdout, /^host=ready$/mu)
  assert.match(result.stdout, /^port=4517$/mu, 'manager failure must not discard the authenticated port fact')
})

test('status never prints a port when the Host identity is incompatible or unverifiable', async t => {
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  for (const authenticate of [
    async () => { throw new LocalScopeError('HOST_PROTOCOL_INCOMPATIBLE', 'incompatible') },
    async () => { throw new LocalScopeError('HOST_AUTH_FAILED', 'auth failed') },
  ]) {
    const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
      readRecord: () => record,
      inspectProcess: () => 'alive',
      authenticate,
    }))
    assertCode(result, 3)
    assert.doesNotMatch(result.stdout, /^port=/mu)
    assert.doesNotMatch(result.stdout, /^bind-host=/mu)
  }
})

// ── ACP stdio target: the ONE authenticated read-only launch seam ──────────

test('readAcpStdioTarget returns the enabled public socket and exact Host instance', async t => {
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  const observed: Array<{ readonly cookie: string; readonly instanceId: string }> = []
  const target = await readAcpStdioTarget(fx.profile, undefined, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'signed-cookie', identity: record }),
    observeAcpStatus: async verified => {
      observed.push({ cookie: verified.cookie, instanceId: verified.identity.instanceId })
      return { state: 'enabled' }
    },
  }))
  assert.deepEqual(target, {
    kind: 'ready',
    socketPath: join(fx.scope.dir, 'acp.sock'),
    instanceId: record.instanceId,
  })
  assert.deepEqual(observed, [{ cookie: 'signed-cookie', instanceId: record.instanceId }],
    'the observation uses the SAME authenticated Host/cookie exactly once')
})

test('readAcpStdioTarget returns the Windows local Named Pipe and exact Host instance', async t => {
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  const target = await readAcpStdioTarget(fx.profile, undefined, depsOf(fx, {
    platform: 'win32',
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    observeAcpStatus: async () => ({ state: 'enabled' }),
  }))
  assert.deepEqual(target, {
    kind: 'ready',
    socketPath: acpPipeAddress(fx.scope.scopeId),
    instanceId: record.instanceId,
  })
})

test('readAcpStdioTarget maps missing Host, disabled listener and unavailable listener', async t => {
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  const base = {
    readRecord: () => record,
    inspectProcess: () => 'alive' as const,
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
  }
  const missingHost = await readAcpStdioTarget(fx.profile, undefined, depsOf(fx, {
    readRecord: () => undefined,
    inspectProcess: () => 'dead',
  }))
  assert.deepEqual(missingHost, { kind: 'host-unavailable' })
  let acpCalls = 0
  const foreignIdentity = await readAcpStdioTarget(fx.profile, undefined, depsOf(fx, {
    ...base,
    authenticate: async () => { throw new LocalScopeError('HOST_IDENTITY_MISMATCH', 'a different Host answered') },
    observeAcpStatus: async () => { acpCalls += 1; return { state: 'enabled' } },
  }))
  assert.deepEqual(foreignIdentity, { kind: 'host-unavailable' })
  assert.equal(acpCalls, 0, 'a foreign Host identity is refused before any ACP observation')
  for (const [observation, expected] of [
    [{ state: 'disabled' as const }, { kind: 'acp-disabled' }],
    [{ state: 'changing' as const }, { kind: 'acp-unavailable' }],
    [{ state: 'unavailable' as const, reason: 'closing' }, { kind: 'acp-unavailable' }],
  ] as const) {
    const target = await readAcpStdioTarget(fx.profile, undefined, depsOf(fx, {
      ...base,
      observeAcpStatus: async () => observation,
    }))
    assert.deepEqual(target, expected)
  }
})

test('readAcpStdioTarget observes a ready Host once without reading a foreign definition or invoking the manager', async t => {
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  const unit = writeOwnedUnit(fx)
  writeFileSync(unit.path, unit.content.replace('X-DshPiTuiOwner=local-host-manager-v1', 'X-DshPiTuiOwner=someone-else'), { mode: 0o600 })
  const managerCalls: string[][] = []
  let recordReads = 0
  let processReads = 0
  let authentications = 0
  let acpObservations = 0
  const target = await readAcpStdioTarget(fx.profile, undefined, depsOf(fx, {
    systemctl: async args => {
      managerCalls.push([...args])
      return exited(1, '', 'user manager unavailable')
    },
    readRecord: () => { recordReads += 1; return record },
    inspectProcess: () => { processReads += 1; return 'alive' },
    authenticate: async () => {
      authentications += 1
      return { record, cookie: 'c', identity: record }
    },
    observeAcpStatus: async verified => {
      acpObservations += 1
      assert.equal(verified.cookie, 'c')
      assert.equal(verified.identity.instanceId, record.instanceId)
      return { state: 'enabled' }
    },
  }))
  assert.deepEqual(target, {
    kind: 'ready',
    socketPath: join(fx.scope.dir, 'acp.sock'),
    instanceId: record.instanceId,
  })
  assert.deepEqual({ recordReads, processReads, authentications, acpObservations },
    { recordReads: 1, processReads: 1, authentications: 1, acpObservations: 1 })
  assert.deepEqual(managerCalls, [], 'ACP stdio never queries the manager')
  assert.match(readFileSync(unit.path, 'utf8'), /X-DshPiTuiOwner=someone-else/u,
    'the foreign definition stays untouched and cannot block an authenticated Host')
})

test('readAcpStdioTarget rejects an already-aborted signal before any Host read', async t => {
  const fx = fixture(t)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => readAcpStdioTarget(fx.profile, controller.signal),
    error => (error as { name?: string }).name === 'AbortError',
  )
})

test('an active unit without an authenticated Host reports starting, never ready', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: 9001 })
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
  assertCode(result, 0)
  assert.match(result.stdout, /^host=starting$/mu)
  assert.match(result.stdout, /^manager=unmanaged$/mu)
  assert.match(result.stdout, /^unit-state=active$/mu)
  assert.match(result.stdout, /^user-manager=available$/mu)
  assert.doesNotMatch(result.stdout, /^host=ready$/mu)
})

test('status treats a unit file the manager has not loaded as an installed but unloaded unit', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, { loadState: 'not-found', activeState: 'inactive', mainPid: 0 })
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
  assertCode(result, 0)
  assert.match(result.stdout, /^user-manager=available$/mu)
  assert.match(result.stdout, /^unit-state=not-found$/mu)
  assert.match(result.stdout, /^manager=unmanaged$/mu, 'an unloaded file is not systemd supervision')
  assert.match(result.stdout, /^host=stopped$/mu)
  assert.equal(existsSync(unit.path), true)
})

test('status reports a loaded failed unit with zero main pid as failed', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, { activeState: 'failed', mainPid: 0 })
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
  assertCode(result, 0)
  assert.match(result.stdout, /^unit-state=failed$/mu)
  assert.doesNotMatch(result.stdout, /^unit-state=inactive$/mu)
})

test('status reports an authenticated Host under a deactivating unit as uncertain while warm start still reuses it', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  const systemctl = unitSystemctl(unit.path, { activeState: 'deactivating', mainPid: record.hostPid })
  const status = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
  }))
  assertCode(status, 5, /TRANSITION_UNCERTAIN/u)
  assert.match(status.stdout, /^host=ready$/mu, 'the authenticated readiness stays truthful')
  assert.match(status.stdout, /^manager=unmanaged$/mu, 'a retiring unit cannot prove independent-process supervision')
  // Warm start asks only whether this authenticated Host can be reused. The
  // retiring manager definition is status diagnostics, not start admission.
  let ensured = 0
  const startSystemctl = unitSystemctl(unit.path, { activeState: 'deactivating', mainPid: record.hostPid })
  const start = await runDaemonControl({ verb: 'start' }, fx.profile, depsOf(fx, {
    systemctl: startSystemctl.run,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    ensureHost: async () => { ensured += 1; throw new Error('a warm start must not ensure another Host') },
  }))
  assertCode(start, 0)
  assert.equal(start.stdout, `profile=pi-tui\nhost=ready\ncompatibility=compatible\npid=${String(record.hostPid)}\ninstance=${record.instanceId.slice(0, 8)}\n`)
  assert.equal(start.stderr, '')
  assert.equal(ensured, 0)
  assert.deepEqual(startSystemctl.calls, [], 'warm start performs zero manager IO')
  assert.equal(existsSync(unit.path), true)
})

test('status reports an activating unit with no registry as starting, never stopped', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  // Real `systemctl show` shape: systemd accepted the start, no MainPID yet and
  // the Host has not published instance.json.
  const systemctl = unitSystemctl(unit.path, { activeState: 'activating', mainPid: 0 })
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
  assert.doesNotMatch(result.stdout, /^host=stopped$/mu, 'an activating unit is not a stopped Host')
  assert.match(result.stdout, /^host=starting$/mu)
  assert.match(result.stdout, /^unit-state=unknown$/mu)
  assert.match(result.stdout, /^manager=unmanaged$/mu)
})

test('restart stops and replaces an activating unit that has not published a Host', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const newRecord = recordOf(fx.scope, { instanceId: '44444444-4444-4444-8444-444444444444', hostPid: 6464 })
  const systemctl = unitSystemctl(unit.path, { activeState: 'activating', mainPid: 0, startPid: newRecord.hostPid })
  let stopped = false
  let ensured = 0
  let stoppedBeforeEnsure = false
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      const outcome = await systemctl.run(args)
      if (args.includes('stop')) stopped = true
      return outcome
    },
    readRecord: () => (ensured > 0 ? newRecord : undefined),
    inspectProcess: recordValue => (recordValue?.instanceId === newRecord.instanceId ? 'alive' : 'dead'),
    authenticate: async recordValue => ({ record: recordValue, cookie: 'c', identity: recordValue }),
    ensureHost: async () => {
      stoppedBeforeEnsure = stopped
      ensured += 1
      // The real public path starts the verified unit; model that manager call.
      await systemctl.run(['--user', '--no-pager', 'start', fx.unitName])
      return { record: newRecord, cookie: 'c', identity: newRecord }
    },
  }))
  assertCode(result, 0)
  assert.equal(ensured, 1)
  assert.equal(stoppedBeforeEnsure, true, 'the explicit restart must stop the activating unit before starting a new Host')
  assert.equal(systemctl.calls.some(args => args.includes('stop')), true, 'systemctl stop must be issued for the activating unit')
  assert.match(result.stdout, /^instance=44444444$/mu)
})

test('restart never starts after an activating unit stop fails', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, { activeState: 'activating', mainPid: 0, stopResult: exited(1) })
  let ensured = 0
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    ensureHost: async () => { ensured += 1; throw new Error('must not start a second Host') },
  }))
  assert(result.code !== 0, 'a failed stop must fail the restart')
  assert.equal(ensured, 0, 'restart must not start after an unconfirmed stop')
  assert.equal(systemctl.calls.some(args => args.includes('start')), false)
})

test('status reports an unconfirmed transitional unit state as unknown and nonzero', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, { activeState: 'deactivating', mainPid: 0 })
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
  assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
  assert.match(result.stdout, /^host=unknown$/mu)
  assert.doesNotMatch(result.stdout, /^host=stopped$/mu)
  assert.match(result.stdout, /^manager=unmanaged$/mu)
})

test('an activating unit that supervises the authenticated Host is verified systemd supervision', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  const systemctl = unitSystemctl(unit.path, { activeState: 'activating', mainPid: record.hostPid })
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
  }))
  // A start that has already converged onto the authenticated Host IS verified
  // systemd supervision: ready + systemd, not `unmanaged` and not uncertain.
  assertCode(result, 0)
  assert.match(result.stdout, /^host=ready$/mu)
  assert.match(result.stdout, /^manager=systemd$/mu)
})

test('an activating unit without a matching MainPID cannot claim the authenticated Host', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  for (const mainPid of [0, 9001]) {
    const systemctl = unitSystemctl(unit.path, { activeState: 'activating', mainPid })
    const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
      systemctl: systemctl.run,
      readRecord: () => record,
      inspectProcess: () => 'alive',
      authenticate: async () => ({ record, cookie: 'c', identity: record }),
    }))
    // The handshake really is Ready — the refusal is the supervision
    // attribution, which must make the COMMAND fail.
    assertCode(result, 3, /unit MainPID is not the authenticated Host/u)
    assert.match(result.stdout, /^host=ready$/mu, `MainPID=${String(mainPid)}: the Ready observation itself stays truthful`)
    assert.match(result.stdout, /^manager=unmanaged$/mu)
  }
})

test('a reloading unit or an unrecognized ActiveState stays uncertain beside a live Host', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  for (const activeState of ['reloading', 'maintenance']) {
    const systemctl = unitSystemctl(unit.path, { activeState, mainPid: record.hostPid })
    const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
      systemctl: systemctl.run,
      readRecord: () => record,
      inspectProcess: () => 'alive',
      authenticate: async () => ({ record, cookie: 'c', identity: record }),
    }))
    assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
    assert.match(result.stdout, /^host=ready$/mu, `${activeState}: the authenticated Host observation stays truthful`)
    assert.match(result.stdout, /^manager=unmanaged$/mu, `${activeState}: a transitional unit cannot prove independent-process supervision`)
  }
})

test('a unit file the manager has not loaded cannot claim a healthy live Host', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  const systemctl = unitSystemctl(unit.path, { loadState: 'not-found', activeState: 'inactive', mainPid: 0 })
  const deps = {
    systemctl: systemctl.run,
    readRecord: () => record,
    inspectProcess: () => 'alive' as const,
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
  }
  const status = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, deps))
  assertCode(status, 0)
  assert.match(status.stdout, /^host=ready$/mu)
  assert.match(status.stdout, /^manager=process$/mu)
  assert.match(status.stdout, /^unit-state=not-found$/mu)
  // ...and a warm start reuses that Host without touching any OS state.
  let ensured = 0
  const start = await runDaemonControl({ verb: 'start' }, fx.profile, depsOf(fx, {
    ...deps,
    ensureHost: async () => { ensured += 1; throw new Error('a healthy Host must be reused') },
  }))
  assertCode(start, 0)
  assert.equal(ensured, 0)
  assert.match(start.stdout, /^instance=11111111$/mu)
  assert.equal(systemctl.calls.some(args => args.includes('stop')), false)
  assert.equal(existsSync(unit.path), true, 'the unowned-by-manager file must stay untouched')
})

describe('explicit stop, restart and uninstall manage a deactivating or reloading unit with delayed kernel terminal', () => {
  test('reloading stop', async t => {
    const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    const unit = writeOwnedUnit(fx)
    const systemctl = unitSystemctl(unit.path, { activeState: 'reloading', mainPid: 4242 })
    let stopped = false
    const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
      systemctl: async args => {
        const outcome = await systemctl.run(args)
        if (args.includes('stop')) stopped = true
        return outcome
      },
      readKernel: pid => (stopped ? { kind: 'gone' } : linuxKernel(pid)),
      sleep: async () => {},
      now: () => 0,
    }))
    assertCode(result, 0)
    assert.match(result.stdout, /^host=stopped$/mu)
    assert.equal(systemctl.calls.some(args => args.includes('stop')), true)
  })

  test('deactivating restart waits for delayed kernel terminal after manager settles before ensureHost', async t => {
    const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    const unit = writeOwnedUnit(fx)
    const newRecord = recordOf(fx.scope, { instanceId: '66666666-6666-4666-8666-666666666666', hostPid: 6666 })
    const systemctl = unitSystemctl(unit.path, { activeState: 'deactivating', mainPid: 4242, startPid: newRecord.hostPid })
    let stopped = false
    let readsAfterStop = 0
    let oldTerminal = false
    let ensured = 0
    const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
      systemctl: async args => {
        const outcome = await systemctl.run(args)
        if (args.includes('stop')) stopped = true
        return outcome
      },
      readRecord: () => (ensured > 0 ? newRecord : undefined),
      inspectProcess: recordValue => (recordValue.instanceId === newRecord.instanceId && ensured > 0 ? 'alive' : 'dead'),
      authenticate: async recordValue => ({ record: recordValue, cookie: 'c', identity: recordValue }),
      readKernel: pid => {
        if (pid === 4242) {
          if (stopped) {
            readsAfterStop += 1
            if (readsAfterStop >= 3) {
              oldTerminal = true
              return { kind: 'gone' }
            }
          }
          return linuxKernel(4242)
        }
        return linuxKernel(pid)
      },
      ensureHost: async options => {
        assert.equal(stopped, true)
        assert.equal(oldTerminal, true)
        assert.ok(readsAfterStop >= 3)
        assert.equal(options.requiredNativeTarget?.kind, 'systemd')
        ensured += 1
        await systemctl.run(['--user', '--no-pager', 'start', fx.unitName])
        return { record: newRecord, cookie: 'c', identity: newRecord }
      },
      sleep: async () => {},
      now: () => 0,
    }))
    assertCode(result, 0)
    assert.equal(ensured, 1)
    assert.match(result.stdout, /^previous=none$/mu)
    assert.match(result.stdout, /^instance=66666666$/mu)
    assert.match(result.stdout, /^manager=systemd$/mu)
  })

  test('reloading uninstall awaits kernel terminal before removing unit', async t => {
    const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    const unit = writeOwnedUnit(fx)
    const systemctl = unitSystemctl(unit.path, { activeState: 'reloading', mainPid: 4242 })
    let stopped = false
    let readsAfterStop = 0
    let fileExistedAtLastLivePoll = false
    const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, depsOf(fx, {
      systemctl: async args => {
        const outcome = await systemctl.run(args)
        if (args.includes('stop')) stopped = true
        return outcome
      },
      readKernel: pid => {
        if (stopped) {
          readsAfterStop += 1
          if (readsAfterStop === 1) {
            fileExistedAtLastLivePoll = existsSync(unit.path)
            return linuxKernel(pid)
          }
          return { kind: 'gone' }
        }
        return linuxKernel(pid)
      },
      sleep: async () => {},
      now: () => 0,
    }))
    assertCode(result, 0)
    assert.equal(fileExistedAtLastLivePoll, true, 'unit file must stay on disk until kernel terminal check completes')
    assert.equal(existsSync(unit.path), false)
  })
})

describe('linux no-record native capture refuses changed PID/birth, allows stop before uncertain unknown-birth refusal, and accepts delayed same-birth zombie terminal', () => {
  test('refuses changed final MainPID with zero systemctl stop', async t => {
    const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    const unit = writeOwnedUnit(fx)
    const base = unitSystemctl(unit.path, { activeState: 'active', mainPid: 4242 })
    let shows = 0
    const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
      systemctl: async args => {
        if (args.includes('show')) {
          shows += 1
          if (shows >= 2) {
            return exited(0, `LoadState=loaded\nActiveState=active\nFragmentPath=${unit.path}\nDropInPaths=\nMainPID=5151\nUnitFileState=disabled\n`)
          }
        }
        return await base.run(args)
      },
      readKernel: pid => linuxKernel(pid),
    }))
    assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
    assert.equal(base.calls.some(args => args.includes('stop')), false)
  })

  test('refuses changed kernel startTicks on same numeric MainPID with zero systemctl stop', async t => {
    const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    const unit = writeOwnedUnit(fx)
    const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: 4242 })
    let reads = 0
    const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
      systemctl: systemctl.run,
      readKernel: pid => {
        reads += 1
        return linuxKernel(pid, reads === 1 ? '100' : '999')
      },
    }))
    assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
    assert.equal(systemctl.calls.some(args => args.includes('stop')), false)
  })

  test('issues verified native stop once then refuses restart as uncertain when both-unknown birth leaves process unproven', async t => {
    const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    const unit = writeOwnedUnit(fx)
    const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: 4242 })
    let ensures = 0
    const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
      systemctl: systemctl.run,
      readKernel: () => ({ kind: 'unknown', code: 'ACCESS_DENIED' }),
      ensureHost: async () => { ensures += 1; throw new Error('must not start on unknown kernel') },
      sleep: async () => {},
      now: () => 0,
    }))
    assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
    assert.match(result.stderr, /Host stop may already be committed/u)
    assert.equal(systemctl.calls.filter(args => args.includes('stop')).length, 1)
    assert.equal(ensures, 0)
  })

  test('captures final MainPID from activating PID=0 and accepts delayed same-birth Linux zombie as terminal before start', async t => {
    const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    const unit = writeOwnedUnit(fx)
    const newRecord = recordOf(fx.scope, { instanceId: '77777777-7777-4777-8777-777777777777', hostPid: 7777 })
    const base = unitSystemctl(unit.path, { activeState: 'activating', mainPid: 0, startPid: newRecord.hostPid })
    let shows = 0
    let stopped = false
    let readsAfterStop = 0
    let terminalZombieObserved = false
    let ensured = 0
    const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
      systemctl: async args => {
        if (args.includes('show')) {
          shows += 1
          if (shows === 2 && !stopped) {
            return exited(0, `LoadState=loaded\nActiveState=active\nFragmentPath=${unit.path}\nDropInPaths=\nMainPID=5151\nUnitFileState=disabled\n`)
          }
        }
        const outcome = await base.run(args)
        if (args.includes('stop')) stopped = true
        return outcome
      },
      readRecord: () => (ensured > 0 ? newRecord : undefined),
      inspectProcess: recordValue => (recordValue.instanceId === newRecord.instanceId && ensured > 0 ? 'alive' : 'dead'),
      authenticate: async recordValue => ({ record: recordValue, cookie: 'c', identity: recordValue }),
      readKernel: pid => {
        if (pid === 5151) {
          if (stopped) {
            readsAfterStop += 1
            if (readsAfterStop >= 2) {
              terminalZombieObserved = true
              return linuxKernel(5151, '555', 'Z')
            }
          }
          return linuxKernel(5151, '555', 'S')
        }
        return linuxKernel(pid)
      },
      ensureHost: async () => {
        assert.equal(stopped, true)
        assert.equal(terminalZombieObserved, true)
        assert.ok(readsAfterStop >= 2)
        ensured += 1
        await base.run(['--user', '--no-pager', 'start', fx.unitName])
        return { record: newRecord, cookie: 'c', identity: newRecord }
      },
      sleep: async () => {},
      now: () => 0,
    }))
    assertCode(result, 0)
    assert.equal(ensured, 1)
    assert.match(result.stdout, /^previous=none$/mu)
    assert.match(result.stdout, /^instance=77777777$/mu)
  })
})

test('a rejected systemctl stop is not reported as a committed action', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: 4242, stopResult: exited(1, '', 'rejected') })
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    readKernel: pid => linuxKernel(pid),
  }))
  assertCode(result, 4, /could not stop the unit/u)
  assert.doesNotMatch(result.stderr, /may already be committed|Run daemon status/u,
    'the manager rejected stop before a committed stop request was observed')
  assert.doesNotMatch(result.stderr, /may interrupt a running Session/u)
  assert.equal(existsSync(unit.path), true)
})

test('an active unit that accepts stop but misses its deadline reports committed-but-unconfirmed', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const activeState = 'active'
  let stopCalls = 0
  const systemctl = async (args: readonly string[]): Promise<SystemctlResult> => {
    if (args.includes('stop')) stopCalls += 1
    return exited(0, [
      'LoadState=loaded',
      `ActiveState=${activeState}`,
      `FragmentPath=${unit.path}`,
      'DropInPaths=',
      `MainPID=${activeState === 'active' ? '4242' : '0'}`,
      'UnitFileState=disabled',
      '',
    ].join('\n'))
  }
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    systemctl,
    readKernel: pid => linuxKernel(pid),
    stopTimeoutMs: 1,
  }))
  assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
  assert.match(result.stderr, /stop may already be committed; final verification failed/u)
  assert.match(result.stderr, /Run daemon status before retrying/u)
  assert.match(result.stderr, /may interrupt a running Session/u)
  assert.equal(stopCalls, 1, 'systemd accepted the stop request before the confirmation timeout')
})

test('post-stop manager query failure retains ownership refusal and recovery guidance', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const fake = unitSystemctl(unit.path, { activeState: 'active', mainPid: 4242 })
  let stopCalls = 0
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      if (args.includes('stop')) stopCalls += 1
      if (args.includes('show') && stopCalls > 0) {
        return exited(0, 'LoadState=loaded\nActiveState=inactive\nFragmentPath=/foreign.service\nDropInPaths=\nMainPID=0\n')
      }
      return fake.run(args)
    },
    readKernel: pid => linuxKernel(pid),
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.equal(stopCalls, 1)
  assert.match(result.stderr, /stop may already be committed; final verification failed/u)
  assert.match(result.stderr, /Run daemon status before retrying/u)
  assert.match(result.stderr, /may interrupt a running Session/u)
  assert.equal(existsSync(unit.path), true)
})

describe('completed start and restart requests report an unconfirmed expected result without retrying', () => {
  for (const verb of ['start', 'restart'] as const) {
    test(verb, async t => {
      const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
      if (reason) t.skip(reason)
      const fx = fixture(t)
      const old = recordOf(fx.scope)
      let oldAlive = verb === 'restart'
      let ensured = 0
      let signals = 0
      const result = await runDaemonControl({ verb }, fx.profile, depsOf(fx, {
        readRecord: () => (ensured > 0 || (verb === 'restart' && oldAlive) ? old : undefined),
        inspectProcess: () => (verb === 'restart' && (oldAlive || ensured > 0) ? 'alive' : 'dead'),
        authenticate: async record => ({ record, cookie: 'c', identity: record }),
        readCmdline: () => `node\0${join(fx.profile.packageRoot, 'dist', 'local-host.mjs')}\0`,
        readStarttime: () => oldAlive ? old.hostStarttime : undefined,
        kill: () => { signals += 1; oldAlive = false },
        ensureHost: async () => { ensured += 1; return { record: old, cookie: 'c', identity: old } },
        sleep: async () => {},
        now: () => 0,
      }))
      assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
      assert.equal(ensured, 1)
      assert.equal(signals, verb === 'restart' ? 1 : 0)
      assert.match(result.stderr, /may already be committed; final verification failed/u)
      assert.match(result.stderr, /Run daemon status before retrying/u)
      assert.match(result.stderr, verb === 'start' ? /no longer alive/u : /did not produce a new Host instance/u)
      assert.match(result.stderr, /daemon status.*daemon logs.*daemon port auto.*daemon port <number>/u,
        'start/restart transition-uncertain failures carry the conditional recovery guidance')
      assert.equal(result.stdout, '')
    })
  }
})

test('an inactive owned unit with no Host is stopped without scanning a damaged install', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  writeFileSync(unit.path, withRetiredUnitMetadata(unit.content), { mode: 0o600 })
  symlinkSync(join(fx.profile.home, 'missing-payload.mjs'), join(fx.profile.packageRoot, 'dist', 'broken.mjs'))
  const systemctl = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0 })
  const status = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
  assertCode(status, 0)
  assert.match(status.stdout, /^host=stopped$/mu)
  assert.match(status.stdout, /^manager=unmanaged$/mu)
  assert.match(status.stdout, /^unit-state=inactive$/mu)
  assert.match(status.stdout, /^compatibility=none$/mu)
  assert.equal(status.stderr, '', 'service metadata is not a build-comparison target')
  const stop = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(stop, 0)
  assert.equal(systemctl.calls.some(args => args.includes('stop')), false, 'an inactive unit needs no stop call')
  assert.equal(existsSync(unit.path), true, 'stop must never remove the unit file')
})

test('a live Host that fails the authenticated handshake is unresponsive with unknown compatibility', async t => {
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => { throw new LocalScopeError('HOST_AUTH_FAILED', 'no cookie') },
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.match(result.stdout, /^host=unresponsive$/mu)
  assert.match(result.stdout, /^compatibility=unknown$/mu)
  assert.doesNotMatch(result.stdout, /^host=stopped$/mu)
})

test('stop acts on a verified unit without Host authentication, metadata reads, or a PID signal', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: record.hostPid })
  const meta = trackedBrokenMetadataProfile(fx, { label: 'verified unit stop' })
  let stopped = false
  let signals = 0
  let authCalls = 0
  const systemctlRun = async (args: readonly string[]): Promise<SystemctlResult> => {
    const result = await systemctl.run(args)
    if (args.includes('stop')) stopped = true
    return result
  }
  const result = await runDaemonControl({ verb: 'stop' }, meta.profile, depsOf(fx, {
    systemctl: systemctlRun,
    readRecord: () => (stopped ? undefined : record),
    inspectProcess: () => (stopped ? 'dead' : 'alive'),
    authenticate: async r => { authCalls += 1; return { record: r, cookie: 'c', identity: r } },
    kill: () => { signals += 1 },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^host=stopped$/mu)
  assert.match(result.stderr, /may interrupt a running Session/u)
  assert.equal(systemctl.calls.some(args => args.includes('stop')), true, 'the verified unit must be stopped through the manager')
  assert.equal(signals, 0, 'native supervision never authorizes a PID signal')
  assert.equal(authCalls, 0, 'native stop must not call authenticate')
  assert.equal(meta.packageReads(), 0)
  assert.equal(meta.dshReads(), 0)
  assert.equal(existsSync(unit.path), true, 'stop must not remove the unit file')
})

test('stop refuses a mismatched unit MainPID even when the conflicting live record publishes during initial manager query', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  let conflictingRecord: LocalInstanceRecord | undefined
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: 9999 })
  let signals = 0
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      const outcome = await systemctl.run(args)
      // Simulate an ordinary Client publishing a live Host while the initial
      // manager query is in flight: initial record inspection must observe it.
      if (args.includes('show')) conflictingRecord = record
      return outcome
    },
    readRecord: () => conflictingRecord,
    inspectProcess: () => (conflictingRecord !== undefined ? 'alive' : 'dead'),
    authenticate: async () => { throw new LocalScopeError('HOST_AUTH_FAILED', 'tampered launch material') },
    kill: () => { signals += 1 },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.equal(systemctl.calls.some(args => args.includes('stop')), false, 'a mismatched unit is not the authenticated Host target')
  assert.equal(signals, 0, 'a mismatched target is never PID-signalled')
})

test('stop acts on a verified unit when the live Host protocol is incompatible', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope, { protocol: 'dsh-pi-tui/local/0' as typeof LOCAL_PROTOCOL })
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: record.hostPid })
  let stopped = false
  let signals = 0
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      const outcome = await systemctl.run(args)
      if (args.includes('stop')) stopped = true
      return outcome
    },
    readRecord: () => (stopped ? undefined : record),
    inspectProcess: () => (stopped ? 'dead' : 'alive'),
    authenticate: async () => { throw new Error('incompatible Host must not be authenticated') },
    kill: () => { signals += 1 },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^host=stopped$/mu)
  assert.equal(systemctl.calls.some(args => args.includes('stop')), true)
  assert.equal(signals, 0, 'incompatible supervision is never a PID signal')
})

test('stop refuses an incompatible Host whose unit MainPID differs', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope, { protocol: 'dsh-pi-tui/local/0' as typeof LOCAL_PROTOCOL })
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: 9999 })
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    kill: () => { throw new Error('must not signal') },
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.equal(systemctl.calls.some(args => args.includes('stop')), false)
})

test('restart replaces a verified incompatible Host after stopping its unit', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const oldRecord = recordOf(fx.scope, { protocol: 'dsh-pi-tui/local/0' as typeof LOCAL_PROTOCOL })
  const newRecord = recordOf(fx.scope, { instanceId: '55555555-5555-4555-8555-555555555555', hostPid: 6565 })
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: oldRecord.hostPid, startPid: newRecord.hostPid })
  let stopped = false
  let ensured = 0
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      const outcome = await systemctl.run(args)
      if (args.includes('stop')) stopped = true
      return outcome
    },
    readRecord: () => (stopped ? (ensured > 0 ? newRecord : undefined) : oldRecord),
    inspectProcess: recordValue => (recordValue?.instanceId === newRecord.instanceId ? 'alive' : stopped ? 'dead' : 'alive'),
    authenticate: async recordValue => {
      if (recordValue.protocol !== LOCAL_PROTOCOL) throw new LocalScopeError('HOST_PROTOCOL_INCOMPATIBLE', 'different runtime')
      return { record: recordValue, cookie: 'c', identity: recordValue }
    },
    ensureHost: async () => {
      ensured += 1
      await systemctl.run(['--user', '--no-pager', 'start', fx.unitName])
      return { record: newRecord, cookie: 'c', identity: newRecord }
    },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(ensured, 1)
  assert.equal(systemctl.calls.some(args => args.includes('stop')), true)
  assert.equal(systemctl.calls.some(args => args.includes('start')), true, 'the unit is started again through the manager')
  assert.match(result.stdout, /^instance=55555555$/mu)
})

test('uninstall removes a verified incompatible Host unit', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope, { protocol: 'dsh-pi-tui/local/0' as typeof LOCAL_PROTOCOL })
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: record.hostPid })
  let stopped = false
  const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      const outcome = await systemctl.run(args)
      if (args.includes('stop')) stopped = true
      return outcome
    },
    readRecord: () => (stopped ? undefined : record),
    inspectProcess: () => (stopped ? 'dead' : 'alive'),
    authenticate: async () => { throw new Error('incompatible Host must not be authenticated') },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(existsSync(unit.path), false)
  assert.equal(systemctl.calls.some(args => args.includes('stop')), true)
})

const INCOMPATIBLE_HOSTS: ReadonlyArray<readonly [string, Partial<LinuxLocalInstanceRecord>]> = [
  ['protocol', { protocol: 'dsh-pi-tui/local/0' as typeof LOCAL_PROTOCOL }],
  ['DSH runtime', { dshVersion: '0.1.0' }],
]

for (const [kind, overrides] of INCOMPATIBLE_HOSTS) {
  test(`status reports an authenticated Host with a different ${kind} as incompatible, never ready or stopped`, async t => {
    const fx = fixture(t)
    const record = recordOf(fx.scope, overrides)
    const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
      readRecord: () => record,
      inspectProcess: () => 'alive',
      authenticate: async () => ({ record, cookie: 'c', identity: record }),
      observeAcpStatus: async () => { throw new Error('an incompatible Host never receives the business ACP request') },
    }))
    assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
    assert.match(result.stdout, /^host=incompatible$/mu)
    assert.match(result.stdout, /^compatibility=incompatible$/mu)
    assert.match(result.stdout, /^manager=process$/mu, 'the proven independent process is attributed truthfully')
    assert.match(result.stdout, /^acp=unavailable$/mu)
    assert.doesNotMatch(result.stdout, /acp-socket=/u)
  })
}

test('status of an incompatible Host that cannot prove its identity reports the authentication failure and no supervisor', async t => {
  const fx = fixture(t)
  const record = recordOf(fx.scope, { dshVersion: '0.1.0' })
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => { throw new LocalScopeError('HOST_AUTH_FAILED', 'launch material rejected') },
  }))
  assertCode(result, 3, /launch material rejected/u)
  assert.match(result.stdout, /^host=incompatible$/mu)
  assert.match(result.stdout, /^compatibility=incompatible$/mu)
  assert.match(result.stdout, /^manager=unmanaged$/mu)
  assert.match(result.stdout, /^acp=unavailable$/mu)
})

test('an unreadable registry is nonzero with an unknown Host, never stopped', async t => {
  const fx = fixture(t)
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    readRecord: () => { throw new LocalScopeError('LOCAL_FILE_UNSAFE', 'registry is unsafe') },
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.match(result.stdout, /^host=unknown$/mu)
  assert.match(result.stdout, /^compatibility=unknown$/mu)
  assert.doesNotMatch(result.stdout, /^host=stopped$/mu)
})

test('a live independent Host beside an inactive unit is process-supervised, not systemd', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  const systemctl = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0 })
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^host=ready$/mu)
  assert.match(result.stdout, /^manager=process$/mu)
})

test('a user-manager query error is nonzero and never reported as stopped', async t => {
  const fx = fixture(t)
  writeOwnedUnit(fx)
  const systemctl = unitSystemctl(join(fx.unitDir, fx.unitName), {
    unitPathResult: exited(1, '', 'Failed to connect to bus: Connection refused'),
  })
  const broken = async (args: readonly string[]): Promise<SystemctlResult> => {
    if (args.includes('show')) return exited(1, '', 'Failed to connect to bus: Connection refused')
    return await systemctl.run(args)
  }
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, { systemctl: broken }))
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.match(result.stdout, /^user-manager=error$/mu)
  assert.match(result.stdout, /^host=unknown$/mu)
  assert.match(result.stdout, /^compatibility=unknown$/mu)
})

test('a compatible live Host is attributed to the verified active unit and reports ready', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: record.hostPid })
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^host=ready$/mu)
  assert.match(result.stdout, /^manager=systemd$/mu)
  assert.match(result.stdout, /^compatibility=compatible$/mu)
  assert.match(result.stdout, /^pid=4242$/mu)
  assert.match(result.stdout, /^instance=11111111$/mu)
})

test('an active unit whose MainPID is not the authenticated Host is refused', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: 777 })
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.match(result.stdout, /^manager=unmanaged$/mu)
})

test('a different Host build and damaged unused payload keep the authenticated Host compatible', async t => {
  const fx = fixture(t)
  const record = recordOf(fx.scope, { buildId: 'f'.repeat(64) })
  symlinkSync(join(fx.profile.home, 'missing-payload.mjs'), join(fx.profile.packageRoot, 'dist', 'broken.mjs'))
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^host=ready$/mu)
  assert.match(result.stdout, /^compatibility=compatible$/mu)
  assert.match(result.stdout, /^pid=4242$/mu)
  assert.match(result.stdout, /^instance=11111111$/mu)
  assert.equal(result.stderr, '', 'compatibility does not scan or warn about installed bytes')
})

test('a foreign or unsafe unit file is refused and still reports an authenticated Host', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  writeFileSync(unit.path, unit.content.replace('X-DshPiTuiOwner=local-host-manager-v1', 'X-DshPiTuiOwner=someone-else'), { mode: 0o600 })
  const record = recordOf(fx.scope)
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.match(result.stdout, /^host=ready$/mu, 'the authenticated Host observation stays truthful')
  assert.match(result.stdout, /^manager=unmanaged$/mu, 'a foreign unit leaves no verified supervision attribution')
})

test('a user-linked unit with Profile metadata is followed for status', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const real = join(fx.unitDir, 'real.service')
  writeFileSync(real, unit.content, { mode: 0o600 })
  unlinkSync(unit.path)
  symlinkSync(real, unit.path)
  const systemctl = unitSystemctl(real)
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
  assertCode(result, 0)
  assert.match(result.stdout, /^user-manager=available$/mu)
})

test('a genuinely unsupported platform exits 3 before touching the filesystem', async t => {
  const fx = fixture(t)
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, { platform: 'aix' })
  assertCode(result, 3, /UNSUPPORTED_PLATFORM/u)
  assert.equal(existsSync(fx.scope.dir), false, 'an unsupported platform must not create the scope')
})

test('win32 plain install refuses before scope or manager IO and points to --autostart', async t => {
  const fx = fixture(t)
  const calls: string[][] = []
  const deps: DaemonControlDeps = {
    platform: 'win32',
    systemctl: async args => { calls.push([...args]); return exited(0) },
  }
  const result = await runDaemonControl({ verb: 'install' }, fx.profile, deps)
  assertCode(result, 3, /UNSUPPORTED_PLATFORM/u)
  assert.match(result.stderr, /--autostart/u)
  assert.equal(result.stdout, '')
  assert.deepEqual(calls, [], 'a Windows plain install must never probe a POSIX manager')
  assert.equal(existsSync(fx.scope.dir), false, 'a refused Windows plain install must not create the scope')
})

// ── darwin (macOS): process-only management ─────────────────────────────────

test('darwin status with no Host reports the fixed no-unit facts without touching the filesystem', async t => {
  const reason = DARWIN_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const systemctlCalls: string[][] = []
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, darwinDepsOf(fx, {
    systemctl: async args => { systemctlCalls.push([...args]); return exited(0) },
    launchctl: async () => { throw new Error('no installed plist means NO launchctl call') },
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^manager=unmanaged$/mu)
  assert.match(result.stdout, /^user-manager=not-checked$/mu)
  assert.match(result.stdout, /^host=stopped$/mu)
  assert.match(result.stdout, /^unit=none$/mu)
  assert.match(result.stdout, /^unit-state=not-found$/mu)
  assert.match(result.stdout, /^compatibility=none$/mu)
  assert.deepEqual(systemctlCalls, [], 'macOS never probes a systemd user manager')
  assert.equal(existsSync(fx.scope.dir), false, 'status must never create the scope run directory')
  assert.equal(existsSync(join(fx.accountHome, '.dsh-pi-tui')), false, 'status must never create the Darwin seat chain')
})

test('darwin status never inspects an installed systemd unit file', async t => {
  const reason = DARWIN_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedUnit(fx)
  const systemctlCalls: string[][] = []
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, darwinDepsOf(fx, {
    systemctl: async args => { systemctlCalls.push([...args]); return exited(0) },
    launchctl: async () => { throw new Error('a systemd unit file is not a launchd unit') },
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^unit=none$/mu)
  assert.match(result.stdout, /^unit-state=not-found$/mu)
  assert.match(result.stdout, /^manager=unmanaged$/mu)
  assert.deepEqual(systemctlCalls, [], 'a Linux unit file is not a macOS unit fact')
})

test('darwin status reports an authenticated Host as process-supervised with no unit facts', async t => {
  const reason = DARWIN_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = darwinRecordOf(fx.scope)
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, darwinDepsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    launchctl: async () => { throw new Error('an independent Host needs no launchctl query') },
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^host=ready$/mu)
  assert.match(result.stdout, /^manager=process$/mu)
  assert.match(result.stdout, /^user-manager=not-checked$/mu)
  assert.match(result.stdout, /^unit=none$/mu)
  assert.match(result.stdout, /^compatibility=compatible$/mu)
  assert.match(result.stdout, /^pid=4242$/mu)
  assert.match(result.stdout, /^instance=11111111$/mu)
})

test('darwin logs reads actual fixed files and keeps content when another fixed source fails', async t => {
  const reason = DARWIN_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const fixed = launchdLogPaths(fx.scope.dir)
  mkdirSync(fx.scope.dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(fx.scope.dir, 'host.log'), 'token=SECRET host line\n', { mode: 0o600 })
  writeFileSync(fixed.stdout, 'launchd stdout line\n', { mode: 0o600 })
  const sentinel = join(fx.profile.home, 'stderr-sentinel.log')
  writeFileSync(sentinel, 'SYMLINK_TARGET_SECRET\n', { mode: 0o600 })
  symlinkSync(sentinel, fixed.stderr)
  const result = await runDaemonControl({ verb: 'logs', lines: 20 }, fx.profile, darwinDepsOf(fx, {
    readRecord: () => { throw new Error('logs must not read a Host record') },
    inspectProcess: () => { throw new Error('logs must not inspect a Host process') },
    authenticate: async () => { throw new Error('logs must not authenticate a Host') },
    launchctl: async () => { throw new Error('logs must not query launchctl') },
    journal: async () => { throw new Error('macOS has no systemd journal source') },
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^\[dsh-pi-tui daemon: host\.log\]$/mu)
  assert.match(result.stdout, /^\[dsh-pi-tui daemon: launchd stdout\]$/mu)
  assert.doesNotMatch(result.stdout, /launchd stderr|SECRET/u)
  assert.match(result.stdout, /host line/u)
  assert.match(result.stdout, /launchd stdout line/u)
  assert.match(result.stderr, /launchd stderr unavailable/u)
})

test('darwin install writes one owned LaunchAgent without observing or controlling a Host', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchd(fx, { loaded: false })
  const result = await runDaemonControl({ verb: 'install' }, fx.profile, darwinDepsOf(fx, {
    launchctl: launchctl.run,
    readRecord: () => { throw new Error('install must never read a Host record') },
    inspectProcess: () => { throw new Error('install must never inspect a Host process') },
    authenticate: async () => { throw new Error('install must never authenticate a Host') },
    ensureHost: async () => { throw new Error('install must never start a Host') },
  }))
  assertCode(result, 0)
  assert.equal(result.stdout, `profile=pi-tui\nunit=${buildLaunchdLabel(fx.scope.scopeId)}\n`)
  assert.equal(result.stderr, '')
  assert.equal(existsSync(launchdPlistPathOf(fx)), true, 'install must write the owned plist')
  assert.equal(statSync(launchdPlistPathOf(fx)).mode & 0o777, 0o600)
  assert.equal(existsSync(fx.scope.dir), false, 'install must not create the profile runtime scope')
  assert.equal(launchctl.calls.some(args => args[0] === 'bootstrap' || args[0] === 'kickstart' || args[0] === 'bootout'), false,
    'install never starts or stops a job')
  assert.equal(existsSync(join(fx.unitDir, fx.unitName)), false, 'macOS must not write a systemd unit')
})

test('darwin install --autostart prepares the private scope and both default log sinks before the plist', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchd(fx, { loaded: false })
  const result = await runDaemonControl({ verb: 'install', autostart: true }, fx.profile, darwinDepsOf(fx, {
    launchctl: launchctl.run,
    readRecord: () => { throw new Error('install must never read a Host record') },
    inspectProcess: () => { throw new Error('install must never inspect a Host process') },
    authenticate: async () => { throw new Error('install must never authenticate a Host') },
    ensureHost: async () => { throw new Error('install must never start a Host') },
  }))
  assertCode(result, 0)
  assert.equal(result.stdout, `profile=pi-tui\nunit=${buildLaunchdLabel(fx.scope.scopeId)}\n`)
  assert.equal(result.stderr, '')
  assert.equal(statSync(fx.scope.dir).mode & 0o777, 0o700, 'the login-startup definition needs the real private profile scope')
  const logs = launchdLogPaths(fx.scope.dir)
  assert.equal(statSync(logs.stdout).mode & 0o777, 0o600)
  assert.equal(statSync(logs.stderr).mode & 0o777, 0o600)
  const content = readFileSync(launchdPlistPathOf(fx), 'utf8')
  // The native plist decoder is the authority for what launchd will run.
  const decoded = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', launchdPlistPathOf(fx)], { encoding: 'utf8', timeout: 5_000 })
  assert.equal(decoded.status, 0, decoded.stderr)
  const plist = JSON.parse(decoded.stdout) as { RunAtLoad?: boolean; KeepAlive?: { SuccessfulExit?: boolean } }
  assert.equal(plist.RunAtLoad, true)
  assert.deepEqual(plist.KeepAlive, { SuccessfulExit: false })
  assert.match(content, new RegExp(`<string>${fx.scope.dshHome}</string>`, 'u'), 'the official anchors are still written')
  assert.equal(launchctl.calls.some(args => args[0] === 'bootstrap' || args[0] === 'kickstart' || args[0] === 'bootout'), false,
    'a login-startup opt-in never loads or starts the job itself')
  assert.equal(existsSync(join(fx.unitDir, fx.unitName)), false, 'macOS must not write a systemd unit')
})

test('darwin install --autostart refuses an unprepared log sink and publishes no plist', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  mkdirSync(fx.scope.dir, { recursive: true, mode: 0o700 })
  // A directory where the fixed private sink must be a regular 0600 file.
  mkdirSync(launchdLogPaths(fx.scope.dir).stdout, { mode: 0o700 })
  const launchctl = fakeLaunchd(fx, { loaded: false })
  const result = await runDaemonControl({ verb: 'install', autostart: true }, fx.profile, darwinDepsOf(fx, { launchctl: launchctl.run }))
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.equal(result.stdout, '')
  assert.equal(existsSync(launchdPlistPathOf(fx)), false, 'an unprepared log input must never publish a broken definition')
})

test('daemon install --autostart is refused on unsupported platforms before any scope or manager IO', async t => {
  const fx = fixture(t)
  const systemctlCalls: string[][] = []
  const launchctlCalls: string[][] = []
  for (const platform of ['freebsd'] as const) {
    const result = await runDaemonControl({ verb: 'install', autostart: true }, fx.profile, {
      platform,
      uid: process.getuid?.() ?? 1000,
      unitDir: fx.unitDir,
      darwinAccountHome: fx.accountHome,
      systemctl: async args => { systemctlCalls.push([...args]); return exited(0) },
      launchctl: async args => { launchctlCalls.push([...args]); return exitedLaunchctl(0) },
      readRecord: () => { throw new Error('a refused option must never read a Host record') },
      inspectProcess: () => { throw new Error('a refused option must never inspect a Host process') },
      authenticate: async () => { throw new Error('a refused option must never authenticate a Host') },
      ensureHost: async () => { throw new Error('a refused option must never start a Host') },
    })
    assertCode(result, 3, /UNSUPPORTED_PLATFORM/u)
    assert.equal(result.stdout, '')
  }
  assert.deepEqual(systemctlCalls, [], 'a refused --autostart never probes the systemd user manager')
  assert.deepEqual(launchctlCalls, [], 'a refused --autostart never probes launchd')
  assert.equal(existsSync(fx.scope.dir), false, 'a refused --autostart must not create the profile runtime scope')
  assert.equal(existsSync(launchdPlistPathOf(fx)), false)
  assert.equal(existsSync(launchdLogPaths(fx.scope.dir).stdout), false)
})

test('darwin install is idempotent and refuses a same-label job from another source', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchd(fx, { loaded: false })
  const deps = darwinDepsOf(fx, {
    launchctl: launchctl.run,
    readRecord: () => { throw new Error('install must never read a Host record') },
    inspectProcess: () => { throw new Error('install must never inspect a Host process') },
    authenticate: async () => { throw new Error('install must never authenticate a Host') },
  })
  const first = await runDaemonControl({ verb: 'install' }, fx.profile, deps)
  assertCode(first, 0)
  assert.equal(first.stdout, `profile=pi-tui\nunit=${buildLaunchdLabel(fx.scope.scopeId)}\n`)
  const content = readFileSync(launchdPlistPathOf(fx), 'utf8')
  const second = await runDaemonControl({ verb: 'install' }, fx.profile, deps)
  assertCode(second, 0)
  assert.equal(second.stdout, first.stdout)
  assert.equal(readFileSync(launchdPlistPathOf(fx), 'utf8'), content, 'a repeat install never rewrites the owned plist')

  // A custom user definition: --autostart must preserve it and say so.
  const edited = `${content}\n<!-- user runtime edit -->\n`
  writeFileSync(launchdPlistPathOf(fx), edited, { mode: 0o600 })
  const flagged = await runDaemonControl({ verb: 'install', autostart: true }, fx.profile, deps)
  assertCode(flagged, 0)
  assert.equal(flagged.stdout, first.stdout, 'the success stdout stays the exact two lines')
  assert.match(flagged.stderr, /existing definition preserved; --autostart applies only to a new installation/u)
  assert.match(flagged.stderr, /run "daemon uninstall" then "daemon install --autostart" to recreate it/u)
  assert.equal(readFileSync(launchdPlistPathOf(fx), 'utf8'), edited, 'a flagged reuse never rewrites user bytes')
  assert.equal(existsSync(fx.scope.dir), false, 'a flagged reuse creates no runtime scope or log sink')
  // An existing historical log is retained, never truncated by a reuse.
  mkdirSync(fx.scope.dir, { recursive: true, mode: 0o700 })
  const retained = launchdLogPaths(fx.scope.dir).stdout
  writeFileSync(retained, 'previous launchd history\n', { mode: 0o600 })
  const reusedAgain = await runDaemonControl({ verb: 'install', autostart: true }, fx.profile, deps)
  assertCode(reusedAgain, 0)
  assert.equal(readFileSync(retained, 'utf8'), 'previous launchd history\n')
  assert.equal(existsSync(launchdLogPaths(fx.scope.dir).stderr), false, 'a reuse creates no new log sink')

  const foreignFx = fixture(t)
  const foreignPath = join(foreignFx.accountHome, 'foreign.plist')
  writeFileSync(foreignPath, '<?xml?><plist/>', { mode: 0o600 })
  const foreignLaunchctl = fakeLaunchd(foreignFx, { loaded: true, path: foreignPath })
  const refused = await runDaemonControl({ verb: 'install' }, foreignFx.profile, darwinDepsOf(foreignFx, { launchctl: foreignLaunchctl.run }))
  assertCode(refused, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.equal(existsSync(launchdPlistPathOf(foreignFx)), false, 'no plist is written while a foreign job owns the label')
})

test('darwin status claims launchd only when the real job PID is the authenticated Host', async t => {
  const reason = DARWIN_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedLaunchd(fx)
  const record = darwinRecordOf(fx.scope)
  const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', pid: record.hostPid })
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, darwinDepsOf(fx, {
    launchctl: launchctl.run,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^manager=launchd$/mu)
  assert.match(result.stdout, /^user-manager=available$/mu)
  assert.match(result.stdout, new RegExp(`^unit=${buildLaunchdLabel(fx.scope.scopeId)}$`, 'mu'))
  assert.match(result.stdout, /^unit-state=running$/mu)
  assert.match(result.stdout, /^host=ready$/mu)
  assert.match(result.stdout, /^pid=4242$/mu)
})

test('darwin status refuses a launchd PID that is not the authenticated Host without claiming launchd', async t => {
  const reason = DARWIN_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedLaunchd(fx)
  const record = darwinRecordOf(fx.scope)
  const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', pid: 5151 })
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, darwinDepsOf(fx, {
    launchctl: launchctl.run,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.match(result.stdout, /^manager=unmanaged$/mu)
  assert.match(result.stdout, /^host=ready$/mu)
  assert.doesNotMatch(result.stdout, /^manager=(?:launchd|process)$/mu)
})

test('darwin status reports a loaded not-running job as stopped and never as launchd supervision', async t => {
  const reason = DARWIN_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedLaunchd(fx)
  const launchctl = fakeLaunchd(fx, { loaded: true, state: 'not running' })
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, darwinDepsOf(fx, { launchctl: launchctl.run }))
  assertCode(result, 0)
  assert.match(result.stdout, /^manager=unmanaged$/mu)
  assert.match(result.stdout, /^host=stopped$/mu)
  assert.match(result.stdout, /^unit-state=not-running$/mu)
  assert.match(result.stdout, /^compatibility=none$/mu)
  assert.match(result.stdout, new RegExp(`^unit=${buildLaunchdLabel(fx.scope.scopeId)}$`, 'mu'))
})

test('darwin status fails closed when the loaded job does not match the installed plist', async t => {
  const reason = DARWIN_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedLaunchd(fx)
  const record = darwinRecordOf(fx.scope)
  const launchctl = fakeLaunchd(fx, {
    loaded: true,
    state: 'running',
    pid: record.hostPid,
    environment: { DSH_HOME: '/other', SPLIT_PROCESS_DSH_ANCHOR: '/other', SPLIT_PROCESS_PROFILE: 'other' },
  })
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, darwinDepsOf(fx, {
    launchctl: launchctl.run,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.match(result.stdout, /^manager=unmanaged$/mu)
  assert.match(result.stdout, /^host=ready$/mu)
})

test('darwin stop boots out only the verified job and proves the old kernel identity gone', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedLaunchd(fx)
  const record = darwinRecordOf(fx.scope)
  let alive = true
  let kernelReads = 0
  const signals: NodeJS.Signals[] = []
  const launchctl = fakeLaunchd(fx, {
    loaded: true,
    state: 'running',
    pid: record.hostPid,
    onBootout: () => { alive = false },
  })
  const meta = trackedBrokenMetadataProfile(fx, { label: 'darwin launchd stop' })
  let authCalls = 0
  const result = await runDaemonControl({ verb: 'stop' }, meta.profile, darwinDepsOf(fx, {
    launchctl: launchctl.run,
    readRecord: () => (alive ? record : undefined),
    inspectProcess: () => (alive ? 'alive' : 'dead'),
    authenticate: async r => { authCalls += 1; return { record: r, cookie: 'c', identity: r } },
    readKernel: () => {
      kernelReads += 1
      return alive ? { kind: 'alive', identity: record.hostKernelIdentity } : { kind: 'gone' }
    },
    kill: (_pid, signal) => { signals.push(signal) },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^host=stopped$/mu)
  assert.deepEqual(signals, [], 'a verified launchd job is stopped through bootout, never a raw PID signal')
  assert.equal(authCalls, 0)
  assert.equal(meta.packageReads(), 0)
  assert.equal(meta.dshReads(), 0)
  assert.equal(launchctl.calls.filter(args => args[0] === 'bootout').length, 1)
  assert.ok(kernelReads >= 1, 'the recorded kernel identity must be observed after bootout')
})

test('darwin stop boots out a loaded job with no live Host and never signals', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedLaunchd(fx)
  const launchctl = fakeLaunchd(fx, { loaded: true, state: 'not running' })
  const signals: NodeJS.Signals[] = []
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, darwinDepsOf(fx, {
    launchctl: launchctl.run,
    kill: (_pid, signal) => { signals.push(signal) },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^host=stopped$/mu)
  assert.deepEqual(signals, [])
  assert.equal(launchctl.calls.filter(args => args[0] === 'bootout').length, 1)
})

test('darwin stop refuses a launchd PID when a conflicting live record publishes during initial launchctl print with zero bootout', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedLaunchd(fx)
  const record = darwinRecordOf(fx.scope)
  let conflictingRecord: LocalInstanceRecord | undefined
  const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', pid: 5151 })
  const signals: NodeJS.Signals[] = []
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, darwinDepsOf(fx, {
    launchctl: async args => {
      const outcome = await launchctl.run(args)
      if (args[0] === 'print') conflictingRecord = record
      return outcome
    },
    readRecord: () => conflictingRecord,
    inspectProcess: () => (conflictingRecord !== undefined ? 'alive' : 'dead'),
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    kill: (_pid, signal) => { signals.push(signal) },
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.deepEqual(signals, [])
  assert.equal(launchctl.calls.some(args => args[0] === 'bootout'), false, 'a mismatched job is never booted out')
})

describe('darwin stop and restart manage a running LaunchAgent with no Host registry using captured kernel terminal', () => {
  test('stop', async t => {
    const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    writeOwnedLaunchd(fx)
    let alive = true
    const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', pid: 4242, onBootout: () => { alive = false } })
    const result = await runDaemonControl({ verb: 'stop' }, fx.profile, darwinDepsOf(fx, {
      launchctl: launchctl.run,
      readRecord: () => undefined,
      inspectProcess: () => 'dead',
      readKernel: pid => (pid === 4242 && alive ? { kind: 'alive', identity: darwinIdentityOf(4242) } : { kind: 'gone' }),
      sleep: async () => {},
      now: () => 0,
    }))
    assertCode(result, 0)
    assert.match(result.stdout, /^host=stopped$/mu)
    assert.equal(launchctl.calls.filter(args => args[0] === 'bootout').length, 1)
  })

  test('restart waits for old kernel terminal before ensureHost and preserves LaunchAgent route', async t => {
    const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    writeOwnedLaunchd(fx)
    const oldPid = 4242
    const newRecord = darwinRecordOf(fx.scope, { instanceId: '66666666-6666-4666-8666-666666666666', hostPid: 6666 })
    let oldKernelAlive = true
    let kernelReadsAfterBootout = 0
    let ensured = 0
    const launchctl = fakeLaunchd(fx, {
      loaded: true,
      state: 'running',
      pid: oldPid,
      onBootout: () => { oldKernelAlive = true },
    })
    const result = await runDaemonControl({ verb: 'restart' }, fx.profile, darwinDepsOf(fx, {
      launchctl: launchctl.run,
      readRecord: () => (ensured > 0 ? newRecord : undefined),
      inspectProcess: recordValue => (recordValue.instanceId === newRecord.instanceId && ensured > 0 ? 'alive' : 'dead'),
      authenticate: async recordValue => ({ record: recordValue, cookie: 'c', identity: recordValue }),
      readKernel: pid => {
        if (pid === oldPid) {
          if (launchctl.calls.some(args => args[0] === 'bootout')) {
            kernelReadsAfterBootout += 1
            if (kernelReadsAfterBootout >= 2) oldKernelAlive = false
          }
          return oldKernelAlive ? { kind: 'alive', identity: darwinIdentityOf(oldPid) } : { kind: 'gone' }
        }
        return { kind: 'alive', identity: newRecord.hostKernelIdentity }
      },
      ensureHost: async options => {
        assert.equal(oldKernelAlive, false, 'old pre-Ready process must reach kernel terminal before starting replacement')
        assert.equal(options.requiredNativeTarget?.kind, 'launchd')
        ensured += 1
        launchctl.job.loaded = true
        launchctl.job.state = 'running'
        launchctl.job.pid = newRecord.hostPid
        return { record: newRecord, cookie: 'c', identity: newRecord }
      },
      sleep: async () => {},
      now: () => 0,
    }))
    assertCode(result, 0)
    assert.equal(ensured, 1)
    assert.match(result.stdout, /^previous=none$/mu)
    assert.match(result.stdout, /^instance=66666666$/mu)
    assert.match(result.stdout, /^manager=launchd$/mu)
  })
})

describe('darwin stop, restart and uninstall cancel a PID-less spawn-scheduled LaunchAgent without a Host registry', () => {
  test('stop', async t => {
    const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    writeOwnedLaunchd(fx)
    const launchctl = fakeLaunchd(fx, { loaded: true, state: 'spawn scheduled', pid: undefined })
    const result = await runDaemonControl({ verb: 'stop' }, fx.profile, darwinDepsOf(fx, {
      launchctl: launchctl.run,
      sleep: async () => {},
      now: () => 0,
    }))
    assertCode(result, 0)
    assert.match(result.stdout, /^host=stopped$/mu)
    assert.equal(launchctl.calls.filter(args => args[0] === 'bootout').length, 1)
  })

  test('restart', async t => {
    const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    writeOwnedLaunchd(fx)
    const newRecord = darwinRecordOf(fx.scope, { instanceId: '77777777-7777-4777-8777-777777777777', hostPid: 7777 })
    let ensured = 0
    const launchctl = fakeLaunchd(fx, { loaded: true, state: 'spawn scheduled', pid: undefined })
    const result = await runDaemonControl({ verb: 'restart' }, fx.profile, darwinDepsOf(fx, {
      launchctl: launchctl.run,
      readRecord: () => (ensured > 0 ? newRecord : undefined),
      inspectProcess: recordValue => (recordValue.instanceId === newRecord.instanceId && ensured > 0 ? 'alive' : 'dead'),
      authenticate: async recordValue => ({ record: recordValue, cookie: 'c', identity: recordValue }),
      readKernel: pid => (pid === newRecord.hostPid ? { kind: 'alive', identity: newRecord.hostKernelIdentity } : { kind: 'gone' }),
      ensureHost: async options => {
        assert.equal(launchctl.calls.filter(args => args[0] === 'bootout').length, 1, 'spawn scheduled must be booted out before ensureHost')
        assert.equal(launchctl.job.loaded, false, 'job must leave loaded state before replacement start')
        assert.equal(options.requiredNativeTarget?.kind, 'launchd')
        ensured += 1
        launchctl.job.loaded = true
        launchctl.job.state = 'running'
        launchctl.job.pid = newRecord.hostPid
        return { record: newRecord, cookie: 'c', identity: newRecord }
      },
      sleep: async () => {},
      now: () => 0,
    }))
    assertCode(result, 0)
    assert.match(result.stdout, /^previous=none$/mu)
    assert.match(result.stdout, /^manager=launchd$/mu)
    assert.match(result.stdout, /^instance=77777777$/mu)
  })

  test('uninstall removes plist without interrupted-session notice after cancelling PID-less scheduled job', async t => {
    const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    writeOwnedLaunchd(fx)
    const launchctl = fakeLaunchd(fx, { loaded: true, state: 'spawn scheduled', pid: undefined })
    let plistExistedAtBootout = false
    const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, darwinDepsOf(fx, {
      launchctl: async args => {
        if (args[0] === 'bootout') plistExistedAtBootout = existsSync(launchdPlistPathOf(fx))
        return await launchctl.run(args)
      },
      sleep: async () => {},
      now: () => 0,
    }))
    assertCode(result, 0)
    assert.equal(launchctl.calls.filter(args => args[0] === 'bootout').length, 1)
    assert.equal(launchctl.job.loaded, false)
    assert.equal(plistExistedAtBootout, true)
    assert.equal(existsSync(launchdPlistPathOf(fx)), false)
    assert.equal(result.stderr, '', 'cancelling a PID-less scheduled job must not emit an interrupted-session warning')
  })
})

describe('darwin stop refuses changed PID, changed kernel identity or unknown kernel on a no-record job with zero bootout', () => {
  test('changed numeric PID before bootout', async t => {
    const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    writeOwnedLaunchd(fx)
    const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', pid: 4242 })
    const label = buildLaunchdLabel(fx.scope.scopeId)
    let prints = 0
    const result = await runDaemonControl({ verb: 'stop' }, fx.profile, darwinDepsOf(fx, {
      launchctl: async args => {
        if (args[0] === 'print' && args[1] === `gui/${String(UID)}/${label}`) {
          prints += 1
          if (prints === 2) launchctl.job.pid = 5151
        }
        return await launchctl.run(args)
      },
      readKernel: pid => ({ kind: 'alive', identity: darwinIdentityOf(pid) }),
    }))
    assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
    assert.equal(launchctl.calls.some(args => args[0] === 'bootout'), false)
  })

  test('changed kernel identity on same numeric PID', async t => {
    const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    writeOwnedLaunchd(fx)
    const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', pid: 4242 })
    let reads = 0
    const result = await runDaemonControl({ verb: 'stop' }, fx.profile, darwinDepsOf(fx, {
      launchctl: launchctl.run,
      readKernel: pid => {
        reads += 1
        return { kind: 'alive', identity: darwinIdentityOf(pid, { uniqueId: reads === 1 ? '9001' : '9999' }) }
      },
    }))
    assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
    assert.equal(launchctl.calls.some(args => args[0] === 'bootout'), false)
  })

  test('unknown kernel identity at final capture', async t => {
    const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    writeOwnedLaunchd(fx)
    const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', pid: 4242 })
    let reads = 0
    const result = await runDaemonControl({ verb: 'stop' }, fx.profile, darwinDepsOf(fx, {
      launchctl: launchctl.run,
      readKernel: pid => {
        reads += 1
        return reads === 1
          ? { kind: 'alive', identity: darwinIdentityOf(pid) }
          : { kind: 'unknown', code: 'ACCESS_DENIED' }
      },
    }))
    assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
    assert.equal(launchctl.calls.some(args => args[0] === 'bootout'), false)
  })
})

describe('darwin uninstall captures an idle-to-running job with no record, proves terminal before unlinking, and keeps plist on terminal timeout', () => {
  test('captures final running PID, awaits terminal before unlink, zero auth dependency', async t => {
    const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    writeOwnedLaunchd(fx)
    const launchctl = fakeLaunchd(fx, { loaded: true, state: 'not running', pid: undefined })
    const label = buildLaunchdLabel(fx.scope.scopeId)
    let labelPrints = 0
    let bootedOut = false
    let pidAlive = true
    let plistPresentAtTerminalCheck = false
    const run: LaunchctlRunner = async args => {
      if (args[0] === 'print' && args[1] === `gui/${String(UID)}/${label}`) {
        labelPrints += 1
        if (labelPrints === 2) {
          launchctl.job.state = 'running'
          launchctl.job.pid = 5151
        }
      }
      if (args[0] === 'bootout') bootedOut = true
      return await launchctl.run(args)
    }
    let authCalls = 0
    const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, darwinDepsOf(fx, {
      launchctl: run,
      readRecord: () => undefined,
      inspectProcess: () => 'dead',
      authenticate: async r => { authCalls += 1; return { record: r, cookie: 'c', identity: r } },
      readKernel: pid => {
        if (pid === 5151 && bootedOut && pidAlive) {
          pidAlive = false
          plistPresentAtTerminalCheck = existsSync(launchdPlistPathOf(fx))
          return { kind: 'alive', identity: darwinIdentityOf(5151) }
        }
        return pid === 5151 && pidAlive ? { kind: 'alive', identity: darwinIdentityOf(5151) } : { kind: 'gone' }
      },
      sleep: async () => {},
      now: () => 0,
    }))
    assertCode(result, 0)
    assert.equal(authCalls, 0)
    assert.equal(launchctl.calls.filter(args => args[0] === 'bootout').length, 1)
    assert.equal(plistPresentAtTerminalCheck, true, 'plist must remain on disk while waiting for captured PID terminal')
    assert.equal(existsSync(launchdPlistPathOf(fx)), false)
    assert.match(result.stderr, /may interrupt a running Session/u)
  })

  test('keeps plist on terminal wait timeout after bootout', async t => {
    const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    writeOwnedLaunchd(fx)
    const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', pid: 4242 })
    let now = 0
    const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, darwinDepsOf(fx, {
      launchctl: launchctl.run,
      readRecord: () => undefined,
      inspectProcess: () => 'dead',
      readKernel: pid => ({ kind: 'alive', identity: darwinIdentityOf(pid) }),
      stopTimeoutMs: 100,
      sleep: async () => { now += 60 },
      now: () => now,
    }))
    assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
    assert.match(result.stderr, /may already be committed; final verification failed/u)
    assert.equal(existsSync(launchdPlistPathOf(fx)), true, 'unconfirmed terminal must preserve the plist')
  })
})

test('darwin uninstall refuses a job that starts with another PID after the snapshot with zero bootout', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = darwinRecordOf(fx.scope)
  writeOwnedLaunchd(fx)
  const launchctl = fakeLaunchd(fx, { loaded: true, state: 'not running', pid: undefined })
  const label = buildLaunchdLabel(fx.scope.scopeId)
  let labelPrints = 0
  const run: LaunchctlRunner = async args => {
    if (args[0] === 'print' && args[1] === `gui/${String(UID)}/${label}`) {
      labelPrints += 1
      // The control-plane snapshot is print #1; uninstall's own inspection is
      // #2. An external kickstart makes the job running only after the snapshot.
      if (labelPrints === 2) {
        launchctl.job.state = 'running'
        launchctl.job.pid = record.hostPid + 1
      }
    }
    return await launchctl.run(args)
  }
  const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, darwinDepsOf(fx, {
    launchctl: run,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED|PID changed/u)
  assert.equal(launchctl.calls.some(args => args[0] === 'bootout'), false, 'a job that started with another PID is never booted out')
  assert.equal(existsSync(launchdPlistPathOf(fx)), true, 'a refused uninstall keeps the owned plist')
})

test('darwin uninstall refuses a job that enters spawn scheduled without a PID after the snapshot with zero bootout', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = darwinRecordOf(fx.scope)
  writeOwnedLaunchd(fx)
  const launchctl = fakeLaunchd(fx, { loaded: true, state: 'not running', pid: undefined })
  const label = buildLaunchdLabel(fx.scope.scopeId)
  let labelPrints = 0
  const run: LaunchctlRunner = async args => {
    if (args[0] === 'print' && args[1] === `gui/${String(UID)}/${label}`) {
      labelPrints += 1
      // The job enters launchd's spawn transition after the snapshot; launchd
      // has not reported a real PID yet, so this process can never be attributed.
      if (labelPrints === 2) {
        launchctl.job.state = 'spawn scheduled'
        delete launchctl.job.pid
      }
    }
    return await launchctl.run(args)
  }
  const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, darwinDepsOf(fx, {
    launchctl: run,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED|verifiable PID|unconfirmed/u)
  assert.equal(launchctl.calls.some(args => args[0] === 'bootout'), false, 'a spawn-scheduled job without a PID is never booted out')
  assert.equal(existsSync(launchdPlistPathOf(fx)), true, 'a refused uninstall keeps the owned plist')
})

// (Covered positively by 'darwin uninstall captures an idle-to-running job' and 'darwin stop and restart manage a running LaunchAgent with no Host registry' above.)

test('darwin uninstall removes a loaded not-running job with no authenticated Host record', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedLaunchd(fx)
  const launchctl = fakeLaunchd(fx, { loaded: true, state: 'not running', pid: undefined })
  const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, darwinDepsOf(fx, {
    launchctl: launchctl.run,
    readRecord: () => undefined,
    inspectProcess: () => 'dead',
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(existsSync(launchdPlistPathOf(fx)), false, 'a PID-less not-running definition is safe to remove')
  assert.equal(launchctl.calls.some(args => args[0] === 'bootout'), true)
})

test('darwin restart replaces an old-format owned job without rewriting its plist', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const owned = writeOwnedLaunchd(fx)
  const oldContent = withRetiredPlistMetadata(owned.content)
  writeFileSync(owned.path, oldContent, { mode: 0o600 })
  const oldRecord = darwinRecordOf(fx.scope)
  const newRecord = darwinRecordOf(fx.scope, {
    instanceId: '44444444-4444-4444-8444-444444444444',
    hostPid: 6464,
  })
  let alive = true
  let current: LocalInstanceRecord | undefined = oldRecord
  let ensured = 0
  const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', pid: oldRecord.hostPid, onBootout: () => { alive = false } })
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, darwinDepsOf(fx, {
    launchctl: launchctl.run,
    readRecord: () => current,
    inspectProcess: record => (record.instanceId === oldRecord.instanceId ? (alive ? 'alive' : 'dead') : (ensured > 0 ? 'alive' : 'dead')),
    authenticate: async record => ({ record, cookie: 'c', identity: record }),
    readKernel: pid => {
      if (pid === oldRecord.hostPid) return alive ? { kind: 'alive', identity: oldRecord.hostKernelIdentity } : { kind: 'gone' }
      return { kind: 'alive', identity: newRecord.hostKernelIdentity }
    },
    ensureHost: async options => {
      ensured += 1
      assert.equal(options.hostStartPolicy, 'public')
      await launchctl.run(['bootstrap', `gui/${String(UID)}`, owned.path])
      await launchctl.run(['kickstart', `gui/${String(UID)}/${buildLaunchdLabel(fx.scope.scopeId)}`])
      launchctl.job.pid = newRecord.hostPid
      current = newRecord
      return { record: newRecord, cookie: 'c', identity: newRecord }
    },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(ensured, 1)
  assert.match(result.stdout, /^previous=11111111$/mu)
  assert.match(result.stdout, /^manager=launchd$/mu)
  assert.match(result.stdout, /^unit-state=running$/mu)
  assert.match(result.stdout, /^compatibility=compatible$/mu)
  assert.match(result.stdout, /^instance=44444444$/mu)
  assert.match(result.stderr, /may interrupt a running Session/u)
  assert.equal(readFileSync(owned.path, 'utf8'), oldContent, 'restart never rewrites retired metadata or user configuration')
  assert.equal(launchctl.calls.filter(args => args[0] === 'bootout').length, 1)
  assert.equal(launchctl.calls.filter(args => args[0] === 'bootstrap').length, 1)
})

test('darwin install reuses an old-format owned plist byte-for-byte without observing an unauthenticable Host or metadata', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const facts = launchdFactsOf(fx)
  mkdirSync(join(fx.accountHome, 'Library', 'LaunchAgents'), { recursive: true, mode: 0o700 })
  const before = withRetiredPlistMetadata(renderLaunchdPlist(facts))
  writeFileSync(launchdPlistPathOf(fx), before, { mode: 0o600 })
  const launchctl = fakeLaunchd(fx, { loaded: false })
  const meta = trackedBrokenMetadataProfile(fx, { label: 'darwin install reuse' })
  let hostReads = 0
  let authCalls = 0
  const result = await runDaemonControl({ verb: 'install' }, meta.profile, darwinDepsOf(fx, {
    launchctl: launchctl.run,
    readRecord: () => { hostReads += 1; return darwinRecordOf(fx.scope) },
    inspectProcess: () => 'alive',
    authenticate: async r => { authCalls += 1; return { record: r, cookie: 'c', identity: r } },
  }))
  assertCode(result, 0)
  assert.equal(result.stdout, `profile=pi-tui\nunit=${buildLaunchdLabel(fx.scope.scopeId)}\n`)
  assert.equal(hostReads, 0, 'install never reads or authenticates a live Host')
  assert.equal(authCalls, 0)
  assert.equal(meta.packageReads(), 0)
  assert.equal(meta.dshReads(), 0)
  assert.equal(readFileSync(launchdPlistPathOf(fx), 'utf8'), before, 'an existing old-format owned plist is never rewritten')
  assert.equal(launchctl.calls.some(args => args[0] === 'bootstrap' || args[0] === 'kickstart' || args[0] === 'bootout'), false,
    'install never starts or stops the job')
})

test('darwin install succeeds when an unrelated Host exits during native adapter work', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const facts = launchdFactsOf(fx)
  mkdirSync(join(fx.accountHome, 'Library', 'LaunchAgents'), { recursive: true, mode: 0o700 })
  writeFileSync(launchdPlistPathOf(fx), renderLaunchdPlist(facts), { mode: 0o600 })
  const record = darwinRecordOf(fx.scope)
  const launchctl = fakeLaunchd(fx, { loaded: false })
  let hostAlive = true
  let hostReads = 0
  const launchctlWithHostExit: LaunchctlRunner = async args => {
    if (args[0] === 'print' && args[1] === `gui/${String(UID)}`) hostAlive = false
    return await launchctl.run(args)
  }
  const result = await runDaemonControl({ verb: 'install' }, fx.profile, darwinDepsOf(fx, {
    launchctl: launchctlWithHostExit,
    readRecord: () => { hostReads += 1; return hostAlive ? record : undefined },
    inspectProcess: () => (hostAlive ? 'alive' : 'dead'),
    authenticate: async () => { throw new Error('install must never authenticate a Host') },
  }))
  assertCode(result, 0)
  assert.equal(result.stdout, `profile=pi-tui\nunit=${buildLaunchdLabel(fx.scope.scopeId)}\n`)
  assert.equal(result.stderr, '')
  assert.equal(hostAlive, false, 'the unrelated Host exited while the native adapter was working')
  assert.equal(hostReads, 0, 'that exit is never observed and cannot fail the install')
})

test('darwin cold start reloads a loaded-but-idle old-format plist without rewriting it', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const owned = writeOwnedLaunchd(fx)
  const oldContent = withRetiredPlistMetadata(owned.content)
  writeFileSync(owned.path, oldContent, { mode: 0o600 })
  const launchctl = fakeLaunchd(fx, { loaded: true, state: 'not running', pid: undefined })
  const newRecord = darwinRecordOf(fx.scope)
  let current: LocalInstanceRecord | undefined
  let ensured = 0
  const result = await runDaemonControl({ verb: 'start' }, fx.profile, darwinDepsOf(fx, {
    launchctl: launchctl.run,
    readRecord: () => current,
    inspectProcess: () => (current === undefined ? 'dead' : 'alive'),
    authenticate: async record => ({ record, cookie: 'c', identity: record }),
    ensureHost: async options => {
      ensured += 1
      assert.equal(options.hostStartPolicy, 'public')
      await launchctl.run(['bootout', `gui/${String(UID)}/${buildLaunchdLabel(fx.scope.scopeId)}`])
      await launchctl.run(['bootstrap', `gui/${String(UID)}`, owned.path])
      await launchctl.run(['kickstart', `gui/${String(UID)}/${buildLaunchdLabel(fx.scope.scopeId)}`])
      launchctl.job.pid = newRecord.hostPid
      current = newRecord
      return { record: newRecord, cookie: 'c', identity: newRecord }
    },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(ensured, 1, 'the cold start executes the user-owned definition')
  assert.equal(readFileSync(owned.path, 'utf8'), oldContent, 'a cold start never rewrites the plist')
  assert.equal(launchctl.calls.filter(args => args[0] === 'bootout').length, 1, 'the cached idle job is reloaded from current bytes')
  assert.equal(launchctl.calls.filter(args => args[0] === 'bootstrap').length, 1)
  assert.match(result.stdout, /^manager=launchd$/mu)
  assert.match(result.stdout, /^unit-state=running$/mu)
  assert.match(result.stdout, /^host=ready$/mu)
  assert.match(result.stdout, /^instance=11111111$/mu)
})

test('darwin restart accepts a new authenticated compatible Host from a custom LaunchAgent', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedLaunchd(fx)
  const oldRecord = darwinRecordOf(fx.scope)
  const otherBuildRecord = darwinRecordOf(fx.scope, {
    instanceId: '55555555-5555-4555-8555-555555555555',
    hostPid: 7575,
    buildId: 'e'.repeat(64),
  })
  let alive = true
  let current: LocalInstanceRecord | undefined = oldRecord
  const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', pid: oldRecord.hostPid, onBootout: () => { alive = false } })
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, darwinDepsOf(fx, {
    launchctl: launchctl.run,
    readRecord: () => current,
    inspectProcess: record => (record.instanceId === oldRecord.instanceId ? (alive ? 'alive' : 'dead') : 'alive'),
    authenticate: async record => ({ record, cookie: 'c', identity: record }),
    readKernel: pid => {
      if (pid === oldRecord.hostPid) return alive ? { kind: 'alive', identity: oldRecord.hostKernelIdentity } : { kind: 'gone' }
      return { kind: 'alive', identity: otherBuildRecord.hostKernelIdentity }
    },
    ensureHost: async options => {
      assert.equal(options.requiredNativeTarget?.kind, 'launchd')
      await launchctl.run(['bootstrap', `gui/${String(UID)}`, launchdPlistPathOf(fx)])
      await launchctl.run(['kickstart', `gui/${String(UID)}/${buildLaunchdLabel(fx.scope.scopeId)}`])
      launchctl.job.pid = otherBuildRecord.hostPid
      current = otherBuildRecord
      return { record: otherBuildRecord, cookie: 'c', identity: otherBuildRecord }
    },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^previous=11111111$/mu)
  assert.match(result.stdout, /^manager=launchd$/mu)
  assert.match(result.stdout, /^instance=55555555$/mu)
  assert.match(result.stdout, /^host=ready$/mu)
  assert.match(result.stdout, /^compatibility=compatible$/mu)
  assert.doesNotMatch(result.stderr, /running build differs|fingerprint unavailable/u)
})

describe('darwin restart refuses when the post-Ready Host is not supervised by the LaunchAgent or when a successor blocks start', () => {
  test('post-Ready Host running unmanaged instead of LaunchAgent', async t => {
    const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    writeOwnedLaunchd(fx)
    const oldRecord = darwinRecordOf(fx.scope)
    const newRecord = darwinRecordOf(fx.scope, { instanceId: '55555555-5555-4555-8555-555555555555', hostPid: 7575 })
    let alive = true
    let current: LocalInstanceRecord | undefined = oldRecord
    const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', pid: oldRecord.hostPid, onBootout: () => { alive = false } })
    const result = await runDaemonControl({ verb: 'restart' }, fx.profile, darwinDepsOf(fx, {
      launchctl: launchctl.run,
      readRecord: () => current,
      inspectProcess: record => (record.instanceId === oldRecord.instanceId ? (alive ? 'alive' : 'dead') : 'alive'),
      authenticate: async record => ({ record, cookie: 'c', identity: record }),
      readKernel: pid => {
        if (pid === oldRecord.hostPid) return alive ? { kind: 'alive', identity: oldRecord.hostKernelIdentity } : { kind: 'gone' }
        return { kind: 'alive', identity: newRecord.hostKernelIdentity }
      },
      ensureHost: async () => {
        current = newRecord
        return { record: newRecord, cookie: 'c', identity: newRecord }
      },
      sleep: async () => {},
      now: () => 0,
    }))
    assertCode(result, 5, /not supervised by the verified profile LaunchAgent/u)
    assert.match(result.stderr, /Host restart may already be committed/u)
  })

  test('live successor appears after native stop before ensureHost', async t => {
    const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    writeOwnedLaunchd(fx)
    const oldRecord = darwinRecordOf(fx.scope)
    const successor = darwinRecordOf(fx.scope, { instanceId: '88888888-8888-4888-8888-888888888888', hostPid: 8888 })
    let alive = true
    let ensured = 0
    const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', pid: oldRecord.hostPid, onBootout: () => { alive = false } })
    const result = await runDaemonControl({ verb: 'restart' }, fx.profile, darwinDepsOf(fx, {
      launchctl: launchctl.run,
      readRecord: () => (alive ? oldRecord : successor),
      inspectProcess: record => (record.instanceId === successor.instanceId ? 'alive' : alive ? 'alive' : 'dead'),
      authenticate: async record => ({ record, cookie: 'c', identity: record }),
      readKernel: pid => {
        if (pid === oldRecord.hostPid) return alive ? { kind: 'alive', identity: oldRecord.hostKernelIdentity } : { kind: 'gone' }
        return { kind: 'alive', identity: successor.hostKernelIdentity }
      },
      ensureHost: async () => { ensured += 1; throw new Error('must not start when a live successor exists') },
      sleep: async () => {},
      now: () => 0,
    }))
    assertCode(result, 5, /another Host is live in this scope/u)
    assert.equal(ensured, 0)
  })
})

test('darwin LaunchAgent installed with an old DSH anchor stays manageable across status, stop, restart and uninstall', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const facts = launchdFactsOf(fx)
  const oldAnchor = join(fx.profile.home, 'old-dsh', 'package.json')
  mkdirSync(join(fx.accountHome, 'Library', 'LaunchAgents'), { recursive: true, mode: 0o700 })
  const oldContent = renderLaunchdPlist({ ...facts, dshAnchor: oldAnchor })
  const plistPath = launchdPlistPathOf(fx)
  writeFileSync(plistPath, oldContent, { mode: 0o600 })
  const oldHost = darwinRecordOf(fx.scope, { dshVersion: '0.2.2-rc.1', hostPid: 4242 })
  const newHost = darwinRecordOf(fx.scope, { instanceId: '55555555-5555-4555-8555-555555555555', hostPid: 5353 })
  let current: LocalInstanceRecord | undefined = oldHost
  let oldAlive = true
  const launchctl = fakeLaunchd(fx, {
    loaded: true,
    state: 'running',
    pid: oldHost.hostPid,
    onBootout: () => { oldAlive = false },
  })
  launchctl.job.environment = {
    DSH_HOME: fx.scope.dshHome,
    SPLIT_PROCESS_DSH_ANCHOR: oldAnchor,
    SPLIT_PROCESS_PROFILE: fx.profile.name,
  }
  const commonDeps = darwinDepsOf(fx, {
    launchctl: launchctl.run,
    readRecord: () => current,
    inspectProcess: r => (r.instanceId === oldHost.instanceId ? (oldAlive ? 'alive' : 'dead') : 'alive'),
    authenticate: async r => ({ record: r, cookie: 'c', identity: r }),
    readKernel: pid => {
      if (pid === oldHost.hostPid) return oldAlive ? { kind: 'alive', identity: oldHost.hostKernelIdentity } : { kind: 'gone' }
      return { kind: 'alive', identity: newHost.hostKernelIdentity }
    },
    sleep: async () => {},
    now: () => 0,
  })

  const status = await runDaemonControl({ verb: 'status' }, fx.profile, commonDeps)
  assertCode(status, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.match(status.stdout, /^host=incompatible$/mu)
  assert.match(status.stdout, /^manager=launchd$/mu)

  const restart = await runDaemonControl({ verb: 'restart' }, fx.profile, {
    ...commonDeps,
    ensureHost: async () => {
      await launchctl.run(['bootstrap', `gui/${String(UID)}`, plistPath])
      await launchctl.run(['kickstart', `gui/${String(UID)}/${buildLaunchdLabel(fx.scope.scopeId)}`])
      launchctl.job.pid = newHost.hostPid
      current = newHost
      return { record: newHost, cookie: 'c', identity: newHost }
    },
  })
  assertCode(restart, 0)
  assert.match(restart.stdout, /^manager=launchd$/mu)
  assert.equal(readFileSync(plistPath, 'utf8'), oldContent, 'old-anchor LaunchAgent plist bytes are never rewritten')

  const stop = await runDaemonControl({ verb: 'stop' }, fx.profile, {
    ...commonDeps,
    launchctl: async args => {
      const outcome = await launchctl.run(args)
      if (args[0] === 'bootout') current = undefined
      return outcome
    },
    readKernel: pid => (pid === newHost.hostPid && current !== undefined
      ? { kind: 'alive', identity: newHost.hostKernelIdentity }
      : { kind: 'gone' }),
  })
  assertCode(stop, 0)
  assert.match(stop.stdout, /^host=stopped$/mu)

  const uninstall = await runDaemonControl({ verb: 'uninstall' }, fx.profile, {
    ...commonDeps,
    readRecord: () => undefined,
    inspectProcess: () => 'dead',
  })
  assertCode(uninstall, 0)
  assert.equal(existsSync(plistPath), false)
})

test('darwin restart refuses before stop when the old job identity is unmatched, leaving the plist untouched', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const facts = launchdFactsOf(fx)
  mkdirSync(join(fx.accountHome, 'Library', 'LaunchAgents'), { recursive: true, mode: 0o700 })
  const oldEntry = join(fx.profile.dir, 'node_modules', '.pnpm', '@xmoon76+dsh-pi-tui@0.5.7_oldbuild', 'node_modules', '@xmoon76', 'dsh-pi-tui', 'dist', 'local-host.mjs')
  writeFileSync(launchdPlistPathOf(fx), withRetiredPlistMetadata(renderLaunchdPlist({ ...facts, hostEntryPath: oldEntry })), { mode: 0o600 })
  const before = readFileSync(launchdPlistPathOf(fx), 'utf8')
  const record = darwinRecordOf(fx.scope)
  const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', pid: 5151 })
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, darwinDepsOf(fx, {
    launchctl: launchctl.run,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.equal(readFileSync(launchdPlistPathOf(fx), 'utf8'), before, 'a refused restart never patches the plist')
  assert.equal(launchctl.calls.some(args => args[0] === 'bootout' || args[0] === 'bootstrap' || args[0] === 'kickstart'), false)
})

test('darwin uninstall removes an old-format owned plist and keeps logs, sessions and credentials', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const facts = launchdFactsOf(fx)
  mkdirSync(join(fx.accountHome, 'Library', 'LaunchAgents'), { recursive: true, mode: 0o700 })
  writeFileSync(launchdPlistPathOf(fx), withRetiredPlistMetadata(renderLaunchdPlist(facts)), { mode: 0o600 })
  mkdirSync(facts.scopeDir, { recursive: true, mode: 0o700 })
  const logs = launchdLogPaths(facts.scopeDir)
  writeFileSync(logs.stdout, 'retained\n', { mode: 0o600 })
  writeFileSync(logs.stderr, 'retained err\n', { mode: 0o600 })
  const launchctl = fakeLaunchd(fx, { loaded: false })
  const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, darwinDepsOf(fx, { launchctl: launchctl.run }))
  assertCode(result, 0)
  assert.equal(existsSync(launchdPlistPathOf(fx)), false, 'an old-format owned plist is explicitly uninstallable')
  assert.equal(readFileSync(logs.stdout, 'utf8'), 'retained\n')
  assert.equal(readFileSync(logs.stderr, 'utf8'), 'retained err\n')
})

test('darwin logs never discovers configured custom sinks', async t => {
  const reason = DARWIN_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedLaunchd(fx)
  const customOut = join(fx.profile.home, 'custom.out.log')
  const customErr = join(fx.profile.home, 'custom.err.log')
  const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', stdoutPath: customOut, stderrPath: customErr })
  const fixed = launchdLogPaths(fx.scope.dir)
  const reads: string[] = []
  const result = await runDaemonControl({ verb: 'logs' }, fx.profile, darwinDepsOf(fx, {
    launchctl: launchctl.run,
    hostLogTail: async (path) => {
      reads.push(path)
      if (path === join(fx.scope.dir, 'host.log')) return 'fixed host sentinel\n'
      assert.ok(path === fixed.stdout || path === fixed.stderr)
      return undefined
    },
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^\[dsh-pi-tui daemon: host\.log\]$/mu)
  assert.match(result.stdout, /fixed host sentinel/u)
  assert.doesNotMatch(result.stdout, /custom stdout|custom stderr/u)
  assert.deepEqual(reads, [join(fx.scope.dir, 'host.log'), fixed.stdout, fixed.stderr])
  assert.deepEqual(launchctl.calls, [], 'logs must not query launchctl or discover configured sinks')
})

test('darwin uninstall removes only the verified job and plist, keeps the logs and never signals', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedLaunchd(fx)
  const facts = launchdFactsOf(fx)
  mkdirSync(facts.scopeDir, { recursive: true, mode: 0o700 })
  const logs = launchdLogPaths(facts.scopeDir)
  writeFileSync(logs.stdout, 'managed stdout retained\n', { mode: 0o600 })
  writeFileSync(logs.stderr, 'managed stderr retained\n', { mode: 0o600 })
  const record = darwinRecordOf(fx.scope)
  let alive = true
  const signals: NodeJS.Signals[] = []
  const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', pid: record.hostPid, onBootout: () => { alive = false } })
  const meta = trackedBrokenMetadataProfile(fx, { label: 'darwin launchd uninstall' })
  let authCalls = 0
  const result = await runDaemonControl({ verb: 'uninstall' }, meta.profile, darwinDepsOf(fx, {
    launchctl: launchctl.run,
    readRecord: () => (alive ? record : undefined),
    inspectProcess: () => (alive ? 'alive' : 'dead'),
    authenticate: async r => { authCalls += 1; return { record: r, cookie: 'c', identity: r } },
    readKernel: () => (alive ? { kind: 'alive', identity: record.hostKernelIdentity } : { kind: 'gone' }),
    kill: (_pid, signal) => { signals.push(signal) },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(authCalls, 0)
  assert.equal(meta.packageReads(), 0)
  assert.equal(meta.dshReads(), 0)
  assert.equal(result.stdout, `profile=${fx.profile.name}\nunit=none\n`)
  assert.doesNotMatch(result.stdout, /^(?:host|manager|compatibility|unit-state|unit-file-state)=/mu)
  assert.doesNotMatch(result.stdout, /^(?:pid|instance|acp)=/mu)
  assert.equal(existsSync(launchdPlistPathOf(fx)), false, 'uninstall removes the owned plist')
  assert.equal(readFileSync(logs.stdout, 'utf8'), 'managed stdout retained\n')
  assert.equal(readFileSync(logs.stderr, 'utf8'), 'managed stderr retained\n')
  assert.deepEqual(signals, [])
  assert.equal(launchctl.calls.filter(args => args[0] === 'bootout').length, 1)
})

test('darwin uninstall with no plist is an idempotent no-op without Host, manager, or metadata IO', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const liveRecord = darwinRecordOf(fx.scope)
  const meta = trackedBrokenMetadataProfile(fx, { label: 'darwin no-plist uninstall' })
  let recordReads = 0
  let inspectCalls = 0
  let authCalls = 0
  let signals = 0
  const launchctlCalls: string[][] = []
  const result = await runDaemonControl({ verb: 'uninstall' }, meta.profile, darwinDepsOf(fx, {
    launchctl: async args => { launchctlCalls.push([...args]); return { kind: 'exited', code: 0, stdout: '', stderr: '' } },
    readRecord: () => { recordReads += 1; return liveRecord },
    inspectProcess: () => { inspectCalls += 1; return 'alive' },
    authenticate: async r => { authCalls += 1; return { record: r, cookie: 'c', identity: r } },
    kill: () => { signals += 1 },
  }))
  assertCode(result, 0)
  assert.equal(signals, 0)
  assert.deepEqual(launchctlCalls, [])
  assert.equal(recordReads, 0)
  assert.equal(inspectCalls, 0)
  assert.equal(authCalls, 0)
  assert.equal(meta.packageReads(), 0)
  assert.equal(meta.dshReads(), 0)
  assert.equal(result.stdout, `profile=${fx.profile.name}\nunit=none\n`)
  assert.doesNotMatch(result.stdout, /^(?:host|manager|compatibility|unit-state|unit-file-state)=/mu)
  assert.doesNotMatch(result.stdout, /^(?:pid|instance|acp|unit-file-state)=/mu)
  assert.equal(result.stderr, '')
})

test('darwin stop signals the kernel-verified Host exactly once without reading metadata and waits for its identity to go', async t => {
  const reason = process.platform !== 'darwin' ? 'Darwin kernel seats require macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = darwinRecordOf(fx.scope)
  const meta = trackedBrokenMetadataProfile(fx, { label: 'darwin independent stop' })
  let alive = true
  const signals: Array<[number, NodeJS.Signals]> = []
  const result = await runDaemonControl({ verb: 'stop' }, meta.profile, darwinDepsOf(fx, {
    readRecord: () => (alive ? record : undefined),
    inspectProcess: () => (alive ? 'alive' : 'dead'),
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    readKernel: () => (alive ? { kind: 'alive', identity: record.hostKernelIdentity } : { kind: 'gone' }),
    kill: (pid, signal) => { signals.push([pid, signal]); alive = false },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(meta.packageReads(), 0)
  assert.equal(meta.dshReads(), 0)
  assert.deepEqual(signals, [[record.hostPid, 'SIGTERM']], 'exactly one SIGTERM to the verified Host')
  assert.match(result.stdout, /^host=stopped$/mu)
})

test('darwin stop refuses a kernel identity that changed before the signal with zero signal', async t => {
  const reason = process.platform !== 'darwin' ? 'Darwin kernel seats require macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = darwinRecordOf(fx.scope)
  let signals = 0
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, darwinDepsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    readKernel: (): KernelObservation => ({ kind: 'alive', identity: darwinIdentityOf(record.hostPid, { uniqueId: '9002' }) }),
    kill: () => { signals += 1 },
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.equal(signals, 0, 'a changed identity is never signalled')
})

test('darwin stop refuses an unreadable kernel identity with zero signal', async t => {
  const reason = process.platform !== 'darwin' ? 'Darwin kernel seats require macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = darwinRecordOf(fx.scope)
  let signals = 0
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, darwinDepsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    readKernel: () => ({ kind: 'unknown', code: 'NATIVE_UNAVAILABLE' }),
    kill: () => { signals += 1 },
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.equal(signals, 0, 'an unreadable identity is not a kill permit')
})

test('darwin stop reports a committed-but-unconfirmed stop without a second signal', async t => {
  const reason = process.platform !== 'darwin' ? 'Darwin kernel seats require macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = darwinRecordOf(fx.scope)
  let now = 0
  const signals: NodeJS.Signals[] = []
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, darwinDepsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    readKernel: () => ({ kind: 'alive', identity: record.hostKernelIdentity }),
    kill: (_pid, signal) => { signals.push(signal) },
    stopTimeoutMs: 100,
    sleep: async () => { now += 50 },
    now: () => now,
  }))
  assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
  assert.match(result.stderr, /Host stop may already be committed; final verification failed/u)
  assert.deepEqual(signals, ['SIGTERM'], 'the timeout never sends a second signal or SIGKILL')
})

test('darwin start cold-starts through the shared public ensure and a warm start reuses the same instance', async t => {
  const reason = process.platform !== 'darwin' ? 'Darwin kernel seats require macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  let current: LocalInstanceRecord | undefined
  let ensured = 0
  const result = await runDaemonControl({ verb: 'start' }, fx.profile, darwinDepsOf(fx, {
    readRecord: () => current,
    inspectProcess: () => (current === undefined ? 'dead' : 'alive'),
    authenticate: async record => ({ record, cookie: 'c', identity: record }),
    ensureHost: async options => {
      ensured += 1
      assert.equal(options.hostStartPolicy, 'public')
      current = darwinRecordOf(fx.scope)
      return { record: current, cookie: 'c', identity: current }
    },
  }))
  assertCode(result, 0)
  assert.equal(ensured, 1)
  assert.match(result.stdout, /^host=ready$/mu)
  assert.match(result.stdout, /^manager=process$/mu)
  assert.match(result.stdout, /^unit=none$/mu)
  assert.match(result.stdout, /^compatibility=compatible$/mu)
  assert.match(result.stdout, /^instance=11111111$/mu)
  const record = darwinRecordOf(fx.scope)
  const owned = writeOwnedLaunchd(fx)
  writeFileSync(owned.path, owned.content.replace('<string>local-host-launchd-v1</string>', '<string>someone-else</string>'), { mode: 0o600 })
  const managerCalls: string[][] = []
  let warmReads = 0
  const foreignBytes = readFileSync(owned.path)
  const warm = await runDaemonControl({ verb: 'start' }, fx.profile, darwinDepsOf(fx, {
    launchctl: async args => { managerCalls.push([...args]); return exitedLaunchctl(1, '', 'manager unavailable') },
    readRecord: () => { warmReads += 1; return current },
    inspectProcess: () => 'alive',
    authenticate: async authRecord => ({ record: authRecord, cookie: 'c', identity: authRecord }),
    ensureHost: async () => { ensured += 1; throw new Error('a warm start must reuse the authenticated Host') },
  }))
  assertCode(warm, 0)
  assert.equal(ensured, 1, 'a warm start must not spawn a second Host')
  assert.equal(warm.stdout, `profile=pi-tui\nhost=ready\ncompatibility=compatible\npid=${String(record.hostPid)}\ninstance=${record.instanceId.slice(0, 8)}\n`)
  assert.deepEqual(managerCalls, [], 'a warm start never reads a foreign definition or queries launchd')
  assert.equal(warm.stderr, '')
  assert.equal(warmReads, 1)
  assert.deepEqual(readFileSync(owned.path), foreignBytes)
})

test('darwin restart proves the old kernel identity gone and returns a new instance', async t => {
  const reason = process.platform !== 'darwin' ? 'Darwin kernel seats require macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const oldRecord = darwinRecordOf(fx.scope)
  const newRecord = darwinRecordOf(fx.scope, {
    instanceId: '44444444-4444-4444-8444-444444444444',
    hostPid: 6464,
  })
  let current: LocalInstanceRecord | undefined = oldRecord
  let stopped = false
  let ensured = 0
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, darwinDepsOf(fx, {
    readRecord: () => current,
    inspectProcess: record => {
      if (record.instanceId === oldRecord.instanceId) return stopped ? 'dead' : 'alive'
      return ensured > 0 ? 'alive' : 'dead'
    },
    authenticate: async record => ({ record, cookie: 'c', identity: record }),
    readKernel: pid => {
      if (pid === oldRecord.hostPid) return stopped ? { kind: 'gone' } : { kind: 'alive', identity: oldRecord.hostKernelIdentity }
      if (pid === newRecord.hostPid) return { kind: 'alive', identity: newRecord.hostKernelIdentity }
      return { kind: 'gone' }
    },
    kill: path => {
      assert.equal(path, oldRecord.hostPid)
      stopped = true
    },
    ensureHost: async () => {
      ensured += 1
      current = newRecord
      return { record: newRecord, cookie: 'c', identity: newRecord }
    },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(ensured, 1)
  assert.match(result.stdout, /^previous=11111111$/mu)
  assert.match(result.stdout, /^instance=44444444$/mu)
  assert.match(result.stdout, /^host=ready$/mu)
  assert.equal(stopped, true)
})

test('darwin status and stop/restart refuse a contradictory not-running job carrying a PID', async t => {
  const reason = process.platform !== 'darwin' ? 'the Darwin admin seat requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedLaunchd(fx)
  for (const protocol of [undefined, 'dsh-pi-tui/local/0' as typeof LOCAL_PROTOCOL] as const) {
    const record = darwinRecordOf(fx.scope, protocol === undefined ? {} : { protocol })
    const launchctl = fakeLaunchd(fx, { loaded: true, state: 'not running', pid: record.hostPid })
    let kills = 0
    let ensures = 0
    let authentications = 0
    const status = await runDaemonControl({ verb: 'status' }, fx.profile, darwinDepsOf(fx, {
      launchctl: launchctl.run,
      readRecord: () => record,
      inspectProcess: () => 'alive',
      authenticate: async () => { authentications += 1; return { record, cookie: 'c', identity: record } },
      kill: () => { kills += 1 },
      ensureHost: async () => { ensures += 1; return { record, cookie: 'c', identity: record } },
    }))
    assertCode(status, 5, /TRANSITION_UNCERTAIN/u)
    assert.match(status.stdout, /^manager=unmanaged$/mu)
    assert.doesNotMatch(status.stdout, /^manager=(?:process|launchd)$/mu)
    assert.equal(kills, 0)
    assert.equal(ensures, 0)
    assert.equal(authentications, 1)

    for (const verb of ['stop', 'restart'] as const) {
      const result = await runDaemonControl({ verb }, fx.profile, darwinDepsOf(fx, {
        launchctl: launchctl.run,
        readRecord: () => record,
        inspectProcess: () => 'alive',
        authenticate: async () => { authentications += 1; return { record, cookie: 'c', identity: record } },
        kill: () => { kills += 1 },
        ensureHost: async () => { ensures += 1; return { record, cookie: 'c', identity: record } },
      }))
      assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
      assert.equal(kills, 0, `${verb}: contradictory not-running+PID must never SIGTERM`)
      assert.equal(ensures, 0, `${verb}: contradictory not-running+PID must never ensureHost`)
      assert.equal(launchctl.calls.some(args => args[0] === 'bootout' || args[0] === 'bootstrap' || args[0] === 'kickstart'), false,
        `${verb}: contradictory not-running+PID must never bootout/bootstrap/kickstart`)
      if (protocol !== undefined) {
        assert.equal(authentications, 1, `${verb}: non-independent stop-target must stay in business auth mode`)
      }
    }
  }
})

test('darwin restart manages an authenticated incompatible independent Host through kernel identity', async t => {
  const reason = process.platform !== 'darwin' ? 'Darwin kernel seats require macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const oldRecord = darwinRecordOf(fx.scope, { protocol: 'dsh-pi-tui/local/0' as typeof LOCAL_PROTOCOL })
  const newRecord = darwinRecordOf(fx.scope, {
    instanceId: '55555555-5555-4555-8555-555555555555',
    hostPid: 6565,
  })
  let current: LocalInstanceRecord | undefined = oldRecord
  let stopped = false
  let ensured = 0
  const signals: number[] = []
  const restartResult = await runDaemonControl({ verb: 'restart' }, fx.profile, darwinDepsOf(fx, {
    readRecord: () => current,
    inspectProcess: record => {
      if (record.instanceId === oldRecord.instanceId) return stopped ? 'dead' : 'alive'
      return ensured > 0 ? 'alive' : 'dead'
    },
    authenticate: async record => ({ record, cookie: 'c', identity: record }),
    readKernel: pid => {
      if (pid === oldRecord.hostPid) return stopped ? { kind: 'gone' } : { kind: 'alive', identity: oldRecord.hostKernelIdentity }
      if (pid === newRecord.hostPid) return { kind: 'alive', identity: newRecord.hostKernelIdentity }
      return { kind: 'gone' }
    },
    kill: pid => {
      signals.push(pid)
      assert.equal(pid, oldRecord.hostPid)
      stopped = true
    },
    ensureHost: async () => {
      assert.equal(stopped, true)
      ensured += 1
      current = newRecord
      return { record: newRecord, cookie: 'c', identity: newRecord }
    },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(restartResult, 0)
  assert.deepEqual(signals, [oldRecord.hostPid])
  assert.equal(ensured, 1)
  assert.match(restartResult.stdout, /^previous=11111111$/mu)
  assert.match(restartResult.stdout, /^instance=55555555$/mu)
})

test('darwin mutating verbs take the admin seat and another profile keeps its own seat', async t => {
  const reason = process.platform !== 'darwin' ? 'Darwin kernel seats require macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const dir = darwinHostProfileSeatDir(fx.scope.scopeId, fx.accountHome)
  const seat = await bindDarwinKernelSeat(dir, fx.scope.scopeId, 'admin', 'DAEMON_CONTROL_BUSY')
  t.onTestFinished(async () => { await seat.close() })
  const busy = await runDaemonControl({ verb: 'start' }, fx.profile, darwinDepsOf(fx))
  assertCode(busy, 5, /DAEMON_CONTROL_BUSY/u)

  // A different Profile owns a different scope and therefore a different admin
  // seat file: the held seat above must not block it.
  const other = fixture(t)
  let current: LocalInstanceRecord | undefined
  const independent = await runDaemonControl({ verb: 'start' }, other.profile, darwinDepsOf(other, {
    readRecord: () => current,
    inspectProcess: () => (current === undefined ? 'dead' : 'alive'),
    authenticate: async record => ({ record, cookie: 'c', identity: record }),
    ensureHost: async () => {
      current = darwinRecordOf(other.scope)
      return { record: current, cookie: 'c', identity: current }
    },
  }))
  assertCode(independent, 0)
})

// ── stop: explicit supervision only ─────────────────────────────────────────

test('restart refuses a broken current build before signalling or replacing the live Host', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  symlinkSync(join(fx.profile.home, 'missing-payload.mjs'), join(fx.profile.packageRoot, 'dist', 'broken.mjs'))
  let signals = 0
  let ensured = 0
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    readCmdline: () => `node\0${join(fx.profile.packageRoot, 'dist', 'local-host.mjs')}\0`,
    readStarttime: () => record.hostStarttime,
    kill: () => { signals += 1 },
    ensureHost: async () => { ensured += 1; throw new Error('restart must refuse before starting') },
  }))
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /installed payload contains an unresolvable symlink/u)
  assert.doesNotMatch(result.stderr, /command line is unavailable|not the product Host entry/u)
  assert.doesNotMatch(result.stderr, /may interrupt a running Session/u)
  assert.equal(signals, 0, 'a failed strict preflight must not stop the original Host')
  assert.equal(ensured, 0, 'a failed strict preflight must not start a replacement')
})

test('stop with no live Host and no owned unit is an idempotent no-op without metadata IO', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const systemctl = unitSystemctl(join(fx.unitDir, fx.unitName), { loadState: 'not-found' })
  const meta = trackedBrokenMetadataProfile(fx, { label: 'stopped stop' })
  const result = await runDaemonControl({ verb: 'stop' }, meta.profile, depsOf(fx, { systemctl: systemctl.run }))
  assertCode(result, 0)
  assert.match(result.stdout, /^host=stopped$/mu)
  assert.equal(result.stderr, '')
  assert.equal(systemctl.calls.some(args => args.includes('stop')), false, 'nothing may be stopped')
  assert.equal(meta.packageReads(), 0)
  assert.equal(meta.dshReads(), 0)
})

test('stop and restart preflight refusals do not print the running-work notice', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: 9999 })
  for (const verb of ['stop', 'restart'] as const) {
    const result = await runDaemonControl({ verb }, fx.profile, depsOf(fx, {
      systemctl: systemctl.run,
      readRecord: () => record,
      inspectProcess: () => 'alive',
      authenticate: async () => ({ record, cookie: 'c', identity: record }),
    }))
    assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
    assert.doesNotMatch(result.stderr, /may interrupt a running Session/u)
    assert.equal(systemctl.calls.some(args => args.includes('stop') || args.includes('start')), false)
  }
})

test('stop with no live Host omits the running-work notice when post-stop verification fails', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const base = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0 })
  let shows = 0
  const systemctl = async (args: readonly string[]): Promise<SystemctlResult> => {
    if (args.includes('show')) {
      shows += 1
      if (shows === 3) return exited(1, '', 'post-stop manager query failed')
    }
    return await base.run(args)
  }
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, { systemctl }))
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.match(result.stderr, /Host stop may already be committed; final verification failed/u)
  assert.doesNotMatch(result.stderr, /may interrupt a running Session/u)
  assert.equal(base.calls.some(args => args.includes('stop')), false, 'a no-op stop never issues a stop request')
})

test('cold restart with no old Host reports committed uncertainty without the running-work notice', async t => {
  const fx = fixture(t)
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
    ensureHost: async () => {
      throw new DaemonControlError('TRANSITION_UNCERTAIN', 'replacement Host did not start')
    },
  }))
  assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
  assert.match(result.stderr, /Host restart may already be committed; final verification failed/u)
  assert.doesNotMatch(result.stderr, /may interrupt a running Session/u)
})

test('a stop whose manager request committed but timed out keeps the running-work notice', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  let stopCalls = 0
  const systemctl = async (args: readonly string[]): Promise<SystemctlResult> => {
    if (args.includes('stop')) stopCalls += 1
    return exited(0, [
      'LoadState=loaded',
      'ActiveState=active',
      `FragmentPath=${unit.path}`,
      'DropInPaths=',
      'MainPID=4242',
      'UnitFileState=disabled',
      '',
    ].join('\n'))
  }
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    systemctl,
    readKernel: pid => linuxKernel(pid),
    stopTimeoutMs: 0,
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
  assert.match(result.stderr, /stop may already be committed; final verification failed/u)
  assert.match(result.stderr, /may interrupt a running Session/u)
  assert.equal(stopCalls, 1)
})

test('a restart that stopped the managed unit keeps the running-work notice when replacement start fails', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  let stopped = false
  const base = unitSystemctl(unit.path, { activeState: 'active', mainPid: 4242 })
  const systemctl = async (args: readonly string[]): Promise<SystemctlResult> => {
    const outcome = await base.run(args)
    if (args.includes('stop')) stopped = true
    return outcome
  }
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
    systemctl,
    readKernel: pid => (stopped ? { kind: 'gone' } : linuxKernel(pid)),
    ensureHost: async () => {
      throw new DaemonControlError('TRANSITION_UNCERTAIN', 'replacement Host failed to start')
    },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
  assert.match(result.stderr, /Host restart may already be committed; final verification failed/u)
  assert.match(result.stderr, /may interrupt a running Session/u)
  assert.equal(base.calls.filter(args => args.includes('stop')).length, 1)
})

test('stop uses the unit of an activating supervisor that owns the Host', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  const systemctl = unitSystemctl(unit.path, { activeState: 'activating', mainPid: record.hostPid })
  let signals = 0
  let stopped = false
  const run = async (args: readonly string[]): Promise<SystemctlResult> => {
    const result = await systemctl.run(args)
    if (args.includes('stop')) stopped = true
    return result
  }
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    systemctl: run,
    readRecord: () => (stopped ? undefined : record),
    inspectProcess: () => (stopped ? 'dead' : 'alive'),
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    kill: () => { signals += 1 },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(systemctl.calls.some(args => args.includes('stop')), true, 'the verified unit must be stopped through the manager')
  assert.equal(signals, 0, 'a unit-supervised Host is never PID-signalled')
})

test('stop signals an authenticated independent Host when its installed build entry and metadata are unavailable', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const sourceStat = readFileSync('/proc/self/stat', 'utf8')
  const parsed = parseProcessStat(sourceStat)
  assert.notEqual(parsed, undefined)
  if (parsed === undefined) throw new Error('the current process stat must be readable')
  const record = recordOf(fx.scope, { hostPid: process.pid, hostStarttime: parsed.starttime })
  const procRoot = join(fx.profile.dir, 'proc-fixture')
  const statPath = join(procRoot, String(record.hostPid), 'stat')
  mkdirSync(join(procRoot, String(record.hostPid)), { recursive: true, mode: 0o700 })
  writeFileSync(statPath, sourceStat, { mode: 0o600 })
  unlinkSync(join(fx.profile.packageRoot, 'dist', 'local-host.mjs'))
  symlinkSync(join(fx.profile.home, 'missing-payload.mjs'), join(fx.profile.packageRoot, 'dist', 'broken.mjs'))
  const meta = trackedBrokenMetadataProfile(fx, { label: 'independent broken-build stop' })
  let now = 0
  const signals: Array<[number, NodeJS.Signals]> = []
  const result = await runDaemonControl({ verb: 'stop' }, meta.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: recordValue => inspectHostProcess(recordValue, procRoot),
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    readCmdline: () => `node\0${join(fx.profile.packageRoot, 'dist', 'local-host.mjs')}\0`,
    readStarttime: () => record.hostStarttime,
    kill: (pid, signal) => {
      signals.push([pid, signal])
      const stateOffset = sourceStat.lastIndexOf(') ') + 2
      writeFileSync(statPath, `${sourceStat.slice(0, stateOffset)}Z${sourceStat.slice(stateOffset + 1)}`)
    },
    stopTimeoutMs: 100,
    sleep: async () => { now += 50 },
    now: () => now,
  }))
  assertCode(result, 0)
  assert.deepEqual(signals, [[record.hostPid, 'SIGTERM']])
  assert.match(result.stdout, /^host=stopped$/mu)
  assert.match(result.stdout, /^compatibility=none$/mu)
  assert.doesNotMatch(result.stderr, /fingerprint unavailable/u, 'stop has no diagnostic comparison target after the Host is gone')
})

test('stop refuses a live Host whose manager state cannot be confirmed', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  let signals = 0
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    systemctl: async args => args.includes('show') ? exited(1, '', 'bus unavailable') : exited(0),
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    kill: () => { signals += 1 },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.equal(signals, 0, 'an unreadable manager never authorizes a PID signal')
  assert.equal(existsSync(unit.path), true)
})

test('the process identity check reads a real procfs cmdline despite st_size=0', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  // The production default reads THIS process's real /proc/<pid>/cmdline, which
  // reports st_size = 0: a size-based read returns an empty string and would
  // refuse every real independent Host. Node's own argv must come back intact.
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    readRecord: () => {
      const withOwnPid = { ...record, hostPid: process.pid, hostStarttime: readLinuxStarttime(process.pid) }
      return withOwnPid
    },
    inspectProcess: r => (r.hostPid === process.pid ? 'alive' : 'dead'),
    authenticate: async r => ({ record: r, cookie: 'c', identity: r }),
    readStarttime: () => readLinuxStarttime(process.pid),
    kill: () => {},
    sleep: async () => {},
    now: () => 0,
  }))
  // The identity check passed (node is not the Host entry, so the command must
  // refuse on ownership — NOT on an empty command line).
  assertCode(result, 3, /is not the product Host entry/u)
})

test('stop refuses a non-Host command line and never signals it', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  let signals = 0
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    readCmdline: () => 'node\0/tmp/not-the-host.mjs\0',
    kill: () => { signals += 1 },
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.equal(signals, 0)
})

test('stop refuses when the kernel starttime changed before the signal', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  let signals = 0
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    readCmdline: () => `node\0${join(fx.profile.packageRoot, 'dist', 'local-host.mjs')}\0`,
    readStarttime: () => '99999',
    kill: () => { signals += 1 },
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.equal(signals, 0)
})

test('stop signals an independent Host beside a loaded inactive unit and leaves the unit file', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope, { hostPid: 7777 })
  const systemctl = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0 })
  let alive = true
  const signals: number[] = []
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    readRecord: () => alive ? record : undefined,
    inspectProcess: () => alive ? 'alive' : 'dead',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    readCmdline: () => `node\0${join(fx.profile.packageRoot, 'dist', 'local-host.mjs')}\0`,
    readStarttime: () => alive ? record.hostStarttime : undefined,
    kill: pid => { signals.push(pid); alive = false },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.deepEqual(signals, [7777])
  assert.equal(systemctl.calls.some(args => args.includes('stop')), false, 'an inactive unit is not stopped through systemd')
  assert.equal(existsSync(unit.path), true, 'stop must never remove the unit file')
})

test('a stop that cannot confirm the Host exit is TRANSITION_UNCERTAIN, not stopped', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  let now = 0
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    readCmdline: () => `node\0${join(fx.profile.packageRoot, 'dist', 'local-host.mjs')}\0`,
    readStarttime: () => record.hostStarttime,
    kill: () => {},
    stopTimeoutMs: 100,
    sleep: async () => { now += 50 },
    now: () => now,
  }))
  assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
  assert.match(result.stderr, /Host stop may already be committed; final verification failed/u)
  assert.match(result.stderr, /Run daemon status before retrying/u)
})

/** Wait until a held fake entered its awaited phase (real event, no fixed sleep). */
async function waitUntil(predicate: () => boolean): Promise<void> {
  for (;;) {
    if (predicate()) return
    await new Promise(resolve => setImmediate(resolve))
  }
}

test('an abort during the pre-flight snapshot starts no Host and creates no scope', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedUnit(fx)
  const controller = new AbortController()
  let releaseGate: (() => void) | undefined
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  let showEntered = false
  let ensured = 0
  const resultPromise = runDaemonControl({ verb: 'start' }, fx.profile, depsOf(fx, {
    signal: controller.signal,
    systemctl: async args => {
      if (args.includes('show')) {
        showEntered = true
        await gate
        return exited(0, [
          'LoadState=loaded',
          'ActiveState=inactive',
          `FragmentPath=${join(fx.unitDir, fx.unitName)}`,
          'DropInPaths=',
          'MainPID=0',
          'UnitFileState=disabled',
          '',
        ].join('\n'))
      }
      return exited(0)
    },
    ensureHost: async () => { ensured += 1; throw new Error('must not start after abort') },
  }))
  await waitUntil(() => showEntered)
  controller.abort()
  releaseGate?.()
  const result = await resultPromise
  assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
  assert.equal(ensured, 0, 'an aborted pre-flight must never commit a Host start')
  assert.equal(existsSync(fx.scope.dir), false, 'an aborted pre-flight must not create the run directory')
})

test('an abort during the restart pre-flight commits no stop, reload or start', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0 })
  const controller = new AbortController()
  let releaseGate: (() => void) | undefined
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  let entered = false
  let ensured = 0
  const resultPromise = runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
    signal: controller.signal,
    systemctl: async args => {
      if (args.includes('show')) {
        entered = true
        await gate
      }
      return await systemctl.run(args)
    },
    ensureHost: async () => { ensured += 1; throw new Error('must not start after abort') },
  }))
  await waitUntil(() => entered)
  controller.abort()
  releaseGate?.()
  const result = await resultPromise
  assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
  assert.equal(ensured, 0)
  assert.equal(systemctl.calls.some(args => args.includes('stop')), false, 'no stop may be committed after abort')
  assert.equal(systemctl.calls.some(args => args.includes('daemon-reload')), false, 'no reload may be committed after abort')
  assert.equal(existsSync(unit.path), true, 'the owned unit file must be untouched')
})

test('a second concurrent management operation is DAEMON_CONTROL_BUSY', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const { bindProcessSeat } = await import('../../src/app/remote-process/local-scope.ts')
  const seat = await bindProcessSeat(`\0dsh-pi-tui-admin-${fx.scope.scopeId.slice(0, 40)}`, 'DAEMON_CONTROL_BUSY')
  t.onTestFinished(async () => { await seat.close() })
  const result = await runDaemonControl({ verb: 'start' }, fx.profile, depsOf(fx))
  assertCode(result, 5, /DAEMON_CONTROL_BUSY/u)
})

// ── start / restart ─────────────────────────────────────────────────────────

test('warm start prints sanitized five-line Host facts beside the exact foreign unit, broken payload and manager error', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  const profile = { ...fx.profile, name: 'pi-tui\nignored' }
  const unitName = buildUnitName(profile.name, fx.scope.scopeId)
  const unitPath = join(fx.unitDir, unitName)
  const content = renderUnitContent({
    dshHome: fx.scope.dshHome,
    profileRealpath: fx.scope.profileRealpath,
    profile: fx.profile.name,
    scopeId: fx.scope.scopeId,
    nodePath: process.execPath,
    hostEntryPath: fx.stableEntry,
    dshAnchor: fx.profile.installAnchor,
  })
  writeFileSync(unitPath, content.replace('X-DshPiTuiOwner=local-host-manager-v1', 'X-DshPiTuiOwner=someone-else'), { mode: 0o600 })
  symlinkSync(join(fx.profile.home, 'missing-payload.mjs'), join(fx.profile.packageRoot, 'dist', 'broken.mjs'))
  const managerCalls: string[][] = []
  let recordReads = 0
  let ensured = 0
  const result = await runDaemonControl({ verb: 'start' }, profile, depsOf(fx, {
    systemctl: async args => { managerCalls.push([...args]); return exited(1, '', 'manager unavailable') },
    readRecord: () => { recordReads += 1; return record },
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    ensureHost: async () => { ensured += 1; throw new Error('must not ensure') },
  }))
  assertCode(result, 0)
  assert.equal(result.stdout, `profile=pi-tuiignored\nhost=ready\ncompatibility=compatible\npid=${String(record.hostPid)}\ninstance=${record.instanceId.slice(0, 8)}\n`)
  assert.equal(result.stderr, '')
  assert.equal(recordReads, 1, 'the host-only observation runs exactly once')
  assert.equal(ensured, 0)
  assert.deepEqual(managerCalls, [], 'a warm start never reads the exact foreign definition or queries the manager')
})

test('start refuses an incompatible live Host without starting another one', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = recordOf(fx.scope, { protocol: 'dsh-pi-tui/local/0' as typeof LOCAL_PROTOCOL })
  let ensured = 0
  const result = await runDaemonControl({ verb: 'start' }, fx.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    ensureHost: async () => { ensured += 1; throw new Error('must not ensure') },
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.doesNotMatch(result.stderr, /daemon port auto/u,
    'ownership/authentication refusal is not a Host startup or OS failure')
  assert.equal(ensured, 0)
})

test('start refuses a live Host that fails authentication and never starts a replacement', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  let ensured = 0
  const result = await runDaemonControl({ verb: 'start' }, fx.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => { throw new LocalScopeError('HOST_AUTH_FAILED', 'no cookie') },
    ensureHost: async () => { ensured += 1; throw new Error('a live Host must never be replaced') },
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.equal(ensured, 0)
})

test('start refuses an unreadable Host registry and never starts a replacement', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  let ensured = 0
  const result = await runDaemonControl({ verb: 'start' }, fx.profile, depsOf(fx, {
    readRecord: () => { throw new LocalScopeError('LOCAL_FILE_UNSAFE', 'registry is unsafe') },
    inspectProcess: () => 'dead',
    ensureHost: async () => { ensured += 1; throw new Error('an unreadable Host must never be replaced') },
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.equal(ensured, 0)
})

test('warm start with an installed definition never invokes an erroring manager', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  let ensured = 0
  const systemctlCalls: string[][] = []
  const result = await runDaemonControl({ verb: 'start' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      systemctlCalls.push([...args])
      return exited(1, '', 'bus broke')
    },
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    ensureHost: async () => { ensured += 1; throw new Error('a live Host must be reused, not re-ensured') },
  }))
  assertCode(result, 0)
  assert.equal(result.stdout, `profile=pi-tui\nhost=ready\ncompatibility=compatible\npid=${String(record.hostPid)}\ninstance=${record.instanceId.slice(0, 8)}\n`)
  assert.equal(ensured, 0, 'a live authenticated Host must be reused without any ensure call')
  assert.deepEqual(systemctlCalls, [], 'the installed definition is neither read nor queried on a warm start')
})

test('status combines manager failure with one authenticated ACP observation', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  let acpObservations = 0
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    systemctl: async (args: readonly string[]): Promise<SystemctlResult> => args.includes('show') ? exited(1, '', 'bus is broken') : exited(0),
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    observeAcpStatus: async verified => {
      acpObservations += 1
      assert.equal(verified.identity.instanceId, record.instanceId)
      return { state: 'enabled' }
    },
  }))
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.match(result.stdout, /^host=ready$/mu, 'the authenticated readiness stays truthful')
  assert.match(result.stdout, /^user-manager=error$/mu)
  assert.match(result.stdout, /^manager=unmanaged$/mu, 'without the authoritative unit state, process supervision is unproven')
  assert.match(result.stdout, /^compatibility=compatible$/mu)
  assert.match(result.stdout, /^acp=enabled$/mu)
  assert.ok(result.stdout.split('\n').includes(`acp-socket=${join(fx.scope.dir, 'acp.sock')}`))
  assert.equal(acpObservations, 1)
})

test('start reports a manager error for an installed unit without falling back to a process Host', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  writeOwnedUnit(fx)
  let ensured = 0
  const result = await runDaemonControl({ verb: 'start' }, fx.profile, depsOf(fx, {
    systemctl: async args => args.includes('show') ? exited(1, '', 'bus is broken') : exited(0),
    ensureHost: async () => { ensured += 1; throw new Error('must not ensure') },
  }))
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.doesNotMatch(result.stderr, /already.*committed|final verification failed/u, 'a pre-flight refusal committed no operation')
  assert.match(result.stderr, /daemon status.*daemon logs.*daemon port auto.*daemon port <number>/u,
    'start OS/startup failures carry the conditional recovery guidance')
  assert.equal(ensured, 0)
})

test('start with no installed unit never depends on the user manager and avoids duplicate post-ensure auth', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  let ensured = 0
  let authCalls = 0
  const calls: string[][] = []
  const result = await runDaemonControl({ verb: 'start' }, fx.profile, depsOf(fx, {
    systemctl: async args => { calls.push([...args]); return exited(1, '', 'no manager') },
    ensureHost: async () => {
      ensured += 1
      const record = recordOf(fx.scope)
      return { record, cookie: 'c', identity: record }
    },
    readRecord: () => ensured > 0 ? recordOf(fx.scope) : undefined,
    inspectProcess: () => 'alive',
    authenticate: async record => { authCalls += 1; return { record, cookie: 'c', identity: record } },
  }))
  assertCode(result, 0)
  assert.equal(ensured, 1)
  assert.equal(authCalls, 0, 'cold start must rely on ensure returned identity without extra /connect auth')
  assert.deepEqual(calls, [], 'no unit means NO manager access, even on a broken manager')
  assert.match(result.stdout, /^manager=process$/mu)
})

test('restart refuses to start when the old Host exit is unconfirmed', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = recordOf(fx.scope)
  let ensured = 0
  let now = 0
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    readCmdline: () => `node\0${join(fx.profile.packageRoot, 'dist', 'local-host.mjs')}\0`,
    readStarttime: () => record.hostStarttime,
    kill: () => {},
    ensureHost: async () => { ensured += 1; throw new Error('must not ensure') },
    stopTimeoutMs: 100,
    sleep: async () => { now += 50 },
    now: () => now,
  }))
  assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
  assert.equal(ensured, 0, 'a stop that did not settle must never be followed by a start')
})

test('a failed native unit start has no detached restart fallback', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, {
    activeState: 'inactive',
    mainPid: 0,
    startResult: exited(1, '', 'unit start rejected'),
  })
  let startAttempts = 0
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    ensureHost: async () => {
      startAttempts += 1
      const started = await systemctl.run(['--user', '--no-pager', '--no-ask-password', 'start', fx.unitName])
      if (started.kind === 'exited' && started.code !== 0) throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'native unit start failed')
      throw new Error('the rejected manager start must decide the result')
    },
    sleep: async () => {},
    now: () => 0,
  }))
  assert.notEqual(result.code, 0)
  assert.equal(startAttempts, 1, 'only the verified native definition was attempted')
  assert.equal(systemctl.calls.filter(args => args.includes('start')).length, 1)
  assert.equal(systemctl.calls.some(args => args.includes('daemon-reload')), false, 'a failed start rewrites nothing')
  assert.equal(readFileSync(unit.path, 'utf8'), unit.content)
})

test('managed restart executes an old-format owned unit byte-for-byte without preflighting the current package', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const content = withRetiredUnitMetadata(renderUnitContent({
    dshHome: fx.scope.dshHome,
    profileRealpath: fx.scope.profileRealpath,
    profile: 'pi-tui',
    scopeId: fx.scope.scopeId,
    nodePath: process.execPath,
    hostEntryPath: fx.stableEntry,
    dshAnchor: fx.profile.installAnchor,
  }))
  const path = join(fx.unitDir, fx.unitName)
  writeFileSync(path, content, { mode: 0o600 })
  // A detached restart would materialize this build and refuse before any
  // signal; a managed restart must execute the user's native definition.
  symlinkSync(join(fx.profile.home, 'missing-payload.mjs'), join(fx.profile.packageRoot, 'dist', 'broken.mjs'))
  const oldRecord = recordOf(fx.scope)
  const newRecord = recordOf(fx.scope, { instanceId: '77777777-7777-4777-8777-777777777777', hostPid: 9797 })
  const systemctl = unitSystemctl(path, { activeState: 'active', mainPid: oldRecord.hostPid, startPid: newRecord.hostPid })
  let stopped = false
  let ensured = 0
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      if (args.includes('start')) {
        assert.equal(existsSync(path), true, 'the native manager must select the owned definition')
        assert.equal(readFileSync(path, 'utf8'), content, 'the native definition is never rewritten before execution')
        assert.ok(args.includes(fx.unitName), 'the exact Profile unit is dispatched')
      }
      const outcome = await systemctl.run(args)
      if (args.includes('stop')) stopped = true
      return outcome
    },
    readRecord: () => (stopped ? (ensured > 0 ? newRecord : undefined) : oldRecord),
    inspectProcess: recordValue => (recordValue?.instanceId === newRecord.instanceId ? 'alive' : stopped ? 'dead' : 'alive'),
    authenticate: async recordValue => ({ record: recordValue, cookie: 'c', identity: recordValue }),
    ensureHost: async () => {
      ensured += 1
      await systemctl.run(['--user', '--no-pager', '--no-ask-password', 'start', fx.unitName])
      return { record: newRecord, cookie: 'c', identity: newRecord }
    },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(ensured, 1)
  assert.equal(stopped, true)
  assert.equal(systemctl.calls.some(args => args.includes('stop')), true)
  assert.equal(systemctl.calls.some(args => args.includes('start')), true)
  assert.equal(readFileSync(path, 'utf8'), content, 'retired metadata values are ignored and the bytes stay unchanged')
  assert.equal(systemctl.calls.some(args => args.includes('daemon-reload')), false)
  assert.match(result.stdout, /^previous=11111111$/mu)
  assert.match(result.stdout, /^manager=systemd$/mu)
  assert.match(result.stdout, /^compatibility=compatible$/mu)
  assert.match(result.stdout, /^instance=77777777$/mu)
  assert.match(result.stderr, /may interrupt a running Session/u)
})

test('restart recovers a verified unit without authenticating the old Host or extra post-ensure auth', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const oldRecord = recordOf(fx.scope)
  const newRecord = recordOf(fx.scope, { instanceId: '33333333-3333-4333-8333-333333333333', hostPid: 6363 })
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: oldRecord.hostPid, startPid: newRecord.hostPid })
  let stopped = false
  let ensured = 0
  let authCalls = 0
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      const outcome = await systemctl.run(args)
      if (args.includes('stop')) stopped = true
      return outcome
    },
    readRecord: () => (stopped ? (ensured > 0 ? newRecord : undefined) : oldRecord),
    inspectProcess: recordValue => (recordValue?.instanceId === newRecord.instanceId ? 'alive' : stopped ? 'dead' : 'alive'),
    authenticate: async recordValue => {
      authCalls += 1
      return { record: recordValue, cookie: 'c', identity: recordValue }
    },
    ensureHost: async () => {
      ensured += 1
      await systemctl.run(['--user', '--no-pager', 'start', fx.unitName])
      return { record: newRecord, cookie: 'c', identity: newRecord }
    },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(ensured, 1)
  assert.equal(authCalls, 0, 'native restart must neither authenticate old Host nor repeat post-ensure auth')
  assert.equal(systemctl.calls.some(args => args.includes('stop')), true, 'the verified old unit must be stopped')
  assert.match(result.stdout, /^instance=33333333$/mu)
})

test('restart refuses an unmatched live Host even when authentication failed', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const oldRecord = recordOf(fx.scope)
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: 9999 })
  let ensured = 0
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    readRecord: () => oldRecord,
    inspectProcess: () => 'alive',
    authenticate: async () => { throw new LocalScopeError('HOST_AUTH_FAILED', 'tampered launch material') },
    ensureHost: async () => { ensured += 1; throw new Error('must not start a second Host past an unmatched supervisor') },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.equal(ensured, 0)
  assert.equal(systemctl.calls.some(args => args.includes('stop')), false, 'an unmatched unit is not stopped as the old Host')
})

test('restart starts a fresh authenticated instance after the old Host stopped with zero extra post-ensure HTTP auth', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const oldRecord = recordOf(fx.scope)
  const newRecord = recordOf(fx.scope, { instanceId: '22222222-2222-4222-8222-222222222222', hostPid: 5252 })
  let alive = true
  let ensured = 0
  let postEnsureAuthCalls = 0
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
    // Before ensureHost runs the old registry is still the only candidate; after
    // the start it must resolve to the NEW instance.
    readRecord: () => alive ? oldRecord : (ensured > 0 ? newRecord : undefined),
    inspectProcess: recordValue => recordValue?.instanceId === oldRecord.instanceId
      ? (alive ? 'alive' : 'dead')
      : recordValue?.instanceId === newRecord.instanceId ? 'alive' : 'dead',
    authenticate: async recordValue => {
      if (ensured > 0) postEnsureAuthCalls += 1
      return { record: recordValue, cookie: 'c', identity: recordValue }
    },
    readCmdline: () => `node\0${join(fx.profile.packageRoot, 'dist', 'local-host.mjs')}\0`,
    readStarttime: () => oldRecord.hostStarttime,
    kill: () => { alive = false },
    ensureHost: async () => { ensured += 1; return { record: newRecord, cookie: 'c', identity: newRecord } },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(ensured, 1)
  assert.equal(postEnsureAuthCalls, 0, 'post-ensure verification must not repeat /connect HTTP auth')
  assert.match(result.stdout, /^instance=22222222$/mu)
})

const HOST_ENTRY = (fx: Fixture): string => `node\0${join(fx.profile.packageRoot, 'dist', 'local-host.mjs')}\0`

for (const [kind, overrides] of INCOMPATIBLE_HOSTS) {
  test(`stop signals the exact authenticated independent Host with a different ${kind} once`, async t => {
    const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    const record = recordOf(fx.scope, { hostPid: 7777, ...overrides })
    let alive = true
    const signals: Array<[number, NodeJS.Signals]> = []
    const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
      readRecord: () => (alive ? record : undefined),
      inspectProcess: () => (alive ? 'alive' : 'dead'),
      authenticate: async () => ({ record, cookie: 'c', identity: record }),
      readCmdline: () => HOST_ENTRY(fx),
      readStarttime: () => (alive ? record.hostStarttime : undefined),
      kill: (pid, signal) => { signals.push([pid, signal]); alive = false },
      sleep: async () => {},
      now: () => 0,
    }))
    assertCode(result, 0)
    assert.deepEqual(signals, [[7777, 'SIGTERM']])
    assert.match(result.stdout, /^host=stopped$/mu)
  })
}

test('restart of an authenticated incompatible independent Host starts a compatible instance only after the old one is terminal', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const oldRecord = recordOf(fx.scope, { dshVersion: '0.1.0' })
  const newRecord = recordOf(fx.scope, { instanceId: '44444444-4444-4444-8444-444444444444', hostPid: 4444 })
  let alive = true
  let ensured = 0
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
    readRecord: () => (alive ? oldRecord : (ensured > 0 ? newRecord : undefined)),
    inspectProcess: recordValue => (recordValue.instanceId === newRecord.instanceId || alive ? 'alive' : 'dead'),
    authenticate: async recordValue => ({ record: recordValue, cookie: 'c', identity: recordValue }),
    readCmdline: () => HOST_ENTRY(fx),
    readStarttime: () => oldRecord.hostStarttime,
    kill: () => { alive = false },
    ensureHost: async () => {
      assert.equal(alive, false, 'the replacement starts only after the old instance is terminal')
      ensured += 1
      return { record: newRecord, cookie: 'c', identity: newRecord }
    },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(ensured, 1)
  assert.match(result.stdout, /^previous=11111111$/mu)
  assert.match(result.stdout, /^instance=44444444$/mu)
})

for (const verb of ['stop', 'restart'] as const) {
  test(`${verb} refuses an incompatible independent Host that cannot prove its identity, even beside an idle verified unit`, async t => {
    const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    const unit = writeOwnedUnit(fx)
    const record = recordOf(fx.scope, { dshVersion: '0.1.0' })
    const systemctl = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0 })
    const result = await runDaemonControl({ verb }, fx.profile, depsOf(fx, {
      systemctl: systemctl.run,
      readRecord: () => record,
      inspectProcess: () => 'alive',
      authenticate: async () => { throw new LocalScopeError('HOST_AUTH_FAILED', 'launch material rejected') },
      readCmdline: () => HOST_ENTRY(fx),
      readStarttime: () => record.hostStarttime,
      kill: () => { throw new Error('an unauthenticated Host must not be signalled') },
      ensureHost: async () => { throw new Error('an unauthenticated Host must not be replaced') },
    }))
    assertCode(result, 3, /launch material rejected/u)
    assert.equal(systemctl.calls.some(args => args.includes('stop') || args.includes('start')), false)
  })
}

test('stop refuses and signals nothing when the registry names another instance after the fresh authentication', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = recordOf(fx.scope, { dshVersion: '0.1.0' })
  const replacement = recordOf(fx.scope, { instanceId: '66666666-6666-4666-8666-666666666666' })
  let authentications = 0
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    readRecord: () => (authentications >= 2 ? replacement : record),
    inspectProcess: () => 'alive',
    authenticate: async () => { authentications += 1; return { record, cookie: 'c', identity: record } },
    readCmdline: () => HOST_ENTRY(fx),
    readStarttime: () => record.hostStarttime,
    kill: () => { throw new Error('a replaced registry must not be signalled') },
  }))
  assertCode(result, 3, /registry changed before the stop dispatch/u)
})

test('restart does not start a Host when a live successor appears after the old instance stopped', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const oldRecord = recordOf(fx.scope, { dshVersion: '0.1.0' })
  const successor = recordOf(fx.scope, { instanceId: '88888888-8888-4888-8888-888888888888', hostPid: 8888 })
  let stopped = false
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
    readRecord: () => (stopped ? successor : oldRecord),
    inspectProcess: recordValue => (recordValue.instanceId === successor.instanceId ? 'alive' : stopped ? 'dead' : 'alive'),
    authenticate: async recordValue => ({ record: recordValue, cookie: 'c', identity: recordValue }),
    readCmdline: () => HOST_ENTRY(fx),
    readStarttime: () => oldRecord.hostStarttime,
    kill: () => { stopped = true },
    ensureHost: async () => { throw new Error('a live successor must not be controlled or replaced') },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
  assert.match(result.stderr, /Host restart may already be committed/u)
})

test('start and the ACP stdio target never authenticate or replace an incompatible live Host', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const record = recordOf(fx.scope, { dshVersion: '0.1.0' })
  let authentications = 0
  let ensures = 0
  let acpObservations = 0
  const deps = depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => { authentications += 1; return { record, cookie: 'c', identity: record } },
    ensureHost: async () => { ensures += 1; return { record, cookie: 'c', identity: record } },
    observeAcpStatus: async () => { acpObservations += 1; return { state: 'enabled' } },
  })
  assertCode(await runDaemonControl({ verb: 'start' }, fx.profile, deps), 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.deepEqual(await readAcpStdioTarget(fx.profile, undefined, deps), { kind: 'host-unavailable' })
  assert.equal(authentications, 0)
  assert.equal(ensures, 0)
  assert.equal(acpObservations, 0)
})

test('restart of an incompatible independent Host refuses to start when the old instance does not terminate', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const oldRecord = recordOf(fx.scope, { dshVersion: '0.1.0' })
  let ensured = 0
  let now = 0
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
    readRecord: () => oldRecord,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record: oldRecord, cookie: 'c', identity: oldRecord }),
    readCmdline: () => HOST_ENTRY(fx),
    readStarttime: () => oldRecord.hostStarttime,
    kill: () => {},
    ensureHost: async () => { ensured += 1; throw new Error('must not ensure while old Host is live') },
    stopTimeoutMs: 100,
    sleep: async () => { now += 50 },
    now: () => now,
  }))
  assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
  assert.match(result.stderr, /Host stop may already be committed/u)
  assert.equal(ensured, 0)
})

test('supervision failures take precedence over an authenticatable incompatible Host without signalling or ensuring', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope, { dshVersion: '0.1.0' })
  for (const verb of ['status', 'stop', 'restart'] as const) {
    let queryKills = 0
    let queryEnsures = 0
    const queryCalls: string[][] = []
    const queryFailed = await runDaemonControl({ verb }, fx.profile, depsOf(fx, {
      systemctl: async args => { queryCalls.push([...args]); return args.includes('show') ? exited(1, '', 'bus unavailable') : exited(0) },
      readRecord: () => record,
      inspectProcess: () => 'alive',
      authenticate: async () => ({ record, cookie: 'c', identity: record }),
      kill: () => { queryKills += 1 },
      ensureHost: async () => { queryEnsures += 1; return { record, cookie: 'c', identity: record } },
    }))
    assertCode(queryFailed, 4, /MANAGER_OR_OS_FAILURE/u)
    assert.equal(queryKills, 0, `${verb}: query failure must never signal`)
    assert.equal(queryEnsures, 0, `${verb}: query failure must never ensure`)
    assert.equal(queryCalls.some(args => args.includes('stop') || args.includes('start')), false)
    if (verb === 'status') {
      assert.match(queryFailed.stdout, /^manager=unmanaged$/mu)
      assert.match(queryFailed.stdout, /^user-manager=error$/mu)
    }

    let wrongPidKills = 0
    let wrongPidEnsures = 0
    const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: 9999 })
    const wrongPid = await runDaemonControl({ verb }, fx.profile, depsOf(fx, {
      systemctl: systemctl.run,
      readRecord: () => record,
      inspectProcess: () => 'alive',
      authenticate: async () => ({ record, cookie: 'c', identity: record }),
      kill: () => { wrongPidKills += 1 },
      ensureHost: async () => { wrongPidEnsures += 1; return { record, cookie: 'c', identity: record } },
    }))
    assertCode(wrongPid, 3, /unit MainPID is not the authenticated Host/u)
    assert.equal(wrongPidKills, 0, `${verb}: MainPID mismatch must never signal`)
    assert.equal(wrongPidEnsures, 0, `${verb}: MainPID mismatch must never ensure`)
    assert.equal(systemctl.calls.some(args => args.includes('stop') || args.includes('start')), false)
    if (verb === 'status') {
      assert.match(wrongPid.stdout, /^manager=unmanaged$/mu)
      assert.doesNotMatch(wrongPid.stdout, /^manager=(?:process|systemd)$/mu)
    }
  }
})

// ── logs ────────────────────────────────────────────────────────────────────

test('logs reads the deterministic user-unit journal and fixed file independently with per-source budgets', async t => {
  const fx = fixture(t)
  mkdirSync(fx.scope.dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(fx.scope.dir, 'host.log'), 'fixed one\nfixed two\nfixed three\n', { mode: 0o600 })
  const result = await runDaemonControl({ verb: 'logs', lines: 2 }, fx.profile, depsOf(fx, {
    systemctl: async () => { throw new Error('logs must not query systemctl') },
    readRecord: () => { throw new Error('logs must not read a Host record') },
    inspectProcess: () => { throw new Error('logs must not inspect a Host process') },
    authenticate: async () => { throw new Error('logs must not authenticate a Host') },
    journal: async () => {
      return { stdout: 'journal one\n\u001b[31mtoken=SECRET\u001b[0m journal two\njournal three\n' }
    },
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^\[dsh-pi-tui daemon: host\.log\]$/mu)
  assert.match(result.stdout, /^\[dsh-pi-tui daemon: systemd user-unit journal\]$/mu)
  assert.match(result.stdout, /fixed two\nfixed three/u)
  assert.doesNotMatch(result.stdout, /fixed one|journal one/u)
  assert.match(result.stdout, /journal two\njournal three/u)
  assert.doesNotMatch(result.stdout, /\u001b|SECRET/u)
  assert.match(result.stderr, /best-effort sanitized/u)
})

test('logs sanitizes bounded raw samples before applying per-source display limits', async t => {
  const reason = process.platform === 'win32' ? 'POSIX fixed-file acquisition test' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  mkdirSync(fx.scope.dir, { recursive: true, mode: 0o700 })
  const raw = 'earlier-real-diagnostic\n\u001b]0;title\ninside\u0007\n'
  writeFileSync(join(fx.scope.dir, 'host.log'), raw, { mode: 0o600 })
  const result = await runDaemonControl({ verb: 'logs', lines: 2 }, fx.profile, depsOf(fx, {
    systemctl: async () => { throw new Error('logs must not query systemctl') },
    journal: async () => ({ stdout: raw }),
  }))
  assertCode(result, 0)
  assert.equal((result.stdout.match(/earlier-real-diagnostic/gu) ?? []).length, 2,
    'both the fixed file and journal must retain readable content before their display-line cap')
  assert.match(result.stdout, /^\[dsh-pi-tui daemon: host\.log\]$/mu)
  assert.match(result.stdout, /^\[dsh-pi-tui daemon: systemd user-unit journal\]$/mu)
  assert.doesNotMatch(result.stdout, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u)
})

test('logs reads scope host.log with a broken current build/metadata and zero Host or manager discovery', async t => {
  const fx = fixture(t)
  const liveRecord = recordOf(fx.scope)
  symlinkSync(join(fx.profile.home, 'missing-payload.mjs'), join(fx.profile.packageRoot, 'dist', 'broken.mjs'))
  const meta = trackedBrokenMetadataProfile(fx, { label: 'logs' })
  let recordReads = 0
  let inspectCalls = 0
  let authCalls = 0
  let ensures = 0
  const systemctlCalls: string[][] = []
  const result = await runDaemonControl({ verb: 'logs', lines: 5 }, meta.profile, depsOf(fx, {
    readRecord: () => { recordReads += 1; return liveRecord },
    inspectProcess: () => { inspectCalls += 1; return 'alive' },
    authenticate: async r => { authCalls += 1; return { record: r, cookie: 'c', identity: r } },
    ensureHost: async () => { ensures += 1; return { record: liveRecord, cookie: 'c', identity: liveRecord } },
    systemctl: async args => { systemctlCalls.push([...args]); return exited(0) },
    journal: async () => undefined,
    hostLogTail: async (path) => {
      assert.equal(path, join(fx.scope.dir, 'host.log'))
      return 'independent line\n'
    },
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /independent line/u)
  assert.equal(existsSync(fx.scope.dir), false, 'logs must not create the scope')
  assert.equal(recordReads, 0)
  assert.equal(inspectCalls, 0)
  assert.equal(authCalls, 0)
  assert.equal(ensures, 0)
  assert.deepEqual(systemctlCalls, [])
  assert.equal(meta.packageReads(), 0)
  assert.equal(meta.dshReads(), 0)
})

test('logs does not treat a truncation marker or control-only text as content', async t => {
  const fx = fixture(t)
  for (const value of [`${LOG_TRUNCATION_MARKER}\n`, `\n${LOG_TRUNCATION_MARKER}\n`, '\u001b[31m\u0000\u0085\r\t']) {
    const result = await runDaemonControl({ verb: 'logs' }, fx.profile, depsOf(fx, {
      journal: async () => undefined,
      hostLogTail: async () => value,
    }))
    assertCode(result, 4, /LOG_SOURCE_UNAVAILABLE/u)
    assert.equal(result.stdout, '')
  }
})

test('Windows logs reads only the fixed host.log and never probes a manager', async t => {
  const fx = fixture(t)
  const result = await runDaemonControl({ verb: 'logs', lines: 7 }, fx.profile, {
    platform: 'win32',
    readRecord: () => { throw new Error('logs must not read a Host record') },
    authenticate: async () => { throw new Error('logs must not authenticate a Host') },
    systemctl: async () => { throw new Error('Windows has no systemd source') },
    journal: async () => { throw new Error('Windows has no journal source') },
    hostLogTail: async (path) => {
      assert.equal(path, join(fx.scope.dir, 'host.log'))
      return 'Windows fixed log\n'
    },
  })
  assertCode(result, 0)
  assert.match(result.stdout, /^\[dsh-pi-tui daemon: host\.log\]$/mu)
  assert.match(result.stdout, /Windows fixed log/u)
})

function journalctlProbePath(fx: Fixture, source: string): string {
  const dir = join(fx.profile.home, 'journalctl-bin')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'journalctl'), `#!${process.execPath}\n${source}\n`, { mode: 0o700 })
  return `${dir}:${process.env.PATH ?? ''}`
}

test('a missing journal executable is ordinary absence and never discards fixed content', async t => {
  const fx = fixture(t)
  const originalPath = process.env.PATH
  process.env.PATH = fx.unitDir
  try {
    const partial = await runDaemonControl({ verb: 'logs' }, fx.profile, depsOf(fx, {
      hostLogTail: async () => 'fixed survivor\n',
    }))
    assertCode(partial, 0)
    assert.match(partial.stdout, /fixed survivor/u)
    assert.doesNotMatch(partial.stderr, /warning:/u)
    const empty = await runDaemonControl({ verb: 'logs' }, fx.profile, depsOf(fx, {
      hostLogTail: async () => undefined,
      systemctl: async () => { throw new Error('logs must not query systemctl') },
    }))
    assertCode(empty, 4, /LOG_SOURCE_UNAVAILABLE/u)
    assert.equal(empty.stdout, '')
    assert.equal(existsSync(fx.scope.dir), false)
    assert.doesNotMatch(empty.stderr, /warning:/u)
  } finally {
    process.env.PATH = originalPath
  }
})

test('journalctl stdout overflow keeps real content within a one-line budget and emits one metadata marker', async t => {
  const fx = fixture(t)
  const originalPath = process.env.PATH
  process.env.PATH = journalctlProbePath(fx, "process.stdout.write('x'.repeat(300_000))")
  try {
    const result = await runDaemonControl({ verb: 'logs', lines: 1 }, fx.profile, depsOf(fx, {
      hostLogTail: async () => undefined,
    }))
    assertCode(result, 0)
    assert.match(result.stdout, /^\[dsh-pi-tui daemon: systemd user-unit journal\]\nx{2000}\n/u)
    assert.equal((result.stdout.match(/\[dsh-pi-tui daemon: log output truncated\]/gu) ?? []).length, 1)
    assert.doesNotMatch(result.stdout, /x{2001}/u)
  } finally {
    process.env.PATH = originalPath
  }
})

test('journalctl stdout overflow with sanitize-empty captured content exits 4 without a header or marker', async t => {
  const fx = fixture(t)
  const originalPath = process.env.PATH
  process.env.PATH = journalctlProbePath(fx, "process.stdout.write(' '.repeat(300_000))")
  try {
    const result = await runDaemonControl({ verb: 'logs', lines: 1 }, fx.profile, depsOf(fx, {
      hostLogTail: async () => undefined,
    }))
    assertCode(result, 4, /LOG_SOURCE_UNAVAILABLE/u)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /journal produced no readable content/u)
  } finally {
    process.env.PATH = originalPath
  }
})

test('journalctl stderr overflow fails that source instead of presenting stdout as success', async t => {
  const fx = fixture(t)
  const originalPath = process.env.PATH
  process.env.PATH = journalctlProbePath(fx, "process.stdout.write('must not appear\\n'); process.stderr.write('e'.repeat(300_000))")
  try {
    const result = await runDaemonControl({ verb: 'logs' }, fx.profile, depsOf(fx, {
      hostLogTail: async () => 'fixed stderr-overflow survivor\n',
    }))
    assertCode(result, 0)
    assert.doesNotMatch(result.stdout, /must not appear/u)
    assert.match(result.stdout, /fixed stderr-overflow survivor/u)
    assert.match(result.stderr, /journal could not be read/u)
    assert.doesNotMatch(result.stderr, /e{100}/u)
  } finally {
    process.env.PATH = originalPath
  }
})

test('logs reads the exact user-unit journal and sanitizes real child output', async t => {
  const fx = fixture(t)
  const text = [
    'GET http://127.0.0.1:4517/connect?token=QUERYSECRET',
    'Authorization: Bearer HEADERSECRET',
    'Proxy-Authorization: Basic UHJveHlTZWNyZXQ=',
    'X-Api-Key: APISECRET',
    'Cookie: sid=COOKIESECRET; token=COOKIETOKEN',
    'Set-Cookie: session=SETCOOKIESECRET',
    'password: MULTI WORD SECRET',
    'api_key=GENERICSECRET',
    'safe\u001b]52;c;YXR0YWNr\u0007after\u009b31mred\u001b[0m\r\nnext\rcol\ttab 中文😀',
    'normal line',
  ].join('\n')
  const originalPath = process.env.PATH
  process.env.PATH = journalctlProbePath(fx, [
    `const args = process.argv.slice(2)`,
    `if (!args.includes('--user-unit') || args.includes('--unit') || args[args.indexOf('--user-unit') + 1] !== ${JSON.stringify(fx.unitName)} || !args.includes('--no-pager') || args[args.indexOf('-o') + 1] !== 'cat' || args[args.indexOf('-n') + 1] !== '20') process.exit(9)`,
    `process.stdout.write(${JSON.stringify(text)})`,
  ].join('\n'))
  try {
    const result = await runDaemonControl({ verb: 'logs', lines: 20 }, fx.profile, depsOf(fx, {
      hostLogTail: async () => undefined,
    }))
    assertCode(result, 0)
    assert.match(result.stdout, /^\[dsh-pi-tui daemon: systemd user-unit journal\]$/mu)
    assert.match(result.stderr, /best-effort sanitized/u)
    const output = result.stdout
    for (const secret of [
      'QUERYSECRET',
      'HEADERSECRET',
      'UHJveHlTZWNyZXQ=',
      'APISECRET',
      'COOKIESECRET',
      'COOKIETOKEN',
      'SETCOOKIESECRET',
      'MULTI WORD SECRET',
      'GENERICSECRET',
    ]) {
      assert.equal(output.includes(secret), false, `the sanitized output must not contain ${secret}`)
    }
    assert.doesNotMatch(output, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u)
    assert.match(output, /afterred\nnext col tab 中文😀/u)
    assert.match(output, /normal line/u)
  } finally {
    process.env.PATH = originalPath
  }
})

test('journalctl nonzero exit never presents partial stdout as success', async t => {
  const fx = fixture(t)
  const originalPath = process.env.PATH
  process.env.PATH = journalctlProbePath(fx, "process.stdout.write('must not appear\\n'); process.stderr.write('RAW_JOURNAL_SECRET'); process.exit(2)")
  try {
    const result = await runDaemonControl({ verb: 'logs' }, fx.profile, depsOf(fx, {
      hostLogTail: async () => 'fixed nonzero-survivor\n',
    }))
    assertCode(result, 0)
    assert.doesNotMatch(result.stdout, /must not appear/u)
    assert.match(result.stdout, /fixed nonzero-survivor/u)
    assert.match(result.stderr, /journal could not be read/u)
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /RAW_JOURNAL_SECRET/u)
  } finally {
    process.env.PATH = originalPath
  }
})

test('logs reads a real bounded regular file without modifying it', async t => {
  const reason = process.platform === 'win32' ? 'POSIX regular-file reader test' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  mkdirSync(fx.scope.dir, { recursive: true, mode: 0o700 })
  const path = join(fx.scope.dir, 'host.log')
  const content = `${'old\n'.repeat(70_000)}${'L'.repeat(2_500)}\nkeep-1\nkeep-2\n`
  writeFileSync(path, content, { mode: 0o600 })
  const short = await runDaemonControl({ verb: 'logs', lines: 2 }, fx.profile, depsOf(fx, { journal: async () => undefined }))
  assertCode(short, 0)
  assert.match(short.stdout, /keep-1\nkeep-2/u)
  assert.doesNotMatch(short.stdout, /L{10}/u)
  assert.match(short.stdout, /log output truncated/u)

  const long = await runDaemonControl({ verb: 'logs', lines: 10 }, fx.profile, depsOf(fx, { journal: async () => undefined }))
  assertCode(long, 0)
  assert.match(long.stdout, /L{2000}/u)
  assert.doesNotMatch(long.stdout, /L{2001}/u)
  assert.equal(readFileSync(path, 'utf8'), content, 'reading logs never rewrites the source')
})

test('logs refuses a real final symlink without reading its target', async t => {
  const reason = process.platform === 'win32' ? 'POSIX final-symlink reader test' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  mkdirSync(fx.scope.dir, { recursive: true, mode: 0o700 })
  const target = join(fx.profile.home, 'private-sentinel.log')
  writeFileSync(target, 'SYMLINK_TARGET_SECRET\n', { mode: 0o600 })
  symlinkSync(target, join(fx.scope.dir, 'host.log'))
  const result = await runDaemonControl({ verb: 'logs' }, fx.profile, depsOf(fx, { journal: async () => undefined }))
  assertCode(result, 4, /LOG_SOURCE_UNAVAILABLE/u)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /host\.log unavailable/u)
  assert.doesNotMatch(result.stderr, /SYMLINK_TARGET_SECRET/u)
})

test('logs refuses a real writerless FIFO promptly in a bounded child process', async t => {
  const reason = process.platform === 'win32' ? 'POSIX FIFO reader test' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  mkdirSync(fx.scope.dir, { recursive: true, mode: 0o700 })
  const path = join(fx.scope.dir, 'host.log')
  const made = spawnSync('mkfifo', [path])
  assert.equal(made.status, 0, `could not create the FIFO: ${made.stderr}`)
  const moduleUrl = new URL('../../src/app/remote-process/local-daemon-control.ts', import.meta.url).href
  const script = [
    `import { runDaemonControl } from ${JSON.stringify(moduleUrl)}`,
    'const input = JSON.parse(process.env.DAEMON_LOG_PROBE)',
    'const result = await runDaemonControl({ verb: "logs" }, input.profile, { platform: "linux", uid: input.uid, journal: async () => undefined })',
    'process.stdout.write(JSON.stringify(result))',
  ].join('\n')
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 5_000,
    env: {
      ...process.env,
      DAEMON_LOG_PROBE: JSON.stringify({ profile: fx.profile, uid: process.getuid?.() ?? 1000, unitDir: fx.unitDir }),
    },
  })
  assert.notEqual((child.error as NodeJS.ErrnoException | undefined)?.code, 'ETIMEDOUT', 'a writerless FIFO must not block the log reader')
  assert.equal(child.status, 0, `the bounded log child failed: ${child.stderr}`)
  const result = JSON.parse(child.stdout) as { code: number; stdout: string; stderr: string }
  assertCode(result, 4, /LOG_SOURCE_UNAVAILABLE/u)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /host\.log unavailable/u)
  assert.doesNotMatch(result.stderr, /timed out/u)
})

// ── install ─────────────────────────────────────────────────────────────────

test('install clears a not-found failed residual before writing the profile unit', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const path = join(fx.unitDir, fx.unitName)
  const systemctl = unitSystemctl(path, { loadState: 'not-found', activeState: 'failed', mainPid: 0 })
  let resetBeforeWrite = false
  const result = await runDaemonControl({ verb: 'install' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      if (args.includes('reset-failed')) resetBeforeWrite = !existsSync(path)
      return await systemctl.run(args)
    },
  }))
  assertCode(result, 0)
  const resetCalls = systemctl.calls.filter(args => args.includes('reset-failed'))
  assert.equal(resetCalls.length, 1)
  assert.deepEqual(resetCalls[0], ['--user', '--no-pager', '--no-ask-password', 'reset-failed', fx.unitName])
  assert.equal(resetBeforeWrite, true, 'the failed residual is cleared before the new unit file is written')
  assert.equal(existsSync(path), true)
  assert.equal(result.stdout, `profile=pi-tui\nunit=${fx.unitName}\n`)
})

test('install clears a failed unit with a missing FragmentPath before writing the profile unit', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const path = join(fx.unitDir, fx.unitName)
  const systemctl = unitSystemctl(path, {
    loadState: 'loaded',
    activeState: 'failed',
    mainPid: 0,
    fragmentPath: join(fx.unitDir, 'removed.service'),
    afterReload: { loadState: 'loaded', activeState: 'inactive', mainPid: 0, fragmentPath: path },
  })
  const result = await runDaemonControl({ verb: 'install' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
  assertCode(result, 0)
  assert.equal(systemctl.calls.filter(args => args.includes('reset-failed')).length, 1)
  assert.equal(existsSync(path), true)
})

test('install refuses not-found unit states with an active state or live main pid without reset-failed', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const path = join(fx.unitDir, fx.unitName)
  const cases = [
    { label: 'active unit name', activeState: 'active', mainPid: 0 },
    { label: 'failed unit with live main pid', activeState: 'failed', mainPid: 4242 },
  ]
  for (const state of cases) {
    const systemctl = unitSystemctl(path, { loadState: 'not-found', activeState: state.activeState, mainPid: state.mainPid })
    const result = await runDaemonControl({ verb: 'install' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
    assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
    assert.equal(systemctl.calls.some(args => args.includes('reset-failed')), false, `${state.label} must not be reset`)
    assert.equal(existsSync(path), false, `${state.label} must not be overwritten`)
  }
})

test('install refuses a failed unit backed by an existing foreign file without reset-failed', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const path = join(fx.unitDir, fx.unitName)
  const foreignPath = join(fx.unitDir, 'foreign.service')
  const foreignContent = '[Unit]\nDescription=foreign\n'
  writeFileSync(foreignPath, foreignContent, { mode: 0o600 })
  const systemctl = unitSystemctl(path, {
    loadState: 'loaded',
    activeState: 'failed',
    mainPid: 0,
    fragmentPath: foreignPath,
  })
  const result = await runDaemonControl({ verb: 'install' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.equal(systemctl.calls.some(args => args.includes('reset-failed')), false)
  assert.equal(existsSync(path), false)
  assert.equal(readFileSync(foreignPath, 'utf8'), foreignContent)
})

test('install reports a manager failure and writes no unit when reset-failed fails', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const path = join(fx.unitDir, fx.unitName)
  const systemctl = unitSystemctl(path, {
    loadState: 'not-found',
    activeState: 'failed',
    mainPid: 0,
    resetFailedResult: exited(1, '', 'manager refused'),
  })
  const result = await runDaemonControl({ verb: 'install' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.match(result.stderr, /could not reset the failed residual unit state/u)
  assert.equal(systemctl.calls.filter(args => args.includes('reset-failed')).length, 1)
  assert.equal(existsSync(path), false)
})

test('install reports a manager failure and writes no unit when reset-failed leaves an incomplete state', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const path = join(fx.unitDir, fx.unitName)
  const cases = [
    { loadState: 'not-found', activeState: 'failed', mainPid: 0 },
    { loadState: 'not-found', activeState: 'inactive', mainPid: 4242 },
    { loadState: 'loaded', activeState: 'inactive', mainPid: 0 },
  ]
  for (const afterResetFailed of cases) {
    const systemctl = unitSystemctl(path, { loadState: 'not-found', activeState: 'failed', mainPid: 0, afterResetFailed })
    const result = await runDaemonControl({ verb: 'install' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
    assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
    assert.match(result.stderr, /did not clear after reset-failed/u)
    assert.equal(systemctl.calls.filter(args => args.includes('reset-failed')).length, 1)
    assert.equal(existsSync(path), false)
  }
})

test('install writes this profile unit through the native adapter without observing or controlling a Host', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const systemctl = unitSystemctl(join(fx.unitDir, fx.unitName), {
    loadState: 'not-found',
    activeState: 'inactive',
    mainPid: 0,
  })
  const result = await runDaemonControl({ verb: 'install' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    readRecord: () => { throw new Error('install must never read a Host record') },
    inspectProcess: () => { throw new Error('install must never inspect a Host process') },
    authenticate: async () => { throw new Error('install must never authenticate a Host') },
    ensureHost: async () => { throw new Error('install must never start a Host') },
  }))
  assertCode(result, 0)
  assert.equal(result.stdout, `profile=pi-tui\nunit=${fx.unitName}\n`)
  assert.equal(result.stderr, '')
  const unitPath = join(fx.unitDir, fx.unitName)
  assert.equal(existsSync(unitPath), true, 'the unit file must be installed')
  const content = readFileSync(unitPath, 'utf8')
  assert.ok(content.includes(encodeUnitValue(fx.stableEntry, 'Host entry path', true)), 'the fresh unit uses the stable lexical entry')
  assert.ok(content.includes(fx.profile.installAnchor), 'the verified official DSH anchor is rendered')
  assert.equal(systemctl.calls.some(args => args.includes('start')), false, 'install must never start the unit')
  assert.equal(systemctl.calls.some(args => args.includes('stop')), false, 'install must never stop anything')
  assert.equal(systemctl.calls.some(args => args.includes('enable')), false, 'install must never enable the unit')
  assert.equal(existsSync(fx.scope.dir), false, 'install must not create the runtime scope directory')
})

test('a repeat install of the same unit is idempotent', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const systemctl = async (args: readonly string[]): Promise<SystemctlResult> => {
    if (args.includes('UnitPath')) return exited(0, fx.unitDir)
    if (args.includes('daemon-reload')) return exited(0)
    if (args.includes('show')) {
      return exited(0, [`LoadState=loaded`, 'ActiveState=inactive', `FragmentPath=${join(fx.unitDir, fx.unitName)}`, 'DropInPaths=', 'MainPID=0', 'UnitFileState=disabled', ''].join('\n'))
    }
    return exited(0)
  }
  const hostDeps = {
    systemctl,
    readRecord: () => { throw new Error('install must never read a Host record') },
    inspectProcess: () => { throw new Error('install must never inspect a Host process') },
    authenticate: async () => { throw new Error('install must never authenticate a Host') },
  }
  const first = await runDaemonControl({ verb: 'install' }, fx.profile, depsOf(fx, hostDeps))
  assertCode(first, 0)
  assert.equal(first.stdout, `profile=pi-tui\nunit=${fx.unitName}\n`)
  const second = await runDaemonControl({ verb: 'install' }, fx.profile, depsOf(fx, hostDeps))
  assertCode(second, 0)
  assert.equal(second.stdout, first.stdout)
  assert.equal(existsSync(join(fx.unitDir, fx.unitName)), true)
})

test('fresh install succeeds when only an unrelated payload is broken', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  symlinkSync(join(fx.profile.home, 'missing-payload.mjs'), join(fx.profile.packageRoot, 'dist', 'broken.mjs'))
  const path = join(fx.unitDir, fx.unitName)
  const systemctl = unitSystemctl(path, { loadState: 'not-found', activeState: 'inactive', mainPid: 0 })
  const result = await runDaemonControl({ verb: 'install' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    readRecord: () => { throw new Error('install must never read a Host record') },
    authenticate: async () => { throw new Error('install must never authenticate a Host') },
  }))
  assertCode(result, 0)
  assert.equal(result.stdout, `profile=pi-tui\nunit=${fx.unitName}\n`)
  const content = readFileSync(path, 'utf8')
  assert.ok(content.includes(encodeUnitValue(fx.stableEntry, 'Host entry path', true)), 'the valid stable entry and anchor define the unit')
  assert.ok(content.includes(fx.profile.installAnchor), 'the verified official DSH anchor is rendered')
  assert.ok(!content.includes('/dist/broken.mjs'), 'the unrelated dangling payload is never scanned into the definition')
  assert.equal(systemctl.calls.some(args => args.includes('daemon-reload')), true)
})

test('install reuses a verified old-format unit without observing the running Host or reading metadata', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const content = withRetiredUnitMetadata(renderUnitContent({
    dshHome: fx.scope.dshHome,
    profileRealpath: fx.scope.profileRealpath,
    profile: 'pi-tui',
    scopeId: fx.scope.scopeId,
    nodePath: process.execPath,
    hostEntryPath: fx.stableEntry,
    dshAnchor: fx.profile.installAnchor,
  }))
  const path = join(fx.unitDir, fx.unitName)
  writeFileSync(path, content, { mode: 0o600 })
  symlinkSync(join(fx.profile.home, 'missing-payload.mjs'), join(fx.profile.packageRoot, 'dist', 'broken.mjs'))
  const meta = trackedBrokenMetadataProfile(fx, { label: 'linux install reuse' })
  const systemctl = unitSystemctl(path, { activeState: 'inactive', mainPid: 0 })
  let hostReads = 0
  let authCalls = 0
  const result = await runDaemonControl({ verb: 'install' }, meta.profile, depsOf(fx, {
    systemctl: systemctl.run,
    readRecord: () => { hostReads += 1; return recordOf(fx.scope) },
    inspectProcess: () => 'alive',
    authenticate: async r => { authCalls += 1; return { record: r, cookie: 'c', identity: r } },
  }))
  assertCode(result, 0)
  assert.equal(hostReads, 0)
  assert.equal(authCalls, 0)
  assert.equal(meta.packageReads(), 0)
  assert.equal(meta.dshReads(), 0)
  assert.equal(result.stdout, `profile=pi-tui\nunit=${fx.unitName}\n`)
  assert.equal(hostReads, 0, 'install never reads or authenticates the running Host')
  assert.equal(readFileSync(path, 'utf8'), content, 'retired metadata is ignored and the unit stays byte-preserved')
  assert.equal(systemctl.calls.some(args => args.includes('daemon-reload')), false, 'an already loaded unit needs no reload')
})

test('install succeeds when an unrelated Host exits during native adapter work', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  const systemctl = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0 })
  let hostAlive = true
  let hostReads = 0
  const result = await runDaemonControl({ verb: 'install' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      if (args.includes('UnitPath')) hostAlive = false
      return await systemctl.run(args)
    },
    readRecord: () => { hostReads += 1; return hostAlive ? record : undefined },
    inspectProcess: () => (hostAlive ? 'alive' : 'dead'),
    authenticate: async () => { throw new Error('install must never authenticate a Host') },
  }))
  assertCode(result, 0)
  assert.equal(result.stdout, `profile=pi-tui\nunit=${fx.unitName}\n`)
  assert.equal(result.stderr, '')
  assert.equal(hostAlive, false, 'the unrelated Host exited while the native adapter was working')
  assert.equal(hostReads, 0, 'that exit is never observed and cannot fail the install')
})

test('install refuses a foreign unit without overwriting it', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  writeFileSync(unit.path, unit.content.replace('X-DshPiTuiOwner=local-host-manager-v1', 'X-DshPiTuiOwner=someone-else'), { mode: 0o600 })
  const result = await runDaemonControl({ verb: 'install' }, fx.profile, depsOf(fx, {
    systemctl: async args => args.includes('UnitPath') ? exited(0, fx.unitDir) : exited(0),
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.match(readFileSync(unit.path, 'utf8'), /X-DshPiTuiOwner=someone-else/u, 'a foreign unit is never overwritten')
})

test('install refuses an unusable user manager instead of writing a unit', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const result = await runDaemonControl({ verb: 'install' }, fx.profile, depsOf(fx, {
    systemctl: async args => args.includes('UnitPath') ? exited(1, '', 'Failed to connect to bus: No such file or directory') : exited(0),
  }))
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.equal(existsSync(join(fx.unitDir, fx.unitName)), false, 'no unit may be written without a working manager')
})

test('linux install --autostart creates, reloads and enables a fresh owned unit', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const path = join(fx.unitDir, fx.unitName)
  const systemctl = unitSystemctl(path, { loadState: 'not-found', activeState: 'inactive', mainPid: 0 })
  const result = await runDaemonControl({ verb: 'install', autostart: true }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    lingerState: async () => 'no',
    readRecord: () => { throw new Error('install --autostart must never read a Host record') },
    inspectProcess: () => { throw new Error('install --autostart must never inspect a Host process') },
    authenticate: async () => { throw new Error('install --autostart must never authenticate a Host') },
    ensureHost: async () => { throw new Error('install --autostart must never start a Host') },
  }))
  assertCode(result, 0)
  assert.equal(result.stdout, `profile=pi-tui\nunit=${fx.unitName}\nunit-file-state=enabled\n`)
  assert.match(result.stderr, /Linger is disabled for the current user/u)
  assert.equal(existsSync(path), true)
  const reloadIndex = systemctl.calls.findIndex(args => args.includes('daemon-reload'))
  const enableIndex = systemctl.calls.findIndex(args => args.includes('enable'))
  assert.equal(reloadIndex >= 0 && enableIndex > reloadIndex, true, 'install reloads before the native enable')
  assert.equal(systemctl.calls.filter(args => args.includes('enable')).length, 1)
  assert.equal(systemctl.calls.some(args => args.includes('start') || args.includes('stop')), false)
})

test('linux install --autostart preserves an existing owned unit and enables it', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const customized = `${unit.content}# user customization\n`
  writeFileSync(unit.path, customized, { mode: 0o600 })
  const base = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0, unitFileState: 'disabled' })
  let enabled = false
  const systemctl = async (args: readonly string[]): Promise<SystemctlResult> => {
    const outcome = await base.run(args)
    if (args.includes('enable')) enabled = true
    if (enabled && args.includes('show') && outcome.kind === 'exited' && outcome.code === 0) {
      return { ...outcome, stdout: outcome.stdout.replace('UnitFileState=enabled', 'UnitFileState=static') }
    }
    return outcome
  }
  const result = await runDaemonControl({ verb: 'install', autostart: true }, fx.profile, depsOf(fx, {
    systemctl,
    lingerState: async () => 'yes',
  }))
  assertCode(result, 0)
  assert.equal(result.stdout, `profile=pi-tui\nunit=${fx.unitName}\nunit-file-state=static\n`)
  assert.match(result.stderr, /the native unit-file-state is static; no login enablement was established/u)
  assert.equal(readFileSync(unit.path, 'utf8'), customized, 'an existing owned definition is never rewritten')
  assert.equal(base.calls.filter(args => args.includes('enable')).length, 1)
  assert.equal(base.calls.some(args => args.includes('daemon-reload')), false)
  assert.equal(base.calls.some(args => args.includes('start') || args.includes('stop')), false)
})

test('linux install --autostart keeps the installed unit and reports the failure when enable fails', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const before = readFileSync(unit.path, 'utf8')
  const systemctl = unitSystemctl(unit.path, {
    activeState: 'inactive',
    mainPid: 0,
    enableResult: exited(1, '', 'native refused'),
  })
  const result = await runDaemonControl({ verb: 'install', autostart: true }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    lingerState: async () => 'yes',
  }))
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /native enable may already be committed/u)
  assert.match(result.stderr, /the profile unit is installed; retry with "daemon enable" after resolving the error/u)
  assert.equal(existsSync(unit.path), true, 'a failed enable never rolls back the installed unit')
  assert.equal(readFileSync(unit.path, 'utf8'), before)
  assert.equal(systemctl.calls.filter(args => args.includes('enable')).length, 1)
})

// ── uninstall ───────────────────────────────────────────────────────────────

test('uninstall with no owned unit is a zero-Host/manager/metadata no-op and reports only profile and unit facts', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const liveRecord = recordOf(fx.scope)
  let signals = 0
  let recordReads = 0
  let inspectCalls = 0
  let authCalls = 0
  const systemctlCalls: string[][] = []
  const meta = trackedBrokenMetadataProfile(fx, { label: 'no-unit uninstall' })
  const result = await runDaemonControl({ verb: 'uninstall' }, meta.profile, depsOf(fx, {
    systemctl: async args => { systemctlCalls.push([...args]); return exited(0) },
    readRecord: () => { recordReads += 1; return liveRecord },
    inspectProcess: () => { inspectCalls += 1; return 'alive' },
    authenticate: async r => { authCalls += 1; return { record: r, cookie: 'c', identity: r } },
    kill: () => { signals += 1 },
  }))
  assertCode(result, 0)
  assert.equal(signals, 0, 'uninstall never kills an independent Host')
  assert.deepEqual(systemctlCalls, [], 'no unit means no manager call')
  assert.equal(recordReads, 0)
  assert.equal(inspectCalls, 0)
  assert.equal(authCalls, 0)
  assert.equal(meta.packageReads(), 0)
  assert.equal(meta.dshReads(), 0)
  assert.equal(result.stderr, '', 'an idempotent uninstall must not claim an interrupted Session')
  assert.equal(result.stdout, `profile=${fx.profile.name}\nunit=none\n`)
  assert.doesNotMatch(result.stdout, /^(?:host|manager|compatibility|unit-state|unit-file-state)=/mu)
  assert.doesNotMatch(result.stdout, /^(?:pid|instance|acp)=/mu)
})

test('uninstall removes an inactive owned unit without killing an unrelated independent Host', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope, { hostPid: 7777 })
  const systemctl = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0 })
  let signals = 0
  const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    kill: () => { signals += 1 },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(existsSync(unit.path), false, 'the inactive owned unit file must be removed')
  assert.equal(signals, 0, 'an unrelated independent Host must not be signalled')
  assert.equal(result.stderr, '', 'removing an inactive unit must not claim an interrupted Session')
})

test('uninstall clears a not-found failed residual after removing an owned unit', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, {
    activeState: 'failed',
    mainPid: 0,
    afterReload: { loadState: 'not-found', activeState: 'failed', mainPid: 0 },
  })
  const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
  assertCode(result, 0)
  assert.equal(existsSync(unit.path), false)
  const resetCalls = systemctl.calls.filter(args => args.includes('reset-failed'))
  assert.equal(resetCalls.length, 1)
  assert.deepEqual(resetCalls[0], ['--user', '--no-pager', '--no-ask-password', 'reset-failed', fx.unitName])
  assert.equal(systemctl.calls.some(args => args.includes('stop')), false, 'a failed unit with no active pid needs no stop')
})

test('uninstall leaves failed manager states with a live pid or loaded source untouched', async t => {
  const fx = fixture(t)
  const cases = [
    { loadState: 'not-found', activeState: 'failed', mainPid: 4242 },
    { loadState: 'loaded', activeState: 'failed', mainPid: 0 },
  ]
  for (const afterReload of cases) {
    const unit = writeOwnedUnit(fx)
    const systemctl = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0, afterReload })
    const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
    assertCode(result, 0)
    assert.equal(systemctl.calls.some(args => args.includes('reset-failed')), false)
    assert.equal(existsSync(unit.path), false)
  }
})

test('uninstall reports a committed removal when clearing a failed residual fails', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, {
    activeState: 'inactive',
    mainPid: 0,
    afterReload: { loadState: 'not-found', activeState: 'failed', mainPid: 0 },
    resetFailedResult: exited(1, '', 'manager refused'),
  })
  const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.match(result.stderr, /profile unit removal may already be committed; final verification failed/u)
  assert.match(result.stderr, /could not reset the failed residual unit state/u)
  assert.equal(existsSync(unit.path), false)
  assert.equal(systemctl.calls.filter(args => args.includes('reset-failed')).length, 1)
})

test('uninstall clears a failed residual and the next install creates and loads the unit', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const path = join(fx.unitDir, fx.unitName)
  writeOwnedUnit(fx)
  let loadState = 'loaded'
  let activeState = 'failed'
  let mainPid = 0
  let unitFileState = 'disabled'
  let reloads = 0
  const calls: string[][] = []
  const systemctl = async (args: readonly string[]): Promise<SystemctlResult> => {
    calls.push([...args])
    if (args.includes('UnitPath')) return exited(0, fx.unitDir)
    if (args.includes('show')) return exited(0, [
      `LoadState=${loadState}`,
      `ActiveState=${activeState}`,
      `FragmentPath=${loadState === 'not-found' ? '' : path}`,
      'DropInPaths=',
      `MainPID=${String(mainPid)}`,
      `UnitFileState=${unitFileState}`,
      '',
    ].join('\n'))
    if (args.includes('disable')) {
      unitFileState = 'disabled'
      return exited(0)
    }
    if (args.includes('daemon-reload')) {
      reloads += 1
      if (existsSync(path)) {
        loadState = 'loaded'
        activeState = 'inactive'
        mainPid = 0
      } else {
        loadState = 'not-found'
        activeState = 'failed'
        mainPid = 0
      }
      return exited(0)
    }
    if (args.includes('reset-failed')) {
      activeState = 'inactive'
      mainPid = 0
      return exited(0)
    }
    assert.fail('Unexpected native operation: ' + args.join(' '))
  }
  const deps = depsOf(fx, { systemctl })
  const uninstall = await runDaemonControl({ verb: 'uninstall' }, fx.profile, deps)
  assertCode(uninstall, 0)
  assert.equal(existsSync(path), false)
  assert.equal(calls.filter(args => args.includes('reset-failed')).length, 1)
  const install = await runDaemonControl({ verb: 'install' }, fx.profile, deps)
  assertCode(install, 0)
  assert.equal(existsSync(path), true)
  assert.equal(reloads, 2)
})

test('uninstall stops and removes only the verified profile unit, then reloads', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: 4242 })
  const stoppedRef = { stopped: false }
  const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      const outcome = await systemctl.run(args)
      if (args.includes('stop')) stoppedRef.stopped = true
      return outcome
    },
    readRecord: () => undefined,
    inspectProcess: () => 'dead',
    readKernel: pid => (stoppedRef.stopped ? { kind: 'gone' } : linuxKernel(pid)),
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(existsSync(unit.path), false, 'the owned unit file must be removed')
  assert.equal(systemctl.calls.some(args => args.includes('stop')), true)
  assert.equal(systemctl.calls.some(args => args.includes('daemon-reload')), true)
  assert.match(result.stderr, /may interrupt a running Session/u, 'stopping a live unit keeps the risk notice')
  assert.equal(existsSync(join(fx.scope.dir, 'instance.json')), false)
})

test('uninstall removes a verified unit without Host authentication, metadata reads, or a PID signal', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: record.hostPid })
  const meta = trackedBrokenMetadataProfile(fx, { label: 'verified unit uninstall' })
  let stopped = false
  let signals = 0
  let authCalls = 0
  const result = await runDaemonControl({ verb: 'uninstall' }, meta.profile, depsOf(fx, {
    systemctl: async args => {
      const outcome = await systemctl.run(args)
      if (args.includes('stop')) stopped = true
      return outcome
    },
    readRecord: () => (stopped ? undefined : record),
    inspectProcess: () => (stopped ? 'dead' : 'alive'),
    authenticate: async r => { authCalls += 1; return { record: r, cookie: 'c', identity: r } },
    kill: () => { signals += 1 },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(existsSync(unit.path), false, 'the verified unit path must be removed')
  assert.equal(systemctl.calls.some(args => args.includes('stop')), true)
  assert.equal(systemctl.calls.some(args => args.includes('daemon-reload')), true)
  assert.equal(signals, 0, 'uninstall never falls back to an unverified PID signal')
  assert.equal(authCalls, 0, 'native uninstall must not call authenticate')
  assert.equal(meta.packageReads(), 0)
  assert.equal(meta.dshReads(), 0)
  assert.equal(existsSync(join(fx.scope.dir, 'instance.json')), false, 'uninstall must not create registry state')
  assert.equal(result.stdout, `profile=${fx.profile.name}\nunit=none\n`)
  assert.doesNotMatch(result.stdout, /^(?:host|manager|compatibility|unit-state|unit-file-state)=/mu)
})

test('uninstall still refuses an unverified unit when Host authentication fails', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  writeFileSync(unit.path, unit.content.replace('X-DshPiTuiOwner=local-host-manager-v1', 'X-DshPiTuiOwner=someone-else'), { mode: 0o600 })
  const record = recordOf(fx.scope)
  const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, depsOf(fx, {
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => { throw new LocalScopeError('HOST_AUTH_FAILED', 'tampered launch material') },
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.equal(existsSync(unit.path), true, 'an unverified unit is never removed')
})

test('uninstall refuses a live Host whose verified unit MainPID differs', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: 9999 })
  const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => { throw new LocalScopeError('HOST_AUTH_FAILED', 'tampered launch material') },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
  assert.equal(systemctl.calls.some(args => args.includes('stop')), false, 'a mismatched unit must not be stopped')
  assert.equal(systemctl.calls.some(args => args.includes('daemon-reload')), false, 'a refused uninstall must not reload')
  assert.equal(existsSync(unit.path), true, 'a mismatched unit path must remain')
})

test('uninstall removes an owner-verified old-format unit and keeps its source link', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const content = withRetiredUnitMetadata(renderUnitContent({
    dshHome: fx.scope.dshHome,
    profileRealpath: fx.scope.profileRealpath,
    profile: 'pi-tui',
    scopeId: fx.scope.scopeId,
    nodePath: process.execPath,
    hostEntryPath: join(fx.profile.packageRoot, 'dist', 'local-host.mjs'),
    dshAnchor: fx.profile.installAnchor,
  }))
  // The main unit path is a user link to an external configuration source.
  const source = join(fx.unitDir, 'user-source.service')
  const path = join(fx.unitDir, fx.unitName)
  writeFileSync(source, content, { mode: 0o600 })
  symlinkSync(source, path)
  const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, depsOf(fx, {
    systemctl: unitSystemctl(source, { activeState: 'inactive', mainPid: 0 }).run,
  }))
  assertCode(result, 0)
  assert.equal(existsSync(path), false, 'the verified old-format unit link is removed')
  assert.equal(readFileSync(source, 'utf8'), content, 'the configuration source is never removed or rewritten')
})

test('cold start executes a stopped old-format owned unit without rewriting it', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const content = withRetiredUnitMetadata(renderUnitContent({
    dshHome: fx.scope.dshHome,
    profileRealpath: fx.scope.profileRealpath,
    profile: 'pi-tui',
    scopeId: fx.scope.scopeId,
    nodePath: process.execPath,
    hostEntryPath: fx.stableEntry,
    dshAnchor: fx.profile.installAnchor,
  }))
  const path = join(fx.unitDir, fx.unitName)
  writeFileSync(path, content, { mode: 0o600 })
  const newRecord = recordOf(fx.scope, { instanceId: '88888888-8888-4888-8888-888888888888', hostPid: 1212 })
  const systemctl = unitSystemctl(path, { activeState: 'inactive', mainPid: 0, startPid: newRecord.hostPid })
  let ensured = 0
  const result = await runDaemonControl({ verb: 'start' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      if (args.includes('start')) assert.equal(readFileSync(path, 'utf8'), content, 'the native definition is executed as written')
      return await systemctl.run(args)
    },
    readRecord: () => (ensured > 0 ? newRecord : undefined),
    inspectProcess: recordValue => (recordValue?.instanceId === newRecord.instanceId ? 'alive' : 'dead'),
    authenticate: async recordValue => ({ record: recordValue, cookie: 'c', identity: recordValue }),
    ensureHost: async () => {
      ensured += 1
      await systemctl.run(['--user', '--no-pager', '--no-ask-password', 'start', fx.unitName])
      return { record: newRecord, cookie: 'c', identity: newRecord }
    },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 0)
  assert.equal(ensured, 1)
  assert.match(result.stdout, /^host=ready$/mu)
  assert.match(result.stdout, /^manager=systemd$/mu)
  assert.match(result.stdout, /^unit=dsh-pi-tui@pi-tui-/mu)
  assert.match(result.stdout, /^unit-state=active$/mu)
  assert.match(result.stdout, /^compatibility=compatible$/mu)
  assert.match(result.stdout, /^instance=88888888$/mu)
  assert.equal(readFileSync(path, 'utf8'), content, 'a cold start never rewrites retired metadata')
  assert.equal(systemctl.calls.some(args => args.includes('daemon-reload')), false)
})

test('start does not report success when the new Host fails the post-snapshot ownership check', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const record = recordOf(fx.scope)
  let ensured = 0
  let postPhase = false
  // Pre: no Host, an inactive owned unit (a legal cold start). Post: the Host is
  // authenticated BUT the manager's MainPID belongs to a different process.
  const systemctlWithPost = async (args: readonly string[]): Promise<SystemctlResult> => {
    if (args.includes('show')) {
      return exited(0, [
        'LoadState=loaded',
        `ActiveState=active`,
        `FragmentPath=${unit.path}`,
        'DropInPaths=',
        `MainPID=${String(postPhase ? 9999 : 0)}`,
        'UnitFileState=disabled',
        '',
      ].join('\n'))
    }
    return exited(0)
  }
  const result = await runDaemonControl({ verb: 'start' }, fx.profile, depsOf(fx, {
    systemctl: systemctlWithPost,
    readRecord: () => (ensured > 0 ? record : undefined),
    inspectProcess: recordValue => recordValue === undefined ? 'dead' : 'alive',
    authenticate: async recordValue => ({ record: recordValue, cookie: 'c', identity: recordValue }),
    ensureHost: async () => { ensured += 1; postPhase = true; return { record, cookie: 'c', identity: record } },
    sleep: async () => {},
    now: () => 0,
  }))
  assert.equal(ensured, 1, 'the cold start must have run ensure exactly once')
  assertCode(result, 3, /unit MainPID is not the authenticated Host/u)
  assert.match(result.stderr, /may already be committed; final verification failed/u)
  assert.match(result.stderr, /daemon status/u)
  assert.doesNotMatch(result.stdout, /^host=ready$/mu)
})

test('stop reports committed-but-unconfirmed when the post-snapshot manager query fails', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: 4242 })
  let queries = 0
  const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      if (args.includes('show')) {
        queries += 1
        // Pre-flight (1), stop settlement before state (2) and its post-stop
        // state (3) must succeed; the FINAL post-snapshot query (4) fails.
        if (queries > 3) return exited(1, '', 'bus failed after stop')
      }
      return await systemctl.run(args)
    },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(result, 4, /Host stop may already be committed/u)
  assert.match(result.stderr, /unit state could not be queried/u)
  assert.match(result.stderr, /Run daemon status before retrying/u)
  assert.match(result.stderr, /may interrupt a running Session/u)
  assert.equal(systemctl.calls.filter(args => args.includes('stop')).length, 1)
  assert.equal(existsSync(unit.path), true, 'stop must never remove the owned unit')
})

test('uninstall checks the post-reload unit state once and leaves a normal inactive unit without reset-failed', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  let reloaded = false
  let showsAfterReload = 0
  const calls: string[][] = []
  const systemctl = async (args: readonly string[]): Promise<SystemctlResult> => {
    calls.push([...args])
    if (args.includes('show')) {
      const loadState = reloaded ? 'not-found' : 'loaded'
      if (reloaded) showsAfterReload += 1
      return exited(0, [
        `LoadState=${loadState}`,
        'ActiveState=inactive',
        `FragmentPath=${reloaded ? '' : unit.path}`,
        'DropInPaths=',
        'MainPID=0',
        'UnitFileState=disabled',
        '',
      ].join('\n'))
    }
    if (args.includes('daemon-reload')) {
      reloaded = true
      return exited(0)
    }
    return exited(0)
  }
  const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, depsOf(fx, { systemctl }))
  assertCode(result, 0)
  assert.equal(existsSync(unit.path), false)
  assert.equal(showsAfterReload, 1, 'post-removal verification reads the manager once for a failed residual')
  assert.equal(calls.some(args => args.includes('reset-failed')), false, 'a normal inactive unit needs no reset-failed')
})

describe('verified native authority, unreadable vs unverifiable records, final contradictory state, win32 restart, and cold restart reuse', () => {
  test('win32 live restart authenticates incompatible Host and enters win32 stop route without POSIX SIGTERM', async t => {
    const fx = fixture(t)
    const oldRecord: LocalInstanceRecord = {
      schema: 3,
      scopeId: fx.scope.scopeId,
      profileRealpath: fx.scope.profileRealpath,
      instanceId: '11111111-1111-4111-8111-111111111111',
      hostPid: 999_999_999,
      origin: 'http://127.0.0.1:49999',
      protocol: LOCAL_PROTOCOL,
      bundleVersion: fx.scope.bundleVersion,
      dshVersion: '0.2.2-rc.3',
      buildId: fx.scope.buildId,
      hostKernelIdentity: { platform: 'win32', pid: 999_999_999, ownerSid: 'S-1-5-21-1-2-3-1001', creationFiletime: '123456789' },
    }
    const signals: NodeJS.Signals[] = []
    let readCmdlineCalls = 0
    const result = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
      platform: 'win32',
      readRecord: () => oldRecord,
      inspectProcess: () => 'alive',
      authenticate: async () => ({ record: oldRecord, cookie: 'c', identity: oldRecord }),
      kill: (_pid, signal) => { signals.push(signal) },
      readCmdline: () => { readCmdlineCalls += 1; return undefined },
      ensureHost: async () => { throw new Error('must not ensure before old win32 handle settles') },
    }))
    assertCode(result, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
    assert.deepEqual(signals, [])
    assert.equal(readCmdlineCalls, 0)
    assert.doesNotMatch(result.stderr, /command line is unavailable/u)
  })

  test('genuine cold restart with no old Host reuses an appearing compatible Host via ensure', async t => {
    const fx = fixture(t)
    const appeared = recordOf(fx.scope, { instanceId: '88888888-8888-4888-8888-888888888888', hostPid: 8888 })
    let readCalls = 0
    let ensured = 0
    const baseDeps = process.platform === 'darwin' ? darwinDepsOf(fx) : depsOf(fx)
    const result = await runDaemonControl({ verb: 'restart' }, fx.profile, {
      ...baseDeps,
      readRecord: () => {
        readCalls += 1
        // First read sees a genuinely cold scope; a concurrent Host becomes
        // visible before the legacy post-stop successor check / ensure boundary.
        return readCalls === 1 ? undefined : appeared
      },
      inspectProcess: r => (r.instanceId === appeared.instanceId ? 'alive' : 'dead'),
      authenticate: async r => ({ record: r, cookie: 'c', identity: r }),
      ensureHost: async () => {
        ensured += 1
        return { record: appeared, cookie: 'c', identity: appeared }
      },
    })
    assertCode(result, 0)
    assert.equal(ensured, 1)
    assert.match(result.stdout, /^previous=none$/mu)
    assert.match(result.stdout, /^instance=88888888$/mu)
    assert.equal(result.stderr, '')
  })

  if (process.platform === 'linux') {
    test('linux unreadable readRecord stops verified active and loaded-idle-becoming-active units without SIGTERM, keeps post-unknown nonzero/no-ensure, and uninstalls cleanly', async t => {
      const fx = fixture(t)
      const unit = writeOwnedUnit(fx)
      const signals: NodeJS.Signals[] = []
      const stopSc = unitSystemctl(unit.path, { activeState: 'active', mainPid: 4242 })
      let kernelAlive = true
      const stopRes = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
        systemctl: async args => {
          const out = await stopSc.run(args)
          if (args.includes('stop')) kernelAlive = false
          return out
        },
        readRecord: () => { throw new LocalScopeError('LOCAL_FILE_UNSAFE', 'registry unreadable') },
        readKernel: pid => (kernelAlive ? linuxKernel(pid) : { kind: 'gone' }),
        kill: (_pid, sig) => { signals.push(sig) },
        sleep: async () => {},
        now: () => 0,
      }))
      assertCode(stopRes, 3, /Host stop may already be committed/u)
      assert.equal(stopSc.calls.filter(a => a.includes('stop')).length, 1)
      assert.equal(signals.length, 0)

      const baseRestartSc = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0 })
      let restartShows = 0
      let restartStopped = false
      let ensured = 0
      let pid5151Alive = true
      const restartRes = await runDaemonControl({ verb: 'restart' }, fx.profile, depsOf(fx, {
        systemctl: async args => {
          if (args.includes('stop')) {
            const out = await baseRestartSc.run(args)
            restartStopped = true
            pid5151Alive = false
            return out
          }
          if (args.includes('show')) {
            restartShows += 1
            if (restartShows === 1) {
              return exited(0, `LoadState=loaded\nActiveState=inactive\nFragmentPath=${unit.path}\nDropInPaths=\nMainPID=0\nUnitFileState=disabled\n`)
            }
            if (!restartStopped) {
              return exited(0, `LoadState=loaded\nActiveState=active\nFragmentPath=${unit.path}\nDropInPaths=\nMainPID=5151\nUnitFileState=disabled\n`)
            }
            return exited(0, `LoadState=loaded\nActiveState=inactive\nFragmentPath=${unit.path}\nDropInPaths=\nMainPID=0\nUnitFileState=disabled\n`)
          }
          return await baseRestartSc.run(args)
        },
        readRecord: () => { throw new LocalScopeError('LOCAL_FILE_UNSAFE', 'registry unreadable') },
        readKernel: pid => (pid === 5151 && pid5151Alive ? linuxKernel(5151) : { kind: 'gone' }),
        kill: (_pid, sig) => { signals.push(sig) },
        ensureHost: async () => { ensured += 1; throw new Error('must not start on unknown scope') },
        sleep: async () => {},
        now: () => 0,
      }))
      assertCode(restartRes, 3, /Host restart may already be committed/u)
      assert.equal(baseRestartSc.calls.filter(a => a.includes('stop')).length, 1)
      assert.equal(signals.length, 0)
      assert.equal(ensured, 0)

      const uninstallSc = unitSystemctl(unit.path, { activeState: 'active', mainPid: 4242 })
      kernelAlive = true
      const uninstallRes = await runDaemonControl({ verb: 'uninstall' }, fx.profile, depsOf(fx, {
        systemctl: async args => {
          const out = await uninstallSc.run(args)
          if (args.includes('stop')) kernelAlive = false
          return out
        },
        readRecord: () => { throw new LocalScopeError('LOCAL_FILE_UNSAFE', 'registry unreadable') },
        readKernel: pid => (kernelAlive ? linuxKernel(pid) : { kind: 'gone' }),
        kill: (_pid, sig) => { signals.push(sig) },
        sleep: async () => {},
        now: () => 0,
      }))
      assertCode(uninstallRes, 0)
      assert.equal(uninstallSc.calls.filter(a => a.includes('stop')).length, 1)
      assert.equal(existsSync(unit.path), false)
      assert.equal(signals.length, 0)
    })

    test('linux known record with failed inspectProcess refuses active stop and ended-becoming-active uninstall with zero stop/unlink', async t => {
      const fx = fixture(t)
      const unit = writeOwnedUnit(fx)
      const known = recordOf(fx.scope)
      const activeSc = unitSystemctl(unit.path, { activeState: 'active', mainPid: 4242 })
      const activeRefused = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
        systemctl: activeSc.run,
        readRecord: () => known,
        inspectProcess: () => { throw new LocalScopeError('PROCESS_STARTTIME_UNAVAILABLE', 'proc unreadable') },
      }))
      assertCode(activeRefused, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
      assert.equal(activeSc.calls.some(a => a.includes('stop')), false)

      const base = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0 })
      let shows = 0
      const uninstallRefused = await runDaemonControl({ verb: 'uninstall' }, fx.profile, depsOf(fx, {
        systemctl: async args => {
          if (args.includes('show')) {
            shows += 1
            if (shows >= 2) {
              return exited(0, `LoadState=loaded\nActiveState=active\nFragmentPath=${unit.path}\nDropInPaths=\nMainPID=5151\nUnitFileState=disabled\n`)
            }
          }
          return await base.run(args)
        },
        readRecord: () => known,
        inspectProcess: () => { throw new LocalScopeError('PROCESS_STARTTIME_UNAVAILABLE', 'proc unreadable') },
      }))
      assertCode(uninstallRefused, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
      assert.equal(base.calls.some(a => a.includes('stop')), false)
      assert.equal(existsSync(unit.path), true)
    })

    test('linux final query returning parsed contradictory state exits 5 without stop', async t => {
      const fx = fixture(t)
      const unit = writeOwnedUnit(fx)
      const base = unitSystemctl(unit.path, { activeState: 'active', mainPid: 4242 })
      let shows = 0
      const result = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
        systemctl: async args => {
          if (args.includes('show')) {
            shows += 1
            if (shows >= 2) {
              return exited(0, `LoadState=loaded\nActiveState=inactive\nFragmentPath=${unit.path}\nDropInPaths=\nMainPID=5151\nUnitFileState=disabled\n`)
            }
          }
          return await base.run(args)
        },
      }))
      assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
      assert.equal(base.calls.some(a => a.includes('stop')), false)
    })
  }

  if (process.platform === 'darwin') {
    test('darwin unreadable readRecord still executes verified launchd bootout/uninstall without SIGTERM, keeps post-unknown nonzero, and removes plist on uninstall', async t => {
      const fx = fixture(t)
      writeOwnedLaunchd(fx)
      const signals: NodeJS.Signals[] = []
      let alive = true
      const stopLc = fakeLaunchd(fx, { loaded: true, state: 'running', pid: 4242, onBootout: () => { alive = false } })
      const stopRes = await runDaemonControl({ verb: 'stop' }, fx.profile, darwinDepsOf(fx, {
        launchctl: stopLc.run,
        readRecord: () => { throw new LocalScopeError('LOCAL_FILE_UNSAFE', 'registry unreadable') },
        readKernel: pid => (pid === 4242 && alive ? { kind: 'alive', identity: darwinIdentityOf(4242) } : { kind: 'gone' }),
        kill: (_pid, sig) => { signals.push(sig) },
        sleep: async () => {},
        now: () => 0,
      }))
      assertCode(stopRes, 3, /Host stop may already be committed/u)
      assert.equal(stopLc.calls.filter(a => a[0] === 'bootout').length, 1)
      assert.equal(signals.length, 0)

      alive = true
      let ensured = 0
      const restartLc = fakeLaunchd(fx, { loaded: true, state: 'running', pid: 4242, onBootout: () => { alive = false } })
      const restartRes = await runDaemonControl({ verb: 'restart' }, fx.profile, darwinDepsOf(fx, {
        launchctl: restartLc.run,
        readRecord: () => { throw new LocalScopeError('LOCAL_FILE_UNSAFE', 'registry unreadable') },
        readKernel: pid => (pid === 4242 && alive ? { kind: 'alive', identity: darwinIdentityOf(4242) } : { kind: 'gone' }),
        ensureHost: async () => { ensured += 1; throw new Error('must not start on unknown scope') },
        sleep: async () => {},
        now: () => 0,
      }))
      assertCode(restartRes, 3, /Host restart may already be committed/u)
      assert.equal(restartLc.calls.filter(a => a[0] === 'bootout').length, 1)
      assert.equal(ensured, 0)

      alive = true
      const uninstallLc = fakeLaunchd(fx, { loaded: true, state: 'running', pid: 4242, onBootout: () => { alive = false } })
      const uninstallRes = await runDaemonControl({ verb: 'uninstall' }, fx.profile, darwinDepsOf(fx, {
        launchctl: uninstallLc.run,
        readRecord: () => { throw new LocalScopeError('LOCAL_FILE_UNSAFE', 'registry unreadable') },
        readKernel: pid => (pid === 4242 && alive ? { kind: 'alive', identity: darwinIdentityOf(4242) } : { kind: 'gone' }),
        kill: (_pid, sig) => { signals.push(sig) },
        sleep: async () => {},
        now: () => 0,
      }))
      assertCode(uninstallRes, 0)
      assert.equal(uninstallLc.calls.filter(a => a[0] === 'bootout').length, 1)
      assert.equal(existsSync(launchdPlistPathOf(fx)), false)
      assert.equal(signals.length, 0)
    })

    test('darwin known record with failed inspectProcess refuses active stop and ended-becoming-active uninstall with zero bootout/unlink', async t => {
      const fx = fixture(t)
      writeOwnedLaunchd(fx)
      const known = darwinRecordOf(fx.scope)
      const activeLc = fakeLaunchd(fx, { loaded: true, state: 'running', pid: 4242 })
      const activeRefused = await runDaemonControl({ verb: 'stop' }, fx.profile, darwinDepsOf(fx, {
        launchctl: activeLc.run,
        readRecord: () => known,
        inspectProcess: () => { throw new LocalScopeError('PROCESS_STARTTIME_UNAVAILABLE', 'kernel identity unreadable') },
      }))
      assertCode(activeRefused, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
      assert.equal(activeLc.calls.some(a => a[0] === 'bootout'), false)

      const idleLc = fakeLaunchd(fx, { loaded: true, state: 'not running', pid: undefined })
      const label = buildLaunchdLabel(fx.scope.scopeId)
      let prints = 0
      const uninstallRefused = await runDaemonControl({ verb: 'uninstall' }, fx.profile, darwinDepsOf(fx, {
        launchctl: async args => {
          if (args[0] === 'print' && args[1] === `gui/${String(UID)}/${label}`) {
            prints += 1
            if (prints >= 2) {
              idleLc.job.state = 'running'
              idleLc.job.pid = 5151
            }
          }
          return await idleLc.run(args)
        },
        readRecord: () => known,
        inspectProcess: () => { throw new LocalScopeError('PROCESS_STARTTIME_UNAVAILABLE', 'kernel identity unreadable') },
      }))
      assertCode(uninstallRefused, 3, /IDENTITY_OR_OWNERSHIP_REFUSED/u)
      assert.equal(idleLc.calls.some(a => a[0] === 'bootout'), false)
      assert.equal(existsSync(launchdPlistPathOf(fx)), true)
    })

    test('darwin final query returning parsed contradictory running-without-PID exits 5 without bootout', async t => {
      const fx = fixture(t)
      writeOwnedLaunchd(fx)
      const lc = fakeLaunchd(fx, { loaded: true, state: 'running', pid: 4242 })
      const label = buildLaunchdLabel(fx.scope.scopeId)
      let prints = 0
      const result = await runDaemonControl({ verb: 'stop' }, fx.profile, darwinDepsOf(fx, {
        launchctl: async args => {
          if (args[0] === 'print' && args[1] === `gui/${String(UID)}/${label}`) {
            prints += 1
            if (prints >= 2) delete lc.job.pid
          }
          return await lc.run(args)
        },
      }))
      assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
      assert.equal(lc.calls.some(a => a[0] === 'bootout'), false)
    })
  }
})

test('uninstall reports a failed daemon-reload instead of claiming completion', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0, reloadResult: exited(1, '', 'reload failed') })
  const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.match(result.stderr, /profile unit removal may already be committed; final verification failed/u)
  assert.match(result.stderr, /Run daemon status before retrying/u)
  assert.equal(existsSync(unit.path), false, 'the file removal itself is recorded before the reload failure')
})

// ── native enablement ────────────────────────────────────────────────────────

test('enable submits one native request and reports the actual enabled state without touching the Host or metadata', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0, unitFileState: 'disabled' })
  const record = recordOf(fx.scope)
  const meta = trackedBrokenMetadataProfile(fx, { label: 'enable' })
  let signals = 0
  const result = await runDaemonControl({ verb: 'enable' }, meta.profile, depsOf(fx, {
    systemctl: systemctl.run,
    lingerState: async () => 'yes',
    readRecord: () => record,
    inspectProcess: () => 'alive',
    kill: () => { signals += 1 },
  }))
  assertCode(result, 0)
  assert.deepEqual(result.stdout.split('\n').filter(line => line !== ''), [
    `profile=${fx.profile.name}`,
    `unit=${unit.path.split('/').pop()}`,
    'unit-file-state=enabled',
  ])
  assert.equal(result.stderr, '', 'a confirmed Linger=yes enable emits no hint')
  assert.equal(systemctl.calls.filter(args => args.includes('enable')).length, 1, 'exactly one native enable')
  assert.equal(systemctl.calls.some(args => args.includes('start') || args.includes('stop')), false)
  assert.equal(signals, 0, 'enable never signals a Host')
  assert.equal(meta.packageReads(), 0)
  assert.equal(meta.dshReads(), 0)
  assert.equal(existsSync(unit.path), true, 'enable never rewrites or removes the definition')
})

test('disable leaves a live Host running and reports the native disabled state without reading metadata', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, { activeState: 'active', mainPid: 4242, unitFileState: 'enabled' })
  const record = recordOf(fx.scope)
  const meta = trackedBrokenMetadataProfile(fx, { label: 'disable' })
  let signals = 0
  const result = await runDaemonControl({ verb: 'disable' }, meta.profile, depsOf(fx, {
    systemctl: systemctl.run,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    kill: () => { signals += 1 },
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^unit-file-state=disabled$/mu)
  assert.equal(systemctl.calls.some(args => args.includes('stop') || args.includes('start')), false, 'disable is not a Host transition')
  assert.equal(signals, 0, 'disable never signals the live Host')
  assert.equal(meta.packageReads(), 0)
  assert.equal(meta.dshReads(), 0)
  assert.equal(existsSync(unit.path), true)
})

test('enable and disable refuse with SERVICE_NOT_INSTALLED before manager IO when this profile has no owned unit', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  for (const verb of ['enable', 'disable'] as const) {
    const calls: string[][] = []
    const result = await runDaemonControl({ verb }, fx.profile, depsOf(fx, {
      systemctl: async args => { calls.push([...args]); return exited(0) },
      lingerState: async () => { throw new Error('no native query without a unit') },
    }))
    assertCode(result, 3, /SERVICE_NOT_INSTALLED/u)
    assert.match(result.stderr, /daemon install/u)
    assert.deepEqual(calls, [], `${verb} with no unit must issue no manager call`)
    assert.equal(existsSync(fx.scope.dir), false, `${verb} with no unit creates no scope`)
  }
})

test('enable and disable refuse unsupported platforms before scope or manager IO', async t => {
  const fx = fixture(t)
  for (const platform of ['darwin', 'win32'] as const) {
    for (const verb of ['enable', 'disable'] as const) {
      const calls: string[][] = []
      const result = await runDaemonControl({ verb }, fx.profile, depsOf(fx, {
        platform,
        systemctl: async args => { calls.push([...args]); return exited(0) },
      }))
      assertCode(result, 3, /UNSUPPORTED_PLATFORM/u)
      assert.deepEqual(calls, [], `${platform} ${verb} must not query the manager`)
    }
  }
  assert.equal(existsSync(fx.scope.dir), false)
})

test('a native enable failure is reported as uncertain with no automatic rollback', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, {
    activeState: 'inactive', mainPid: 0, enableResult: exited(1, '', 'rejected'),
  })
  const result = await runDaemonControl({ verb: 'enable' }, fx.profile, depsOf(fx, {
    systemctl: systemctl.run,
    lingerState: async () => { throw new Error('no linger query after a failed native call') },
  }))
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.match(result.stderr, /may already be committed/u)
  assert.match(result.stderr, /daemon status/u)
  assert.equal(existsSync(unit.path), true, 'a failed native call never removes the definition')
})

test('a committed native enable with an unreadable result is TRANSITION_UNCERTAIN, not a retry', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const fake = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0 })
  let shows = 0
  const enableCalls: string[][] = []
  const result = await runDaemonControl({ verb: 'enable' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      if (args.includes('show')) {
        shows += 1
        if (shows === 2) return exited(1, '', 'bus lost after enable')
      }
      if (args.includes('enable')) enableCalls.push([...args])
      return fake.run(args)
    },
    lingerState: async () => { throw new Error('no linger query after an unconfirmed native call') },
  }))
  assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
  assert.match(result.stderr, /may already be committed/u)
  assert.match(result.stderr, /daemon status/u)
  assert.equal(enableCalls.length, 1, 'an unconfirmed native call is never retried')
})

test('a committed native enable that reports no unit-file-state is TRANSITION_UNCERTAIN, not exit 0', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  let shows = 0
  const result = await runDaemonControl({ verb: 'enable' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      if (args.includes('show')) {
        shows += 1
        return exited(0, `LoadState=loaded\nActiveState=inactive\nFragmentPath=${unit.path}\nMainPID=0\nUnitFileState=${shows === 1 ? 'disabled' : ''}\n`)
      }
      return exited(0)
    },
    lingerState: async () => { throw new Error('no linger query after an unconfirmed native call') },
  }))
  assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /may already be committed/u)
  assert.match(result.stderr, /daemon status/u)
})

test('an ownership refusal observed after a native enable is committed uncertainty, not pre-dispatch refusal', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const result = await runDaemonControl({ verb: 'enable' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      if (args.includes('enable')) {
        writeFileSync(unit.path, unit.content.replace('local-host-manager-v1', 'someone-else'), { mode: 0o600 })
        return exited(0)
      }
      if (args.includes('show')) {
        return exited(0, `LoadState=loaded\nActiveState=inactive\nFragmentPath=${unit.path}\nMainPID=0\nUnitFileState=disabled\n`)
      }
      return exited(0)
    },
    lingerState: async () => { throw new Error('no linger query after an unconfirmed native call') },
  }))
  assertCode(result, 5, /TRANSITION_UNCERTAIN/u)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /may already be committed/u)
  assert.match(result.stderr, /daemon status/u)
})

test('an unloaded owned unit is not given a native enablement mutation', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, {
    loadState: 'not-found', activeState: 'inactive', mainPid: 0,
  })
  const result = await runDaemonControl({ verb: 'enable' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.equal(systemctl.calls.some(args => args.includes('enable') || args.includes('disable')), false)
})

test('a native static state is reported truthfully with a legacy install hint', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = {
    run: async (args: readonly string[]): Promise<SystemctlResult> => {
      if (args.includes('show')) {
        return exited(0, `LoadState=loaded\nActiveState=inactive\nFragmentPath=${unit.path}\nMainPID=0\nUnitFileState=static\n`)
      }
      return exited(0)
    },
    calls: [] as string[][],
  }
  const result = await runDaemonControl({ verb: 'enable' }, fx.profile, depsOf(fx, {
    systemctl: async args => { systemctl.calls.push([...args]); return systemctl.run(args) },
    lingerState: async () => 'yes',
  }))
  assertCode(result, 0)
  assert.match(result.stdout, /^unit-file-state=static$/mu)
  assert.match(result.stderr, /WantedBy=default\.target/u)
})

test('Linger no and an unreadable Linger are hints only and never change the enable outcome', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  for (const [linger, pattern] of [
    ['no', /loginctl enable-linger/u],
    [undefined, /could not be confirmed/u],
  ] as const) {
    const unit = writeOwnedUnit(fx)
    const systemctl = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0 })
    const result = await runDaemonControl({ verb: 'enable' }, fx.profile, depsOf(fx, {
      systemctl: systemctl.run,
      lingerState: async () => linger,
    }))
    assertCode(result, 0)
    assert.match(result.stdout, /^unit-file-state=enabled$/mu)
    assert.match(result.stderr, pattern)
  }
})

test('status projects the native unit file state and reports unknown when the manager query fails', async t => {
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0, unitFileState: 'indirect' })
  const healthy = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
  assertCode(healthy, 0)
  assert.match(healthy.stdout, /^unit-state=inactive\nunit-file-state=indirect$/mu)
  let queries = 0
  const failing = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      if (args.includes('show')) {
        queries += 1
        if (queries === 1) return exited(1, '', 'bus lost')
      }
      return systemctl.run(args)
    },
  }))
  assert.match(failing.stdout, /^unit-file-state=unknown$/mu)
  const absentFx = fixture(t)
  const absent = await runDaemonControl({ verb: 'status' }, absentFx.profile, depsOf(absentFx))
  assert.match(absent.stdout, /^unit-file-state=not-found$/mu)
})

test('uninstall disables natively before removal and skips unlink and reload when systemd removed the link', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const fake = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0 })
  const calls: string[][] = []
  const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, depsOf(fx, {
    systemctl: async args => {
      calls.push([...args])
      if (args.includes('disable')) unlinkSync(unit.path)
      return fake.run(args)
    },
  }))
  assertCode(result, 0)
  assert.equal(calls.some(args => args.includes('disable')), true, 'uninstall must disable natively')
  assert.equal(calls.some(args => args.includes('daemon-reload')), false, 'native disable already reloaded the manager')
  assert.equal(existsSync(unit.path), false)
  assert.equal(result.stdout, `profile=${fx.profile.name}\nunit=none\n`)
  assert.doesNotMatch(result.stdout, /^(?:host|manager|compatibility|unit-state|unit-file-state)=/mu)
})

test('uninstall refuses to delete the definition when native disable fails', async t => {
  const reason = process.platform !== 'linux' ? 'Linux systemd user-unit tests require Linux' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const unit = writeOwnedUnit(fx)
  const systemctl = unitSystemctl(unit.path, {
    activeState: 'inactive', mainPid: 0, disableResult: exited(1, '', 'native refusal'),
  })
  const result = await runDaemonControl({ verb: 'uninstall' }, fx.profile, depsOf(fx, { systemctl: systemctl.run }))
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.match(result.stderr, /may already be committed/u)
  assert.equal(existsSync(unit.path), true, 'a failed native disable never deletes the definition')
  assert.equal(systemctl.calls.some(args => args.includes('daemon-reload')), false)
})

// ── DAC-3: verb-scoped metadata tolerance & preflight ────────────────────────

function trackedBrokenMetadataProfile(
  fx: Fixture,
  options: { readonly allowDshVersion?: boolean; readonly label?: string } = {},
): {
  readonly profile: DaemonControlProfile
  readonly packageReads: () => number
  readonly dshReads: () => number
} {
  const label = options.label ?? 'operation'
  let pkgCount = 0
  let dshCount = 0
  return {
    profile: {
      name: fx.profile.name,
      dir: fx.profile.dir,
      home: fx.profile.home,
      installAnchor: fx.profile.installAnchor,
      get packageRoot(): string {
        pkgCount += 1
        throw new Error(`${label} must not read profile.packageRoot`)
      },
      get dshVersion(): string {
        dshCount += 1
        if (options.allowDshVersion === true) return fx.profile.dshVersion
        throw new Error(`${label} must not read profile.dshVersion`)
      },
    },
    packageReads: () => pkgCount,
    dshReads: () => dshCount,
  }
}

test('owned native unit/plist cold start and restart succeed even when caller packageRoot is broken and dist/local-host.mjs is absent', async t => {
  const reason = process.platform === 'win32' ? 'POSIX native manager test' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const meta = trackedBrokenMetadataProfile(fx, { allowDshVersion: true, label: 'native start/restart' })

  if (process.platform === 'darwin') {
    writeOwnedLaunchd(fx)
    const first = darwinRecordOf(fx.scope)
    const second = darwinRecordOf(fx.scope, { instanceId: '55555555-5555-4555-8555-555555555555', hostPid: 6565 })
    let current: LocalInstanceRecord | undefined
    let oldAlive = false
    let authCalls = 0
    const launchctl = fakeLaunchd(fx, { loaded: false, onBootout: () => { oldAlive = false } })
    unlinkSync(join(fx.profile.packageRoot, 'dist', 'local-host.mjs'))

    const startRes = await runDaemonControl({ verb: 'start' }, meta.profile, darwinDepsOf(fx, {
      launchctl: launchctl.run,
      readRecord: () => current,
      inspectProcess: r => (current !== undefined && r.instanceId === current.instanceId ? 'alive' : 'dead'),
      authenticate: async r => { authCalls += 1; return { record: r, cookie: 'c', identity: r } },
      ensureHost: async options => {
        assert.equal(options.requiredNativeTarget?.kind, 'launchd')
        await launchctl.run(['bootstrap', `gui/${String(UID)}`, launchdPlistPathOf(fx)])
        await launchctl.run(['kickstart', `gui/${String(UID)}/${buildLaunchdLabel(fx.scope.scopeId)}`])
        launchctl.job.pid = first.hostPid
        current = first
        oldAlive = true
        return { record: first, cookie: 'c', identity: first }
      },
    }))
    assertCode(startRes, 0)
    assert.match(startRes.stdout, /^manager=launchd$/mu)
    assert.match(startRes.stdout, /^host=ready$/mu)

    const restartRes = await runDaemonControl({ verb: 'restart' }, meta.profile, darwinDepsOf(fx, {
      launchctl: launchctl.run,
      readRecord: () => current,
      inspectProcess: r => (r.instanceId === first.instanceId ? (oldAlive ? 'alive' : 'dead') : (current?.instanceId === r.instanceId ? 'alive' : 'dead')),
      authenticate: async r => { authCalls += 1; return { record: r, cookie: 'c', identity: r } },
      readKernel: pid => {
        if (pid === first.hostPid) return oldAlive ? { kind: 'alive', identity: first.hostKernelIdentity } : { kind: 'gone' }
        return { kind: 'alive', identity: second.hostKernelIdentity }
      },
      ensureHost: async options => {
        assert.equal(options.requiredNativeTarget?.kind, 'launchd')
        await launchctl.run(['bootstrap', `gui/${String(UID)}`, launchdPlistPathOf(fx)])
        await launchctl.run(['kickstart', `gui/${String(UID)}/${buildLaunchdLabel(fx.scope.scopeId)}`])
        launchctl.job.pid = second.hostPid
        current = second
        return { record: second, cookie: 'c', identity: second }
      },
      sleep: async () => {},
      now: () => 0,
    }))
    assertCode(restartRes, 0)
    assert.equal(authCalls, 0)
    assert.equal(meta.packageReads(), 0)
    assert.match(restartRes.stdout, /^manager=launchd$/mu)
    assert.match(restartRes.stdout, /^instance=55555555$/mu)
    return
  }

  const unit = writeOwnedUnit(fx)
  unlinkSync(join(fx.profile.packageRoot, 'dist', 'local-host.mjs'))
  const first = recordOf(fx.scope)
  const second = recordOf(fx.scope, { instanceId: '55555555-5555-4555-8555-555555555555', hostPid: 6565 })
  const systemctl = unitSystemctl(unit.path, { activeState: 'inactive', mainPid: 0, startPid: first.hostPid })
  let current: LocalInstanceRecord | undefined
  let oldAlive = false
  let activePid = first.hostPid
  let authCalls = 0
  const run = async (args: readonly string[]): Promise<SystemctlResult> => {
    if (args.includes('stop')) {
      oldAlive = false
      current = undefined
    }
    if (args.includes('show')) {
      return exited(0, [
        'LoadState=loaded',
        `ActiveState=${current === undefined ? 'inactive' : 'active'}`,
        `FragmentPath=${unit.path}`,
        'DropInPaths=',
        `MainPID=${current === undefined ? '0' : String(activePid)}`,
        'UnitFileState=disabled',
        '',
      ].join('\n'))
    }
    return await systemctl.run(args)
  }

  const startRes = await runDaemonControl({ verb: 'start' }, meta.profile, depsOf(fx, {
    systemctl: run,
    readRecord: () => current,
    inspectProcess: r => (current !== undefined && r.instanceId === current.instanceId ? 'alive' : 'dead'),
    authenticate: async r => { authCalls += 1; return { record: r, cookie: 'c', identity: r } },
    ensureHost: async options => {
      assert.equal(options.requiredNativeTarget?.kind, 'systemd')
      activePid = first.hostPid
      current = first
      oldAlive = true
      return { record: first, cookie: 'c', identity: first }
    },
  }))
  assertCode(startRes, 0)
  assert.match(startRes.stdout, /^manager=systemd$/mu)

  const restartRes = await runDaemonControl({ verb: 'restart' }, meta.profile, depsOf(fx, {
    systemctl: run,
    readRecord: () => current,
    inspectProcess: r => (r.instanceId === first.instanceId ? (oldAlive ? 'alive' : 'dead') : (current?.instanceId === r.instanceId ? 'alive' : 'dead')),
    authenticate: async r => { authCalls += 1; return { record: r, cookie: 'c', identity: r } },
    readKernel: pid => {
      if (pid === first.hostPid) return oldAlive ? linuxKernel(first.hostPid) : { kind: 'gone' }
      return linuxKernel(second.hostPid)
    },
    ensureHost: async options => {
      assert.equal(options.requiredNativeTarget?.kind, 'systemd')
      activePid = second.hostPid
      current = second
      return { record: second, cookie: 'c', identity: second }
    },
    sleep: async () => {},
    now: () => 0,
  }))
  assertCode(restartRes, 0)
  assert.equal(authCalls, 0)
  assert.equal(meta.packageReads(), 0)
  assert.match(restartRes.stdout, /^manager=systemd$/mu)
  assert.match(restartRes.stdout, /^instance=55555555$/mu)
})

test('detached restart fails before stopping the live Host or creating scope when dist/local-host.mjs is missing even with hashable dist files', async t => {
  const reason = process.platform === 'win32' ? 'POSIX native manager test' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  unlinkSync(join(fx.profile.packageRoot, 'dist', 'local-host.mjs'))
  assert.equal(existsSync(join(fx.profile.packageRoot, 'dist', 'index.mjs')), true)
  // Prove remaining dist payload is still hashable without local-host.mjs:
  // only entry preflight catches this defect before stopping the live Host.
  assert.notEqual(materializeBuild(fx.scope, fx.profile.packageRoot).buildId, '')
  const record = process.platform === 'darwin' ? darwinRecordOf(fx.scope) : recordOf(fx.scope)
  let signals = 0
  let ensured = 0
  const baseDeps = process.platform === 'darwin' ? darwinDepsOf(fx) : depsOf(fx)
  const result = await runDaemonControl({ verb: 'restart' }, fx.profile, {
    ...baseDeps,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
    kill: () => { signals += 1 },
    ensureHost: async () => { ensured += 1; throw new Error('must not ensure when local-host.mjs is missing') },
  })
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.match(result.stderr, /installed Host entry is not readable/u)
  assert.equal(signals, 0, 'broken detached entry must fail before stopping the old Host')
  assert.equal(ensured, 0)
  assert.equal(existsSync(fx.scope.dir), false, 'failed detached preflight must not create scope dir')
})

describe('post-ensure and post-stop re-observe native definitions created after initial preflight', () => {
  test('cold start reports native manager when an owned definition is installed and activated during ensure', async t => {
    const reason = process.platform === 'win32' ? 'POSIX native manager test' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    if (process.platform === 'darwin') {
      const record = darwinRecordOf(fx.scope)
      let current: LocalInstanceRecord | undefined
      const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', pid: record.hostPid })
      const startRes = await runDaemonControl({ verb: 'start' }, fx.profile, darwinDepsOf(fx, {
        launchctl: launchctl.run,
        readRecord: () => current,
        inspectProcess: () => (current === undefined ? 'dead' : 'alive'),
        ensureHost: async () => {
          writeOwnedLaunchd(fx)
          current = record
          return { record, cookie: 'c', identity: record }
        },
      }))
      assertCode(startRes, 0)
      assert.match(startRes.stdout, /^manager=launchd$/mu)
      assert.match(startRes.stdout, new RegExp(`^unit=${buildLaunchdLabel(fx.scope.scopeId)}$`, 'mu'))
      return
    }
    const record = recordOf(fx.scope)
    let current: LocalInstanceRecord | undefined
    const unitPath = join(fx.unitDir, fx.unitName)
    const systemctl = unitSystemctl(unitPath, { activeState: 'active', mainPid: record.hostPid })
    const startRes = await runDaemonControl({ verb: 'start' }, fx.profile, depsOf(fx, {
      systemctl: systemctl.run,
      readRecord: () => current,
      inspectProcess: () => (current === undefined ? 'dead' : 'alive'),
      ensureHost: async () => {
        writeOwnedUnit(fx)
        current = record
        return { record, cookie: 'c', identity: record }
      },
    }))
    assertCode(startRes, 0)
    assert.match(startRes.stdout, /^manager=systemd$/mu)
    assert.match(startRes.stdout, new RegExp(`^unit=${fx.unitName}$`, 'mu'))
  })

  test('stop refuses to report stopped when an active native definition appears during stop confirmation', async t => {
    const reason = process.platform === 'win32' ? 'POSIX native manager test' : false
    if (reason) t.skip(reason)
    const fx = fixture(t)
    let unitWritten = false
    if (process.platform === 'darwin') {
      const launchctl = fakeLaunchd(fx, { loaded: true, state: 'running', pid: 5252 })
      const stopRes = await runDaemonControl({ verb: 'stop' }, fx.profile, darwinDepsOf(fx, {
        launchctl: launchctl.run,
        readRecord: () => {
          if (!unitWritten) {
            unitWritten = true
            writeOwnedLaunchd(fx)
          }
          return undefined
        },
      }))
      assertCode(stopRes, 5, /TRANSITION_UNCERTAIN/u)
      assert.doesNotMatch(stopRes.stdout, /^host=stopped$/mu)
      return
    }
    const unitPath = join(fx.unitDir, fx.unitName)
    const systemctl = unitSystemctl(unitPath, { activeState: 'active', mainPid: 5252 })
    const stopRes = await runDaemonControl({ verb: 'stop' }, fx.profile, depsOf(fx, {
      systemctl: systemctl.run,
      readRecord: () => {
        if (!unitWritten) {
          unitWritten = true
          writeOwnedUnit(fx)
        }
        return undefined
      },
    }))
    assertCode(stopRes, 5, /TRANSITION_UNCERTAIN/u)
    assert.doesNotMatch(stopRes.stdout, /^host=stopped$/mu)
  })
})

test('status reports host=unknown and compatibility=unknown while preserving provable manager and identity when live Host encounters unreadable dshVersion', async t => {
  const fx = fixture(t)
  const record = process.platform === 'darwin' ? darwinRecordOf(fx.scope) : recordOf(fx.scope)
  const meta = trackedBrokenMetadataProfile(fx, { label: 'live status' })
  let acpCalls = 0
  const baseDeps = process.platform === 'darwin'
    ? darwinDepsOf(fx, { observeAcpStatus: async () => { acpCalls += 1; return { state: 'enabled' } } })
    : depsOf(fx, { observeAcpStatus: async () => { acpCalls += 1; return { state: 'enabled' } } })

  const result = await runDaemonControl({ verb: 'status' }, meta.profile, {
    ...baseDeps,
    readRecord: () => record,
    inspectProcess: () => 'alive',
    authenticate: async () => ({ record, cookie: 'c', identity: record }),
  })
  assertCode(result, 4, /MANAGER_OR_OS_FAILURE/u)
  assert.match(result.stdout, /^manager=process$/mu)
  assert.match(result.stdout, /^host=unknown$/mu)
  assert.match(result.stdout, /^compatibility=unknown$/mu)
  assert.match(result.stdout, new RegExp(`^pid=${String(record.hostPid)}$`, 'mu'))
  assert.match(result.stdout, new RegExp(`^instance=${record.instanceId.slice(0, 8)}$`, 'mu'))
  assert.match(result.stdout, /^acp=unavailable$/mu)
  assert.equal(acpCalls, 0, 'host=unknown must not observe ACP')
  assert.equal(meta.packageReads(), 0)
  assert.equal(meta.dshReads(), 1)
})

// ── output contract ─────────────────────────────────────────────────────────

test('the status block is stable key=value text and never prints the DSH home path', async t => {
  const fx = fixture(t)
  const result = await runDaemonControl({ verb: 'status' }, fx.profile, depsOf(fx))
  assertCode(result, 0)
  const lines = result.stdout.trimEnd().split('\n')
  for (const line of lines) assert.match(line, /^[a-z-]+=/u)
  assert.equal(result.stdout.includes(fx.profile.home), false)
})

test('formatDaemonStatus keeps an abbreviated instance identity only', () => {
  const text = formatDaemonStatus({
    profile: 'pi-tui',
    manager: 'systemd',
    userManager: 'available',
    host: 'ready',
    unit: 'dsh-pi-tui@pi-tui-abc.service',
    unitState: 'active',
    compatibility: 'compatible',
    pid: 12,
    instance: 'abcdef12',
  })
  assert.match(text, /^instance=abcdef12$/mu)
  assert.equal(text.includes(UUID), false)
})
