import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { test } from 'vitest'

import { testLifecycle } from '../support/temp-lifecycle.ts'
import { prepareDshTestEnvironment } from '../../scripts/prepare-dsh-test-environment.mjs'
import {
  DSH_AGENT_PACKAGE,
  DSH_CLI_PACKAGE,
  DshDistributionError,
  assertInstalledDshFamily,
  assertNoSourceLeak,
  buildDshOverrides,
  loadDshDistribution,
  loadDshDistributionManifest,
  npmDshFamilyOverrides,
  npmDshVersion,
  packageMapFromTarballs,
  prepareDshInstall,
  requiredDshPackages,
  restoreDshInstall,
  sourceExternalPeerDependencies,
  sourceInstallPackages,
  validateSourceDistribution,
  withoutMinimumReleaseAge,
  writeDshWorkspaceOverrides,
} from '../../scripts/lib/dsh-distribution.mjs'

const VERSION = '0.1.2-alpha.1'
const SHA = 'a'.repeat(40)

/**
 * Write a minimal gzip-compressed ustar archive from explicit member
 * descriptors — the SAME bytes on every platform, because no platform
 * `tar(1)` is involved. This is how a fixture carries a MALICIOUS header
 * (escaping member path, escaping linkpath, duplicate member) that a host
 * tar would refuse to create or rewrite: the source-leak gate must reject
 * the crafted bytes, not the platform toolchain's ability to produce them.
 */
function writeUstarTarGz(tarball, members) {
  const BLOCK = 512
  const octal = (value, length) => `${value.toString(8).padStart(length - 1, '0')}\0`
  const headerOf = ({ name, linkname = '', type = '0', size = 0 }) => {
    const header = Buffer.alloc(BLOCK)
    header.write(name.slice(0, 100), 0, 100, 'utf8')
    header.write(octal(0o644, 8), 100)
    header.write(octal(0, 8), 108)
    header.write(octal(0, 8), 116)
    header.write(octal(size, 12), 124)
    header.write(octal(0, 12), 136)
    header.write('        ', 148)
    header.write(type, 156, 1, 'ascii')
    header.write(linkname.slice(0, 100), 157, 100, 'utf8')
    header.write('ustar\0', 257, 6)
    header.write('00', 263, 2)
    let sum = 0
    for (const byte of header) sum += byte
    header.write(octal(sum, 8), 148)
    return header
  }
  const pad = (buffer) => Buffer.concat([buffer, Buffer.alloc((BLOCK - (buffer.length % BLOCK)) % BLOCK)])
  const chunks = []
  for (const member of members) {
    chunks.push(headerOf(member))
    if (member.type === '0' && member.size > 0) chunks.push(pad(Buffer.from(member.bytes ?? '')))
  }
  chunks.push(Buffer.alloc(BLOCK * 2))
  writeFileSync(tarball, gzipSync(Buffer.concat(chunks)))
}

function tarPackage(directory, fileName, metadata, files = {}) {
  const staging = join(directory, `stage-${fileName.replace(/[^a-z0-9]/giu, '-')}`)
  const packageDir = join(staging, 'package')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), `${JSON.stringify(metadata)}\n`)
  for (const [name, content] of Object.entries(files)) {
    const path = join(packageDir, name)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, content)
  }
  const tarball = join(directory, fileName)
  // COPYFILE_DISABLE: macOS bsdtar stores AppleDouble `._*` metadata sidecars
  // by default; a fixture archive must contain exactly the files written here.
  const result = spawnSync('tar', ['-czf', tarball, '-C', staging, 'package'], {
    encoding: 'utf8',
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  })
  assert.equal(result.status, 0, result.stderr)
  rmSync(staging, { recursive: true, force: true })
  return tarball
}

function tarPackageWithSymlink(directory, fileName, metadata, target) {
  const staging = join(directory, `stage-${fileName.replace(/[^a-z0-9]/giu, '-')}`)
  const packageDir = join(staging, 'package')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), `${JSON.stringify(metadata)}\n`)
  symlinkSync(target, join(packageDir, 'loader'))
  const tarball = join(directory, fileName)
  const result = spawnSync('tar', ['-czf', tarball, '-C', staging, 'package'], {
    encoding: 'utf8',
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  })
  assert.equal(result.status, 0, result.stderr)
  rmSync(staging, { recursive: true, force: true })
  return tarball
}

function packageJsonFor(required = [DSH_CLI_PACKAGE]) {
  return {
    peerDependencies: Object.fromEntries(required.filter(name => name !== DSH_CLI_PACKAGE).map(name => [name, `>=${VERSION}`])),
    devDependencies: Object.fromEntries(required.includes(DSH_CLI_PACKAGE) ? [[DSH_CLI_PACKAGE, VERSION]] : []),
  }
}

function makeDistribution(life, { required = [DSH_CLI_PACKAGE], include = required, fileNames = {}, metadata = {} } = {}) {
  const directory = life.tempDir('dsh-distribution-test-')
  const packages = {}
  for (const [index, name] of include.entries()) {
    const fileName = fileNames[name] ?? `misleading-artifact-${index}.tgz`
    tarPackage(directory, fileName, { name, version: VERSION, ...(metadata[name] ?? {}) })
    packages[name] = fileName
  }
  const manifest = {
    schemaVersion: 1,
    mode: 'source-pack',
    repository: 'deepseek-ai/deepseek-harness',
    sourceRef: SHA,
    sourceSha: SHA,
    version: VERSION,
    dirty: false,
    reproducible: true,
    packages,
  }
  writeFileSync(join(directory, 'dsh-source-distribution.json'), `${JSON.stringify(manifest)}\n`)
  return { directory, manifest, packageJson: packageJsonFor(required) }
}

