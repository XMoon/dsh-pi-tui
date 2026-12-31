/**
 * macOS launchd LaunchAgent adapter: plist identity, atomic installation,
 * bounded `launchctl` parsing/error taxonomy and the real native job lifecycle.
 *
 * Evidence level: structural tests prove the product-owned file/identity and
 * command-construction contracts. The native test (macOS only) drives a REAL
 * `/bin/launchctl` bootstrap/kickstart/bootout against a private probe label and
 * a real foreground child; it never touches the real pi-tui profile or another
 * LaunchAgent.
 *
 * @module @xmoon76/dsh-pi-tui/local-host-launchd.test
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import {
  assertLaunchdProfileBinding,
  buildLaunchdLabel,
  inspectLaunchdService,
  inspectOwnedLaunchdUnit,
  installLaunchdUnit,
  launchdLogPaths,
  launchdPlistName,
  launchdServiceMatches,
  parseLaunchctlPrint,
  renderLaunchdPlist,
  resolveNamedLaunchdEntry,
  startLaunchdService,
  stopLaunchdService,
  uninstallLaunchdUnit,
  type LaunchctlResult,
  type LaunchctlRunner,
  type LaunchdAdapterDeps,
  type LaunchdLoadedService,
  type LaunchdServiceObservation,
  type LaunchdStopCapture,
  type LaunchdUnitFacts,
  type OwnedLaunchdUnit,
} from '../../src/app/remote-process/local-host-launchd.ts'
import { collectLaunchdUnitFacts, startManagedHostCandidate } from '../../src/app/remote-process/local-host-manager.ts'
import { inspectInstalledProfileScope, LocalScopeError, type LocalScopeIdentity } from '../../src/app/remote-process/local-scope.ts'

const UID = process.getuid?.() ?? 501
const DSH_VERSION = '0.2.2-rc.3'

function exited(code: number, stdout = '', stderr = ''): LaunchctlResult {
  return { kind: 'exited', code, stdout, stderr }
}

interface Fixture {
  readonly lifecycle: TestLifecycle
  readonly root: string
  readonly accountHome: string
  readonly dshHome: string
  readonly profileDir: string
  readonly packageRoot: string
  readonly anchor: string
  readonly scope: LocalScopeIdentity
  readonly facts: LaunchdUnitFacts
}

function fixture(t: TestContext): Fixture {
  const lifecycle = testLifecycle({ after: t.onTestFinished })
  const root = lifecycle.tempDir('launchd-adapter-')
  const accountHome = join(root, 'account-home')
  const dshHome = join(root, 'dsh-home')
  const profileDir = join(root, 'profiles', 'pi-tui')
  const packageRoot = join(root, 'package')
  const anchorDir = join(root, 'dsh')
  mkdirSync(accountHome, { recursive: true, mode: 0o700 })
  mkdirSync(dshHome, { recursive: true, mode: 0o700 })
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  mkdirSync(join(packageRoot, 'dist'), { recursive: true, mode: 0o700 })
  mkdirSync(anchorDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(packageRoot, 'package.json'), `${JSON.stringify({ name: '@xmoon76/dsh-pi-tui', version: '0.5.7' })}\n`)
  writeFileSync(join(packageRoot, 'dist', 'local-host.mjs'), 'process.exit(0)\n')
  // The official profile layout: the plugin is reachable through
  // `<profileDir>/node_modules/@xmoon76/dsh-pi-tui` (a real directory or a
  // package-store symlink). The stable named entry used by FRESH plists lives
  // at that lexical path.
  mkdirSync(join(profileDir, 'node_modules', '@xmoon76'), { recursive: true, mode: 0o700 })
  symlinkSync(packageRoot, join(profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui'))
  const anchor = join(anchorDir, 'package.json')
  writeFileSync(anchor, `${JSON.stringify({ name: '@deepseek-ai/dsh', version: DSH_VERSION })}\n`, { mode: 0o644 })
  const scope = inspectInstalledProfileScope({ dshHome, profileDir, packageRoot, dshVersion: DSH_VERSION })
  mkdirSync(scope.dir, { recursive: true, mode: 0o700 })
  const facts = collectLaunchdUnitFacts({
    scope,
    hostEntryPath: join(packageRoot, 'dist', 'local-host.mjs'),
    dshAnchor: anchor,
    profile: 'pi-tui',
  })
  return { lifecycle, root, accountHome, dshHome, profileDir, packageRoot, anchor, scope, facts }
}

/** The stable named entry the official profile layout exposes. */
function namedEntryOf(fx: Fixture): string {
  return join(fx.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui', 'dist', 'local-host.mjs')
}

function depsOf(fx: Fixture, overrides: Partial<LaunchdAdapterDeps> = {}): LaunchdAdapterDeps {
  return { accountHome: fx.accountHome, uid: UID, ...overrides }
}

function plistPathOf(fx: Fixture): string {
  return join(fx.accountHome, 'Library', 'LaunchAgents', launchdPlistName(fx.facts.scopeId))
}

function ownedUnitOf(fx: Fixture, deps: LaunchdAdapterDeps): OwnedLaunchdUnit {
  const inspected = inspectOwnedLaunchdUnit(fx.facts, deps)
  assert.equal(inspected.kind, 'owned')
  return (inspected as { readonly kind: 'owned'; readonly unit: OwnedLaunchdUnit }).unit
}

interface FakeJob {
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

/** Render one real-format `launchctl print` answer (two-tab block entries). */
function printOutput(job: FakeJob, label: string): string {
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

function fakeJobOf(fx: Fixture, overrides: Partial<FakeJob> = {}): FakeJob {
  const logs = launchdLogPaths(fx.facts.scopeDir)
  return {
    loaded: true,
    state: 'running',
    pid: 4242,
    path: plistPathOf(fx),
    program: fx.facts.nodePath,
    arguments: [fx.facts.nodePath, fx.facts.hostEntryPath],
    workingDirectory: fx.facts.profileRealpath,
    stdoutPath: logs.stdout,
    stderrPath: logs.stderr,
    environment: {
      DSH_HOME: fx.facts.dshHome,
      SPLIT_PROCESS_DSH_ANCHOR: fx.facts.dshAnchor,
      SPLIT_PROCESS_PROFILE: fx.facts.profile,
    },
    ...overrides,
  }
}

interface FakeLaunchctl {
  readonly run: LaunchctlRunner
  readonly calls: string[][]
  readonly job: FakeJob
}

interface FakeLaunchctlOptions {
  /** The real state launchd reports after it accepts a `bootstrap`. */
  readonly afterBootstrap?: string
  /** A rejected `bootstrap` whose same-label job is nonetheless loaded. */
  readonly bootstrapFailure?: boolean
}

function fakeLaunchctl(
  fx: Fixture,
  initial: Partial<FakeJob> = {},
  options: FakeLaunchctlOptions = {},
): FakeLaunchctl {
  const job = fakeJobOf(fx, initial)
  const calls: string[][] = []
  const label = buildLaunchdLabel(fx.facts.scopeId)
  const run: LaunchctlRunner = async args => {
    calls.push([...args])
    if (args[0] === 'print' && args[1] === `gui/${String(UID)}`) return exited(0, `gui/${String(UID)} = {\n}\n`)
    if (args[0] === 'print' && args[1] === `gui/${String(UID)}/${label}`) {
      return job.loaded ? exited(0, printOutput(job, label)) : exited(113, '', `Could not find service "${label}"`)
    }
    if (args[0] === 'bootstrap') {
      job.loaded = true
      job.state = options.afterBootstrap ?? 'not running'
      delete job.pid
      if (options.bootstrapFailure === true) return exited(5, '', 'Bootstrap failed: 5: Input/output error')
      return exited(0)
    }
    if (args[0] === 'kickstart') {
      job.loaded = true
      job.state = 'running'
      job.pid = 4242
      return exited(0)
    }
    if (args[0] === 'bootout') {
      if (!job.loaded) return exited(3, '', 'No such process')
      job.loaded = false
      job.state = 'not running'
      delete job.pid
      return exited(0)
    }
    return exited(2, '', 'unexpected launchctl verb')
  }
  return { run, calls, job }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

const NATIVE_PLIST_DECODER_SKIP = process.platform !== 'darwin' ? 'the native plist decoder is macOS-only' : false

// ── deterministic identity and plist rendering ─────────────────────────────

test('the launchd label uses one fixed prefix and the first 40 scope characters', t => {
  const fx = fixture(t)
  assert.equal(buildLaunchdLabel(fx.facts.scopeId), `com.xmoon.dsh-pi-tui.${fx.facts.scopeId.slice(0, 40)}`)
  assert.equal(launchdPlistName(fx.facts.scopeId), `${buildLaunchdLabel(fx.facts.scopeId)}.plist`)
})

test('the rendered plist fixes the no-login/no-keepalive contract and the exact private env', t => {
  const fx = fixture(t)
  const content = renderLaunchdPlist(fx.facts)
  assert.match(content, /<key>RunAtLoad<\/key>\n\s*<false\/>/u)
  assert.match(content, /<key>KeepAlive<\/key>\n\s*<false\/>/u)
  assert.match(content, /<key>Umask<\/key>\n\s*<integer>63<\/integer>/u)
  assert.match(
    content,
    new RegExp(
      `<key>ProgramArguments</key>\\s*<array>\\s*<string>${escapeRegExp(fx.facts.nodePath)}</string>\\s*<string>${escapeRegExp(fx.facts.hostEntryPath)}</string>\\s*</array>`,
      'u',
    ),
  )
  assert.match(content, new RegExp(`<key>WorkingDirectory</key>\\s*<string>${escapeRegExp(fx.facts.profileRealpath)}</string>`, 'u'))
  const logs = launchdLogPaths(fx.facts.scopeDir)
  assert.match(content, new RegExp(`<key>StandardOutPath</key>\\s*<string>${escapeRegExp(logs.stdout)}</string>`, 'u'))
  assert.match(content, new RegExp(`<key>StandardErrorPath</key>\\s*<string>${escapeRegExp(logs.stderr)}</string>`, 'u'))
  assert.notEqual(logs.stdout, logs.stderr)
  const envStart = content.indexOf('<key>EnvironmentVariables</key>')
  const env = content.slice(envStart, content.indexOf('\n  </dict>', envStart))
  assert.match(env, /<key>DSH_HOME<\/key>/u)
  assert.match(env, /<key>SPLIT_PROCESS_DSH_ANCHOR<\/key>/u)
  assert.match(env, /<key>SPLIT_PROCESS_PROFILE<\/key>/u)
  assert.equal((env.match(/^    <key>/gmu) ?? []).length, 3, 'the LaunchAgent environment carries exactly the three official anchors')
  assert.match(content, new RegExp(`<key>Label</key>\\s*<string>${escapeRegExp(buildLaunchdLabel(fx.facts.scopeId))}</string>`, 'u'))
  assert.match(content, /<key>X-DshPiTuiOwner<\/key>\s*<string>local-host-launchd-v1<\/string>/u)
  assert.match(content, new RegExp(`<key>X-DshPiTuiScopeId</key>\\s*<string>${fx.facts.scopeId}</string>`, 'u'))
  assert.doesNotMatch(content, /X-DshPiTui(?:ProfileIdentity|InstallBuild)/u)
  assert.doesNotMatch(content, /daemonize|--daemon|\/bin\/sh|dsh-pi-tui daemon start/iu)
})

test('the fresh autostart opt-in requests launchd login startup and abnormal-exit restart only', t => {
  const fx = fixture(t)
  const defaultPlist = renderLaunchdPlist(fx.facts)
  const optIn = renderLaunchdPlist(fx.facts, { autostart: true })
  assert.match(optIn, /<key>RunAtLoad<\/key>\n\s*<true\/>/u)
  assert.match(optIn, /<key>KeepAlive<\/key>\n\s*<dict>\n\s*<key>SuccessfulExit<\/key>\n\s*<false\/>\n\s*<\/dict>/u)
  assert.equal(
    optIn,
    defaultPlist
      .replace('<key>RunAtLoad</key>\n  <false/>', '<key>RunAtLoad</key>\n  <true/>')
      .replace(
        '<key>KeepAlive</key>\n  <false/>',
        '<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>',
      ),
    'the opt-in changes exactly the two launchd policy keys: anchors, umask, stable entry and sinks stay identical',
  )
  assert.equal(renderLaunchdPlist(fx.facts, { autostart: false }), defaultPlist)
})

test('plist values are XML-escaped and control characters are refused', t => {
  const fx = fixture(t)
  const content = renderLaunchdPlist({ ...fx.facts, dshHome: `${fx.facts.dshHome}&"<'>` })
  assert.match(content, /&amp;&quot;&lt;&apos;&gt;/u)
  assert.throws(
    () => renderLaunchdPlist({ ...fx.facts, profile: 'pi\n-tui' }),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
})

// ── bounded launchctl parsing ──────────────────────────────────────────────

test('launchctl print parsing keeps only the fixed source, state, anchors and PID', t => {
  const fx = fixture(t)
  const job = fakeJobOf(fx)
  const parsed = parseLaunchctlPrint(printOutput(job, buildLaunchdLabel(fx.facts.scopeId)))
  assert.deepEqual(parsed, {
    type: 'LaunchAgent',
    path: job.path,
    state: 'running',
    environment: {
      DSH_HOME: fx.facts.dshHome,
      SPLIT_PROCESS_DSH_ANCHOR: fx.facts.dshAnchor,
      SPLIT_PROCESS_PROFILE: fx.facts.profile,
    },
    pid: 4242,
  } satisfies LaunchdLoadedService)
})

test('launchctl print parsing fails closed when a real source, state or environment fact is missing or ambiguous', t => {
  const fx = fixture(t)
  const label = buildLaunchdLabel(fx.facts.scopeId)
  const valid = printOutput(fakeJobOf(fx), label)
  assert.notEqual(parseLaunchctlPrint(valid), undefined)
  for (const malformed of [
    valid.replace(/\tpath = .*\n/u, ''),
    valid.replace(/\tstate = .*\n/u, ''),
    valid.replace(/\tenvironment = \{\n(?:\t\t.*\n)+\t\}\n/u, ''),
    valid.replace(/\t\tDSH_HOME => (.*)\n/u, '\t\tDSH_HOME => $1\n\t\tDSH_HOME => $1\n'),
    valid.replace(/\tpid = 4242/u, '\tpid = not-a-pid'),
    valid.replace(/\ttype = LaunchAgent/u, '\ttype = LaunchDaemon'),
    valid.replace(/\tpath = .*/u, '\tpath = relative.plist'),
  ]) {
    assert.equal(parseLaunchctlPrint(malformed), undefined)
  }
})

test('launchctl print parsing accepts no program/arguments and arbitrary user cwd/log paths', t => {
  const fx = fixture(t)
  const label = buildLaunchdLabel(fx.facts.scopeId)
  const valid = printOutput(fakeJobOf(fx), label)
  const withoutGeneratedBlocks = valid
    .replace(/\tprogram = .*\n/u, '')
    .replace(/\targuments = \{\n(?:\t\t.*\n)+\t\}\n\n/u, '')
    .replace(/\tworking directory = .*/u, '\tworking directory = /Users/someone/elsewhere')
    .replace(/\tstdout path = .*/u, '\tstdout path = relative.log')
    .replace(/\tstderr path = .*/u, '\tstderr path = /Volumes/Logs/host.err')
  const parsed = parseLaunchctlPrint(withoutGeneratedBlocks)
  assert.notEqual(parsed, undefined)
  assert.deepEqual(Object.keys(parsed as LaunchdLoadedService).sort(), ['environment', 'path', 'pid', 'state', 'type'])
  assert.equal((parsed as LaunchdLoadedService).state, 'running')

  const extraEnvironment = valid.replace('\t\tSPLIT_PROCESS_PROFILE => pi-tui\n', '\t\tSPLIT_PROCESS_PROFILE => pi-tui\n\t\tMY_FLAG => 1\n')
  const withExtra = parseLaunchctlPrint(extraEnvironment)
  assert.notEqual(withExtra, undefined)
  assert.equal((withExtra as LaunchdLoadedService).environment.MY_FLAG, '1')
})

test('service matching requires the same loaded source and core profile anchors, never the default template', t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const deps = depsOf(fx)
  assert.equal(inspectOwnedLaunchdUnit(fx.facts, deps).kind, 'none')
  mkdirSync(join(fx.accountHome, 'Library', 'LaunchAgents'), { recursive: true, mode: 0o700 })
  writeFileSync(plistPathOf(fx), renderLaunchdPlist({ ...fx.facts, hostEntryPath: namedEntryOf(fx) }), { mode: 0o600 })
  const unit = ownedUnitOf(fx, deps)
  const service = parseLaunchctlPrint(printOutput(fakeJobOf(fx), unit.label)) as LaunchdLoadedService
  assert.equal(launchdServiceMatches(fx.facts, unit, service), true)
  // Extra launchd/user environment keys are not source or anchor identity.
  assert.equal(launchdServiceMatches(fx.facts, unit, {
    ...service,
    environment: { ...service.environment, NODE_OPTIONS: '--max-old-space-size=4096', MY_FLAG: '1' },
  }), true, 'user-owned environment configuration must not be treated as a foreign job')
  assert.equal(launchdServiceMatches(fx.facts, unit, {
    ...service,
    environment: { ...service.environment, OSLogRateLimit: '64', XPC_SERVICE_NAME: unit.label, EXTRA: 'x' },
  }), true, 'launchd-injected and extra environment keys do not break the anchor match')
  assert.equal(launchdServiceMatches(fx.facts, unit, {
    ...service,
    environment: { ...service.environment, SPLIT_PROCESS_DSH_ANCHOR: '/other' },
  }), true, 'an older or custom SPLIT_PROCESS_DSH_ANCHOR does not revoke LaunchAgent ownership')
  const envWithoutAnchor = { ...service.environment }
  delete envWithoutAnchor.SPLIT_PROCESS_DSH_ANCHOR
  assert.equal(launchdServiceMatches(fx.facts, unit, {
    ...service,
    environment: envWithoutAnchor,
  }), true, 'a custom plist without SPLIT_PROCESS_DSH_ANCHOR remains owned by profile binding')
  const mismatches: Array<[string, LaunchdLoadedService]> = [
    ['source path', { ...service, path: `${service.path}.other` }],
    ['DSH_HOME anchor', { ...service, environment: { ...service.environment, DSH_HOME: '/other' } }],
    ['profile anchor', { ...service, environment: { ...service.environment, SPLIT_PROCESS_PROFILE: 'other' } }],
  ]
  for (const [label, value] of mismatches) {
    assert.equal(launchdServiceMatches(fx.facts, unit, value), false, `${label} mismatch must not match`)
  }
  assert.equal(launchdServiceMatches(fx.facts, unit, { ...service, type: 'LaunchDaemon' }), false)
})

// ── file identity and atomic installation ──────────────────────────────────

test('inspect with no LaunchAgents chain is a side-effect-free none', t => {
  const fx = fixture(t)
  const inspection = inspectOwnedLaunchdUnit(fx.facts, depsOf(fx))
  assert.equal(inspection.kind, 'none')
  assert.equal(existsSync(join(fx.accountHome, 'Library')), false, 'inspection must not create directories')
})

test('owned plist inspection refuses a wrong label, owner or full scope', t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  mkdirSync(join(fx.accountHome, 'Library', 'LaunchAgents'), { recursive: true, mode: 0o700 })
  const canonical = renderLaunchdPlist(fx.facts)
  for (const content of [
    canonical.replace(buildLaunchdLabel(fx.facts.scopeId), 'com.xmoon.dsh-pi-tui.other'),
    canonical.replace('<string>local-host-launchd-v1</string>', '<string>someone-else</string>'),
    canonical.replace(`<string>${fx.facts.scopeId}</string>`, `<string>${'0'.repeat(64)}</string>`),
  ]) {
    writeFileSync(plistPathOf(fx), content, { mode: 0o600 })
    assert.throws(
      () => inspectOwnedLaunchdUnit(fx.facts, depsOf(fx)),
      (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
    )
  }
})

test('install writes one 0600 plist with the stable named entry and no bootstrap, kickstart or bootout', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const result = await installLaunchdUnit(fx.facts, depsOf(fx, { launchctl: launchctl.run }))
  assert.equal(result.created, true)
  assert.equal(result.filePath, plistPathOf(fx))
  assert.equal(statSync(result.filePath).mode & 0o777, 0o600)
  assert.equal(readFileSync(result.filePath, 'utf8'), renderLaunchdPlist({ ...fx.facts, hostEntryPath: namedEntryOf(fx) }))
  assert.equal(resolveNamedLaunchdEntry(fx.facts), namedEntryOf(fx))
  const logs = launchdLogPaths(fx.facts.scopeDir)
  assert.equal(existsSync(logs.stdout), false, 'a plain install prepares no launchd log sink')
  assert.equal(existsSync(logs.stderr), false)
  assert.deepEqual(launchctl.calls, [
    ['print', `gui/${String(UID)}`],
    ['print', `gui/${String(UID)}/${buildLaunchdLabel(fx.facts.scopeId)}`],
  ], 'install checks the domain and same-label source but never starts/stops a job')
})

test('install is idempotent and never rewrites a same-identity user plist', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  const first = await installLaunchdUnit(fx.facts, deps)
  assert.equal(first.created, true)
  const edited = `${readFileSync(first.filePath, 'utf8')}\n<!-- user runtime edit -->\n`
  writeFileSync(first.filePath, edited, { mode: 0o600 })
  const second = await installLaunchdUnit(fx.facts, deps)
  assert.equal(second.created, false)
  assert.equal(readFileSync(first.filePath, 'utf8'), edited, 'an existing same-owner plist is never rewritten')
})

test('start executes a symlinked owned plist through launchd', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  const target = join(fx.root, 'stow', 'profile.plist')
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  renameSync(installed.filePath, target)
  symlinkSync(target, installed.filePath)
  const unit = ownedUnitOf(fx, deps)
  assert.equal(unit.resolvedPath, realpathSync(target))
  await startLaunchdService(fx.facts, unit, deps)
  assert.equal(launchctl.calls.some(args => args[0] === 'bootstrap' && args[2] === installed.filePath), true)
  assert.equal(lstatSync(installed.filePath).isSymbolicLink(), true, 'the user plist symlink is preserved')
  assert.equal(readFileSync(target, 'utf8'), renderLaunchdPlist({ ...fx.facts, hostEntryPath: namedEntryOf(fx) }))
})

test('install refuses a foreign file and reuses a same-identity symlinked plist without overwriting', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const dir = join(fx.accountHome, 'Library', 'LaunchAgents')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = plistPathOf(fx)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })

  writeFileSync(path, renderLaunchdPlist({ ...fx.facts, scopeId: 'd'.repeat(64) }), { mode: 0o600 })
  const foreign = readFileSync(path, 'utf8')
  await assert.rejects(installLaunchdUnit(fx.facts, deps), (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT')
  assert.equal(readFileSync(path, 'utf8'), foreign, 'a foreign scope plist is never overwritten')
  unlinkSync(path)

  const target = join(fx.root, 'real.plist')
  writeFileSync(target, renderLaunchdPlist(fx.facts), { mode: 0o600 })
  symlinkSync(target, path)
  const installed = await installLaunchdUnit(fx.facts, deps)
  assert.equal(installed.created, false, 'an existing owned symlinked plist is reused, never rewritten')
  assert.equal(lstatSync(path).isSymbolicLink(), true, 'the user symlink is preserved')
  assert.equal(readFileSync(target, 'utf8'), renderLaunchdPlist(fx.facts))
  unlinkSync(path)
})

