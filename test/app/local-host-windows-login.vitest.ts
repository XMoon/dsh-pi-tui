/**
 * Windows login-only Task Scheduler adapter: structural owner test.
 *
 * Every case injects the lowest native process result (system PowerShell
 * stdout/exit/timeout) and the raw COM identity JSON; the adapter's real
 * parsing, deterministic task metadata, action encoding, ownership and
 * create-only/delete-only decisions are exercised without a Windows host.
 * Real Task Scheduler behavior stays in the installed-candidate native
 * qualification, never in this unit lane.
 *
 * @module @xmoon76/dsh-pi-tui/local-host-windows-login.test
 */

import assert from 'node:assert/strict'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { inspectProfileScope, type ProfileScopeIdentity } from '../../src/app/remote-process/local-scope.ts'
import {
  buildWindowsLoginActionArgument,
  buildWindowsLoginDescription,
  buildWindowsLoginTaskName,
  createWindowsLoginTask,
  inspectWindowsLoginTask,
  runWindowsPowerShell,
  uninstallWindowsLoginTask,
  type WindowsLoginProfile,
  type WindowsLoginTaskIdentity,
  type WindowsPowerShellResult,
} from '../../src/app/remote-process/local-host-windows-login.ts'

const DSH_VERSION = '0.2.2-rc.5'
const SID = 'S-1-5-21-2700234447-2327860756-1933734059-1009'

interface Fixture {
  readonly root: string
  readonly profile: WindowsLoginProfile
  readonly scope: ProfileScopeIdentity
  readonly systemPowerShell: string
  readonly taskName: string
  readonly description: string
}

function fixture(t: TestContext): Fixture {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('ds08-winlogin-')
  const home = join(root, 'dsh-home')
  const profileDir = join(root, 'profiles', 'pi-tui')
  const anchorDir = join(root, 'dsh')
  const systemPowerShell = join(root, 'powershell.exe')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  mkdirSync(anchorDir, { recursive: true, mode: 0o700 })
  mkdirSync(join(anchorDir, 'lib'), { recursive: true, mode: 0o700 })
  writeFileSync(join(anchorDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: DSH_VERSION, bin: { dsh: 'lib/bin.js' } }))
  writeFileSync(join(anchorDir, 'lib', 'bin.js'), 'process.exit(0)\n')
  writeFileSync(systemPowerShell, 'not a real PowerShell binary\n')
  const profile: WindowsLoginProfile = {
    name: 'pi-tui',
    installAnchor: join(anchorDir, 'package.json'),
    dshVersion: DSH_VERSION,
  }
  const scope = inspectProfileScope({ dshHome: home, profileDir })
  return {
    root,
    profile,
    scope,
    systemPowerShell: realpathSync.native(systemPowerShell),
    taskName: buildWindowsLoginTaskName(scope.scopeId),
    description: buildWindowsLoginDescription(scope.scopeId),
  }
}

function identity(fx: Fixture, overrides: Partial<WindowsLoginTaskIdentity> = {}): WindowsLoginTaskIdentity {
  return {
    name: fx.taskName,
    path: `\\${fx.taskName}`,
    description: fx.description,
    principalUserId: 'dsh-win-test',
    principalSid: SID,
    state: 3,
    ...overrides,
  }
}

function exited(value: unknown): WindowsPowerShellResult {
  return { kind: 'exited', code: 0, stdout: JSON.stringify(value), stderr: '' }
}

interface Call {
  readonly executable: string
  readonly args: readonly string[]
}

function runner(outputs: readonly WindowsPowerShellResult[]): { runPowerShell: (executable: string, args: readonly string[]) => Promise<WindowsPowerShellResult>; calls: Call[] } {
  const calls: Call[] = []
  let index = 0
  return {
    calls,
    runPowerShell: async (executable, args) => {
      calls.push({ executable, args: [...args] })
      const next = outputs[index]
      index += 1
      if (next === undefined) throw new Error('unexpected PowerShell invocation')
      return next
    },
  }
}