function expectDistributionFailure(fn, pattern) {
  assert.throws(fn, error => error instanceof DshDistributionError && pattern.test(error.message), pattern)
}

test('source distribution validates embedded package identity, not filenames', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = makeDistribution(life, { required: [DSH_CLI_PACKAGE, '@deepseek-ai/dsh-agent'], fileNames: { [DSH_CLI_PACKAGE]: 'not-the-cli-name.tgz' } })
  const distribution = validateSourceDistribution({ manifest: fixture.manifest, directory: fixture.directory }, { packageJson: fixture.packageJson })
  assert.equal(distribution.kind, 'source-pack')
  assert.deepEqual([...distribution.packages.keys()], [DSH_CLI_PACKAGE, '@deepseek-ai/dsh-agent'])
  assert.equal(distribution.packages.get(DSH_CLI_PACKAGE).fileName, 'not-the-cli-name.tgz')
  // The distribution directory itself is real, but an ancestor can be a
  // filesystem alias (e.g. macOS /var -> /private/var).
  const aliasRoot = life.tempDir('dsh-distribution-alias-')
  const alias = join(aliasRoot, 'parent')
  symlinkSync(dirname(fixture.directory), alias, 'dir')
  const aliased = loadDshDistributionManifest(join(alias, basename(fixture.directory)), { packageJson: fixture.packageJson })
  assert.deepEqual([...aliased.packages], [...distribution.packages])

})

test('source distribution rejects hardlinked tarballs', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = makeDistribution(life, { required: [DSH_CLI_PACKAGE] })
  const original = join(fixture.directory, fixture.manifest.packages[DSH_CLI_PACKAGE])
  const hardlink = join(fixture.directory, 'hardlinked-cli.tgz')
  linkSync(original, hardlink)
  assert.equal(lstatSync(hardlink).nlink, 2)
  fixture.manifest.packages[DSH_CLI_PACKAGE] = 'hardlinked-cli.tgz'
  expectDistributionFailure(
    () => validateSourceDistribution({ manifest: fixture.manifest, directory: fixture.directory }, { packageJson: fixture.packageJson }),
    /unexpected top-level/u,
  )
})

test('source distribution enforces the configured source pin', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = makeDistribution(life, { required: [DSH_CLI_PACKAGE] })
  assert.throws(
    () => loadDshDistribution({
      mode: 'source',
      manifest: fixture.directory,
      packageJson: fixture.packageJson,
      sourceConfig: {
        repository: fixture.manifest.repository,
        ref: 'b'.repeat(40),
        expectedVersion: VERSION,
      },
    }),
    /configured source pin/u,
  )
})

test('source preparation accepts an effective source pin override', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = makeDistribution(life, { required: [DSH_CLI_PACKAGE] })
  const workspace = life.tempDir('dsh-source-override-test-')
  const configPath = join(workspace, 'source-config.json')
  const packagePath = join(workspace, 'package.json')
  const originalPackage = {
    name: '@xmoon76/dsh-pi-tui-test',
    version: '1.0.0',
    private: true,
    devDependencies: { [DSH_CLI_PACKAGE]: VERSION },
  }
  writeFileSync(packagePath, `${JSON.stringify(originalPackage)}\n`)
  writeFileSync(configPath, `${JSON.stringify({
    schemaVersion: 1,
    repository: fixture.manifest.repository,
    ref: 'b'.repeat(40),
    expectedVersion: VERSION,
  })}\n`)
  const prepared = await prepareDshTestEnvironment({
    mode: 'source',
    distribution: fixture.directory,
    workspace,
    config: configPath,
    ref: SHA,
    expectedVersion: VERSION,
  })
  assert.equal(prepared.distribution.sourceSha, SHA)
  assert.deepEqual(JSON.parse(readFileSync(packagePath, 'utf8')), originalPackage)
})

test('source distribution requires the CLI and every peer/dev DSH package', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const missingCli = makeDistribution(life, { required: [DSH_CLI_PACKAGE], include: [] })
  expectDistributionFailure(
    () => validateSourceDistribution({ manifest: missingCli.manifest, directory: missingCli.directory }, { packageJson: missingCli.packageJson }),
    /missing required CLI/u,
  )

  const required = [DSH_CLI_PACKAGE, '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-session']
  const missingDev = makeDistribution(life, { required, include: required.slice(0, 2) })
  expectDistributionFailure(
    () => validateSourceDistribution({ manifest: missingDev.manifest, directory: missingDev.directory }, { packageJson: missingDev.packageJson }),
    /dsh-session/u,
  )
})

