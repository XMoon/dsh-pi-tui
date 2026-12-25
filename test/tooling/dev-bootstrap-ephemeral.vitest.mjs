/**
 * Regression tests for the ephemeral source-pack generation lifecycle
 * (Phase F of the /tmp hygiene plan): every ephemeral generation carries an
 * owner marker; a later bootstrap of the SAME worktree reclaims exactly the
 * superseded generation, only after the new state committed — never another
 * worktree's root, never a forged/symlinked path, and never on failure.
 *
 * Coverage map against the plan's §10.4 matrix:
 * - Case A/B timing is covered through the same orchestration seam (the
 *   post-commit reclaim in bootstrapDevelopmentEnvironment): the planned
 *   setup transition below proves the npm success path deletes A, Case B proves a failing source
 *   bootstrap leaves A untouched, and condition 11 (A === active
 *   distribution) is pinned by a direct unit test. Two further end-to-end
 *   regressions pin "pack succeeded, then install / state commit failed":
 *   the uncommitted generation B is discarded while A survives.
 * - Case C (ephemeral -> durable source) flows through the same post-commit
 *   seam with a distributionPath that is never under tmpdir(); its
 *   validation is reclaimableEphemeralRoot's unit matrix.
 * - Cases E/F are covered both as unit rejections and end-to-end.
 * @module @xmoon76/dsh-pi-tui/dev-bootstrap-ephemeral.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bootstrapDevelopmentEnvironment, _test as bootstrapTest } from '../../scripts/dev-bootstrap.mjs'
import { DEV_STATE_FILE, hashFile, resolveDshDevContext } from '../../scripts/dsh-dev-context.mjs'
import { runMiseSetup } from '../../scripts/mise-setup.mjs'
import { testLifecycle } from '../support/temp-lifecycle.ts'

const SHA = 'b'.repeat(40)
const VERSION = '0.1.2-alpha.1'
const REPOSITORY = 'deepseek-ai/deepseek-harness'

// chmod-based failure injection needs POSIX permission enforcement as a
// non-root user; skip where the platform cannot provide it.
const chmodEnforced = process.platform !== 'win32' && process.getuid !== undefined && process.getuid() !== 0

// Git repository-local environment variables must not leak into the fake
// harness checkout's git commands (same hermeticity rule as the other
// dev-environment suites).
const GIT_REPO_LOCAL_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_PREFIX', 'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_COMMON_DIR',
]
for (const name of GIT_REPO_LOCAL_ENV) delete process.env[name]

function git(cwd, args) {
  const env = { ...process.env }
  for (const name of GIT_REPO_LOCAL_ENV) delete env[name]
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env })
  assert.equal(result.status, 0, `${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

/** A minimal source-mode workspace whose state file points at a generation. */
function ownedGenerationLifecycle(t) {
  const life = testLifecycle({ after: t.onTestFinished })
  const base = life.tempDir('ephemeral-generation-owner-')
  const saved = Object.fromEntries(['TMPDIR', 'TMP', 'TEMP'].map(name => [name, process.env[name]]))
  for (const name of Object.keys(saved)) process.env[name] = base
  life.defer(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  return life
}

function sourceFixture(life) {
  const root = life.tempDir('dsh-ephemeral-fixture-')
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: 'ephemeral-fixture', private: true, packageManager: 'pnpm@11.7.0' }, null, 2)}\n`)
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  const config = join(root, 'source.json')
  writeFileSync(config, `${JSON.stringify({ schemaVersion: 1, repository: REPOSITORY, ref: SHA, expectedVersion: VERSION })}\n`)
  const context = resolveDshDevContext({ root, mode: 'source', config, environment: {} })
  return { root, config, context }
}

/** Commit a dev state that references the given ephemeral generation. */
function commitEphemeralState(context, generationRoot) {
  writeFileSync(join(context.root, DEV_STATE_FILE), `${JSON.stringify({
    schemaVersion: 1,
    mode: 'source',
    node: String(process.versions.node.split('.')[0]),
    pnpm: '11.7.0',
    root: context.root,
    packageJsonHash: hashFile(join(context.root, 'package.json')),
    lockfileHash: hashFile(join(context.root, 'pnpm-lock.yaml')),
    repository: REPOSITORY,
    ref: SHA,
    expectedVersion: VERSION,
    distribution: join(generationRoot, 'pack'),
    ephemeral: true,
  })}\n`)
}

/** A fake pnpm that satisfies bootstrap's probes without touching the network. */
function fakePnpm(life, { installExitCode = 0 } = {}) {
  const path = join(life.tempDir('dsh-ephemeral-pnpm-'), 'fake-pnpm.mjs')
  writeFileSync(path, `#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { join } from 'node:path'
