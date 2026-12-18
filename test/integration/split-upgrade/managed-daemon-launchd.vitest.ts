/**
 * The ONE real macOS launchd managed-service upgrade and rollback scene.
 *
 * The Split Supervisor owns the Profile installs, the durable Session facts,
 * the run-owned LaunchAgent reservation/receipt and every cleanup decision.
 * This Worker owns only real tui-test Clients; the launchd platform helper owns
 * the real plist/launchctl IO. The test proves the business chain:
 *
 *   old Profile -> non-managed seed Host + durable Turn/credentials -> official
 *   `daemon install/start` on the real gui/<uid> LaunchAgent -> old Client
 *   readback -> official new Profile install while H0 keeps running -> new-build
 *   Client authenticates the SAME old Host -> fixed user plist customization ->
 *   explicit `daemon restart` adopts the new installed build while preserving
 *   every user byte ->
 *   Session/credential readback -> official NEW uninstall, OLD build reinstall
 *   and its own service definition -> H2 readback -> official stop/uninstall.
 *
 * A missing real `gui/<uid>` domain or native opt-in is a controlled failure,
 * never a skipped success. The three `native-kill-ready` notes are durable
 * receipt facts consumed by the external crash probe; this test only waits when
 * the exact test-only kill point is selected.
 *
 * @module test/integration/split-upgrade/managed-daemon-launchd.vitest
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { test } from 'vitest'

import { readKernelProcess, sameKernelProcess, type KernelProcessIdentity } from '../../../src/runtime/native-process/identity.ts'
import {
  createNativeUpgradeScene,
  type ManagedServiceObservation,
  type NativeServiceSnapshot,
  type UpgradeClientHandle,
  type UpgradeScene,
} from '../../support/split-upgrade-fixture.ts'
import {
  assistantMessageText,
  assertReexecRecordOrder,
  hostSessionEvents,
  recordIndex,
  sessionLogFiles,
  turnEndCount,
  userPromptCount,
  waitForC1Event,
  waitForClientClosed,
  waitForHostSessionEventAfter,
  waitForPaintedFrame,
  waitForPaintedText,
  waitForPidGone,
  waitForReplacement,
  waitForSurfaceConnected,
  waitForSurfaceSession,
} from './reload-observation.ts'

interface NativeContractModule {
  LAUNCHD_CUSTOMIZATION: {
    readonly extraEnvironmentKey: 'UPGRADE_USER_FLAG'
    readonly value: 'keep-me'
    readonly comment: 'user-maintained-launch-agent-comment'
  }
  parseManagedDaemonStatus(stdout: string): {
    profile: string
    manager: string
    userManager: string
    host: string
    unit: string
    unitState: string
    compatibility: string
    pid?: number
    instance?: string
  }
  serializeKernelIdentity(identity: KernelProcessIdentity): string
}

interface LaunchdManagerModule {
  preflightLaunchdTestEnvironment(): Promise<{ uid: number; accountHome: string }>
}

const TEST_DIR = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = realpathSync(join(TEST_DIR, '..', '..', '..'))
const nativeContract = (await import(pathToFileURL(join(REPO_ROOT, 'test', 'support', 'split-upgrade-native-contract.mjs')).href)) as NativeContractModule
const launchdManager = (await import(pathToFileURL(join(REPO_ROOT, 'test', 'support', 'split-upgrade-launchd-manager.mjs')).href)) as LaunchdManagerModule

const SESSION_PROMPT = 'launchd-upgrade-durable-turn'
const CREDENTIAL_KEY = 'launchd-upgrade/credential-proof'
const USER_FLAG_KEY = 'UPGRADE_USER_FLAG'
const USER_FLAG_VALUE = 'keep-me'
const USER_COMMENT = 'user-maintained-launch-agent-comment'
const OWNER_MARKER = 'local-host-launchd-v1'
const LAUNCHD_LABEL_PREFIX = 'com.xmoon.dsh-pi-tui.'

const SEED_CLIENT = 'launchd-seed-client'
const OLD_CLIENT = 'launchd-old-client'
const UPDATED_CLIENT = 'launchd-updated-client'
const RESTARTED_CLIENT = 'launchd-restarted-client'
const ROLLBACK_CLIENT = 'launchd-rollback-client'
const CARRIED_SESSION_CLIENT = 'launchd-carried-session-client'
const CARRIED_SESSIONLESS_CLIENT = 'launchd-carried-sessionless-client'
const FOLLOW_UP_PROMPT = 'launchd-upgrade-follow-up-prompt'

const KILL_SWITCH = 'SPLIT_VITEST_NATIVE_KILL_POINT'
const ZERO_OWNERS = { typert: 0, connection: 0, remote: 0, fileUpload: 0, sessions: 0, jobs: 0 }
const KILL_POINTS = [
  'managed-install-complete',
  'managed-host-client-attached',
  'managed-customization-committed',
] as const

const CREDENTIAL_RECORD_KEY_PATTERN = /^ {2}([a-z][a-z0-9-]*\/[a-z][a-z0-9-]*):$/gmu
const HISTORY_EVENT_TYPES = new Set(['user/message', 'assistant/message', 'turn/start', 'turn/end'])

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function sha256File(path: string): string {
  return sha256(readFileSync(path))
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    throw error
  }
}

/** The Scene-private Host processes; read-only `ps`, never a signal. */
function sceneHostPids(dshHome: string): number[] {
  const ps = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', timeout: 15_000 })
  assert.equal(ps.error, undefined, `ps could not list processes: ${String(ps.error)}`)
  assert.equal(ps.status, 0, `ps exited ${String(ps.status)}: ${ps.stderr ?? ''}`)
  const pids: number[] = []
  for (const line of (ps.stdout ?? '').split('\n')) {
    const match = /^\s*([0-9]+)\s+(.*)$/u.exec(line)
    if (match === null) continue
    const pid = Number(match[1])
    const command = match[2]
    if (!command.includes(dshHome)) continue
    if (command.includes('local-host.mjs')) pids.push(pid)
  }
  return pids.sort((left, right) => left - right)
}

function assertOneHost(scene: UpgradeScene, label: string): number {
  const pids = sceneHostPids(scene.installation.dshHome)
  assert.equal(pids.length, 1, `${label}: expected exactly one Scene Host, saw ${JSON.stringify(pids)}`)
  return pids[0]!
}

function assertNoHost(scene: UpgradeScene, label: string): void {
  const pids = sceneHostPids(scene.installation.dshHome)
  assert.deepEqual(pids, [], `${label}: a Scene Host process survived: ${JSON.stringify(pids)}`)
}