test('install reuses an owned old-format plist byte-for-byte without bootstrap or kickstart', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const dir = join(fx.accountHome, 'Library', 'LaunchAgents')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = plistPathOf(fx)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  const oldFormat = renderLaunchdPlist(fx.facts).replace(
    '</dict>\n</plist>',
    '  <key>X-DshPiTuiProfileIdentity</key>\n  <string>retired-profile-value</string>\n  <key>X-DshPiTuiInstallBuild</key>\n  <string>not-a-build</string>\n</dict>\n</plist>',
  )
  writeFileSync(path, oldFormat, { mode: 0o600 })
  launchctl.calls.length = 0
  const result = await installLaunchdUnit(fx.facts, deps)
  assert.equal(result.created, false)
  assert.equal(readFileSync(path, 'utf8'), oldFormat, 'an owned old-format plist is reused byte-for-byte')
  assert.equal(launchctl.calls.some(args => args[0] === 'bootstrap' || args[0] === 'kickstart' || args[0] === 'bootout'), false,
    'a repeated install never starts or stops the job')
})

test('install refuses a same-label job loaded from another source and writes nothing', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const foreignPath = join(fx.root, 'foreign', 'foreign.plist')
  mkdirSync(join(fx.root, 'foreign'), { recursive: true, mode: 0o700 })
  writeFileSync(foreignPath, '<?xml?><plist/>', { mode: 0o600 })
  const launchctl = fakeLaunchctl(fx, { loaded: true, path: foreignPath })
  await assert.rejects(
    installLaunchdUnit(fx.facts, depsOf(fx, { launchctl: launchctl.run })),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
  assert.equal(existsSync(plistPathOf(fx)), false, 'no plist may be written while a foreign job owns the label')
})

