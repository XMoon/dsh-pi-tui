import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { COMPAT_MATRIX } from '../../scripts/lib/dsh-compat.mjs'
import { isInside } from '../../scripts/tarball-smoke.mjs'
import { testLifecycle } from '../support/temp-lifecycle.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SMOKE = join(ROOT, 'scripts', 'tarball-smoke.mjs')
const VERSION = '0.1.2-alpha.1'
const SHA = 'a'.repeat(40)
const DSH_CLI = '@deepseek-ai/dsh'
const DSH_PRESETS = '@deepseek-ai/dsh-agent-presets'

function tarPackage(directory, fileName, metadata, files = {}) {
  const staging = join(directory, `stage-${fileName.replace(/[^a-z0-9]/giu, '-')}`)
  const packageDir = join(staging, 'package')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), `${JSON.stringify(metadata)}\n`)
  for (const [name, content] of Object.entries(files)) {
    const path = join(packageDir, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  const tarball = join(directory, fileName)
  const result = spawnSync('tar', ['-czf', tarball, '-C', staging, 'package'], { encoding: 'utf8', env: { ...process.env, COPYFILE_DISABLE: '1' } })
  assert.equal(result.status, 0, result.stderr)
  rmSync(staging, { recursive: true, force: true })
  return tarball
}

function candidateFiles() {
  return {
    'dist/index.mjs': 'export const SOURCE_PROBE = true\n',
    'dist/startup.mjs': 'export const STARTUP_PROBE = true\n',
    'dist/extensions.mjs': 'export const EXTENSIONS_PROBE = true\n',
    'dist/builtins.mjs': 'export const BUILTINS_PROBE = true\n',
    'dist/extension/advanced.mjs': 'export const ADVANCED_API_LEVEL = 1\n',
    'dist/extension/unstable.mjs': 'export const UNSTABLE_API_LEVEL = 1\n',
    // The bundle's Host-plane Loader row entry. The synthetic candidate must
    // mirror the REAL published entry set (the tarball smoke imports every
    // public subpath), including the plugin name the row is loaded by.
    'dist/performance-host.mjs': "export const name = 'pi-tui-performance-host'\n",
    // M4-B2-HF: legacy Split Host config compatibility carrier (no business inject).
    'dist/host-runtime.mjs': "export const name = 'pi-tui-host-runtime'\n"
      + "export const Config = () => {}\n"
      + "export function apply() {}\n",
    // Internal root-owned PiTui Host Runtime artifact (no public package export).
    'dist/host-runtime-owner.mjs': "export const name = 'pi-tui-host-runtime-owner'\n"
      + "export async function apply() {}\n",
    // The REAL published row surface, including the two tool names it has
    // exported since it shipped (the tarball smoke asserts them).
    'dist/visual-tools.mjs': "export const name = 'pi-tui-visual-tools'\n"
      + "export const inject = ['tools']\n"
      + "export const CHART_TOOL_NAME = 'dsh_pi_tui_chart'\n"
      + "export const SVG_TOOL_NAME = 'dsh_pi_tui_svg'\n"
      + "export const apply = () => {}\n",
    // M5-W PR-C: the profile-owned Web startup preference row.
    'dist/web-preferences.mjs': "export const name = 'pi-tui-web-preferences'\n"
      + "export const Config = () => {}\n"
      + "export const apply = () => {}\n",
    // M6-2A: the daemon Coordinator Loader row.
    'dist/daemon-launcher.mjs': "export const name = 'pi-tui-daemon-launcher'\n"
      + "export const inject = ['tuiDaemonStartup']\n"
      + "export const apply = () => {}\n",
    // PO-1B: the profile-owned ACP startup preference row.
    'dist/acp-preferences.mjs': "export const name = 'pi-tui-acp-preferences'\n"
      + "export const Config = () => {}\n"
      + "export const apply = () => {}\n",
    // M6 PR-A: the canonical profile-owned TUI preference row.
    'dist/preferences.mjs': "export const name = 'pi-tui-preferences'\n"
      + "export const Config = () => {}\n"
      + "export const apply = () => {}\n",
    'dist/index.d.mts': 'export declare const SOURCE_PROBE: boolean\n',
    'dist/startup.d.mts': 'export declare const STARTUP_PROBE: boolean\n',
    'dist/extensions.d.mts': 'export declare const EXTENSIONS_PROBE: boolean\n',
    'dist/builtins.d.mts': 'export declare const BUILTINS_PROBE: boolean\n',
    'dist/extension/advanced.d.mts': 'export declare const ADVANCED_API_LEVEL: 1\n',
    'dist/extension/unstable.d.mts': 'export declare const UNSTABLE_API_LEVEL: 1\n',
    'dist/performance-host.d.mts': 'export declare const name: string\n',
    'dist/host-runtime.d.mts': 'export declare const name: string\n'
      + 'export declare const inject: string[]\n'
      + 'export declare function apply(ctx: unknown): Promise<void>\n',
    'dist/visual-tools.d.mts': 'export declare const name: string\n'
      + 'export declare const inject: string[]\n'
      + 'export declare const CHART_TOOL_NAME: string\n'
      + 'export declare const SVG_TOOL_NAME: string\n'
      + 'export declare const apply: () => void\n',
    'dist/web-preferences.d.mts': 'export declare const name: string\n'
      + 'export declare const Config: unknown\n'
      + 'export declare const apply: () => void\n',
    'dist/daemon-launcher.d.mts': 'export declare const name: string\n'
      + 'export declare const inject: string[]\n'
      + 'export declare const apply: () => void\n',
    'dist/acp-preferences.d.mts': 'export declare const name: string\n'
      + 'export declare const Config: unknown\n'
      + 'export declare const apply: () => void\n',
    'dist/preferences.d.mts': 'export declare const name: string\n'
      + 'export declare const Config: unknown\n'
      + 'export declare const apply: () => void\n',
    'generated/web-access/cordis.patch.yml': '- insert: []\n',
    'cordis.patch.yml': 'patch: []\n',
    // The smoke also asserts the pinned Darwin native payload; a synthetic
    // candidate must therefore mirror the REAL published asset tree instead
    // of passing only because the native checks were skipped.
    'dist/native/darwin/prebuilds/darwin-arm64/darwin-platform.node': readFileSync(join(
      ROOT, 'packages', 'pi-tui', 'native', 'darwin', 'prebuilds', 'darwin-arm64', 'darwin-platform.node')),
    'dist/native/darwin/prebuilds/darwin-x64/darwin-platform.node': readFileSync(join(
      ROOT, 'packages', 'pi-tui', 'native', 'darwin', 'prebuilds', 'darwin-x64', 'darwin-platform.node')),
    'README.md': '# source probe\n',
    'README.en.md': '# source probe\n',
    // The smoke asserts the packaged LICENSE carries the upstream pi-tui
    // notice for the newly distributed Darwin binaries; the synthetic
    // candidate mirrors the real root LICENSE rather than skipping the gate.
    'LICENSE': readFileSync(join(ROOT, 'LICENSE'), 'utf8'),
  }
}

function makeFixture(life, { includePresets = true, candidatePeers = { [DSH_CLI]: `>=${VERSION}` }, schemaVersion = 1 } = {}) {
  const root = life.tempDir('tarball-source-install-')
  // The npm fixture candidate lives inside `root`; the cache must be an
  // independent sibling, never inside the candidate input directory or the
  // checkout, so the real smoke can create and reuse its own npm child.
  const cacheRoot = realpathSync(life.tempDir('tarball-npm-cache-'))
  const distribution = join(root, 'distribution')
  mkdirSync(distribution, { recursive: true })
  const packages = {}
  const cli = tarPackage(distribution, 'dsh-cli.tgz', {
    name: DSH_CLI,
    version: VERSION,
    dependencies: {
      [DSH_PRESETS]: VERSION,
    },
  })
  packages[DSH_CLI] = basename(cli)
  if (includePresets) {
    const presets = tarPackage(distribution, 'dsh-presets.tgz', {
      name: DSH_PRESETS,
      version: VERSION,
    })
    packages[DSH_PRESETS] = basename(presets)
  }
  const registryTarball = tarPackage(root, 'registry-dsh-presets.tgz', {
    name: DSH_PRESETS,
    version: VERSION,
  })
  writeFileSync(join(distribution, 'dsh-source-distribution.json'), `${JSON.stringify({
    schemaVersion,
    mode: 'source-pack',
    repository: 'deepseek-ai/deepseek-harness',
    sourceRef: SHA,
    sourceSha: SHA,
    version: VERSION,
    dirty: false,
    reproducible: true,
    packages,
  })}\n`)

  const candidate = tarPackage(root, 'candidate.tgz', {
    name: '@xmoon76/dsh-pi-tui',
    version: '0.0.0-test',
    private: false,
    type: 'module',
    main: 'dist/index.mjs',
    exports: {
      '.': './dist/index.mjs',
      './startup': './dist/startup.mjs',
      './extensions': './dist/extensions.mjs',
      './extensions/advanced': './dist/extension/advanced.mjs',
      './extensions/unstable': './dist/extension/unstable.mjs',
      './builtins': './dist/builtins.mjs',
      './performance-host': './dist/performance-host.mjs',
      './visual-tools': './dist/visual-tools.mjs',
      './web-preferences': './dist/web-preferences.mjs',
      './acp-preferences': './dist/acp-preferences.mjs',
      './host-runtime': './dist/host-runtime.mjs',
      './daemon-launcher': './dist/daemon-launcher.mjs',
      './preferences': './dist/preferences.mjs',
    },
    peerDependencies: candidatePeers,
    // The smoke asserts the packed manifest restates the repo matrix floor, so
    // the synthetic candidate must mirror that REAL field: a fixture without it
    // would fail a production manifest contract for the wrong reason.
    engines: { node: '^22.19.0 || >=24', dsh: `>=${COMPAT_MATRIX.matrix.at(-1).dshFrom}` },
  }, candidateFiles())
  return { root, distribution, candidate, registryTarball, cacheRoot }
}

function smokeEnvironment(fixture, registry = 'http://127.0.0.1:9/') {
  const npmrc = join(fixture.root, 'npmrc')
  writeFileSync(npmrc, `registry=${registry}\n`)
  const env = {
    ...process.env,
    NPM_CONFIG_REGISTRY: registry,
    npm_config_registry: registry,
    NPM_CONFIG_USERCONFIG: npmrc,
    npm_config_userconfig: npmrc,
    // This fixture's registry is DELIBERATELY unreachable (or a local
    // request-log server), so npm's advisory `audit` POST can only fail
    // — and npm's default `fetch-retries=2` x `fetch-retry-maxtimeout=60000`
    // turns that known-unreachable endpoint into ~134s of pure retry wait
    // for a 0.2s install.
    //
    // `audit=false` removes npm's ADDITIONAL vulnerability report, not the
    // install itself: the fresh install still runs and the package still
    // lands in `node_modules` (the smoke asserts the installed `dist` and
    // imports every public entry from it).
    //
    // The scope is deliberately THIS synthetic fixture's subprocess
    // environment only. The real publish/security path never runs through
    // it: `pnpm smoke:pack` / `smoke:release` / the CI tarball smokes invoke
    // `scripts/tarball-smoke.mjs` with the ambient environment against the
    // real registry, and `pnpm audit --prod --audit-level high` is a
    // separate command that keeps the full advisory gate.
    TARBALL_SMOKE_FIXTURE: '1',
    NPM_CONFIG_AUDIT: 'false',
    npm_config_audit: 'false',
    XDG_DATA_HOME: join(fixture.root, 'xdg-data'),
    XDG_CACHE_HOME: join(fixture.root, 'xdg-cache'),
  }
  delete env.DSH_SOURCE_DISTRIBUTION
  return env
}

function runSourceSmoke(fixture, { cliDistribution = fixture.distribution, envDistribution, registry, skipInstall = false, environment = {} } = {}) {
  const env = { ...smokeEnvironment(fixture, registry), ...environment }
  if (skipInstall) env.TARBALL_SMOKE_SKIP_INSTALL = '1'
  else delete env.TARBALL_SMOKE_SKIP_INSTALL
  if (envDistribution !== undefined) env.DSH_SOURCE_DISTRIBUTION = envDistribution
  const args = [SMOKE, fixture.candidate]
  if (cliDistribution !== undefined) args.push('--dsh-distribution', cliDistribution)
  const cwd = join(fixture.root, 'clean-cwd')
  mkdirSync(cwd, { recursive: true })
  return spawnSync(process.execPath, args, {
    cwd,
    env,
    encoding: 'utf8',
  })
}

function runNpmSmoke(fixture, environment = {}) {
  const env = {
    ...smokeEnvironment(fixture),
    DSH_TEST_INSTALL_CACHE_ROOT: fixture.cacheRoot,
    ...environment,
  }
  delete env.TARBALL_SMOKE_SKIP_INSTALL
  const cwd = join(fixture.root, 'clean-cwd')
  mkdirSync(cwd, { recursive: true })
  return spawnSync(process.execPath, [SMOKE, fixture.candidate], {
    cwd,
    env,
    encoding: 'utf8',
  })
}

function outputOf(result) {
  return `${result.stdout}\n${result.stderr}`
}

function startRegistry(fixture) {
  const requestLog = join(fixture.root, 'registry-requests.log')
  writeFileSync(requestLog, '')
  const serverScript = `
const { createServer } = require('node:http')
const { appendFileSync, readFileSync } = require('node:fs')
const [tarball, log] = process.argv.slice(1)
const server = createServer((request, response) => {
  appendFileSync(log, request.url + '\\n')
  if (request.url.endsWith('.tgz')) {
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    response.end(readFileSync(tarball))
    return
  }
  const port = server.address().port
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({
    name: '${DSH_PRESETS}',
    'dist-tags': { latest: '${VERSION}' },
    versions: {
      '${VERSION}': {
        name: '${DSH_PRESETS}',
        version: '${VERSION}',
        dist: { tarball: 'http://127.0.0.1:' + port + '/registry-dsh-presets.tgz' },
      },
    },
  }))
})
server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port) + '\\n'))
process.on('SIGTERM', () => server.close(() => process.exit(0)))
`
  const child = spawn(process.execPath, ['-e', serverScript, fixture.registryTarball, requestLog], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  })
  return new Promise((resolve, reject) => {
    let output = ''
    let settled = false
    const fail = error => {
      if (settled) return
      settled = true
      reject(error)
    }
    child.once('error', fail)
    child.once('exit', code => {
      if (!settled) fail(new Error(`fixture registry exited before listening (${code})`))
    })
    child.stdout.on('data', chunk => {
      output += chunk.toString()
      const port = output.match(/(\d+)\s*$/u)?.[1]
      if (port === undefined || settled) return
      settled = true
      resolve({ child, requestLog, url: `http://127.0.0.1:${port}/` })
    })
  })
}

