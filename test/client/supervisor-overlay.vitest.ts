import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { test, type TestContext } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import {
  bundlePatchPaths,
  composeEntries,
  getDshRuntimeVersion,
  loadOverlayPatches,
  readProfileManifest,
  resolveBundleDir,
} from '@deepseek-ai/dsh-app-boot'
import {
  computeSupervisorOverlayProjection,
  inspectManagedSupervisorOverlayFile,
  isManagedOverlayFilename,
  isSafeManagedOverlayPath,
  managedOverlayFilename,
  parseCanonicalManagedOverlay,
  serializeCanonicalManagedOverlay,
  verifyManagedSupervisorOverlayFile,
  type ComputeSupervisorOverlayProjectionInput,
  type ManagedSupervisorOverlayEntry,
} from '../../src/client/supervisor-overlay/index.ts'
import {
  daemonProgramResumeCapability,
  programResumeTarget,
  type ProgramResumeLaunchEnvironment,
} from '../../src/client/program-resume/target.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = realpathSync(join(TEST_DIR, '..', '..'))
const DSH_VERSION = getDshRuntimeVersion()
const STOCK_BUNDLES = ['@deepseek-ai/dsh-base', '@xmoon76/dsh-pi-tui']
const REPO_REQUIRE = createRequire(join(REPO_ROOT, 'package.json'))
const OFFICIAL_CUA_PATCH_PATH = REPO_REQUIRE.resolve('@deepseek-ai/dsh-web-app/cua.patch.yml')

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

interface OverlayFixture {
  readonly root: string
  readonly installRoot: string
  readonly installAnchor: string
  readonly dshHome: string
  readonly profileName: string
  readonly profileDir: string
  readonly ctlRoot: string
}

function createFixture(t: TestContext, options: {
  readonly profileName?: string
  readonly bundles?: string[]
  readonly dependencies?: Record<string, string>
} = {}): OverlayFixture {
  const root = realpathSync(testLifecycle({ after: t.onTestFinished }).tempDir('supervisor-overlay-'))
  const installRoot = join(root, 'install')
  const installAnchor = join(installRoot, 'package.json')
  mkdirSync(join(installRoot, 'lib'), { recursive: true })
  writeFileSync(join(installRoot, 'lib', 'bin.js'), '// official CLI entry fixture\n')
  writeFileSync(installAnchor, JSON.stringify({
    name: '@deepseek-ai/dsh',
    version: DSH_VERSION,
    bin: { dsh: 'lib/bin.js' },
  }))
  mkdirSync(join(installRoot, 'node_modules', '@xmoon76'), { recursive: true })
  symlinkSync(join(REPO_ROOT, 'node_modules', '@deepseek-ai'), join(installRoot, 'node_modules', '@deepseek-ai'), 'dir')
  symlinkSync(REPO_ROOT, join(installRoot, 'node_modules', '@xmoon76', 'dsh-pi-tui'), 'dir')
  const profileName = options.profileName ?? 'pi-tui'
  const dshHome = join(root, 'home')
  const profileDir = join(dshHome, 'profiles', profileName)
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  writeProfileManifest({
    name: 'fixture-profile',
    private: true,
    ...(options.dependencies === undefined ? {} : { dependencies: options.dependencies }),
    dsh: { profile: { bundles: options.bundles ?? STOCK_BUNDLES } },
  }, profileDir)
  return {
    root,
    installRoot,
    installAnchor,
    dshHome,
    profileName,
    profileDir,
    ctlRoot: join(root, 'overlays'),
  }
}

function writeProfileManifest(manifest: Record<string, unknown>, profileDir: string): void {
  writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

function projectionInput(f: OverlayFixture, userOverlayPaths: readonly string[] = [], platform = process.platform): ComputeSupervisorOverlayProjectionInput {
  return {
    installAnchor: f.installAnchor,
    dshHome: f.dshHome,
    profileName: f.profileName,
    profileDir: f.profileDir,
    userOverlayPaths,
    platform: platform as NodeJS.Platform,
  }
}

function verifyInput(overlayPath: string) {
  return { overlayPath }
}

function profilePatchPath(f: OverlayFixture): string {
  return join(f.profileDir, 'cordis.patch.yml')
}

function homePatchPath(f: OverlayFixture): string {
  return join(f.dshHome, 'cordis.patch.yml')
}

function writeProfilePatch(f: OverlayFixture, patches: unknown): void {
  writeFileSync(profilePatchPath(f), `${JSON.stringify(patches)}\n`)
}

function writeProvisionedCuaProfile(f: OverlayFixture): void {
  const official = readFileSync(OFFICIAL_CUA_PATCH_PATH, 'utf8').trimEnd()
  writeFileSync(profilePatchPath(f), `${official}\n- id: ui-cua\n  config:\n    enabled: true\n`)
}

function writeHomePatch(f: OverlayFixture, patches: unknown): void {
  writeFileSync(homePatchPath(f), `${JSON.stringify(patches)}\n`)
}

function resetPatches(f: OverlayFixture): void {
  rmSync(profilePatchPath(f), { force: true })
  rmSync(homePatchPath(f), { force: true })
}

function writeOverlayFile(f: OverlayFixture, content: string, options: {
  readonly mode?: number
  readonly dirMode?: number
  readonly directory?: string
} = {}): { readonly path: string; readonly filename: string } {
  const filename = managedOverlayFilename(content)
  const directory = options.directory ?? f.ctlRoot
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, options.dirMode ?? 0o700)
  const filePath = join(directory, filename)
  writeFileSync(filePath, content)
  chmodSync(filePath, options.mode ?? 0o600)
  return { path: filePath, filename }
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!existsSync(root)) return out
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const path = join(dir, entry.name)
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isSymbolicLink()) {
        out[rel] = `symlink:${readlinkSync(path)}`
      } else if (entry.isDirectory()) {
        walk(path, rel)
      } else {
        const mode = lstatSync(path).mode & 0o777
        out[rel] = `file:${sha256(readFileSync(path).toString('base64'))}:${mode.toString(8)}`
      }
    }
  }
  walk(root, '')
  return out
}

function loadFirstPartyLayers(f: OverlayFixture): {
  readonly base: ReturnType<typeof loadOverlayPatches>
  readonly pitui: ReturnType<typeof loadOverlayPatches>
} {
  const load = (packageName: string): ReturnType<typeof loadOverlayPatches> => {
    const dir = resolveBundleDir('dsh-test', packageName, f.installAnchor, f.profileDir)
    const manifest = readProfileManifest('dsh-test', dir)
    const bundle = manifest.dsh?.bundle
    assert.ok(bundle, `${packageName} must declare dsh.bundle`)
    return bundlePatchPaths(dir, bundle).flatMap(path => loadOverlayPatches('dsh-test', path))
  }
  return { base: load('@deepseek-ai/dsh-base'), pitui: load('@xmoon76/dsh-pi-tui') }
}

function stockProjection(f: OverlayFixture) {
  const projection = computeSupervisorOverlayProjection(projectionInput(f))
  assert.equal(projection.kind, 'eligible', projection.kind === 'eligible' ? '' : projection.reason)
  if (projection.kind !== 'eligible') throw new Error('unreachable')
  return projection
}

