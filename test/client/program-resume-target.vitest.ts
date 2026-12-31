import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { encodeProgramResumeHandoff } from '../../src/client/program-resume/handoff.ts'
import { managedOverlayFilename } from '../../src/client/supervisor-overlay/index.ts'
import {
  clientProgramResumeCapability,
  clientProgramResumeWithdrawal,
  daemonProgramResumeCapability,
  programResumeTarget,
  resolveOfficialCliEntry,
  type ProgramResumeLaunchEnvironment,
  type ProgramResumeProfileContext,
} from '../../src/client/program-resume/target.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

const TOKEN = 'dummy-token-replace-me'
const PROFILE = 'custom-profile'
const SESSION = `session-${'a'.repeat(32)}`

interface Fixture {
  readonly root: string
  readonly home: string
  readonly cwd: string
  readonly installAnchor: string
  readonly entry: string
  readonly profileContext: ProgramResumeProfileContext
}

function fixture(t: TestContext): Fixture {
  const root = realpathSync(testLifecycle({ after: t.onTestFinished }).tempDir('program-resume-target-'))
  const home = join(root, 'dsh-home')
  const cwd = join(root, 'launch-cwd')
  const packageRoot = join(root, 'dsh-install')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(home, 'profiles', PROFILE), { recursive: true })
  mkdirSync(cwd, { recursive: true })
  mkdirSync(join(packageRoot, 'lib'), { recursive: true })
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh',
    version: '0.2.2-rc.5',
    bin: { dsh: 'lib/bin.js' },
  }))
  const entry = join(packageRoot, 'lib', 'bin.js')
  writeFileSync(entry, '// official CLI entry fixture\n')
  const installAnchor = join(packageRoot, 'package.json')
  return {
    root,
    home,
    cwd,
    installAnchor,
    entry,
    profileContext: {
      name: PROFILE,
      home,
      cwd,
      installAnchor,
      overlayPaths: [],
      telemetryDisabledEnv: undefined,
    },
  }
}

function launchFrom(entries: Readonly<Record<string, { readonly value: string; readonly source: 'process' | 'project-env' | 'user-env' }>>): ProgramResumeLaunchEnvironment {
  return {
    getFrom(name, sources) {
      const entry = entries[name]
      if (entry === undefined) return undefined
      return sources.includes(entry.source) ? { value: entry.value, source: entry.source } : undefined
    },
  }
}

function daemonInput(f: Fixture, launch: ProgramResumeLaunchEnvironment, overrides: Partial<Parameters<typeof daemonProgramResumeCapability>[0]> = {}) {
  return {
    profileContext: f.profileContext,
    launch,
    presetId: undefined,
    env: {},
    execArgv: [],
    argv: ['/node', f.entry],
    execPath: process.execPath,
    stdinIsTTY: true,
    stdoutIsTTY: true,
    platform: 'linux' as NodeJS.Platform,
    ...overrides,
  }
}

test('an official manifest cannot point its bin outside the installation root', t => {
  const f = fixture(t)
  const outside = join(f.root, 'outside.js')
  writeFileSync(outside, '// not the official entry\n')
  writeFileSync(f.installAnchor, JSON.stringify({
    name: '@deepseek-ai/dsh',
    version: '0.2.2-rc.5',
    bin: { dsh: '../outside.js' },
  }))
  assert.equal(resolveOfficialCliEntry(f.installAnchor), undefined)
  writeFileSync(f.installAnchor, JSON.stringify({
    name: '@deepseek-ai/dsh',
    version: '0.2.2-rc.5',
    bin: { dsh: outside },
  }))
  assert.equal(resolveOfficialCliEntry(f.installAnchor), undefined)
})

test('a leading-dash or control-bearing Profile is never placed into argv', t => {
  const f = fixture(t)
  const inherited = launchFrom({ OSC7577_TOKEN: { value: TOKEN, source: 'process' } })
  for (const name of ['-danger', 'bad\nname', '']) {
    assert.equal(daemonProgramResumeCapability(daemonInput(f, inherited, {
      profileContext: { ...f.profileContext, name },
    })), undefined, name)
  }
})