if (process.argv.includes('--version')) {
  console.log('11.7.0')
} else {
  if (!existsSync(join(process.cwd(), '.dsh-dev-bootstrap.lock'))) process.exit(23)
  process.exit(${installExitCode})
}
`)
  chmodSync(path, 0o755)
  return path
}

function setupEnvironment(root, pnpm) {
  return { PATH: process.env.PATH, XDG_CACHE_HOME: join(root, 'cache'), PNPM_EXECUTABLE: pnpm }
}

function generatedSourceEnvironment(context, generation, header = '# Generated by mise run source:bootstrap; do not commit.') {
  return [
    header,
    `export DSH_DEV_ROOT='${context.root}'`,
    "export DSH_DEV_MODE='source'",
    "export PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS='false'",
    "export PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN='false'",
    "export pnpm_config_verify_deps_before_run='false'",
    `export DSH_SOURCE_CONFIG='${context.sourceConfigPath}'`,
    `export DSH_SOURCE_DISTRIBUTION='${join(generation, 'pack')}'`,
    "export DSH_DEV_EPHEMERAL='1'",
    "export TARBALL_SMOKE_SKIP_INSTALL='1'",
    '',
  ].join('\n')
}

async function withPnpmExecutable(path, run) {
  const previous = process.env.PNPM_EXECUTABLE
  process.env.PNPM_EXECUTABLE = path
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.PNPM_EXECUTABLE
    else process.env.PNPM_EXECUTABLE = previous
  }
}

test('an ephemeral generation carries an owner-only marker identifying this worktree', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { context } = sourceFixture(life)
  const root = bootstrapTest.ephemeralSourcePackRoot(context)
  assert.ok(basename(root).startsWith(bootstrapTest.EPHEMERAL_ROOT_PREFIX), `root basename must keep the project shape: ${root}`)
  assert.equal(dirname(root), tmpdir(), 'the generation must live directly in the OS temp root')
  const markerPath = join(root, bootstrapTest.EPHEMERAL_MARKER_NAME)
  const info = lstatSync(markerPath)
  assert.equal(info.isFile(), true, 'the marker must be a regular file')
  assert.equal(info.isSymbolicLink(), false)
  assert.equal(info.mode & 0o777, 0o600, 'the marker must be owner-only')
  const marker = JSON.parse(readFileSync(markerPath, 'utf8'))
  assert.equal(marker.schemaVersion, 1)
  assert.equal(marker.kind, bootstrapTest.EPHEMERAL_MARKER_KIND)
  assert.equal(marker.workspaceRoot, context.root)
})

test('previous-generation admission requires matching committed state and an owned directory', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { context } = sourceFixture(life)
  const scratch = life.tempDir('dsh-ephemeral-reject-')
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), undefined, 'missing state must be rejected')

  const generation = bootstrapTest.ephemeralSourcePackRoot(context)
  commitEphemeralState(context, generation)
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), generation)
  const statePath = join(context.root, DEV_STATE_FILE)
  const originalState = readFileSync(statePath, 'utf8')
  const state = JSON.parse(originalState)
  const markerPath = join(generation, bootstrapTest.EPHEMERAL_MARKER_NAME)
  const originalMarker = readFileSync(markerPath, 'utf8')

  const nested = join(scratch, bootstrapTest.EPHEMERAL_ROOT_PREFIX + 'nested')
  mkdirSync(nested)
  writeFileSync(join(nested, bootstrapTest.EPHEMERAL_MARKER_NAME), originalMarker, { mode: 0o600 })
  writeFileSync(statePath, JSON.stringify({ ...state, distribution: join(nested, 'pack') }))
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), undefined, 'a generation not directly inside tmpdir must be rejected')

  const wrongPrefix = join(tmpdir(), 'not-our-prefix')
  mkdirSync(wrongPrefix)
  writeFileSync(join(wrongPrefix, bootstrapTest.EPHEMERAL_MARKER_NAME), originalMarker, { mode: 0o600 })
  writeFileSync(statePath, JSON.stringify({ ...state, distribution: join(wrongPrefix, 'pack') }))
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), undefined, 'wrong basename prefix must be rejected')

  writeFileSync(statePath, JSON.stringify({ ...state, mode: 'npm' }))
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), undefined, 'npm state must be rejected')
  writeFileSync(statePath, JSON.stringify({ ...state, ephemeral: false }))
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), undefined, 'non-ephemeral state must be rejected')
  writeFileSync(statePath, originalState)
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), generation)

  const marker = JSON.parse(originalMarker)
  writeFileSync(markerPath, JSON.stringify({ ...marker, kind: 'something-else' }))
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), undefined, 'wrong marker kind must be rejected')
  writeFileSync(markerPath, JSON.stringify({ ...marker, schemaVersion: 99 }))
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), undefined, 'wrong marker schema must be rejected')
  rmSync(markerPath)
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), undefined, 'missing marker must be rejected')
  writeFileSync(markerPath, 'not json', { mode: 0o600 })
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), undefined, 'invalid marker JSON must be rejected')
  writeFileSync(markerPath, originalMarker)
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), generation)

  chmodSync(markerPath, 0o644)
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), undefined, 'a non-owner-only marker mode must be rejected')
  chmodSync(markerPath, 0o600)
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), generation)

  const decoy = join(scratch, 'decoy-marker')
  writeFileSync(decoy, originalMarker, { mode: 0o600 })
  rmSync(markerPath)
  symlinkSync(decoy, markerPath, 'file')
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), undefined, 'symlinked marker must be rejected')
  rmSync(markerPath)
  writeFileSync(markerPath, originalMarker, { mode: 0o600 })
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), generation)

  const viaLink = join(tmpdir(), bootstrapTest.EPHEMERAL_ROOT_PREFIX + 'linked-generation')
  symlinkSync(generation, viaLink, 'dir')
  writeFileSync(statePath, JSON.stringify({ ...state, distribution: join(viaLink, 'pack') }))
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), undefined, 'symlinked candidate root must be rejected')
  writeFileSync(statePath, originalState)
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), generation)
})

function scratchDir(life) {
  const dir = join(life.tempDir('dsh-ephemeral-active-'), 'g')
  mkdirSync(dir)
  return dir
}

test('reclaimEphemeralRoot never removes the generation the new state still points at (condition 11)', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { context } = sourceFixture(life)
  const generation = bootstrapTest.ephemeralSourcePackRoot(context)
  bootstrapTest.reclaimEphemeralRoot(generation, join(generation, 'pack'), context)
  assert.equal(existsSync(generation), true, 'the active generation must survive')
  bootstrapTest.reclaimEphemeralRoot(generation, join(scratchDir(life), 'pack'), context)
  assert.equal(existsSync(generation), false, 'a superseded generation must be removed')
})

test('a successful mise run setup transition reclaims the previous ephemeral generation', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { root, context } = sourceFixture(life)
  const generation = bootstrapTest.ephemeralSourcePackRoot(context)
  commitEphemeralState(context, generation)
  writeFileSync(context.envPath, generatedSourceEnvironment(context, generation))
  writeFileSync(join(root, '.envrc'), '# Generated by mise run source:bootstrap\nsource ./.dsh-dev-env\n')
  const pnpm = fakePnpm(life)
  await runMiseSetup({ root, environment: setupEnvironment(root, pnpm) })
  assert.equal(existsSync(generation), false, 'the superseded ephemeral generation must be reclaimed after commit')
  assert.equal(existsSync(join(root, DEV_STATE_FILE)), false, 'npm setup owns no persistent state')
  assert.equal(existsSync(context.envPath), false, 'the generated Source environment is retired')
  assert.equal(existsSync(join(root, '.envrc')), false, 'the unmodified generated shell shim is retired')
})

test('another worktree generation survives a successful setup transition', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { root, context } = sourceFixture(life)
  const generation = bootstrapTest.ephemeralSourcePackRoot(context)
  const markerPath = join(generation, bootstrapTest.EPHEMERAL_MARKER_NAME)
  const marker = JSON.parse(readFileSync(markerPath, 'utf8'))
  marker.workspaceRoot = '/other/worktree'
  writeFileSync(markerPath, `${JSON.stringify(marker)}\n`)
  commitEphemeralState(context, generation)
  const pnpm = fakePnpm(life)
  await runMiseSetup({ root, environment: setupEnvironment(root, pnpm) })
  assert.equal(existsSync(generation), true, 'a foreign worktree generation must never be reclaimed')
  assert.equal(existsSync(join(root, DEV_STATE_FILE)), false, 'the transition state is retired even when the foreign root is preserved')
})

test('a failed mise run setup transition preserves Source state, environment, and ephemeral generation', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { root, context } = sourceFixture(life)
  const generation = bootstrapTest.ephemeralSourcePackRoot(context)
  commitEphemeralState(context, generation)
  const envBefore = generatedSourceEnvironment(context, generation, '# Generated by pnpm dev:bootstrap; do not commit.')
  writeFileSync(context.envPath, envBefore)
  writeFileSync(join(root, '.envrc'), '# Generated by pnpm dev:bootstrap\nsource ./.dsh-dev-env\n')
  const stateBefore = readFileSync(join(root, DEV_STATE_FILE), 'utf8')
  const pnpm = fakePnpm(life, { installExitCode: 7 })
  await assert.rejects(
    () => runMiseSetup({ root, environment: setupEnvironment(root, pnpm) }),
    /pnpm install failed with exit 7/u,
  )
  assert.equal(readFileSync(join(root, DEV_STATE_FILE), 'utf8'), stateBefore, 'the committed Source state must survive failed npm install')
  assert.equal(readFileSync(context.envPath, 'utf8'), envBefore, 'the generated environment must survive failed npm install')
  assert.equal(readFileSync(join(root, '.envrc'), 'utf8'), '# Generated by pnpm dev:bootstrap\nsource ./.dsh-dev-env\n')
  assert.equal(existsSync(generation), true, 'the previous generation must not be reclaimed after failed install')
})

test('setup transition preserves user-modified shell files while retiring generated Source state', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { root, context } = sourceFixture(life)
  const generation = bootstrapTest.ephemeralSourcePackRoot(context)
  commitEphemeralState(context, generation)
  writeFileSync(join(root, '.envrc'), 'USER-ENVRC\n')
  const userEnvironment = `${generatedSourceEnvironment(context, generation)}\nexport USER_EXTRA='keep'\n`
  writeFileSync(context.envPath, userEnvironment)
  const pnpm = fakePnpm(life)
  await runMiseSetup({ root, environment: setupEnvironment(root, pnpm) })
  assert.equal(existsSync(generation), false, 'the owned ephemeral generation is still reclaimed')
  assert.equal(existsSync(join(root, DEV_STATE_FILE)), false)
  assert.equal(readFileSync(context.envPath, 'utf8'), userEnvironment, 'an edited generated env file is user-owned')
  assert.equal(readFileSync(join(root, '.envrc'), 'utf8'), 'USER-ENVRC\n', 'non-generated .envrc is user-owned')
})

test('setup transition preserves a generated env edited in place with shell chaining', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { root, context } = sourceFixture(life)
  const generation = bootstrapTest.ephemeralSourcePackRoot(context)
  commitEphemeralState(context, generation)
  const chainedConfig = `export DSH_SOURCE_CONFIG='${context.sourceConfigPath}'; export USER_FLAG='keep'`
  const editedEnvironment = generatedSourceEnvironment(context, generation)
    .split('\n')
    .map(line => line.startsWith('export DSH_SOURCE_CONFIG=') ? chainedConfig : line)
    .join('\n')
  writeFileSync(context.envPath, editedEnvironment)
  const pnpm = fakePnpm(life)
  await runMiseSetup({ root, environment: setupEnvironment(root, pnpm) })
  assert.equal(existsSync(generation), false, 'the owned ephemeral generation is still reclaimed')
  assert.equal(existsSync(join(root, DEV_STATE_FILE)), false)
  assert.equal(readFileSync(context.envPath, 'utf8'), editedEnvironment, 'a chained in-place edit is user-owned')
})

test('setup transition preserves an orphan generated env with chained distribution syntax', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { root, context } = sourceFixture(life)
  const orphanPack = join(root, 'orphan-generation', 'pack')
  const chainedDistribution = `export DSH_SOURCE_DISTRIBUTION='${orphanPack}'; export USER_FLAG='keep'`
  const editedEnvironment = generatedSourceEnvironment(context, join(root, 'orphan-generation'))
    .split('\n')
    .map(line => line.startsWith('export DSH_SOURCE_DISTRIBUTION=') ? chainedDistribution : line)
    .join('\n')
  writeFileSync(context.envPath, editedEnvironment)
  const pnpm = fakePnpm(life)
  await runMiseSetup({ root, environment: setupEnvironment(root, pnpm) })
  assert.equal(existsSync(join(root, DEV_STATE_FILE)), false)
  assert.equal(readFileSync(context.envPath, 'utf8'), editedEnvironment, 'chained orphan env content is user-owned')
})

test('setup transition still completes and reclaims when generated environment cleanup cannot read the file', async (t) => {
  if (!chmodEnforced) t.skip('chmod permission enforcement unavailable')
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { root, context } = sourceFixture(life)
  const generation = bootstrapTest.ephemeralSourcePackRoot(context)
  commitEphemeralState(context, generation)
  writeFileSync(context.envPath, generatedSourceEnvironment(context, generation))
  chmodSync(context.envPath, 0o000)
  try {
    const pnpm = fakePnpm(life)
    await runMiseSetup({ root, environment: setupEnvironment(root, pnpm) })
    assert.equal(existsSync(join(root, DEV_STATE_FILE)), false)
    assert.equal(existsSync(generation), false, 'unreadable generated environment must not block reclaim')
    assert.equal(existsSync(context.envPath), true, 'the unreadable file is left for its owner')
  } finally {
    chmodSync(context.envPath, 0o600)
  }
})

test('Case B: a failing source bootstrap leaves the previous generation and state untouched', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { root, config, context } = sourceFixture(life)
  const generation = bootstrapTest.ephemeralSourcePackRoot(context)
  commitEphemeralState(context, generation)
  const stateBefore = readFileSync(join(root, DEV_STATE_FILE), 'utf8')
  // The fixture carries no scripts/lib/dsh-distribution.mjs, so the source
  // bootstrap fails mid-flight — exactly the "new generation fails before
  // the state commits" scenario.
  await assert.rejects(
    () => bootstrapDevelopmentEnvironment({ root, mode: 'source', config, environment: {} }),
    /no source distribution helper/u,
  )
  assert.equal(existsSync(generation), true, 'the previous generation must stay usable after a failed bootstrap')
  assert.equal(readFileSync(join(root, DEV_STATE_FILE), 'utf8'), stateBefore, 'the committed state must not be switched on failure')
})

test('ensureEnvrcShim creates the shim only when absent and never touches an existing entry', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { context } = sourceFixture(life)
  const envrcPath = join(context.root, '.envrc')
  assert.equal(existsSync(envrcPath), false, 'fixture starts without .envrc')

  // Absent: created with the shim content, owner-only mode.
  bootstrapTest.ensureEnvrcShim(context)
  assert.equal(existsSync(envrcPath), true, 'an absent .envrc is created')
  assert.equal(readFileSync(envrcPath, 'utf8'), `# Generated by mise run source:bootstrap\nsource ./.dsh-dev-env\n`)
  assert.equal(statSync(envrcPath).mode & 0o777, 0o600, 'the shim is owner-only')

  // Existing regular file: never touched (inode, content, mode).
  writeFileSync(envrcPath, 'USER-ENVRC\n')
  chmodSync(envrcPath, 0o644)
  const before = statSync(envrcPath)
  bootstrapTest.ensureEnvrcShim(context)
  const after = statSync(envrcPath)
  assert.equal(after.ino, before.ino, 'an existing .envrc must keep its inode')
  assert.equal(after.mode & 0o777, 0o644, 'an existing .envrc must keep its mode')
  assert.equal(readFileSync(envrcPath, 'utf8'), 'USER-ENVRC\n', 'an existing .envrc must keep its content')

  // Existing symlink: never touched.
  const target = join(life.tempDir('dsh-ephemeral-envrc-target-'), 'user-envrc')
  writeFileSync(target, 'TARGET-ENVRC\n')
  rmSync(envrcPath)
  symlinkSync(target, envrcPath, 'file')
  bootstrapTest.ensureEnvrcShim(context)
  assert.equal(lstatSync(envrcPath).isSymbolicLink(), true, 'an existing .envrc symlink must survive')
  assert.equal(readlinkSync(envrcPath), target, 'an existing .envrc symlink must keep its target')
  assert.equal(readFileSync(envrcPath, 'utf8'), 'TARGET-ENVRC\n', 'the symlink must still resolve to the user file')

  // Existing directory: never touched.
  rmSync(envrcPath)
  mkdirSync(envrcPath)
  writeFileSync(join(envrcPath, 'precious.txt'), 'keep me')
  bootstrapTest.ensureEnvrcShim(context)
  assert.equal(existsSync(join(envrcPath, 'precious.txt')), true, 'an existing .envrc directory must survive')
})