test('source distribution rejects wrong SHA, version, duplicate paths, and non-family packages', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = makeDistribution(life, { required: [DSH_CLI_PACKAGE] })
  expectDistributionFailure(
    () => validateSourceDistribution({ manifest: { ...fixture.manifest, sourceSha: 'b'.repeat(40) }, directory: fixture.directory }, { packageJson: fixture.packageJson }),
    /sourceRef and sourceSha/u,
  )
  expectDistributionFailure(
    () => validateSourceDistribution({ manifest: { ...fixture.manifest, sourceRef: 'short' }, directory: fixture.directory }, { packageJson: fixture.packageJson }),
    /full 40-character/u,
  )
  expectDistributionFailure(
    () => validateSourceDistribution({ manifest: { ...fixture.manifest, version: '0.1.3' }, directory: fixture.directory }, { packageJson: fixture.packageJson }),
    /has version/u,
  )
  expectDistributionFailure(
    () => validateSourceDistribution({ manifest: { ...fixture.manifest, packages: { [DSH_CLI_PACKAGE]: fixture.manifest.packages[DSH_CLI_PACKAGE], '@deepseek-ai/dsh-agent': fixture.manifest.packages[DSH_CLI_PACKAGE] } }, directory: fixture.directory }, { packageJson: fixture.packageJson }),
    /more than one package/u,
  )
  const nonFamily = makeDistribution(life, { required: [DSH_CLI_PACKAGE], include: [DSH_CLI_PACKAGE, '@deepseek-ai/cordis'] })
  expectDistributionFailure(
    () => validateSourceDistribution({ manifest: nonFamily.manifest, directory: nonFamily.directory }, { packageJson: nonFamily.packageJson }),
    /non-DSH package/u,
  )

  const extraFile = makeDistribution(life, { required: [DSH_CLI_PACKAGE] })
  writeFileSync(join(extraFile.directory, 'publish-order.txt'), 'unexpected\n')
  expectDistributionFailure(
    () => loadDshDistributionManifest(extraFile.directory, { packageJson: extraFile.packageJson }),
    /unexpected top-level/u,
  )

  const extraTarball = makeDistribution(life, { required: [DSH_CLI_PACKAGE] })
  tarPackage(extraTarball.directory, 'unlisted.tgz', { name: DSH_CLI_PACKAGE, version: VERSION })
  expectDistributionFailure(
    () => loadDshDistributionManifest(extraTarball.directory, { packageJson: extraTarball.packageJson }),
    /unlisted tarball/u,
  )

  const symlinkTarball = makeDistribution(life, { required: [DSH_CLI_PACKAGE] })
  symlinkSync(
    symlinkTarball.manifest.packages[DSH_CLI_PACKAGE],
    join(symlinkTarball.directory, 'unlisted.tgz'),
  )
  expectDistributionFailure(
    () => loadDshDistributionManifest(symlinkTarball.directory, { packageJson: symlinkTarball.packageJson }),
    /unexpected top-level/u,
  )
})

test('source distribution rejects tarball symlinks outside the artifact root', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = makeDistribution(life, { required: [DSH_CLI_PACKAGE] })
  const external = life.tempDir('dsh-external-artifact-test-')
  const fileName = fixture.manifest.packages[DSH_CLI_PACKAGE]
  const externalTarball = tarPackage(external, fileName, { name: DSH_CLI_PACKAGE, version: VERSION })
  rmSync(join(fixture.directory, fileName))
  symlinkSync(externalTarball, join(fixture.directory, fileName))
  expectDistributionFailure(
    () => loadDshDistributionManifest(fixture.directory, { packageJson: fixture.packageJson }),
    /unexpected top-level/u,
  )
})

test('source distribution overrides have exact package coverage and fail before install targets disappear', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const required = [DSH_CLI_PACKAGE, '@deepseek-ai/dsh-agent']
  const fixture = makeDistribution(life, { required })
  const distribution = loadDshDistributionManifest(fixture.directory, { packageJson: fixture.packageJson })
  const overrides = buildDshOverrides(distribution)
  assert.deepEqual(Object.keys(overrides).sort(), required.slice().sort())
  for (const name of required) assert.match(overrides[name], /\.tgz$/u)
  rmSync(join(fixture.directory, fixture.manifest.packages['@deepseek-ai/dsh-agent']))
  assert.throws(() => buildDshOverrides(distribution), /override target is missing/u)
})

test('temporary workspace overrides are generated without changing the package contract', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = makeDistribution(life, { required: [DSH_CLI_PACKAGE] })
  const workspace = life.tempDir('dsh-workspace-test-')
  const original = 'packages:\n- packages/*\nallowBuilds:\n  esbuild: true\n'
  writeFileSync(join(workspace, 'pnpm-workspace.yaml'), original)
  // The on-disk package contract the override writer must leave untouched.
  const packagePath = join(workspace, 'package.json')
  const packageText = '{\n  "name": "temporary-tui",\n  "private": true\n}\n'
  writeFileSync(packagePath, packageText)
  const distribution = loadDshDistributionManifest(fixture.directory, { packageJson: fixture.packageJson })
  writeDshWorkspaceOverrides(workspace, distribution)
  const generated = readFileSync(join(workspace, 'pnpm-workspace.yaml'), 'utf8')
  assert.match(generated, /BEGIN DSH SOURCE OVERRIDES/u)
  assert.match(generated, /misleading-artifact-0\.tgz/u)
  assert.match(generated, /allowBuilds/u)
  assert.equal(readFileSync(packagePath, 'utf8'), packageText)
  writeDshWorkspaceOverrides(workspace, { kind: 'npm', version: VERSION })
  assert.equal(readFileSync(join(workspace, 'pnpm-workspace.yaml'), 'utf8'), original)
  assert.equal(readFileSync(packagePath, 'utf8'), packageText)
})