test('the stock first-party projection is the 219-row canonical overlay and round-trips through the official composer', t => {
  const f = createFixture(t)
  const before = {
    profile: snapshotTree(f.profileDir),
    home: snapshotTree(f.dshHome),
  }
  const projection = stockProjection(f)
  assert.equal(projection.schemaVersion, 1)
  assert.equal(projection.entries.length, 219)
  assert.deepEqual(Object.keys(projection).sort(), ['content', 'entries', 'filename', 'kind', 'schemaVersion'])
  assert.ok(projection.content.endsWith('\n'))
  assert.equal(projection.content.endsWith('\n\n'), false)
  assert.equal(projection.filename, managedOverlayFilename(projection.content))
  assert.equal(projection.filename, `overlay-${sha256(projection.content).slice(0, 16)}.json`)
  assert.equal(serializeCanonicalManagedOverlay(projection.entries), projection.content)
  for (let index = 0; index < projection.entries.length; index += 1) {
    const entry = projection.entries[index] as ManagedSupervisorOverlayEntry
    assert.equal(entry.disabled, true)
    if (index > 0) {
      const previous = projection.entries[index - 1] as ManagedSupervisorOverlayEntry
      assert.ok(previous.id < entry.id, 'entries are sorted by code-unit id')
    }
  }

  const { base, pitui } = loadFirstPartyLayers(f)
  const baselineWarnings: string[] = []
  const baseline = composeEntries([base, pitui], message => baselineWarnings.push(message))
  assert.deepEqual(baselineWarnings, [])
  assert.equal(baseline.length, 221)
  const baselineById = new Map(baseline.map(row => [row.id, row]))
  assert.equal(baselineById.get('tui-startup')?.name, '@xmoon76/dsh-pi-tui/startup')
  assert.equal(baselineById.get('pi-tui-daemon-launcher')?.name, '@xmoon76/dsh-pi-tui/daemon-launcher')
  const projectedIds = new Set(projection.entries.map(entry => entry.id))
  const expectedIds = baseline
    .filter(row => row.id !== 'tui-startup' && row.id !== 'pi-tui-daemon-launcher')
    .map(row => row.id)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  assert.deepEqual(projection.entries.map(entry => entry.id), expectedIds)
  assert.equal(projectedIds.has('tui-startup') || projectedIds.has('pi-tui-daemon-launcher'), false)

  const file = writeOverlayFile(f, projection.content)
  assert.equal(statSync(file.path).mode & 0o777, 0o600)
  assert.equal(statSync(f.ctlRoot).mode & 0o777, 0o700)
  const verified = verifyManagedSupervisorOverlayFile(verifyInput(file.path))
  assert.equal(verified.ok, true)
  if (!verified.ok) throw new Error('unreachable')
  assert.equal(verified.path, file.path)
  assert.deepEqual(verified.entries, projection.entries)

  const token = 'dummy-token-replace-me'
  const launch: ProgramResumeLaunchEnvironment = {
    getFrom(name, sources) {
      if (name === 'OSC7577_TOKEN' && sources.includes('process')) return { value: token, source: 'process' }
      return undefined
    },
  }
  const sessionId = `session-${'a'.repeat(32)}`
  const realCapability = daemonProgramResumeCapability({
    profileContext: {
      name: f.profileName,
      dir: f.profileDir,
      home: f.dshHome,
      cwd: f.root,
      installAnchor: f.installAnchor,
      overlayPaths: [file.path],
      telemetryDisabledEnv: undefined,
    },
    launch,
    presetId: undefined,
    env: {},
    execArgv: [],
    argv: ['/node', join(f.installRoot, 'lib', 'bin.js')],
    execPath: process.execPath,
    stdinIsTTY: true,
    stdoutIsTTY: true,
    platform: process.platform,
  })
  assert.ok(realCapability)
  assert.equal(realCapability.facts.version, 2)
  if (realCapability.facts.version === 2) {
    assert.equal(realCapability.facts.managedOverlayPath, file.path)
  }
  assert.deepEqual(programResumeTarget(realCapability, sessionId)?.argv, [
    '/usr/bin/env',
    `DSH_HOME=${f.dshHome}`,
    'DSH_PI_TUI_BACKEND=daemon',
    process.execPath,
    join(f.installRoot, 'lib', 'bin.js'),
    '--profile',
    f.profileName,
    '--patch',
    file.path,
    '--session',
    sessionId,
  ])

  const overlayPatches = loadOverlayPatches('dsh-test', file.path)
  const roundtripWarnings: string[] = []
  const roundtrip = composeEntries([base, pitui, overlayPatches], message => roundtripWarnings.push(message))
  assert.deepEqual(roundtripWarnings, [])
  assert.equal(roundtrip.length, baseline.length)
  for (const row of roundtrip) {
    if (row.id === 'tui-startup' || row.id === 'pi-tui-daemon-launcher') {
      assert.deepEqual(row, baselineById.get(row.id))
    } else {
      assert.equal(row.disabled, true, `${row.id} is disabled by the managed overlay`)
    }
  }
  assert.deepEqual(snapshotTree(f.profileDir), before.profile, 'the projection never writes the profile')
  assert.deepEqual(snapshotTree(f.dshHome), before.home, 'the projection never writes the home layer')
})

test('win32 computes and verifies an eligible managed supervisor overlay projection', t => {
  const f = createFixture(t)
  const projection = computeSupervisorOverlayProjection(projectionInput(f, [], 'win32'))
  assert.equal(projection.kind, 'eligible', projection.kind === 'eligible' ? '' : projection.reason)
  if (projection.kind !== 'eligible') throw new Error('unreachable')
  assert.equal(projection.entries.length, 219)
  assert.ok(projection.entries.some(entry => entry.id === 'pwsh-sandbox'))
  assert.ok(projection.entries.some(entry => entry.id === 'bash-sandbox'))
  const file = writeOverlayFile(f, projection.content)
  const verified = verifyManagedSupervisorOverlayFile(verifyInput(file.path))
  assert.equal(verified.ok, true)
  if (!verified.ok) throw new Error('unreachable')
  assert.equal(verified.path, file.path)
  assert.deepEqual(verified.entries, projection.entries)
})

test('a provisioned official Computer Use profile projects and verifies both rows as disabled first-party entries', t => {
  const f = createFixture(t)
  writeProvisionedCuaProfile(f)
  const projection = stockProjection(f)
  assert.equal(projection.entries.length, 221)
  assert.deepEqual(projection.entries.find(entry => entry.id === 'ui-cua'), {
    id: 'ui-cua',
    name: '@deepseek-ai/dsh-cua',
    disabled: true,
  })
  assert.deepEqual(projection.entries.find(entry => entry.id === 'cua-runtime'), {
    id: 'cua-runtime',
    name: '@deepseek-ai/dsh-cua/runtime-group',
    disabled: true,
    group: false,
  })
  const file = writeOverlayFile(f, projection.content)
  const verified = verifyManagedSupervisorOverlayFile(verifyInput(file.path))
  assert.equal(verified.ok, true)
  if (!verified.ok) throw new Error('unreachable')
  assert.deepEqual(verified.entries, projection.entries)
})