test('install refuses a same-path loaded job when the owned plist is absent', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: true })
  await assert.rejects(
    installLaunchdUnit(fx.facts, depsOf(fx, { launchctl: launchctl.run })),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
  assert.equal(existsSync(plistPathOf(fx)), false, 'a loaded job whose source file is gone must not receive a new unproven plist')
})

test('install fails closed when the user GUI domain is unavailable', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const run: LaunchctlRunner = async args => {
    if (args[0] === 'print' && args[1] === `gui/${String(UID)}`) return exited(112, '', 'Could not find domain')
    return exited(2)
  }
  await assert.rejects(
    installLaunchdUnit(fx.facts, depsOf(fx, { launchctl: run })),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_ERROR',
  )
  assert.equal(existsSync(join(fx.accountHome, 'Library')), false, 'a manager-domain refusal writes nothing')
})

// ── start / stop / uninstall ownership ─────────────────────────────────────

test('install rolls back its own new plist when post-install verification fails', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const deps = depsOf(fx, {
    verifyInstalledUnit: () => {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'forced post-install verification failure')
    },
  })
  await assert.rejects(
    installLaunchdUnit(fx.facts, deps),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
  assert.equal(existsSync(plistPathOf(fx)), false, 'a failed new install must not leave an unverified plist behind')
})