function launchctlPrint(label: string): { status: number | null; stdout: string; stderr: string } {
  const uid = process.getuid?.()
  assert.ok(typeof uid === 'number', 'the launchd test requires a real local uid')
  const result = spawnSync('/bin/launchctl', ['print', `gui/${String(uid)}/${label}`], {
    encoding: 'utf8',
    timeout: 15_000,
  })
  assert.equal(result.error, undefined, `launchctl print could not run: ${String(result.error)}`)
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function printedPid(stdout: string): number | undefined {
  const match = /^\tpid = ([0-9]+)$/mu.exec(stdout)
  return match === null ? undefined : Number(match[1])
}

function printedSource(stdout: string): string | undefined {
  const match = /^\tpath = (.+)$/mu.exec(stdout)
  return match === null ? undefined : match[1]
}

function assertPrintedJob(label: string, expectedPid: number, plistPath: string): void {
  const printed = launchctlPrint(label)
  assert.equal(printed.status, 0, `launchctl print ${label} exited ${String(printed.status)}: ${printed.stderr.slice(-400)}`)
  assert.equal(printedPid(printed.stdout), expectedPid, `launchctl printed another job PID for ${label}`)
  const source = printedSource(printed.stdout)
  assert.ok(typeof source === 'string', `launchctl printed no source path for ${label}`)
  assert.equal(realpathSync(source), realpathSync(plistPath), `launchctl printed a foreign source path for ${label}`)
}

function assertJobAbsent(label: string): void {
  const printed = launchctlPrint(label)
  assert.equal(printed.status, 113, `the run-owned launchd job ${label} is still loaded or unqueryable: ${String(printed.status)}`)
}

interface ParsedDaemonStatus {
  profile: string
  manager: string
  userManager: string
  host: string
  unit: string
  unitState: string
  compatibility: string
  pid?: number
  instance?: string
}

function assertDaemon(
  result: { exitCode: number; stdout: string; stderr: string },
  expected: Partial<ParsedDaemonStatus>,
  label: string,
): ParsedDaemonStatus {
  assert.equal(result.exitCode, 0, `${label}: daemon exited ${String(result.exitCode)}: ${result.stderr.slice(-500)}`)
  const status = nativeContract.parseManagedDaemonStatus(result.stdout)
  for (const [key, value] of Object.entries(expected)) {
    assert.deepEqual((status as Record<string, unknown>)[key], value,
      `${label}: expected ${key}=${String(value)}, saw ${JSON.stringify(status)}`)
  }
  return status
}

function decodePlist(content: string): Record<string, any> {
  const decoded = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', '-'], {
    input: content,
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 64 * 1024,
  })
  assert.equal(decoded.error, undefined, `plutil could not decode the plist: ${String(decoded.error)}`)
  assert.equal(decoded.status, 0, `plutil rejected the plist: ${decoded.stderr ?? ''}`)
  return JSON.parse(decoded.stdout) as Record<string, any>
}

interface PlistSnapshot {
  path: string
  content: string
  decoded: Record<string, any>
  mode: number
}

function plistSnapshot(path: string): PlistSnapshot {
  const stats = statSync(path)
  const content = readFileSync(path, 'utf8')
  return { path, content, decoded: decodePlist(content), mode: stats.mode & 0o777 }
}

function assertPlistIdentity(
  scene: UpgradeScene,
  snapshot: PlistSnapshot,
  reservation: { unitName: string; scopeId: string; unitPath: string },
): void {
  const decoded = snapshot.decoded
  assert.equal(snapshot.mode, 0o600, 'the managed plist must be 0600')
  assert.equal(decoded.Label, reservation.unitName, 'the managed plist Label is not the reserved label')
  assert.equal(decoded['X-DshPiTuiOwner'], OWNER_MARKER, 'the managed plist carries no product owner marker')
  assert.equal(decoded['X-DshPiTuiScopeId'], reservation.scopeId, 'the managed plist belongs to another scope')
  assert.equal(decoded.RunAtLoad, false, 'the generated LaunchAgent must not run at login')
  assert.equal(decoded.KeepAlive, false, 'the generated LaunchAgent must not auto-restart the Host')
  assert.equal(decoded.Umask, 0o077, 'the generated LaunchAgent umask changed')
  const environment = decoded.EnvironmentVariables
  assert.equal(environment?.DSH_HOME, scene.installation.dshHome, 'the plist DSH_HOME anchor changed')
  assert.equal(environment?.SPLIT_PROCESS_DSH_ANCHOR, scene.installation.anchor, 'the plist DSH anchor changed')
  assert.equal(environment?.SPLIT_PROCESS_PROFILE, 'pi-tui', 'the plist profile anchor changed')
  assert.equal(snapshot.path, reservation.unitPath, 'the plist is not the reserved path')
}

function credentialRecordKeys(text: string): string[] {
  return [...text.matchAll(CREDENTIAL_RECORD_KEY_PATTERN)].map(match => match[1]!).sort()
}

interface SeededCredentialStore {
  path: string
  sentinel: string
  sha256: string
  recordKeys: string[]
}

function seedCredentialStore(scene: UpgradeScene): SeededCredentialStore {
  const path = join(scene.installation.dshHome, '.credentials.yaml')
  const sentinel = `launchd-credential-${randomUUID()}`
  const content = [
    'version: 1',
    'refs: {}',
    'records:',
    `  ${CREDENTIAL_KEY}:`,
    '    kind: grant',
    '    payload:',
    `      token: ${sentinel}`,
    '',
  ].join('\n')
  writeFileSync(path, content, { mode: 0o600 })
  return { path, sentinel, sha256: sha256(content), recordKeys: credentialRecordKeys(content) }
}

function assertCredentialStorePreserved(store: SeededCredentialStore, label: string): void {
  const text = readFileSync(store.path, 'utf8')
  // The product may normalize its store envelope and add its own official
  // Client-connection records; the seeded record block/key must survive.
  const recordKeys = credentialRecordKeys(text)
  for (const key of store.recordKeys) {
    assert.ok(recordKeys.includes(key), `${label}: the seeded credential key ${key} is gone`)
  }
  assert.ok(text.includes(`token: ${store.sentinel}`), `${label}: the seeded credential record is gone`)
}

async function waitForComposerDraft(
  client: UpgradeClientHandle,
  needle: string,
  label: string,
  timeoutMs = 2_000,
): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const viewport = (await client.text()).split('\n')
    const separators: number[] = []
    for (let index = 0; index < viewport.length; index += 1) {
      if (/^─+$/u.test(viewport[index].trim())) separators.push(index)
    }
    if (separators.length > 0) {
      const top = separators.length >= 2 ? separators[separators.length - 2] : separators[separators.length - 1]
      const bottom = separators.length >= 2 ? separators[separators.length - 1] : viewport.length
      const composer = viewport.slice(top + 1, bottom).join('\n')
      if (composer.includes('❯') && composer.includes(needle)) return
    }
    await sleep(50)
  }
  throw new Error(`${label}: the editor composer never contained the test probe`)
}

async function leaveCredentialList(client: UpgradeClientHandle, label: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const probe = `launchd-editor-${attempt}`
    await client.type(probe)
    try {
      await waitForComposerDraft(client, probe, label)
      await client.press('Ctrl+U')
      return
    } catch {
      await client.press('Ctrl+U')
      await client.press('Escape')
      await sleep(250)
    }
  }
  throw new Error(`${label}: the main editor never regained the seat`)
}

async function assertCredentialReadback(client: UpgradeClientHandle, store: SeededCredentialStore, label: string): Promise<void> {
  await client.submit('/logout')
  await waitForPaintedText(client, CREDENTIAL_KEY, `${label}: the stored credential key`, 120_000)
  const visible = `${await client.text(true)}\n${readFileSync(client.recordFile, 'utf8')}`
  assert.ok(!visible.includes(store.sentinel), `${label}: the stored credential secret leaked into the Client`)
  await leaveCredentialList(client, label)
}

async function closeClient(client: UpgradeClientHandle, label: string): Promise<void> {
  await client.submit('/exit')
  const exit = await client.waitForExit(120_000)
  assert.equal(exit.code, 0, `${label}: /exit returned ${JSON.stringify(exit)}`)
  assert.equal(exit.signal, null, `${label}: /exit was signal ${String(exit.signal)}`)
  await client.close()
}

function readReceipt(scene: UpgradeScene): Record<string, any> {
  const tmpBase = process.env.SPLIT_VITEST_TMP_BASE
  assert.ok(typeof tmpBase === 'string', 'SPLIT_VITEST_TMP_BASE is required')
  const parentRunId = process.env.SPLIT_VITEST_RUN_ID ?? 'split-upgrade'
  const path = join(tmpBase, 'split-resources', `${parentRunId}-${scene.sceneId}.json`)
  assert.ok(existsSync(path), `the native Supervisor receipt is missing: ${path}`)
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>
}