async function stopRegistry(registry) {
  if (registry.child.exitCode !== null) return
  registry.child.kill('SIGTERM')
  await once(registry.child, 'exit')
}

test('source mode installs a fresh candidate and proves local DSH provenance', (t) => {
  const life = testLifecycle(t)
  const fixture = makeFixture(life)
  // An explicit empty standalone override is an invalid install-cache input.
  // Source Mode must never read or qualify it.
  const result = runSourceSmoke(fixture, { environment: { DSH_TEST_INSTALL_CACHE_ROOT: '' } })
  const output = outputOf(result)
  assert.equal(result.status, 0, output)
  assert.match(output, /source distribution fresh install \(pnpm\)/)
  assert.match(output, /all reachable DSH packages resolve from local tarballs/)
  assert.match(output, /installed package contains dist/)
  assert.match(output, /all exports entries import/)
  assert.match(output, /DSH source SHA\s+: a{40}/)
  assert.match(output, /package count\s+: 2/)
  assert.equal(existsSync(join(fixture.cacheRoot, 'npm-cache')), false,
    'the Source branch must not qualify or create the standalone npm cache child')
})

test('source mode accepts DSH_SOURCE_DISTRIBUTION without a CLI argument', (t) => {
  const life = testLifecycle(t)
  const fixture = makeFixture(life)
  const result = runSourceSmoke(fixture, {
    cliDistribution: undefined,
    envDistribution: fixture.distribution,
  })
  const output = outputOf(result)
  assert.equal(result.status, 0, output)
  assert.match(output, /source distribution fresh install \(pnpm\)/)
  assert.match(output, /all reachable DSH packages resolve from local tarballs/)
})