test('install preserves a changed replacement when post-install verification fails', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const path = plistPathOf(fx)
  const deps = depsOf(fx, {
    verifyInstalledUnit: () => {
      writeFileSync(path, `${readFileSync(path, 'utf8')}\n<!-- user edit in place -->\n`, { mode: 0o600 })
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'forced post-install verification failure')
    },
  })
  await assert.rejects(
    installLaunchdUnit(fx.facts, deps),
    (error: unknown) => error instanceof LocalScopeError && /preserving/u.test(error.message),
  )
  assert.match(readFileSync(path, 'utf8'), /user edit in place/u, 'an in-place edited file is preserved on rollback')
})

test('symlinked log sinks are followed and existing content is never truncated', t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const moduleUrl = new URL('../../src/app/remote-process/local-host-launchd.ts', import.meta.url).href
  const probe = (path: string): { readonly status: number | null; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean } => {
    const script = [
      `import { ensureLaunchdLogFile } from ${JSON.stringify(moduleUrl)}`,
      "try { ensureLaunchdLogFile(process.env.LAUNCHD_LOG_PROBE); console.log('OK') }",
      "catch (error) { console.log(error.code ?? error.message) }",
    ].join('\n')
    const result = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
      encoding: 'utf8',
      timeout: 5_000,
      env: { ...process.env, LAUNCHD_LOG_PROBE: path },
    })
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT',
    }
  }
  const fx = fixture(t)
  const logs = launchdLogPaths(fx.facts.scopeDir)
  const targetDir = join(fx.root, 'rotated-logs')
  mkdirSync(targetDir, { recursive: true, mode: 0o700 })
  for (const [name, path] of [['stdout', logs.stdout], ['stderr', logs.stderr]] as const) {
    if (existsSync(path)) unlinkSync(path)
    const target = join(targetDir, `${name}.log`)
    writeFileSync(target, `keep ${name}\n`, { mode: 0o600 })
    symlinkSync(target, path)
    const result = probe(path)
    assert.equal(result.timedOut, false, `the ${name} log open must complete promptly`)
    assert.equal(result.status, 0, `the ${name} log probe must complete: ${result.stderr}`)
    assert.match(result.stdout, /^OK$/mu)
    assert.equal(readFileSync(target, 'utf8'), `keep ${name}\n`, `the ${name} target keeps its content`)
  }
})

test('start bootstraps then kickstarts exactly once and prepares private 0600 logs', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const logs = launchdLogPaths(fx.facts.scopeDir)
  writeFileSync(logs.stdout, 'previous stdout\n', { mode: 0o600 })
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  const unit = ownedUnitOf(fx, deps)
  launchctl.calls.length = 0
  await startLaunchdService(fx.facts, unit, deps)
  assert.deepEqual(launchctl.calls, [
    ['print', `gui/${String(UID)}/${unit.label}`],
    ['bootstrap', `gui/${String(UID)}`, installed.filePath],
    ['print', `gui/${String(UID)}/${unit.label}`],
    ['kickstart', `gui/${String(UID)}/${unit.label}`],
  ])
  assert.equal(statSync(logs.stdout).mode & 0o777, 0o600)
  assert.equal(statSync(logs.stderr).mode & 0o777, 0o600)
  assert.equal(readFileSync(logs.stdout, 'utf8'), 'previous stdout\n', 'starting never truncates existing private logs')
})

test('start reuses a running job without bootstrap or kickstart', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  await installLaunchdUnit(fx.facts, deps)
  launchctl.job.loaded = true
  launchctl.job.state = 'running'
  launchctl.job.pid = 4242
  const unit = ownedUnitOf(fx, deps)
  launchctl.calls.length = 0
  await startLaunchdService(fx.facts, unit, deps)
  assert.deepEqual(launchctl.calls, [['print', `gui/${String(UID)}/${unit.label}`]])
})

test('start reloads a loaded idle job from the edited on-disk plist before kickstart', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  // Simulate the reachable state: the job was bootstrapped before, is idle,
  // and the user edited the plist while launchd still holds the old definition.
  launchctl.job.loaded = true
  launchctl.job.state = 'not running'
  delete launchctl.job.pid
  const edited = readFileSync(installed.filePath, 'utf8')
    .replace(fx.facts.hostEntryPath, '/usr/local/bin/my-wrapper')
    .replace('    <key>SPLIT_PROCESS_PROFILE</key>', '    <key>EDITED_FLAG</key>\n    <string>on</string>\n    <key>SPLIT_PROCESS_PROFILE</key>')
  writeFileSync(installed.filePath, edited, { mode: 0o600 })
  const unit = ownedUnitOf(fx, deps)
  launchctl.calls.length = 0
  await startLaunchdService(fx.facts, unit, deps)
  assert.deepEqual(launchctl.calls, [
    ['print', `gui/${String(UID)}/${unit.label}`],
    ['print', `gui/${String(UID)}/${unit.label}`],
    ['bootout', `gui/${String(UID)}/${unit.label}`],
    ['print', `gui/${String(UID)}/${unit.label}`],
    ['bootstrap', `gui/${String(UID)}`, installed.filePath],
    ['print', `gui/${String(UID)}/${unit.label}`],
    ['kickstart', `gui/${String(UID)}/${unit.label}`],
  ], 'an idle loaded job is reloaded from the current edited plist before kickstart')
  assert.equal(readFileSync(installed.filePath, 'utf8'), edited, 'reloading never rewrites the user plist')
})

test('start submits one request for an already spawn-scheduled job without reloading or kickstarting it', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  await installLaunchdUnit(fx.facts, deps)
  // A loaded RunAtLoad job that launchd has accepted but has not spawned yet.
  launchctl.job.loaded = true
  launchctl.job.state = 'spawn scheduled'
  delete launchctl.job.pid
  const unit = ownedUnitOf(fx, deps)
  launchctl.calls.length = 0
  await startLaunchdService(fx.facts, unit, deps)
  assert.deepEqual(launchctl.calls, [['print', `gui/${String(UID)}/${unit.label}`]],
    'a launchd-confirmed spawn request is left to the authenticated readiness wait')
})

test('start accepts a spawn-scheduled job reported right after its own bootstrap without kickstarting it', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false }, { afterBootstrap: 'spawn scheduled' })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  const unit = ownedUnitOf(fx, deps)
  launchctl.calls.length = 0
  await startLaunchdService(fx.facts, unit, deps)
  assert.deepEqual(launchctl.calls, [
    ['print', `gui/${String(UID)}/${unit.label}`],
    ['bootstrap', `gui/${String(UID)}`, installed.filePath],
    ['print', `gui/${String(UID)}/${unit.label}`],
  ], 'an accepted bootstrap must not be followed by a second destructive transition')
})

test('start accepts the same-source spawn-scheduled job that won a bootstrap race without kickstarting it', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false }, { afterBootstrap: 'spawn scheduled', bootstrapFailure: true })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  const unit = ownedUnitOf(fx, deps)
  launchctl.calls.length = 0
  await startLaunchdService(fx.facts, unit, deps)
  assert.deepEqual(launchctl.calls, [
    ['print', `gui/${String(UID)}/${unit.label}`],
    ['bootstrap', `gui/${String(UID)}`, installed.filePath],
    ['print', `gui/${String(UID)}/${unit.label}`],
  ], 'a concurrent same-source bootstrap is reused instead of being kickstarted again')
})

