/**
 * The isolated-profile build-script policy.
 *
 * `koffi` is the native dependency owned by the DSH subprocess provider and
 * may appear through the DSH installation closure. pnpm 12 hard-fails an
 * UNDECIDED dependency build script (`ERR_PNPM_IGNORED_BUILDS`), so every
 * isolated qualification profile must record the SAME explicit decision the
 * repository root already makes: deny the build script, use the prebuilt
 * platform binaries. The seed must never override a decision the profile owner
 * already made.
 *
 * @module @xmoon76/dsh-pi-tui/tooling/dsh-profile-build-policy.vitest
 */

import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { parse } from 'yaml'

import { testLifecycle } from '../support/temp-lifecycle.ts'
import { seedProfileBuildPolicy } from '../../scripts/lib/dsh-profile-build-policy.mjs'

test('a fresh isolated profile gets the base fields and the explicit koffi denial', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dshHome = life.tempDir('dsh-policy-fresh-')
  seedProfileBuildPolicy(dshHome, 'pi-tui')
  const document = parse(readFileSync(join(dshHome, 'profiles', 'pi-tui', 'pnpm-workspace.yaml'), 'utf8'))
  assert.deepEqual(document.packages, ['.'])
  assert.equal(document.nodeLinker, 'hoisted')
  assert.equal(document.autoInstallPeers, false)
  assert.deepEqual(document.allowBuilds, { koffi: false })
})

test('an existing profile keeps every field and every decision it already has', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dshHome = life.tempDir('dsh-policy-existing-')
  const directory = join(dshHome, 'profiles', 'pi-tui')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'pnpm-workspace.yaml'), [
    'packages:',
    '  - .',
    'nodeLinker: isolated',
    'autoInstallPeers: false',
    'allowBuilds:',
    '  koffi: true',
    '  esbuild: false',
    '',
  ].join('\n'))
  seedProfileBuildPolicy(dshHome, 'pi-tui')
  const document = parse(readFileSync(join(directory, 'pnpm-workspace.yaml'), 'utf8'))
  // An explicit approval is the profile owner's decision and is NEVER
  // overridden by the seed; other entries survive untouched.
  assert.deepEqual(document.allowBuilds, { koffi: true, esbuild: false })
  assert.equal(document.nodeLinker, 'isolated')
  assert.deepEqual(document.packages, ['.'])
  assert.equal(document.autoInstallPeers, false)
  delete document.allowBuilds.koffi
  writeFileSync(join(directory, 'pnpm-workspace.yaml'), JSON.stringify(document))
  seedProfileBuildPolicy(dshHome, 'pi-tui')
  const seeded = parse(readFileSync(join(directory, 'pnpm-workspace.yaml'), 'utf8'))
  assert.deepEqual(seeded, { ...document, allowBuilds: { esbuild: false, koffi: false } })
})

test('the seed is idempotent: a second call changes no byte', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dshHome = life.tempDir('dsh-policy-idempotent-')
  seedProfileBuildPolicy(dshHome, 'pi-tui')
  const path = join(dshHome, 'profiles', 'pi-tui', 'pnpm-workspace.yaml')
  const first = readFileSync(path, 'utf8')
  seedProfileBuildPolicy(dshHome, 'pi-tui')
  assert.equal(readFileSync(path, 'utf8'), first)
})
