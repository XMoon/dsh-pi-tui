#!/usr/bin/env node
/**
 * Fresh single-TUI-package installation gate.
 *
 * This is the SECOND, different distribution proof next to the existing Split
 * smoke: the Split lane starts from a Profile that already declares the three
 * Client platform packages (`legacy-preseed`); this gate creates a brand-new
 * isolated Profile that installs the candidate ONCE (`bundled` provisioning)
 * and proves the TUI package's Client Shell already carries the official
 * Store/Zustand/Immer closure.
 *
 * It accepts an ABSOLUTE candidate tarball path (or exactly one tarball in the
 * package root) and an explicit DSH runtime pin (rc.3/rc.4/rc.5, default rc.5),
 * installs the real npm DSH family into an isolated harness, and drives the
 * PUBLIC explicit Direct and default Daemon `dsh --profile pi-tui` entries
 * through real PTYs. The internal surface records are used only as structured
 * evidence for the official Client Domains readiness; the public painted
 * frames and process lifecycle remain the user-visible authority.
 *
 * F0 is the pristine release gate: `installPlugin()` is called with
 * `seedBuildPolicy: false`, so the isolated Profile is not given
 * `allowBuilds.koffi` by the harness. The report says `controlledKoffi: "NO"`
 * and `pristine: true` for that scenario. F1/F2 historical upgrades may retain
 * an old Profile's existing policy.
 *
 * F0 also qualifies the PUBLIC trusted-profile ACP stdio entry against THIS
 * single-package install: the installed `dist/acp-stdio.mjs` artifact and
 * `acp --help` grammar, the stable no-Host fail-closed code, the ready Host's
 * default-off listener, an explicit Host access enable through the SAME
 * authenticated peer the `/acp` command uses, and the official ACP SDK
 * `initialize` over a real OS child's stdio. Every captured stdout byte must be
 * JSON-RPC NDJSON, and the client's exit must be a NATURAL OS close with code 0:
 * a child that has to be reclaimed by the owned process group fails the gate
 * even when that emergency cleanup succeeds. The controlled
 * `FRESH_PROFILE_FAILPOINT=acp-stdio-hold-open` run withholds the client close
 * to prove that negative branch can never produce a PASS. The
 * Session/Turn/approval matrix is NOT here: the packed
 * `acp.stdio-bridge-a1` Split case owns it.
 *
 * Usage:
 *   node scripts/fresh-profile-install-smoke.mjs <absolute-candidate.tgz> [--dsh <0.2.2-rc.X>]
 *   pnpm smoke:fresh-profile -- [candidate.tgz] [--dsh <0.2.2-rc.X>]
 *
 * @module @xmoon76/dsh-pi-tui/scripts/fresh-profile-install-smoke
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Readable, Transform, Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as acp from '@agentclientprotocol/sdk'
import { parse as parseYaml } from 'yaml'

import {
  dshInvocation,
  installPlugin,
  readJson,
  readCandidatePackageData,
  redact,
  resultText,
  runDsh,
  sha256,
  tmuxRunner,
} from './lib/dsh-smoke-harness.mjs'
import { currentDshQualification } from './lib/dsh-compat.mjs'
import { assertInstalledDshFamily, PACKAGE_ROOT } from './lib/dsh-distribution.mjs'
import { assertInstalledWs, createSplitSmokeProfile } from './lib/split-smoke-profile.mjs'
import { createSplitProcessScope, readStartIdentity } from './lib/split-smoke-processes.mjs'
import { groupStillAlive, stopOwnedGroup } from './lib/owned-process-group.mjs'
import { selectCandidate } from './qualify-tarball.mjs'

const EXPECTED_NAME = '@xmoon76/dsh-pi-tui'
const { versions: supportedDshVersions, recommended: DEFAULT_DSH_TARGET } = currentDshQualification()
const SUPPORTED_DSH_TARGETS = new Set(supportedDshVersions)
const STORE_PACKAGES = ['@deepseek-ai/dsh-client-store', 'zustand', 'immer']
/** The internal ACP stdio Adapter entry the installed candidate must carry. */
const ACP_STDIO_ENTRY = join('dist', 'acp-stdio.mjs')
/** The stable public fail-closed codes of the trusted-profile stdio command. */
const ACP_HOST_NOT_READY = 'ACP_STDIO_HOST_NOT_READY'
const ACP_LISTENER_DISABLED = 'ACP_STDIO_LISTENER_DISABLED'
const KEEP = process.env.FRESH_PROFILE_KEEP === '1'
const REPORT_PATH = process.env.FRESH_PROFILE_REPORT
const FAILPOINT = process.env.FRESH_PROFILE_FAILPOINT ?? ''
/**
 * The CONTROLLED negative of the ACP stdio exit classification: withhold the
 * client close so the public child never receives EOF. The gate must then FAIL
 * as a non-natural exit even though the owned group is cleaned up — a
 * successful emergency cleanup is resource reclamation, never transport proof.
 */
const ACP_STDIO_HOLD_OPEN_FAILPOINT = 'acp-stdio-hold-open'

export class FreshProfileGateError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'FreshProfileGateError'
    this.code = code
    this.details = details
  }
}

function fail(code, message, details = {}) {
  throw new FreshProfileGateError(code, message, details)
}

function assert(condition, message, code = 'ASSERTION_FAILED') {
  if (!condition) fail(code, message)
}

function failpoint(name) {
  if (FAILPOINT === name) fail('TEST_FAILPOINT', `fresh-profile test failpoint: ${name}`)
}

function sleep(ms) {
  return new Promise(resolveSleep => setTimeout(resolveSleep, ms))
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

/** Parse the candidate and explicit runtime pin. */
export function parseFreshProfileArgs(args) {
  const positionals = []
  let dshTarget = DEFAULT_DSH_TARGET
  let upgradeOld
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]
    if (value === '--') continue
    if (value === '--dsh') {
      const next = args[index + 1]
      if (next === undefined || next === '') fail('INPUT_UNQUALIFIED', '--dsh requires an exact DSH version')
      dshTarget = next
      index += 1
      continue
    }
    if (value === '--upgrade-old') {
      const next = args[index + 1]
      if (next === undefined || next === '') fail('INPUT_UNQUALIFIED', '--upgrade-old requires the published 0.5.7 tarball path')
      upgradeOld = next
      index += 1
      continue
    }
    if (value.startsWith('--')) fail('INPUT_UNQUALIFIED', `unknown option: ${value}`)
    positionals.push(value)
  }
  if (positionals.length > 1) fail('INPUT_UNQUALIFIED', `expected at most one candidate tarball, got ${positionals.length}`)
  assert(SUPPORTED_DSH_TARGETS.has(dshTarget), `unsupported DSH target ${dshTarget}; expected one of ${[...SUPPORTED_DSH_TARGETS].join(', ')}`, 'INPUT_UNQUALIFIED')
  return { candidate: positionals[0], dshTarget, upgradeOld }
}

export function resolveFreshCandidate(explicit) {
  if (explicit !== undefined && !isAbsolute(explicit)) {
    fail('INPUT_UNQUALIFIED', `the fresh-profile candidate must be an absolute path: ${explicit}`)
  }
  const selected = selectCandidate(PACKAGE_ROOT, explicit)
  const manifest = readCandidatePackageData(selected)
  assert(manifest.name === EXPECTED_NAME, `candidate name is ${String(manifest.name)}, expected ${EXPECTED_NAME}`, 'INPUT_UNQUALIFIED')
  const sourceVersion = readJson(join(PACKAGE_ROOT, 'package.json'), 'source package.json').version
  assert(manifest.version === sourceVersion, `candidate version is ${String(manifest.version)}, expected ${sourceVersion}`, 'INPUT_UNQUALIFIED')
  return { path: selected, sha256: sha256(selected), manifest }
}