test('start refuses an unrecognizable loaded job state without touching the job', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const base = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: base.run })
  await installLaunchdUnit(fx.facts, deps)
  base.job.loaded = true
  base.job.state = 'not running'
  delete base.job.pid
  const unit = ownedUnitOf(fx, deps)
  // `launchctl print` answered but without the fixed state fact: the parser
  // cannot classify it, so no transition may be committed.
  const launchctl: LaunchctlRunner = async args => {
    const result = await base.run(args)
    if (args[0] === 'print' && args[1] === `gui/${String(UID)}/${unit.label}` && result.kind === 'exited') {
      return { ...result, stdout: result.stdout.replace(/\tstate = .*\n/u, '') }
    }
    return result
  }
  base.calls.length = 0
  await assert.rejects(
    startLaunchdService(fx.facts, unit, depsOf(fx, { launchctl })),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_START_FAILED',
  )
  assert.deepEqual(base.calls, [['print', `gui/${String(UID)}/${unit.label}`]], 'an unclassifiable job is never booted out or kickstarted')
})

test('start refuses a loaded job from a foreign source plist even with matching anchors', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  await installLaunchdUnit(fx.facts, deps)
  launchctl.job.loaded = true
  launchctl.job.state = 'not running'
  delete launchctl.job.pid
  launchctl.job.path = join(fx.root, 'foreign', 'other.plist')
  const unit = ownedUnitOf(fx, deps)
  launchctl.calls.length = 0
  await assert.rejects(
    startLaunchdService(fx.facts, unit, deps),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
  assert.deepEqual(launchctl.calls, [['print', `gui/${String(UID)}/${unit.label}`]], 'a foreign loaded source is never kickstarted')
})

test('start reuses a loaded job whose program was customized but whose source and anchors match', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  await installLaunchdUnit(fx.facts, deps)
  launchctl.job.loaded = true
  launchctl.job.state = 'running'
  launchctl.job.pid = 4242
  launchctl.job.program = '/opt/my-wrapper'
  launchctl.job.arguments = ['/opt/my-wrapper', '--legacy']
  const unit = ownedUnitOf(fx, deps)
  launchctl.calls.length = 0
  await startLaunchdService(fx.facts, unit, deps)
  assert.deepEqual(launchctl.calls, [['print', `gui/${String(UID)}/${unit.label}`]], 'a user-customized running job is reused, not treated as foreign')
})

test('start re-proves the plist identity after the async inspection and before bootstrap', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const base = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: base.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  const unit = ownedUnitOf(fx, deps)
  const changed = readFileSync(installed.filePath, 'utf8').replace('<string>local-host-launchd-v1</string>', '<string>someone-else</string>')
  assert.notEqual(changed, readFileSync(installed.filePath, 'utf8'))
  let changedNow = false
  const launchctl: LaunchctlRunner = async args => {
    const result = await base.run(args)
    if (args[0] === 'print' && !changedNow) {
      changedNow = true
      writeFileSync(installed.filePath, changed, { mode: 0o600 })
    }
    return result
  }
  base.calls.length = 0
  await assert.rejects(
    startLaunchdService(fx.facts, unit, depsOf(fx, { launchctl })),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
  assert.equal(base.calls.some(args => args[0] === 'bootstrap' || args[0] === 'kickstart'), false, 'a plist that lost its owner identity is never bootstrapped')
})

test('start re-proves the profile binding after the async inspection and before bootstrap', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const base = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: base.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  const unit = ownedUnitOf(fx, deps)
  const changed = readFileSync(installed.filePath, 'utf8')
    .replace(`<key>DSH_HOME</key>\n    <string>${fx.facts.dshHome}</string>`, '<key>DSH_HOME</key>\n    <string>/other-dsh-home</string>')
  assert.notEqual(changed, readFileSync(installed.filePath, 'utf8'))
  let changedNow = false
  const launchctl: LaunchctlRunner = async args => {
    const result = await base.run(args)
    if (args[0] === 'print' && !changedNow) {
      changedNow = true
      writeFileSync(installed.filePath, changed, { mode: 0o600 })
    }
    return result
  }
  base.calls.length = 0
  await assert.rejects(
    startLaunchdService(fx.facts, unit, depsOf(fx, { launchctl })),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
  assert.equal(base.calls.some(args => args[0] === 'bootstrap' || args[0] === 'kickstart'), false, 'a binding edit during the async inspection is never bootstrapped')
})

test('start uses the latest resolved plist target after an async symlink retarget', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const base = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: base.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  const targetA = join(fx.root, 'stow-a', 'profile.plist')
  const targetB = join(fx.root, 'stow-b', 'profile.plist')
  mkdirSync(dirname(targetA), { recursive: true, mode: 0o700 })
  mkdirSync(dirname(targetB), { recursive: true, mode: 0o700 })
  renameSync(installed.filePath, targetA)
  writeFileSync(targetB, `${readFileSync(targetA, 'utf8')}\n<!-- current target -->\n`, { mode: 0o600 })
  symlinkSync(targetA, installed.filePath)
  const unit = ownedUnitOf(fx, deps)
  let retargeted = false
  const launchctl: LaunchctlRunner = async args => {
    const result = await base.run(args)
    if (args[0] === 'print' && !retargeted) {
      retargeted = true
      unlinkSync(installed.filePath)
      symlinkSync(targetB, installed.filePath)
    }
    return result
  }
  base.calls.length = 0
  await startLaunchdService(fx.facts, unit, depsOf(fx, { launchctl }))
  assert.equal(lstatSync(installed.filePath).isSymbolicLink(), true)
  assert.equal(realpathSync(installed.filePath), realpathSync(targetB))
  assert.equal(base.calls.some(args => args[0] === 'bootstrap' && args[2] === installed.filePath), true)
  assert.equal(base.calls.some(args => args[0] === 'kickstart'), true)
})

test('start allows a comment-only plist edit and never rewrites the user bytes', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  const edited = `${readFileSync(installed.filePath, 'utf8')}\n<!-- user runtime comment -->\n`
  writeFileSync(installed.filePath, edited, { mode: 0o600 })
  const unit = ownedUnitOf(fx, deps)
  launchctl.calls.length = 0
  await startLaunchdService(fx.facts, unit, deps)
  assert.deepEqual(launchctl.calls, [
    ['print', `gui/${String(UID)}/${unit.label}`],
    ['bootstrap', `gui/${String(UID)}`, installed.filePath],
    ['print', `gui/${String(UID)}/${unit.label}`],
    ['kickstart', `gui/${String(UID)}/${unit.label}`],
  ])
  assert.equal(readFileSync(installed.filePath, 'utf8'), edited, 'starting never rewrites the user file')
})

test('start executes a legal RunAtLoad=true user edit through launchd instead of rejecting it', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  const canonical = readFileSync(installed.filePath, 'utf8')
  const changed = canonical.replace('<key>RunAtLoad</key>\n  <false/>', '<key>RunAtLoad</key>\n  <true/>')
  assert.notEqual(changed, canonical)
  writeFileSync(installed.filePath, changed, { mode: 0o600 })
  const unit = ownedUnitOf(fx, deps)
  launchctl.calls.length = 0
  await startLaunchdService(fx.facts, unit, deps)
  assert.deepEqual(launchctl.calls, [
    ['print', `gui/${String(UID)}/${unit.label}`],
    ['bootstrap', `gui/${String(UID)}`, installed.filePath],
    ['print', `gui/${String(UID)}/${unit.label}`],
    ['kickstart', `gui/${String(UID)}/${unit.label}`],
  ], 'the user launchd policy is executed, not silently defaulted or refused')
  assert.equal(readFileSync(installed.filePath, 'utf8'), changed, 'starting never rewrites the user plist')
})

test('start executes a user-customized ProgramArguments/cwd/log sinks through launchd', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  const canonical = readFileSync(installed.filePath, 'utf8')
  const changed = canonical
    .replace(namedEntryOf(fx), '/usr/local/bin/my-wrapper')
    .replace(`<string>${fx.facts.profileRealpath}</string>`, '<string>/Users/someone/elsewhere</string>')
    .replace(launchdLogPaths(fx.facts.scopeDir).stdout, '/Users/someone/elsewhere/out.log')
    .replace(launchdLogPaths(fx.facts.scopeDir).stderr, '/Users/someone/elsewhere/err.log')
  assert.notEqual(changed, canonical)
  writeFileSync(installed.filePath, changed, { mode: 0o600 })
  const unit = ownedUnitOf(fx, deps)
  launchctl.calls.length = 0
  await startLaunchdService(fx.facts, unit, deps)
  assert.deepEqual(launchctl.calls.filter(args => args[0] === 'bootstrap').length, 1,
    'a legal user configuration is bootstrapped rather than replaced with the default template')
  assert.equal(readFileSync(installed.filePath, 'utf8'), changed, 'the user plist bytes are preserved')
})