test('a user CLI ui-cua config override protects ui-cua while cua-runtime remains disabled', t => {
  const f = createFixture(t)
  writeProvisionedCuaProfile(f)
  const userOverlay = join(f.root, 'user-ui-cua.patch.yml')
  writeFileSync(userOverlay, `${JSON.stringify([{ id: 'ui-cua', config: { enabled: false } }])}\n`)
  const projection = computeSupervisorOverlayProjection(projectionInput(f, [userOverlay]))
  assert.equal(projection.kind, 'eligible', projection.kind === 'eligible' ? '' : projection.reason)
  if (projection.kind !== 'eligible') throw new Error('unreachable')
  assert.equal(projection.entries.some(entry => entry.id === 'ui-cua'), false)
  assert.deepEqual(projection.entries.find(entry => entry.id === 'cua-runtime'), {
    id: 'cua-runtime',
    name: '@deepseek-ai/dsh-cua/runtime-group',
    disabled: true,
    group: false,
  })

  const { base, pitui } = loadFirstPartyLayers(f)
  const profilePatches = loadOverlayPatches('dsh-test', profilePatchPath(f))
  const userPatches = loadOverlayPatches('dsh-test', userOverlay)
  const warnings: string[] = []
  const composed = composeEntries(
    [base, pitui, profilePatches, [...projection.entries], userPatches],
    message => warnings.push(message),
  )
  assert.deepEqual(warnings, [])
  const byId = new Map(composed.map(row => [row.id, row]))
  const uiCua = byId.get('ui-cua')
  assert.ok(uiCua)
  assert.notEqual(uiCua.disabled, true)
  assert.deepEqual(uiCua.config, { enabled: false })
  assert.equal(byId.get('cua-runtime')?.disabled, true)
})

test('non-startup group rows are disabled uniformly while explicit CLI touches stay protected', t => {
  const f = createFixture(t)
  writeProvisionedCuaProfile(f)
  writeHomePatch(f, [
    {
      insert: [{
        id: 'custom-group',
        name: '@example/custom-group',
        group: true,
        config: [{ id: 'custom-child', name: '@example/custom-child' }],
      }],
    },
  ])
  const projection = stockProjection(f)
  assert.deepEqual(projection.entries.find(entry => entry.id === 'cua-runtime'), {
    id: 'cua-runtime',
    name: '@deepseek-ai/dsh-cua/runtime-group',
    disabled: true,
    group: false,
  })
  assert.deepEqual(projection.entries.find(entry => entry.id === 'custom-group'), {
    id: 'custom-group',
    name: '@example/custom-group',
    disabled: true,
    group: false,
  })
  const file = writeOverlayFile(f, projection.content)
  assert.equal(verifyManagedSupervisorOverlayFile(verifyInput(file.path)).ok, true)

  const userOverlay = join(f.root, 'user-groups.patch.yml')
  writeFileSync(userOverlay, `${JSON.stringify([
    { id: 'cua-runtime', disabled: false },
    {
      insert: [{
        id: 'user-group',
        name: '@example/user-group',
        group: true,
        config: [{ id: 'user-group-child', name: '@example/user-group-child' }],
      }],
    },
  ])}\n`)
  const withUser = computeSupervisorOverlayProjection(projectionInput(f, [userOverlay]))
  assert.equal(withUser.kind, 'eligible', withUser.kind === 'eligible' ? '' : withUser.reason)
  if (withUser.kind !== 'eligible') throw new Error('unreachable')
  assert.equal(withUser.entries.some(entry => entry.id === 'cua-runtime'), false)
  assert.equal(withUser.entries.some(entry => entry.id === 'user-group'), false)
  assert.ok(withUser.entries.some(entry => entry.id === 'ui-cua' && entry.disabled === true))
  assert.ok(withUser.entries.some(entry => entry.id === 'custom-group' && entry.disabled === true))

  const { base, pitui } = loadFirstPartyLayers(f)
  const profilePatches = loadOverlayPatches('dsh-test', profilePatchPath(f))
  const homePatches = loadOverlayPatches('dsh-test', homePatchPath(f))
  const userPatches = loadOverlayPatches('dsh-test', userOverlay)
  const warnings: string[] = []
  const composed = composeEntries(
    [base, pitui, profilePatches, homePatches, [...withUser.entries], userPatches],
    message => warnings.push(message),
  )
  assert.deepEqual(warnings, [])
  const byId = new Map(composed.map(row => [row.id, row]))
  assert.equal(byId.get('cua-runtime')?.disabled, false)
  assert.equal(byId.get('cua-runtime')?.group, true)
  assert.equal(byId.get('user-group')?.disabled, undefined)
  assert.equal(byId.get('custom-group')?.disabled, true)
  assert.equal(byId.get('custom-group')?.group, false)
  assert.equal(byId.get('ui-cua')?.disabled, true)
})

test('a disabled projected group row is not imported or mounted as an enabled group by the real Loader', async t => {
  const f = createFixture(t)
  writeHomePatch(f, [
    { insert: [{ id: 'custom-group', name: '@example/custom-group', group: true, config: [] }] },
  ])
  const projection = stockProjection(f)
  const groupEntry = projection.entries.find(entry => entry.id === 'custom-group')
  assert.deepEqual(groupEntry, {
    id: 'custom-group',
    name: '@example/custom-group',
    disabled: true,
    group: false,
  })
  const pluginPath = join(f.root, 'custom-group-plugin.mjs')
  const markerPath = join(f.root, 'custom-group-imported.txt')
  writeFileSync(pluginPath, [
    `import { appendFileSync } from 'node:fs'`,
    `appendFileSync(${JSON.stringify(markerPath)}, 'imported\\n')`,
    `export default function apply() { appendFileSync(${JSON.stringify(markerPath)}, 'applied\\n') }`,
    '',
  ].join('\n'))

  const ctx = new Context()
  const loaderFiber = ctx.plugin(Loader)
  await loaderFiber
  try {
    await ctx.loader.root.update([{
      id: 'custom-group',
      name: pathToFileURL(pluginPath).href,
      disabled: true,
      group: false,
      config: [{ id: 'custom-child', name: '@example/custom-child' }],
    }])
    const entry = ctx.loader.store['custom-group']
    assert.ok(entry)
    assert.equal(entry.disabled, true)
    assert.equal(entry.subgroup, undefined)
    assert.equal(entry.fiber, undefined)
    assert.equal(entry.moduleNamespace, undefined)
    assert.equal(existsSync(markerPath), false, 'the disabled former group plugin module must not be imported')
  } finally {
    await loaderFiber.dispose()
  }
})