function decodePayload(call: Call): Record<string, unknown> {
  const encoded = call.args[call.args.length - 1]
  assert.equal(typeof encoded, 'string', 'the invocation must carry an encoded command')
  const script = Buffer.from(encoded, 'base64').toString('utf16le')
  const match = /FromBase64String\('([^']+)'\)/u.exec(script)
  assert.ok(match, 'the native script must embed the base64 payload')
  return JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')) as Record<string, unknown>
}

function deps(fx: Fixture, outputs: readonly WindowsPowerShellResult[]): { runPowerShell: (executable: string, args: readonly string[]) => Promise<WindowsPowerShellResult>; calls: Call[] } {
  const fake = runner(outputs)
  return {
    calls: fake.calls,
    runPowerShell: fake.runPowerShell,
  }
}

function withDeps(fx: Fixture, fake: ReturnType<typeof deps>) {
  return {
    runPowerShell: fake.runPowerShell,
    currentSid: SID,
    nodePath: process.execPath,
    systemPowerShell: fx.systemPowerShell,
  }
}

test('the real runner distinguishes a definite spawn failure from a launched exit', async t => {
  const fx = fixture(t)
  const failed = await runWindowsPowerShell(fx.systemPowerShell, [])
  assert.equal(failed.kind, 'spawn-error', 'a regular but non-executable file must not count as a spawned process')
  const launched = await runWindowsPowerShell(process.execPath, ['-e', 'process.exit(7)'])
  assert.equal(launched.kind, 'exited')
  if (launched.kind === 'exited') assert.equal(launched.code, 7)
})

test('windows login task name and description are deterministic full-scope metadata', t => {
  const fx = fixture(t)
  assert.equal(fx.taskName, `dsh-pi-tui-login-${fx.scope.scopeId}`)
  assert.equal(fx.description, `dsh-pi-tui login-only scope=${fx.scope.scopeId}`)
})

test('windows login action carries the four facts as base64 JSON and calls daemon start once', t => {
  const fx = fixture(t)
  const data = {
    node: 'C:\\Program Files\\nodejs\\node.exe',
    cli: 'C:\\Users\\a b\\dsh\\lib\\bin.js',
    home: 'C:\\Users\\a b\\DSH home',
    profile: 'pi-tui',
  }
  const argument = buildWindowsLoginActionArgument(data)
  assert.match(argument, /-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand [A-Za-z0-9+/=]+$/u)
  const encoded = argument.slice(argument.lastIndexOf(' ') + 1)
  const script = Buffer.from(encoded, 'base64').toString('utf16le')
  assert.match(script, /\$env:DSH_HOME = \[string\]\$f\.home/u)
  assert.match(script, /& \(\[string\]\$f\.node\) \(\[string\]\$f\.cli\) --profile \(\[string\]\$f\.profile\) daemon start/u)
  assert.equal((script.match(/daemon start/gu) ?? []).length, 1)
  assert.match(script, /exit \$code/u)
  const payload = /FromBase64String\('([^']+)'\)/u.exec(script)
  assert.ok(payload)
  assert.deepEqual(JSON.parse(Buffer.from(payload[1], 'base64').toString('utf8')), data)
  assert.equal(script.includes('C:\\Program Files'), false, 'raw paths must not be spliced into executable text')
})

test('inspect classifies exact absence and rejects every other missing HRESULT', async t => {
  const fx = fixture(t)
  {
    const fake = deps(fx, [exited({ kind: 'absent', hresult: '0x80070002' })])
    const result = await inspectWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.deepEqual(result, { kind: 'absent', hresult: '0x80070002' })
    const payload = decodePayload(fake.calls[0])
    assert.equal(payload.op, 'inspect')
    assert.equal(payload.taskName, fx.taskName)
    assert.equal(payload.action, undefined)
  }
  {
    const fake = deps(fx, [exited({ kind: 'absent', hresult: '0x80070005' })])
    const result = await inspectWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.equal(result.kind, 'os-failure')
  }
})