test('the inherited capability builds the exact daemon target', t => {
  const f = fixture(t)
  const input = daemonInput(f, launchFrom({
    OSC7577_TOKEN: { value: TOKEN, source: 'process' },
  }))
  const capability = daemonProgramResumeCapability(input)
  assert.ok(capability)
  assert.deepEqual(capability, {
    token: TOKEN,
    facts: {
      version: 1, ownerPid: process.pid, home: f.home,
      profile: PROFILE, backend: 'daemon', cwd: f.cwd,
      nodePath: process.execPath, cliPath: f.entry,
    },
  })
  assert.deepEqual(programResumeTarget(capability, SESSION), {
    token: TOKEN,
    ownerPid: process.pid,
    cwd: f.cwd,
    argv: [
      '/usr/bin/env', `DSH_HOME=${f.home}`, 'DSH_PI_TUI_BACKEND=daemon',
      process.execPath, f.entry, '--profile', PROFILE, '--session', SESSION,
    ],
  })
  assert.equal(programResumeTarget(capability, 'short-id'), undefined)
  assert.equal(programResumeTarget(capability, undefined), undefined)
})

test('a project/user .env token never grants the capability', t => {
  const f = fixture(t)
  assert.equal(daemonProgramResumeCapability(daemonInput(f, launchFrom({
    OSC7577_TOKEN: { value: TOKEN, source: 'project-env' },
  }))), undefined)
  assert.equal(daemonProgramResumeCapability(daemonInput(f, launchFrom({
    OSC7577_TOKEN: { value: TOKEN, source: 'user-env' },
  }))), undefined)
})

test('an environment preset disables the daemon capability', t => {
  const f = fixture(t)
  const inherited = launchFrom({ OSC7577_TOKEN: { value: TOKEN, source: 'process' } })
  const input = daemonInput(f, inherited, { env: { DSH_PI_TUI_PRESET: ' standard ' } })
  assert.equal(daemonProgramResumeCapability(input), undefined)
  // The official launch fallback treats whitespace as absent.
  assert.ok(daemonProgramResumeCapability(daemonInput(f, inherited, { env: { DSH_PI_TUI_PRESET: '   ' } })))
})

test('launch forms the command cannot express fail closed', t => {
  const f = fixture(t)
  const inherited = launchFrom({ OSC7577_TOKEN: { value: TOKEN, source: 'process' } })
  assert.equal(daemonProgramResumeCapability(daemonInput(f, inherited, { presetId: 'standard' })), undefined)
  assert.equal(daemonProgramResumeCapability(daemonInput(f, inherited, {
    profileContext: { ...f.profileContext, overlayPaths: [join(f.root, 'user.patch.yml')] },
  })), undefined)
  assert.equal(daemonProgramResumeCapability(daemonInput(f, inherited, {
    profileContext: { ...f.profileContext, telemetryDisabledEnv: '1' },
  })), undefined)
  assert.equal(daemonProgramResumeCapability(daemonInput(f, inherited, { execArgv: ['--require', 'x'] })), undefined)
  assert.equal(daemonProgramResumeCapability(daemonInput(f, inherited, { env: { NODE_OPTIONS: '--require x' } })), undefined)
  assert.equal(daemonProgramResumeCapability(daemonInput(f, inherited, { env: { TMUX: '/tmp/tmux' } })), undefined)
  assert.equal(daemonProgramResumeCapability(daemonInput(f, inherited, { env: { STY: 'x' } })), undefined)
  assert.equal(daemonProgramResumeCapability(daemonInput(f, inherited, { env: { ZELLIJ: 'x' } })), undefined)
  assert.equal(daemonProgramResumeCapability(daemonInput(f, inherited, { stdinIsTTY: false })), undefined)
  assert.equal(daemonProgramResumeCapability(daemonInput(f, inherited, { stdoutIsTTY: false })), undefined)
  assert.equal(daemonProgramResumeCapability(daemonInput(f, inherited, { platform: 'win32' })), undefined)
})