function assertNativeObservation(
  observation: ManagedServiceObservation,
  expected: { pid: number; scopeId: string },
  label: string,
): void {
  assert.equal(observation.state, 'managed-active', `${label}: the managed service is ${observation.state}`)
  assert.equal(observation.file, 'owned', `${label}: the managed plist is ${observation.file}`)
  assert.equal(observation.ownerVerified, true, `${label}: the managed plist owner was not verified`)
  assert.equal(observation.authenticatedHostReady, true, `${label}: the managed Host is not authenticated Ready`)
  assert.equal(observation.authenticatedHostPid, expected.pid, `${label}: another Host PID is authenticated`)
  assert.equal(observation.mainPid, expected.pid, `${label}: the managed job runs another PID`)
  assert.equal(observation.managerState, 'active', `${label}: the managed job state is ${String(observation.managerState)}`)
  assert.equal(observation.fileFacts?.scopeId, expected.scopeId, `${label}: the plist scope changed`)
  assert.equal(observation.fileFacts?.owner, OWNER_MARKER, `${label}: the plist owner changed`)
  assert.equal(observation.fileFacts?.mode, 0o600, `${label}: the managed plist is not 0600`)
  assert.equal(typeof observation.sourcePath, 'string', `${label}: launchctl printed no source path`)
}

function hostIdentity(record: Record<string, any> | undefined): Record<string, any> {
  const identity = record?.host
  assert.equal(identity !== null && typeof identity === 'object', true, 'the Client did not report its authenticated Host')
  for (const key of ['scopeId', 'instanceId', 'hostPid', 'buildId']) {
    assert.ok(identity[key] !== undefined && identity[key] !== null, `the authenticated Host identity has no ${key}`)
  }
  return identity as Record<string, any>
}

function kernelIdentity(pid: number, label: string): KernelProcessIdentity {
  const observed = readKernelProcess(pid)
  assert.ok(observed.kind === 'alive', `${label}: PID ${String(pid)} has no live kernel identity (${observed.kind})`)
  return observed.identity
}

async function reportKillPoint(scene: UpgradeScene, point: (typeof KILL_POINTS)[number]): Promise<void> {
  await scene.report('native-kill-ready', { point })
  if (process.env[KILL_SWITCH] === point) {
    // The external probe owns the actual SIGKILL; this bounded passive wait only
    // keeps the real manager/Host/Client state observable at the exact point.
    await sleep(120_000)
  }
}