test('commitDevelopmentState removes a previously absent env file on failure', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { context } = sourceFixture(life)
  const envrcPath = join(context.root, '.envrc')
  assert.equal(existsSync(context.envPath), false, 'fixture starts without an env file')
  assert.equal(existsSync(envrcPath), false, 'fixture starts without .envrc')
  await assert.rejects(
    async () => bootstrapTest.commitDevelopmentState(
      context,
      () => bootstrapTest.writeDevelopmentEnvironmentFile(context, join(context.root, "pack"), { ephemeral: true }),
      () => { throw new Error('state write failed') },
    ),
    /state write failed/u,
  )
  assert.equal(existsSync(context.envPath), false, 'a failed commit must not leave a stray env file behind')
  assert.equal(existsSync(envrcPath), false, 'a failed commit must not create the .envrc shim')
})

test('commitDevelopmentState rollback never follows a swapped-in symlink', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { context } = sourceFixture(life)
  writeFileSync(context.envPath, 'OLD-ENV-MARKER\n')
  const envrcPath = join(context.root, '.envrc')
  const decoy = join(life.tempDir('dsh-ephemeral-decoy-'), 'decoy-env')
  writeFileSync(decoy, 'DECOY-CONTENT\n')
  // The env writer replaces the file, then the path is swapped to a
  // symlink before the state write fails: rollback must remove the link
  // and restore the previous content as a regular file — never follow it.
  await assert.rejects(
    async () => bootstrapTest.commitDevelopmentState(
      context,
      () => {
        writeFileSync(context.envPath, 'NEW-ENV-MARKER\n')
        rmSync(context.envPath)
        symlinkSync(decoy, context.envPath)
      },
      () => { throw new Error('state write failed') },
    ),
    /state write failed/u,
  )
  assert.equal(lstatSync(context.envPath).isSymbolicLink(), false, 'the rolled-back env path must be a regular file')
  assert.equal(readFileSync(context.envPath, 'utf8'), 'OLD-ENV-MARKER\n', 'the previous content must be restored')
  assert.equal(readFileSync(decoy, 'utf8'), 'DECOY-CONTENT\n', 'the symlink target must never be touched')
  assert.equal(existsSync(envrcPath), false, 'a failed commit must not create the .envrc shim')
})