test('an SSH marker in the inherited layer disables the capability', t => {
  const f = fixture(t)
  assert.equal(daemonProgramResumeCapability(daemonInput(f, launchFrom({
    OSC7577_TOKEN: { value: TOKEN, source: 'process' },
    SSH_CONNECTION: { value: '1.2.3.4 1 5.6.7.8 2', source: 'process' },
  }))), undefined)
  assert.equal(daemonProgramResumeCapability(daemonInput(f, launchFrom({
    OSC7577_TOKEN: { value: TOKEN, source: 'process' },
    SSH_TTY: { value: '/dev/pts/1', source: 'process' },
  }))), undefined)
})

test('the daemon handoff validates the official scope, owner, v1 facts and env preset', t => {
  const f = fixture(t)
  const facts = {
    version: 1 as const,
    ownerPid: 4242,
    home: f.home,
    profile: PROFILE,
    backend: 'daemon' as const,
    cwd: f.cwd,
    nodePath: process.execPath,
    cliPath: f.entry,
  }
  const handoff = encodeProgramResumeHandoff(facts)
  const base = {
    token: TOKEN,
    handoff,
    expectedHome: f.home,
    expectedProfile: PROFILE,
    isReexec: false,
    parentPid: 4242,
    env: {},
    execArgv: [],
    stdinIsTTY: true,
    stdoutIsTTY: true,
    platform: 'linux' as NodeJS.Platform,
  }
  const capability = clientProgramResumeCapability(base)
  assert.ok(capability)
  assert.equal(capability.facts.backend, 'daemon')
  assert.equal(capability.facts.ownerPid, 4242)
  assert.equal(clientProgramResumeCapability({ ...base, parentPid: 9999 }), undefined)
  assert.equal(clientProgramResumeCapability({ ...base, expectedProfile: 'other' }), undefined)
  assert.equal(clientProgramResumeCapability({ ...base, expectedHome: join(f.root, 'other') }), undefined)
  assert.equal(clientProgramResumeCapability({ ...base, token: 'short' }), undefined)
  assert.equal(clientProgramResumeCapability({ ...base, handoff: '{}' }), undefined)
  assert.equal(clientProgramResumeCapability({ ...base, env: { TMUX: 'x' } }), undefined)
  assert.equal(clientProgramResumeCapability({ ...base, stdinIsTTY: false }), undefined)
  const envPreset = { ...base, env: { DSH_PI_TUI_PRESET: ' standard ' } }
  assert.equal(clientProgramResumeCapability(envPreset), undefined)
  assert.equal(clientProgramResumeCapability({ ...envPreset, isReexec: true, parentPid: 9999 }), undefined)
  const reexecEnvPreset = { ...envPreset, isReexec: true, parentPid: 9999 }
  assert.deepEqual(clientProgramResumeWithdrawal(reexecEnvPreset), { token: TOKEN, ownerPid: 4242 })
  assert.equal(clientProgramResumeWithdrawal(envPreset), undefined, 'fresh initial launch never withdraws another record')
  assert.equal(clientProgramResumeWithdrawal({ ...reexecEnvPreset, handoff: '{}' }), undefined)
  assert.equal(clientProgramResumeWithdrawal({ ...reexecEnvPreset, expectedProfile: 'other' }), undefined)
  assert.equal(clientProgramResumeWithdrawal({
    ...reexecEnvPreset,
    env: { DSH_PI_TUI_PRESET: '   ' },
  }), undefined)
  assert.equal(clientProgramResumeWithdrawal({ ...base, isReexec: true, parentPid: 9999 }), undefined)
  // The official launch fallback treats whitespace as absent on both paths.
  assert.ok(clientProgramResumeCapability({ ...base, env: { DSH_PI_TUI_PRESET: '   ' } }))
  assert.ok(clientProgramResumeCapability({
    ...base,
    isReexec: true,
    parentPid: 9999,
    env: { DSH_PI_TUI_PRESET: '   ' },
  }))
  // The existing expected-instance reexec is the only case whose parent is the
  // waiting old Client, not the stable supervisor.
  assert.ok(clientProgramResumeCapability({ ...base, isReexec: true, parentPid: 9999 }))
})