test('inspect distinguishes owned from foreign exact task identities', async t => {
  const fx = fixture(t)
  {
    const fake = deps(fx, [exited({ kind: 'existing', identity: identity(fx) })])
    const result = await inspectWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.equal(result.kind, 'owned')
    assert.equal(result.taskName, fx.taskName)
  }
  for (const overrides of [
    { description: 'dsh-pi-tui login-only scope=other' },
    { description: fx.description.replace(/^d/u, 'D') },
    { principalSid: 'S-1-5-21-other' },
    { name: 'other-task' },
    { path: '\\other-task' },
  ]) {
    const fake = deps(fx, [exited({ kind: 'existing', identity: identity(fx, overrides) })])
    const result = await inspectWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.equal(result.kind, 'foreign', JSON.stringify(overrides))
  }
})

test('inspect refuses elevated/malformed/native-failure observations', async t => {
  const fx = fixture(t)
  {
    const fake = deps(fx, [exited({ kind: 'refused', reason: 'elevated' })])
    const result = await inspectWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.deepEqual(result, { kind: 'refused', reason: 'elevated' })
  }
  {
    const fake = deps(fx, [exited({ kind: 'existing', identity: { name: 'x' } })])
    const result = await inspectWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.equal(result.kind, 'os-failure')
  }
  {
    const fake = deps(fx, [{ kind: 'timeout' }])
    const result = await inspectWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.equal(result.kind, 'os-failure')
  }
  {
    const fake = deps(fx, [{ kind: 'exited', code: 1, stdout: '{"kind":"absent"}', stderr: '' }])
    const result = await inspectWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.equal(result.kind, 'os-failure')
  }
})

test('fresh create decodes the exact action facts and returns created', async t => {
  const fx = fixture(t)
  const fake = deps(fx, [
    exited({ kind: 'absent', hresult: '0x80070002' }),
    exited({ kind: 'created', identity: identity(fx) }),
  ])
  const inspect = await inspectWindowsLoginTask(fx.scope, withDeps(fx, fake))
  assert.equal(inspect.kind, 'absent')
  const created = await createWindowsLoginTask(fx.scope, fx.profile, withDeps(fx, fake))
  assert.equal(created.kind, 'created')
  assert.equal(fake.calls.length, 2)
  const payload = decodePayload(fake.calls[1])
  assert.equal(payload.op, 'install')
  assert.equal(payload.taskName, fx.taskName)
  assert.equal(payload.description, fx.description)
  const action = payload.action as { path: string; arguments: string; workingDirectory: string }
  assert.equal(action.path, fx.systemPowerShell)
  assert.match(action.arguments, /-EncodedCommand [A-Za-z0-9+/=]+$/u)
  const actionScript = Buffer.from(action.arguments.slice(action.arguments.lastIndexOf(' ') + 1), 'base64').toString('utf16le')
  const actionPayload = /FromBase64String\('([^']+)'\)/u.exec(actionScript)
  assert.ok(actionPayload)
  assert.deepEqual(JSON.parse(Buffer.from(actionPayload[1], 'base64').toString('utf8')), {
    node: realpathSync.native(process.execPath),
    cli: realpathSync.native(join(fx.root, 'dsh', 'lib', 'bin.js')),
    home: fx.scope.dshHome,
    profile: 'pi-tui',
  })
  assert.equal(action.workingDirectory, fx.scope.profileRealpath)
})

test('fresh create fails closed before spawning PowerShell when installed facts are invalid', async t => {
  const fx = fixture(t)
  const fake = deps(fx, [])
  const result = await createWindowsLoginTask(fx.scope, { ...fx.profile, installAnchor: join(fx.root, 'missing', 'package.json') }, withDeps(fx, fake))
  assert.equal(result.kind, 'os-failure')
  assert.equal(fake.calls.length, 0, 'invalid fresh facts must not dispatch a native process')
})