test('commitDevelopmentState removes a swapped-in symlink when there was no previous env', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { context } = sourceFixture(life)
  const envrcPath = join(context.root, '.envrc')
  const decoy = join(life.tempDir('dsh-ephemeral-decoy2-'), 'decoy-env')
  writeFileSync(decoy, 'DECOY-CONTENT\n')
  await assert.rejects(
    async () => bootstrapTest.commitDevelopmentState(
      context,
      () => {
        writeFileSync(context.envPath, 'NEW-ENV-MARKER\n')
        rmSync(context.envPath)
        symlinkSync(decoy, context.envPath)
      },
      () => { throw new Error('state write failed') },
    ),
    /state write failed/u,
  )
  assert.equal(lstatSync(context.envPath, { throwIfNoEntry: false }), undefined, 'a failed commit with no previous env must leave the path absent')
  assert.equal(readFileSync(decoy, 'utf8'), 'DECOY-CONTENT\n', 'the symlink target must never be touched')
  assert.equal(existsSync(envrcPath), false, 'a failed commit must not create the .envrc shim')
})

test('an initially symlinked env path is never touched when the env write refuses', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { context } = sourceFixture(life)
  const decoy = join(life.tempDir('dsh-ephemeral-decoy3-'), 'decoy-env')
  writeFileSync(decoy, 'DECOY-CONTENT\n')
  // The env path is a symlink BEFORE the commit starts: the real env
  // writer (writeAtomic) refuses to replace it and throws WITHOUT
  // modifying anything, so the failed commit must leave the user's link
  // exactly as it was — never read through it, never remove it.
  symlinkSync(decoy, context.envPath)
  await assert.rejects(
    async () => bootstrapTest.commitDevelopmentState(
      context,
      () => bootstrapTest.writeDevelopmentEnvironmentFile(context, join(context.root, "pack"), { ephemeral: true }),
      () => { throw new Error('must not be reached') },
    ),
    /refusing to replace symlink/u,
  )
  assert.equal(lstatSync(context.envPath).isSymbolicLink(), true, 'a symlink the commit never replaced must survive')
  assert.equal(readlinkSync(context.envPath), decoy, 'the symlink must keep pointing at the user file')
  assert.equal(readFileSync(decoy, 'utf8'), 'DECOY-CONTENT\n', 'the symlink target must never be read or touched')
})

test('an env snapshot failure leaves the env file untouched and never creates the .envrc shim', async (t) => {
  if (!chmodEnforced) t.skip('chmod permission enforcement unavailable')
  const life = testLifecycle({ after: t.onTestFinished })
  const { context } = sourceFixture(life)
  const envrcPath = join(context.root, '.envrc')
  assert.equal(existsSync(envrcPath), false, 'fixture starts without .envrc')
  // An unreadable env file makes the pre-write SNAPSHOT fail: the failed
  // commit must leave the env file untouched and must not create the
  // .envrc shim (it is only created after a successful commit).
  writeFileSync(context.envPath, 'SECRET-OLD-ENV\n')
  chmodSync(context.envPath, 0o000)
  try {
    await assert.rejects(
      async () => bootstrapTest.commitDevelopmentState(
        context,
        () => { throw new Error('must not be reached') },
        () => { throw new Error('must not be reached') },
      ),
      /EACCES/u,
    )
  } finally {
    chmodSync(context.envPath, 0o600)
  }
  assert.equal(existsSync(envrcPath), false, 'a failed commit must not create the .envrc shim')
  assert.equal(readFileSync(context.envPath, 'utf8'), 'SECRET-OLD-ENV\n', 'the unreadable env file must be untouched')
})