function isInside(dir, root) {
  const rel = relative(root, dir)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

function hasAncestorNodeModules(directory) {
  let current = realpathSync(directory)
  while (true) {
    if (existsSync(join(current, 'node_modules'))) return current
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

export function resolveOldCandidate(explicit) {
  if (explicit === undefined || !isAbsolute(explicit)) {
    fail('INPUT_UNQUALIFIED', 'the --upgrade-old artifact must be an absolute path')
  }
  const selected = selectCandidate(PACKAGE_ROOT, explicit)
  const manifest = readCandidatePackageData(selected)
  assert(manifest.name === EXPECTED_NAME && manifest.version === '0.5.7',
    `the upgrade-old artifact is ${String(manifest.name)}@${String(manifest.version)}, expected ${EXPECTED_NAME}@0.5.7`,
    'INPUT_UNQUALIFIED')
  return { path: selected, sha256: sha256(selected), manifest }
}

export function assertIsolatedWorkRoot(workRoot, checkoutRoot = PACKAGE_ROOT) {
  assert(existsSync(workRoot), `fresh-profile work root does not exist: ${workRoot}`, 'INFRA_ISOLATION_FAILURE')
  const realWork = realpathSync(workRoot)
  assert(!isInside(realWork, realpathSync(checkoutRoot)), `fresh-profile work root is inside the checkout: ${realWork}`, 'INFRA_ISOLATION_FAILURE')
  const polluted = hasAncestorNodeModules(realWork)
  assert(polluted === undefined, `fresh-profile work root has an ancestor node_modules: ${polluted}`, 'INFRA_ISOLATION_FAILURE')
  return realWork
}

export function createFreshWorkRoot(checkoutRoot = PACKAGE_ROOT) {
  const workRoot = mkdtempSync(join(tmpdir(), 'dsh-fresh-profile-'))
  assertIsolatedWorkRoot(workRoot, checkoutRoot)
  return workRoot
}

function writeLauncher(workDir, invocation, env, exitPath, extraEnv = {}) {
  const lines = [
    '#!/bin/sh',
    'set -u',
    `export HOME=${shellQuote(env.HOME)}`,
    `export DSH_HOME=${shellQuote(env.DSH_HOME)}`,
    `export npm_config_registry=${shellQuote(env.npm_config_registry)}`,
    `export NPM_CONFIG_REGISTRY=${shellQuote(env.NPM_CONFIG_REGISTRY)}`,
    `export npm_config_minimum_release_age=${shellQuote(env.npm_config_minimum_release_age)}`,
    `export pnpm_config_minimum_release_age=${shellQuote(env.pnpm_config_minimum_release_age)}`,
    `export npm_config_userconfig=${shellQuote(env.npm_config_userconfig)}`,
    `export NPM_CONFIG_USERCONFIG=${shellQuote(env.NPM_CONFIG_USERCONFIG)}`,
    'unset DSH_PI_TUI_BACKEND',
    ...Object.entries(extraEnv).map(([key, value]) => `export ${key}=${shellQuote(value)}`),
    'export TERM="${TERM:-xterm-256color}"',
    `${shellQuote(invocation[0])} ${shellQuote(invocation[1])} --profile pi-tui`,
    '__status=$?',
    `printf '%s' "$__status" > ${shellQuote(exitPath)}`,
    'exit $__status',
    '',
  ]
  const path = join(workDir, `launcher-${Math.random().toString(36).slice(2)}.sh`)
  writeFileSync(path, lines.join('\n'), { mode: 0o700 })
  return path
}

async function waitFor(predicate, label, timeoutMs = 120_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return
    await sleep(150)
  }
  fail('WAIT_TIMEOUT', `${label} timed out after ${timeoutMs}ms`)
}

function processFacts(profileDir, dshHome) {
  const all = []
  if (process.platform === 'linux' && existsSync('/proc')) {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/u.test(name)) continue
      try {
        const command = readFileSync(`/proc/${name}/cmdline`, 'utf8')
        const environ = readFileSync(`/proc/${name}/environ`, 'utf8')
        if (!environ.split('\0').includes(`DSH_HOME=${dshHome}`)) continue
        if (!command.includes('local-host.mjs') && !command.includes('local-client.mjs')) continue
        all.push({ pid: Number(name), command })
      } catch {
        // The process disappeared while it was enumerated.
      }
    }
  } else {
    const ps = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
    if (ps.status === 0) {
      for (const line of ps.stdout.split('\n')) {
        if (!line.includes(profileDir)) continue
        all.push({ pid: Number(line.trim().split(/\s+/u)[0]), command: line })
      }
    }
  }
  const host = all.filter(entry => entry.command.includes('local-host.mjs'))
  const client = all.filter(entry => entry.command.includes('local-client.mjs'))
  return { host, client, dshHome }
}

async function runPaintedSurface({ workDir, profileDir, harnessDir, env, label, extraEnv = {} }) {
  const invocation = dshInvocation(harnessDir)
  const exitPath = join(workDir, `${label}-exit.txt`)
  const launcher = writeLauncher(workDir, invocation, env, exitPath, extraEnv)
  const socket = `fresh-${label}-${process.pid}-${Date.now().toString(36)}`
  const tmux = tmuxRunner(socket, label, { ...env, ...extraEnv, TERM: 'xterm-256color' })
  let frame = ''
  try {
    const started = tmux.tmux(['new-session', '-d', '-s', label, '-x', '120', '-y', '40', launcher], { timeout: 20_000 })
    if (started.status !== 0) fail('SURFACE_BOOT_FAILURE', `${label}: tmux failed to start: ${resultText(started)}`)
    let sawFrame = false
    await waitFor(() => {
      frame = tmux.capturePane()
      if (label === 'daemon' && frame.includes('Choose your runtime') && frame.includes('Later') && frame.includes('Confirm [Enter]')) { sawFrame = true; return true }
      if (label !== 'daemon' && /[╭╮╰╯]/u.test(frame) && /type a message|New session|DeepSeek|dsh-pi-tui/u.test(frame)) { sawFrame = true; return true }
      return !tmux.hasSession()
    }, `${label} painted frame`, 180_000)
    assert(sawFrame, `${label}: no painted TUI frame; tail=${frame.replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(-800)}`, 'SURFACE_BOOT_FAILURE')
    return { tmux, exitPath }
  } catch (error) {
    tmux.stop()
    throw error
  }
}

async function finishPaintedSurface({ tmux, exitPath, label }) {
  try {
    tmux.sendLiteral('/exit')
    tmux.sendKey('Enter')
    await waitFor(() => !tmux.hasSession(), `${label} exit`, 90_000)
    const status = Number(readFileSync(exitPath, 'utf8'))
    assert(status === 0, `${label}: exited ${String(status)}`, 'SURFACE_EXIT_FAILURE')
    return status
  } finally {
    tmux.stop()
  }
}