test('npm family overrides pin the CLI and every dsh sibling, and stay opt-in', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const workspace = life.tempDir('dsh-npm-family-test-')
  const original = 'packages:\n- packages/*\n'
  writeFileSync(join(workspace, 'pnpm-workspace.yaml'), original)
  const distribution = { kind: 'npm', version: VERSION }

  assert.deepEqual(npmDshFamilyOverrides(VERSION), {
    [DSH_CLI_PACKAGE]: VERSION,
    '@deepseek-ai/dsh-*': VERSION,
  })
  // The ordinary frozen-lockfile lane owns its resolution: no override.
  assert.deepEqual(buildDshOverrides(distribution), {})
  assert.deepEqual(buildDshOverrides(distribution, { npmFamilyPin: true }), npmDshFamilyOverrides(VERSION))
  writeDshWorkspaceOverrides(workspace, distribution)
  assert.equal(readFileSync(join(workspace, 'pnpm-workspace.yaml'), 'utf8'), original)

  writeDshWorkspaceOverrides(workspace, distribution, 'pnpm-workspace.yaml', { npmFamilyPin: true })
  const generated = readFileSync(join(workspace, 'pnpm-workspace.yaml'), 'utf8')
  assert.match(generated, /BEGIN DSH SOURCE OVERRIDES/u)
  assert.ok(generated.includes(`"${DSH_CLI_PACKAGE}": "${VERSION}"`))
  assert.ok(generated.includes(`"@deepseek-ai/dsh-*": "${VERSION}"`))

  // A second pinned write replaces the managed block instead of nesting keys.
  writeDshWorkspaceOverrides(workspace, distribution, 'pnpm-workspace.yaml', { npmFamilyPin: true })
  const rewritten = readFileSync(join(workspace, 'pnpm-workspace.yaml'), 'utf8')
  assert.equal((rewritten.match(/^overrides:/gmu) ?? []).length, 1)
  assert.equal(rewritten, generated)
})

test('minimum-release-age settings are stripped from every spelling for the resolve phase', () => {
  const stripped = withoutMinimumReleaseAge({
    PATH: '/bin',
    npm_config_minimum_release_age: '0',
    pnpm_config_minimum_release_age: '0',
    NPM_CONFIG_MINIMUM_RELEASE_AGE: '60',
    PNPM_CONFIG_MINIMUM_RELEASE_AGE: '60',
    npm_config_registry: 'https://registry.npmjs.org/',
  })
  assert.deepEqual(stripped, {
    PATH: '/bin',
    npm_config_registry: 'https://registry.npmjs.org/',
  })
})

test('exact DSH family assertion scans the resolved virtual store, not the override file', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const workspace = life.tempDir('dsh-npm-family-assert-test-')
  const store = join(workspace, 'node_modules', '.pnpm')
  mkdirSync(store, { recursive: true })
  writeFileSync(join(workspace, 'pnpm-workspace.yaml'), 'overrides:\n')
  assert.throws(() => assertInstalledDshFamily(workspace, VERSION), new RegExp(`contained no ${VERSION.replaceAll('.', '\\.')} package`, 'u'))

  mkdirSync(join(store, `@deepseek-ai+dsh@${VERSION}_peer`), { recursive: true })
  mkdirSync(join(store, `@deepseek-ai+dsh-app-boot@${VERSION}_peer`), { recursive: true })
  assert.deepEqual(assertInstalledDshFamily(workspace, VERSION), { versions: [VERSION] })

  // An OLDER-core DSH compatibility line is not drift: this repository
  // legitimately carries such transitives, and only the TARGET core is fenced.
  mkdirSync(join(store, '@deepseek-ai+dsh-compaction@0.1.1-rc.2_peer'), { recursive: true })
  assert.deepEqual(assertInstalledDshFamily(workspace, VERSION), { versions: [VERSION] })

  // A same-core sibling is the drift this gate exists for.
  mkdirSync(join(store, '@deepseek-ai+dsh-app-boot@0.1.2-alpha.2_peer'), { recursive: true })
  assert.throws(() => assertInstalledDshFamily(workspace, VERSION), /resolved 0\.1\.2-alpha\.2 alongside/u)
  rmSync(join(store, '@deepseek-ai+dsh-app-boot@0.1.2-alpha.2_peer'), { recursive: true, force: true })

  // A same-core STABLE or rc release is drift too (a caret range can accept it).
  mkdirSync(join(store, '@deepseek-ai+dsh-app-boot@0.1.2_peer'), { recursive: true })
  assert.throws(() => assertInstalledDshFamily(workspace, VERSION), /resolved 0\.1\.2 alongside/u)
  rmSync(join(store, '@deepseek-ai+dsh-app-boot@0.1.2_peer'), { recursive: true, force: true })

  // A NEWER core is never allowed.
  mkdirSync(join(store, '@deepseek-ai+dsh-app-boot@0.1.3-alpha.1_peer'), { recursive: true })
  assert.throws(() => assertInstalledDshFamily(workspace, VERSION), /newer DSH line \(0\.1\.3-alpha\.1\)/u)
})