function managedOverlayFile(f: Fixture): { readonly path: string; readonly content: string } {
  const root = realpathSync(f.root)
  const dir = join(root, 'dsh-pi-ctl', 'startup-overlays', 'v1')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const content = '[{"id":"a","name":"b","disabled":true}]\n'
  const path = join(dir, managedOverlayFilename(content))
  writeFileSync(path, content)
  chmodSync(path, 0o600)
  return { path, content }
}

test('one verified managed overlay yields a v2 daemon capability and the exact 11-element target argv', t => {
  const f = fixture(t)
  const managed = managedOverlayFile(f)
  const inherited = launchFrom({ OSC7577_TOKEN: { value: TOKEN, source: 'process' } })
  const profileDir = join(f.home, 'profiles', PROFILE)
  const verifyCalls: Array<Record<string, unknown>> = []
  const capability = daemonProgramResumeCapability(daemonInput(f, inherited, {
    profileContext: { ...f.profileContext, dir: profileDir, overlayPaths: [managed.path] },
    pituiPackageRoot: '/pitui/root',
    verifyManagedOverlay: input => {
      verifyCalls.push({ ...input })
      return { ok: true, path: managed.path }
    },
  }))
  assert.ok(capability)
  assert.equal(verifyCalls.length, 1)
  assert.deepEqual(verifyCalls[0], {
    overlayPath: managed.path,
    installAnchor: f.installAnchor,
    dshHome: f.home,
    profileName: PROFILE,
    profileDir,
    pituiPackageRoot: '/pitui/root',
    platform: 'linux',
  })
  assert.deepEqual(capability, {
    token: TOKEN,
    facts: {
      version: 2,
      ownerPid: process.pid,
      home: f.home,
      profile: PROFILE,
      backend: 'daemon',
      cwd: f.cwd,
      nodePath: process.execPath,
      cliPath: f.entry,
      managedOverlayPath: managed.path,
    },
  })
  assert.deepEqual(programResumeTarget(capability, SESSION), {
    token: TOKEN,
    ownerPid: process.pid,
    cwd: f.cwd,
    argv: [
      '/usr/bin/env',
      `DSH_HOME=${f.home}`,
      'DSH_PI_TUI_BACKEND=daemon',
      process.execPath,
      f.entry,
      '--profile',
      PROFILE,
      '--patch',
      managed.path,
      '--session',
      SESSION,
    ],
  })
  assert.equal(programResumeTarget(capability, 'short-id'), undefined)
})