test('ownership comparison is canonical: a symlinked worktree path still matches its own marker', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { root, context } = sourceFixture(life)
  const link = join(life.tempDir('dsh-ephemeral-link-'), 'worktree-link')
  symlinkSync(root, link, 'dir')
  const linkedContext = resolveDshDevContext({ root: link, mode: 'source', config: join(link, 'source.json'), environment: {} })
  const generation = bootstrapTest.ephemeralSourcePackRoot(linkedContext)
  commitEphemeralState(linkedContext, generation)
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(linkedContext), generation, 'the canonical root must match through the symlink')
})

test('rollback never recursively deletes a directory sitting at the env path', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { context } = sourceFixture(life)
  // A pre-existing DIRECTORY at the env path: the snapshot records it as
  // unsafe, and a failed commit must NOT delete it or its contents.
  mkdirSync(context.envPath, { recursive: true })
  writeFileSync(join(context.envPath, 'precious.txt'), 'keep me')
  await assert.rejects(
    async () => bootstrapTest.commitDevelopmentState(
      context,
      () => { throw new Error('env write refused') },
      () => { throw new Error('must not be reached') },
    ),
    /env write refused/u,
  )
  assert.equal(existsSync(join(context.envPath, 'precious.txt')), true, 'the directory contents must survive rollback')
  assert.equal(readFileSync(join(context.envPath, 'precious.txt'), 'utf8'), 'keep me')
})

test('rollback fails closed when the env path is swapped to a directory mid-commit', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { context } = sourceFixture(life)
  writeFileSync(context.envPath, 'OLD-ENV-MARKER\n')
  const envrcPath = join(context.root, '.envrc')
  assert.equal(existsSync(envrcPath), false, 'fixture starts without .envrc')
  await assert.rejects(
    async () => bootstrapTest.commitDevelopmentState(
      context,
      () => {
        writeFileSync(context.envPath, 'NEW-ENV-MARKER\n')
        rmSync(context.envPath)
        mkdirSync(context.envPath)
        writeFileSync(join(context.envPath, 'precious.txt'), 'keep me')
      },
      () => { throw new Error('state write failed') },
    ),
    /state write failed/u,
  )
  assert.equal(existsSync(join(context.envPath, 'precious.txt')), true, 'a swapped-in directory must never be deleted')
  assert.equal(existsSync(envrcPath), false, 'a failed commit must not create the .envrc shim')
})

test('discardOwnedEphemeralRoot never recursively removes a root that fails the ownership contract', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { context } = sourceFixture(life)
  const scratch = life.tempDir('dsh-ephemeral-discard-')
  const generation = bootstrapTest.ephemeralSourcePackRoot(context)

  // The generation root is replaced while the bootstrap is in flight (a
  // different directory now sits at the path, with a FOREIGN marker): the
  // structural ownership revalidation must refuse the removal.
  rmSync(generation, { recursive: true, force: true })
  mkdirSync(generation)
  writeFileSync(join(generation, bootstrapTest.EPHEMERAL_MARKER_NAME), `${JSON.stringify({
    schemaVersion: 1,
    kind: bootstrapTest.EPHEMERAL_MARKER_KIND,
    workspaceRoot: '/other/worktree',
    createdAt: new Date().toISOString(),
    pid: process.pid,
  })}\n`, { mode: 0o600 })
  writeFileSync(join(generation, 'not-ours.txt'), 'keep me')
  bootstrapTest.discardOwnedEphemeralRoot(context, generation)
  assert.equal(existsSync(join(generation, 'not-ours.txt')), true, 'a replaced root with a foreign marker must never be recursively deleted')
  rmSync(generation, { recursive: true, force: true })

  // A hardlinked marker is not acceptable ownership proof either: the
  // discard fails closed and leaves the root to OS temp hygiene.
  const shared = bootstrapTest.ephemeralSourcePackRoot(context)
  const hardlink = join(scratch, 'marker-hardlink')
  linkSync(join(shared, bootstrapTest.EPHEMERAL_MARKER_NAME), hardlink)
  bootstrapTest.discardOwnedEphemeralRoot(context, shared)
  assert.equal(existsSync(shared), true, 'a root whose marker is hardlinked must survive (fail closed)')
  rmSync(hardlink)

  // The intact generation satisfying the ownership contract is discarded.
  const intact = bootstrapTest.ephemeralSourcePackRoot(context)
  bootstrapTest.discardOwnedEphemeralRoot(context, intact)
  assert.equal(existsSync(intact), false, 'an owned root must be discarded')
})

test('reclaimEphemeralRoot revalidates the ownership contract before removal', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { context } = sourceFixture(life)
  const generation = bootstrapTest.ephemeralSourcePackRoot(context)
  commitEphemeralState(context, generation)
  assert.equal(bootstrapTest.reclaimableEphemeralRoot(context), generation)
  // The candidate is replaced between the reclaim decision and the removal
  // (a replacement with no valid marker now sits at the path): with
  // the dev context supplied, the revalidation must refuse the removal.
  rmSync(generation, { recursive: true, force: true })
  mkdirSync(generation)
  writeFileSync(join(generation, 'not-ours.txt'), 'keep me')
  bootstrapTest.reclaimEphemeralRoot(generation, join(scratchDir(life), 'pack'), context)
  assert.equal(existsSync(join(generation, 'not-ours.txt')), true, 'a replaced candidate must never be reclaimed')
})

test('reclaimEphemeralRoot validation failures are non-fatal', async (t) => {
  if (!chmodEnforced) t.skip('chmod permission enforcement unavailable')
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { context } = sourceFixture(life)
  const generation = bootstrapTest.ephemeralSourcePackRoot(context)
  commitEphemeralState(context, generation)
  // An unreadable generation root makes the ownership revalidation throw
  // EACCES: the reclaim must warn and return — never throw — so a
  // successful bootstrap is not turned into a failure by its cleanup.
  chmodSync(generation, 0o000)
  try {
    assert.doesNotThrow(() => bootstrapTest.reclaimEphemeralRoot(generation, join(scratchDir(life), 'pack'), context))
  } finally {
    chmodSync(generation, 0o700)
  }
  assert.equal(existsSync(generation), true, 'an unverifiable candidate must survive (fail closed)')
})