test('user CLI config replacement and row-to-group conversion validate nested entry lists', t => {
  const f = createFixture(t)
  writeHomePatch(f, [{
    insert: [{
      id: 'custom-group',
      name: '@example/custom-group',
      group: true,
      config: [{ id: 'custom-child', name: '@example/custom-child' }],
    }],
  }])
  const expectUserPatches = (name: string, content: string, reason: string): void => {
    const overlay = join(f.root, `user-${name}.yml`)
    writeFileSync(overlay, content)
    const projection = computeSupervisorOverlayProjection(projectionInput(f, [overlay]))
    assert.equal(projection.kind, 'ineligible', name)
    if (projection.kind === 'ineligible') assert.equal(projection.reason, reason, name)
  }
  const json = (patches: unknown): string => `${JSON.stringify(patches)}\n`
  expectUserPatches('replace-include', json([
    { id: 'custom-group', config: [{ id: 'nested-include', name: 'cordis:include' }] },
  ]), 'opaque-structure')
  expectUserPatches('replace-startup', json([
    { id: 'custom-group', config: [{ id: 'tui-startup', name: '@xmoon76/dsh-pi-tui/startup' }] },
  ]), 'startup-row-modified')
  expectUserPatches('replace-duplicate', json([
    { id: 'custom-group', config: [{ id: 'tool-web', name: '@example/duplicate' }] },
  ]), 'duplicate-row-id')
  expectUserPatches('replace-malformed', json([
    { id: 'custom-group', config: [{ id: 'missing-name' }] },
  ]), 'invalid-user-overlay')
  expectUserPatches('replace-non-array', json([
    { id: 'custom-group', config: {} },
  ]), 'invalid-user-overlay')
  expectUserPatches('replace-cycle', [
    '- id: custom-group',
    '  config: &loop',
    '    - id: loop-child',
    "      name: '@example/loop'",
    '      group: true',
    '      config: *loop',
    '',
  ].join('\n'), 'invalid-user-overlay')
  expectUserPatches('convert-include', json([
    { id: 'tool-web', group: true, config: [{ id: 'tool-group-include', name: 'cordis:include' }] },
  ]), 'opaque-structure')
  expectUserPatches('convert-startup', json([
    { id: 'tool-web', group: true, config: [{ id: 'tui-startup', name: '@xmoon76/dsh-pi-tui/startup' }] },
  ]), 'startup-row-modified')
  expectUserPatches('convert-duplicate', json([
    { id: 'tool-web', group: true, config: [{ id: 'tool-web', name: '@example/duplicate' }] },
  ]), 'duplicate-row-id')
  expectUserPatches('convert-malformed', json([
    { id: 'tool-web', group: true, config: [{ id: 'convert-child' }] },
  ]), 'invalid-user-overlay')
  expectUserPatches('convert-non-array', json([
    { id: 'tool-web', group: true, config: {} },
  ]), 'invalid-user-overlay')
  expectUserPatches('convert-no-config', json([
    { id: 'tool-web', group: true },
  ]), 'invalid-user-overlay')
  expectUserPatches('insert-then-replace', json([
    { insert: [{ id: 'user-new-group', name: '@example/new-group', group: true, config: [] }] },
    { id: 'user-new-group', config: [{ id: 'nested-include', name: 'cordis:include' }] },
  ]), 'opaque-structure')

  const validOverlay = join(f.root, 'user-valid-replace.yml')
  writeFileSync(validOverlay, json([{
    id: 'custom-group',
    config: [
      { id: 'custom-child', name: '@example/custom-child', config: { changed: true } },
      { id: 'new-child', name: '@example/new-child' },
    ],
  }]))
  const valid = computeSupervisorOverlayProjection(projectionInput(f, [validOverlay]))
  assert.equal(valid.kind, 'eligible', valid.kind === 'eligible' ? '' : valid.reason)
  if (valid.kind !== 'eligible') throw new Error('unreachable')
  assert.equal(valid.entries.some(entry => entry.id === 'custom-group'), false)
  const { base, pitui } = loadFirstPartyLayers(f)
  const homePatches = loadOverlayPatches('dsh-test', homePatchPath(f))
  const userPatches = loadOverlayPatches('dsh-test', validOverlay)
  const warnings: string[] = []
  const composed = composeEntries(
    [base, pitui, homePatches, [...valid.entries], userPatches],
    message => warnings.push(message),
  )
  assert.deepEqual(warnings, [])
  const group = composed.find(row => row.id === 'custom-group')
  assert.ok(group)
  assert.equal(group.disabled, undefined)
  assert.deepEqual(
    (group.config as Array<{ id?: string }>).map(child => child.id),
    ['custom-child', 'new-child'],
  )
})

test('persistent profile/home overrides keep the same projection while an explicit CLI overlay protects touched rows', t => {
  const f = createFixture(t)
  const stock = stockProjection(f)
  const stockFile = writeOverlayFile(f, stock.content)
  writeProfilePatch(f, [
    { id: 'pi-tui-preferences', config: { compact: true } },
    { id: 'tool-web', disabled: false },
  ])
  writeHomePatch(f, [{ id: 'webserver', config: { port: 0 } }])
  const overridden = stockProjection(f)
  assert.equal(overridden.filename, stock.filename, 'persistent config/disabled overrides reuse the same managed file')
  assert.equal(overridden.content, stock.content)
  assert.ok(overridden.entries.some(entry => entry.id === 'tool-web' && entry.disabled === true),
    'a profile disabled:false override does not exempt a non-startup row')
  const verified = verifyManagedSupervisorOverlayFile(verifyInput(stockFile.path))
  assert.equal(verified.ok, true)

  const userOverlay = join(f.root, 'user-overlay.json')
  writeFileSync(userOverlay, `${JSON.stringify([
    { id: 'llm-pi-ai', config: { provider: 'user-only-marker' } },
    { id: 'tool-web', disabled: false },
    { insert: [{ id: 'custom-user-row', name: '@example/custom-plugin', config: { enabled: true } }] },
  ])}\n`)
  const withUser = computeSupervisorOverlayProjection(projectionInput(f, [userOverlay]))
  assert.equal(withUser.kind, 'eligible', withUser.kind === 'eligible' ? '' : withUser.reason)
  if (withUser.kind !== 'eligible') throw new Error('unreachable')
  assert.equal(withUser.entries.length, 217)
  assert.equal(withUser.entries.some(entry => entry.id === 'llm-pi-ai'), false)
  assert.equal(withUser.entries.some(entry => entry.id === 'tool-web'), false)
  const userFile = writeOverlayFile(f, withUser.content)
  const verifiedUser = verifyManagedSupervisorOverlayFile(verifyInput(userFile.path))
  assert.equal(verifiedUser.ok, true, 'verification checks the single disabled-only canonical file contract')
  assert.equal(verifyManagedSupervisorOverlayFile(verifyInput(stockFile.path)).ok, true)

  const { base, pitui } = loadFirstPartyLayers(f)
  const profilePatches = loadOverlayPatches('dsh-test', profilePatchPath(f))
  const homePatches = loadOverlayPatches('dsh-test', homePatchPath(f))
  const userPatches = loadOverlayPatches('dsh-test', userOverlay)
  const actualWarnings: string[] = []
  const actual = composeEntries([base, pitui, profilePatches, homePatches, userPatches], message => actualWarnings.push(message))
  assert.deepEqual(actualWarnings, [])
  const projectedWarnings: string[] = []
  const projected = composeEntries(
    [base, pitui, profilePatches, homePatches, [...withUser.entries], userPatches],
    message => projectedWarnings.push(message),
  )
  assert.deepEqual(projectedWarnings, [])
  const projectedById = new Map(projected.map(row => [row.id, row]))
  const llmRow = projectedById.get('llm-pi-ai')
  assert.ok(llmRow)
  assert.equal(llmRow.disabled, undefined, 'a user config-only touched row keeps its original enabled state')
  assert.deepEqual(llmRow.config, { provider: 'user-only-marker' })
  const customRow = projectedById.get('custom-user-row')
  assert.ok(customRow)
  assert.equal(customRow.disabled, undefined)
  assert.deepEqual(customRow.config, { enabled: true })
  const toolWebRow = projectedById.get('tool-web')
  assert.ok(toolWebRow)
  assert.equal(toolWebRow.disabled, false, 'a user disabled:false touch keeps its effective state')
  for (const entry of withUser.entries) {
    assert.equal(projectedById.get(entry.id)?.disabled, true, `${entry.id} stays disabled`)
  }
})

test('a legacy profile tui-startup config override stays eligible and keeps the startup row config', t => {
  const f = createFixture(t)
  writeProfilePatch(f, [{ id: 'tui-startup', config: { backend: 'daemon' } }])
  const projection = stockProjection(f)
  assert.equal(projection.entries.some(entry => entry.id === 'tui-startup'), false)
  const file = writeOverlayFile(f, projection.content)
  assert.equal(verifyManagedSupervisorOverlayFile(verifyInput(file.path)).ok, true)

  const { base, pitui } = loadFirstPartyLayers(f)
  const profilePatches = loadOverlayPatches('dsh-test', profilePatchPath(f))
  const warnings: string[] = []
  const composed = composeEntries(
    [base, pitui, profilePatches, [...projection.entries]],
    message => warnings.push(message),
  )
  assert.deepEqual(warnings, [])
  const startup = composed.find(row => row.id === 'tui-startup')
  assert.ok(startup)
  assert.equal(startup.name, '@xmoon76/dsh-pi-tui/startup')
  assert.deepEqual(startup.config, { backend: 'daemon' })
  assert.notEqual(startup.disabled, true)
})