test('the profile-binding reader keeps harmless edits and rejects only wrong identity bindings', t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const canonical = renderLaunchdPlist({ ...fx.facts, hostEntryPath: namedEntryOf(fx) })
  assert.doesNotThrow(() => assertLaunchdProfileBinding(fx.facts, `${canonical}\n<!-- comment -->\n`))
  assert.doesNotThrow(() => assertLaunchdProfileBinding(
    fx.facts,
    canonical
      .replace('<key>RunAtLoad</key>\n  <false/>', '<key>RunAtLoad</key>\n  <true/>')
      .replace('<key>KeepAlive</key>\n  <false/>', '<key>KeepAlive</key>\n  <true/>')
      .replace(namedEntryOf(fx), '/usr/local/bin/my-wrapper')
      .replace('\n  </dict>\n</plist>', '\n  <key>WatchPaths</key>\n  <array><string>/tmp</string></array>\n  <key>ThrottleInterval</key>\n  <integer>10</integer>\n</dict>\n</plist>'),
  ), 'user-owned launchd directives are never identity requirements')
  assert.doesNotThrow(() => assertLaunchdProfileBinding(
    fx.facts,
    canonical.replace('<key>SPLIT_PROCESS_DSH_ANCHOR</key>\n    <string>', '<key>SPLIT_PROCESS_DSH_ANCHOR</key>\n    <string>/other'),
  ), 'startup DSH anchor differences must not break service binding')
  assert.doesNotThrow(() => assertLaunchdProfileBinding(
    fx.facts,
    canonical.replace(new RegExp(`    <key>SPLIT_PROCESS_DSH_ANCHOR<\\/key>\\n    <string>[^<]*<\\/string>\\n`, 'u'), ''),
  ), 'a user plist omitting SPLIT_PROCESS_DSH_ANCHOR remains bound to its profile')
  assert.throws(
    () => assertLaunchdProfileBinding(
      fx.facts,
      canonical.replace('<key>DSH_HOME</key>\n    <string>', '<key>DSH_HOME</key>\n    <string>/other'),
    ),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
  assert.throws(
    () => assertLaunchdProfileBinding(
      fx.facts,
      canonical.replace('<key>SPLIT_PROCESS_PROFILE</key>\n    <string>pi-tui', '<key>SPLIT_PROCESS_PROFILE</key>\n    <string>other'),
    ),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
})

test('owner metadata in XML comments does not make a plist owned', t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const deps = depsOf(fx)
  mkdirSync(join(fx.accountHome, 'Library', 'LaunchAgents'), { recursive: true, mode: 0o700 })
  const canonical = renderLaunchdPlist(fx.facts)
  let content = canonical
  for (const key of ['X-DshPiTuiOwner', 'X-DshPiTuiScopeId']) {
    content = content.replace(new RegExp(`  <key>${key}</key>\n  <string>[^<]*</string>\n`, 'u'), '')
  }
  content = content.replace('</dict>', '  <!-- <key>X-DshPiTuiOwner</key><string>local-host-launchd-v1</string> <key>X-DshPiTuiScopeId</key><string>claimed</string> -->\n</dict>')
  writeFileSync(plistPathOf(fx), content, { mode: 0o600 })
  assert.throws(
    () => inspectOwnedLaunchdUnit(fx.facts, deps),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
    'owner declarations inside a comment are not top-level native plist keys',
  )
})

test('stop boots out only a matched job, verifies removal and never signals twice', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  await installLaunchdUnit(fx.facts, deps)
  launchctl.job.loaded = true
  launchctl.job.state = 'running'
  launchctl.job.pid = 4242
  const unit = ownedUnitOf(fx, deps)
  launchctl.calls.length = 0
  const events: string[] = []
  const trackedLaunchctl: LaunchctlRunner = async args => {
    events.push(`launchctl:${args[0]}`)
    return await launchctl.run(args)
  }
  const observedSnapshots: LaunchdServiceObservation[] = []
  const result = await stopLaunchdService(
    fx.facts,
    unit,
    { ...deps, launchctl: trackedLaunchctl, sleep: async () => {}, now: () => 0 },
    final => {
      observedSnapshots.push(final)
      return async () => { events.push('wait-terminal') }
    },
  )
  assert.equal(result.stopped, true)
  assert.equal(observedSnapshots.length, 1)
  assert.equal(observedSnapshots[0]?.kind, 'loaded')
  assert.deepEqual(launchctl.calls, [
    ['print', `gui/${String(UID)}/${unit.label}`],
    ['bootout', `gui/${String(UID)}/${unit.label}`],
    ['print', `gui/${String(UID)}/${unit.label}`],
  ])
  assert.deepEqual(events, ['launchctl:print', 'launchctl:bootout', 'launchctl:print', 'wait-terminal'])
  launchctl.calls.length = 0
  const second = await stopLaunchdService(fx.facts, unit, deps, () => async () => {})
  assert.equal(second.stopped, false)
  assert.deepEqual(launchctl.calls, [['print', `gui/${String(UID)}/${unit.label}`]], 'an already removed job is an idempotent no-op')
})

test('stop refuses to boot out a foreign or mismatched loaded job', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  await installLaunchdUnit(fx.facts, deps)
  launchctl.job.loaded = true
  launchctl.job.state = 'running'
  launchctl.job.pid = 4242
  launchctl.job.environment = { DSH_HOME: '/other', SPLIT_PROCESS_DSH_ANCHOR: '/other', SPLIT_PROCESS_PROFILE: 'other' }
  const unit = ownedUnitOf(fx, deps)
  launchctl.calls.length = 0
  await assert.rejects(
    stopLaunchdService(fx.facts, unit, deps),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
  assert.equal(launchctl.calls.some(args => args[0] === 'bootout'), false, 'a mismatched job is never booted out')
})

test('ordinary idle reload refuses a job that becomes running during reload without an explicit capture', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const base = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: base.run })
  await installLaunchdUnit(fx.facts, deps)
  base.job.loaded = true
  base.job.state = 'not running'
  delete base.job.pid
  const unit = ownedUnitOf(fx, deps)
  let prints = 0
  const launchctl: LaunchctlRunner = async args => {
    if (args[0] === 'print' && args[1] === `gui/${String(UID)}/${unit.label}`) {
      prints += 1
      if (prints === 2) {
        base.job.state = 'running'
        base.job.pid = 5151
      }
    }
    return await base.run(args)
  }
  base.calls.length = 0
  await assert.rejects(
    startLaunchdService(fx.facts, unit, depsOf(fx, { launchctl, sleep: async () => {}, now: () => 0 })),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
  assert.equal(base.calls.some(args => args[0] === 'bootout'), false, 'ordinary idle reload must never boot out a running job')
  assert.equal(base.calls.some(args => args[0] === 'kickstart'), false, 'a refused idle reload must never kickstart')
})

test('ordinary idle reload refuses a job that enters spawn scheduled during reload without an explicit capture', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const base = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: base.run })
  await installLaunchdUnit(fx.facts, deps)
  base.job.loaded = true
  base.job.state = 'not running'
  delete base.job.pid
  const unit = ownedUnitOf(fx, deps)
  let prints = 0
  const launchctl: LaunchctlRunner = async args => {
    if (args[0] === 'print' && args[1] === `gui/${String(UID)}/${unit.label}`) {
      prints += 1
      if (prints === 2) {
        base.job.state = 'spawn scheduled'
        delete base.job.pid
      }
    }
    return await base.run(args)
  }
  base.calls.length = 0
  await assert.rejects(
    startLaunchdService(fx.facts, unit, depsOf(fx, { launchctl, sleep: async () => {}, now: () => 0 })),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
  assert.equal(base.calls.some(args => args[0] === 'bootout'), false, 'ordinary idle reload must never boot out a starting job')
  assert.equal(base.calls.some(args => args[0] === 'kickstart'), false, 'a refused idle reload must never kickstart')
})

test('stop re-proves the plist identity after the async inspection and before bootout', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const base = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: base.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  base.job.loaded = true
  base.job.state = 'running'
  base.job.pid = 4242
  const unit = ownedUnitOf(fx, deps)
  const changed = readFileSync(installed.filePath, 'utf8').replace('<string>local-host-launchd-v1</string>', '<string>someone-else</string>')
  assert.notEqual(changed, readFileSync(installed.filePath, 'utf8'))
  let changedNow = false
  const launchctl: LaunchctlRunner = async args => {
    const result = await base.run(args)
    if (args[0] === 'print' && !changedNow) {
      changedNow = true
      writeFileSync(installed.filePath, changed, { mode: 0o600 })
    }
    return result
  }
  base.calls.length = 0
  await assert.rejects(
    stopLaunchdService(fx.facts, unit, depsOf(fx, { launchctl, sleep: async () => {}, now: () => 0 }), () => async () => {}),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
  assert.equal(base.calls.some(args => args[0] === 'bootout'), false, 'a plist that lost its owner identity is never booted out')
})