test('multiple overlays, user overlays and rejected managed overlays fail closed with the managed-only callback', t => {
  const f = fixture(t)
  const managed = managedOverlayFile(f)
  const profileDir = join(f.home, 'profiles', PROFILE)
  const inherited = launchFrom({ OSC7577_TOKEN: { value: TOKEN, source: 'process' } })
  const profileContext = { ...f.profileContext, dir: profileDir }
  let verifyCalls = 0
  const rejectedReasons: string[] = []
  const verifyOk = () => {
    verifyCalls += 1
    return { ok: true as const, path: managed.path }
  }
  assert.equal(daemonProgramResumeCapability(daemonInput(f, inherited, {
    profileContext: { ...profileContext, overlayPaths: [managed.path, join(f.root, 'user.patch.yml')] },
    pituiPackageRoot: '/pitui/root',
    verifyManagedOverlay: verifyOk,
    onManagedOverlayRejected: reason => { rejectedReasons.push(reason) },
  })), undefined)
  assert.equal(verifyCalls, 0, 'two overlays are rejected before any graph verification')

  const userRejected = daemonProgramResumeCapability(daemonInput(f, inherited, {
    profileContext: { ...profileContext, overlayPaths: [join(f.root, 'user.patch.yml')] },
    pituiPackageRoot: '/pitui/root',
    verifyManagedOverlay: () => ({ ok: false, looksManaged: false, reason: 'not-managed-namespace' }),
    onManagedOverlayRejected: reason => { rejectedReasons.push(reason) },
  }))
  assert.equal(userRejected, undefined)
  assert.equal(rejectedReasons.length, 0, 'an ordinary user overlay stays silently rejected')

  const managedRejected = daemonProgramResumeCapability(daemonInput(f, inherited, {
    profileContext: { ...profileContext, overlayPaths: [managed.path] },
    pituiPackageRoot: '/pitui/root',
    verifyManagedOverlay: () => ({ ok: false, looksManaged: true, reason: 'projection-mismatch' }),
    onManagedOverlayRejected: reason => { rejectedReasons.push(reason) },
  }))
  assert.equal(managedRejected, undefined)
  assert.deepEqual(rejectedReasons, ['projection-mismatch'], 'a managed-shaped failure reports exactly one reason')

  let noTokenVerifyCalls = 0
  const noToken = daemonProgramResumeCapability(daemonInput(f, launchFrom({}), {
    profileContext: { ...profileContext, overlayPaths: [managed.path] },
    pituiPackageRoot: '/pitui/root',
    verifyManagedOverlay: () => {
      noTokenVerifyCalls += 1
      return { ok: true, path: managed.path }
    },
  }))
  assert.equal(noToken, undefined)
  assert.equal(noTokenVerifyCalls, 0, 'without a process-layer token no managed graph verification runs')

  assert.equal(daemonProgramResumeCapability(daemonInput(f, inherited, {
    profileContext: { ...profileContext, overlayPaths: [managed.path] },
    verifyManagedOverlay: verifyOk,
  })), undefined, 'a missing pitui package root fails closed')
  assert.equal(daemonProgramResumeCapability(daemonInput(f, inherited, {
    profileContext: { ...profileContext, overlayPaths: [managed.path] },
    pituiPackageRoot: '/pitui/root',
    verifyManagedOverlay: verifyOk,
    presetId: 'standard',
  })), undefined, 'existing preset guards still reject before verification')
  let badTokenVerifyCalls = 0
  assert.equal(daemonProgramResumeCapability(daemonInput(f, launchFrom({
    OSC7577_TOKEN: { value: 'short', source: 'process' },
  }), {
    profileContext: { ...profileContext, overlayPaths: [managed.path] },
    pituiPackageRoot: '/pitui/root',
    verifyManagedOverlay: () => {
      badTokenVerifyCalls += 1
      return { ok: true, path: managed.path }
    },
  })), undefined, 'remaining existing guards reject before verification')
  assert.equal(badTokenVerifyCalls, 0)
})