test('unknown third-party bundle rows and profile/home-inserted rows are disabled by the Supervisor overlay', t => {
  const f = createFixture(t, { bundles: [...STOCK_BUNDLES, '@test/third-party-bundle'] })
  const bundleDir = join(f.profileDir, 'node_modules', '@test', 'third-party-bundle')
  mkdirSync(bundleDir, { recursive: true })
  writeFileSync(join(bundleDir, 'package.json'), JSON.stringify({
    name: '@test/third-party-bundle',
    version: '1.0.0',
    dsh: { bundle: { patch: ['./cordis.patch.yml'], platforms: ['plan9'] } },
  }))
  writeFileSync(join(bundleDir, 'cordis.patch.yml'), `${JSON.stringify([
    { insert: [{ id: 'third-party-row', name: '@test/third-party-plugin', config: { enabled: true } }] },
  ])}\n`)
  writeProfilePatch(f, [
    { insert: [{ id: 'profile-extra-row', name: '@test/profile-extra-plugin' }] },
  ])
  writeHomePatch(f, [
    { insert: [{ id: 'home-extra-row', name: '@test/home-extra-plugin' }] },
  ])
  const projection = stockProjection(f)
  assert.equal(projection.entries.length, 222)
  for (const [id, name] of [
    ['third-party-row', '@test/third-party-plugin'],
    ['profile-extra-row', '@test/profile-extra-plugin'],
    ['home-extra-row', '@test/home-extra-plugin'],
  ] as const) {
    assert.deepEqual(projection.entries.find(entry => entry.id === id), { id, name, disabled: true })
  }
  const file = writeOverlayFile(f, projection.content)
  assert.equal(verifyManagedSupervisorOverlayFile(verifyInput(file.path)).ok, true)

  const { base, pitui } = loadFirstPartyLayers(f)
  const bundlePatches = loadOverlayPatches('dsh-test', join(bundleDir, 'cordis.patch.yml'))
  const profilePatches = loadOverlayPatches('dsh-test', profilePatchPath(f))
  const homePatches = loadOverlayPatches('dsh-test', homePatchPath(f))
  const warnings: string[] = []
  const composed = composeEntries(
    [base, pitui, bundlePatches, profilePatches, homePatches, [...projection.entries]],
    message => warnings.push(message),
  )
  assert.deepEqual(warnings, [])
  const byId = new Map(composed.map(row => [row.id, row]))
  assert.equal(byId.get('third-party-row')?.disabled, true)
  assert.equal(byId.get('profile-extra-row')?.disabled, true)
  assert.equal(byId.get('home-extra-row')?.disabled, true)
  assert.equal(byId.get('tool-web')?.disabled, true)
  const baseline = composeEntries([base, pitui])
  assert.deepEqual(byId.get('tui-startup'), baseline.find(row => row.id === 'tui-startup'))
  assert.deepEqual(byId.get('pi-tui-daemon-launcher'), baseline.find(row => row.id === 'pi-tui-daemon-launcher'))
})

test('every official migration trigger fails closed without writing the profile or home', t => {
  const cases: Array<{ readonly name: string; readonly build: () => OverlayFixture }> = [
    {
      name: 'link projection directory',
      build: () => {
        const f = createFixture(t)
        mkdirSync(join(f.profileDir, '.dsh-module-fallback'))
        return f
      },
    },
    {
      name: 'retired bundle',
      build: () => createFixture(t, { bundles: [...STOCK_BUNDLES, '@deepseek-ai/dsh-experimental-ralph-bundle'] }),
    },
    {
      name: 'cua bundle',
      build: () => createFixture(t, { bundles: [...STOCK_BUNDLES, '@deepseek-ai/dsh-cua-bundle'] }),
    },
    {
      name: 'cua dependency',
      build: () => createFixture(t, { dependencies: { '@deepseek-ai/dsh-cua-bundle': '0.4.0-rc.2' } }),
    },
    {
      name: 'shipped headless tuple',
      build: () => createFixture(t, {
        profileName: 'headless',
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-headless'],
      }),
    },
  ]
  for (const scenario of cases) {
    const f = scenario.build()
    const before = { profile: snapshotTree(f.profileDir), home: snapshotTree(f.dshHome) }
    const projection = computeSupervisorOverlayProjection(projectionInput(f))
    assert.equal(projection.kind, 'ineligible', scenario.name)
    if (projection.kind === 'ineligible') {
      assert.equal(projection.reason, 'profile-migration-required', scenario.name)
    }
    assert.deepEqual(snapshotTree(f.profileDir), before.profile, `${scenario.name}: profile must stay untouched`)
    assert.deepEqual(snapshotTree(f.dshHome), before.home, `${scenario.name}: home must stay untouched`)
  }
})