test('source distribution CLI argument takes precedence over its environment fallback', (t) => {
  const life = testLifecycle(t)
  const fixture = makeFixture(life)
  const wrongDistribution = makeFixture(life, { schemaVersion: 2 })
  const result = runSourceSmoke(fixture, { envDistribution: wrongDistribution.distribution })
  const output = outputOf(result)
  assert.equal(result.status, 0, output)
  assert.match(output, /DSH source SHA\s+: a{40}/)
  assert.match(output, /package count\s+: 2/)
})

test('source mode rejects a skip-install override instead of bypassing fresh install', (t) => {
  const life = testLifecycle(t)
  const fixture = makeFixture(life)
  const result = runSourceSmoke(fixture, { skipInstall: true })
  const output = outputOf(result)
  assert.notEqual(result.status, 0, output)
  assert.match(output, /TARBALL_SMOKE_SKIP_INSTALL=1 cannot be combined with a DSH source distribution/)
})

test('source mode rejects a missing reachable DSH package without registry fallback', async (t) => {
  const life = testLifecycle(t)
  const fixture = makeFixture(life, { includePresets: false })
  const registry = await startRegistry(fixture)
  life.defer(() => stopRegistry(registry))
  const result = runSourceSmoke(fixture, { registry: registry.url })
  const output = outputOf(result)
  assert.notEqual(result.status, 0, output)
  assert.match(output, /@deepseek-ai\/dsh references DSH package @deepseek-ai\/dsh-agent-presets/)
  assert.doesNotMatch(output, /source distribution fresh install \(pnpm\).*ok/u)
  assert.equal(readFileSync(registry.requestLog, 'utf8'), '', 'source preflight must prevent registry fallback requests')
})

