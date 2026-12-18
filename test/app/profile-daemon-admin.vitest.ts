/**
 * Client-local daemon administration: bind the Profile and pass its exact
 * scope to the existing control plane. The stop test observes the real
 * controller's scoped record read, not a mocked admin callback.
 * @module @xmoon76/dsh-pi-tui/profile-daemon-admin.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createProfileDaemonAdmin } from '../../src/app/remote-process/local-profile-daemon-admin.ts'
import type { DaemonControlDeps, DaemonControlProfile } from '../../src/app/remote-process/local-daemon-control.ts'
import { inspectInstalledProfileScope, darwinHostProfileSeatDir } from '../../src/app/remote-process/local-scope.ts'
import { buildUnitName, type SystemctlResult } from '../../src/app/remote-process/local-host-manager.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

function mkProfile(life: ReturnType<typeof testLifecycle>, name: string): DaemonControlProfile {
  const root = life.tempDir(`m62c-sink-${name}-`)
  const packageRoot = join(root, 'packages', 'bundle')
  const dir = join(root, `profiles/${name}`)
  mkdirSync(packageRoot, { recursive: true })
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@xmoon76/dsh-pi-tui', version: '0.5.7' }))
  return {
    name,
    dir,
    home: root,
    installAnchor: join(root, 'anchor', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    packageRoot,
    dshVersion: '0.2.2-rc.5',
  }
}

test('two local admin ports stop only their own bound Profile scopes', async t => {
  // Source→sink proof: the SAME `runDaemonControl` the CLI uses is reached by
  // the production seam, and the scope identity it consumes comes from the
  // bound Profile. Two distinct bound profiles produce two distinct scope
  // identities — if the seam bound the WRONG profile the two would coincide
  // and this test fails. `readRecord` observes the REAL scope the control
  // plane derived, not the port's own declaration.
  const life = testLifecycle({ after: t.onTestFinished })
  const accountHome = life.tempDir('m62c-acct-')
  const observed: Array<{ name: string; profileRealpath: string; scopeId: string }> = []
  // The admin seat is platform-owned: Darwin binds a file seat under the
  // account home (the directory is pre-created so the bind reaches the
  // record read), Linux binds an abstract-socket seat (no directory). Both
  // then reach the SAME profile-scoped record read.
  const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
  // Each PORT gets its OWN sink-observation slice: the assertion ties a port's
  // sink calls to the profile THAT PORT DISPLAYS, so swapping the injected run
  // (portA → run(profileB)) is caught instead of silently passing.
  const mkDeps = (sink: typeof observed): DaemonControlDeps => ({
    platform,
    ...(platform === 'darwin' ? { darwinAccountHome: accountHome } : {}),
    readRecord: (scope) => {
      sink.push({ name: '', profileRealpath: scope.profileRealpath, scopeId: scope.scopeId })
      return undefined
    },
    inspectProcess: () => 'dead',
  })
  const profileA = mkProfile(life, 'profile-a')
  const profileB = mkProfile(life, 'profile-b')
  // The OFFICIAL scope identity each bound Profile must reach the sink with.
  const expectedScope = (profile: DaemonControlProfile) => inspectInstalledProfileScope({
    dshHome: profile.home,
    profileDir: profile.dir,
    packageRoot: profile.packageRoot,
    dshVersion: profile.dshVersion,
  })
  const expectedA = expectedScope(profileA)
  const expectedB = expectedScope(profileB)
  assert.notEqual(expectedA.scopeId, expectedB.scopeId, 'the two official identities are distinct')
  if (platform === 'darwin') {
    for (const scope of [expectedA, expectedB]) {
      mkdirSync(darwinHostProfileSeatDir(scope.scopeId, accountHome), { recursive: true })
    }
  }
  // Run through the PRODUCTION PORT: the port binds the displayed Profile to
  // its admin sink. Each port's run uses its OWN displayed profile.
  const sinkA: typeof observed = []
  const sinkB: typeof observed = []
  const adminA = createProfileDaemonAdmin(profileA, mkDeps(sinkA))
  const adminB = createProfileDaemonAdmin(profileB, mkDeps(sinkB))
  await adminA.run({ verb: 'stop' })
  await adminB.run({ verb: 'stop' })
  // The port displays its bound Profile's name; the composition must hand the
  // SAME identity to the sink. Each port's sink slice is asserted against ITS
  // OWN bound profile, so a swapped injected run (adminA → profileB) produces
  // the other scope and fails.
  assert.equal(adminA.profile, profileA.name, 'adminA displays its bound profile')
  assert.equal(adminB.profile, profileB.name, 'adminB displays its bound profile')
  assert.ok(sinkA.length > 0, 'adminA reached the control plane')
  assert.ok(sinkB.length > 0, 'adminB reached the control plane')
  for (const entry of sinkA) {
    assert.equal(entry.scopeId, expectedA.scopeId, 'adminA reached the sink with its bound profile identity')
    assert.equal(entry.profileRealpath, expectedA.profileRealpath, 'adminA read its bound profile directory')
  }
  for (const entry of sinkB) {
    assert.equal(entry.scopeId, expectedB.scopeId, 'adminB reached the sink with its bound profile identity')
    assert.equal(entry.profileRealpath, expectedB.profileRealpath, 'adminB read its bound profile directory')
  }
})

test('status, disable and uninstall reach only each port\'s bound Profile scope', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const accountHome = life.tempDir('m62c-acct-')
  const unitDir = life.tempDir('m62c-units-')
  const profileA = mkProfile(life, 'profile-a')
  const profileB = mkProfile(life, 'profile-b')
  const expectedScope = (profile: DaemonControlProfile) => inspectInstalledProfileScope({
    dshHome: profile.home,
    profileDir: profile.dir,
    packageRoot: profile.packageRoot,
    dshVersion: profile.dshVersion,
  })
  const expectedA = expectedScope(profileA)
  const expectedB = expectedScope(profileB)
  if (process.platform === 'darwin') {
    for (const scope of [expectedA, expectedB]) {
      mkdirSync(darwinHostProfileSeatDir(scope.scopeId, accountHome), { recursive: true })
    }
  }
  const unitA = buildUnitName(profileA.name, expectedA.scopeId)
  const unitB = buildUnitName(profileB.name, expectedB.scopeId)
  writeFileSync(join(unitDir, unitA), [
    '[Unit]',
    'X-DshPiTuiOwner=local-host-manager-v1',
    `X-DshPiTuiScopeId=${expectedA.scopeId}`,
    '',
  ].join('\n'))
  const observedA: Array<{ profileRealpath: string; scopeId: string }> = []
  const observedB: Array<{ profileRealpath: string; scopeId: string }> = []
  const systemctlCalls: string[][] = []
  const systemctl = async (args: readonly string[]): Promise<SystemctlResult> => {
    systemctlCalls.push([...args])
    if (args.includes('show')) {
      const unitName = args.at(-1)!
      return {
        kind: 'exited',
        code: 0,
        stdout: [
          'LoadState=loaded',
          'ActiveState=inactive',
          `FragmentPath=${join(unitDir, unitName)}`,
          'MainPID=0',
          'UnitFileState=disabled',
          '',
        ].join('\n'),
        stderr: '',
      }
    }
    return { kind: 'exited', code: 0, stdout: '', stderr: '' }
  }
  const deps = (sink: typeof observedA): DaemonControlDeps => ({
    platform: 'linux',
    unitDir,
    ...(process.platform === 'darwin' ? { darwinAccountHome: accountHome } : {}),
    systemctl,
    readRecord: (scope) => {
      sink.push({ profileRealpath: scope.profileRealpath, scopeId: scope.scopeId })
      return undefined
    },
    inspectProcess: () => 'dead',
  })
  const adminA = createProfileDaemonAdmin(profileA, deps(observedA))
  const adminB = createProfileDaemonAdmin(profileB, deps(observedB))

  const statusA = await adminA.run({ verb: 'status' })
  const statusB = await adminB.run({ verb: 'status' })
  assert.equal(statusA.code, 0)
  assert.equal(statusB.code, 0)
  assert.match(statusA.stdout, /^profile=profile-a$/mu)
  assert.match(statusB.stdout, /^profile=profile-b$/mu)

  const disableA = await adminA.run({ verb: 'disable' })
  assert.equal(disableA.code, 0, disableA.stderr)
  assert.match(disableA.stdout, new RegExp(`^unit=${unitA}$`, 'mu'))
  assert.ok(systemctlCalls.some(args => args.includes('disable') && args.includes(unitA)))
  const disableB = await adminB.run({ verb: 'disable' })
  assert.equal(disableB.code, 3)
  assert.match(disableB.stderr, /SERVICE_NOT_INSTALLED/u)
  assert.ok(!systemctlCalls.some(args => args.includes('disable') && args.includes(unitB)))

  const uninstallB = await adminB.run({ verb: 'uninstall' })
  assert.equal(uninstallB.code, 0, uninstallB.stderr)
  assert.match(uninstallB.stdout, /^profile=profile-b$/mu)
  assert.equal(existsSync(join(unitDir, unitA)), true, 'profile-b uninstall leaves profile-a unit intact')
  const uninstallA = await adminA.run({ verb: 'uninstall' })
  assert.equal(uninstallA.code, 0, uninstallA.stderr)
  assert.match(uninstallA.stdout, /^profile=profile-a$/mu)
  assert.equal(existsSync(join(unitDir, unitA)), false)
  assert.match(uninstallA.stdout, /^unit=none$/mu)

  assert.equal(observedA.length, 2)
  assert.equal(observedB.length, 1)
  assert.ok(observedA.every(entry => entry.scopeId === expectedA.scopeId && entry.profileRealpath === expectedA.profileRealpath))
  assert.ok(observedB.every(entry => entry.scopeId === expectedB.scopeId && entry.profileRealpath === expectedB.profileRealpath))
})