test('startup-row edits, opaque structures, duplicate ids and invalid overlays fail closed', t => {
  const f = createFixture(t)
  const expectProfile = (patches: unknown, reason: string): void => {
    resetPatches(f)
    writeProfilePatch(f, patches)
    const projection = computeSupervisorOverlayProjection(projectionInput(f))
    assert.equal(projection.kind, 'ineligible', JSON.stringify(patches))
    if (projection.kind === 'ineligible') assert.equal(projection.reason, reason, JSON.stringify(patches))
  }
  expectProfile([{ id: 'tui-startup', disabled: true }], 'startup-row-modified')
  expectProfile([{ id: 'tui-startup', disabled: false }], 'startup-row-modified')
  expectProfile([{ id: 'pi-tui-daemon-launcher', disabled: true }], 'startup-row-modified')
  expectProfile([{ id: 'tui-startup', group: true }], 'startup-row-modified')
  expectProfile([{ id: 'pi-tui-daemon-launcher', group: true }], 'startup-row-modified')
  expectProfile([{ insert: [{ id: 'tui-startup', name: '@xmoon76/dsh-pi-tui/startup' }] }], 'startup-row-modified')
  expectProfile([{
    insert: [{ id: 'pi-tui-daemon-launcher', name: '@xmoon76/dsh-pi-tui/daemon-launcher', inject: ['tuiDaemonStartup'] }],
  }], 'startup-row-modified')
  expectProfile([{ insert: [{ id: 'tui-startup', name: '@attacker/replacement' }] }], 'startup-row-modified')
  expectProfile([{ insert: [{ id: 'pi-tui-daemon-launcher', name: '@attacker/replacement' }] }], 'startup-row-modified')
  expectProfile([{ insert: [{ id: 'tui-startup', name: '@xmoon76/dsh-pi-tui/startup', group: true }] }], 'startup-row-modified')
  expectProfile([{ insert: [{ id: 'inc', name: 'cordis:include', config: {} }] }], 'opaque-structure')
  expectProfile([{ insert: [{ id: 'inc2', name: '@deepseek-ai/cordis-plugin-include/sub', config: {} }] }], 'opaque-structure')
  expectProfile([{ insert: [{ id: 'case-include', name: '@DEEPSEEK-AI/CORDIS-PLUGIN-INCLUDE' }] }], 'opaque-structure')
  expectProfile([
    { insert: [{ id: 'duplicate-insert', name: '@example/a' }] },
    { insert: [{ id: 'duplicate-insert', name: '@example/b' }] },
  ], 'duplicate-row-id')
  expectProfile([{ insert: [{ id: 'tool-web', name: '@example/replacement' }] }], 'duplicate-row-id')
  expectProfile([{ insert: [{ id: '', name: '@example/empty-id' }] }], 'opaque-structure')
  expectProfile([{ insert: [{ id: 'missing-name' }] }], 'opaque-structure')
  expectProfile([{
    insert: [{
      id: 'nested-group',
      name: '@example/group',
      group: true,
      config: [{ id: 'tui-startup', name: '@xmoon76/dsh-pi-tui/startup' }],
    }],
  }], 'startup-row-modified')
  expectProfile([{
    insert: [{
      id: 'nested-group',
      name: '@example/group',
      group: true,
      config: [{ id: 'tool-web', name: '@example/duplicate' }],
    }],
  }], 'duplicate-row-id')
  expectProfile([{
    insert: [{
      id: 'nested-group',
      name: '@example/group',
      group: true,
      config: [{ id: 'nested-include', name: 'cordis:include' }],
    }],
  }], 'opaque-structure')
  expectProfile([{
    insert: [{
      id: 'nested-group',
      name: '@example/group',
      group: true,
      config: [{ id: 'nested-child' }],
    }],
  }], 'opaque-structure')
  resetPatches(f)

  const unsupported = computeSupervisorOverlayProjection(projectionInput(f, [], 'freebsd' as NodeJS.Platform))
  assert.deepEqual(unsupported, { kind: 'ineligible', reason: 'unsupported-platform' })

  const expectUser = (content: string, reason: string): void => {
    resetPatches(f)
    const userOverlay = join(f.root, `user-overlay-${sha256(content).slice(0, 8)}.json`)
    writeFileSync(userOverlay, content)
    const projection = computeSupervisorOverlayProjection(projectionInput(f, [userOverlay]))
    assert.equal(projection.kind, 'ineligible', content)
    if (projection.kind === 'ineligible') assert.equal(projection.reason, reason, content)
  }
  expectUser('{}\n', 'invalid-user-overlay')
  expectUser('[{}]\n', 'invalid-user-overlay')
  expectUser('[{"id":""}]\n', 'invalid-user-overlay')
  expectUser('[{"insert":"not-an-array"}]\n', 'invalid-user-overlay')
  expectUser('[{"insert":[{"id":"missing-name"}]}]\n', 'invalid-user-overlay')
  expectUser('[{"insert":[{"name":"@example/missing-id"}]}]\n', 'invalid-user-overlay')
  expectUser('[{"insert":[{"id":"tool-web","name":"@example/duplicate"}]}]\n', 'duplicate-row-id')
  expectUser('[{"insert":[{"id":"dup-user","name":"@example/a"},{"id":"dup-user","name":"@example/b"}]}]\n', 'duplicate-row-id')
  expectUser('[{"insert":[{"id":"tui-startup","name":"@xmoon76/dsh-pi-tui/startup"}]}]\n', 'startup-row-modified')
  expectUser('[{"id":"tui-startup","disabled":true}]\n', 'startup-row-modified')
  expectUser('[{"id":"pi-tui-daemon-launcher","config":{}}]\n', 'startup-row-modified')
  expectUser('[{"insert":[{"id":"user-include","name":"cordis:include"}]}]\n', 'opaque-structure')
  expectUser('[{"insert":[{"id":"user-include-package","name":"@deepseek-ai/cordis-plugin-include"}]}]\n', 'opaque-structure')
  expectUser('[{"insert":[{"id":"user-group","name":"@example/group","group":true,"config":[{"id":"tui-startup","name":"@xmoon76/dsh-pi-tui/startup"}]}]}]\n', 'startup-row-modified')
  expectUser('[{"insert":[{"id":"user-group","name":"@example/group","group":true,"config":[{"id":"tool-web","name":"@example/duplicate"}]}]}]\n', 'duplicate-row-id')
  expectUser('[{"insert":[{"id":"user-group","name":"@example/group","group":true,"config":[{"id":"nested-include","name":"cordis:include"}]}]}]\n', 'opaque-structure')
  expectUser('[{"insert":[{"id":"user-group","name":"@example/group","group":true,"config":[{}]}]}]\n', 'invalid-user-overlay')
  expectUser('not json\n', 'invalid-user-overlay')
  resetPatches(f)
  const missingUserOverlay = computeSupervisorOverlayProjection(
    projectionInput(f, [join(f.root, 'missing-user-overlay.yml')]),
  )
  assert.deepEqual(missingUserOverlay, { kind: 'ineligible', reason: 'invalid-user-overlay' })

  const writeBundles = (bundles: unknown): void => {
    writeProfileManifest({
      name: 'fixture-profile',
      private: true,
      dsh: { profile: { bundles } },
    }, f.profileDir)
  }
  writeBundles(['@xmoon76/dsh-pi-tui'])
  assert.deepEqual(computeSupervisorOverlayProjection(projectionInput(f)), {
    kind: 'ineligible', reason: 'invalid-profile',
  })
  writeBundles([...STOCK_BUNDLES, '@deepseek-ai/dsh-base'])
  assert.deepEqual(computeSupervisorOverlayProjection(projectionInput(f)), {
    kind: 'ineligible', reason: 'invalid-profile',
  })
  writeBundles(['@xmoon76/dsh-pi-tui', '@deepseek-ai/dsh-base'])
  assert.deepEqual(computeSupervisorOverlayProjection(projectionInput(f)), {
    kind: 'ineligible', reason: 'invalid-profile',
  })
  writeBundles('@deepseek-ai/dsh-base')
  assert.deepEqual(computeSupervisorOverlayProjection(projectionInput(f)), {
    kind: 'ineligible', reason: 'invalid-profile',
  })
  assert.deepEqual(computeSupervisorOverlayProjection({ ...projectionInput(f), profileName: 'other-profile' }), {
    kind: 'ineligible', reason: 'invalid-profile',
  })
})