const STORE_PROBE_SOURCE = `
import { registerHooks } from 'node:module'
import { writeFileSync } from 'node:fs'
const resultPath = process.env.FRESH_PROFILE_STORE_PROBE
const storePackages = ['@deepseek-ai/dsh-client-store', 'zustand', 'immer']
const isStoreClosure = specifier => storePackages.some(name => specifier === name || specifier.startsWith(name + '/'))
const state = { storeRequests: 0, storeClosureRequests: 0, externalStoreRequests: 0, storeInjected: false, storeIdentityStable: true, firstStore: null, resolutions: [] }
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context)
    if (isStoreClosure(specifier) || specifier.startsWith('@deepseek-ai/dsh-')) {
      state.resolutions.push({ specifier, url: result.url })
    }
    return result
  },
})
function writeResult() {
  if (typeof resultPath === 'string' && resultPath !== '') {
    writeFileSync(resultPath, JSON.stringify(state, null, 2) + '\\n', { mode: 0o600 })
  }
}
const originalDefineProperty = Object.defineProperty
Object.defineProperty = function (target, property, descriptor) {
  if (target === globalThis && property === 'window' && descriptor?.value !== null && typeof descriptor?.value === 'object') {
    const loader = descriptor.value.__ModuleLoader__
    if (loader !== null && typeof loader === 'object' && typeof loader.load === 'function') {
      const originalLoad = loader.load
      descriptor = {
        ...descriptor,
        value: {
          ...descriptor.value,
          __ModuleLoader__: {
            load: registration => originalLoad({
              ...registration,
              factory: requireModule => registration.factory(specifier => {
                const value = requireModule(specifier)
                if (isStoreClosure(specifier)) {
                  state.storeClosureRequests += 1
                  if (specifier !== '@deepseek-ai/dsh-client-store') state.externalStoreRequests += 1
                }
                if (specifier === '@deepseek-ai/dsh-client-store') {
                  state.storeRequests += 1
                  state.storeInjected = true
                  if (state.firstStore === null) state.firstStore = value
                  else if (value !== state.firstStore) state.storeIdentityStable = false
                  writeResult()
                }
                return value
              }),
            }),
          },
        },
      }
    }
  }
  return originalDefineProperty.call(Object, target, property, descriptor)
}
process.on('exit', writeResult)
`

function writeStoreProbe(workDir) {
  const path = join(workDir, 'store-identity-probe.mjs')
  writeFileSync(path, STORE_PROBE_SOURCE.trimStart(), { mode: 0o600 })
  return path
}