test('source mode rejects a malformed distribution', (t) => {
  const life = testLifecycle(t)
  const fixture = makeFixture(life, { schemaVersion: 2 })
  const result = runSourceSmoke(fixture)
  const output = outputOf(result)
  assert.notEqual(result.status, 0, output)
  assert.match(output, /schemaVersion must be 1/)
})

test('npm mode without a distribution keeps the existing fresh npm install path', (t) => {
  const life = testLifecycle(t)
  const fixture = makeFixture(life, { candidatePeers: {} })
  const result = runNpmSmoke(fixture)
  const output = outputOf(result)
  assert.equal(result.status, 0, output)
  assert.match(output, /tarball installs standalone \(npm install --omit=dev\)/)
  assert.match(output, /all exports entries import/)
  const npmCache = join(fixture.cacheRoot, 'npm-cache')
  const npmCacheStats = lstatSync(npmCache)
  assert.equal(npmCacheStats.isDirectory(), true)
  assert.equal(npmCacheStats.mode & 0o777, 0o700)
  assert.equal(readdirSync(npmCache).length > 0, true,
    'the qualified npm cache child must receive real npm writes, not just exist')
  assert.equal(existsSync(join(npmCache, '_logs')), true,
    'npm must write its real debug log into the qualified npm cache')
})