test('discardOwnedEphemeralRoot validation failures are non-fatal', async (t) => {
  if (!chmodEnforced) t.skip('chmod permission enforcement unavailable')
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { context } = sourceFixture(life)
  const root = bootstrapTest.ephemeralSourcePackRoot(context)
  // An unreadable generation root makes the ownership revalidation throw
  // EACCES: the discard must warn and return — never throw — so the
  // original bootstrap error is preserved.
  chmodSync(root, 0o000)
  try {
    assert.doesNotThrow(() => bootstrapTest.discardOwnedEphemeralRoot(context, root))
  } finally {
    chmodSync(root, 0o700)
  }
  assert.equal(existsSync(root), true, 'an unverifiable root must survive (fail closed)')
})

test('bootstrap locks are worktree-local and independent of the cache root', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { root, config } = sourceFixture(life)
  const contextA = resolveDshDevContext({ root, mode: 'npm', config, environment: { XDG_CACHE_HOME: join(root, 'cache-a') } })
  // The same worktree under a DIFFERENT XDG_CACHE_HOME (two agents with
  // different environments) must still share one lock: the lock lives
  // inside the worktree root, not under the cache.
  const contextB = resolveDshDevContext({ root, mode: 'npm', config, environment: { XDG_CACHE_HOME: join(root, 'cache-b') } })
  assert.equal(bootstrapTest.bootstrapLockPath(contextA), join(root, '.dsh-dev-bootstrap.lock'),
    'the lock must live inside the worktree root')
  assert.equal(bootstrapTest.bootstrapLockPath(contextB), bootstrapTest.bootstrapLockPath(contextA),
    'the same worktree must map to the same lock regardless of XDG_CACHE_HOME')
  const otherRoot = life.tempDir('dsh-ephemeral-other-')
  writeFileSync(join(otherRoot, 'package.json'), `${JSON.stringify({ name: 'other-fixture', private: true, packageManager: 'pnpm@11.7.0' }, null, 2)}\n`)
  writeFileSync(join(otherRoot, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  const contextC = resolveDshDevContext({ root: otherRoot, mode: 'npm', config, environment: { XDG_CACHE_HOME: join(root, 'cache-a') } })
  assert.notEqual(bootstrapTest.bootstrapLockPath(contextC), bootstrapTest.bootstrapLockPath(contextA),
    'different worktrees must not share a bootstrap lock')
})

test('acquireDirectoryLock honors a custom wait timeout', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const lockPath = join(life.tempDir('dsh-ephemeral-lockwait-'), 'test.lock')
  const first = await bootstrapTest.acquireDirectoryLock(lockPath, 'test lock')
  life.defer(() => bootstrapTest.releaseDirectoryLock(first))
  const started = Date.now()
  await assert.rejects(
    () => bootstrapTest.acquireDirectoryLock(lockPath, 'test lock', { waitMs: 50 }),
    /timed out waiting/u,
  )
  assert.ok(Date.now() - started < 5000, 'the custom wait timeout must be honored instead of the default')
})

test('Source bootstrap refuses npm mode without touching worktree state', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { root, context } = sourceFixture(life)
  await assert.rejects(
    () => bootstrapDevelopmentEnvironment({ root, mode: 'npm', environment: {} }),
    /use `mise run setup` for npm workspace dependencies/u,
  )
  assert.equal(existsSync(context.statePath), false)
  assert.equal(existsSync(bootstrapTest.bootstrapLockPath(context)), false)
})

test('mise run setup releases the per-worktree lock after success and failure', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { root, config } = sourceFixture(life)
  const context = resolveDshDevContext({ root, mode: 'npm', config, environment: { XDG_CACHE_HOME: join(root, 'cache') } })
  const pnpm = fakePnpm(life)
  await runMiseSetup({ root, environment: setupEnvironment(root, pnpm) })
  const first = await bootstrapTest.acquireBootstrapLock(context)
  assert.equal(first.acquired, true, 'the per-worktree lock must be free after a successful setup')
  bootstrapTest.releaseBootstrapLock(first)
  const failing = fakePnpm(life, { installExitCode: 7 })
  await assert.rejects(
    () => runMiseSetup({ root, environment: setupEnvironment(root, failing) }),
    /pnpm install failed with exit 7/u,
  )
  const second = await bootstrapTest.acquireBootstrapLock(context)
  assert.equal(second.acquired, true, 'the per-worktree lock must be free after failed setup')
  bootstrapTest.releaseBootstrapLock(second)
  assert.equal(existsSync(join(root, '.envrc')), false, 'npm setup does not create a Source shell shim')
})

// ── Case A: source-mode ephemeral -> ephemeral (end-to-end) ────────────────

/** A fake pnpm that drives the REAL source-pack + prepare scripts hermetically.
 * The fake shells out to the host `tar` to build the pack tarballs — the
 * same host-tool dependence the existing dev-environment / dsh-source-identity
 * suites already rely on (POSIX-only dev tooling; source mode is unsupported
 * on Windows by dev-bootstrap itself).
 */
function fakePackPnpm(life, record) {
  const path = join(life.tempDir('dsh-ephemeral-pnpm-'), 'fake-pnpm.mjs')
  writeFileSync(path, `#!/usr/bin/env node
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
const args = process.argv.slice(2)
const record = ${JSON.stringify(record ?? null)}
if (record) appendFileSync(record, JSON.stringify(args) + '\\n')
if (args.includes('--version')) {
  console.log('11.7.0')
  process.exit(0)
}
if (args.includes('release:pack')) {
  const output = args[args.indexOf('--out') + 1]
  if (output === undefined) process.exit(2)
  mkdirSync(output, { recursive: true })
  for (const name of JSON.parse(process.env.DSH_FAKE_PACKAGES)) {
    const temporary = mkdtempSync(join(dirname(output), '.dsh-source-pack-fixture-'))
    const packageDirectory = join(temporary, 'package')
    mkdirSync(packageDirectory, { recursive: true })
    writeFileSync(join(packageDirectory, 'package.json'), JSON.stringify({ name, version: process.env.DSH_FAKE_VERSION }))
    const fileName = name.replace(/^@/u, '').replaceAll('/', '-') + '.tgz'
    const packed = spawnSync('tar', ['-czf', join(output, fileName), '-C', temporary, 'package'], { encoding: 'utf8', env: { ...process.env, COPYFILE_DISABLE: '1' } })
    rmSync(temporary, { recursive: true, force: true })
    if (packed.status !== 0) process.exit(packed.status ?? 1)
  }
  writeFileSync(join(output, 'publish-order.txt'), 'fixture\\n')
  process.exit(0)
}
if (args.includes('install')) {
  // Materialize the distribution's packages the way pnpm would: a symlinked
  // package inside the .pnpm virtual store with an @file+ entry, so
  // assertSourceResolution accepts the install.
  const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'))
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
  // The pack script's install runs in the harness checkout (no deps): keep
  // it untouched so the source identity stays clean. Only the prepare
  // script's install (temporary package.json with file: deps) materializes.
  if (Object.keys(deps).length === 0) process.exit(0)
  // Failure injection for the "pack succeeded, then the install failed"
  // regression: the prepare script's install runs in the worktree with
  // non-empty file: dependencies.
  if (process.env.DSH_FAKE_FAIL_INSTALL === '1') process.exit(9)
  for (const name of Object.keys(deps)) {
    const packageDirectory = join(process.cwd(), 'node_modules', '.pnpm', name.replaceAll('/', '+') + '@file+distribution+dsh.tgz', 'node_modules', ...name.split('/'))
    mkdirSync(packageDirectory, { recursive: true })
    writeFileSync(join(packageDirectory, 'package.json'), JSON.stringify({ name, version: process.env.DSH_FAKE_VERSION }))
    const link = join(process.cwd(), 'node_modules', ...name.split('/'))
    mkdirSync(dirname(link), { recursive: true })
    rmSync(link, { force: true })
    symlinkSync(packageDirectory, link, 'dir')
  }
  mkdirSync(join(process.cwd(), 'node_modules', '.pnpm'), { recursive: true })
  writeFileSync(join(process.cwd(), 'node_modules', '.pnpm', 'lock.yaml'), "lockfileVersion: '9.0'\\n")
  process.exit(0)
}
process.exit(0)
`)
  chmodSync(path, 0o755)
  return path
}