test('fresh create resolves the validated manifest bin without a hardcoded entry layout', async t => {
  const fx = fixture(t)
  writeFileSync(join(fx.root, 'outside.js'), 'process.exit(0)\n')
  writeFileSync(join(fx.root, 'dsh', 'lib', 'other.js'), 'process.exit(0)\n')
  for (const bin of ['lib/other.js', './lib/other.js']) {
    writeFileSync(fx.profile.installAnchor, JSON.stringify({ name: '@deepseek-ai/dsh', version: DSH_VERSION, bin: { dsh: bin } }))
    const fake = deps(fx, [exited({ kind: 'created', identity: identity(fx) })])
    const result = await createWindowsLoginTask(fx.scope, fx.profile, withDeps(fx, fake))
    assert.equal(result.kind, 'created', bin)
    const payload = decodePayload(fake.calls[0])
    const action = payload.action as { readonly arguments: string }
    const actionScript = Buffer.from(action.arguments.slice(action.arguments.lastIndexOf(' ') + 1), 'base64').toString('utf16le')
    const actionPayload = /FromBase64String\('([^']+)'\)/u.exec(actionScript)
    assert.ok(actionPayload)
    const data = JSON.parse(Buffer.from(actionPayload[1], 'base64').toString('utf8')) as { readonly cli: string }
    assert.equal(data.cli, realpathSync.native(join(fx.root, 'dsh', 'lib', 'other.js')))
  }
  writeFileSync(fx.profile.installAnchor, JSON.stringify({ name: '@deepseek-ai/dsh', version: DSH_VERSION, bin: { dsh: './lib/bin.js' } }))
  const fake = deps(fx, [exited({ kind: 'created', identity: identity(fx) })])
  const result = await createWindowsLoginTask(fx.scope, fx.profile, withDeps(fx, fake))
  assert.equal(result.kind, 'created', 'an equivalent lexical official bin remains accepted')

  for (const manifest of [
    { name: '@deepseek-ai/dsh', version: DSH_VERSION },
    { name: '@deepseek-ai/dsh', version: DSH_VERSION, bin: { dsh: '' } },
    { name: '@deepseek-ai/dsh', version: DSH_VERSION, bin: { dsh: 'lib/missing.js' } },
  ]) {
    writeFileSync(fx.profile.installAnchor, JSON.stringify(manifest))
    const invalid = deps(fx, [])
    const outcome = await createWindowsLoginTask(fx.scope, fx.profile, withDeps(fx, invalid))
    assert.equal(outcome.kind, 'os-failure', JSON.stringify(manifest))
    assert.equal(invalid.calls.length, 0, 'an invalid declared bin must not dispatch a native process')
  }
})

test('create reuses an owned existing task, refuses a foreign one, and never updates', async t => {
  const fx = fixture(t)
  {
    const fake = deps(fx, [exited({ kind: 'exists', identity: identity(fx) })])
    const result = await createWindowsLoginTask(fx.scope, fx.profile, withDeps(fx, fake))
    assert.equal(result.kind, 'reused')
  }
  {
    const fake = deps(fx, [exited({ kind: 'exists', identity: identity(fx, { description: 'foreign' }) })])
    const result = await createWindowsLoginTask(fx.scope, fx.profile, withDeps(fx, fake))
    assert.equal(result.kind, 'foreign')
  }
  {
    const fake = deps(fx, [exited({ kind: 'collision', hresult: '0x800700B7', identity: identity(fx) })])
    const result = await createWindowsLoginTask(fx.scope, fx.profile, withDeps(fx, fake))
    assert.equal(result.kind, 'reused')
  }
  {
    const fake = deps(fx, [exited({ kind: 'collision', hresult: '0x800700B7' })])
    const result = await createWindowsLoginTask(fx.scope, fx.profile, withDeps(fx, fake))
    assert.equal(result.kind, 'uncertain')
  }
  {
    const fake = deps(fx, [exited({ kind: 'error', phase: 'register', hresult: '0x80070005' })])
    const result = await createWindowsLoginTask(fx.scope, fx.profile, withDeps(fx, fake))
    assert.equal(result.kind, 'os-failure')
  }
  {
    const fake = deps(fx, [{ kind: 'timeout' }])
    const result = await createWindowsLoginTask(fx.scope, fx.profile, withDeps(fx, fake))
    assert.equal(result.kind, 'uncertain')
  }
  {
    const fake = deps(fx, [{ kind: 'spawn-error', error: Object.assign(new Error('missing PowerShell'), { code: 'ENOENT' }) }])
    const result = await createWindowsLoginTask(fx.scope, fx.profile, withDeps(fx, fake))
    assert.equal(result.kind, 'os-failure', 'a definite no-spawn must be an OS failure')
  }
  {
    const fake = deps(fx, [{ kind: 'runner-error', error: new Error('unknown runner failure') }])
    const result = await createWindowsLoginTask(fx.scope, fx.profile, withDeps(fx, fake))
    assert.equal(result.kind, 'uncertain', 'an unclassified runner error is not a known no-spawn')
  }
})