test('npm mode refuses an install cache override that overlaps the candidate input', (t) => {
  const life = testLifecycle(t)
  const fixture = makeFixture(life, { candidatePeers: {} })
  const sentinel = join(fixture.root, 'sentinel')
  writeFileSync(sentinel, 'owned\n', { mode: 0o600 })
  const result = runNpmSmoke(fixture, { DSH_TEST_INSTALL_CACHE_ROOT: fixture.root })
  const output = outputOf(result)
  assert.notEqual(result.status, 0, output)
  assert.match(output, /INPUT_UNQUALIFIED: install cache root/u)
  assert.equal(existsSync(join(fixture.root, 'npm-cache')), false,
    'a refused override must not create the npm cache child')
  assert.equal(readFileSync(sentinel, 'utf8'), 'owned\n')
})

test('npm mode keeps the probe isolated when TMPDIR is inside the checkout', (t) => {
  const life = testLifecycle(t)
  const fixture = makeFixture(life, { candidatePeers: {} })
  // A lane runner may put its own temp root inside the checkout (or the
  // caller sets TMPDIR there). The smoke must still create its install probe
  // where Node cannot resolve this workspace's node_modules; otherwise the
  // self-contained row reads the workspace fork and fails as if the tarball
  // leaked it. The `temp/` roots still go through the lifecycle owner so the
  // temp-hygiene gate sees one owner for every test fixture dir. Creating this
  // shared ignored scratch parent is accepted; only the fixture is lifecycle-
  // owned and removed.
  mkdirSync(join(ROOT, 'temp'), { recursive: true })
  const inCheckout = life.tempDir('tarball-smoke-inrepo-', join(ROOT, 'temp'))
  const result = runNpmSmoke(fixture, { TMPDIR: inCheckout, TMP: inCheckout, TEMP: inCheckout })
  const output = outputOf(result)
  assert.equal(result.status, 0, output)
  assert.match(output, /ok\s+@xmoon76\/pi-tui is not resolvable from the installed package \(self-contained\)/)
})

test('checkout containment keeps a ..-prefixed child path inside', () => {
  const parent = join(tmpdir(), 'tarball-smoke-containment')
  assert.equal(isInside(parent, parent), true)
  // The regression this guards: `relative(parent, parent/..cache)` is
  // `..cache`, which a `startsWith('..')` test would misclassify as outside.
  assert.equal(isInside(join(parent, '..cache'), parent), true,
    'a child whose NAME starts with two dots is still inside the checkout')
  assert.equal(isInside(join(parent, '..cache', 'probe'), parent), true)
  assert.equal(isInside(join(parent, '..', 'outside'), parent), false)
  assert.equal(isInside(parent, join(parent, '..cache')), false)
  if (process.platform === 'win32') {
    assert.equal(isInside('D:\\repo', 'C:\\repo'), false, 'a different drive is outside')
  }
})