test('source install requires every reachable DSH dependency in the local family', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const sibling = '@deepseek-ai/dsh-agent-presets'
  const fixture = makeDistribution(life, {
    required: [DSH_CLI_PACKAGE],
    include: [DSH_CLI_PACKAGE, sibling],
    metadata: { [DSH_CLI_PACKAGE]: { dependencies: { [sibling]: VERSION } } },
  })
  const distribution = loadDshDistributionManifest(fixture.directory, { packageJson: fixture.packageJson })
  assert.deepEqual(sourceInstallPackages(distribution, fixture.packageJson), [DSH_CLI_PACKAGE, sibling].sort())

  rmSync(join(fixture.directory, fixture.manifest.packages[sibling]))
  delete fixture.manifest.packages[sibling]
  writeFileSync(join(fixture.directory, 'dsh-source-distribution.json'), JSON.stringify(fixture.manifest))
  const incomplete = loadDshDistributionManifest(fixture.directory, { packageJson: fixture.packageJson })
  expectDistributionFailure(
    () => sourceInstallPackages(incomplete, fixture.packageJson),
    /@deepseek-ai\/dsh references DSH package @deepseek-ai\/dsh-agent-presets, but the source family does not contain it/u,
  )
})

test('source install materializes local peers temporarily and restores package metadata', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const required = [DSH_CLI_PACKAGE, '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-session']
  const fixture = makeDistribution(life, { required })
  const workspace = life.tempDir('dsh-package-materialize-test-')
  const packagePath = join(workspace, 'package.json')
  const original = {
    name: 'temporary-tui',
    private: true,
    packageManager: 'pnpm@11.7.0',
    ...fixture.packageJson,
    peerDependencies: { ...fixture.packageJson.peerDependencies, '@deepseek-ai/cordis': '^4.0.1' },
  }
  const originalText = `${JSON.stringify(original, null, 2)}\n`
  writeFileSync(packagePath, originalText)
  const distribution = loadDshDistributionManifest(fixture.directory, { packageJson: fixture.packageJson })
  assert.deepEqual(sourceInstallPackages(distribution, original), required.slice().sort())
  const prepared = prepareDshInstall(distribution, workspace, { materializeSourceDependencies: true, stripPackageManager: true })
  const generated = JSON.parse(readFileSync(packagePath, 'utf8'))
  assert.equal(generated.packageManager, undefined)
  assert.equal(generated.devDependencies['@deepseek-ai/cordis'], '^4.0.1')
  assert.match(generated.devDependencies[DSH_CLI_PACKAGE], /^file:/u)
  assert.match(generated.devDependencies['@deepseek-ai/dsh-session'], /^file:/u)
  restoreDshInstall(prepared)
  assert.equal(readFileSync(packagePath, 'utf8'), originalText)
  assert.equal(existsSync(join(workspace, 'pnpm-workspace.yaml')), false)
})

test('failed temporary preparation restores the original workspace file', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = makeDistribution(life, { required: [DSH_CLI_PACKAGE] })
  const workspace = life.tempDir('dsh-prepare-failure-test-')
  const originalWorkspace = 'packages:\n- packages/*\n'
  writeFileSync(join(workspace, 'pnpm-workspace.yaml'), originalWorkspace)
  writeFileSync(join(workspace, 'package.json'), '{ invalid json\n')
  const distribution = loadDshDistributionManifest(fixture.directory, { packageJson: fixture.packageJson })
  assert.throws(
    () => prepareDshInstall(distribution, workspace, { stripPackageManager: true }),
    /could not be read/u,
  )
  assert.equal(readFileSync(join(workspace, 'pnpm-workspace.yaml'), 'utf8'), originalWorkspace)
})

test('workspace restoration proceeds when package restoration fails', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = makeDistribution(life, { required: [DSH_CLI_PACKAGE] })
  const workspace = life.tempDir('dsh-restore-order-test-')
  const packagePath = join(workspace, 'package.json')
  const workspacePath = join(workspace, 'pnpm-workspace.yaml')
  const originalWorkspace = 'packages:\n- packages/*\n'
  writeFileSync(packagePath, JSON.stringify({ name: 'restore-order' }))
  writeFileSync(workspacePath, originalWorkspace)
  const distribution = loadDshDistributionManifest(fixture.directory, { packageJson: fixture.packageJson })
  const prepared = prepareDshInstall(distribution, workspace, { stripPackageManager: true })
  rmSync(packagePath, { force: true })
  mkdirSync(packagePath)
  assert.throws(() => restoreDshInstall(prepared), /EISDIR|directory/u)
  assert.equal(readFileSync(workspacePath, 'utf8'), originalWorkspace)
})

test('source installs materialize required non-DSH peers when peer auto-install is disabled', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = makeDistribution(life, {
    metadata: {
      [DSH_CLI_PACKAGE]: {
        peerDependencies: {
          '@deepseek-ai/cordis-plugin-group': '^1.0.1',
        },
      },
    },
  })
  const workspace = life.tempDir('dsh-external-peer-test-')
  let prepared
  try {
    const distribution = loadDshDistributionManifest(fixture.directory, { packageJson: fixture.packageJson })
    assert.deepEqual(sourceExternalPeerDependencies(distribution, fixture.packageJson), {
      '@deepseek-ai/cordis-plugin-group': '^1.0.1',
    })
    writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'external-peer-harness', dependencies: {} }))
    prepared = prepareDshInstall(distribution, workspace, { materializeSourceDependencies: true })
    const generated = JSON.parse(readFileSync(join(workspace, 'package.json'), 'utf8'))
    assert.equal(generated.devDependencies['@deepseek-ai/cordis-plugin-group'], '^1.0.1')
    assert.match(generated.devDependencies[DSH_CLI_PACKAGE], /^file:/u)
  } finally {
    restoreDshInstall(prepared)
  }
})