test('uninstall is idempotent for exact absence and deletes only an owned idle task', async t => {
  const fx = fixture(t)
  {
    const fake = deps(fx, [exited({ kind: 'absent', hresult: '0x80070002' })])
    const result = await uninstallWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.deepEqual(result, { kind: 'absent' })
    assert.equal(decodePayload(fake.calls[0]).description, fx.description)
  }
  {
    const fake = deps(fx, [exited({ kind: 'absent', hresult: '0x80070005' })])
    const result = await uninstallWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.equal(result.kind, 'os-failure', 'a non-exact absence must not be treated as an idempotent uninstall')
  }
  {
    const fake = deps(fx, [exited({ kind: 'absent' })])
    const result = await uninstallWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.equal(result.kind, 'os-failure', 'a missing absence HRESULT must not be treated as success')
  }
  {
    const fake = deps(fx, [exited({ kind: 'deleted', identity: identity(fx) })])
    const result = await uninstallWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.deepEqual(result, { kind: 'deleted' })
  }
  {
    const fake = deps(fx, [exited({ kind: 'refused', identity: identity(fx, { principalSid: 'S-1-5-21-foreign' }) })])
    const result = await uninstallWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.equal(result.kind, 'refused')
  }
  for (const state of [0, 2, 4]) {
    const fake = deps(fx, [exited({ kind: 'busy', identity: identity(fx, { state }) })])
    const result = await uninstallWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.deepEqual(result.kind, 'busy')
    if (result.kind === 'busy') assert.equal(result.state, state)
  }
})

test('uninstall distinguishes a confirmed removal, a definite delete failure and uncertainty', async t => {
  const fx = fixture(t)
  {
    const fake = deps(fx, [exited({ kind: 'delete-error', hresult: '0x80070005', after: { present: false, hresult: '0x80070002' } })])
    const result = await uninstallWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.deepEqual(result, { kind: 'deleted' })
  }
  {
    const fake = deps(fx, [exited({ kind: 'delete-error', hresult: '0x80070005', after: { present: true, identity: identity(fx) } })])
    const result = await uninstallWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.equal(result.kind, 'os-failure')
  }
  {
    const fake = deps(fx, [exited({ kind: 'delete-error', hresult: '0x80070005', after: { present: true, identity: identity(fx, { state: 4 }) } })])
    const result = await uninstallWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.equal(result.kind, 'uncertain')
  }
  {
    const fake = deps(fx, [exited({ kind: 'uncertain', phase: 'post-delete' })])
    const result = await uninstallWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.equal(result.kind, 'uncertain')
  }
  {
    const fake = deps(fx, [{ kind: 'output-overflow' }])
    const result = await uninstallWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.equal(result.kind, 'uncertain')
  }
  {
    const fake = deps(fx, [{ kind: 'spawn-error', error: Object.assign(new Error('missing PowerShell'), { code: 'ENOENT' }) }])
    const result = await uninstallWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.equal(result.kind, 'os-failure', 'a definite no-spawn must be an OS failure')
  }
  {
    const fake = deps(fx, [{ kind: 'timeout' }])
    const result = await uninstallWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.equal(result.kind, 'uncertain')
    if (result.kind === 'uncertain') assert.match(result.reason, /native Task Scheduler/u)
  }
  {
    const fake = deps(fx, [{ kind: 'runner-error', error: new Error('unknown runner failure') }])
    const result = await uninstallWindowsLoginTask(fx.scope, withDeps(fx, fake))
    assert.equal(result.kind, 'uncertain')
    if (result.kind === 'uncertain') assert.match(result.reason, /native Task Scheduler/u)
  }
})
