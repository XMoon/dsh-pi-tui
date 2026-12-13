/**
 * Client-local daemon administration: resolve the installed Profile and pass
 * its exact scope to the existing control plane. The stop test observes the
 * real controller's scoped record read, not a mocked admin callback.
 * @module @xmoon76/dsh-pi-tui/profile-daemon-admin.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createProfileDaemonAdmin,
  resolveDirectDaemonAdminProfile,
} from '../../src/app/remote-process/local-profile-daemon-admin.ts'
import type { DaemonControlDeps, DaemonControlProfile } from '../../src/app/remote-process/local-daemon-control.ts'
import { inspectInstalledProfileScope, darwinHostProfileSeatDir } from '../../src/app/remote-process/local-scope.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

test('two local admin ports stop only their own bound Profile scopes', async t => {
  // Source→sink proof: the SAME `runDaemonControl` the CLI uses is reached by
  // the production seam, and the scope identity it consumes comes from the
  // bound Profile. Two distinct bound profiles produce two distinct scope
  // identities — if the seam bound the WRONG profile the two would coincide
  // and this test fails. `readRecord` observes the REAL scope the control
  // plane derived, not the port's own declaration.
  const life = testLifecycle({ after: t.onTestFinished })
  const accountHome = life.tempDir('m62c-acct-')
  const mkProfile = (name: string): DaemonControlProfile => {
    // Build a real installed-profile layout and resolve the identity through
    // the SAME Direct composition resolver the production admin port uses
    // (`resolveDirectDaemonAdminProfile`), so the profile under test is the
    // official one, not a hand-made object.
    const root = life.tempDir(`m62c-sink-${name}-`)
    const packageRoot = join(root, 'packages', 'bundle')
    const dir = join(root, `profiles/${name}`)
    mkdirSync(join(packageRoot, 'dist'), { recursive: true })
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@xmoon76/dsh-pi-tui', version: '0.5.7' }))
    writeFileSync(join(packageRoot, 'dist', 'local-client.mjs'), 'export {}\n')
    writeFileSync(join(packageRoot, 'dist', 'local-host.mjs'), 'process.exit(0)\n')
    mkdirSync(join(root, 'anchor', 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
    writeFileSync(join(root, 'anchor', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }))
    const installed = join(dir, 'node_modules', '@xmoon76')
    mkdirSync(installed, { recursive: true })
    symlinkSync(packageRoot, join(installed, 'dsh-pi-tui'), 'dir')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }))
    const resolved = resolveDirectDaemonAdminProfile({
      name,
      dir,
      home: root,
      installAnchor: join(root, 'anchor', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    })
    assert.ok(resolved !== undefined, 'the official Direct resolver proves the installed profile identity')
    return resolved
  }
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
  const profileA = mkProfile('profile-a')
  const profileB = mkProfile('profile-b')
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

test('resolveDirectDaemonAdminProfile reuses the official package-root resolution', t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('m62c-direct-')
  const profile = directProfileFixture(root, '@xmoon76/dsh-pi-tui')
  const resolved = resolveDirectDaemonAdminProfile(profile.context)
  assert.ok(resolved !== undefined, 'an installable profile proves the official bundle')
  assert.equal(resolved.name, 'pi-tui')
  assert.equal(resolved.home, root)
  assert.equal(resolved.installAnchor, profile.context.installAnchor)
  assert.equal(resolved.packageRoot, profile.packageRoot)
  assert.equal(resolved.dshVersion, '0.2.2-rc.5')
})

test('a Direct profile that cannot resolve the installed bundle fails closed with the official error', t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('m62c-missing-')
  const profileDir = join(root, 'profiles', 'pi-tui')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'pi-tui' }))
  assert.throws(
    () => resolveDirectDaemonAdminProfile({
      name: 'pi-tui',
      dir: profileDir,
      home: root,
      installAnchor: join(root, 'anchor', 'package.json'),
    }),
    /does not resolve the installed @xmoon76\/dsh-pi-tui/u,
    'an unprovable identity is a hard failure, never a fallback',
  )
})

test('an installed manifest with a foreign package name fails closed', t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('m62c-foreign-')
  const profile = directProfileFixture(root, 'someone-else')
  assert.throws(
    () => resolveDirectDaemonAdminProfile(profile.context),
    /resolves a different package/u,
    'a foreign bundle is never accepted as the official install',
  )
})

/** Build a profile whose `node_modules` resolves the given package name. */
function directProfileFixture(root: string, packageName: string): {
  readonly context: { name: string; dir: string; home: string; installAnchor: string }
  readonly packageRoot: string
} {
  const packageRoot = join(root, 'packages', 'bundle')
  const anchorDir = join(root, 'anchor', 'node_modules', '@deepseek-ai', 'dsh')
  const profileDir = join(root, 'profiles', 'pi-tui')
  mkdirSync(join(packageRoot, 'dist'), { recursive: true })
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: packageName, version: '0.5.7' }))
  writeFileSync(join(packageRoot, 'dist', 'local-client.mjs'), 'export {}\n')
  writeFileSync(join(packageRoot, 'dist', 'local-host.mjs'), 'process.exit(0)\n')
  mkdirSync(anchorDir, { recursive: true })
  writeFileSync(join(anchorDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }))
  // The npm store layout: the profile's node_modules holds a symlink to the
  // installed bundle, so the official realpath resolution lands on packageRoot.
  const installedParent = join(profileDir, 'node_modules', '@xmoon76')
  mkdirSync(installedParent, { recursive: true })
  symlinkSync(packageRoot, join(installedParent, 'dsh-pi-tui'), 'dir')
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'pi-tui' }))
  return {
    context: { name: 'pi-tui', dir: profileDir, home: root, installAnchor: join(anchorDir, 'package.json') },
    packageRoot,
  }
}