test('package family discovery includes peers and devDependencies but excludes Cordis', () => {
  const names = requiredDshPackages({
    peerDependencies: { '@deepseek-ai/dsh-agent': '*', '@deepseek-ai/cordis': '*' },
    devDependencies: { '@deepseek-ai/dsh-session': '*' },
  })
  assert.deepEqual(names, [DSH_CLI_PACKAGE, '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-session'])
})

test('source leak gate accepts prose but rejects source dependency specs and paths', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const directory = life.tempDir('dsh-leak-test-')
  const clean = tarPackage(directory, 'clean.tgz', {
    name: '@xmoon76/dsh-pi-tui',
    version: '0.4.0-alpha.1',
    peerDependencies: { '@deepseek-ai/dsh-agent': '>=0.1.2-alpha.1' },
  }, { 'README.md': 'The words file:, deepseek-harness, dsh-source-pack, and https://example.invalid can appear in ordinary prose.\n' })
  assert.doesNotThrow(() => assertNoSourceLeak(clean))

  const badPeer = tarPackage(directory, 'bad-peer.tgz', {
    name: '@xmoon76/dsh-pi-tui',
    version: '0.4.0-alpha.1',
    peerDependencies: { '@deepseek-ai/dsh-agent': 'file:/tmp/dsh-agent.tgz' },
  })
  expectDistributionFailure(() => assertNoSourceLeak(badPeer), /source leak/u)

  const badPath = tarPackage(directory, 'bad-path.tgz', {
    name: '@xmoon76/dsh-pi-tui',
    version: '0.4.0-alpha.1',
  }, { 'dist/index.mjs': 'const source = "/tmp/dsh-source-pack/deepseek-harness"\n' })
  expectDistributionFailure(() => assertNoSourceLeak(badPath), /source leak/u)

  const sourceRoot = '/home/fixture/deepseek-harness'
  const badMap = tarPackage(directory, 'bad-map.tgz', {
    name: '@xmoon76/dsh-pi-tui',
    version: '0.4.0-alpha.1',
  }, { 'dist/index.mjs.map': JSON.stringify({ sources: [`${sourceRoot}/packages/index.ts`] }) })
  expectDistributionFailure(() => assertNoSourceLeak(badMap, { sourcePaths: [sourceRoot] }), /source leak/u)

  const badExtensionless = tarPackage(directory, 'bad-extensionless.tgz', {
    name: '@xmoon76/dsh-pi-tui',
    version: '0.4.0-alpha.1',
  }, { 'dist/loader': `${sourceRoot}/packages/loader.js\n` })
  expectDistributionFailure(() => assertNoSourceLeak(badExtensionless, { sourcePaths: [sourceRoot] }), /source leak/u)

  const badBinary = tarPackage(directory, 'bad-binary.tgz', {
    name: '@xmoon76/dsh-pi-tui',
    version: '0.4.0-alpha.1',
  }, { 'dist/loader': Buffer.from([0, ...Buffer.from('/home/runner/work/dsh-pi-tui/dsh-pi-tui')]) })
  expectDistributionFailure(() => assertNoSourceLeak(badBinary), /source leak/u)

  const badArchivePath = tarPackage(directory, 'bad-archive-path.tgz', {
    name: '@xmoon76/dsh-pi-tui',
    version: '0.4.0-alpha.1',
  }, { 'deepseek-harness/README.md': 'archive path must be rejected\n' })
  expectDistributionFailure(() => assertNoSourceLeak(badArchivePath), /forbidden archive path token/u)

  const badWindows = tarPackage(directory, 'bad-windows.tgz', {
    name: '@xmoon76/dsh-pi-tui',
    version: '0.4.0-alpha.1',
  }, { 'dist/index.mjs': 'const source = "C:\\runner\\deepseek-harness"\n' })
  expectDistributionFailure(() => assertNoSourceLeak(badWindows), /source leak/u)

  const fixedLinuxbrew = tarPackage(directory, 'fixed-linuxbrew.tgz', {
    name: '@xmoon76/dsh-pi-tui',
    version: '0.4.0-alpha.1',
  }, {
    'dist/local-host.mjs': 'const dirs = ["/home/linuxbrew/.linuxbrew/bin", "/home/linuxbrew/.linuxbrew/sbin"]\n',
  })
  assert.doesNotThrow(() => assertNoSourceLeak(fixedLinuxbrew))
  const nestedLinuxbrew = tarPackage(directory, 'nested-linuxbrew.tgz', {
    name: '@xmoon76/dsh-pi-tui',
    version: '0.4.0-alpha.1',
  }, { 'dist/index.mjs': 'const source = "/home/linuxbrew/.linuxbrew/bin/private/source.ts"\n' })
  expectDistributionFailure(() => assertNoSourceLeak(nestedLinuxbrew), /source leak/u)
})