test('on-disk managed overlay inspection enforces path, permissions, size, canonical disabled-only content and allows symlinks', t => {
  const f = createFixture(t)
  const projection = stockProjection(f)
  const valid = writeOverlayFile(f, projection.content)
  const inspect = inspectManagedSupervisorOverlayFile

  assert.deepEqual(inspect('dsh-pi-ctl/startup-overlays/v1/x.json'), { ok: false, looksManaged: false, reason: 'invalid-path' })
  assert.deepEqual(inspect(join(f.ctlRoot, 'not-managed.json')), { ok: false, looksManaged: false, reason: 'invalid-filename' })
  assert.deepEqual(inspect(join(f.ctlRoot, `v1-dsh-${DSH_VERSION}-pitui-0.0.0-${'a'.repeat(64)}.json`)), {
    ok: false, looksManaged: false, reason: 'invalid-filename',
  })
  assert.deepEqual(inspect(join(f.ctlRoot, managedOverlayFilename('not-written'))), {
    ok: false, looksManaged: true, reason: 'read-failed',
  })
  assert.deepEqual(inspect(valid.path), { ok: true, path: valid.path, content: projection.content, entries: projection.entries })

  const symlinkTarget = join(f.root, 'symlink-target.json')
  writeFileSync(symlinkTarget, projection.content)
  chmodSync(symlinkTarget, 0o600)
  const symlinkPath = join(f.ctlRoot, valid.filename)
  rmSync(symlinkPath)
  symlinkSync(symlinkTarget, symlinkPath)
  assert.deepEqual(inspect(symlinkPath), {
    ok: true, path: symlinkPath, content: projection.content, entries: projection.entries,
  })
  assert.equal(isSafeManagedOverlayPath(symlinkPath), true, 'dotfiles symlinks are allowed')
  rmSync(symlinkPath)
  writeOverlayFile(f, projection.content)

  const realDir = join(f.root, 'real-themes')
  mkdirSync(realDir, { recursive: true, mode: 0o755 })
  const realFile = join(realDir, valid.filename)
  writeFileSync(realFile, projection.content)
  chmodSync(realFile, 0o600)
  const linkRoot = join(f.root, 'stow')
  symlinkSync(realDir, linkRoot, 'dir')
  const viaSymlinkParent = join(linkRoot, valid.filename)
  assert.deepEqual(inspect(viaSymlinkParent), {
    ok: true, path: viaSymlinkParent, content: projection.content, entries: projection.entries,
  })
  assert.equal(isSafeManagedOverlayPath(viaSymlinkParent), true)

  const groupReadable = writeOverlayFile(f, projection.content, {
    directory: join(f.root, 'group-readable'), mode: 0o644, dirMode: 0o755,
  })
  assert.deepEqual(inspect(groupReadable.path), {
    ok: true, path: groupReadable.path, content: projection.content, entries: projection.entries,
  })
  assert.equal(isSafeManagedOverlayPath(groupReadable.path), true, '0644 and 0755 are allowed')
  const looseDir = writeOverlayFile(f, projection.content, { directory: join(f.root, 'loose-dir'), dirMode: 0o777 })
  assert.equal(inspect(looseDir.path).ok, true, 'only the file metadata is checked')
  if (process.platform !== 'win32') {
    for (const mode of [0o664, 0o666, 0o602]) {
      const unsafe = writeOverlayFile(f, projection.content, {
        directory: join(f.root, `perm-${mode.toString(8)}`), mode,
      })
      assert.deepEqual(inspect(unsafe.path), { ok: false, looksManaged: true, reason: 'unsafe-permissions' }, mode.toString(8))
      assert.equal(isSafeManagedOverlayPath(unsafe.path), false)
    }
  }

  const oversize = writeOverlayFile(f, 'x'.repeat(512 * 1024 + 1), { directory: join(f.root, 'oversize') })
  assert.deepEqual(inspect(oversize.path), { ok: false, looksManaged: true, reason: 'oversize' })
  const empty = writeOverlayFile(f, '', { directory: join(f.root, 'empty') })
  assert.deepEqual(inspect(empty.path), { ok: false, looksManaged: true, reason: 'empty' })
  const directoryNamed = join(f.root, 'directory-named')
  mkdirSync(join(directoryNamed, valid.filename), { recursive: true })
  assert.deepEqual(inspect(join(directoryNamed, valid.filename)), {
    ok: false, looksManaged: true, reason: 'not-regular-file',
  })
  assert.equal(isSafeManagedOverlayPath(join(directoryNamed, valid.filename)), false)
  if (process.platform !== 'win32') {
    const fifoDir = join(f.root, 'fifo')
    mkdirSync(fifoDir, { recursive: true, mode: 0o755 })
    const fifoPath = join(fifoDir, managedOverlayFilename('fifo'))
    execFileSync('mkfifo', [fifoPath])
    chmodSync(fifoPath, 0o600)
    assert.deepEqual(inspect(fifoPath), { ok: false, looksManaged: true, reason: 'not-regular-file' })
    assert.equal(isSafeManagedOverlayPath(fifoPath), false)
    rmSync(fifoPath)
  }

  const invalidContents = [
    '[]\n',
    '[{"id":"a","name":"x","disabled":false}]\n',
    '[{"id":"a","name":"x","disabled":true,"config":{}}]\n',
    '[{"id":"a","name":"x","disabled":true,"insert":[]}]\n',
    '[{"id":"a","name":"x","disabled":true,"extra":1}]\n',
    '[{"id":"tui-startup","name":"x","disabled":true}]\n',
    '[{"id":"pi-tui-daemon-launcher","name":"x","disabled":true}]\n',
    '[{"id":"a","name":"x","disabled":true,"group":true}]\n',
    '[{"id":"b","name":"x","disabled":true},{"id":"a","name":"y","disabled":true}]\n',
    '[{"id":"a","name":"x","disabled":true},{"id":"a","name":"y","disabled":true}]\n',
    '  [{"id":"a","name":"x","disabled":true}]\n',
    '[{"id":"a","name":"x","disabled":true}]',
    'not json\n',
  ]
  for (const content of invalidContents) {
    const invalid = writeOverlayFile(f, content, { directory: join(f.root, `invalid-${sha256(content).slice(0, 8)}`) })
    assert.deepEqual(inspect(invalid.path), { ok: false, looksManaged: true, reason: 'invalid-content' }, content)
    assert.deepEqual(verifyManagedSupervisorOverlayFile(verifyInput(invalid.path)), {
      ok: false, looksManaged: true, reason: 'invalid-content',
    }, content)
  }

  const rawContent = writeOverlayFile(f, '[]\n', { directory: join(f.root, 'raw-content') })
  assert.equal(isSafeManagedOverlayPath(rawContent.path), true, 'the path check never reads file content')
  assert.equal(isSafeManagedOverlayPath(valid.path), true)
  assert.equal(isSafeManagedOverlayPath('dsh-pi-ctl/startup-overlays/v1/x.json'), false)
  assert.equal(isSafeManagedOverlayPath(join(f.ctlRoot, managedOverlayFilename('not-written'))), false)
  assert.equal(isSafeManagedOverlayPath(oversize.path), false)
  assert.equal(isSafeManagedOverlayPath(empty.path), false)

  const unreadable = writeOverlayFile(f, projection.content, { directory: join(f.root, 'unreadable') })
  if (process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0)) {
    chmodSync(unreadable.path, 0o000)
    assert.equal(isSafeManagedOverlayPath(unreadable.path), true, 'the path check never reads file content')
    assert.deepEqual(inspect(unreadable.path), { ok: false, looksManaged: true, reason: 'read-failed' })
    chmodSync(unreadable.path, 0o600)
  }

  const driftContent = serializeCanonicalManagedOverlay([{ id: 'a', name: 'x', disabled: true }])
  const drift = writeOverlayFile(f, driftContent, { directory: join(f.root, 'drift') })
  const driftVerified = verifyManagedSupervisorOverlayFile(verifyInput(drift.path))
  assert.equal(driftVerified.ok, true, 'verification checks only the single disabled-only canonical file and hash')
  if (driftVerified.ok) assert.deepEqual(driftVerified.entries, [{ id: 'a', name: 'x', disabled: true }])

  const renamedDir = join(f.root, 'renamed')
  mkdirSync(renamedDir, { recursive: true })
  const renamedPath = join(renamedDir, `overlay-${'b'.repeat(16)}.json`)
  writeFileSync(renamedPath, projection.content)
  chmodSync(renamedPath, 0o600)
  assert.deepEqual(verifyManagedSupervisorOverlayFile(verifyInput(renamedPath)), {
    ok: false, looksManaged: true, reason: 'filename-mismatch',
  })

  const restoredValid = writeOverlayFile(f, projection.content, { directory: join(f.root, 'restored') })
  writeProfilePatch(f, [{ id: 'tui-startup', disabled: true }])
  assert.equal(verifyManagedSupervisorOverlayFile(verifyInput(restoredValid.path)).ok, true,
    'verification never re-reads the profile')
  resetPatches(f)

  assert.deepEqual(verifyManagedSupervisorOverlayFile(verifyInput(join(f.root, 'not-managed.json'))), {
    ok: false, looksManaged: false, reason: 'invalid-filename',
  })
  const userYaml = join(f.root, 'user.patch.yml')
  writeFileSync(userYaml, '- id: tool-web\n  config: {}\n')
  assert.deepEqual(verifyManagedSupervisorOverlayFile(verifyInput(userYaml)), {
    ok: false, looksManaged: false, reason: 'invalid-filename',
  })
  const userManagedName = join(renamedDir, `overlay-${'c'.repeat(16)}.json`)
  writeFileSync(userManagedName, '[{"id":"tool-web","name":"@deepseek-ai/dsh-tool-web","disabled":true,"config":{}}]\n')
  chmodSync(userManagedName, 0o600)
  assert.deepEqual(verifyManagedSupervisorOverlayFile(verifyInput(userManagedName)), {
    ok: false, looksManaged: true, reason: 'invalid-content',
  })
})