test('uninstall awaits capture terminal proof before unlinking plist and keeps plist on terminal failure', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  launchctl.job.loaded = true
  launchctl.job.state = 'running'
  launchctl.job.pid = 4242
  const logs = launchdLogPaths(fx.facts.scopeDir)
  writeFileSync(logs.stdout, 'stdout retained\n', { mode: 0o600 })
  writeFileSync(logs.stderr, 'stderr retained\n', { mode: 0o600 })
  const unit = ownedUnitOf(fx, deps)
  launchctl.calls.length = 0
  let filePresentAtWaitStart = false
  const outcome = await uninstallLaunchdUnit(
    fx.facts,
    unit,
    { ...deps, sleep: async () => {}, now: () => 0 },
    () => async () => {
      filePresentAtWaitStart = existsSync(installed.filePath)
    },
  )
  assert.equal(outcome.stopped, true)
  assert.equal(filePresentAtWaitStart, true, 'plist must still exist until terminal proof finishes')
  assert.equal(existsSync(installed.filePath), false)
  assert.equal(launchctl.calls.some(args => args[0] === 'bootout'), true)
  assert.equal(readFileSync(logs.stdout, 'utf8'), 'stdout retained\n')
  assert.equal(readFileSync(logs.stderr, 'utf8'), 'stderr retained\n')

  // Terminal proof failure must keep the plist rather than unlinking an unconfirmed job.
  const installed2 = await installLaunchdUnit(fx.facts, deps)
  launchctl.job.loaded = true
  launchctl.job.state = 'running'
  launchctl.job.pid = 5252
  const unit2 = ownedUnitOf(fx, deps)
  await assert.rejects(
    uninstallLaunchdUnit(
      fx.facts,
      unit2,
      { ...deps, sleep: async () => {}, now: () => 0 },
      () => async () => {
        throw new LocalScopeError('HOST_STOP_TIMEOUT', 'the old Host process did not exit within the bounded window')
      },
    ),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_STOP_TIMEOUT',
  )
  assert.equal(existsSync(installed2.filePath), true, 'terminal verification failure must preserve the plist')
})

test('uninstall allows user runtime edits and refuses a plist whose owner identity changed', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  const unit = ownedUnitOf(fx, deps)
  const edited = readFileSync(installed.filePath, 'utf8').replace('<key>RunAtLoad</key>\n  <false/>', '<key>RunAtLoad</key>\n  <true/>')
  writeFileSync(installed.filePath, edited, { mode: 0o600 })
  const editedUnit = ownedUnitOf(fx, deps)
  await uninstallLaunchdUnit(fx.facts, editedUnit, deps, () => async () => {})
  assert.equal(existsSync(installed.filePath), false, 'a user-edited runtime directive is uninstalled normally')

  const installed2 = await installLaunchdUnit(fx.facts, deps)
  const unit2 = ownedUnitOf(fx, deps)
  writeFileSync(installed2.filePath, readFileSync(installed2.filePath, 'utf8').replace('<string>local-host-launchd-v1</string>', '<string>someone-else</string>'), { mode: 0o600 })
  await assert.rejects(
    uninstallLaunchdUnit(fx.facts, unit2, deps, () => async () => {}),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
  assert.equal(existsSync(installed2.filePath), true, 'a plist with foreign owner metadata is never removed')
})

test('uninstall re-proves the plist identity after inspection and before any bootout', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const base = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: base.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  base.job.loaded = true
  base.job.state = 'running'
  base.job.pid = 4242
  const unit = ownedUnitOf(fx, deps)
  const changed = readFileSync(installed.filePath, 'utf8').replace('<string>local-host-launchd-v1</string>', '<string>someone-else</string>')
  assert.notEqual(changed, readFileSync(installed.filePath, 'utf8'))
  let changedNow = false
  const launchctl: LaunchctlRunner = async args => {
    const result = await base.run(args)
    if (args[0] === 'print' && !changedNow) {
      changedNow = true
      writeFileSync(installed.filePath, changed, { mode: 0o600 })
    }
    return result
  }
  base.calls.length = 0
  await assert.rejects(
    uninstallLaunchdUnit(fx.facts, unit, depsOf(fx, { launchctl, sleep: async () => {}, now: () => 0 }), () => async () => {}),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
  assert.equal(base.calls.some(args => args[0] === 'bootout'), false, 'a changed plist is never booted out first')
  assert.equal(existsSync(installed.filePath), true)
  assert.equal(readFileSync(installed.filePath, 'utf8'), changed)
})

// ── the public-start wiring ────────────────────────────────────────────────

test('a public managed start uses the installed LaunchAgent instead of the detached process', async t => {
  const reason = process.platform !== 'darwin' ? 'the launchd public-start route requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  await installLaunchdUnit(fx.facts, deps)
  launchctl.calls.length = 0
  // A public cold start must dispatch the verified plist through launchd; an
  // identity-only scope is enough and it must never spawn a detached Host.
  const observation = await startManagedHostCandidate(
    {
      scope: fx.scope,
      hostEntryPath: join(fx.packageRoot, 'dist', 'local-host.mjs'),
      dshAnchor: realpathSync(fx.anchor),
      profile: 'pi-tui',
      hostStartPolicy: 'public',
    },
    { launchd: deps },
  )
  assert.equal(observation(), undefined)
  assert.deepEqual(launchctl.calls, [
    ['print', `gui/${String(UID)}/${buildLaunchdLabel(fx.scope.scopeId)}`],
    ['bootstrap', `gui/${String(UID)}`, plistPathOf(fx)],
    ['print', `gui/${String(UID)}/${buildLaunchdLabel(fx.scope.scopeId)}`],
    ['kickstart', `gui/${String(UID)}/${buildLaunchdLabel(fx.scope.scopeId)}`],
  ])
  assert.equal(existsSync(join(fx.scope.dir, 'host.log')), false, 'the managed public start must never spawn the detached Host fallback')
})

test('a public managed start with requiredNativeTarget refuses a removed LaunchAgent plist without detached fallback', async t => {
  const reason = process.platform !== 'darwin' ? 'the launchd public-start route requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  const unit = ownedUnitOf(fx, deps)
  unlinkSync(installed.filePath)
  await assert.rejects(
    () => startManagedHostCandidate(
      {
        scope: fx.scope,
        dshAnchor: realpathSync(fx.anchor),
        profile: 'pi-tui',
        hostStartPolicy: 'public',
        requiredNativeTarget: { kind: 'launchd', unit, facts: fx.facts },
      },
      { launchd: deps },
    ),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
  assert.equal(existsSync(join(fx.scope.dir, 'host.log')), false, 'removed LaunchAgent requiredNativeTarget must never fall back to detached spawn')
})

test('the public managed start reloads an edited idle LaunchAgent before starting', async t => {
  const reason = process.platform !== 'darwin' ? 'the launchd public-start route requires macOS' : false
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  const installed = await installLaunchdUnit(fx.facts, deps)
  // launchd still holds an older cached definition while the user edited the
  // on-disk plist; a public cold start must load the CURRENT user definition.
  launchctl.job.loaded = true
  launchctl.job.state = 'not running'
  delete launchctl.job.pid
  const edited = readFileSync(installed.filePath, 'utf8')
    .replace('    <key>SPLIT_PROCESS_PROFILE</key>', '    <key>PUBLIC_EDIT_FLAG</key>\n    <string>on</string>\n    <key>SPLIT_PROCESS_PROFILE</key>')
  writeFileSync(installed.filePath, edited, { mode: 0o600 })
  launchctl.calls.length = 0
  const observation = await startManagedHostCandidate(
    {
      scope: fx.scope,
      hostEntryPath: join(fx.packageRoot, 'dist', 'local-host.mjs'),
      dshAnchor: realpathSync(fx.anchor),
      profile: 'pi-tui',
      hostStartPolicy: 'public',
    },
    { launchd: deps },
  )
  assert.equal(observation(), undefined)
  assert.deepEqual(launchctl.calls, [
    ['print', `gui/${String(UID)}/${buildLaunchdLabel(fx.scope.scopeId)}`],
    ['print', `gui/${String(UID)}/${buildLaunchdLabel(fx.scope.scopeId)}`],
    ['bootout', `gui/${String(UID)}/${buildLaunchdLabel(fx.scope.scopeId)}`],
    ['print', `gui/${String(UID)}/${buildLaunchdLabel(fx.scope.scopeId)}`],
    ['bootstrap', `gui/${String(UID)}`, installed.filePath],
    ['print', `gui/${String(UID)}/${buildLaunchdLabel(fx.scope.scopeId)}`],
    ['kickstart', `gui/${String(UID)}/${buildLaunchdLabel(fx.scope.scopeId)}`],
  ])
  assert.equal(readFileSync(installed.filePath, 'utf8'), edited, 'the public route never rewrites the user plist')
})

/** Remove only this test run's verified plist/job. A loaded process is
 *  stopped only when its current PID and fixed facts match the captured
 *  child; a changed/unproven identity is preserved, never raw-signalled. */
async function cleanupNativeLaunchdTest(
  facts: LaunchdUnitFacts,
  deps: LaunchdAdapterDeps,
  expectedPid: number | undefined,
): Promise<void> {
  const inspected = inspectOwnedLaunchdUnit(facts, deps)
  if (inspected.kind === 'none') return
  const unit = inspected.unit
  const observed = await inspectLaunchdService(unit, deps)
  if (observed.kind === 'unknown') {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'native test cleanup: the launched job state is unknown; preserving it')
  }
  if (observed.kind === 'loaded') {
    if (observed.service.pid !== undefined) {
      if (expectedPid === undefined || observed.service.pid !== expectedPid || !launchdServiceMatches(facts, unit, observed.service)) {
        throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'native test cleanup: the loaded job process identity is not proven; preserving it')
      }
    } else if (observed.service.state !== 'not running') {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'native test cleanup: the job is starting without a PID; preserving it')
    }
  }
  await uninstallLaunchdUnit(
    facts,
    unit,
    deps,
    () => async () => {},
  )
}