test('the structured archive listing rejects link escapes with the same strictness for symlinks and hardlinks', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const directory = life.tempDir('dsh-structured-leak-')
  const base = { name: '@xmoon76/dsh-pi-tui', version: '0.4.0-alpha.1' }

  // Symlink escapes: absolute target and traversal target.
  const badSymlink = tarPackageWithSymlink(directory, 'bad-abs-symlink.tgz', base, '/tmp/dsh-source-pack/x')
  expectDistributionFailure(() => assertNoSourceLeak(badSymlink), /unsafe archive link target/u)
  const traversalLink = tarPackageWithSymlink(directory, 'bad-traversal-link.tgz', base, '../../outside')
  expectDistributionFailure(() => assertNoSourceLeak(traversalLink), /unsafe archive link target/u)

  // HARDLINK escape and escaping MEMBER PATH: both come from CRAFTED ustar
  // bytes (writeUstarTarGz above). A host tar(1) cannot be relied on to
  // produce a malicious header — GNU tar has no BSD `-s` rewrite, and what a
  // platform toolchain refuses to create is exactly what an attacker crafts.
  const pkgJson = { name: '@xmoon76/dsh-pi-tui', version: '0.4.0-alpha.1' }
  const manifestBytes = JSON.stringify(pkgJson)

  // A hardlink member whose linkpath escapes the archive root.
  const escapingHardlink = join(directory, 'escaping-hardlink.tgz')
  writeUstarTarGz(escapingHardlink, [
    { name: 'package/', type: '5' },
    { name: 'package/package.json', type: '0', size: manifestBytes.length, bytes: manifestBytes },
    { name: 'package/alias.js', type: '1', linkname: 'package/../../escaped/alias.js' },
  ])
  expectDistributionFailure(() => assertNoSourceLeak(escapingHardlink), /unsafe archive link target/u)

  // A member whose NAME escapes the archive root (`..` inside the path).
  const escapingMember = join(directory, 'escaping-member.tgz')
  writeUstarTarGz(escapingMember, [
    { name: 'package/', type: '5' },
    { name: 'package/package.json', type: '0', size: manifestBytes.length, bytes: manifestBytes },
    { name: 'package/../escape.txt', type: '2', linkname: '../../outside' },
  ])
  expectDistributionFailure(() => assertNoSourceLeak(escapingMember), /unsafe or nested archive entry|unsafe archive link target/u)

  // Equivalent spellings of ONE extraction target must collide. The duplicate
  // is NOT the manifest member — `tar -xOf package/package.json` concatenates
  // duplicates, which would fail the earlier JSON read instead of the listing.
  const duplicateCanonical = join(directory, 'duplicate-canonical.tgz')
  writeUstarTarGz(duplicateCanonical, [
    { name: 'package/', type: '5' },
    { name: 'package/package.json', type: '0', size: manifestBytes.length, bytes: manifestBytes },
    { name: 'package/dist/', type: '5' },
    { name: 'package/dist/loader.mjs', type: '0', size: 1, bytes: 'x' },
    { name: './package/dist/loader.mjs', type: '0', size: 1, bytes: 'x' },
  ])
  expectDistributionFailure(() => assertNoSourceLeak(duplicateCanonical), /duplicate canonical archive entry/u)

  // Interior `.` and repeated separators name the same file too.
  for (const [name, equivalent] of [
    ['package/dist/loader.mjs', 'package/./dist/loader.mjs'],
    ['package/dist/loader.mjs', 'package//dist/loader.mjs'],
    ['package/dist/loader.mjs', '././package/dist/loader.mjs'],
  ]) {
    const tarball = join(directory, `duplicate-${name.replaceAll('/', '-')}-${equivalent.replaceAll('/', '-')}.tgz`.replaceAll('.', '-'))
    writeUstarTarGz(tarball, [
      { name: 'package/', type: '5' },
      { name: 'package/package.json', type: '0', size: manifestBytes.length, bytes: manifestBytes },
      { name, type: '0', size: 1, bytes: 'x' },
      { name: equivalent, type: '0', size: 1, bytes: 'x' },
    ])
    expectDistributionFailure(() => assertNoSourceLeak(tarball), /duplicate canonical archive entry/u)
  }

  // A member type that no package archive may contain (FIFO, character
  // device) is refused before any payload extraction.
  for (const [type, label] of [['6', 'fifo'], ['3', 'character-device']]) {
    const unusual = join(directory, `unusual-${label}.tgz`)
    writeUstarTarGz(unusual, [
      { name: 'package/', type: '5' },
      { name: 'package/package.json', type: '0', size: manifestBytes.length, bytes: manifestBytes },
      { name: 'package/dist/odd.js', type },
    ])
    expectDistributionFailure(() => assertNoSourceLeak(unusual), /unsafe archive entry type/u)
  }

  // A safe hardlink under a payload-scanned path is allowed and checked through
  // its linkpath only; it must NOT fail just because it cannot be read as bytes.
  const safeHardlink = join(directory, 'safe-hardlink.tgz')
  writeUstarTarGz(safeHardlink, [
    { name: 'package/', type: '5' },
    { name: 'package/package.json', type: '0', size: manifestBytes.length, bytes: manifestBytes },
    { name: 'package/dist/loader.mjs', type: '1', linkname: 'package/package.json' },
  ])
  assert.doesNotThrow(() => assertNoSourceLeak(safeHardlink))
})