test('LaunchAgent restart adopts the installed build without losing user customization, and rollback restores the previous Host', async () => {
  const preflight = await launchdManager.preflightLaunchdTestEnvironment()
  const uid = process.getuid?.()
  assert.equal(preflight.uid, uid, 'the native launchd preflight resolved another account')
  const requestedKillPoint = process.env[KILL_SWITCH]
  if (requestedKillPoint !== undefined) {
    assert.ok((KILL_POINTS as readonly string[]).includes(requestedKillPoint),
      `the test-only native kill point ${JSON.stringify(requestedKillPoint)} is not one of ${KILL_POINTS.join(', ')}`)
  }

  let scene: UpgradeScene | undefined
  let primary: Error | undefined
  try {
    scene = await createNativeUpgradeScene({ manager: 'launchd' })
    assert.equal(sha256File(scene.pair.old.path), scene.pair.old.sha256, 'the frozen old tarball changed before the Scene started')
    assert.equal(sha256File(scene.pair.new.path), scene.pair.new.sha256, 'the frozen new tarball changed before the Scene started')

    // ── A. Old Profile, non-managed seed Host, durable Turn and credentials ──
    const oldProfile = scene.initialOldProfile
    assert.equal(scene.pair.policy, 'native', 'the Scene did not select the native pair policy')

    const seedHost = await scene.startHost({ source: 'profile', scenario: 'long-turn' })
    assert.equal(seedHost.generation, 1, 'the seed Host is not generation 1')
    assert.equal(seedHost.buildId, oldProfile.buildId, 'the seed Host does not run the old build')
    const seedClient = await scene.startClient({ source: 'profile', label: SEED_CLIENT })
    await seedClient.submit(SESSION_PROMPT)
    await waitForPaintedText(seedClient, SESSION_PROMPT, 'the seed Client painted its admitted prompt')
    const sessionId = (await waitForSurfaceSession(seedClient, 'the seed Client opened the Session')).openSessionId
    const releaseBoundary = hostSessionEvents(scene, sessionId)?.length ?? 0
    await waitForC1Event(seedHost.workRoot,
      event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
      'the seed Host held its durable Turn')
    await scene.releaseHeldTurn(seedHost)
    await waitForHostSessionEventAfter(scene, sessionId, releaseBoundary,
      event => event.type === 'turn/end', 'the seed Host settled its durable Turn')
    const seedEvents = hostSessionEvents(scene, sessionId) ?? []
    assert.equal(userPromptCount(scene, sessionId, SESSION_PROMPT), 1, 'the seed Session did not persist exactly one human prompt')
    assert.equal(turnEndCount(scene, sessionId), 1, 'the seed Session did not persist exactly one Turn end')
    await closeClient(seedClient, 'the seed Client')
    const seedStop = await scene.stopHost(seedHost)
    assert.equal(seedStop.code, 0, `the seed Host stop returned ${JSON.stringify(seedStop)}`)
    await waitForPidGone(seedHost.ready.pid, 'the seed Host PID')
    assertNoHost(scene, 'after the seed Host stop')
    await scene.prepareManagedOfflineModel()

    const store = seedCredentialStore(scene)
    assert.equal(statSync(store.path).mode & 0o777, 0o600, 'the seeded credential store is not 0600')
    assert.deepEqual(store.recordKeys, [CREDENTIAL_KEY], 'the seeded credential store carries unexpected records')

    const snapshot = await scene.reserveManagedService()
    assert.equal(snapshot.reservation.manager, 'launchd', 'the Supervisor reserved another manager')
    assert.equal(snapshot.observation.state, 'reserved-but-absent', 'the managed target was not absent before the reservation')
    const reservation = snapshot.reservation
    const label = reservation.unitName
    const plistPath = reservation.unitPath
    assert.match(label, /^com\.xmoon\.dsh-pi-tui\.[0-9a-f]{40}$/u, 'the reserved label is not the product-derived label')
    assert.equal(label.startsWith(LAUNCHD_LABEL_PREFIX), true, 'the reserved label has a foreign prefix')
    assert.equal(existsSync(plistPath), false, 'the reserved plist path already exists')
    assertJobAbsent(label)
    const coldStatus = assertDaemon(await scene.runProfileDaemon('status'), {
      host: 'stopped',
      manager: 'unmanaged',
      unit: 'none',
      compatibility: 'none',
    }, 'the cold status before the managed install')
    assert.equal(coldStatus.pid, undefined, 'a stopped Profile published a PID')
    const receiptAfterReserve = readReceipt(scene)
    assert.equal(receiptAfterReserve.phase, 'NATIVE_SERVICE_RESERVED', 'the reservation receipt phase is not durable')
    assert.equal(receiptAfterReserve.native?.reservation?.unitPath, plistPath, 'the receipt names another plist')

    // ── B. Official old LaunchAgent install/start and native owner proof ─────
    const install = await scene.runProfileDaemon('install')
    assert.equal(install.exitCode, 0, `the old launchd install failed: ${install.stderr.slice(-500)}`)
    assertJobAbsent(label)
    assertNoHost(scene, 'after the official install (install must not start a Host)')
    const installedSnapshot = plistSnapshot(plistPath)
    assertPlistIdentity(scene, installedSnapshot, reservation)
    const installed = await scene.verifyManagedService()
    assert.equal(installed.observation.state, 'installed-inactive', `the installed plist is ${installed.observation.state}`)
    assert.equal(installed.observation.file, 'owned', 'the installed plist is not owned')
    assert.equal(installed.observation.fileFacts?.owner, OWNER_MARKER, 'the installed plist owner is not this run owner')
    assert.equal(installed.observation.fileFacts?.scopeId, reservation.scopeId, 'the installed plist scope is not this run scope')
    assert.equal(installed.observation.fileFacts?.sha256, sha256(installedSnapshot.content),
      'the native file SHA does not match the installed plist')
    assert.equal(installed.observation.fileFacts?.mode, 0o600, 'the installed plist is not 0600')
    await reportKillPoint(scene, 'managed-install-complete')

    const start = await scene.runProfileDaemon('start')
    const oldStatus = assertDaemon(start, {
      host: 'ready',
      manager: 'launchd',
      unit: label,
      unitState: 'running',
      compatibility: 'compatible',
    }, 'the old managed start')
    const h0Pid = oldStatus.pid
    assert.ok(Number.isInteger(h0Pid) && h0Pid! > 0, 'the old managed start published no real PID')
    assertPrintedJob(label, h0Pid!, plistPath)
    const h0KernelIdentity = kernelIdentity(h0Pid!, 'old managed Host H0')
    const h0Kernel = nativeContract.serializeKernelIdentity(h0KernelIdentity)
    assert.equal(assertOneHost(scene, 'after the old managed start'), h0Pid, 'the managed Host PID is not the Scene Host PID')

    const oldClient = await scene.startClient({ source: 'profile', label: OLD_CLIENT, sessionId })
    const oldAuth = hostIdentity(await oldClient.waitForRecord(
      record => record.m4a0 === 'host-authenticated', 'the old Client authenticated Host H0'))
    assert.equal(oldAuth.hostPid, h0Pid, 'the old Client authenticated another Host PID')
    assert.equal(oldAuth.buildId, oldProfile.buildId, 'the old Client authenticated another build')
    assert.equal(oldAuth.scopeId, reservation.scopeId, 'the old Client authenticated another scope')
    // `daemon status` only prints an 8-character instance prefix. The official
    // Client host-authenticated record is the full identity authority; the
    // status prefix is checked for consistency, never used AS the identity.
    const h0InstanceId = oldAuth.instanceId
    assert.ok(typeof h0InstanceId === 'string' && h0InstanceId !== '', 'the old Client reported no full Host instance identity')
    assert.equal(oldStatus.instance, h0InstanceId.slice(0, 8), 'the status instance prefix is not the authenticated Host instance')
    await waitForPaintedText(oldClient, SESSION_PROMPT, 'the old Client painted the durable prompt')
    await assertCredentialReadback(oldClient, store, 'the old Client')
    await reportKillPoint(scene, 'managed-host-client-attached')
    await closeClient(oldClient, 'the old Client')
    const oldSurvived = await scene.verifyManagedService()
    assertNativeObservation(oldSurvived.observation,
      { pid: h0Pid!, scopeId: reservation.scopeId },
      'the managed Host after the old Client exit')
    assertOneHost(scene, 'after the old Client exit')

    // Keep two real old-build Clients alive across the installed-package
    // change and managed Host restart: one attached to the durable Session and
    // one proven sessionless. The native manager cannot carry the fixture-only
    // extra-patch gate, so ensure the disposable Profile keeps its deterministic
    // offline model before the managed Host generations start.
    const sessionLogsBeforeCarried = sessionLogFiles(scene)
    const carriedSession = await scene.startClient({
      source: 'profile',
      label: CARRIED_SESSION_CLIENT,
      sessionId,
    })
    const carriedSessionAuth = hostIdentity(await carriedSession.waitForRecord(
      record => record.m4a0 === 'host-authenticated',
      'the carried session Client authenticated Host H0',
    ))
    assert.equal(carriedSessionAuth.hostPid, h0Pid, 'the carried session Client authenticated another Host PID')
    assert.equal(carriedSessionAuth.buildId, oldProfile.buildId, 'the carried session Client did not run the old build')
    assert.equal(carriedSessionAuth.instanceId, h0InstanceId, 'the carried session Client authenticated another Host instance')
    assert.equal(carriedSessionAuth.scopeId, reservation.scopeId, 'the carried session Client authenticated another scope')
    const carriedSessionPid = await carriedSession.businessPid()
    assert.ok(Number.isInteger(carriedSessionPid) && carriedSessionPid! > 0,
      'the carried session Client has no old business PID')
    await waitForPaintedText(carriedSession, SESSION_PROMPT, 'the carried session Client painted the durable prompt')
    const carriedSurface = await waitForSurfaceConnected(carriedSession, 'the carried session Client connected surface')
    assert.equal(carriedSurface.sessionOpen, true, 'the carried session Client did not open its Session')
    assert.equal(carriedSurface.openSessionId, sessionId, 'the carried session Client opened another Session')

    const carriedSessionless = await scene.startClient({
      source: 'profile',
      label: CARRIED_SESSIONLESS_CLIENT,
    })
    const carriedSessionlessAuth = hostIdentity(await carriedSessionless.waitForRecord(
      record => record.m4a0 === 'host-authenticated',
      'the carried sessionless Client authenticated Host H0',
    ))
    assert.equal(carriedSessionlessAuth.hostPid, h0Pid, 'the carried sessionless Client authenticated another Host PID')
    assert.equal(carriedSessionlessAuth.buildId, oldProfile.buildId, 'the carried sessionless Client did not run the old build')
    assert.equal(carriedSessionlessAuth.instanceId, h0InstanceId, 'the carried sessionless Client authenticated another Host instance')
    assert.equal(carriedSessionlessAuth.scopeId, reservation.scopeId, 'the carried sessionless Client authenticated another scope')
    const carriedSessionlessPid = await carriedSessionless.businessPid()
    assert.ok(Number.isInteger(carriedSessionlessPid) && carriedSessionlessPid! > 0,
      'the carried sessionless Client has no old business PID')
    const carriedSessionlessSurface = await carriedSessionless.waitForRecord(
      record => record.m4b2s === 'surface-status'
        && record.pid === carriedSessionlessPid
        && record.transport === 'connected'
        && record.surfaceMounted === true
        && record.sessionOpen === false
        && record.generationId !== undefined,
      'the carried sessionless Client mounted a connected sessionless surface',
    )
    assert.equal(carriedSessionlessSurface.openSessionId, undefined,
      'the carried sessionless Client selected a Session')
    assert.deepEqual(sessionLogFiles(scene), sessionLogsBeforeCarried,
      'the carried sessionless Client created a Session before the restart')

    // ── C. Official new Profile install while H0 keeps running ───────────────
    const plistBeforeNew = plistSnapshot(plistPath)
    const newProfile = await scene.installManagedProfile('new')
    assert.equal(newProfile.version, scene.pair.new.version, 'the new Profile install carries another version')
    assert.notEqual(newProfile.buildId, oldProfile.buildId, 'the two packed builds produced the same build identity')
    const newProfileObserved = await scene.verifyManagedService()
    assertNativeObservation(newProfileObserved.observation,
      { pid: h0Pid!, scopeId: reservation.scopeId },
      'the running old Host after the new Profile install')
    assert.equal(plistSnapshot(plistPath).content, plistBeforeNew.content, 'the new Profile install rewrote the managed plist')
    const crossStatus = assertDaemon(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'launchd',
      unit: label,
    }, 'the status of the new install beside the running old Host')
    assert.equal(crossStatus.pid, h0Pid, 'the status lost the running old Host PID')
    assert.equal(plistSnapshot(plistPath).content, plistBeforeNew.content, 'the status rewrote the managed plist')

    const updatedClient = await scene.startClient({ source: 'profile', label: UPDATED_CLIENT, sessionId })
    const updatedAuth = hostIdentity(await updatedClient.waitForRecord(
      record => record.m4a0 === 'host-authenticated', 'the new-build Client authenticated the old Host'))
    assert.equal(updatedAuth.hostPid, h0Pid, 'the new-build Client authenticated another Host PID')
    assert.equal(updatedAuth.buildId, oldProfile.buildId, 'the old Host changed build under the new-build Client')
    assert.equal(updatedAuth.instanceId, h0InstanceId, 'the new-build Client authenticated another Host full instance')
    await waitForPaintedText(updatedClient, SESSION_PROMPT, 'the new-build Client painted the durable prompt')
    await assertCredentialReadback(updatedClient, store, 'the new-build Client')
    await closeClient(updatedClient, 'the new-build Client')
    assertOneHost(scene, 'after the new-build Client exit')

    const beforeCustomizationSnapshot = plistSnapshot(plistPath)
    assert.equal(beforeCustomizationSnapshot.content, plistBeforeNew.content,
      'the managed plist changed before the user customization')
    const customization = await scene.customizeManagedService({ ...nativeContract.LAUNCHD_CUSTOMIZATION })
    assert.equal(customization.observation.file, 'owned', 'the customized plist is not owned')
    assert.equal(customization.observation.ownerVerified, true, 'the customized plist owner was not verified')
    const customizedSnapshot = plistSnapshot(plistPath)
    assertPlistIdentity(scene, customizedSnapshot, reservation)
    // The exact user-customization delta: one fixed environment entry and one
    // fixed human comment, with every other byte preserved verbatim.
    const environmentInsertion = `    <key>${USER_FLAG_KEY}</key>\n    <string>${USER_FLAG_VALUE}</string>\n`
    const commentInsertion = `<!-- ${USER_COMMENT} -->\n`
    assert.equal(customizedSnapshot.content.split(environmentInsertion).length - 1, 1,
      'the customization did not add exactly one fixed environment entry')
    assert.equal(customizedSnapshot.content.split(commentInsertion).length - 1, 1,
      'the customization did not add exactly one fixed human comment')
    const strippedCustomization = customizedSnapshot.content
      .replace(environmentInsertion, '')
      .replace(commentInsertion, '')
    assert.equal(strippedCustomization, beforeCustomizationSnapshot.content,
      'the customization changed non-generated bytes beyond the two fixed additions')
    assert.equal(customizedSnapshot.decoded.EnvironmentVariables[USER_FLAG_KEY], USER_FLAG_VALUE,
      'the fixed user environment key was not installed')
    assert.ok(customizedSnapshot.content.includes(`<!-- ${USER_COMMENT} -->`),
      'the fixed human launch-agent comment was not installed')
    assert.deepEqual(customizedSnapshot.decoded.ProgramArguments, beforeCustomizationSnapshot.decoded.ProgramArguments,
      'the user customization changed the generated ProgramArguments')
    const customizedSha256 = sha256(customizedSnapshot.content)
    assert.equal(customization.observation.fileFacts?.sha256, customizedSha256,
      'the native file SHA does not match the customized plist')
    const customizedReceipt = readReceipt(scene)
    assert.equal(customizedReceipt.phase, 'NATIVE_SERVICE_CUSTOMIZED', 'the customization receipt phase is not durable')
    assert.equal(customizedReceipt.native?.fileIdentity?.sha256, customization.observation.fileFacts?.sha256,
      'the Supervisor receipt did not persist the customized file identity')
    await reportKillPoint(scene, 'managed-customization-committed')
    const h0AfterCustomization = await scene.verifyManagedService()
    assertNativeObservation(h0AfterCustomization.observation,
      { pid: h0Pid!, scopeId: reservation.scopeId },
      'the running old Host after the user customization')
    assert.equal(h0AfterCustomization.observation.fileFacts?.sha256, customization.observation.fileFacts?.sha256,
      'the customization observation and the durable receipt disagree')
    const statusAfterCustomization = assertDaemon(await scene.runProfileDaemon('status'), {
      host: 'ready',
      manager: 'launchd',
      unit: label,
    }, 'the status after the user customization')
    assert.equal(statusAfterCustomization.pid, h0Pid, 'the status after customization lost the running old Host PID')
    assert.equal(plistSnapshot(plistPath).content, customizedSnapshot.content,
      'the status rewrote the user-customized plist')

    // ── D. Explicit restart adopts the installed build through a stable entry ─
    const oldEntry = plistBeforeNew.decoded.ProgramArguments
    assert.equal(Array.isArray(oldEntry) && oldEntry.length === 2, true, 'the generated plist argv is not the two-string block')
    const stableEntry = join(realpathSync(scene.installation.profileDir),
      'node_modules', '@xmoon76', 'dsh-pi-tui', 'dist', 'local-host.mjs')
    let oldEntryStable = false
    try {
      oldEntryStable = realpathSync(oldEntry[1] as string) === realpathSync(stableEntry)
    } catch { /* the baseline entry check is qualified below */ }
    if (!oldEntryStable) {
      throw Object.assign(new TypeError('INPUT_UNQUALIFIED: the old baseline plist does not name the stable Profile entry'),
        { code: 'INPUT_UNQUALIFIED' })
    }
    const carriedSessionBoundary = recordIndex(carriedSession)
    const carriedSessionlessBoundary = recordIndex(carriedSessionless)
    const restart = await scene.runProfileDaemon('restart')
    const restartedStatus = assertDaemon(restart, {
      host: 'ready',
      manager: 'launchd',
      unit: label,
      compatibility: 'compatible',
    }, 'the explicit managed restart')
    const h1Pid = restartedStatus.pid
    assert.ok(Number.isInteger(h1Pid) && h1Pid! > 0, 'the restarted Host published no real PID')
    assert.notEqual(h1Pid, h0Pid, 'the restart reused the old Host PID')
    assertPrintedJob(label, h1Pid!, plistPath)
    await waitForPidGone(h0Pid!, 'old managed Host H0 after the restart')
    const h0AfterRestart = readKernelProcess(h0Pid!)
    const h0Classification = sameKernelProcess(h0KernelIdentity, h0AfterRestart)
    assert.ok(h0Classification === 'gone' || h0Classification === 'different',
      `the old Host kernel identity is still current (${h0Classification})`)
    const h1KernelIdentity = kernelIdentity(h1Pid!, 'restarted managed Host H1')
    assert.notEqual(nativeContract.serializeKernelIdentity(h1KernelIdentity), h0Kernel,
      'the restarted Host reused the old Darwin kernel identity')
    const restartedSnapshot = plistSnapshot(plistPath)
    assertPlistIdentity(scene, restartedSnapshot, reservation)
    assert.equal(restartedSnapshot.decoded.EnvironmentVariables[USER_FLAG_KEY], USER_FLAG_VALUE,
      'the restart dropped the fixed user environment key')
    assert.ok(restartedSnapshot.content.includes(`<!-- ${USER_COMMENT} -->`),
      'the restart dropped the human launch-agent comment')
    assert.equal(restartedSnapshot.decoded.ProgramArguments.length, 2, 'the restart restructured the generated argv')
    assert.equal(realpathSync(restartedSnapshot.decoded.ProgramArguments[1] as string), realpathSync(stableEntry),
      'the restarted plist does not carry the stable lexical Host entry')
    assert.equal(restartedSnapshot.content, customizedSnapshot.content,
      'the explicit restart changed any byte of the customized plist')
    assert.equal(restartedSnapshot.mode, customizedSnapshot.mode,
      'the explicit restart changed the customized plist mode')
    assert.equal(sha256(restartedSnapshot.content), customizedSha256,
      'the native file SHA after restart does not match the customized plist')
    assertOneHost(scene, 'after the explicit restart')

    const restartedClient = await scene.startClient({ source: 'profile', label: RESTARTED_CLIENT, sessionId })
    const restartedAuth = hostIdentity(await restartedClient.waitForRecord(
      record => record.m4a0 === 'host-authenticated', 'the restarted Client authenticated Host H1'))
    assert.equal(restartedAuth.hostPid, h1Pid, 'the restarted Client authenticated another Host PID')
    assert.equal(restartedAuth.buildId, newProfile.buildId, 'the restarted Host did not publish the new build')
    const h1InstanceId = restartedAuth.instanceId
    assert.ok(typeof h1InstanceId === 'string' && h1InstanceId !== '', 'the restarted Client reported no full Host instance identity')
    assert.equal(restartedStatus.instance, h1InstanceId.slice(0, 8), 'the restarted status prefix is not the authenticated Host instance')
    assert.notEqual(h1InstanceId, h0InstanceId, 'the restart reused the old Host full instance')
    assert.notEqual(restartedAuth.hostPid, h0Pid, 'the restart reused the old Host PID')
    assert.equal(restartedAuth.scopeId, reservation.scopeId, 'the restarted Client authenticated another scope')
    await waitForPaintedText(restartedClient, SESSION_PROMPT, 'the restarted Client painted the durable prompt')
    const h1Observed = await scene.verifyManagedService()
    assertNativeObservation(h1Observed.observation,
      { pid: h1Pid!, scopeId: reservation.scopeId },
      'the restarted managed Host')
    assert.equal(h1Observed.observation.fileFacts?.sha256, customizedSha256,
      'the restarted native file SHA does not match the customized plist')

    const carriedRequest = await carriedSession.waitForRecord(
      record => record.m4r === 'handoff-requested'
        && record.pid === carriedSessionPid
        && record.source === 'automatic',
      'the carried session Client requested automatic Host replacement',
    )
    assert.equal(carriedRequest.oldHostInstanceId, h0InstanceId,
      'the automatic request names another old Host instance')
    assert.equal(carriedRequest.sessionId, sessionId, 'the automatic request captured another Session')
    assert.ok(carriedRequest.publicationChange === 'instance-replaced'
      || carriedRequest.publicationChange === 'launch-missing',
      'the automatic request did not originate from a typed publication change')
    const carriedClosed = await waitForClientClosed(carriedSession, carriedSessionPid!,
      'the carried session old Client released its resources')
    assert.deepEqual(carriedClosed.owners, ZERO_OWNERS,
      'the carried session old Client did not release every owned resource')
    assert.equal(carriedClosed.sessionOpen, false, 'the carried session old Client kept its Session open')
    assert.equal(carriedClosed.surfaceMounted, false, 'the carried session old Client kept its surface mounted')
    const carriedReplacement = await waitForReplacement(carriedSession, carriedSessionPid!,
      'the carried session Client automatic replacement')
    assert.equal(assertReexecRecordOrder(carriedSession, carriedSessionPid!, carriedSessionBoundary,
      'the carried session automatic handoff ordered records'), carriedReplacement.pid,
    'the automatic handoff order does not match the replacement PID')
    assert.notEqual(carriedReplacement.pid, carriedSessionPid, 'the carried session replacement reused the old PID')
    assert.equal(carriedReplacement.hostAuthenticated.host?.instanceId, h1InstanceId,
      'the carried session replacement authenticated another Host instance')
    assert.equal(carriedReplacement.hostAuthenticated.host?.hostPid, h1Pid,
      'the carried session replacement authenticated another Host PID')
    assert.equal(carriedReplacement.hostAuthenticated.host?.buildId, newProfile.buildId,
      'the carried session replacement Host did not publish the installed build')
    assert.equal(carriedReplacement.hostAuthenticated.host?.scopeId, reservation.scopeId,
      'the carried session replacement authenticated another scope')
    assert.equal(carriedReplacement.restored.expectedHostInstanceId, h1InstanceId,
      'the carried session replacement expected another Host instance')
    assert.equal(carriedReplacement.restored.hostInstanceId, h1InstanceId,
      'the carried session replacement restored against another Host instance')
    assert.equal(carriedReplacement.restored.sessionId, sessionId,
      'the carried session replacement restored another Session')
    assert.equal(carriedReplacement.restored.handoffMode, 'host-replacement',
      'the carried session replacement did not take the fresh-open Host-replacement mode')
    assert.equal(carriedReplacement.restored.clientBuildId, newProfile.buildId,
      'the carried session replacement did not run the installed build')
    assert.equal(carriedReplacement.restored.sessionOpen, true,
      'the carried session replacement did not open the original Session')
    assert.equal(carriedReplacement.restored.sessionHistoryOpen, true,
      'the carried session replacement did not restore the official history open')
    assert.equal(carriedReplacement.restored.surfaceMounted, true,
      'the carried session replacement did not mount its surface')
    assert.equal(carriedReplacement.restored.transport, 'connected',
      'the carried session replacement transport is not connected')
    assert.equal(carriedReplacement.ready.openSessionId, sessionId,
      'the carried session replacement ready record named another Session')
    assert.equal(carriedReplacement.ready.surfaceMounted, true,
      'the carried session replacement ready record did not report its surface')
    await waitForPaintedText(carriedSession, SESSION_PROMPT,
      'the automatically recovered carried session Client painted the durable prompt')
    assert.equal(pidAlive(carriedSessionPid!), true,
      'the old carried session parent exited before its replacement finished')

    const sessionlessRequest = await carriedSessionless.waitForRecord(
      record => record.m4r === 'handoff-requested'
        && record.pid === carriedSessionlessPid
        && record.source === 'automatic',
      'the carried sessionless Client requested automatic Host replacement',
    )
    assert.equal(sessionlessRequest.oldHostInstanceId, h0InstanceId,
      'the sessionless automatic request names another old Host instance')
    assert.equal(sessionlessRequest.sessionId, undefined,
      'the sessionless automatic request invented a Session target')
    const sessionlessClosed = await waitForClientClosed(carriedSessionless, carriedSessionlessPid!,
      'the carried sessionless old Client released its resources')
    assert.deepEqual(sessionlessClosed.owners, ZERO_OWNERS,
      'the carried sessionless old Client did not release every owned resource')
    assert.equal(sessionlessClosed.sessionOpen, false,
      'the carried sessionless old Client kept a Session open')
    assert.equal(sessionlessClosed.surfaceMounted, false,
      'the carried sessionless old Client kept its surface mounted')
    const sessionlessReplacement = await waitForReplacement(carriedSessionless, carriedSessionlessPid!,
      'the carried sessionless Client automatic replacement')
    assert.equal(assertReexecRecordOrder(carriedSessionless, carriedSessionlessPid!, carriedSessionlessBoundary,
      'the carried sessionless automatic handoff ordered records'), sessionlessReplacement.pid,
    'the sessionless automatic handoff order does not match the replacement PID')
    assert.notEqual(sessionlessReplacement.pid, carriedSessionlessPid,
      'the carried sessionless replacement reused the old PID')
    assert.equal(sessionlessReplacement.hostAuthenticated.host?.instanceId, h1InstanceId,
      'the carried sessionless replacement authenticated another Host instance')
    assert.equal(sessionlessReplacement.hostAuthenticated.host?.hostPid, h1Pid,
      'the carried sessionless replacement authenticated another Host PID')
    assert.equal(sessionlessReplacement.hostAuthenticated.host?.buildId, newProfile.buildId,
      'the carried sessionless replacement Host did not publish the installed build')
    assert.equal(sessionlessReplacement.restored.expectedHostInstanceId, h1InstanceId,
      'the carried sessionless replacement expected another Host instance')
    assert.equal(sessionlessReplacement.restored.hostInstanceId, h1InstanceId,
      'the carried sessionless replacement restored against another Host instance')
    assert.equal(sessionlessReplacement.restored.sessionId, undefined,
      'the carried sessionless replacement restored an invented Session')
    assert.equal(sessionlessReplacement.restored.handoffMode, 'host-replacement',
      'the carried sessionless replacement did not take the host-replacement mode')
    assert.equal(sessionlessReplacement.restored.clientBuildId, newProfile.buildId,
      'the carried sessionless replacement did not run the installed build')
    assert.equal(sessionlessReplacement.restored.sessionOpen, false,
      'the carried sessionless replacement opened a Session')
    assert.equal(sessionlessReplacement.restored.sessionHistoryOpen, false,
      'the carried sessionless replacement claimed a restored Session history')
    assert.equal(sessionlessReplacement.restored.surfaceMounted, true,
      'the carried sessionless replacement did not mount its surface')
    assert.equal(sessionlessReplacement.restored.transport, 'connected',
      'the carried sessionless replacement transport is not connected')
    assert.equal(sessionlessReplacement.ready.sessionOpen, false,
      'the carried sessionless replacement ready record opened a Session')
    assert.equal(sessionlessReplacement.ready.openSessionId, undefined,
      'the carried sessionless replacement ready record names a Session')
    assert.equal(sessionlessReplacement.ready.surfaceMounted, true,
      'the carried sessionless replacement ready record did not report its surface')
    await carriedSessionless.waitForRecord(
      record => record.m4b2s === 'surface-status'
        && record.pid === sessionlessReplacement.pid
        && record.transport === 'connected'
        && record.surfaceMounted === true
        && record.sessionOpen === false
        && record.generationId !== undefined,
      'the carried sessionless replacement mounted a connected sessionless surface',
    )
    assert.deepEqual(sessionLogFiles(scene), sessionLogsBeforeCarried,
      'automatic sessionless recovery created or restored a Session')
    assert.equal(pidAlive(carriedSessionlessPid!), true,
      'the old carried sessionless parent exited before its replacement finished')

    await assertCredentialReadback(restartedClient, store, 'the restarted Client')
    await closeClient(restartedClient, 'the restarted Client')
    const eventsAfterRestart = hostSessionEvents(scene, sessionId) ?? []
    assert.equal(userPromptCount(scene, sessionId, SESSION_PROMPT), 1, 'the upgraded Session replayed or duplicated the prompt')
    assert.equal(eventsAfterRestart.slice(0, seedEvents.length).map(event => JSON.stringify(event)).join('\n'),
      seedEvents.map(event => JSON.stringify(event)).join('\n'), 'the durable Session prefix changed across the upgrade')
    const appendedTypes = eventsAfterRestart.slice(seedEvents.length).map(event => String(event.type ?? 'unknown'))
    for (const type of appendedTypes) {
      assert.equal(HISTORY_EVENT_TYPES.has(type), false, `the upgrade appended a ${type} history event`)
    }

    const followUpBoundary = hostSessionEvents(scene, sessionId)?.length ?? 0
    await carriedSession.submit(FOLLOW_UP_PROMPT)
    await waitForHostSessionEventAfter(scene, sessionId, followUpBoundary,
      event => event.type === 'user/message' && JSON.stringify(event.data?.content ?? []).includes(FOLLOW_UP_PROMPT),
      'the recovered Client committed its follow-up prompt')
    const followUpEnd = await waitForHostSessionEventAfter(scene, sessionId, followUpBoundary,
      event => event.type === 'turn/end', 'the recovered Client settled its follow-up Turn')
    assert.equal(followUpEnd.data?.reason?.kind, 'completed',
      `the recovered Client follow-up Turn failed: ${JSON.stringify(followUpEnd.data?.reason)}`)
    const followUpAssistant = await waitForHostSessionEventAfter(scene, sessionId, followUpBoundary,
      event => event.type === 'assistant/message' && assistantMessageText(event).trim() !== '',
      'the recovered Client persisted its deterministic assistant answer')
    const followUpAnswer = assistantMessageText(followUpAssistant).trim()
    const followUpNeedle = followUpAnswer.split('\n').map(line => line.trim()).find(line => line !== '') ?? followUpAnswer
    await waitForPaintedText(carriedSession, followUpNeedle.slice(0, 80),
      'the recovered Client painted the deterministic follow-up answer')
    assert.equal(userPromptCount(scene, sessionId, FOLLOW_UP_PROMPT), 1,
      'the recovered Client duplicated its follow-up prompt')
    assert.equal(userPromptCount(scene, sessionId, SESSION_PROMPT), 1,
      'the follow-up rewrote or replayed the seed prompt')
    const rollbackBaselineEvents = hostSessionEvents(scene, sessionId) ?? []
    const rollbackBaselineTurns = turnEndCount(scene, sessionId)
    await scene.refreshClientBusinessPids(carriedSession)
    await scene.refreshClientBusinessPids(carriedSessionless)
    const postRestoreDraft = 'launchd-upgrade-post-restore-draft'
    await carriedSession.type(postRestoreDraft)
    await waitForComposerDraft(carriedSession, postRestoreDraft,
      'the recovered Client composer held its post-restore draft', 30_000)
    await closeClient(carriedSessionless, 'the automatically recovered sessionless Client')
    await waitForPidGone(carriedSessionlessPid!, 'the carried sessionless old parent after close')
    await waitForPidGone(sessionlessReplacement.pid, 'the carried sessionless replacement after close')
    assertCredentialStorePreserved(store, 'after the upgraded Host readback')
    assertOneHost(scene, 'after the restarted Client exit')

    // ── E. Truthful rollback: explicit NEW uninstall, then OLD install/start ─
    assertDaemon(await scene.runProfileDaemon('stop'), { host: 'stopped' },
      'the explicit stop before the rollback uninstall')
    const postRestoreFatal = await waitForPaintedFrame(carriedSession,
      frame => frame.includes('Automatic recovery: unavailable — unsent draft text is present.')
        && frame.includes(`Session: ${sessionId}`)
        && frame.includes('Local unsent content is not restored by exiting.')
        && frame.includes('Client diagnostics: $DSH_HOME/logs/pi-tui-client/'),
      'the recovered Client reported its post-restore blocked-draft fatal')
    assert.match(postRestoreFatal, /^split client surface: local Host connection ended \(LOCAL_FILE_UNSAFE\)\.$/mu,
      'the restored Client reported itself as an unfinished replacement child')
    assert.match(postRestoreFatal, new RegExp(`^Session: ${sessionId}$`, 'mu'))
    assert.doesNotMatch(postRestoreFatal, /Recovery target:/u)
    assert.doesNotMatch(postRestoreFatal, /did not finish restoring this Session/u)
    assert.doesNotMatch(postRestoreFatal,
      /Client handoff failed:|Host was not stopped or replaced|replacement Client did not start/u)
    assert.ok(postRestoreFatal.includes(`  dsh --profile pi-tui --session ${sessionId}`))
    assert.deepEqual(await carriedSession.waitForExit(120_000), { code: 1, signal: null },
      'the restored Client did not fail closed on the blocked second replacement')
    await waitForPidGone(carriedSessionPid!, 'the carried session old parent after fatal exit')
    await waitForPidGone(carriedReplacement.pid, 'the carried session replacement after fatal exit')
    await carriedSession.closeAfterHandoffFailure(1)
    await waitForPidGone(h1Pid!, 'managed Host H1 after the explicit stop')
    const preRollbackUninstall = await scene.runProfileDaemon('uninstall')
    assert.equal(preRollbackUninstall.exitCode, 0,
      `the pre-rollback NEW service uninstall failed: ${preRollbackUninstall.stderr.slice(-500)}`)
    assert.equal(preRollbackUninstall.stdout, 'profile=pi-tui\nunit=none\n',
      'the pre-rollback NEW service uninstall did not print the honest two-line result')
    assert.equal(existsSync(plistPath), false, 'the pre-rollback uninstall did not remove the NEW plist')
    assertJobAbsent(label)
    const removed = await scene.verifyManagedService()
    assert.equal(removed.observation.state, 'removed', `the NEW service is ${removed.observation.state} after uninstall`)
    assert.equal(removed.observation.file, 'absent', 'the NEW plist still exists after uninstall')
    assert.equal(removed.observation.managerState, 'not-loaded', 'the NEW job is still loaded after uninstall')

    const oldAgain = await scene.installManagedProfile('old')
    assert.equal(oldAgain.buildId, oldProfile.buildId, 'the rollback Profile install did not restore the old build')
    assertNoHost(scene, 'after the rollback Profile install (install must not start a Host)')
    assertJobAbsent(label)
    const rollbackInstall = await scene.runProfileDaemon('install')
    assert.equal(rollbackInstall.exitCode, 0, `the OLD build service install failed: ${rollbackInstall.stderr.slice(-500)}`)
    assertJobAbsent(label)
    assertNoHost(scene, 'after the OLD build service install')
    const rollbackPlist = plistSnapshot(plistPath)
    assertPlistIdentity(scene, rollbackPlist, reservation)
    const rollbackInstalled = await scene.verifyManagedService()
    assert.equal(rollbackInstalled.observation.state, 'installed-inactive', 'the OLD build install did not create an inactive service')
    assert.equal(rollbackInstalled.observation.file, 'owned', 'the OLD build install did not create the owned plist')
    assert.equal(rollbackInstalled.observation.ownerVerified, true, 'the OLD build plist ownership was not verified')
    assert.equal(rollbackInstalled.observation.fileFacts?.sha256, sha256(rollbackPlist.content),
      'the OLD build native file SHA does not match the installed plist')
    assert.equal(rollbackPlist.decoded.EnvironmentVariables[USER_FLAG_KEY], undefined,
      'the explicitly uninstalled NEW service customization was not removed with that definition')
    const rollbackStart = await scene.runProfileDaemon('start')
    const rollbackStatus = assertDaemon(rollbackStart, {
      host: 'ready',
      manager: 'launchd',
      unit: label,
      compatibility: 'compatible',
    }, 'the OLD build managed rollback start')
    const h2Pid = rollbackStatus.pid
    assert.ok(Number.isInteger(h2Pid) && h2Pid! > 0, 'the rollback Host published no real PID')
    assert.notEqual(h2Pid, h1Pid, 'the rollback Host reused the forward Host PID')
    assertPrintedJob(label, h2Pid!, plistPath)
    const h2KernelIdentity = kernelIdentity(h2Pid!, 'rollback managed Host H2')
    assert.notEqual(nativeContract.serializeKernelIdentity(h2KernelIdentity), nativeContract.serializeKernelIdentity(h1KernelIdentity),
      'the rollback Host reused the forward Host kernel identity')
    assertOneHost(scene, 'after the rollback managed start')

    const rollbackClient = await scene.startClient({ source: 'profile', label: ROLLBACK_CLIENT, sessionId })
    const rollbackAuth = hostIdentity(await rollbackClient.waitForRecord(
      record => record.m4a0 === 'host-authenticated', 'the rollback Client authenticated Host H2'))
    assert.equal(rollbackAuth.hostPid, h2Pid, 'the rollback Client authenticated another Host PID')
    assert.equal(rollbackAuth.buildId, oldProfile.buildId, 'the rollback Host did not publish the old build')
    const h2InstanceId = rollbackAuth.instanceId
    assert.ok(typeof h2InstanceId === 'string' && h2InstanceId !== '', 'the rollback Client reported no full Host instance identity')
    assert.equal(rollbackStatus.instance, h2InstanceId.slice(0, 8), 'the rollback status prefix is not the authenticated Host instance')
    assert.notEqual(h2InstanceId, h1InstanceId, 'the rollback Host reused the forward full instance')
    assert.notEqual(rollbackAuth.hostPid, h1Pid, 'the rollback Host reused the forward Host PID')
    assert.equal(rollbackAuth.scopeId, reservation.scopeId, 'the rollback Client authenticated another scope')
    await waitForPaintedText(rollbackClient, SESSION_PROMPT, 'the rollback Client painted the durable prompt')
    const rollbackObserved = await scene.verifyManagedService()
    assertNativeObservation(rollbackObserved.observation,
      { pid: h2Pid!, scopeId: reservation.scopeId },
      'the rollback managed Host')
    await assertCredentialReadback(rollbackClient, store, 'the rollback Client')
    await closeClient(rollbackClient, 'the rollback Client')
    assert.ok((hostSessionEvents(scene, sessionId) ?? []).length > 0, 'the rollback lost the durable Session')
    const eventsAfterRollback = hostSessionEvents(scene, sessionId) ?? []
    assert.equal(
      eventsAfterRollback.slice(0, rollbackBaselineEvents.length).map(event => JSON.stringify(event)).join('\n'),
      rollbackBaselineEvents.map(event => JSON.stringify(event)).join('\n'),
      'the rollback rewrote the durable follow-up baseline',
    )
    assert.equal(turnEndCount(scene, sessionId), rollbackBaselineTurns,
      'the rollback replayed or settled a new Turn')
    assert.equal(userPromptCount(scene, sessionId, FOLLOW_UP_PROMPT), 1,
      'the rollback replayed the durable follow-up prompt')
    assert.equal(userPromptCount(scene, sessionId, SESSION_PROMPT), 1,
      'the rollback replayed the seed prompt')
    assertCredentialStorePreserved(store, 'after the rollback readback')
    assertOneHost(scene, 'after the rollback Client exit')

    // ── F. Official close and independent resource cleanup ───────────────────
    assertDaemon(await scene.runProfileDaemon('stop'), { host: 'stopped' }, 'the closing managed stop')
    await waitForPidGone(h2Pid!, 'rollback managed Host H2 after the closing stop')
    // Closing uninstall runs after rolling back to the OLD build, which may
    // report either pre-DAC-3 `stopped` or DAC-3 `unknown` for `host`.
    const uninstalled = assertDaemon(await scene.runProfileDaemon('uninstall'), {
      manager: 'unmanaged',
      unit: 'none',
      unitState: 'not-found',
    }, 'the closing managed uninstall')
    assert.ok(uninstalled.host === 'stopped' || uninstalled.host === 'unknown',
      `the closing uninstall reported unexpected host=${uninstalled.host}`)
    assert.equal(uninstalled.pid, undefined, 'the closing uninstall published a Host PID')
    assert.equal(existsSync(plistPath), false, 'the closing uninstall did not remove the managed plist')
    assertJobAbsent(label)
    assertNoHost(scene, 'after the closing uninstall')
    const finalStatus = assertDaemon(await scene.runProfileDaemon('status'), {
      host: 'stopped',
      manager: 'unmanaged',
      unit: 'none',
      unitState: 'not-found',
      compatibility: 'none',
    }, 'the final status with no managed service')
    assert.equal(finalStatus.pid, undefined, 'the final stopped Profile still publishes a PID')
    assertCredentialStorePreserved(store, 'after the closing uninstall')
    assert.ok(sessionLogFiles(scene).length > 0, 'the durable Session log was deleted by stop/uninstall')

    await scene.finish()
  } catch (error) {
    primary = error instanceof Error ? error : new Error(String(error))
  } finally {
    if (scene !== undefined) {
      try {
        await scene.dispose()
      } catch (cleanupError) {
        const cleanup = cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError))
        primary = primary === undefined
          ? cleanup
          : new AggregateError([primary, cleanup], 'the launchd managed scene failed and its Scene cleanup also failed')
      }
    }
  }
  if (primary !== undefined) throw primary
})