export function assertOrdinaryDependencies(profilePackage) {
  const requireFrom = createRequire(join(profilePackage, 'package.json'))
  for (const name of ['ws', 'zod', 'yaml']) {
    try {
      requireFrom.resolve(name)
    } catch (error) {
      fail('PROFILE_DEPENDENCY_MISSING', `the installed TUI package cannot resolve ordinary dependency ${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

export function assertBundledClientChunk(profilePackage) {
  const manifest = readJson(join(profilePackage, 'package.json'), 'installed TUI package.json')
  for (const name of STORE_PACKAGES) {
    assert(manifest.dependencies?.[name] === undefined, `the installed TUI package declares runtime dependency ${name}`, 'BUNDLED_CLOSURE_INVALID')
    assert(manifest.peerDependencies?.[name] === undefined, `the installed TUI package declares runtime peer ${name}`, 'BUNDLED_CLOSURE_INVALID')
  }
  const distDir = join(profilePackage, 'dist')
  const files = readdirSync(distDir).filter(name => name.endsWith('.mjs'))
  let storeChunk
  for (const file of files) {
    const text = readFileSync(join(distDir, file), 'utf8')
    if (text.includes('createSnapshotStore') && text.includes('defineStore')) {
      assert(storeChunk === undefined, `the Store implementation lives in more than one chunk: ${storeChunk}, ${file}`, 'BUNDLED_CLOSURE_INVALID')
      storeChunk = file
    }
    const external = [...text.matchAll(/(?:from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\))/gu)]
      .map(match => match[1] ?? match[2] ?? match[3] ?? match[4])
      .filter(specifier => STORE_PACKAGES.some(name => specifier === name || specifier.startsWith(`${name}/`)))
    assert(external.length === 0, `${file} still has an external Store/Zustand/Immer import: ${external.join(', ')}`, 'BUNDLED_CLOSURE_INVALID')
  }
  assert(storeChunk !== undefined, 'no packed Client chunk carries the bundled Store implementation', 'BUNDLED_CLOSURE_INVALID')
  return { storeChunk, files: files.length }
}

function assertProfileRoot(profileDir, expectedDependencies = [EXPECTED_NAME], { requirePristine = false } = {}) {
  const manifest = readJson(join(profileDir, 'package.json'), 'profile package.json')
  const dependencies = Object.keys(manifest.dependencies ?? {}).sort()
  const expected = [...expectedDependencies].sort()
  assert(JSON.stringify(dependencies) === JSON.stringify(expected),
    `the fresh profile root dependencies are ${JSON.stringify(dependencies)}, expected ${JSON.stringify(expected)}`, 'PROFILE_MANIFEST_INVALID')
  if (expectedDependencies.length === 1) {
    for (const name of STORE_PACKAGES) {
      assert(!existsSync(join(profileDir, 'node_modules', ...name.split('/'))), `the fresh profile installs ${name}`, 'PROFILE_MANIFEST_INVALID')
    }
  }
  const bundles = manifest.dsh?.profile?.bundles ?? []
  assert(bundles.includes(EXPECTED_NAME), 'the TUI bundle row is missing from the fresh profile', 'PROFILE_MANIFEST_INVALID')
  const workspacePath = join(profileDir, 'pnpm-workspace.yaml')
  const workspace = existsSync(workspacePath) ? (parseYaml(readFileSync(workspacePath, 'utf8')) ?? {}) : {}
  const allowBuilds = workspace.allowBuilds !== null && typeof workspace.allowBuilds === 'object' && !Array.isArray(workspace.allowBuilds)
    ? workspace.allowBuilds
    : {}
  const hasKoffiDecision = Object.hasOwn(allowBuilds, 'koffi')
  assert(!requirePristine || !hasKoffiDecision,
    'the fresh profile has a pre-seeded allowBuilds.koffi decision', 'PROFILE_MANIFEST_INVALID')
  return { dependencies, bundles, hasKoffiDecision }
}

async function internalDomainEvidence({ workDir, profileDir, harnessDir, profilePackage, env }) {
  const probePath = writeStoreProbe(workDir)
  const probeResult = join(workDir, 'store-identity-probe.json')
  const scope = createSplitProcessScope()
  const anchor = join(harnessDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  const client = new scope.SurfaceEntryProcess(join(profilePackage, 'dist', 'local-client.mjs'), {
    cwd: profileDir,
    env: { ...env, NODE_OPTIONS: `--import=${pathToFileURL(probePath).href}`, FRESH_PROFILE_STORE_PROBE: probeResult },
    anchor,
    profile: 'pi-tui',
    scratch: join(workDir, 'domain-scratch'),
    workDir,
  })
  try {
    await client.waitFor(record => record.m4a0 === 'host-authenticated', 'Client authenticated the Daemon Host', 180_000)
    await client.waitFor(record => record.m4b2s === 'qualification' && record.op === 'startup-stage' && record.stage === 'domains-ready', 'official Client Domains ready', 180_000)
    await client.waitFor(record => record.m4a0 === 'ready' && record.surfaceMounted === true, 'TUI Surface mounted', 180_000)
    const recordIndex = predicate => client.records.findIndex(predicate)
    const authenticatedIndex = recordIndex(record => record.m4a0 === 'host-authenticated')
    const domainsIndex = recordIndex(record => record.m4b2s === 'qualification' && record.op === 'startup-stage' && record.stage === 'domains-ready')
    const surfaceIndex = recordIndex(record => record.m4a0 === 'ready' && record.surfaceMounted === true)
    assert(authenticatedIndex >= 0 && domainsIndex > authenticatedIndex && surfaceIndex > domainsIndex,
      `the Client load order is not authenticated -> domains-ready -> surface-ready: ${JSON.stringify([authenticatedIndex, domainsIndex, surfaceIndex])}`,
      'DAEMON_LOAD_ORDER_FAILURE')
    const order = ['host-authenticated', 'domains-ready', 'surface-ready']
    client.send('/exit\r')
    const exit = await client.waitForExit(120_000)
    assert(exit.code === 0, `the structured Domain Client exited ${JSON.stringify(exit)}`, 'DAEMON_CLIENT_EXIT_FAILURE')
    const probe = existsSync(probeResult) ? readJson(probeResult, 'store identity probe') : undefined
    assert(probe?.storeInjected === true, 'no official /client bundle requested the platform store', 'STORE_IDENTITY_MISSING')
    assert(probe?.storeIdentityStable === true, 'the platform store was not ONE stable namespace', 'STORE_DUPLICATE_INSTANCE')
    const externalStore = (probe?.resolutions ?? []).filter(entry => STORE_PACKAGES.some(name => entry.specifier === name || entry.specifier.startsWith(`${name}/`)))
    assert(probe?.externalStoreRequests === 0, `the Client requested Store closure through the platform loader: ${String(probe?.externalStoreRequests)}`, 'STORE_ROOT_OUTSIDE_PROFILE')
    assert(externalStore.length === 0, `the Client resolved Store closure externally: ${externalStore.map(entry => entry.specifier).join(', ')}`, 'STORE_ROOT_OUTSIDE_PROFILE')
    return {
      loadOrder: order,
      storeRequests: probe.storeRequests,
      storeClosureRequests: probe.storeClosureRequests,
      externalStoreRequests: probe.externalStoreRequests,
      storeIdentityStable: true,
      externalStoreResolutions: 0,
    }
  } finally {
    if (!client.exited) await client.dispose()
    if (scope.darwinScope !== undefined && process.platform === 'darwin') {
      try { await scope.darwinScope.stopServer() } catch { /* best effort */ }
    }
  }
}

function processStartIdentity(pid) {
  const linux = readStartIdentity(pid)
  if (linux !== undefined) return linux
  const ps = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' })
  if (ps.status !== 0) return undefined
  const text = ps.stdout.trim()
  return text === '' ? undefined : text
}

export function assertSingleHost(facts, expectedIdentity, label, identityOf = processStartIdentity) {
  assert(facts.host.length === 1, `${label}: expected exactly one Daemon Host, saw ${facts.host.length}`, 'DAEMON_HOST_IDENTITY_FAILURE')
  const current = { pid: facts.host[0].pid, start: identityOf(facts.host[0].pid) }
  assert(Number.isInteger(current.pid) && current.start !== undefined, `${label}: the Daemon Host has no stable start identity`, 'DAEMON_HOST_IDENTITY_FAILURE')
  if (expectedIdentity !== undefined) {
    assert(current.pid === expectedIdentity.pid && current.start === expectedIdentity.start,
      `${label}: the Daemon Host was replaced (${JSON.stringify(expectedIdentity)} -> ${JSON.stringify(current)})`, 'DAEMON_HOST_IDENTITY_FAILURE')
  }
  return current
}

/** Every live OS process running THIS installed profile's ACP stdio Adapter. */
function liveAdapterProcesses(profilePackage) {
  const expected = join(realpathSync(profilePackage), ACP_STDIO_ENTRY)
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8' })
  if (ps.status !== 0) fail('A2_QUISCENCE_UNPROVEN', `the process table could not be read: ${resultText(ps)}`)
  return ps.stdout.split('\n').filter(line => line.includes(expected))
}

/**
 * Validate the COMPLETE captured stdout as newline-delimited JSON-RPC 2.0:
 * one terminated line per frame, no banner/help/log bytes around them, and no
 * lossy UTF-8 decoding. The frame count and byte length are recorded, never
 * pinned.
 */
function protocolStdout(raw) {
  if (raw.length === 0) return { valid: false, frames: 0 }
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw)
  } catch {
    return { valid: false, frames: 0 }
  }
  if (!text.endsWith('\n')) return { valid: false, frames: 0 }
  let frames = 0
  for (const line of text.slice(0, -1).split('\n')) {
    let value
    try {
      value = JSON.parse(line)
    } catch {
      return { valid: false, frames }
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value) || value.jsonrpc !== '2.0') {
      return { valid: false, frames }
    }
    frames += 1
  }
  return { valid: frames > 0, frames }
}

/** Await one owned child's real OS close with a bounded timer that is cleared. */
function awaitChildClose(exit, timeoutMs) {
  let timer
  const deadline = new Promise((resolveDeadline) => {
    timer = setTimeout(() => resolveDeadline({ code: null, signal: null, timedOut: true }), timeoutMs)
  })
  return Promise.race([exit, deadline]).finally(() => clearTimeout(timer))
}

async function quiesceDaemon({ dsh, profile, daemon }) {
  try { daemon?.tmux.stop() } catch { /* already gone */ }
  try {
    runDsh(dsh, ['--profile', 'pi-tui', 'daemon', 'stop'], profile.profileDir, profile.env, 30_000)
  } catch { /* the explicit process cleanup below is the backstop */ }
  const gone = async () => {
    const facts = processFacts(profile.profileDir, profile.dshHome)
    return facts.host.length === 0 && facts.client.length === 0
  }
  try {
    await waitFor(gone, 'fresh-profile Daemon cleanup', 30_000)
    return
  } catch { /* SIGTERM the owned processes below */ }
  let facts = processFacts(profile.profileDir, profile.dshHome)
  for (const entry of [...facts.host, ...facts.client]) {
    try { process.kill(entry.pid, 'SIGTERM') } catch { /* already gone */ }
  }
  await sleep(1_000)
  facts = processFacts(profile.profileDir, profile.dshHome)
  for (const entry of [...facts.host, ...facts.client]) {
    try { process.kill(entry.pid, 'SIGKILL') } catch { /* already gone */ }
  }
  await sleep(250)
  await waitFor(gone, 'fresh-profile Daemon cleanup after SIGKILL', 5_000)
}

function daemonStatus(dsh, profileDir, env) {
  const result = runDsh(dsh, ['--profile', 'pi-tui', 'daemon', 'status'], profileDir, env, 120_000)
  const fields = {}
  for (const line of `${result.stdout ?? ''}\n${result.stderr ?? ''}`.split('\n')) {
    const at = line.indexOf('=')
    if (at > 0 && !line.includes(' ') && /^[a-z-]+=/u.test(line)) fields[line.slice(0, at)] = line.slice(at + 1)
  }
  return { status: result.status, fields }
}

async function runLiveEvidence({ profile, profileRoot, bundled, workDir, candidate, acpStdio }) {
  const dsh = dshInvocation(profile.harnessDir)
  const direct = await runPaintedSurface({
    workDir,
    profileDir: profile.profileDir,
    harnessDir: profile.harnessDir,
    env: profile.env,
    label: 'direct',
    extraEnv: { DSH_PI_TUI_BACKEND: 'direct' },
  })
  const directExit = await finishPaintedSurface({ ...direct, label: 'direct' })

  let daemon
  try {
    daemon = await runPaintedSurface({
      workDir,
      profileDir: profile.profileDir,
      harnessDir: profile.harnessDir,
      env: profile.env,
      label: 'daemon',
    })
    assert(/>\s+Later/u.test(daemon.tmux.capturePane()), 'default onboarding does not select a management action', 'SURFACE_BOOT_FAILURE')
    daemon.tmux.sendKey('Enter')
    await waitFor(() => !daemon.tmux.capturePane().includes('Choose your runtime') && /❯|type a message/u.test(daemon.tmux.capturePane()), 'default onboarding Later returned to composer', 90_000)
    daemon.tmux.sendLiteral('onboarding-probe')
    await waitFor(() => /❯\s*onboarding-probe/u.test(daemon.tmux.capturePane()), 'real composer accepted input after Later', 90_000)
    daemon.tmux.sendKey('C-u')
    await waitFor(() => !daemon.tmux.capturePane().includes('onboarding-probe'), 'real composer cleared input after Later', 90_000)
  } catch (error) {
    await quiesceDaemon({ dsh, profile })
    throw error
  }
  let normalCompletion = false
  try {
    await waitFor(() => processFacts(profile.profileDir, profile.dshHome).client.length === 1, 'public Daemon Client process', 180_000)
    const status = daemonStatus(dsh, profile.profileDir, profile.env)
    assert(status.status === 0 && status.fields.host === 'ready', `daemon status did not report an authenticated Host: ${JSON.stringify(status.fields)}`, 'DAEMON_HOST_FAILURE')
    const beforeExit = processFacts(profile.profileDir, profile.dshHome)
    const hostIdentity = assertSingleHost(beforeExit, undefined, 'before Client exit')
    assert(beforeExit.client.length === 1, `expected one Daemon Client process, saw ${beforeExit.client.length}`, 'DAEMON_CLIENT_FAILURE')
    failpoint('after-daemon-start')
    if (acpStdio !== undefined) {
      // A2: the pristine-profile public ACP stdio qualification. It proves the
      // public command against THIS Host/TUI; the Session/Turn matrix stays
      // with the inherited packed `acp.stdio-bridge-a1` case.
      const tuiClientPid = beforeExit.client[0].pid
      const acpScope = createSplitProcessScope()
      const acpRequestId = `fresh-a2-acp-access-${String(process.pid)}-${Date.now().toString(36)}`
      let acpPeer
      let listenerSubmitted = false
      let acpError
      try {
        // A2-LISTENER-OFF: a fresh Host is READY with ACP off, and the public
        // command must fail closed without enabling anything or replacing Host.
        const offStatus = daemonStatus(dsh, profile.profileDir, profile.env)
        assert(offStatus.status === 0 && offStatus.fields.host === 'ready',
          `daemon status did not report a ready Host before the ACP checks: ${JSON.stringify(offStatus.fields)}`, 'DAEMON_HOST_FAILURE')
        assert(offStatus.fields.acp === 'disabled',
          `a fresh profile must start with acp=disabled, saw ${JSON.stringify(offStatus.fields)}`, 'A2_IDENTITY_MISMATCH')
        assert(offStatus.fields['acp-socket'] === undefined,
          'the default-off Host already advertises an ACP socket', 'A2_IDENTITY_MISMATCH')
        const offCommand = runDsh(dsh, ['--profile', 'pi-tui', 'acp', 'stdio'], profile.profileDir, profile.env)
        assert(offCommand.status === 3,
          `dsh --profile pi-tui acp stdio with the default-off listener exited ${String(offCommand.status)}, expected 3: ${redact(resultText(offCommand))}`,
          'A2_PUBLIC_LISTENER_OFF_NOT_FAIL_CLOSED')
        assert((offCommand.stdout ?? '') === '',
          `the default-off acp stdio command wrote ${String(Buffer.byteLength(offCommand.stdout ?? ''))} stdout bytes`, 'A2_STDOUT_NON_PROTOCOL')
        assert((offCommand.stderr ?? '').includes(ACP_LISTENER_DISABLED),
          `the default-off acp stdio stderr lacks ${ACP_LISTENER_DISABLED}: ${redact(offCommand.stderr ?? '')}`,
          'A2_PUBLIC_LISTENER_OFF_NOT_FAIL_CLOSED')
        assertSingleHost(processFacts(profile.profileDir, profile.dshHome), hostIdentity, 'after the default-off stdio command')
        assert(daemon.tmux.hasSession(), 'the default-off acp stdio command exited the running TUI')
        acpStdio.listenerOff = {
          acp: offStatus.fields.acp,
          socketPresent: false,
          exitCode: offCommand.status,
          stdoutBytes: Buffer.byteLength(offCommand.stdout ?? ''),
          stderrCode: ACP_LISTENER_DISABLED,
          hostIdentityPreserved: true,
        }
        // A2-EXPLICIT-ON: the SAME authenticated Host access the `/acp` command
        // uses. The Peer is test setup only and never answers ACP itself.
        acpPeer = new acpScope.EntryProcess('peer', profile.entries.client, {
          ...profile.base,
          env: { ...profile.env, SPLIT_PROCESS_CLIENT_MODE: 'peer' },
        })
        await acpPeer.waitFor(record => record.m4a0 === 'ready', 'pristine-profile ACP access peer ready', 180_000)
        acpPeer.send({ op: 'qualification-acp-access', requestId: acpRequestId, acpEnabled: true })
        const enabled = await acpPeer.waitFor(record => record.op === 'acp-access' && record.requestId === acpRequestId,
          'pristine-profile ACP access enable', 120_000)
        assert(enabled.ok === true, `the Host refused the explicit ACP enable: ${String(enabled.errorCode ?? 'unknown')}`, 'A2_IDENTITY_MISMATCH')
        assert(enabled.status?.state === 'enabled',
          `the Host ACP listener is ${JSON.stringify(enabled.status?.state)}, expected enabled`, 'A2_IDENTITY_MISMATCH')
        listenerSubmitted = true
        const onStatus = daemonStatus(dsh, profile.profileDir, profile.env)
        assert(onStatus.status === 0 && onStatus.fields.host === 'ready' && onStatus.fields.acp === 'enabled',
          `the public daemon status did not confirm the explicitly enabled listener: ${JSON.stringify(onStatus.fields)}`, 'A2_IDENTITY_MISMATCH')
        assert(typeof onStatus.fields['acp-socket'] === 'string' && onStatus.fields['acp-socket'] !== '',
          'the enabled listener advertises no public ACP socket', 'A2_IDENTITY_MISMATCH')
        assertSingleHost(processFacts(profile.profileDir, profile.dshHome), hostIdentity, 'after the ACP enable')
        // A2-STDIO-INIT: the official SDK over the REAL public process.
        const command = spawn(profile.dshInvocation[0], [profile.dshInvocation[1], '--profile', 'pi-tui', 'acp', 'stdio'], {
          cwd: profile.profileDir,
          env: profile.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
        })
        const rawChunks = []
        let stderrBytes = 0
        const tap = new Transform({
          transform: (chunk, _encoding, callback) => {
            rawChunks.push(Buffer.from(chunk))
            callback(null, chunk)
          },
        })
        command.stdout.pipe(tap)
        command.stderr.on('data', (chunk) => { stderrBytes += chunk.length })
        const exit = new Promise((resolveExit) => {
          command.once('close', (code, signal) => resolveExit({ code, signal, timedOut: false }))
        })
        let connection
        let acpInitialized
        let acpExitCode
        let liveAdapterCount
        let transportFailure
        try {
          connection = acp.client({ name: 'fresh-profile-a2-qualification' })
            .connect(acp.ndJsonStream(Writable.toWeb(command.stdin), Readable.toWeb(tap)))
          let initTimer
          acpInitialized = await Promise.race([
            connection.agent.request(acp.methods.agent.initialize, {
              protocolVersion: acp.PROTOCOL_VERSION,
              clientCapabilities: {},
            }),
            new Promise((_resolve, rejectWait) => {
              initTimer = setTimeout(() => rejectWait(new Error('the public ACP stdio initialize did not answer')), 60_000)
            }),
          ]).finally(() => clearTimeout(initTimer))
          assert(acpInitialized?.protocolVersion === 1,
            `the Host did not answer ACP v1: ${JSON.stringify(acpInitialized)}`, 'A2_STDIO_PROTOCOL_FAILURE')
          assert(acpInitialized?.agentInfo?.name === 'dsh-pi-tui',
            `agentInfo.name is ${JSON.stringify(acpInitialized?.agentInfo?.name)}, expected dsh-pi-tui`, 'A2_IDENTITY_MISMATCH')
          assert(acpInitialized?.agentInfo?.version === candidate.manifest.version,
            `agentInfo.version is ${JSON.stringify(acpInitialized?.agentInfo?.version)}, expected the installed candidate ${candidate.manifest.version}`,
            'A2_EVIDENCE_MISMATCH')
          // Positive control for the installed entry: the public command really
          // runs THIS profile's adapter, so the post-exit absence probe below
          // discriminates instead of passing vacuously.
          liveAdapterCount = liveAdapterProcesses(profile.profilePackage).length
          assert(liveAdapterCount === 1,
            `the public acp stdio command must own exactly one live installed adapter, saw ${String(liveAdapterCount)}`,
            'A2_QUISCENCE_UNPROVEN')
          const paintedDuring = daemon.tmux.capturePane()
          assert(/[╭╮╰╯]/u.test(paintedDuring) && /type a message|New session|DeepSeek|dsh-pi-tui/u.test(paintedDuring),
            'the TUI frame was no longer painted while the ACP client was attached', 'A2_COEXIST_FAILURE')
        } catch (error) {
          transportFailure = error
        } finally {
          // The hold-open failpoint withholds the client close on purpose, so
          // the CONTROLLED negative proves the timeout branch below can never
          // produce a PASS. A normal run always closes the SDK connection and
          // the child's stdin, then waits for the REAL OS close.
          if (FAILPOINT !== ACP_STDIO_HOLD_OPEN_FAILPOINT) {
            try { connection?.close() } catch { /* already closed */ }
            try { command.stdin.end() } catch { /* already ended */ }
          }
          const closed = await awaitChildClose(exit, 60_000)
          let exitFailure
          if (closed.timedOut) {
            // Emergency reclamation is NOT transport success: a child that
            // never exited naturally fails this qualification even when the
            // owned group is provably stopped.
            const stopped = await stopOwnedGroup(command, 'SIGTERM')
            const quiesced = stopped && !groupStillAlive(command)
            exitFailure = new FreshProfileGateError(quiesced ? 'ACP_STDIO_EXIT_TIMEOUT' : 'A2_QUISCENCE_UNPROVEN',
              `the public acp stdio child did not exit naturally after its client closed (emergency owned-group cleanup ${quiesced ? 'succeeded' : 'unproven'}; reclamation is not transport success)`)
          } else if (closed.code !== 0) {
            exitFailure = new FreshProfileGateError('ACP_STDIO_EXIT_NONZERO',
              `the public acp stdio command exited ${String(closed.code)} (${String(closed.signal)})`)
          } else if (groupStillAlive(command)) {
            exitFailure = new FreshProfileGateError('A2_QUISCENCE_UNPROVEN',
              'the public ACP stdio process group still has a live member after its close')
          } else {
            // Only a natural, observed OS close code is ever recorded as the
            // successful transport exit.
            acpExitCode = closed.code
          }
          transportFailure ??= exitFailure
        }
        if (transportFailure !== undefined) throw transportFailure
        assert(acpExitCode === 0,
          `the public acp stdio command must exit naturally with code 0, saw ${String(acpExitCode)}`, 'ACP_STDIO_EXIT_NONZERO')
        const raw = Buffer.concat(rawChunks)
        const frames = protocolStdout(raw)
        assert(frames.valid,
          `the public acp stdio stdout is not complete NDJSON JSON-RPC: ${redact(raw.toString('utf8').slice(0, 400))}`, 'A2_STDOUT_NON_PROTOCOL')
        const afterFacts = processFacts(profile.profileDir, profile.dshHome)
        assertSingleHost(afterFacts, hostIdentity, 'after the ACP stdio client exit')
        assert(afterFacts.client.some(entry => entry.pid === tuiClientPid),
          'the ACP stdio client exit stopped the running TUI Client', 'A2_COEXIST_FAILURE')
        const afterExitStatus = daemonStatus(dsh, profile.profileDir, profile.env)
        assert(afterExitStatus.status === 0 && afterExitStatus.fields.host === 'ready',
          `the Host was not ready after the ACP client exit: ${JSON.stringify(afterExitStatus.fields)}`, 'A2_COEXIST_FAILURE')
        assert(liveAdapterProcesses(profile.profilePackage).length === 0, 'an ACP stdio adapter outlived its client', 'A2_QUISCENCE_UNPROVEN')
        acpStdio.explicitEnable = { state: 'enabled', publicAcp: onStatus.fields.acp, socketPresent: true }
        acpStdio.initialize = {
          protocolVersion: acpInitialized.protocolVersion,
          agentName: acpInitialized.agentInfo.name,
          agentVersion: acpInitialized.agentInfo.version,
        }
        acpStdio.stdout = { bytes: raw.length, frames: frames.frames, sha256: createHash('sha256').update(raw).digest('hex') }
        acpStdio.exitCode = acpExitCode
        acpStdio.stderrBytes = stderrBytes
        acpStdio.liveAdapters = liveAdapterCount
        acpStdio.adapterQuiesced = true
        acpStdio.hostIdentity = hostIdentity
        acpStdio.hostReadyAfterExit = afterExitStatus.fields.host === 'ready'
        acpStdio.tuiSurvived = true
        // The success REPORT itself must carry the observed natural exit: an
        // emergency cleanup or a synthetic constant can never satisfy this.
        assert(acpStdio.exitCode === 0,
          'the A2 success report must record the observed natural child exit code 0', 'ACP_STDIO_EXIT_NONZERO')
      } catch (error) {
        acpError = error
      } finally {
        if (listenerSubmitted) {
          try {
            const disableId = `${acpRequestId}-disable`
            acpPeer.send({ op: 'qualification-acp-access', requestId: disableId, acpEnabled: false })
            const disabled = await acpPeer.waitFor(record => record.op === 'acp-access' && record.requestId === disableId,
              'pristine-profile ACP access disable', 120_000)
            assert(disabled.ok === true,
              `the Host refused to restore the default-off listener: ${String(disabled.errorCode ?? 'unknown')}`, 'A2_QUISCENCE_UNPROVEN')
            assert(disabled.status?.state === 'disabled',
              `the Host ACP listener is ${JSON.stringify(disabled.status?.state)} after the restore, expected disabled`, 'A2_QUISCENCE_UNPROVEN')
            const restored = daemonStatus(dsh, profile.profileDir, profile.env)
            assert(restored.status === 0 && restored.fields.host === 'ready'
              && restored.fields.acp === 'disabled' && restored.fields['acp-socket'] === undefined,
              `the public daemon status did not return to the default-off listener: ${JSON.stringify(restored.fields)}`, 'A2_QUISCENCE_UNPROVEN')
            acpStdio.listenerRestoredOff = true
          } catch (error) {
            acpError ??= error
          }
        }
        try {
          if (acpPeer !== undefined) await acpPeer.shutdown()
        } catch (error) {
          acpError ??= error
        }
        if (acpScope.darwinScope !== undefined && process.platform === 'darwin') {
          try { await acpScope.darwinScope.stopServer() } catch { /* best effort */ }
        }
      }
      if (acpError !== undefined) throw acpError
      const settled = processFacts(profile.profileDir, profile.dshHome)
      assert(settled.client.length === 1 && settled.client[0].pid === tuiClientPid,
        `the ACP qualification left an extra Client process: ${JSON.stringify(settled.client.map(entry => entry.pid))}`, 'A2_QUISCENCE_UNPROVEN')
      acpStdio.peerQuiesced = true
    }
    await finishPaintedSurface({ ...daemon, label: 'daemon' })
    await waitFor(() => processFacts(profile.profileDir, profile.dshHome).client.length === 0, 'public Daemon Client exit', 90_000)
    assertSingleHost(processFacts(profile.profileDir, profile.dshHome), hostIdentity, 'after Client exit')
    failpoint('after-client-exit')

    const domains = await internalDomainEvidence({
      workDir,
      profileDir: profile.profileDir,
      harnessDir: profile.harnessDir,
      profilePackage: profile.profilePackage,
      env: profile.env,
    })
    assertSingleHost(processFacts(profile.profileDir, profile.dshHome), hostIdentity, 'after domain evidence')

    const stop = runDsh(dsh, ['--profile', 'pi-tui', 'daemon', 'stop'], profile.profileDir, profile.env, 120_000)
    await waitFor(() => processFacts(profile.profileDir, profile.dshHome).host.length === 0, 'Daemon Host stop', 90_000)
    normalCompletion = true
    return {
      profileRoot,
      bundled,
      direct: { painted: true, exitCode: directExit },
      daemon: {
        painted: true,
        hostReady: status.fields.host === 'ready',
        oneClient: beforeExit.client.length === 1,
        hostIdentity,
        clientExited: true,
        hostPreserved: true,
        hostStopped: true,
        stopCommandStatus: stop.status,
        ...domains,
      },
      ...(acpStdio === undefined ? {} : { acpStdio }),
    }
  } finally {
    if (!normalCompletion) await quiesceDaemon({ dsh, profile, daemon })
  }
}

async function runScenario({ candidate, dshTarget, workDir }) {
  mkdirSync(workDir, { recursive: true })
  const profile = createSplitSmokeProfile({
    tarball: candidate.path,
    targetDshVersion: dshTarget,
    workDir,
    clientPlatformProvisioning: 'bundled',
    seedBuildPolicy: false,
  })
  assert(profile.buildPolicyPreseeded === false, 'F0 unexpectedly pre-seeded the build policy')
  assertInstalledDshFamily(profile.harnessDir, dshTarget)
  assertOrdinaryDependencies(profile.profilePackage)
  const profileRoot = assertProfileRoot(profile.profileDir, [EXPECTED_NAME], { requirePristine: true })
  const bundled = assertBundledClientChunk(profile.profilePackage)
  // A2-PUBLIC-NO-HOST: before this run ever starts a Host, the pristine install
  // must expose the public `acp stdio` grammar and fail closed with the stable
  // missing-Host code, without creating or enabling anything.
  const installedAcpEntry = join(profile.profilePackage, ACP_STDIO_ENTRY)
  assert(existsSync(installedAcpEntry) && statSync(installedAcpEntry).isFile(),
    `the installed candidate carries no regular ACP stdio adapter: ${installedAcpEntry}`, 'PROFILE_ACP_ENTRY_INVALID')
  assert(profile.manifest.bin === undefined, 'the installed candidate must not add a package bin', 'PROFILE_ACP_ENTRY_INVALID')
  assert(!Object.keys(profile.manifest.exports ?? {}).includes('./acp-stdio'),
    'the internal ACP stdio adapter must not become a public export', 'PROFILE_ACP_ENTRY_INVALID')
  const acpHelp = runDsh(profile.dshInvocation, ['--profile', 'pi-tui', 'acp', '--help'], profile.profileDir, profile.env)
  assert(acpHelp.status === 0,
    `dsh --profile pi-tui acp --help exited ${String(acpHelp.status)}: ${redact(resultText(acpHelp))}`, 'PUBLIC_ACP_ENTRY_INVALID')
  for (const verb of ['stdio', 'status', 'enable', 'disable']) {
    assert((acpHelp.stdout ?? '').includes(verb),
      `the public acp --help does not list the ${verb} command`, 'PUBLIC_ACP_ENTRY_INVALID')
  }
  const acpNoHost = runDsh(profile.dshInvocation, ['--profile', 'pi-tui', 'acp', 'stdio'], profile.profileDir, profile.env)
  assert(acpNoHost.status === 3,
    `dsh --profile pi-tui acp stdio without a Host exited ${String(acpNoHost.status)}, expected 3: ${redact(resultText(acpNoHost))}`,
    'A2_PUBLIC_NO_HOST_NOT_FAIL_CLOSED')
  assert((acpNoHost.stdout ?? '') === '',
    `the no-Host acp stdio command wrote ${String(Buffer.byteLength(acpNoHost.stdout ?? ''))} stdout bytes`, 'A2_STDOUT_NON_PROTOCOL')
  assert((acpNoHost.stderr ?? '').includes(ACP_HOST_NOT_READY),
    `the no-Host acp stdio stderr lacks ${ACP_HOST_NOT_READY}: ${redact(acpNoHost.stderr ?? '')}`, 'A2_PUBLIC_NO_HOST_NOT_FAIL_CLOSED')
  const noHostFacts = processFacts(profile.profileDir, profile.dshHome)
  assert(noHostFacts.host.length === 0 && noHostFacts.client.length === 0,
    `the no-Host acp stdio command left processes behind: ${JSON.stringify({ hosts: noHostFacts.host.length, clients: noHostFacts.client.length })}`,
    'DAEMON_HOST_IDENTITY_FAILURE')
  const noHostAdapters = liveAdapterProcesses(profile.profilePackage)
  assert(noHostAdapters.length === 0,
    'the no-Host acp stdio command left an ACP stdio adapter process', 'A2_QUISCENCE_UNPROVEN')
  // PR-C: the same pristine install exposes the public headless ACP management
  // grammar, and every management verb fails closed with the stable
  // missing-Host code BEFORE this run starts a Host: no stdout bytes, no
  // Host/client/adapter process and no published instance record.
  const acpManagement = {}
  for (const verb of ['status', 'enable', 'disable']) {
    const command = runDsh(profile.dshInvocation, ['--profile', 'pi-tui', 'acp', verb], profile.profileDir, profile.env)
    assert(command.status === 3,
      `dsh --profile pi-tui acp ${verb} without a Host exited ${String(command.status)}, expected 3: ${redact(resultText(command))}`,
      'PRC_PUBLIC_NO_HOST_NOT_FAIL_CLOSED')
    assert((command.stdout ?? '') === '',
      `the no-Host acp ${verb} command wrote ${String(Buffer.byteLength(command.stdout ?? ''))} stdout bytes`,
      'PRC_STDOUT_NOT_EMPTY')
    assert(/^dsh-pi-tui acp: HOST_NOT_RUNNING: /u.test(command.stderr ?? ''),
      `the no-Host acp ${verb} stderr lacks the fixed HOST_NOT_RUNNING line: ${redact(command.stderr ?? '')}`,
      'PRC_PUBLIC_NO_HOST_NOT_FAIL_CLOSED')
    acpManagement[verb] = {
      exitCode: command.status,
      stdoutBytes: Buffer.byteLength(command.stdout ?? ''),
      stderrCode: 'HOST_NOT_RUNNING',
    }
  }
  const afterManagementFacts = processFacts(profile.profileDir, profile.dshHome)
  assert(afterManagementFacts.host.length === 0 && afterManagementFacts.client.length === 0,
    `the no-Host acp management commands left processes behind: ${JSON.stringify({ hosts: afterManagementFacts.host.length, clients: afterManagementFacts.client.length })}`,
    'DAEMON_HOST_IDENTITY_FAILURE')
  const managementAdapters = liveAdapterProcesses(profile.profilePackage)
  assert(managementAdapters.length === 0,
    'a no-Host acp management command left an ACP stdio adapter process', 'PRC_QUISCENCE_UNPROVEN')
  const acpStdio = {
    management: acpManagement,
    noHost: {
      installedEntry: ACP_STDIO_ENTRY,
      helpExitCode: acpHelp.status,
      exitCode: acpNoHost.status,
      stdoutBytes: Buffer.byteLength(acpNoHost.stdout ?? ''),
      stderrCode: ACP_HOST_NOT_READY,
      liveHosts: noHostFacts.host.length,
      liveClients: noHostFacts.client.length,
      liveAdapters: noHostAdapters.length,
    },
  }
  return {
    buildPolicyPreseeded: profile.buildPolicyPreseeded,
    ...(await runLiveEvidence({ profile, profileRoot, bundled, workDir, candidate, acpStdio })),
  }
}

/**
 * P5 upgrade evidence: a published 0.5.7 profile with no manual peers (F1)
 * and with the old three-peer workaround (F2) both upgrade in place to the
 * candidate and still start the same bundled Client. The old 0.5.7 artifact is
 * an explicitly supplied test input; this mode is not part of every CI row.
 */
async function runUpgradeScenario({ oldCandidate, candidate, workDir, withOldPeers }) {
  mkdirSync(workDir, { recursive: true })
  const profile = createSplitSmokeProfile({
    tarball: oldCandidate.path,
    targetDshVersion: DEFAULT_DSH_TARGET,
    workDir,
    clientPlatformProvisioning: withOldPeers ? 'legacy-preseed' : 'bundled',
  })
  installPlugin(profile.dshInvocation, candidate.path, profile.harnessDir, profile.env, false)
  assertInstalledWs(profile.profilePackage, candidate.manifest.dependencies?.ws)
  assertInstalledDshFamily(profile.harnessDir, DEFAULT_DSH_TARGET)
  assertOrdinaryDependencies(profile.profilePackage)
  const expectedDependencies = withOldPeers
    ? [EXPECTED_NAME, ...STORE_PACKAGES]
    : [EXPECTED_NAME]
  const profileRoot = assertProfileRoot(profile.profileDir, expectedDependencies)
  const installed = readJson(join(profile.profilePackage, 'package.json'), 'upgraded TUI package.json')
  assert(installed.version === candidate.manifest.version,
    `the upgraded profile carries ${String(installed.version)}, expected ${candidate.manifest.version}`, 'UPGRADE_FAILED')
  const bundled = assertBundledClientChunk(profile.profilePackage)
  return {
    oldTui: `${oldCandidate.manifest.name}@${oldCandidate.manifest.version}`,
    oldPeers: withOldPeers,
    ...(await runLiveEvidence({ profile, profileRoot, bundled, workDir })),
  }
}

function writeReport(report, workRoot) {
  const text = `${JSON.stringify(report, null, 2)}\n`
  writeFileSync(join(workRoot, 'fresh-profile-report.json'), text, { mode: 0o600 })
  if (REPORT_PATH !== undefined && REPORT_PATH !== '') {
    mkdirSync(dirname(resolve(REPORT_PATH)), { recursive: true })
    writeFileSync(resolve(REPORT_PATH), text, { mode: 0o600 })
  }
  process.stderr.write(text)
}

async function main() {
  const cli = parseFreshProfileArgs(process.argv.slice(2))
  const candidate = resolveFreshCandidate(cli.candidate)
  const oldCandidate = cli.upgradeOld === undefined ? undefined : resolveOldCandidate(cli.upgradeOld)
  const workRoot = createFreshWorkRoot()
  const report = {
    schema: 1,
    gate: 'fresh-profile-install',
    qualification: oldCandidate === undefined ? 'FRESH_BUNDLED_PASS' : 'FRESH_BUNDLED_PASS_WITH_UPGRADE',
    status: 'RUNNING',
    controlledKoffi: 'UNKNOWN',
    pristine: false,
    candidate: { path: candidate.path, sha256: candidate.sha256, name: candidate.manifest.name, version: candidate.manifest.version },
    dshTarget: cli.dshTarget,
    node: process.versions.node,
    scenarios: {},
  }
  try {
    report.scenarios.F0 = await runScenario({ candidate, dshTarget: cli.dshTarget, workDir: join(workRoot, 'F0') })
    report.controlledKoffi = report.scenarios.F0.buildPolicyPreseeded ? 'YES' : 'NO'
    report.pristine = report.scenarios.F0.buildPolicyPreseeded === false
    if (oldCandidate !== undefined) {
      report.scenarios.F1 = await runUpgradeScenario({ oldCandidate, candidate, workDir: join(workRoot, 'F1'), withOldPeers: false })
      report.scenarios.F2 = await runUpgradeScenario({ oldCandidate, candidate, workDir: join(workRoot, 'F2'), withOldPeers: true })
    }
    report.status = 'PASS'
  } catch (error) {
    report.status = 'FAIL'
    report.error = {
      code: error instanceof FreshProfileGateError ? error.code : 'ASSERTION_FAILED',
      message: redact(error instanceof Error ? error.message : String(error)),
    }
    process.exitCode = 1
  } finally {
    writeReport(report, workRoot)
    if (!KEEP) rmSync(workRoot, { recursive: true, force: true })
    else process.stderr.write(`[fresh-profile] kept work root ${workRoot}\n`)
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main()
  } catch (error) {
    process.stderr.write(`FRESH_PROFILE_SMOKE_FAILURE: ${redact(error instanceof Error ? error.message : String(error))}\n`)
    process.exitCode = 1
  }
}