/**
 * A hermetic source-mode workspace: the REAL distribution scripts copied
 * into the fixture (they are self-contained .mjs files), a fake Harness
 * checkout (a real git repo with the expected remote), and a source config
 * pinned to the checkout HEAD. Building the checkout uses the host `git` —
 * the same dependence as the existing dev-environment / dsh-source-identity
 * suites; dev-bootstrap source mode is POSIX-only anyway.
 */
function sourceBootstrapFixture(life) {
  const root = life.tempDir('dsh-ephemeral-casea-')
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: 'ephemeral-casea-fixture', private: true, packageManager: 'pnpm@11.7.0' }, null, 2)}\n`)
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n- packages/*\n')
  mkdirSync(join(root, 'test', 'compat'), { recursive: true })
  const scriptsDir = fileURLToPath(new URL('../../scripts', import.meta.url))
  cpSync(scriptsDir, join(root, 'scripts'), { recursive: true })
  // The copied distribution helper imports node-tar; a hermetic fixture has no
  // install of its own, so expose the REAL devDependency to it (the symlink
  // resolves node-tar's own dependencies from the real virtual store).
  mkdirSync(join(root, 'node_modules'), { recursive: true })
  symlinkSync(fileURLToPath(new URL('../../node_modules/tar', import.meta.url)), join(root, 'node_modules', 'tar'), 'dir')

  const harness = life.tempDir('dsh-ephemeral-harness-')
  mkdirSync(join(harness, 'apps', 'cli'), { recursive: true })
  writeFileSync(join(harness, 'package.json'), `${JSON.stringify({ name: '@deepseek-ai/dsh-root', version: VERSION, private: true }, null, 2)}\n`)
  writeFileSync(join(harness, 'apps', 'cli', 'package.json'), `${JSON.stringify({ name: '@deepseek-ai/dsh', version: VERSION }, null, 2)}\n`)
  git(harness, ['init', '-q'])
  git(harness, ['config', 'user.email', 'test@example.invalid'])
  git(harness, ['config', 'user.name', 'Test'])
  git(harness, ['add', '.'])
  git(harness, ['commit', '-qm', 'fixture'])
  git(harness, ['remote', 'add', 'origin', 'https://github.com/deepseek-ai/deepseek-harness.git'])
  const ref = git(harness, ['rev-parse', 'HEAD'])

  const config = join(root, 'source.json')
  writeFileSync(config, `${JSON.stringify({ schemaVersion: 1, repository: REPOSITORY, ref, expectedVersion: VERSION })}\n`)
  const context = resolveDshDevContext({ root, mode: 'source', config, environment: { XDG_CACHE_HOME: join(root, 'cache') } })
  return { root, config, context, harness }
}

/**
 * Every ephemeral generation root currently living directly in the OS temp
 * root (the exact leak surface of the P1 regressions below).
 */
function ephemeralRootsInTmpdir() {
  return readdirSync(tmpdir(), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith(bootstrapTest.EPHEMERAL_ROOT_PREFIX))
    .map(entry => join(tmpdir(), entry.name))
    .sort()
}

/** Run a hermetic source bootstrap; extraEnv injects failure switches. */
function sourceBootstrapRunner(life, { root, config, harness }) {
  const pnpm = fakePackPnpm(life)
  return (extraEnv = {}) => withPnpmExecutable(pnpm, async () => {
    const saved = {}
    const setEnv = (name, value) => {
      saved[name] = process.env[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    setEnv('DSH_FAKE_PACKAGES', JSON.stringify(['@deepseek-ai/dsh']))
    setEnv('DSH_FAKE_VERSION', VERSION)
    for (const [name, value] of Object.entries(extraEnv)) setEnv(name, value)
    try {
      return await bootstrapDevelopmentEnvironment({
        root,
        mode: 'source',
        config,
        'dsh-dir': harness,
        environment: { XDG_CACHE_HOME: join(root, 'cache') },
      })
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })
}

test('Case A: a successful source-mode bootstrap reclaims the previous ephemeral generation', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { root, config, context, harness } = sourceBootstrapFixture(life)
  const runBootstrap = sourceBootstrapRunner(life, { root, config, harness })

  const first = await runBootstrap()
  const generationA = dirname(first.distributionPath)
  assert.ok(basename(generationA).startsWith(bootstrapTest.EPHEMERAL_ROOT_PREFIX), `A must be an ephemeral generation: ${generationA}`)
  assert.equal(existsSync(generationA), true, 'A must exist after the first bootstrap')

  const second = await runBootstrap()
  const generationB = dirname(second.distributionPath)
  assert.notEqual(generationA, generationB, 'B must be a fresh generation')
  assert.equal(existsSync(generationA), false, 'the superseded generation A must be reclaimed after B commits')
  assert.equal(existsSync(generationB), true, 'the new generation B must remain')

  const state = JSON.parse(readFileSync(join(root, DEV_STATE_FILE), 'utf8'))
  assert.equal(state.distribution, second.distributionPath, 'the committed state must point at B')
  assert.equal(state.ephemeral, true, 'the committed state must stay ephemeral')
  const env = readFileSync(context.envPath, 'utf8')
  assert.ok(env.includes(second.distributionPath), 'the env must point at B')
})

test('pack success then a materialization failure discards the uncommitted generation (A survives)', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { root, config, context, harness } = sourceBootstrapFixture(life)
  const runBootstrap = sourceBootstrapRunner(life, { root, config, harness })

  const first = await runBootstrap()
  const generationA = dirname(first.distributionPath)
  const stateAfterFirst = readFileSync(join(root, DEV_STATE_FILE), 'utf8')
  const envAfterFirst = readFileSync(context.envPath, 'utf8')

  // The second bootstrap builds a fresh pack B successfully, then the
  // worktree install fails: B was never committed, so it must be discarded
  // by the same run instead of leaking into the OS temp root.
  const before = ephemeralRootsInTmpdir()
  await assert.rejects(
    () => runBootstrap({ DSH_FAKE_FAIL_INSTALL: '1' }),
    /materialize DSH source distribution/u,
  )
  assert.equal(existsSync(generationA), true, 'the committed generation A must survive the failed bootstrap')
  const leaked = ephemeralRootsInTmpdir().filter(path => !before.includes(path))
  assert.deepEqual(leaked, [], 'the uncommitted generation B must be discarded, not leaked')
  assert.equal(readFileSync(join(root, DEV_STATE_FILE), 'utf8'), stateAfterFirst, 'the committed state must still point at A')
  assert.equal(readFileSync(context.envPath, 'utf8'), envAfterFirst)
})

test('pack success then a state commit failure discards the uncommitted generation (A survives)', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { root, config, context, harness } = sourceBootstrapFixture(life)
  const runBootstrap = sourceBootstrapRunner(life, { root, config, harness })

  const first = await runBootstrap()
  const generationA = dirname(first.distributionPath)
  const stateAfterFirst = readFileSync(join(root, DEV_STATE_FILE), 'utf8')
  const envAfterFirst = readFileSync(context.envPath, 'utf8')

  // Fail exactly the second half of the env+state checkpoint: writeState()
  // requires pnpm-lock.yaml, so its absence fails the commit after the pack
  // and the install both succeeded (source installs run --lockfile=false,
  // so nothing earlier needs the file).
  rmSync(join(root, 'pnpm-lock.yaml'))
  const before = ephemeralRootsInTmpdir()
  await assert.rejects(
    () => runBootstrap(),
    /cannot write local state/u,
  )
  assert.equal(existsSync(generationA), true, 'the committed generation A must survive the failed commit')
  const leaked = ephemeralRootsInTmpdir().filter(path => !before.includes(path))
  assert.deepEqual(leaked, [], 'the uncommitted generation B must be discarded, not leaked')
  assert.equal(readFileSync(join(root, DEV_STATE_FILE), 'utf8'), stateAfterFirst, 'the committed state must still point at A')
  assert.equal(readFileSync(context.envPath, 'utf8'), envAfterFirst, 'the rolled-back env must still point at A')
})

test('a stale shell recovers to the committed ephemeral generation instead of the canonical cache', async (t) => {
  if (process.platform === 'win32') t.skip('ephemeral source ownership requires POSIX')
  const life = ownedGenerationLifecycle(t)
  const { root, config, harness } = sourceBootstrapFixture(life)
  const record = join(root, 'stale-shell-commands.jsonl')
  const pnpm = fakePackPnpm(life, record)
  const runBootstrap = sourceBootstrapRunner(life, { root, config, harness })

  const first = await runBootstrap()
  const generationA = dirname(first.distributionPath)
  const second = await runBootstrap()
  const generationB = dirname(second.distributionPath)
  assert.equal(existsSync(generationA), false, 'A must be reclaimed after B commits')

  // A long-lived shell still exports the reclaimed generation A: its next
  // bootstrap must recover to the committed generation B — not hard-load A,
  // not switch to the canonical cache (which would reclaim the working B).
  const staleShell = {
    DSH_DEV_ROOT: root,
    DSH_DEV_MODE: 'source',
    DSH_SOURCE_CONFIG: config,
    DSH_SOURCE_DISTRIBUTION: join(generationA, 'pack'),
    DSH_DEV_EPHEMERAL: '1',
  }
  const before = ephemeralRootsInTmpdir()
  const previousPackages = process.env.DSH_FAKE_PACKAGES
  const previousVersion = process.env.DSH_FAKE_VERSION
  process.env.DSH_FAKE_PACKAGES = JSON.stringify(['@deepseek-ai/dsh'])
  process.env.DSH_FAKE_VERSION = VERSION
  let result
  try {
    result = await withPnpmExecutable(pnpm, () => bootstrapDevelopmentEnvironment({
      root,
      mode: 'source',
      config,
      environment: { ...staleShell, XDG_CACHE_HOME: join(root, 'cache') },
    }))
  } finally {
    if (previousPackages === undefined) delete process.env.DSH_FAKE_PACKAGES
    else process.env.DSH_FAKE_PACKAGES = previousPackages
    if (previousVersion === undefined) delete process.env.DSH_FAKE_VERSION
    else process.env.DSH_FAKE_VERSION = previousVersion
  }
  assert.equal(result.distributionPath, second.distributionPath, 'the stale shell must adopt the committed generation B')
  const commands = readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
  assert.ok(commands.some(args => args.includes('--version')), 'the actual bootstrap queried the toolchain')
  assert.equal(commands.some(args => args.includes('install') || args.includes('release:pack')), false, 'no unnecessary pack or materialization may run')
  assert.equal(existsSync(generationB), true, 'B must survive the stale shell bootstrap')
  const leaked = ephemeralRootsInTmpdir().filter(path => !before.includes(path))
  assert.deepEqual(leaked, [], 'no new ephemeral generation may be created')
  const state = JSON.parse(readFileSync(join(root, DEV_STATE_FILE), 'utf8'))
  assert.equal(state.distribution, second.distributionPath, 'the committed state must still point at B')
  assert.equal(state.ephemeral, true, 'the committed state must stay ephemeral')
})

test('a malformed ephemeral state is a cache miss, not an exception', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { context } = sourceFixture(life)
  const pnpm = '11.7.0'
  const base = {
    schemaVersion: 1,
    mode: 'source',
    node: String(process.versions.node.split('.')[0]),
    pnpm,
    root: context.root,
    packageJsonHash: hashFile(join(context.root, 'package.json')),
    lockfileHash: hashFile(join(context.root, 'pnpm-lock.yaml')),
    repository: REPOSITORY,
    ref: SHA,
    expectedVersion: VERSION,
    ephemeral: true,
  }
  const used = join(context.root, 'pack')
  // A malformed distribution field (old version, partial write, manual
  // edit) must be treated as a cache miss — never crash the bootstrap.
  for (const malformed of [null, 42, 'relative/path']) {
    const state = { ...base, distribution: malformed }
    assert.doesNotThrow(() => bootstrapTest.stateCoreMatches(context, state, pnpm, used))
    assert.equal(bootstrapTest.stateCoreMatches(context, state, pnpm, used), false,
      `distribution=${JSON.stringify(malformed)} must be a cache miss`)
  }
  // A valid ephemeral state referencing the exact distribution in use
  // still matches.
  const valid = { ...base, distribution: used }
  assert.equal(bootstrapTest.stateCoreMatches(context, valid, pnpm, used), true)
  // ... and a different distribution is a miss, not a match.
  assert.equal(bootstrapTest.stateCoreMatches(context, valid, pnpm, join(context.root, 'other-pack')), false)
})