test('the v2 Client channel validates only the managed overlay path boundary without reading content', t => {
  const f = fixture(t)
  const managed = managedOverlayFile(f)
  const facts = {
    version: 2 as const,
    ownerPid: 4242,
    home: f.home,
    profile: PROFILE,
    backend: 'daemon' as const,
    cwd: f.cwd,
    nodePath: process.execPath,
    cliPath: f.entry,
    managedOverlayPath: managed.path,
  }
  const handoff = encodeProgramResumeHandoff(facts)
  assert.equal(Object.keys(JSON.parse(handoff)).length, 9)
  const base = {
    token: TOKEN,
    handoff,
    handoffVersion: 2 as const,
    expectedHome: f.home,
    expectedProfile: PROFILE,
    isReexec: false,
    parentPid: 4242,
    env: {},
    execArgv: [],
    stdinIsTTY: true,
    stdoutIsTTY: true,
    platform: 'linux' as NodeJS.Platform,
  }
  const capability = clientProgramResumeCapability(base)
  assert.ok(capability)
  assert.equal(capability.facts.version, 2)
  if (capability.facts.version === 2) {
    assert.equal(capability.facts.managedOverlayPath, managed.path)
  }
  assert.deepEqual(programResumeTarget(capability, SESSION)?.argv, [
    '/usr/bin/env', `DSH_HOME=${realpathSync(f.home)}`, 'DSH_PI_TUI_BACKEND=daemon',
    process.execPath, f.entry, '--profile', PROFILE, '--patch', managed.path, '--session', SESSION,
  ])
  const reexecPreset = { ...base, env: { DSH_PI_TUI_PRESET: ' standard ' }, isReexec: true, parentPid: 9999 }
  assert.equal(clientProgramResumeCapability(reexecPreset), undefined)
  assert.deepEqual(clientProgramResumeWithdrawal(reexecPreset), { token: TOKEN, ownerPid: 4242 })

  assert.equal(clientProgramResumeCapability({ ...base, handoffVersion: 1 }), undefined, 'v2 JSON on the v1 channel is rejected')
  const v1Facts = {
    version: 1 as const,
    ownerPid: 4242,
    home: f.home,
    profile: PROFILE,
    backend: 'daemon' as const,
    cwd: f.cwd,
    nodePath: process.execPath,
    cliPath: f.entry,
  }
  assert.equal(clientProgramResumeCapability({
    ...base,
    handoff: encodeProgramResumeHandoff(v1Facts),
    handoffVersion: 2,
  }), undefined, 'v1 JSON on the v2 channel is rejected')

  writeFileSync(managed.path, '[{"id":"tampered","name":"b","disabled":true}]\n')
  assert.ok(clientProgramResumeCapability(base), 'the Client trusts the Supervisor projection and never re-reads content')
  chmodSync(managed.path, 0o000)
  assert.ok(clientProgramResumeCapability(base), 'the path check never opens or reads the file')
  chmodSync(managed.path, 0o644)
  assert.equal(clientProgramResumeCapability(base), undefined, 'group/other-readable permissions are rejected')
  chmodSync(managed.path, 0o600)

  const ctlDir = join(realpathSync(f.root), 'dsh-pi-ctl')
  chmodSync(ctlDir, 0o755)
  assert.ok(clientProgramResumeCapability(base), 'ctlDir 0755 is allowed')
  chmodSync(ctlDir, 0o775)
  assert.equal(clientProgramResumeCapability(base), undefined, 'ctlDir 0775 is rejected')
  chmodSync(ctlDir, 0o700)

  const outside = join(realpathSync(f.root), 'managed-outside.json')
  renameSync(managed.path, outside)
  symlinkSync(outside, managed.path)
  assert.equal(clientProgramResumeCapability(base), undefined, 'a symlinked managed file is rejected')
  rmSync(managed.path)
  renameSync(outside, managed.path)
  assert.ok(clientProgramResumeCapability(base), 'the restored regular file verifies again')

  assert.equal(clientProgramResumeCapability({
    ...base,
    handoff: encodeProgramResumeHandoff({
      ...facts,
      managedOverlayPath: join(realpathSync(f.root), 'outside.json'),
    }),
  }), undefined, 'a path outside the managed namespace is rejected')
  assert.equal(clientProgramResumeCapability({
    ...base,
    handoff: encodeProgramResumeHandoff({
      ...facts,
      managedOverlayPath: join(realpathSync(f.root), 'dsh-pi-ctl', 'startup-overlays', 'v1', 'file.json'),
    }),
  }), undefined, 'a non-managed filename inside the namespace is rejected')
  assert.equal(clientProgramResumeCapability({
    ...base,
    handoff: encodeProgramResumeHandoff({
      ...facts,
      managedOverlayPath: 'dsh-pi-ctl/startup-overlays/v1/overlay-0123456789abcdef.json',
    }),
  }), undefined, 'a relative managed-shaped path is rejected')
})