test('the payload scan classifies by canonical member path, not by the raw spelling', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const directory = life.tempDir('dsh-payload-alias-')
  const manifestBytes = JSON.stringify({ name: '@xmoon76/dsh-pi-tui', version: '0.4.0-alpha.1' })
  const leak = 'const x = "/tmp/dsh-source-pack/x"\n'
  const clean = 'const x = 1\n'
  // NOTE: the helper takes the ALREADY-COMPOSED path, not a directory+name:
  // the production-reads guard classifies any local helper whose body calls
  // `join(<base>, <own parameter>)` as a READ helper, and an archive WRITER
  // would then be reported as an unresolvable production read.
  const write = (tarball, memberName, content) => {
    writeUstarTarGz(tarball, [
      { name: 'package/', type: '5' },
      { name: 'package/package.json', type: '0', size: manifestBytes.length, bytes: manifestBytes },
      { name: memberName, type: '0', size: content.length, bytes: content },
    ])
    return tarball
  }

  // Positive control: the canonical spelling is scanned and rejected.
  expectDistributionFailure(
    () => assertNoSourceLeak(write(join(directory, 'canonical.tgz'), 'package/dist/a.js', leak)),
    /source leak/u,
  )
  // Every equivalent spelling of the SAME extraction target must be scanned.
  for (const [index, alias] of ['./package/dist/a.js', '././package/dist/a.js', 'package/./dist/a.js', 'package//dist/a.js'].entries()) {
    expectDistributionFailure(
      () => assertNoSourceLeak(write(join(directory, `alias-${index}.tgz`), alias, leak)),
      /source leak/u,
    )
  }
  // A clean alias is still a legitimate archive.
  assert.doesNotThrow(() => assertNoSourceLeak(write(join(directory, 'clean-alias.tgz'), './package/dist/ok.js', clean)))
})

test('package map derives names from tarball metadata and rejects duplicate names', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const directory = life.tempDir('dsh-map-test-')
  tarPackage(directory, 'one.tgz', { name: DSH_CLI_PACKAGE, version: VERSION })
  tarPackage(directory, 'two.tgz', { name: DSH_CLI_PACKAGE, version: VERSION })
  assert.throws(() => packageMapFromTarballs(directory, VERSION), /duplicate package name/u)
})
test('npm distribution forwards the caller package manifest (path or object) to the default target', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const custom = join(life.tempDir('dsh-distribution-package-'), 'package.json')
  writeFileSync(custom, `${JSON.stringify({ name: 'consumer', devDependencies: { [DSH_AGENT_PACKAGE]: '9.9.9' } }, null, 2)}\n`)
  // An explicit manifest OBJECT supplies the target...
  assert.equal(
    loadDshDistribution({ mode: 'npm', packageJson: { devDependencies: { [DSH_AGENT_PACKAGE]: '9.9.8' } } }).version,
    '9.9.8',
    'an object manifest must supply the npm target',
  )
  // ...and so does a manifest PATH, normalized exactly like the source branch.
  assert.equal(
    loadDshDistribution({ mode: 'npm', packageJson: custom }).version,
    '9.9.9',
    'a path manifest must supply the npm target',
  )
  // An explicit version still wins over any manifest.
  assert.equal(loadDshDistribution({ mode: 'npm', version: '0.1.5-rc.2', packageJson: custom }).version, '0.1.5-rc.2')
})

test('npm distribution defaults to the declared package target, never a stale literal', () => {
  // Read the declared specifier the same way a consumer would: the test must
  // follow the manifest, not re-hardcode the current target version.
  const declaredSpec = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
    .devDependencies?.[DSH_AGENT_PACKAGE]
  const declared = npmDshVersion()
  assert.equal(declared, declaredSpec, 'npmDshVersion must read the manifest, not a literal')
  const distribution = loadDshDistribution({ mode: 'npm' })
  assert.equal(distribution.version, declared, 'an omitted npm version must resolve the declared target')
})

test('a workspace that already owns `overrides:` receives the managed entries INSIDE it', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const workspace = life.tempDir('dsh-override-merge-')
  const path = join(workspace, 'pnpm-workspace.yaml')
  writeFileSync(path, [
    'packages:',
    '- packages/*',
    '',
    'overrides:',
    '  zod: 4.6.7',
    '',
    'verifyDepsBeforeRun: warn',
    '',
  ].join('\n'))
  const artifact = tarPackage(workspace, 'cli.tgz', { name: DSH_CLI_PACKAGE, version: VERSION })
  const distribution = { kind: 'source-pack', packages: new Map([[DSH_CLI_PACKAGE, { path: artifact }]]) }
  writeDshWorkspaceOverrides(workspace, distribution)
  const once = readFileSync(path, 'utf8')
  // YAML forbids a duplicate top-level key: exactly one `overrides:` mapping...
  assert.equal(once.split('\n').filter(line => /^overrides:/u.test(line)).length, 1, once)
  // ...which keeps the file's OWN pin and gains the managed entries.
  assert.match(once, /^ {2}zod: 4\.6\.7$/mu)
  assert.match(once, /@deepseek-ai\/dsh/u)
  assert.match(once, /BEGIN DSH SOURCE OVERRIDES/u)
  // A second write REPLACES the managed region instead of nesting it.
  writeDshWorkspaceOverrides(workspace, distribution)
  assert.equal(readFileSync(path, 'utf8'), once, 'the managed block is idempotent')
  // Removing the managed block restores the file byte for byte.
  writeDshWorkspaceOverrides(workspace, { kind: 'npm', version: '0.0.0-test' })
  assert.equal(readFileSync(path, 'utf8'), [
    'packages:',
    '- packages/*',
    '',
    'overrides:',
    '  zod: 4.6.7',
    '',
    'verifyDepsBeforeRun: warn',
    '',
  ].join('\n'))
})