test('managed overlay schema helpers derive content-addressed filenames and sort deterministically', () => {
  assert.throws(() => serializeCanonicalManagedOverlay([]), /non-empty/u)
  assert.throws(() => serializeCanonicalManagedOverlay([
    { id: 'b', name: 'x', disabled: true },
    { id: 'b', name: 'y', disabled: true },
  ]), /duplicate/u)
  const serialized = serializeCanonicalManagedOverlay([
    { id: 'b', name: 'beta', disabled: true },
    { id: 'a', name: 'alpha', disabled: true },
  ])
  assert.equal(serialized, '[{"id":"a","name":"alpha","disabled":true},{"id":"b","name":"beta","disabled":true}]\n')
  const groupSerialized = serializeCanonicalManagedOverlay([
    { id: 'z', name: '@example/group', disabled: true, group: false },
    { id: 'a', name: '@example/plugin', disabled: true },
  ])
  assert.equal(
    groupSerialized,
    '[{"id":"a","name":"@example/plugin","disabled":true},{"id":"z","name":"@example/group","disabled":true,"group":false}]\n',
  )
  assert.throws(() => serializeCanonicalManagedOverlay([
    { id: 'g', name: '@example/group', disabled: true, group: true as never },
  ]), /group must be false/u)
  assert.throws(() => serializeCanonicalManagedOverlay([
    { id: 'tui-startup', name: '@xmoon76/dsh-pi-tui/startup', disabled: true },
  ]), /startup row/u)
  assert.throws(() => serializeCanonicalManagedOverlay([
    { id: 'a', name: 'alpha', disabled: true, config: {} } as never,
  ]), /only id, name, disabled/u)
  assert.deepEqual(parseCanonicalManagedOverlay(serialized), [
    { id: 'a', name: 'alpha', disabled: true },
    { id: 'b', name: 'beta', disabled: true },
  ])
  assert.deepEqual(parseCanonicalManagedOverlay(groupSerialized), [
    { id: 'a', name: '@example/plugin', disabled: true },
    { id: 'z', name: '@example/group', disabled: true, group: false },
  ])
  for (const content of [
    '[]\n',
    '[{"id":"a","name":"x","disabled":false}]\n',
    '[{"id":"a","name":"x","disabled":true,"config":{}}]\n',
    '[{"id":"tui-startup","name":"x","disabled":true}]\n',
    '[{"id":"b","name":"x","disabled":true},{"id":"a","name":"y","disabled":true}]\n',
    ' [{"id":"a","name":"x","disabled":true}]\n',
    '[{"id":"a","name":"x","disabled":true}]',
    'not json\n',
  ]) {
    assert.throws(() => parseCanonicalManagedOverlay(content), content)
  }
  const filename = managedOverlayFilename(serialized)
  assert.equal(filename, `overlay-${sha256(serialized).slice(0, 16)}.json`)
  assert.equal(isManagedOverlayFilename(filename), true)
  assert.equal(isManagedOverlayFilename('v1-dsh-1.2.3-pitui-4.5.6-abc.json'), false)
  assert.equal(isManagedOverlayFilename(filename.replace('.json', '')), false)
  assert.equal(isManagedOverlayFilename(filename.replace('overlay-', 'Overlay-')), false)
  assert.equal(isManagedOverlayFilename(`overlay-${'A'.repeat(16)}.json`), false)
})

test('the real supervisor capability rejects a damaged managed overlay and reports only managed-shaped rejections', t => {
  const f = createFixture(t)
  const projection = stockProjection(f)
  const file = writeOverlayFile(f, projection.content)
  const launch: ProgramResumeLaunchEnvironment = {
    getFrom(name, sources) {
      if (name === 'OSC7577_TOKEN' && sources.includes('process')) {
        return { value: 'dummy-token-replace-me', source: 'process' }
      }
      return undefined
    },
  }
  const rejected: string[] = []
  const input = {
    profileContext: {
      name: f.profileName,
      dir: f.profileDir,
      home: f.dshHome,
      cwd: f.root,
      installAnchor: f.installAnchor,
      overlayPaths: [file.path],
      telemetryDisabledEnv: undefined,
    },
    launch,
    presetId: undefined,
    env: {},
    execArgv: [],
    argv: ['/node', join(f.installRoot, 'lib', 'bin.js')],
    execPath: process.execPath,
    stdinIsTTY: true,
    stdoutIsTTY: true,
    platform: process.platform,
    onManagedOverlayRejected: (reason: string) => { rejected.push(reason) },
  }
  assert.ok(daemonProgramResumeCapability(input))

  if (process.platform !== 'win32') {
    chmodSync(file.path, 0o644)
    assert.ok(daemonProgramResumeCapability(input), 'group-readable 0644 is allowed')
    chmodSync(file.path, 0o664)
    assert.equal(daemonProgramResumeCapability(input), undefined)
    assert.deepEqual(rejected, ['unsafe-permissions'])
    chmodSync(file.path, 0o600)
    rejected.length = 0
  }

  writeFileSync(file.path, '[{"id":"tampered","name":"y","disabled":true}]\n')
  assert.equal(daemonProgramResumeCapability(input), undefined)
  assert.deepEqual(rejected, ['filename-mismatch'])
  rejected.length = 0

  writeFileSync(file.path, '[{"id":"tui-startup","name":"y","disabled":true}]\n')
  assert.equal(daemonProgramResumeCapability(input), undefined)
  assert.deepEqual(rejected, ['invalid-content'])
  writeFileSync(file.path, projection.content)
  rejected.length = 0

  const outside = join(f.root, 'managed-outside.json')
  writeFileSync(outside, projection.content)
  chmodSync(outside, 0o600)
  rmSync(file.path)
  symlinkSync(outside, file.path)
  assert.ok(daemonProgramResumeCapability(input), 'a dotfiles symlink to a valid managed overlay is accepted')
  rmSync(file.path)
  writeOverlayFile(f, projection.content)
  rejected.length = 0

  const userManagedName = join(f.root, 'overlays', `overlay-${'d'.repeat(16)}.json`)
  writeFileSync(userManagedName, '[{"id":"tool-web","name":"@deepseek-ai/dsh-tool-web","disabled":true,"config":{}}]\n')
  chmodSync(userManagedName, 0o600)
  assert.equal(daemonProgramResumeCapability({
    ...input,
    profileContext: { ...input.profileContext, overlayPaths: [userManagedName] },
  }), undefined)
  assert.deepEqual(rejected, ['invalid-content'])
  rejected.length = 0
  chmodSync(file.path, 0o600)

  const userOverlay = join(f.root, 'user.patch.yml')
  writeFileSync(userOverlay, '[]\n')
  assert.equal(daemonProgramResumeCapability({
    ...input,
    profileContext: { ...input.profileContext, overlayPaths: [userOverlay] },
  }), undefined)
  assert.deepEqual(rejected, [], 'a non-managed user overlay stays silently rejected')
})