// ── native launchd (macOS only) ────────────────────────────────────────────

/** A real GUI domain is required for the native lifecycle; otherwise the test
 *  is BLOCKED_ENV and never fabricates a PASS. */
function nativeDomainAvailable(): boolean {
  if (process.platform !== 'darwin') return false
  const outcome = spawnSync('/bin/launchctl', ['print', `gui/${String(UID)}`], { encoding: 'utf8', timeout: 10_000 })
  return outcome.status === 0
}

test('native test cleanup refuses a loaded job whose PID is not the captured child', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  await installLaunchdUnit(fx.facts, deps)
  launchctl.job.loaded = true
  launchctl.job.state = 'running'
  launchctl.job.pid = 9999
  await assert.rejects(
    cleanupNativeLaunchdTest(fx.facts, deps, 4242),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
  assert.equal(launchctl.calls.some(args => args[0] === 'bootout'), false, 'a changed PID is never booted out or raw-signalled')
  assert.equal(existsSync(plistPathOf(fx)), true, 'the plist is preserved when cleanup cannot prove the PID')
})

test('native test cleanup refuses a running job without a captured PID', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run })
  await installLaunchdUnit(fx.facts, deps)
  launchctl.job.loaded = true
  launchctl.job.state = 'running'
  launchctl.job.pid = 4242
  await assert.rejects(
    cleanupNativeLaunchdTest(fx.facts, deps, undefined),
    (error: unknown) => error instanceof LocalScopeError && error.code === 'HOST_MANAGER_UNIT_CONFLICT',
  )
  assert.equal(launchctl.calls.some(args => args[0] === 'bootout'), false)
})

test('native test cleanup bootouts the exact captured PID and removes its plist', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run, sleep: async () => {}, now: () => 0 })
  await installLaunchdUnit(fx.facts, deps)
  launchctl.job.loaded = true
  launchctl.job.state = 'running'
  launchctl.job.pid = 4242
  await cleanupNativeLaunchdTest(fx.facts, deps, 4242)
  assert.equal(launchctl.calls.some(args => args[0] === 'bootout'), true)
  assert.equal(existsSync(plistPathOf(fx)), false)
})

test('native test cleanup preserves the plist when bootout fails', async t => {
  const reason = NATIVE_PLIST_DECODER_SKIP
  if (reason) t.skip(reason)
  const fx = fixture(t)
  const launchctl = fakeLaunchctl(fx, { loaded: false })
  const deps = depsOf(fx, { launchctl: launchctl.run, sleep: async () => {}, now: () => 0 })
  await installLaunchdUnit(fx.facts, deps)
  launchctl.job.loaded = true
  launchctl.job.state = 'running'
  launchctl.job.pid = 4242
  const failing = depsOf(fx, {
    launchctl: async args => args[0] === 'bootout' ? exited(1, '', 'bootout failed') : await launchctl.run(args),
    sleep: async () => {},
    now: () => 0,
  })
  await assert.rejects(
    cleanupNativeLaunchdTest(fx.facts, failing, 4242),
    (error: unknown) => error instanceof LocalScopeError && /bootout failed/u.test(error.message),
  )
  assert.equal(existsSync(plistPathOf(fx)), true, 'a failed bootout preserves the job definition')
})

test('native launchd bootstrap/kickstart/bootout runs the real foreground entry', { timeout: 60_000 }, async t => {
  const reason = process.platform !== 'darwin' ? 'the native launchd lifecycle requires macOS' : (nativeDomainAvailable() ? false : 'BLOCKED_ENV: the user GUI launchd domain is unavailable')
  if (reason) t.skip(reason)
  const fx = fixture(t)
  fx.lifecycle.retainOnCleanupFailure()
  const marker = join(fx.root, 'native-child.marker')
  // A private "installed package" shape for the real foreground child: the
  // stable named entry must resolve to the same physical `dist/local-host.mjs`.
  const nativePackage = join(fx.root, 'native-package')
  mkdirSync(join(nativePackage, 'dist'), { recursive: true, mode: 0o700 })
  writeFileSync(join(nativePackage, 'package.json'), `${JSON.stringify({ name: '@xmoon76/dsh-pi-tui', version: '0.5.7' })}\n`)
  const child = join(nativePackage, 'dist', 'local-host.mjs')
  writeFileSync(child, [
    "import { appendFileSync } from 'node:fs'",
    `appendFileSync(${JSON.stringify(marker)}, String(process.pid) + '\\n', { mode: 0o600 })`,
    "process.stdout.write('native-child stdout\\n')",
    "process.stderr.write('native-child stderr\\n')",
    'setInterval(() => {}, 60_000)',
    '',
  ].join('\n'), { mode: 0o600 })
  // Repoint the official-profile layout at the private package for this test.
  unlinkSync(join(fx.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui'))
  symlinkSync(nativePackage, join(fx.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui'))
  const facts: LaunchdUnitFacts = { ...fx.facts, hostEntryPath: child }
  const deps = depsOf(fx)
  let cleanupPid: number | undefined
  fx.lifecycle.defer(async () => {
    // Only this test's private label and process are cleaned up. The captured
    // PID is accepted only while the loaded job still proves it; a changed or
    // unproven identity is preserved and fails the test, never raw-signalled.
    try {
      await cleanupNativeLaunchdTest(facts, deps, cleanupPid)
    } catch (error) {
      console.warn(`native launchd cleanup did not quiesce: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    }
  })
  const installed = await installLaunchdUnit(facts, deps)
  assert.equal(installed.created, true)
  const unit = ownedUnitOf(fx, deps)
  await startLaunchdService(facts, unit, deps)
  const deadline = Date.now() + 15_000
  let pid: number | undefined
  while (Date.now() < deadline) {
    if (existsSync(marker)) {
      const lines = readFileSync(marker, 'utf8').split('\n').filter(line => line !== '')
      if (lines.length > 0) { pid = Number(lines[0]); break }
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.ok(pid !== undefined && Number.isSafeInteger(pid) && pid > 0, 'the launchd job never started the foreground child')
  cleanupPid = pid
  const observed = await inspectLaunchdService(unit, deps)
  assert.equal(observed.kind, 'loaded')
  assert.equal(observed.kind === 'loaded' ? observed.service.pid : undefined, pid)
  assert.equal(launchdServiceMatches(facts, unit, (observed as { readonly kind: 'loaded'; readonly service: LaunchdLoadedService }).service), true)
  const logs = launchdLogPaths(facts.scopeDir)
  assert.equal(statSync(logs.stdout).mode & 0o777, 0o600)
  assert.equal(statSync(logs.stderr).mode & 0o777, 0o600)
  await stopLaunchdService(facts, unit, deps, () => async () => {})
  const goneDeadline = Date.now() + 10_000
  while (Date.now() < goneDeadline) {
    try { process.kill(pid as number, 0) } catch { break }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.throws(() => process.kill(pid as number, 0), 'the booted-out child process must really exit')
  assert.equal((await inspectLaunchdService(unit, deps)).kind, 'not-loaded')
  await uninstallLaunchdUnit(facts, unit, deps, () => async () => {})
  assert.equal(existsSync(installed.filePath), false)
})
