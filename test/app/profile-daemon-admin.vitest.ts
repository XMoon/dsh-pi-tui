/**
 * Client-local daemon administration: bind the Profile and pass its exact
 * scope to the existing control plane. The stop test observes the real
 * controller's scoped record read, not a mocked admin callback.
 * @module @xmoon76/dsh-pi-tui/profile-daemon-admin.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createProfileDaemonAdmin } from '../../src/app/remote-process/local-profile-daemon-admin.ts'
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
