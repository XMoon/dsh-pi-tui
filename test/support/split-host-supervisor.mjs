/**
 * Split-process parent-death supervisor.
 *
 * This process is the ONE lifecycle owner for a split-process scene root, its
 * isolated profile installation, the side-by-side upgrade payloads and every
 * real Split Host generation. A Vitest worker owns only the tui-test Clients
 * and business assertions; it never receives a Host ChildProcess handle and
 * never kills a Host by PID/PGID.
 *
 * The process is forked with `detached: true` and an IPC channel. The worker
 * can be killed (including SIGKILL); while this supervisor survives, Node's IPC
 * `disconnect` event triggers the ONE bounded cleanup path (TERM -> KILL, then
 * the owned scene root removal).
 *
 * Two scene kinds share this ONE supervisor wire:
 *   - `upgrade`: BOOTSTRAP_UPGRADE installs the old profile and owns sequential
 *     Host generations. At most ONE Host is active; a next generation may be
 *     created only after the previous generation's official stop and whole
 *     process-group disappearance are proven.
 *   - `process`: BOOTSTRAP_PROCESS installs ONE immutable single-package
 *     profile and this process also OWNS every real tui-test Client of the
 *     Scene. The Worker only drives bounded typed operations over IPC; it never
 *     holds a native terminal handle.
 */

import { spawn, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, chmodSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { request as httpRequest } from 'node:http'
import { connect as netConnect, createServer as createNetServer } from 'node:net'
import { userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { waitForEntryClose } from './entry-close.mjs'

import {
  allowNativeMutation,
  applyServiceObservation,
  assertManagedReservationScene,
  assertNativeManagedProfileInstall,
  assertNativeRollbackAdmission,
  classifyCurrentProfile,
  classifyKernelLiveness,
  classifyManagedInspection,
  classifyNativeCliFence,
  classifyNativeClientOwnership,
  classifyRegisteredProcessLiveness,
  cleanupNativeService,
  combineNativeFailures,
  executeNativeServiceReservation,
  isAcceptedCustomizedObservation,
  isNativeDaemonUnquiesced,
  loadNativeManagerAdapter,
  mergeHostIdentityLedger,
  nativeIdentityRecordMatches,
  nativeManagerHelperPath,
  nativeObservationCommitAllowed,
  runOwnedNativeCli,
  nativeBootstrapAdmission,
  parseManagedDaemonStatus,
  readNativeClientSnapshot,
  requireLaunchdCustomization,
  runFixedDaemonVerb,
  serializeKernelIdentity,
  waitForOwnedMutation,
} from './split-upgrade-native-contract.mjs'
import {
  assertKernelGroupSignalOwnership,
  kernelGroupLiveMemberPids,
} from './split-kernel-group-ownership.mjs'
import {
  PR_A_WELCOME_NOTICE_VERSION,
  readDeclaredWebRows,
  readHostWebIndex,
  sseProbe,
} from '../../scripts/smoke/split-process/web-helpers.mjs'
import { fetchStatus } from '../../scripts/lib/split-smoke-processes.mjs'
import { withInvalidSignature } from '../../scripts/lib/split-smoke-cookie.mjs'
import { protocolOnly } from '../../scripts/lib/split-smoke-acp-wire.mjs'

const SUPERVISOR_STARTED_AT = new Date().toISOString()
const HOST_READY_TIMEOUT_MS = 180_000
const HOST_SHUTDOWN_GRACE_MS = 30_000
const TERM_GRACE_MS = 3_000
const KILL_GRACE_MS = 3_000
const MUTATING_HELPER_GRACE_MS = 30_000
const QUALIFICATION_PROOF_TIMEOUT_MS = 180_000
const QUALIFICATION_SHUTDOWN_GRACE_MS = 30_000
const CROSS_HOME_SETTLEMENT_TIMEOUT_MS = 30_000
const CROSS_HOME_MODE = 'cross-home-seat-refusal'
const RUN_ID = process.env.SPLIT_VITEST_RUN_ID ?? `supervisor-${String(process.pid)}-${String(Date.now())}`

let scene
/** The single live Host generation, or undefined when none is active. */
let activeHost
/** Every Host generation this scene ever created, in creation order. */
const hosts = []
/** The ONE in-flight one-shot qualification Client, or undefined. */
let activeQualificationClient
/** Every self-owned one-shot qualification Client, in creation order. */
const qualificationClients = []
/** Detached Hosts a Scene Client's discovery fallback started, reclaimed by this Supervisor. */
const fallbackHosts = []
/** Scratch directories that already existed when the current Host was declared dead. */
let processFallbackScratchBaseline = []
/** Process-scene native Clients this Supervisor owns; the Worker never holds one. */
const processClients = []
/**
 * Public daemon launches this Supervisor owns. A public launch is the REAL
 * installed `dsh --profile …` CLI under a native PTY; the product itself spawns
 * the foreground Client and the detached public Host, so these rows are an
 * observation ledger, never a second composition owner.
 */
const publicLaunches = []
let publicLaunchSequence = 0
/**
 * The public Hosts captured by launch observation. The public Client starts
 * these detached; this ledger is the Supervisor's reclaim ownership, never a
 * second Host authority.
 */
const publicHosts = []
/**
 * Headless independent-daemon CLI producers. Each row is registered before the
 * real CLI spawn, observed for its direct detached Host child while the parent
 * is alive, and settled through this same owner (never a second discovery
 * fallback). A producer is not a PTY launch: there is no shell/Client row.
 */
const independentDaemonProducers = []
let independentDaemonProducerSequence = 0
let independentDaemonSceneMode
let independentDaemonFixtureFacts
/** The ONE real profile-scoped admin seat held for the BUSY negative control. */
let independentAdminSeat
/** A real admin-seat bind that cleanup must join even before it is assigned. */
let independentAdminSeatAcquisition
const INDEPENDENT_ADMIN_SEAT_PREFIX = '\0dsh-pi-tui-admin-'
const INDEPENDENT_DAEMON_VERBS = new Set(['status', 'start', 'stop', 'restart', 'logs', 'uninstall'])
const INDEPENDENT_DAEMON_BACKENDS = new Set(['omitted', 'direct', 'daemon', 'wire-local'])
/** The one in-flight two-cold batch, or undefined outside it. */
let publicActivePair
/**
 * The one test-only offline-LLM profile patch applied for public launches. The
 * public Host strips `SPLIT_PROCESS_EXTRA_PATCH`, so the same stub must live in
 * the disposable profile's own user patch layer. It is never restored: the
 * whole private profile is inside the Scene root removed by this Supervisor.
 */
let publicProfileLlmPatch
/** Why the one armed public ownership negative refused to signal, if it did. */
let publicOwnershipRefusal
let publicSignalAttempts = 0
/** The immutable candidate a process Scene installed. */
let processCandidate
/** The read-only installed scope of a process Scene, proved before any Host. */
let processScope
/** The fixed work-load intent of a native process Scene, if one was declared. */
let nativeProcessWorkloadMode
/** The real private work-load facts a native process Scene prepared. */
let nativeProcessWorkload
/** Whether the one external managed-attached kill checkpoint was delivered. */
let nativeAttachedProbeDelivered = false
let processClientSequence = 0
/**
 * Native terminal operations in flight, keyed by one unique operation id. The
 * public two-cold batch runs two independent native terminals concurrently, so
 * a single slot would reject the second real producer. Non-public operations
 * keep the original one-at-a-time contract; every entry is registered before
 * its first await so the closing fence waits for the REAL settlements.
 */
const processNativeOperations = new Map()
let processNativeOperationSequence = 0
let qualificationClientSequence = 0
/** The one in-flight bootstrap-CLI profile patch obligation, if any. */
let processBootstrapCliPatch
let receiptPath
let receipt
/** Once the terminal phase is recorded, a late handler may not rewrite it. */
let receiptTerminal = false
let installInProgress = false
let cleanupPromise
let finalized = false
let preserveRoot = false
let disconnected = false
/** Once closed, no dispatch or spawn may create a new process. */
let lifecycleClosed = false
let queue = Promise.resolve()
let workerKillBarrierResolve
let inspectImmutableSplitCandidate
let assertImmutableSplitCandidateUnchanged
let createSplitSmokeProfile
let prepareInstallCache
let installCacheEnvironment
let writeC1WorkFixture
let parseYaml
let stringifyYaml
let createTestTempDir
let inspectSplitUpgradePair
let assertSplitUpgradePairStillQualified
let installSideBuild
let installPlugin
let runDsh
let readJson
let productionBuildId
let installedPayloadHash
let readProcessStarttime
let safeIdentity
let assertIdentityKept
let seatIsFree
let readKernelProcess
let sameKernelProcess
let listKernelGroupMembers
let resolveDshKoffi
let createPublicObservation
let isPublicObservationPlatformSupported
/** The ONE test-only public observation seam, initialized from this Scene. */
let publicObservation
let inspectInstalledProfileScope
let materializeBuild
let bindProcessSeat
let bindDarwinKernelSeat
let darwinHostProfileSeatDir
let createSplitTerminal
let readOfficialClientRecords
let waitForTerminalExit
let openTuiSessions
let readScopeFiles
let assertPublishedHostMatchesKernel
let publishedKernelIdentity
let assertClientHostMatchesPublished
let readAuthenticatedIdentity
let exchangeCookie
let readJsonFile
let processC1Work
let processC1WorkKind
/** The ONE prepared MCP external fixture set of this Scene, or undefined. */
let processMcpFixtures
/** The ONE prepared Client-extension fixture set of this Scene, or undefined. */
let processExtensionFixtures
let processBrowserIntent = false
let browserAdmissionOpen = true
let browserModule
let browserResource
let accountBrowserModule
let accountPlatform
let accountPlatformPatchText
let accountBrowser
let accountHostHold
let accountSettlementPromise
let accountSettlementFailure
let accountBrowserClosedPromise
let releaseAccountBrowserClosed
let webBrowserModule
let webBrowser
let webUiMode
let webUploadRoot
let webWorkspaceRoot
let webCliOpener
const SUPERVISOR_DIR = fileURLToPath(new URL('.', import.meta.url))
const PROCESS_PTY_OWNER = fileURLToPath(new URL('./split-process-pty-owner.mjs', import.meta.url))
const PROCESS_HOST_SCENARIOS = new Set([
  'long-turn', 'job', 'question', 'approval-allow', 'approval-reject', 'foreground-tool',
  'child', 'unowned-job', 'goal-round',
  'plan-review', 'team-board', 'acp-po4a', 'native-skill', 'command-cancel',
  'shell-execution', 'shell-sandbox', 'shell-lifecycle',
  'client-file-upload', 'host-command-attachments',
  'history-search', 'history-queue',
  'model-defaults', 'session-policy', 'session-policy-replay',
  'f7a-authorization', 'f7b-credential-records', 'account-composition',
  'web-provider-settings', 'web-workspace-changes',
  'mcp-server-lifecycle', 'mcp-server-config',
  'skills-catalog', 'skills-recovery',
  'acp-interaction', 'acp-question',
  'acp-content-input', 'acp-content-output', 'acp-stream',
  'acp-scoped-mcp-b1',
  'acp-projection', 'acp-command', 'acp-session-config', 'acp-system-prompt',
])
const PROCESS_DEDICATED_SCENARIOS = new Set([
  'shell-execution', 'shell-sandbox', 'shell-lifecycle',
  'client-file-upload', 'host-command-attachments',
  'history-search', 'history-queue',
  'model-defaults', 'session-policy', 'session-policy-replay',
])
const PROCESS_HISTORY_SCENARIOS = new Set(['history-search', 'history-queue'])
const HISTORY_DIRECTORY_TARGETS = {
  first: 'history-cwd-first',
  second: 'history-cwd-second',
  other: 'history-cwd-other',
}
const PROCESS_HOST_CRASH_SIGNALS = new Set(['SIGHUP', 'SIGKILL'])
const PROCESS_CLIENT_HMR_MODES = new Set(['replace', 'mount-failure', 'hold'])
const PROCESS_CLIENT_TERMINAL_MODES = new Set([
  'normal', 'sigint', 'hmr-failure', 'terminal-owner-loss', 'business-kill',
  'business-hangup', 'host-replacement-refusal', 'host-stop-disconnect',
])
const PROCESS_CLIENT_SIGNALS = new Set(['SIGUSR1', 'SIGUSR2', 'SIGINT', 'SIGTERM', 'SIGKILL', 'SIGHUP'])
const PROCESS_STARTUP_STOP_STAGES = new Set(['domain', 'surface', 'loader-gate', 'before-start'])
const PROCESS_CLIENT_SETTINGS_FAULTS = new Set(['model-default-ack-loss', 'preset-roster-read', 'backend-stale-event'])
const PROCESS_PEER_MODES = new Set(['peer-stale-question', 'peer-stale-approval', 'peer-preferences', 'peer-acp'])
let EXPECTED_PACKAGE_NAME
let hostStatusSequence = 0
let processReadAuthoritySequence = 0
/** The ONE native managed-service bridge state, or undefined for process scenes. */
let nativeRuntime
/** The real OS account home admitted by the native preflight (never a guess). */
let nativeAccountHome
/** The real non-root uid admitted by the native preflight. */
let nativeAdmittedUid
/** The one-shot native cleanup of this run (idempotent across FINALIZE/disconnect). */
let nativeCleanupPromise

// Register every parent-death / message / signal handler before loading the
// heavy profile and fixture modules. A fork can deliver `disconnect` while the
// module graph is still evaluating; an event registered after that point is not
// replayed. The implementation modules are loaded immediately below this block.
// Carrier IO is deliberately NOT part of the lifecycle mutation queue: one
// pending READ must never block the matching WRITE or a stop/signal message.
// The carrier owner is an independent resource; lifecycle mutations stay
// serialized through `queue`.
const ACP_CARRIER_CONCURRENT_TYPES = new Set([
  'ACP_CARRIER_READ', 'ACP_CARRIER_WRITE', 'ACP_CARRIER_END',
  'ACP_CARRIER_WAIT', 'ACP_CARRIER_FACTS', 'ACP_CARRIER_CLOSE',
  'ACP_CARRIER_OUTPUT_BREAK', 'ACP_CARRIER_SIGNAL_PARENT',
])

process.on('message', message => {
  if (ACP_CARRIER_CONCURRENT_TYPES.has(message?.type)) {
    if (lifecycleClosed) {
      if (message?.requestId !== undefined) {
        process.send?.({ type: 'ERROR', requestId: message.requestId, message: 'ACP carrier lifecycle is closed' })
      }
      return
    }
    dispatch(message).catch(error => {
      if (lifecycleClosed) return
      writeReceipt({ phase: 'NOT_QUIESCED', errorName: boundedError(error) })
    })
    return
  }
  queue = queue.then(() => {
    // After the lifecycle closed, pending messages are dropped, never run:
    // a queued request must not recreate a directory or a process while
    // cleanup owns the Scene.
    if (lifecycleClosed) return undefined
    return dispatch(message)
  }).catch(error => {
    // A late message racing the close is an expected drop, not a quiescence
    // failure; never overwrite the terminal receipt with NOT_QUIESCED for it.
    if (lifecycleClosed) return
    writeReceipt({
      phase: 'NOT_QUIESCED',
      errorName: boundedError(error),
      errorDetail: redactText(boundedErrorText(error)).slice(0, 600),
    })
  })
})

process.on('disconnect', () => {
  disconnected = true
  lifecycleClosed = true
  if (workerKillBarrierResolve !== undefined) {
    const resolve = workerKillBarrierResolve
    workerKillBarrierResolve = undefined
    resolve()
  }
  if (finalized) {
    process.exit(0)
    return
  }
  // preserveRoot only decides whether the diagnostic directory survives. It
  // never permits leaving an in-flight compensation (or a not-yet-started one)
  // without joining its real terminal.
  const settle = cleanupPromise !== undefined
    ? cleanupPromise
    : closeLifecycle('worker-ipc-disconnect')
  void settle.then(
    result => { process.exit(result.clean && !preserveRoot ? 0 : 1) },
    () => { process.exit(1) },
  )
})

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    lifecycleClosed = true
    const settle = cleanupPromise !== undefined
      ? cleanupPromise
      : closeLifecycle(`supervisor-${signal}`)
    void settle.then(
      result => { process.exit(result.clean && !preserveRoot ? 0 : 1) },
      () => { process.exit(1) },
    )
  })
}

process.on('uncaughtException', error => {
  writeReceipt({
    phase: 'NOT_QUIESCED',
    errorName: boundedError(error),
    errorDetail: redactText(boundedErrorText(error)).slice(0, 600),
  })
  lifecycleClosed = true
  const settle = cleanupPromise !== undefined
    ? cleanupPromise
    : closeLifecycle('uncaught-exception')
  void settle.then(() => process.exit(1), () => process.exit(1))
})

// Keep the IPC channel and message loop alive until FINALIZE or disconnect.
setInterval(() => {}, 1_000)

const modulesReady = Promise.all([
  import('../../scripts/lib/split-smoke-profile.mjs'),
  import('../../scripts/lib/test-install-cache.mjs'),
  import('../../scripts/lib/split-smoke-fixtures.mjs'),
  import('./temp-lifecycle.ts'),
  import('./split-upgrade-pair.mjs'),
  import('../../scripts/lib/split-upgrade-support.mjs'),
  import('../../scripts/lib/dsh-smoke-harness.mjs'),
  import('../../src/runtime/native-process/identity.ts'),
  import('../../src/runtime/native-process/darwin.ts'),
  import('./split-public-process-observation.mjs'),
  import('../../src/app/remote-process/local-scope.ts'),
  import('./split-process-client.ts'),
  import('./split-process-authentication.ts'),
  import('@microsoft/tui-test'),
  import('yaml'),
]).then(([profile, installCache, fixtures, tempLifecycle, pair, upgradeSupport, smokeHarness, nativeIdentity, nativeDarwin, publicObservation, localScope, processClient, authentication, tuiTest, yaml]) => {
  inspectImmutableSplitCandidate = profile.inspectImmutableSplitCandidate
  assertImmutableSplitCandidateUnchanged = profile.assertImmutableSplitCandidateUnchanged
  createSplitSmokeProfile = profile.createSplitSmokeProfile
  prepareInstallCache = installCache.prepareInstallCache
  installCacheEnvironment = installCache.installCacheEnvironment
  writeC1WorkFixture = fixtures.writeC1WorkFixture
  parseYaml = yaml.parse
  stringifyYaml = yaml.stringify
  createTestTempDir = tempLifecycle.createTestTempDir
  inspectSplitUpgradePair = pair.inspectSplitUpgradePair
  assertSplitUpgradePairStillQualified = pair.assertSplitUpgradePairStillQualified
  installSideBuild = upgradeSupport.installSideBuild
  productionBuildId = upgradeSupport.productionBuildId
  installedPayloadHash = upgradeSupport.installedPayloadHash
  readProcessStarttime = upgradeSupport.readProcessStarttime
  safeIdentity = upgradeSupport.safeIdentity
  assertIdentityKept = upgradeSupport.assertIdentityKept
  seatIsFree = upgradeSupport.seatIsFree
  EXPECTED_PACKAGE_NAME = upgradeSupport.EXPECTED_PACKAGE_NAME
  installPlugin = smokeHarness.installPlugin
  runDsh = smokeHarness.runDsh
  readJson = smokeHarness.readJson
  readKernelProcess = nativeIdentity.readKernelProcess
  sameKernelProcess = nativeIdentity.sameKernelProcess
  listKernelGroupMembers = nativeIdentity.listKernelGroupMembers
  resolveDshKoffi = nativeDarwin.resolveDshKoffi
  createPublicObservation = publicObservation.createPublicObservation
  isPublicObservationPlatformSupported = publicObservation.isPublicObservationPlatformSupported
  inspectInstalledProfileScope = localScope.inspectInstalledProfileScope
  materializeBuild = localScope.materializeBuild
  bindProcessSeat = localScope.bindProcessSeat
  bindDarwinKernelSeat = localScope.bindDarwinKernelSeat
  darwinHostProfileSeatDir = localScope.darwinHostProfileSeatDir
  createSplitTerminal = processClient.createSplitTerminal
  readOfficialClientRecords = processClient.readOfficialClientRecords
  waitForTerminalExit = processClient.waitForTerminalExit
  openTuiSessions = tuiTest.sessions
  readScopeFiles = authentication.readScopeFiles
  assertPublishedHostMatchesKernel = authentication.assertPublishedHostMatchesKernel
  publishedKernelIdentity = authentication.publishedKernelIdentity
  assertClientHostMatchesPublished = authentication.assertClientHostMatchesPublished
  readAuthenticatedIdentity = authentication.readAuthenticatedIdentity
  exchangeCookie = authentication.exchangeCookie
  readJsonFile = authentication.readJsonFile
})

function validateTmpBase(raw) {
  if (typeof raw !== 'string' || raw === '' || !isAbsolute(raw)) {
    throw new Error('INPUT_UNQUALIFIED: SPLIT_VITEST_TMP_BASE must be an absolute path')
  }
  let real
  let stats
  try {
    real = realpathSync(raw)
    stats = statSync(real)
  } catch (error) {
    throw new Error(`INPUT_UNQUALIFIED: SPLIT_VITEST_TMP_BASE is not a readable existing directory: ${boundedError(error)}`)
  }
  if (!stats.isDirectory()) throw new Error(`INPUT_UNQUALIFIED: SPLIT_VITEST_TMP_BASE is not a directory: ${real}`)
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
    throw new Error(`INPUT_UNQUALIFIED: SPLIT_VITEST_TMP_BASE is not owned by this user: ${real}`)
  }
  if ((stats.mode & 0o777) !== 0o700) throw new Error('INPUT_UNQUALIFIED: SPLIT_VITEST_TMP_BASE must have mode 0700')
  const rel = relative(process.cwd(), real)
  if (rel !== '..' && !rel.startsWith(`..${sep}`)) {
    throw new Error('INPUT_UNQUALIFIED: SPLIT_VITEST_TMP_BASE must be outside the checkout')
  }
  return real
}

function now() {
  return new Date().toISOString()
}

async function waitForWorkerKillBarrier() {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      workerKillBarrierResolve = undefined
      reject(new Error('START_HOST: worker-kill barrier timed out'))
    }, 120_000)
    workerKillBarrierResolve = () => {
      clearTimeout(timer)
      resolve()
    }
  })
}

/** A classified input refusal this process can carry into its receipt. */
function codedInputError(code, message) {
  const error = new Error(`INPUT_UNQUALIFIED: ${code} (INVALID_TEST_INPUT, not a product regression): ${message}`)
  error.code = code
  return error
}

/** Remove credential-looking substrings from diagnostic text. */
function redactText(text) {
  return String(text)
    .replace(/([?&](?:token|cookie)=)[^&\s"'`]+/giu, '$1[redacted]')
    .replace(/((?:token|cookie|authorization)["']?\s*[:=]\s*["']?)[^\s,"'}]+/giu, '$1[redacted]')
}

function boundedErrorText(error) {
  const code = error !== null && typeof error === 'object' && 'code' in error ? `[${String(error.code)}]` : ''
  const text = error instanceof Error ? `${error.name}${code}: ${error.message}` : String(error)
  return text.slice(0, 800)
}

function boundedError(error) {
  const name = error instanceof Error ? error.name : 'Error'
  const code = error !== null && typeof error === 'object' && 'code' in error ? String(error.code) : undefined
  return code === undefined ? name : `${name}:${code}`
}

function getPgrp() {
  try {
    return typeof process.getpgrp === 'function' ? process.getpgrp() : undefined
  } catch {
    return undefined
  }
}

function evidenceRoot(tmpBase) {
  const root = join(tmpBase, 'split-resources')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return root
}

function appendNote(event, detail = {}) {
  if (receipt === undefined) return
  receipt.notes = [...(receipt.notes ?? []), { event, detail, at: now() }]
}

function writeReceipt(update) {
  if (receiptPath === undefined) return
  if (receiptTerminal) {
    if (update.phase === undefined || update.phase !== receipt.phase) return
  }
  receipt = { ...receipt, ...update, updatedAt: now() }
  // Publish one complete snapshot: the sibling Scene, the external probe and
  // the Worker all read this file while the owner keeps writing it.
  const temporary = `${receiptPath}.${String(process.pid)}.tmp`
  writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, receiptPath)
}

/** The serialized kernel birth of the real Worker that owns this Scene. */
function workerKernelBirth(pid) {
  if (typeof readKernelProcess !== 'function' || !Number.isInteger(pid) || pid <= 0) return undefined
  try {
    const observation = readKernelProcess(pid)
    return observation.kind === 'alive' ? serializeKernelIdentity(observation.identity) : undefined
  } catch {
    return undefined
  }
}

function initReceipt(tmpBase, worker, extra = {}) {
  const root = evidenceRoot(tmpBase)
  receiptPath = join(root, `${RUN_ID}.json`)
  receipt = {
    schemaVersion: 1,
    runId: RUN_ID,
    supervisor: {
      pid: process.pid,
      ppid: process.ppid,
      pgrp: getPgrp() ?? process.pid,
      birth: workerKernelBirth(process.pid),
      startedAt: SUPERVISOR_STARTED_AT,
    },
    worker: { pid: worker.pid, ppid: worker.ppid, birth: workerKernelBirth(worker.pid) },
    phase: 'STARTED',
    sceneRoot: undefined,
    candidate: undefined,
    install: { inProgress: false, completed: false, startedAt: undefined, completedAt: undefined },
    host: undefined,
    hosts: [],
    clients: [],
    qualificationClients: [],
    fallbackHosts: [],
    notes: [],
    startedAt: SUPERVISOR_STARTED_AT,
    updatedAt: now(),
    ...extra,
  }
  writeReceipt({})
}

function send(message, callback) {
  if (process.connected !== true) {
    callback?.(new Error('supervisor IPC is disconnected'))
    return
  }
  try {
    process.send(message, error => {
      if (error !== undefined && error !== null) callback?.(error)
      else callback?.()
    })
  } catch (error) {
    callback?.(error instanceof Error ? error : new Error(String(error)))
  }
}

function reply(requestId, payload) {
  send({ type: 'RESPONSE', requestId, ok: true, payload })
}

function fail(requestId, code, error) {
  const message = redactText(error instanceof Error ? error.message : String(error))
  send({ type: 'ERROR', requestId, code, message })
}

function progress(requestId, event, payload = {}) {
  send({ type: 'PROGRESS', requestId, event, payload })
}

async function waitForChildClose(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode }
  }
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.off('close', onClose)
      reject(new Error(`child ${String(child.pid)} did not exit within ${String(timeoutMs)}ms`))
    }, timeoutMs)
    const onClose = (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal })
    }
    child.once('close', onClose)
  })
}

async function waitForHostRecord(target, predicate, label, timeoutMs) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const record = target.records.find(predicate)
    if (record !== undefined) return record
    if (target.spawnError !== undefined) throw new Error(`${label}: Host spawn failed (${boundedError(target.spawnError)})`)
    if (target.exited) throw new Error(`${label}: Host exited before the record`)
    await sleep(20)
  }
  throw new Error(`${label}: timed out after ${String(timeoutMs)}ms`)
}

/** The production kernel readers the shared group-ownership predicate uses. */
function processKernelReaders() {
  return { read: pid => readKernelProcess(pid), listMembers: pgid => listKernelGroupMembers(pgid) }
}

/**
 * The exact ownership proof for ONE Process Scene Host signal, delegated to the
 * ONE shared predicate: the recorded kernel birth is still the live PID, it is
 * still its own detached group/session leader, and the exact leader PID plus
 * its birth is still a LIVE member of that group. The production kernel-group
 * authority is read immediately before EVERY signal; an unknown/absent/foreign
 * fact refuses the signal instead of falling back to a bare PID.
 */
function assertProcessHostSignalOwnership(handle, reason) {
  return assertKernelGroupSignalOwnership(processKernelReaders(), handle.child.pid, handle.birth, reason)
}

function killProcessHost(handle, signal, reason) {
  assertProcessHostSignalOwnership(handle, reason)
  try {
    process.kill(-handle.child.pid, signal)
  } catch (error) {
    if (error?.code !== 'ESRCH') {
      throw new Error(`${reason}: the owned Host group ${String(handle.child.pid)} could not be signalled (${String(error?.code ?? 'unknown')})`)
    }
  }
}

/**
 * The ONE Host carrier-gap hold slot shared by the Account and Herdr journeys:
 * an exact active Host kernel identity is SIGSTOPped and mirrored in the
 * existing `accountHostHold` receipt field. The Account-specific admission
 * fields/notes stay theirs; a Herdr hold only adds the business-semantics note.
 * A second hold is refused; the existing release/cleanup owner keeps owning the
 * SIGCONT compensation for every consumer.
 */
function holdHostForCarrierGap(handle, reason, noteEvent) {
  if (accountHostHold !== undefined) throw new Error(`${reason}: a Host is already held`)
  assertProcessHostSignalOwnership(handle, reason)
  process.kill(handle.child.pid, 'SIGSTOP')
  accountHostHold = {
    hostId: handle.hostId,
    pid: handle.child.pid,
    birth: handle.birth,
  }
  const facts = { ...accountHostHold, held: true }
  appendNote(noteEvent, facts)
  writeReceipt({ accountHostHold: facts })
  return facts
}

async function releaseHostCarrierGap(reason, noteEvent) {
  if (accountHostHold === undefined) return
  const held = accountHostHold
  const observation = readKernelProcess(held.pid)
  if (observation.kind === 'alive') {
    if (serializeKernelIdentity(observation.identity) !== held.birth) {
      throw new Error(`${reason}: the held Host birth changed before SIGCONT`)
    }
    process.kill(held.pid, 'SIGCONT')
  } else if (observation.kind !== 'gone') {
    throw new Error(`${reason}: the held Host kernel state is unknown`)
  }
  accountHostHold = undefined
  appendNote(noteEvent, { reason, pid: held.pid })
}

function accountBrowserProcessTerminal(pid, birth) {
  if (!Number.isInteger(pid) || pid <= 0 || typeof birth !== 'string' || birth === '') return 'unproven'
  let observation
  try {
    observation = readKernelProcess(pid)
  } catch {
    return 'unproven'
  }
  const liveness = classifyKernelLiveness(observation)
  if (liveness.state === 'gone') return 'gone'
  if (liveness.state !== 'alive') return 'unproven'
  return serializeKernelIdentity(observation.identity) === birth ? 'live' : 'reused'
}

function accountResourcesPresent() {
  return accountSettlementPromise !== undefined || accountPlatform !== undefined
    || accountBrowser !== undefined || webBrowser !== undefined || accountHostHold !== undefined
}

function settleAccountResources(reason, { hostOperations = Promise.resolve(), abnormal = false } = {}) {
  if (accountSettlementPromise !== undefined) return accountSettlementPromise
  if (!accountResourcesPresent()) return Promise.resolve()
  browserAdmissionOpen = false
  accountBrowserClosedPromise = new Promise(resolve => { releaseAccountBrowserClosed = resolve })
  accountSettlementPromise = (async () => {
    let account
    let web
    let platform
    try {
      await releaseHostCarrierGap(`account-settle:${reason}`, 'account-host-carrier-gap-released')
      writeReceipt({ accountHostHold: null })
      if (accountBrowser !== undefined) {
        account = accountBrowser
        await account.close({ abnormal })
        accountBrowser = undefined
        writeReceipt({ accountBrowser: { ...(receipt.accountBrowser ?? {}), ...account.observation() } })
        appendNote('account-browser-closed', { reason: `account-settle:${reason}` })
      }
      if (webBrowser !== undefined) {
        web = webBrowser
        await web.close({ abnormal })
        webBrowser = undefined
        writeReceipt({ webBrowser: { ...(receipt.webBrowser ?? {}), ...web.observation() } })
        appendNote('web-browser-closed', { reason: `account-settle:${reason}` })
      }
    } catch (error) {
      accountSettlementFailure = accountSettlementFailure ?? error
    }
    releaseAccountBrowserClosed()
    await hostOperations
    try {
      if (accountPlatform !== undefined) {
        platform = accountPlatform
        await platform.close()
        accountPlatform = undefined
        writeReceipt({
          accountPlatform: platform.observation(),
          ...(account === undefined ? {} : {
            accountBrowser: { ...(receipt.accountBrowser ?? {}), ...account.observation(), platform: platform.observation() },
          }),
        })
        appendNote('account-platform-closed', { reason: `account-settle:${reason}` })
      }
    } catch (error) {
      accountSettlementFailure = accountSettlementFailure ?? error
    }
    const accountFacts = account?.observation()
    const webFacts = web?.observation()
    const platformFacts = platform?.observation()
    if (accountFacts !== undefined || webFacts !== undefined || platformFacts !== undefined) {
      writeReceipt({
        ...(accountFacts === undefined ? {} : {
          accountBrowser: { ...(receipt.accountBrowser ?? {}), ...accountFacts },
        }),
        ...(webFacts === undefined ? {} : {
          webBrowser: { ...(receipt.webBrowser ?? {}), ...webFacts },
        }),
        ...(platformFacts === undefined ? {} : {
          accountPlatform: { ...(receipt.accountPlatform ?? {}), ...platformFacts },
        }),
      })
    }
    if (accountSettlementFailure !== undefined) throw accountSettlementFailure
  })()
  return accountSettlementPromise
}

function killOwnedHost(handle, signal) {
  if (handle === undefined || handle.exited) return
  try {
    // This is the ChildProcess handle this supervisor itself created. The
    // detached child is the process-group leader, so the negative PGID names
    // only this generation's process group.
    process.kill(-handle.child.pid, signal)
  } catch {
    try { handle.child.kill(signal) } catch { /* already gone */ }
  }
}

function hostPgid(handle) {
  return handle?.pgid ?? handle?.child?.pid
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    if (error?.code === 'EPERM') return true
    throw error
  }
}

function processGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return false
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    if (error?.code === 'EPERM') return true
    throw error
  }
}

async function waitForGroupGone(pgid, timeoutMs) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (!processGroupAlive(pgid)) return
    await sleep(50)
  }
}

/**
 * Bounded wait for one owned group to become terminal under the Process
 * contract: only classifier-LIVE members keep it alive, so a same-birth Linux
 * Z/X/x task is terminal and an unreadable group fails closed. Returns the
 * remaining live member PIDs (empty = terminal).
 */
async function waitForKernelGroupTerminal(pgid, timeoutMs, reason) {
  const started = Date.now()
  for (;;) {
    const live = kernelGroupLiveMemberPids(processKernelReaders(), pgid, reason)
    if (live.length === 0 || Date.now() - started >= timeoutMs) return live
    await sleep(50)
  }
}

async function assertHostGroupGone(handle, reason) {
  const pgid = hostPgid(handle)
  if (!processGroupAlive(pgid)) return
  // The original ChildProcess and its detached PGID are still the identity we
  // created. Give the group a bounded chance to disappear, then fail closed:
  // a live descendant means the generation cannot be called quiesced.
  await waitForGroupGone(pgid, 3_000)
  if (scene?.kind === 'process') {
    // A same-birth Linux Z/X/x task is readable but NOT a live member; only the
    // product classifier may decide liveness, and an unreadable group is
    // unknown ownership rather than an empty (quiesced) group.
    const live = kernelGroupLiveMemberPids(processKernelReaders(), pgid, reason)
    if (live.length > 0) {
      throw new Error(`${reason}: Host process group ${String(pgid)} still has live members: ${JSON.stringify(live)}`)
    }
    return
  }
  if (processGroupAlive(pgid)) {
    throw new Error(`${reason}: Host process group ${String(pgid)} still has live members`)
  }
}

function readHostStarttime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  try {
    const value = readProcessStarttime(pid)
    if (value !== undefined) return value
  } catch {
    // Fall through to the Darwin kernel clock below.
  }
  if (process.platform === 'darwin') {
    try {
      return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim() || undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * The authoritative kernel Host seat identity for one scope. Linux uses the
 * abstract-socket name; Darwin uses the account-home O_EXLOCK file owned by
 * `darwinHostProfileSeatDir` (NOT the DSH-home scope directory, which owns the
 * qualification-Client seat). The receipt carries this descriptor so the
 * external probe checks the exact same seat the Supervisor does.
 */
function hostSeatDescriptor(scopeId) {
  if (process.platform === 'linux') return { kind: 'linux-abstract', name: `\0dsh-pi-tui-h-${scopeId.slice(0, 40)}` }
  if (process.platform === 'darwin') {
    return { kind: 'darwin-file', path: join(userInfo().homedir, '.dsh-pi-tui', 'run', scopeId, `seat-host-${scopeId}.lock`) }
  }
  throw new Error(`no Host seat descriptor is implemented for ${process.platform}`)
}

/** The qualification-only Client seat of one scope (Linux abstract / Darwin file). */
function qualificationSeatDescriptor(scopeId, dshHome) {
  if (process.platform === 'linux') return { kind: 'linux-abstract', name: `\0dsh-pi-tui-c-${scopeId.slice(0, 40)}` }
  if (process.platform === 'darwin') {
    return { kind: 'darwin-file', path: join(dshHome, 'run', 'dsh-pi-tui', scopeId, `seat-qualification-client-${scopeId}.lock`) }
  }
  throw new Error(`no qualification Client seat descriptor is implemented for ${process.platform}`)
}

/**
 * The serialized kernel birth captured when this generation was spawned. It is
 * a durable fact: re-reading after the child exits would erase the evidence the
 * external probe and the receipt ledger need.
 */
function hostKernelBirth(handle) {
  return handle.birth
}

function publicHostFacts(handle) {
  const scopeId = handle.ready?.localHost?.scopeId
  return {
    id: handle.hostId,
    hostId: handle.hostId,
    entryId: handle.entryId ?? handle.hostId,
    kind: handle.kind ?? 'host',
    mode: handle.mode ?? null,
    expected: handle.expected ?? null,
    generation: handle.generation,
    source: handle.source ?? 'profile',
    pid: handle.child.pid ?? null,
    birth: hostKernelBirth(handle),
    pgid: hostPgid(handle),
    businessPid: handle.businessPid ?? null,
    scopeId: scopeId ?? null,
    seat: typeof scopeId === 'string' && scopeId !== '' ? hostSeatDescriptor(scopeId) : null,
    buildId: handle.buildId,
    entryRealpath: handle.entryRealpath,
    workRoot: handle.workRoot,
    scenario: handle.scenario ?? null,
    workloadRoot: handle.workloadRoot ?? null,
    holdReleasePath: handle.holdReleasePath ?? null,
    lifecycleControlPath: handle.lifecycleControlPath ?? null,
    scopedMcpServerPath: handle.scopedMcpServerPath ?? null,
    jobWorkRoot: handle.jobWorkRoot ?? null,
    toolReleasePath: handle.toolReleasePath ?? null,
    childReleasePath: handle.childReleasePath ?? null,
    eligibilityBarrierPath: handle.eligibilityBarrierPath ?? null,
    timedAfterBarrierPath: handle.timedAfterBarrierPath ?? null,
    timedDuplicateBarrierPath: handle.timedDuplicateBarrierPath ?? null,
    timedExpiredBarrierPath: handle.timedExpiredBarrierPath ?? null,
    cancelAgentBarrierPath: handle.cancelAgentBarrierPath ?? null,
    acpMutationBarrierPath: handle.acpMutationBarrierPath ?? null,
    imageProbePath: handle.imageProbePath ?? null,
    commandCancelReleasePath: handle.commandCancelReleasePath ?? null,
    herdr: handle.herdr == null ? null : {
      paneId: handle.herdr.paneId,
      binPath: handle.herdr.binPath,
      socketPath: handle.herdr.socketPath,
      logPath: handle.herdr.logPath,
    },
    startedAt: handle.startedAt,
    starttime: handle.starttime,
    closedAt: handle.closedAt,
    exitCode: handle.exitResult?.code ?? null,
    exitSignal: handle.exitResult?.signal ?? null,
    exited: handle.exited,
    finished: handle.finished === true,
    terminal: handle.terminal ?? null,
  }
}

function hostLedger() {
  return hosts.map(publicHostFacts)
}

function syncHostReceipt(update = {}) {
  const snapshot = { ...update, hosts: hostLedger() }
  // The receipt's `host` row is the ONE accepted live Host, never the latest
  // contender: concurrent attempts are a ledger, not the Scene owner.
  if (activeHost !== undefined) snapshot.host = publicHostFacts(activeHost)
  writeReceipt(snapshot)
}

function publicQualificationClientFacts(handle) {
  return {
    entryId: handle.entryId ?? null,
    kind: handle.kind ?? 'qualification-one-shot',
    label: handle.label ?? null,
    mode: handle.mode ?? null,
    expected: handle.expected ?? null,
    pid: handle.child?.pid ?? null,
    birth: handle.birth ?? null,
    pgid: handle.pgid ?? (handle.child === undefined ? null : hostPgid(handle)),
    starttime: handle.starttime,
    scratch: handle.scratch,
    hostId: handle.hostId ?? handle.expectedHostId ?? null,
    generation: handle.generation ?? null,
    startedAt: handle.startedAt,
    closedAt: handle.closedAt,
    exitCode: handle.exitResult?.code ?? null,
    exitSignal: handle.exitResult?.signal ?? null,
    signalIntent: handle.signalIntent ?? null,
    exited: handle.exited,
    finished: handle.finished === true,
    terminal: handle.terminal ?? null,
    crossHome: publicCrossHomeFacts(handle) ?? null,
  }
}

function syncQualificationClientReceipt(update = {}) {
  writeReceipt({ ...update, qualificationClients: qualificationClients.map(publicQualificationClientFacts) })
}

/** Bounded TERM -> KILL reclaim of the ONE Supervisor-owned qualification Client. */
async function terminateQualificationClient(reason) {
  const handle = activeQualificationClient
  if (handle === undefined) return
  if (handle.termination !== undefined) return await handle.termination
  handle.termination = terminateQualificationClientHandle(handle, reason)
  return await handle.termination
}

async function terminateQualificationClientHandle(handle, reason) {
  if (!handle.exited) {
    killOwnedHost(handle, 'SIGTERM')
    try {
      await waitForChildClose(handle.child, TERM_GRACE_MS)
    } catch {
      killOwnedHost(handle, 'SIGKILL')
      try {
        await waitForChildClose(handle.child, KILL_GRACE_MS)
      } catch (error) {
        throw new Error(`qualification Client ${String(handle.child.pid)} did not exit after ${reason}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    handle.exited = true
    handle.exitResult = { code: handle.child.exitCode, signal: handle.child.signalCode }
    handle.closedAt = now()
  }
  await assertHostGroupGone(handle, `qualification Client ${reason}`)
  syncQualificationClientReceipt()
  activeQualificationClient = undefined
  // The qualification Client's own production discovery can spawn a detached
  // Host candidate when the old Host died in the window. It must be reclaimed
  // by this Supervisor before any terminal quiescence claim.
  await reclaimClientFallbackHosts(`qualification Client ${String(handle.child.pid)} ${reason}`)
}

/**
 * Bounded TERM -> KILL reclaim of ONE process qualification entry. Every signal
 * re-proves the exact captured kernel birth; there is no bare-PID fallback.
 */
async function terminateOwnedEntry(handle, reason) {
  if (handle.termination !== undefined) return await handle.termination
  handle.termination = (async () => {
    const signal = value => {
      assertKernelGroupSignalOwnership(processKernelReaders(), handle.child.pid, handle.birth, `${reason}: ${value}`)
      try {
        process.kill(-handle.child.pid, value)
      } catch (error) {
        if (error?.code !== 'ESRCH') {
          throw new Error(`${reason}: the owned entry group ${String(handle.child.pid)} could not be signalled (${String(error?.code ?? 'unknown')})`)
        }
      }
    }
    if (!handle.exited) {
      const osExited = handle.child.exitCode !== null || handle.child.signalCode !== null
      if (osExited) {
        await waitForEntryClose(handle, `${reason}: pending close`, TERM_GRACE_MS)
        await assertHostGroupGone(handle, reason)
        if (handle === activeQualificationClient) activeQualificationClient = undefined
        syncQualificationClientReceipt?.()
        syncQualificationHelpersReceipt?.()
        return
      }
      try {
        signal('SIGTERM')
      } catch (error) {
        try {
          await waitForEntryClose(handle, `${reason}: refused the SIGTERM as an exited leader`, TERM_GRACE_MS)
        } catch {
          throw error
        }
        await assertHostGroupGone(handle, reason)
        if (handle === activeQualificationClient) activeQualificationClient = undefined
        syncQualificationClientReceipt?.()
        syncQualificationHelpersReceipt?.()
        return
      }
      try {
        await waitForEntryClose(handle, `${reason}: SIGTERM`, TERM_GRACE_MS)
      } catch {
        if (!handle.exited && handle.child.exitCode === null && handle.child.signalCode === null) {
          try {
            signal('SIGKILL')
          } catch (error) {
            try {
              await waitForEntryClose(handle, `${reason}: refused the SIGKILL as an exited leader`, TERM_GRACE_MS)
            } catch {
              throw error
            }
          }
        }
        await waitForEntryClose(handle, `${reason}: SIGKILL`, KILL_GRACE_MS)
      }
    }
    await assertHostGroupGone(handle, reason)
    if (handle === activeQualificationClient) activeQualificationClient = undefined
    syncQualificationClientReceipt()
    syncQualificationHelpersReceipt()
  })()
  return await handle.termination
}

function assertPublicAuthorityAdmission(label) {
  assertLifecycleOpen(label)
  if (publicAuthorityProducer === undefined || publicAuthorityProducer.admissionOpen !== true) {
    throw new Error(`${label}: the G1 native producer admission is closed`)
  }
}

/**
 * The ONE scene-level native reservation for the fixed G1 authority producer.
 * It is registered before terminal.run and settled through this single-flight
 * path by both the handler and the Supervisor cleanup.
 */
async function settlePublicAuthorityProducer(reason) {
  const producer = publicAuthorityProducer
  if (producer === undefined) return
  producer.admissionOpen = false
  if (producer.settlementPromise !== undefined) return await producer.settlementPromise
  producer.settlementPromise = (async () => {
    try {
      await withProcessNativeOperation('public-authority-close', 'public-authority',
        () => producer.terminal.closeQuiet())
    } catch (error) {
      producer.closeError = boundedErrorText(error)
    }
    const sessionDeadline = Date.now() + 15_000
    for (;;) {
      const sessions = new Set(await openTuiSessions())
      if (!sessions.has(producer.sessionId)) break
      if (Date.now() >= sessionDeadline) throw new Error(`${reason}: the G1 native session ${producer.sessionId} is still open`)
      await sleep(50)
    }
    producer.nativeSessionTerminal = true
    if (producer.shellIdentity !== undefined) {
      const state = processIdentityState(producer.shellIdentity.identity)
      if (state === 'alive' || state === 'unknown') {
        throw new Error(`${reason}: the G1 native shell identity is ${state}`)
      }
      const pgid = producer.shellIdentity.identity.pgid
      if (Number.isInteger(pgid)) {
        const members = kernelGroupLiveMemberPids(processKernelReaders(), pgid, `${reason} G1 foreground group`)
        if (members.length > 0) throw new Error(`${reason}: the G1 foreground group still has live members: ${JSON.stringify(members)}`)
      }
      producer.foregroundGroupTerminal = true
    } else if (producer.nativeRunAttempted === true) {
      throw new Error(`${reason}: the G1 producer attempted a native run without a captured shell identity`)
    }
    producer.settled = true
  })()
  return await producer.settlementPromise
}

async function waitForPublicAuthoritySettlement(reason, timeoutMs = 45_000) {
  const settlement = publicAuthoritySettlement
  if (settlement === undefined) return undefined
  const timeout = new Promise(resolve => setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs))
  const result = await Promise.race([settlement.promise, timeout])
  if (result?.kind !== 'timeout') return result
  throw new Error(`${reason}: the G1 cleanup settlement did not complete within ${String(timeoutMs)}ms; the owner is unjoined`)

}

async function terminateAllProcessEntries(reason) {
  const problems = []
  const reclaim = async (handle, label) => {
    try {
      if (handle.crossHome?.dispatch === 'not-dispatched' && handle.child === undefined) return
      if (!handle.exited) await terminateOwnedEntry(handle, label)
      else await assertHostGroupGone(handle, label)
      if (handle.witnessKind === 'linux-zombie' && Number.isInteger(handle.witnessPid)) {
        const observation = readKernelProcess(handle.witnessPid)
        if (observation.kind === 'unknown') {
          throw new Error(`${label}: the zombie witness identity is unverifiable`)
        }
        if (observation.kind === 'alive' && observation.identity.state !== 'Z' && observation.identity.state !== 'X'
          && (handle.witnessBirth === undefined || serializeKernelIdentity(observation.identity) === handle.witnessBirth)) {
          throw new Error(`${label}: the zombie witness ${String(handle.witnessPid)} is still live`)
        }
      }
    } catch (error) {
      problems.push({ entryId: handle.entryId, kind: handle.kind ?? null, error: boundedErrorText(error) })
    }
  }
  for (const handle of [...qualificationClients].reverse()) {
    if (handle.kind !== 'qualification-client') continue
    await reclaim(handle, `${reason}: qualification Client`)
  }
  for (const handle of [...qualificationHelpers].reverse()) {
    await reclaim(handle, `${reason}: ${entryKindLabel(handle)}`)
  }
  return problems
}

/** The Darwin qualification-Client seat is an O_EXLOCK file inside the scope. */
async function assertClientSeatFree(installation, scopeId, reason) {
  if (process.platform === 'linux') {
    const free = await seatIsFree(`\0dsh-pi-tui-c-${scopeId.slice(0, 40)}`)
    if (!free) throw new Error(`${reason}: the qualification Client seat is still held`)
    return
  }
  if (process.platform === 'darwin') {
    // O_RDWR|O_EXLOCK|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC; Node omits O_EXLOCK from
    // fs.constants, so the Darwin ABI numbers are named explicitly. No O_CREAT.
    const flags = 2 | 32 | 4 | 256 | 16777216
    const path = join(installation.dshHome, 'run', 'dsh-pi-tui', scopeId, `seat-qualification-client-${scopeId}.lock`)
    const started = Date.now()
    for (;;) {
      try {
        closeSync(openSync(path, flags, 0o600))
        return
      } catch (error) {
        if (error?.code === 'ENOENT') return
        if (error?.code !== 'EAGAIN' && error?.code !== 'EWOULDBLOCK') throw error
        if (Date.now() - started > 15_000) throw new Error(`${reason}: the qualification Client seat is still held`)
        await sleep(50)
      }
    }
  }
  throw new Error(`${reason}: no qualification Client seat probe is implemented for ${process.platform}`)
}

/** A path that must not exist at all; an unreadable/foreign entry fails closed. */
function assertPathAbsent(path, reason) {
  try {
    lstatSync(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw new Error(`${reason}: the path presence is unprovable (${String(error?.code ?? 'unknown')})`)
  }
  throw new Error(`${reason}: the path exists but must be absent: ${path}`)
}

/** Whether the ONE kernel Host seat of this scope is held by a live claim. */
async function hostSeatHeld(seat, reason) {
  if (seat.kind === 'linux-abstract') return !(await seatIsFree(seat.name))
  if (seat.kind === 'darwin-file') {
    // O_RDWR|O_EXLOCK|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC, no O_CREAT.
    const flags = 2 | 32 | 4 | 256 | 16777216
    try {
      closeSync(openSync(seat.path, flags, 0o600))
      return false
    } catch (error) {
      if (error?.code === 'EAGAIN' || error?.code === 'EWOULDBLOCK') return true
      if (error?.code === 'ENOENT') return false
      throw new Error(`${reason}: the seat probe failed (${String(error?.code ?? 'unknown')})`)
    }
  }
  throw new Error(`${reason}: no Host seat descriptor is implemented for ${process.platform}`)
}

/**
 * Deterministically derive the ONE fixed alias discovery home of the
 * cross-home seat refusal. No alias filesystem effect happens here: the
 * qualification handle and its pending reservation exist in the existing
 * ledger before the first mkdir/symlink.
 */
function createCrossHomeReservation(clientDir, scratch, primary) {
  const home = join(clientDir, 'alias-home')
  const profilesDir = join(home, 'profiles')
  const profileLink = join(profilesDir, 'pi-tui')
  const canonicalProfile = realpathSync(scene.installation.profileDir)
  const scopeId = processScope.scopeId
  const scopeDir = join(home, 'run', 'dsh-pi-tui', scopeId)
  const primaryInstanceId = primary.ready?.localHost?.instanceId
  if (typeof primaryInstanceId !== 'string' || primaryInstanceId === '') {
    throw new Error('cross-home reservation: the primary Host has no published instance id')
  }
  return {
    home,
    profilesDir,
    profileLink,
    canonicalProfile,
    sameCanonicalProfile: canonicalProfile === realpathSync(scene.installation.profileDir),
    sameScope: scopeId === processScope.scopeId,
    distinctDiscoveryRoots: home !== scene.installation.dshHome,
    scopeId,
    scopeDir,
    registryPath: join(scopeDir, 'instance.json'),
    launchPath: join(scopeDir, 'launch.json'),
    hostLogPath: join(scopeDir, 'host.log'),
    seat: qualificationSeatDescriptor(scopeId, home),
    entry: realpathSync(scene.installFacts.entries.host),
    scratch,
    primary,
    primaryHostId: primary.hostId,
    primaryPid: primary.child?.pid,
    primaryBirth: primary.birth,
    primaryInstanceId,
    primaryRootFiberUid: primary.ready?.rootFiberUid ?? null,
    dispatch: 'pending',
    producerPid: undefined,
    producerStart: undefined,
    producerBirth: undefined,
    reservedAt: now(),
    settled: false,
    invalidReason: undefined,
    facts: undefined,
    observedCandidate: undefined,
  }
}

/**
 * Materialize the already-derived alias home/profile link and validate the
 * actual installed-profile scope is exactly the derived main scope. Any
 * failure leaves the existing pending reservation in place for abort.
 */
function setupCrossHomeReservation(reservation) {
  mkdirSync(reservation.home, { mode: 0o700 })
  chmodSync(reservation.home, 0o700)
  if (realpathSync(reservation.home) !== reservation.home) {
    throw new Error('cross-home reservation: the alias home is not canonical')
  }
  mkdirSync(reservation.profilesDir, { mode: 0o700 })
  chmodSync(reservation.profilesDir, 0o700)
  if (realpathSync(reservation.profilesDir) !== reservation.profilesDir) {
    throw new Error('cross-home reservation: the alias profiles directory is not canonical')
  }
  symlinkSync(reservation.canonicalProfile, reservation.profileLink)
  if (realpathSync(reservation.profileLink) !== reservation.canonicalProfile) {
    throw new Error('cross-home reservation: the alias profile link does not resolve to the installed profile')
  }
  const scope = inspectInstalledProfileScope({
    dshHome: reservation.home,
    profileDir: reservation.profileLink,
    packageRoot: scene.installFacts.packageRoot,
    dshVersion: processCandidate.targetDshVersion,
  })
  if (scope.scopeId !== reservation.scopeId || scope.scopeId !== processScope.scopeId) {
    throw new Error('cross-home reservation: the alias canonical profile did not produce the main Host scope')
  }
  if (scope.dshHome !== reservation.home || scope.dir !== reservation.scopeDir) {
    throw new Error('cross-home reservation: the alias scope resolved another discovery root')
  }
  for (const [label, path] of [['registry', reservation.registryPath],
    ['launch', reservation.launchPath], ['host log', reservation.hostLogPath]]) {
    assertPathAbsent(path, `cross-home reservation: the alias ${label}`)
  }
  reservation.dispatch = 'ready'
}

/** The Worker-safe projection of one fixed cross-home reservation. */
function publicCrossHomeFacts(handle) {
  const reservation = handle.crossHome
  if (reservation === undefined) return undefined
  return {
    mode: CROSS_HOME_MODE,
    aliasHome: reservation.home,
    aliasScopeDir: reservation.scopeDir,
    aliasSeat: reservation.seat,
    scopeId: reservation.scopeId,
    sameCanonicalProfile: reservation.sameCanonicalProfile,
    sameScope: reservation.sameScope,
    distinctDiscoveryRoots: reservation.distinctDiscoveryRoots,
    dispatch: reservation.dispatch,
    settled: reservation.settled === true,
    ...(reservation.invalidReason === undefined ? {} : { invalidReason: reservation.invalidReason }),
    ...(reservation.facts === undefined ? {} : reservation.facts),
  }
}

/**
 * Read the alias Host log strictly. A live append may end in a partial line;
 * that is not yet a terminal conflict. A malformed COMPLETE line or a record
 * other than the ONE seat conflict is a real failure.
 */
function readCrossHomeHostLog(reservation, reason) {
  let stats
  try {
    stats = lstatSync(reservation.hostLogPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'absent', records: [] }
    throw new Error(`${reason}: the alias Host log presence is unprovable (${String(error?.code ?? 'unknown')})`)
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${reason}: the alias Host log is not a regular file`)
  }
  if ((stats.mode & 0o077) !== 0) {
    throw new Error(`${reason}: the alias Host log is not private (mode 0600)`)
  }
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
    throw new Error(`${reason}: the alias Host log is not owned by this user`)
  }
  const text = readFileSync(reservation.hostLogPath, 'utf8')
  if (!text.endsWith('\n')) return { kind: 'incomplete', records: [] }
  const records = []
  for (const line of text.slice(0, -1).split('\n')) {
    if (line.trim() === '') continue
    try {
      records.push(JSON.parse(line))
    } catch {
      throw new Error(`${reason}: the alias Host log contains an invalid complete JSONL line`)
    }
  }
  return { kind: 'records', records }
}

function validateCrossHomeConflict(reservation, records, reason) {
  const conflicts = records.filter(record => record?.m4a0 === 'host-seat-conflict')
  // The Host entry legitimately emits its pre-seat environment record first;
  // the alias candidate may NEVER boot a profile, reach Ready or report a
  // startup/cleanup failure.
  const forbidden = records.find(record => record?.m4a0 === 'ready'
    || record?.m4a0 === 'failure'
    || record?.m4a0 === 'cleanup-failure'
    || record?.m4a0 === 'profile-booted')
  if (forbidden !== undefined) {
    throw new Error(`${reason}: the alias Host log carries a forbidden record ${JSON.stringify(forbidden.m4a0)}`)
  }
  if (conflicts.length > 1) throw new Error(`${reason}: the alias Host log carries ${String(conflicts.length)} seat conflicts`)
  if (conflicts.length === 0) return null
  const conflict = conflicts[0]
  if (conflict.m4a0 !== 'host-seat-conflict'
    || conflict.processRole !== 'host'
    || conflict.error !== 'HOST_ALREADY_OWNED'
    || conflict.scopeId !== reservation.scopeId
    || !Number.isInteger(conflict.pid)
    || conflict.pid <= 0) {
    throw new Error(`${reason}: the alias Host conflict record is not the expected product conflict`)
  }
  return { pid: conflict.pid, scopeId: conflict.scopeId, error: conflict.error }
}

/** The comparable kernel start instant of one live process. */
function processStartFacts(identity) {
  if (identity?.platform === 'linux') return { platform: 'linux', ticks: String(identity.startTicks) }
  if (identity?.platform === 'darwin') {
    return { platform: 'darwin', sec: String(identity.startSec), usec: String(identity.startUsec) }
  }
  return undefined
}

/** Positive proof that `identity` started strictly before the producer. */
function startedBeforeReservation(identity, reservation) {
  const baseline = reservation.producerStart
  if (baseline === undefined) return false
  const current = processStartFacts(identity)
  if (current === undefined || current.platform !== baseline.platform) return false
  if (current.platform === 'linux') return BigInt(current.ticks) < BigInt(baseline.ticks)
  const currentMicros = BigInt(current.sec) * 1_000_000n + BigInt(current.usec)
  const baselineMicros = BigInt(baseline.sec) * 1_000_000n + BigInt(baseline.usec)
  return currentMicros < baselineMicros
}

/** Read the live start instant of one PID; gone/unknown is never absence. */
function readProcessStartFacts(pid) {
  let observation
  try {
    observation = readKernelProcess(pid)
  } catch {
    return { kind: 'unknown', code: 'READ_FAILED' }
  }
  if (observation.kind === 'gone') return { kind: 'gone' }
  if (observation.kind === 'unknown') return { kind: 'unknown', code: observation.code }
  return { kind: 'alive', identity: observation.identity, start: processStartFacts(observation.identity) }
}

/**
 * A private alias directory that must be uid-owned 0700 and canonical; a
 * symlink, foreign owner or other mode is a real failure, never absence.
 */
function assertCrossHomeAliasDirectory(reservation, reason, required) {
  let stats
  try {
    stats = lstatSync(reservation.scopeDir)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (required) throw new Error(`${reason}: the alias scope directory is absent`)
      return false
    }
    throw new Error(`${reason}: the alias scope directory presence is unprovable (${String(error?.code ?? 'unknown')})`)
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${reason}: the alias scope directory is not a real directory`)
  }
  if (realpathSync(reservation.scopeDir) !== reservation.scopeDir) {
    throw new Error(`${reason}: the alias scope directory is not canonical`)
  }
  if ((stats.mode & 0o777) !== 0o700) {
    throw new Error(`${reason}: the alias scope directory is not 0700`)
  }
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
    throw new Error(`${reason}: the alias scope directory is not owned by this user`)
  }
  return true
}

/**
 * Enumerate and fully capture any live detached alias Host candidate through
 * the EXISTING public observation seam. Ownership is proven from the alias
 * reservation: installed canonical Host entry, this UID, detached group leader,
 * the alias DSH_HOME, profile, anchor and the producer's scratch. A same-entry
 * process with a foreign home is a positively different process; a same-home
 * process with a wrong profile/anchor/group/scratch is an error, not absence.
 */
function scanCrossHomeCandidates(reservation, reason) {
  const observation = requirePublicObservation(reason)
  const all = observation.allPids()
  if (all.kind !== 'ok') {
    throw new Error(`${reason}: the alias scan cannot enumerate processes (${String(all.code ?? 'unknown')})`)
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  const found = []
  const unknown = []
  const recordUnknown = (pid, code) => {
    const start = readProcessStartFacts(pid)
    if (start.kind === 'gone') return
    if (start.kind === 'unknown') {
      unknown.push({ pid, code: start.code ?? 'START_UNKNOWN' })
      return
    }
    // Only a positively known earlier start can exclude this PID; there is no
    // parent/name/ledger heuristic.
    if (startedBeforeReservation(start.identity, reservation)) return
    unknown.push({ pid, code })
  }
  for (const pid of all.pids) {
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue
    const basic = observation.basic(pid)
    if (basic.kind === 'gone') continue
    if (basic.kind !== 'ok') {
      recordUnknown(pid, basic.code ?? 'BASIC_UNKNOWN')
      continue
    }
    if (uid !== undefined && basic.uid !== uid) continue
    if (basic.pgid !== pid) continue
    const argv = observation.argvEntry(pid)
    if (argv.kind === 'gone') continue
    if (argv.kind !== 'ok') {
      recordUnknown(pid, argv.code ?? 'ARGV_UNKNOWN')
      continue
    }
    if (argv.entry !== reservation.entry) continue
    const captured = observation.capture(pid, {
      entry: reservation.entry,
      home: reservation.home,
      profile: 'pi-tui',
      anchor: scene.installation.anchor,
      uid,
      requireEnv: true,
      groupLeader: true,
    })
    if (captured.kind === 'captured') {
      const scratch = captured.observation?.envMap?.get('SPLIT_PROCESS_SCRATCH')
      if (scratch !== reservation.scratch) {
        throw new Error(`${reason}: the alias Host candidate PID ${String(pid)} does not carry the registered Client scratch`)
      }
      found.push({ ...captured.process, scratch })
      continue
    }
    if (captured.kind === 'gone') continue
    if (captured.kind === 'unknown') {
      recordUnknown(pid, captured.code ?? 'CAPTURE_UNKNOWN')
      continue
    }
    const foreign = captured.reason === 'dsh-home-mismatch'
      || captured.reason === 'uid-mismatch'
      || captured.reason === 'canonical-entry-mismatch'
    if (foreign) continue
    throw new Error(`${reason}: same-entry process PID ${String(pid)} is not the alias reservation (${String(captured.reason)})`)
  }
  return { found, unknown }
}

/**
 * Prove the exact primary Host still owns its published identity, registry and
 * kernel seat. The caller supplies the captured handle, never "whichever
 * activeHost happens to exist".
 */
async function assertCrossHomePrimaryBusy(primary, reason, expected = {}) {
  if (primary === undefined || primary.exited) throw new Error(`${reason}: the primary Host is not live`)
  const pid = primary.child?.pid
  const birth = primary.birth
  if (!Number.isInteger(pid) || pid <= 0 || typeof birth !== 'string') {
    throw new Error(`${reason}: the primary Host has no complete identity`)
  }
  if (expected.primaryHostId !== undefined && expected.primaryHostId !== primary.hostId) {
    throw new Error(`${reason}: primary Host id changed`)
  }
  if (expected.primaryPid !== undefined && expected.primaryPid !== pid) {
    throw new Error(`${reason}: primary Host PID changed`)
  }
  if (expected.primaryBirth !== undefined && expected.primaryBirth !== birth) {
    throw new Error(`${reason}: primary Host birth changed`)
  }
  const observation = readKernelProcess(pid)
  if (observation.kind !== 'alive'
    || classifyKernelLiveness(observation).state !== 'alive'
    || serializeKernelIdentity(observation.identity) !== birth) {
    throw new Error(`${reason}: the primary Host is not the same live kernel process`)
  }
  const instanceId = primary.ready?.localHost?.instanceId
  if (typeof instanceId !== 'string' || instanceId === '') {
    throw new Error(`${reason}: the primary Host has no published instance id`)
  }
  if (expected.primaryInstanceId !== undefined && expected.primaryInstanceId !== instanceId) {
    throw new Error(`${reason}: primary Host instance id changed`)
  }
  const registry = readJsonFile(join(processScope.dir, 'instance.json'))
  if (registry.hostPid !== pid || registry.instanceId !== instanceId) {
    throw new Error(`${reason}: the primary registry no longer names the live Host`)
  }
  const seat = hostSeatDescriptor(processScope.scopeId)
  if (!(await hostSeatHeld(seat, reason))) {
    throw new Error(`${reason}: the primary Host seat is not held by the live Host`)
  }
  return {
    primaryPid: pid,
    primaryInstanceId: instanceId,
    primaryRootFiberUid: primary.ready?.rootFiberUid ?? null,
    primarySeatBusy: true,
  }
}

/**
 * Prove one exact conflict PID (and its detached group) terminal. The log PID
 * is only a read-only locator. A captured same-birth process may be waited for;
 * every other live/unproven identity is UNKNOWN, never inferred dead.
 */
function proveCrossHomeCandidateTerminal(reservation, conflict, observed, reason, { waitAlive }) {
  if (observed !== undefined) {
    if (observed.pid !== conflict.pid) {
      throw new Error(`${reason}: the captured candidate PID ${String(observed.pid)} is not the conflict PID ${String(conflict.pid)}`)
    }
    if (typeof observed.birth !== 'string' || !Number.isInteger(observed.pgid) || !Number.isInteger(observed.sid)) {
      throw new Error(`${reason}: the captured alias candidate has no complete detached identity`)
    }
  }
  const observation = readKernelProcess(conflict.pid)
  if (observation.kind === 'unknown') {
    throw new Error(`${reason}: the conflict PID ${String(conflict.pid)} identity is unverifiable`)
  }
  let kernelTerminal = false
  let reused = false
  if (observation.kind === 'gone') {
    kernelTerminal = true
  } else {
    const liveness = classifyKernelLiveness(observation)
    if (liveness.state === 'unknown') {
      throw new Error(`${reason}: the conflict PID ${String(conflict.pid)} liveness is unverifiable`)
    }
    if (liveness.state === 'gone') {
      kernelTerminal = true
    } else {
      const identity = serializeKernelIdentity(observation.identity)
      if (observed !== undefined && identity !== observed.birth) {
        // Positive birth mismatch: the captured identity is gone, but only an
        // independently terminal detached group can prove its descendants ended.
        reused = true
      } else if (observed !== undefined && identity === observed.birth) {
        if (waitAlive) return { state: 'alive', pid: conflict.pid }
        throw new Error(`${reason}: the captured alias candidate is still the live conflict PID`)
      } else {
        throw new Error(`${reason}: the conflict PID ${String(conflict.pid)} is alive without a captured matching birth`)
      }
    }
  }
  const members = kernelGroupLiveMemberPids(processKernelReaders(), conflict.pid, reason)
  if (members.length > 0) {
    if (waitAlive && observed !== undefined) return { state: 'group-live', pid: conflict.pid, members }
    throw new Error(`${reason}: the conflict process group still has live members: ${JSON.stringify(members)}`)
  }
  return {
    state: 'terminal',
    pid: conflict.pid,
    birth: observed?.birth ?? null,
    kernelTerminal,
    reused,
  }
}

/** The producer must be joined, or positively never dispatched (pending row). */
async function assertCrossHomeProducerJoined(handle, reservation, reason) {
  if (reservation.dispatch === 'not-dispatched' && handle.child === undefined) return false
  if (handle.exited !== true) throw new Error(`${reason}: the cross-home Client producer is still live`)
  await assertHostGroupGone(handle, `${reason}: cross-home Client`)
  return true
}

async function settleCrossHomeReservationInner(handle, reason, allowNoSpawn) {
  const reservation = handle.crossHome
  const producerJoined = await assertCrossHomeProducerJoined(handle, reservation, reason)
  if (!producerJoined && allowNoSpawn) {
    // Positively never dispatched: no ChildProcess and no producer ever ran.
    // No live alias Host can be attributed to this reservation, so unreadable
    // unrelated system processes are not possible candidates. A real captured
    // alias entry or any alias material still fails closed.
    const scan = scanCrossHomeCandidates(reservation, reason)
    if (scan.found.length > 0) {
      throw new Error(`${reason}: a live alias candidate exists for a never-dispatched reservation`)
    }
    if (reservation.observedCandidate !== undefined) {
      throw new Error(`${reason}: a never-dispatched reservation has an observed candidate`)
    }
    const log = readCrossHomeHostLog(reservation, reason)
    if (log.kind !== 'absent') {
      throw new Error(`${reason}: a never-dispatched reservation has an alias Host log`)
    }
    assertCrossHomeAliasDirectory(reservation, reason, false)
    assertPathAbsent(reservation.registryPath, `${reason}: the alias registry`)
    assertPathAbsent(reservation.launchPath, `${reason}: the alias launch`)
    await assertClientSeatFree({ dshHome: reservation.home }, reservation.scopeId, `${reason}: alias`)
    const primary = await assertCrossHomePrimaryBusy(reservation.primary, reason, reservation)
    return {
      terminal: 'no-spawn',
      conflict: null,
      hostLogPresent: false,
      candidate: null,
      candidateTerminal: null,
      scratchProvenance: null,
      aliasHome: reservation.home,
      aliasScopeDir: reservation.scopeDir,
      aliasSeat: reservation.seat,
      scopeId: reservation.scopeId,
      aliasRegistryAbsent: true,
      aliasLaunchAbsent: true,
      aliasSeatFree: true,
      ...primary,
    }
  }
  const producerReady = producerJoined
  const deadline = Date.now() + CROSS_HOME_SETTLEMENT_TIMEOUT_MS
  let seenHostLog = false
  let conflict = null
  for (;;) {
    const scan = scanCrossHomeCandidates(reservation, reason)
    if (scan.unknown.length > 0) {
      throw new Error(`${reason}: the alias candidate identity is unverifiable: ${JSON.stringify(scan.unknown)}`)
    }
    if (scan.found.length > 1) {
      throw new Error(`${reason}: ${String(scan.found.length)} live alias Host candidates were observed`)
    }
    const live = scan.found[0]
    if (live !== undefined) {
      if (reservation.observedCandidate === undefined) {
        reservation.observedCandidate = {
          pid: live.pid,
          birth: live.birth,
          pgid: live.pgid,
          sid: live.sid,
          scratch: live.scratch,
        }
        appendNote('cross-home-candidate-observed', {
          entryId: handle.entryId,
          pid: live.pid,
          birth: live.birth,
          pgid: live.pgid,
          sid: live.sid,
        })
      } else if (reservation.observedCandidate.pid !== live.pid
        || reservation.observedCandidate.birth !== live.birth
        || reservation.observedCandidate.pgid !== live.pgid
        || reservation.observedCandidate.sid !== live.sid) {
        throw new Error(`${reason}: the alias Host candidate identity changed during settlement`)
      }
      if (conflict !== null && conflict.pid !== live.pid) {
        throw new Error(`${reason}: the observed candidate PID ${String(live.pid)} is not the conflict PID ${String(conflict.pid)}`)
      }
    }
    const log = readCrossHomeHostLog(reservation, reason)
    if (seenHostLog && log.kind === 'absent') {
      throw new Error(`${reason}: the previously observed alias Host log disappeared`)
    }
    if (log.kind !== 'absent') seenHostLog = true
    if (log.kind === 'records') {
      const current = validateCrossHomeConflict(reservation, log.records, reason)
      if (current !== null) {
        if (conflict !== null
          && (current.pid !== conflict.pid || current.scopeId !== conflict.scopeId || current.error !== conflict.error)) {
          throw new Error(`${reason}: the alias Host conflict changed during settlement`)
        }
        conflict = current
      }
    }
    if (conflict !== null) {
      const proof = proveCrossHomeCandidateTerminal(reservation, conflict, reservation.observedCandidate, reason,
        { waitAlive: true })
      if (proof.state === 'terminal') break
    } else if (allowNoSpawn && producerReady && !seenHostLog
      && reservation.observedCandidate === undefined && scan.found.length === 0) {
      break
    }
    if (Date.now() >= deadline) {
      throw new Error(`${reason}: the alias Host terminal is not proven within ${String(CROSS_HOME_SETTLEMENT_TIMEOUT_MS)}ms (log=${String(seenHostLog)}, conflict=${String(conflict !== null)}, observed=${String(reservation.observedCandidate !== undefined)})`)
    }
    await sleep(100)
  }

  const finalScan = scanCrossHomeCandidates(reservation, reason)
  if (finalScan.unknown.length > 0 || finalScan.found.length > 0) {
    throw new Error(`${reason}: the alias scan is not terminal (${JSON.stringify(finalScan)})`)
  }
  assertCrossHomeAliasDirectory(reservation, reason, seenHostLog)
  const finalLog = readCrossHomeHostLog(reservation, reason)
  if (finalLog.kind === 'absent') {
    if (seenHostLog) throw new Error(`${reason}: the alias Host log disappeared during settlement`)
    if (!allowNoSpawn) throw new Error(`${reason}: the alias Host log has no complete product conflict`)
    if (reservation.observedCandidate !== undefined) {
      throw new Error(`${reason}: a previously observed alias candidate cannot be the no-spawn branch`)
    }
  } else if (finalLog.kind === 'records') {
    const finalConflict = validateCrossHomeConflict(reservation, finalLog.records, reason)
    if (finalConflict === null || conflict === null) {
      throw new Error(`${reason}: the alias Host log has no complete product conflict`)
    }
    if (finalConflict.pid !== conflict.pid || finalConflict.scopeId !== conflict.scopeId
      || finalConflict.error !== conflict.error) {
      throw new Error(`${reason}: the final alias Host conflict is not the accepted one`)
    }
    conflict = finalConflict
  } else {
    throw new Error(`${reason}: the alias Host log still has an incomplete trailing record`)
  }
  assertPathAbsent(reservation.registryPath, `${reason}: the alias registry`)
  assertPathAbsent(reservation.launchPath, `${reason}: the alias launch`)
  let candidateTerminal = null
  let scratchProvenance = null
  if (conflict !== null) {
    const proof = proveCrossHomeCandidateTerminal(reservation, conflict, reservation.observedCandidate, reason,
      { waitAlive: false })
    if (proof.state !== 'terminal') {
      throw new Error(`${reason}: the alias candidate terminal proof did not settle`)
    }
    candidateTerminal = reservation.observedCandidate === undefined ? null : true
    if (reservation.observedCandidate !== undefined) scratchProvenance = true
  }
  await assertClientSeatFree({ dshHome: reservation.home }, reservation.scopeId, `${reason}: alias`)
  const primary = await assertCrossHomePrimaryBusy(reservation.primary, reason, reservation)
  const facts = {
    terminal: conflict === null ? 'no-spawn' : 'seat-conflict',
    conflict,
    hostLogPresent: seenHostLog,
    candidate: reservation.observedCandidate ?? null,
    candidateTerminal,
    scratchProvenance,
    aliasHome: reservation.home,
    aliasScopeDir: reservation.scopeDir,
    aliasSeat: reservation.seat,
    scopeId: reservation.scopeId,
    aliasRegistryAbsent: true,
    aliasLaunchAbsent: true,
    aliasSeatFree: true,
    ...primary,
  }
  return facts
}

/**
 * The sole initial terminal owner for one fixed reservation. A successful
 * proof is stored once; an invalidated reservation is sticky and cannot be
 * re-admitted by cleanup or a later observation.
 */
async function settleCrossHomeReservation(handle, reason, { allowNoSpawn = false } = {}) {
  const reservation = handle.crossHome
  if (reservation === undefined) return undefined
  if (reservation.invalidReason !== undefined) {
    throw new Error(`${reason}: the cross-home reservation is invalid (${reservation.invalidReason})`)
  }
  if (reservation.settled === true) return reservation.facts
  try {
    const facts = await settleCrossHomeReservationInner(handle, reason, allowNoSpawn)
    reservation.settled = true
    reservation.facts = facts
    appendNote('cross-home-seat-settled', { entryId: handle.entryId, ...facts })
    syncQualificationClientReceipt()
    return facts
  } catch (error) {
    reservation.settled = false
    reservation.invalidReason ??= boundedErrorText(error)
    throw error
  }
}

async function settleCrossHomeObligations(reason, options = { allowNoSpawn: true }) {
  for (const handle of qualificationClients) {
    if (handle.crossHome === undefined) continue
    await settleCrossHomeReservation(handle, reason, options)
  }
}

/**
 * Re-verify one accepted reservation against the same log branch and exact
 * conflict PID/group. Before release the captured exact primary must still be
 * busy; after legitimate release it must not be required. Any fresh failure
 * invalidates the reservation permanently.
 */
async function assertCrossHomeFreshTerminal(handle, reason, { requirePrimaryBusy }) {
  const reservation = handle.crossHome
  if (reservation === undefined) return
  try {
    if (reservation.invalidReason !== undefined) {
      throw new Error(`the cross-home reservation is invalid (${reservation.invalidReason})`)
    }
    if (reservation.settled !== true || reservation.facts === undefined) {
      throw new Error(`the cross-home reservation ${String(handle.label)} is not settled`)
    }
    const facts = reservation.facts
    assertPathAbsent(reservation.registryPath, `${reason}: the alias registry`)
    assertPathAbsent(reservation.launchPath, `${reason}: the alias launch`)
    const log = readCrossHomeHostLog(reservation, reason)
    if (facts.terminal === 'no-spawn') {
      if (log.kind !== 'absent') throw new Error(`${reason}: the settled no-spawn alias Host log reappeared`)
      if (reservation.observedCandidate !== undefined) throw new Error(`${reason}: a settled no-spawn candidate appeared`)
    } else {
      if (log.kind !== 'records') throw new Error(`${reason}: the settled alias Host log is absent or incomplete`)
      const conflict = validateCrossHomeConflict(reservation, log.records, reason)
      if (conflict === null || facts.conflict === null
        || conflict.pid !== facts.conflict.pid
        || conflict.scopeId !== facts.conflict.scopeId
        || conflict.error !== facts.conflict.error) {
        throw new Error(`${reason}: the settled alias conflict is not the accepted one`)
      }
      const proof = proveCrossHomeCandidateTerminal(reservation, conflict, reservation.observedCandidate, reason,
        { waitAlive: false })
      if (proof.state !== 'terminal') throw new Error(`${reason}: the exact alias candidate is not terminal`)
    }
    assertCrossHomeAliasDirectory(reservation, reason, facts.terminal === 'seat-conflict')
    const scan = scanCrossHomeCandidates(reservation, reason)
    const neverDispatched = reservation.dispatch === 'not-dispatched' && handle.child === undefined
    if (scan.found.length > 0 || (scan.unknown.length > 0 && !neverDispatched)) {
      throw new Error(`${reason}: a late alias candidate is not terminal (${JSON.stringify(scan)})`)
    }
    await assertClientSeatFree({ dshHome: reservation.home }, reservation.scopeId, `${reason}: alias`)
    if (requirePrimaryBusy) {
      await assertCrossHomePrimaryBusy(reservation.primary, reason, reservation)
    }
  } catch (error) {
    reservation.settled = false
    reservation.invalidReason ??= boundedErrorText(error)
    throw error
  }
}

/** Pre-release admission for the exact primary captured by the reservation. */
async function assertCrossHomePreRelease(primary, reason) {
  for (const handle of qualificationClients) {
    if (handle.crossHome === undefined) continue
    if (handle.crossHome.primary !== primary) continue
    // An already-exited Host has no release effect left to admit; the fresh
    // post-release predicate still runs, without re-requiring a dead seat.
    await assertCrossHomeFreshTerminal(handle, reason, { requirePrimaryBusy: !primary.exited })
  }
}

/** Post-release closure; primary busy is intentionally not required here. */
async function assertCrossHomePostRelease(reason) {
  for (const handle of qualificationClients) {
    if (handle.crossHome === undefined) continue
    await assertCrossHomeFreshTerminal(handle, reason, { requirePrimaryBusy: false })
  }
}

/** Await ONE official qualification record; a failure record fails immediately. */
async function waitForQualificationRecord(handle, predicate, label, timeoutMs) {
  const started = Date.now()
  for (;;) {
    const record = handle.records.find(predicate)
    if (record !== undefined) return record
    const failure = handle.records.find(value => value?.m4a0 === 'failure' || value?.m4a0 === 'control-failure' || value?.m4a0 === 'control-error')
    if (failure !== undefined) {
      throw new Error(`${label}: the qualification Client reported ${String(failure.m4a0)} (code=${String(failure.code ?? 'none')}, phase=${String(failure.phase ?? 'none')})`)
    }
    if (handle.spawnError !== undefined) throw new Error(`${label}: qualification Client spawn failed (${boundedError(handle.spawnError)})`)
    if (handle.exited) throw new Error(`${label}: qualification Client exited before the record`)
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: timed out after ${String(timeoutMs)}ms`)
    await sleep(20)
  }
}

// ── process Scene: immutable input, native Client ownership, closing fence ──
// The Supervisor is the ONLY owner of a process Scene's native tui-test handle.
// A Worker receives typed facts and bounded operations; it never runs a native
// terminal call, so a Worker SIGKILL can never strand a PTY session in a dead
// process.

function requireProcessScene(label) {
  if (scene?.kind !== 'process' || scene.installation === undefined) {
    throw new Error(`${label}: no process scene`)
  }
  return scene
}

/** Re-read the frozen installed package and refuse a payload/build change. */
function assertProcessInstalledFacts(label) {
  requireProcessScene(label)
  if (processCandidate === undefined) throw new Error(`${label}: the process candidate is not recorded`)
  const facts = installedPackageFacts(
    scene.installation.profilePackage,
    processCandidate.manifest?.version,
    processCandidate.targetDshVersion,
    label,
  )
  if (facts.payloadHash !== scene.installFacts.payloadHash || facts.buildId !== scene.installFacts.buildId) {
    throw codedInputError('INPUT_CANDIDATE_CHANGED', `${label}: the installed package payload changed after its installation`)
  }
  if (processScope === undefined || facts.buildId !== processScope.buildId) {
    throw codedInputError('INPUT_CANDIDATE_CHANGED', `${label}: the installed build identity changed after its installation`)
  }
  return facts
}

/** One Client's real OS ownership facts, captured from the kernel. */
function captureProcessClientIdentity(pid, label, { expectedEntry, scratch }) {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the official record carries no real business PID`)
  }
  const snapshot = nativeProcessSnapshot(pid)
  if (snapshot === null) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: business PID ${String(pid)} has no readable kernel identity`)
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid !== undefined && snapshot.uid !== uid) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: business PID ${String(pid)} is not owned by this user`)
  }
  const entry = realpathSync(expectedEntry)
  if (!snapshot.command.includes(entry)) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: business PID ${String(pid)} does not run the installed Client entry`)
  }
  if (processEnvironmentValue(pid, 'SPLIT_PROCESS_SCRATCH') !== scratch) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: business PID ${String(pid)} does not carry this Client's scratch`)
  }
  if (processEnvironmentValue(pid, 'DSH_HOME') !== scene.installation.dshHome) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: business PID ${String(pid)} does not carry this Scene's DSH home`)
  }
  const observation = readKernelProcess(pid)
  if (observation.kind !== 'alive') {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: business PID ${String(pid)} disappeared while its identity was captured`)
  }
  if (serializeKernelIdentity(observation.identity) !== snapshot.birth) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: business PID ${String(pid)} changed between its ownership snapshot and its kernel identity`)
  }
  return { identity: observation.identity, uid: snapshot.uid, command: snapshot.command, birth: snapshot.birth }
}

function publicProcessClientFacts(handle) {
  return {
    kind: 'process',
    clientId: handle.clientId,
    label: handle.label,
    sessionId: handle.sessionId,
    hostId: handle.hostId,
    generation: handle.generation,
    cwd: handle.cwd,
    home: handle.home,
    scratch: handle.scratch,
    recordFile: handle.recordFile,
    expectedEntry: handle.expectedEntry,
    hmr: handle.hmr ?? null,
    dropPromptAck: handle.dropPromptAck === true,
    terminal: handle.terminalMode ?? null,
    startupStop: handle.startupStop ?? null,
    expectedFailure: handle.expectedFailure ?? null,
    privateRpcProof: handle.privateRpcProof === true,
    readAuthorityProof: handle.readAuthorityProof === true,
    holdSerialize: handle.holdSerialize === true,
    serializeBarrierPath: handle.serializeBarrierPath ?? null,
    invalidWorkspacePath: handle.invalidWorkspacePath === true,
    workspaceIntentPath: handle.workspaceIntentPath ?? null,
    herdr: handle.herdr == null ? null : {
      paneId: handle.herdr.paneId,
      binPath: handle.herdr.binPath,
      socketPath: handle.herdr.socketPath,
      logPath: handle.herdr.logPath,
    },
    catalogLogPath: handle.catalogLogPath ?? null,
    businessKillSent: handle.businessKillSent === true,
    businessHangupSent: handle.businessHangupSent === true,
    replacementRefusalFacts: handle.replacementRefusalFacts ?? null,
    readAuthorityNonce: handle.readAuthorityNonce ?? null,
    readAuthorityOp: handle.readAuthorityOp ?? null,
    ownerPid: handle.owner?.pid ?? null,
    ownerBirth: handle.owner?.birth ?? null,
    ownerExit: handle.owner?.exit ?? null,
    ptyOwnerFacts: handle.ptyOwnerFacts ?? null,
    verifiedTerminal: handle.verifiedTerminal ?? null,
    shellPid: handle.shellPid,
    shellBirth: handle.shellIdentity?.birth,
    businessPids: handle.businessPids,
    businessIdentities: handle.businessIdentities.map(value => ({
      pid: value.identity.pid,
      birth: value.birth,
      uid: value.uid,
    })),
    readyHost: handle.readyHost,
    reservedAt: handle.reservedAt,
    openedAt: handle.openedAt,
    readyAt: handle.readyAt,
    exited: handle.exited,
    exitCode: handle.exitResult?.code ?? null,
    exitSignal: handle.exitResult?.signal ?? null,
    closedAt: handle.closedAt,
  }
}

function syncProcessClientsReceipt(update = {}) {
  writeReceipt({
    ...update,
    processClients: processClients.map(publicProcessClientFacts),
    processNativeOperations: nativeOperationsInFlight(),
  })
}

function processClientById(clientId, label) {
  const handle = processClients.find(client => client.clientId === clientId)
  if (handle === undefined) throw new Error(`${label}: unknown clientId ${String(clientId)}`)
  return handle
}

/**
 * Register the ONE native operation synchronously, BEFORE its first await.
 * The closing fence waits on this fact; it never deletes a root a live native
 * operation still owns.
 */
function nativeOperationsInFlight() {
  return [...processNativeOperations.values()]
}

async function withProcessNativeOperation(description, clientId, body) {
  const isPublic = description.startsWith('public-')
  if (!isPublic && processNativeOperations.size > 0) {
    const other = nativeOperationsInFlight()[0]
    throw new Error(`NATIVE_OPERATION_IN_FLIGHT: ${description} cannot start while ${other.description} is unsettled`)
  }
  if (isPublic && processNativeOperations.size > 0
    && nativeOperationsInFlight().some(operation => operation.description.startsWith('public-') !== true)) {
    const other = nativeOperationsInFlight().find(operation => operation.description.startsWith('public-') !== true)
    throw new Error(`NATIVE_OPERATION_IN_FLIGHT: ${description} cannot start while ${other.description} is unsettled`)
  }
  const operation = {
    id: `${description}:${String(clientId)}:${String(++processNativeOperationSequence)}`,
    description,
    clientId,
    startedAt: now(),
  }
  processNativeOperations.set(operation.id, operation)
  writeReceipt({ processNativeOperations: nativeOperationsInFlight() })
  try {
    return await body()
  } finally {
    processNativeOperations.delete(operation.id)
    writeReceipt({ processNativeOperations: nativeOperationsInFlight() })
  }
}

/** Await the real settlement of the in-flight native operation, bounded. */
async function settlePendingProcessNativeOperation(reason) {
  if (processNativeOperations.size === 0) return
  const pending = nativeOperationsInFlight()
  appendNote('process-native-operation-pending', { operations: pending })
  writeReceipt({})
  const started = Date.now()
  while (processNativeOperations.size > 0 && Date.now() - started < 120_000) await sleep(50)
  if (processNativeOperations.size > 0) {
    const descriptions = nativeOperationsInFlight().map(operation => operation.description).join(', ')
    throw new Error(`${reason}: native operations did not settle within 120000ms (${descriptions}); the Scene is NOT_QUIESCED`)
  }
}

/**
 * Read the official Client ledger while the Client is still producing it. A
 * torn tail is not durable yet; a malformed COMPLETE line still fails.
 */
async function waitForProcessClientRecord(handle, predicate, label, timeoutMs) {
  const started = Date.now()
  for (;;) {
    const records = readOfficialClientRecords(handle.recordFile, label, { allowIncompleteTail: true })
    const record = records.find(predicate)
    if (record !== undefined) return record
    const failure = records.find(value => value?.m4a0 === 'failure' || value?.m4a0 === 'control-failure')
    if (failure !== undefined) {
      throw new Error(`${label}: the Client reported ${String(failure.m4a0)} (code=${String(failure.code ?? 'none')}, phase=${String(failure.phase ?? 'none')})`)
    }
    if (handle.exited) throw new Error(`${label}: the Client exited before the record`)
    if (lifecycleClosed) throw new Error(`${label}: the Supervisor lifecycle closed while the record was awaited`)
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: timed out after ${String(timeoutMs)}ms`)
    await sleep(25)
  }
}

/** The exact installed Host identity facts a Client ready record must match. */
function assertProcessHostRecord(handle, record, label) {
  const host = record.host
  if (host === undefined || host === null) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the record carries no authenticated Host facts`)
  }
  if (host.scopeId !== processScope.scopeId) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the record names another Host scope`)
  }
  if (host.buildId !== handle.expectedBuildId) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the record names Host build ${String(host.buildId)}, not the installed ${String(handle.expectedBuildId)}`)
  }
  if (!Number.isInteger(host.hostPid) || host.hostPid <= 0) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the record carries no real Host PID`)
  }
  return host
}

function assertHostIdentityMatchesKernel(hostFacts, hostPid, label) {
  if (hostFacts.hostPid !== hostPid) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the authenticated Host PID ${String(hostFacts.hostPid)} is not the Scene's Host ${String(hostPid)}`)
  }
  const expected = readHostStarttime(hostPid)
  if (expected === undefined) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the Scene Host has no readable kernel birth`)
  }
  if (hostFacts.schema === 1 && hostFacts.hostStarttime !== expected) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the authenticated Host birth is not the live kernel birth`)
  }
  if (hostFacts.schema === 2) {
    const observation = readKernelProcess(hostPid)
    if (observation.kind !== 'alive') {
      throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the Scene Host kernel identity is unreadable`)
    }
    const kernel = hostFacts.hostKernelIdentity
    if (kernel === undefined || kernel.uniqueId !== observation.identity.uniqueId || kernel.pid !== hostPid) {
      throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the authenticated Host kernel identity is not the live kernel identity`)
    }
  }
}

/**
 * The only probe-window hold inside this Supervisor. The durable checkpoint is
 * written BEFORE the hold; the hold is bounded (120s) and only an external
 * Worker death releases it. After release the handler always fails: no probe
 * mode may return a PASS by itself.
 */
async function processProbeHold(point, detail, options = {}) {
  if (process.env.SPLIT_VITEST_PROCESS_PROBE_POINT !== point) return
  appendNote('process-probe-hold', { point, ...detail })
  writeReceipt({ phase: `PROCESS_PROBE_${point.toUpperCase().replaceAll('-', '_')}_HOLD` })
  await waitForWorkerKillBarrier()
  if (options.continueAfterKill === true) {
    appendNote('process-probe-continued', { point })
    return
  }
  throw new Error(`the worker was killed at the ${point} probe point`)
}

/**
 * The whole command line of one live process, or undefined when unreadable.
 */
function processCommandLine(pid) {
  if (process.platform === 'linux') {
    try {
      return readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').split('\0').join(' ').trim()
    } catch {
      return undefined
    }
  }
  try {
    return execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim()
  } catch {
    return undefined
  }
}

/**
 * Whether one live process carries exactly `entry` in its environment.
 * `undefined` means the environment could not be read (never a false negative).
 */
function processEnvironmentContains(pid, entry) {
  if (process.platform === 'linux') {
    let raw
    try {
      raw = readFileSync(`/proc/${String(pid)}/environ`, 'utf8')
    } catch {
      return undefined
    }
    return raw.split('\0').includes(entry)
  }
  let raw
  try {
    raw = execFileSync('ps', ['eww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8' })
  } catch {
    return undefined
  }
  return raw.split(/\s+/u).includes(entry)
}

/**
 * Every `local-host.mjs` process whose entry lives under THIS Scene root. The
 * product's qualification/legacy discovery fallback spawns such a Host
 * detached; it is not a ChildProcess this Supervisor created, so it can only be
 * found by its real command line and the Client scratch it inherited.
 */
function sceneLocalHostCandidates() {
  if (scene === undefined) return []
  const pids = []
  if (process.platform === 'linux') {
    let entries
    try {
      entries = readdirSync('/proc')
    } catch (error) {
      throw new Error(`the local Host fallback audit cannot enumerate /proc: ${boundedError(error)}`)
    }
    for (const name of entries) {
      if (!/^\d+$/u.test(name)) continue
      const pid = Number(name)
      if (pid === process.pid) continue
      const command = processCommandLine(pid)
      if (command === undefined) continue
      if (!command.includes('local-host.mjs') || !command.includes(scene.workDir)) continue
      pids.push(pid)
    }
    return pids
  }
  let listing
  try {
    listing = execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' })
  } catch (error) {
    throw new Error(`the local Host fallback audit cannot enumerate processes: ${boundedError(error)}`)
  }
  for (const line of listing.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line)
    if (match === null) continue
    const pid = Number(match[1])
    if (pid === process.pid) continue
    const command = match[2]
    if (!command.includes('local-host.mjs') || !command.includes(scene.workDir)) continue
    pids.push(pid)
  }
  return pids
}

function isKnownHostEntryProcess(pid) {
  return hosts.some(handle => handle.child.pid === pid)
    || publicHosts.some(host => host.pid === pid && publicIdentityState(host) === 'alive')
}

function clientScratchOrigins() {
  const origins = new Map()
  for (const client of receipt?.clients ?? []) {
    if (typeof client.scratch === 'string' && client.scratch !== '') origins.set(client.scratch, `surface-client:${String(client.label)}`)
  }
  for (const qualification of qualificationClients) {
    origins.set(qualification.scratch, `qualification-client:${String(qualification.child?.pid ?? qualification.entryId)}`)
  }
  for (const client of receipt?.processClients ?? []) {
    if (typeof client.scratch === 'string' && client.scratch !== '') {
      origins.set(client.scratch, `split-process-client:${String(client.label)}`)
    }
  }
  return origins
}

function syncFallbackHostsReceipt() {
  writeReceipt({ fallbackHosts })
}

/**
 * The authoritative ownership proof of ONE discovery-fallback Host in a
 * process Scene, taken immediately before a signal: uid, the live kernel
 * identity, the detached group/session it leads, the installed Host entry
 * under this Scene root, the registered Client scratch, this Scene's DSH home
 * and the product scope registry naming that exact live process.
 *
 * Any mismatch or unreadable fact is unknown ownership: the caller fails
 * closed (NOT_QUIESCED), never falls back to a bare PID signal.
 */
function assertProcessFallbackOwnership(pid, scratch, registered, reason) {
  if (processScope === undefined || scene?.kind !== 'process') {
    throw new Error(`${reason}: the process Scene scope is not recorded`)
  }
  const snapshot = nativeProcessSnapshot(pid)
  if (snapshot === null) {
    throw new Error(`${reason}: fallback Host PID ${String(pid)} has no readable kernel identity`)
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid !== undefined && snapshot.uid !== uid) {
    throw new Error(`${reason}: fallback Host PID ${String(pid)} is not owned by this user`)
  }
  const hostEntry = realpathSync(scene.installFacts.entries.host)
  if (!snapshot.command.includes('local-host.mjs')
    || !snapshot.command.includes(scene.workDir)
    || !snapshot.command.includes(hostEntry)) {
    throw new Error(`${reason}: fallback Host PID ${String(pid)} does not run this Scene's installed Host entry`)
  }
  if (processEnvironmentValue(pid, 'SPLIT_PROCESS_SCRATCH') !== scratch) {
    throw new Error(`${reason}: fallback Host PID ${String(pid)} does not carry the registered Client scratch`)
  }
  if (processEnvironmentValue(pid, 'DSH_HOME') !== scene.installation.dshHome) {
    throw new Error(`${reason}: fallback Host PID ${String(pid)} does not carry this Scene's DSH home`)
  }
  const observation = readKernelProcess(pid)
  const liveness = classifyKernelLiveness(observation)
  if (liveness.state !== 'alive') {
    throw new Error(`${reason}: fallback Host PID ${String(pid)} has no live kernel identity (${liveness.state})`)
  }
  const identity = observation.identity
  // The ownership snapshot and this later identity read must describe the SAME
  // kernel process, exactly like the Client identity capture: a torn or re-used
  // read is unknown ownership, never a signallable candidate.
  if (serializeKernelIdentity(identity) !== snapshot.birth) {
    throw new Error(`${reason}: fallback Host PID ${String(pid)} changed between its ownership snapshot and its kernel identity`)
  }
  // The detached Host is the leader of its OWN process group AND session; only
  // such a group can be signalled as one owned unit.
  if (identity.pgid !== pid || identity.sid !== pid) {
    throw new Error(`${reason}: fallback Host PID ${String(pid)} is not the detached group/session leader this Scene created`)
  }
  if (registered !== undefined) {
    if (registered.birth !== snapshot.birth) {
      throw new Error(`${reason}: fallback Host PID ${String(pid)} is not the kernel process this Scene registered`)
    }
    if (registered.scratch !== scratch) {
      throw new Error(`${reason}: fallback Host PID ${String(pid)} does not match its registered scratch`)
    }
  }
  let registry
  try {
    registry = JSON.parse(readFileSync(join(processScope.dir, 'instance.json'), 'utf8'))
  } catch (error) {
    throw new Error(`${reason}: the product scope registry for fallback Host PID ${String(pid)} cannot be read (${boundedError(error)})`)
  }
  if (registry?.scopeId !== processScope.scopeId || registry?.hostPid !== pid) {
    throw new Error(`${reason}: the product scope registry does not name fallback Host PID ${String(pid)} in this scope`)
  }
  if (registered !== undefined && registry.instanceId !== registered.instanceId) {
    throw new Error(`${reason}: the product scope registry names another Host instance than the one this Scene registered`)
  }
  if (registry.schema === 1) {
    if (registry.hostStarttime !== readHostStarttime(pid)) {
      throw new Error(`${reason}: the registry Host starttime is not the live kernel birth`)
    }
  } else if (registry.schema === 2) {
    if (sameKernelProcess(registry.hostKernelIdentity, observation) !== 'same') {
      throw new Error(`${reason}: the registry Host kernel identity is not the live kernel identity`)
    }
  } else {
    throw new Error(`${reason}: the product scope registry carries an unsupported Host identity schema`)
  }
  return { identity, birth: snapshot.birth, registry }
}

/** Reclaim ONE detached discovery-fallback Host by its real kernel identities. */
async function reclaimFallbackHost(pid, origin, scratch, reason, processOwner) {
  const command = processCommandLine(pid)
  if (command === undefined || !command.includes('local-host.mjs')) {
    throw new Error(`${reason}: the fallback Host candidate ${String(pid)} is no longer a Host entry process`)
  }
  const starttime = readHostStarttime(pid)
  if (starttime === undefined) {
    throw new Error(`${reason}: the fallback Host candidate ${String(pid)} has no readable OS starttime`)
  }
  // A process Scene registers a discovery fallback while it is still live, so
  // the terminal reclaim must UPDATE that durable fact instead of appending a
  // second, contradictory ledger row.
  const existing = fallbackHosts.find(entry => entry.pid === pid && entry.starttime === starttime && entry.reclaimed !== true)
  const record = existing ?? {
    pid,
    pgid: pid,
    starttime,
    origin,
    scratch,
    detectedAt: now(),
    reclaimed: false,
    exitObserved: undefined,
  }
  const strict = processOwner === true
    ? assertProcessFallbackOwnership(pid, scratch,
      fallbackHosts.find(entry => entry.pid === pid && entry.starttime === starttime && entry.reclaimed !== true), reason)
    : undefined
  // A detached Host candidate is its own process-group leader. In a process
  // Scene the strict proof above already rejected any other shape; there is no
  // bare-PID fallback because a group-signal failure is not an ownership proof.
  //
  // Every signal re-proves the exact captured ownership IMMEDIATELY before it,
  // including the TERM -> KILL escalation. A leader that already exited while
  // members remain cannot authorize signalling the numeric group: that is
  // refused and the evidence is preserved instead of a blanket reclaim.
  const signalGroup = signal => {
    if (strict !== undefined) {
      assertKernelGroupSignalOwnership(processKernelReaders(), pid, strict.birth, `${reason}: ${signal}`)
    }
    try {
      process.kill(-pid, signal)
    } catch (error) {
      if (strict !== undefined) {
        if (error?.code !== 'ESRCH') {
          throw new Error(`${reason}: the owned fallback Host group ${String(pid)} could not be signalled (${String(error?.code ?? 'unknown')})`)
        }
        return false
      }
      try { process.kill(pid, signal) } catch { /* already gone */ }
    }
    return true
  }
  signalGroup('SIGTERM')
  if (strict === undefined) {
    // Upgrade policy is unchanged: numeric group liveness.
    await waitForGroupGone(pid, TERM_GRACE_MS)
    if (processGroupAlive(pid)) {
      signalGroup('SIGKILL')
      await waitForGroupGone(pid, KILL_GRACE_MS)
    }
    if (processGroupAlive(pid) || pidAlive(pid)) {
      throw new Error(`${reason}: the fallback Host ${String(pid)} is still alive after TERM/KILL`)
    }
    const currentStarttime = readHostStarttime(pid)
    if (currentStarttime !== undefined && currentStarttime !== starttime) {
      throw new Error(`${reason}: the fallback Host PID ${String(pid)} was reused by another process during reclaim`)
    }
  } else {
    // Process terminal classification uses the SAME shared contract as the
    // signal fence: the grace wait counts only classifier-LIVE members, so a
    // same-birth Z/X/x leader/group is terminal without a KILL escalation. Only
    // a still-live captured leader may authorize the freshly fenced escalation;
    // a gone/reused leader or an unreadable group never authorizes a signal.
    let remaining = await waitForKernelGroupTerminal(pid, TERM_GRACE_MS, reason)
    if (remaining.length > 0) {
      const leaderState = processIdentityState(strict.identity)
      if (leaderState === 'unknown') {
        throw new Error(`${reason}: the fallback Host leader state is unverifiable; refusing the KILL escalation`)
      }
      if (leaderState === 'alive') {
        signalGroup('SIGKILL')
        remaining = await waitForKernelGroupTerminal(pid, KILL_GRACE_MS, reason)
      }
    }
    const state = processIdentityState(strict.identity)
    if (state === 'unknown') {
      throw new Error(`${reason}: the reclaimed fallback Host PID ${String(pid)} is unverifiable`)
    }
    if (state === 'alive' || remaining.length > 0) {
      const members = remaining.length > 0 ? `; live group members: ${JSON.stringify(remaining)}` : ''
      throw new Error(`${reason}: the fallback Host PID ${String(pid)} is still ${state}${members}`)
    }
  }
  record.reclaimed = true
  record.exitObserved = 'group-gone'
  record.reclaimedAt = now()
  if (existing === undefined) fallbackHosts.push(record)
  syncFallbackHostsReceipt()
  appendNote('fallback-host-reclaimed', { pid, pgid: pid, starttime, origin, scratch })
  return record
}

/**
 * Detect and reclaim every detached Host a Scene Client's discovery fallback
 * started. A Host under this Scene root that cannot be attributed to a
 * registered Client is unknown ownership: fail closed, never report clean.
 */
async function reclaimClientFallbackHosts(reason) {
  if (scene?.kind !== 'upgrade' && scene?.kind !== 'process') return []
  const reclaimed = []
  const pass = async () => {
    const origins = clientScratchOrigins()
    for (const pid of sceneLocalHostCandidates()) {
      if (isKnownHostEntryProcess(pid)) continue
      let matched
      for (const [scratch, origin] of origins) {
        const present = processEnvironmentContains(pid, `SPLIT_PROCESS_SCRATCH=${scratch}`)
        if (present === undefined) {
          throw new Error(`${reason}: the environment of local Host process ${String(pid)} cannot be read; its ownership is unknown`)
        }
        if (present) {
          matched = { scratch, origin }
          break
        }
      }
      if (matched === undefined) {
        throw new Error(`${reason}: local Host process ${String(pid)} under the Scene root is not attributable to any registered Client`)
      }
      reclaimed.push(await reclaimFallbackHost(pid, matched.origin, matched.scratch, reason, scene.kind === 'process'))
    }
  }
  await pass()
  // A detached spawn forks BEFORE it execs the Host entry, so one settling
  // window plus a second pass closes the fork->exec observation race. This is
  // not a readiness sleep: a still-live or unattributable Host always fails.
  await sleep(250)
  const second = sceneLocalHostCandidates().filter(pid => !isKnownHostEntryProcess(pid))
  if (second.length > 0) await pass()
  const remaining = sceneLocalHostCandidates().filter(pid => !isKnownHostEntryProcess(pid))
  if (remaining.length > 0) {
    throw new Error(`${reason}: local Host process(es) ${JSON.stringify(remaining)} are still present after the fallback reclaim`)
  }
  return reclaimed
}

function latestHostScopeId() {
  for (let index = hosts.length - 1; index >= 0; index -= 1) {
    const scopeId = hosts[index].ready?.localHost?.scopeId
    if (typeof scopeId === 'string' && scopeId !== '') return scopeId
  }
  return undefined
}

/**
 * The kernel Host seat must be free once every Supervisor-owned generation
 * exited. A still-live fallback Host would hold it; this is the terminal proof.
 */
async function assertSceneHostSeatFree(reason) {
  // A process Scene knows its installed scope BEFORE any Host is ready, so a
  // before-Ready crash (or a discovery fallback Host) still audits the exact
  // kernel seat it claimed.
  const processSeatScopeId = scene?.kind === 'process' ? processScope?.scopeId : undefined
  if (hosts.length === 0 && processSeatScopeId === undefined) return
  if (hosts.some(handle => !handle.exited)) return
  const scopeId = latestHostScopeId() ?? processSeatScopeId
  if (scopeId === undefined) {
    // A Host killed before its ready record never published a scope identity
    // (an owned Process/Upgrade spawn-before-ack barrier). Its own process group
    // is already proven gone, so no seat can be named authoritatively; record
    // the truthful skip instead of inventing a scope.
    appendNote('host-seat-audit-skipped', { reason, detail: 'no Host generation published a scope identity' })
    writeReceipt({})
    return
  }
  const seat = hostSeatDescriptor(scopeId)
  if (seat.kind === 'linux-abstract') {
    const free = await seatIsFree(seat.name)
    if (!free) throw new Error(`${reason}: the Host seat is still held after every Host generation exited`)
    return
  }
  // Darwin: O_RDWR|O_EXLOCK|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC, no O_CREAT.
  const flags = 2 | 32 | 4 | 256 | 16777216
  const started = Date.now()
  for (;;) {
    try {
      closeSync(openSync(seat.path, flags, 0o600))
      return
    } catch (error) {
      if (error?.code === 'ENOENT') return
      if (error?.code !== 'EAGAIN' && error?.code !== 'EWOULDBLOCK') throw error
      if (Date.now() - started > 15_000) throw new Error(`${reason}: the Host seat is still held after every Host generation exited`)
      await sleep(50)
    }
  }
}

/** Test-only fault injection: simulate an abrupt old-Host crash in one window. */
async function waitForHostClose(handle, label, timeoutMs) {
  if (handle.closePromise === undefined) {
    // A spawn that produced no PID has no close event; its failure is committed
    // by the spawn-error path, never invented here.
    throw new Error(`${label}: the Host has no registered close event`)
  }
  return await waitForEntryClose(handle, label, timeoutMs)
}

async function crashHost(handle, reason) {
  if (handle.exited) return
  if (handle.child.exitCode !== null || handle.child.signalCode !== null) {
    await waitForHostClose(handle, `Host ${String(handle.child.pid)} pending close`, KILL_GRACE_MS)
    await assertHostGroupGone(handle, reason)
    if (activeHost === handle) activeHost = undefined
    syncHostReceipt()
    return
  }
  if (scene?.kind === 'process') killProcessHost(handle, 'SIGKILL', `crashHost:${reason}`)
  else killOwnedHost(handle, 'SIGKILL')
  try {
    await waitForHostClose(handle, `Host ${String(handle.child.pid)} after ${reason}`, KILL_GRACE_MS)
  } catch (error) {
    throw new Error(`Host ${String(handle.child.pid)} did not close after ${reason}: ${error instanceof Error ? error.message : String(error)}`)
  }
  await assertHostGroupGone(handle, reason)
  if (activeHost === handle) activeHost = undefined
  syncHostReceipt()
}

async function terminateHost(handle, reason) {
  if (handle === undefined) return { code: null, signal: null, alreadyGone: true }
  await assertCrossHomePreRelease(handle, `terminateHost:${reason}`)
  if (handle.exited) {
    await assertHostGroupGone(handle, reason)
    return handle.exitResult ?? { code: handle.child.exitCode, signal: handle.child.signalCode }
  }
  if (handle.child.exitCode !== null || handle.child.signalCode !== null) {
    await waitForHostClose(handle, `Host ${String(handle.child.pid)} pending close`, KILL_GRACE_MS)
    await assertHostGroupGone(handle, reason)
    return handle.exitResult ?? { code: null, signal: null }
  }
  const kill = signal => {
    if (scene?.kind === 'process') killProcessHost(handle, signal, `terminateHost:${reason}`)
    else killOwnedHost(handle, signal)
  }
  try {
    kill('SIGTERM')
  } catch (error) {
    try {
      await waitForHostClose(handle, `Host ${String(handle.child.pid)} refused the SIGTERM as an exited leader`, TERM_GRACE_MS)
    } catch {
      throw error
    }
    await assertHostGroupGone(handle, reason)
    syncHostReceipt()
    return handle.exitResult
  }
  try {
    await waitForHostClose(handle, `Host ${String(handle.child.pid)} after ${reason}`, TERM_GRACE_MS)
  } catch {
    if (!handle.exited && handle.child.exitCode === null && handle.child.signalCode === null) {
      try {
        kill('SIGKILL')
      } catch (error) {
        try {
          await waitForHostClose(handle, `Host ${String(handle.child.pid)} refused the SIGKILL as an exited leader`, TERM_GRACE_MS)
        } catch {
          throw error
        }
      }
    }
    try {
      await waitForHostClose(handle, `Host ${String(handle.child.pid)} after ${reason} SIGKILL`, KILL_GRACE_MS)
    } catch (error) {
      throw new Error(`Host ${String(handle.child.pid)} did not close after ${reason}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  await assertHostGroupGone(handle, reason)
  syncHostReceipt()
  return handle.exitResult
}

async function officialStopHost(handle = activeHost) {
  if (handle === undefined) throw new Error('STOP_HOST: no Host exists in this scene')
  await assertCrossHomePreRelease(handle, 'STOP_HOST')
  if (handle.exited) {
    await assertHostGroupGone(handle, 'STOP_HOST')
    const result = handle.exitResult ?? { code: handle.child.exitCode, signal: handle.child.signalCode }
    if (result.code !== 0 || result.signal !== null) {
      throw new Error(`STOP_HOST: Host had already exited abnormally: ${JSON.stringify(result)}`)
    }
    return result
  }
  if (handle.child.exitCode !== null || handle.child.signalCode !== null) {
    const result = await waitForHostClose(handle, 'STOP_HOST pending close', KILL_GRACE_MS)
    await assertHostGroupGone(handle, 'STOP_HOST')
    if (result.code !== 0 || result.signal !== null) {
      throw new Error(`STOP_HOST: official shutdown was abnormal: ${JSON.stringify(result)}`)
    }
    if (activeHost === handle) activeHost = undefined
    syncHostReceipt()
    return result
  }
  try {
    handle.child.stdin.write(`${JSON.stringify({ op: 'shutdown' })}\n`)
    const result = await waitForHostClose(handle, 'STOP_HOST', HOST_SHUTDOWN_GRACE_MS)
    await assertHostGroupGone(handle, 'STOP_HOST')
    if (activeHost === handle) activeHost = undefined
    syncHostReceipt()
    if (result.code !== 0 || result.signal !== null) {
      throw new Error(`STOP_HOST: official shutdown was abnormal: ${JSON.stringify(result)}`)
    }
    return result
  } catch (error) {
    await terminateHost(handle, 'STOP_HOST timeout').catch(() => undefined)
    if (activeHost === handle) activeHost = undefined
    throw error
  }
}

async function cleanupSceneRoot(reason) {
  if (scene === undefined) return
  const root = scene.workDir
  rmSync(root, { recursive: true, force: true })
  if (existsSync(root)) throw new Error(`${reason}: scene root still exists after removal: ${root}`)
}

function assertOwnedRecordFile(recordFile, label) {
  if (typeof recordFile !== 'string' || recordFile === '') {
    throw new Error(`${label}: the Client receipt carries no recordFile`)
  }
  const real = realpathSync(recordFile)
  const rel = relative(scene.workDir, real)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new Error(`${label}: the recordFile is outside the Scene root: ${real}`)
  }
  return real
}

/** Validate one Client scratch directory the Supervisor may later audit. */
function assertOwnedSceneDirectory(directory, label) {
  if (typeof directory !== 'string' || directory === '') {
    throw new Error(`${label}: the Client receipt carries no scratch directory`)
  }
  const real = realpathSync(directory)
  const rel = relative(scene.workDir, real)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new Error(`${label}: the scratch directory is outside the Scene root: ${real}`)
  }
  return real
}

function readClientRecordLedger(recordFile, label) {
  const text = readFileSync(recordFile, 'utf8')
  if (text === '') throw new Error(`${label}: the official Client record file is empty`)
  if (!text.endsWith('\n')) throw new Error(`${label}: the official Client record file has an incomplete trailing line`)
  const pids = new Set()
  const lines = text.slice(0, -1).split('\n')
  for (const [index, line] of lines.entries()) {
    let record
    try {
      record = JSON.parse(line)
    } catch (error) {
      throw new Error(`${label}: client record line ${String(index + 1)} is invalid JSON: ${boundedError(error)}`)
    }
    if (record?.m4a0 !== 'client-started' && record?.m4a0 !== 'ready') continue
    if (!Number.isInteger(record.pid) || record.pid <= 0) {
      throw new Error(`${label}: client record line ${String(index + 1)} carries no real business PID`)
    }
    pids.add(record.pid)
  }
  if (pids.size === 0) throw new Error(`${label}: the official Client record file carries no client-started/ready PID`)
  return { pids: [...pids], records: lines.length }
}

function auditClientLedger(reason) {
  if (scene?.kind !== 'upgrade') return
  const problems = []
  for (const client of receipt.clients ?? []) {
    let ledger
    try {
      ledger = readClientRecordLedger(assertOwnedRecordFile(client.recordFile, client.label), client.label)
    } catch (error) {
      problems.push(boundedError(error))
      continue
    }
    const reported = new Set(Array.isArray(client.businessPids) ? client.businessPids : [])
    const facts = new Map((client.businessPidFacts ?? []).map(value => [value.pid, value.starttime]))
    for (const pid of ledger.pids) {
      // The worker may be SIGKILLed after the official JSONL records a
      // replacement Client but before its PID REPORT reaches this Supervisor.
      // A dead ledger PID is proven gone; only a LIVE PID whose reported OS
      // starttime still matches is an unresolved owner. A live PID reused by
      // an unrelated process (different starttime) is not this Scene's.
      if (!pidAlive(pid)) continue
      if (!reported.has(pid)) {
        problems.push(`${String(client.label)}: live unreported business PID ${String(pid)} cannot be proven dead or foreign`)
        continue
      }
      const expectedStarttime = facts.get(pid)
      if (expectedStarttime === undefined) {
        problems.push(`${String(client.label)}: live business PID ${String(pid)} has no reported OS starttime`)
        continue
      }
      const actualStarttime = readHostStarttime(pid)
      if (actualStarttime === undefined) {
        problems.push(`${String(client.label)}: live business PID ${String(pid)} has no readable OS starttime`)
        continue
      }
      if (actualStarttime !== expectedStarttime) continue
      problems.push(`${String(client.label)}: business PID ${String(pid)} is still alive`)
    }
    if (pidAlive(client.shellPid)) problems.push(`${String(client.label)}: tui-test shell PID ${String(client.shellPid)} is still alive`)
  }
  if (problems.length > 0) {
    throw new Error(`${reason}: Client ledger audit failed: ${problems.join('; ')}`)
  }
}

/** The ONE lifecycle gate: once closing, no new process may start. */
function assertLifecycleOpen(label) {
  if (lifecycleClosed || disconnected) {
    throw new Error(`${label}: the Supervisor lifecycle is closing; no new process may start`)
  }
}

/** The public startup/close observation must stop at the first closure signal. */
function assertPublicAdmissionOpen(label) {
  if (lifecycleClosed || disconnected) {
    const error = new Error(`${label}: the public admission is closing; no new observation may continue`)
    error.code = 'PUBLIC_ADMISSION_CLOSED'
    throw error
  }
  if (publicActivePair !== undefined && publicActivePair.admissionOpen !== true) {
    const error = new Error(`${label}: the two-cold batch closed admission; no sibling may create another resource`)
    error.code = 'PUBLIC_BATCH_ADMISSION_CLOSED'
    throw error
  }
}

/**
 * The ONE join for public startup/close handlers: no public reclaim can race a
 * producer that is still observing, authenticating or holding a native handle.
 * The settlement is created only by the supervisor-owned handler, never by the
 * Worker or the external probe.
 */
async function settlePublicLaunchHandlers(reason, timeoutMs = 120_000) {
  for (const handle of publicLaunches) {
    if (handle.settlement !== undefined) {
      const joined = await Promise.race([
        handle.settlement.promise.then(() => true),
        sleep(timeoutMs).then(() => false),
      ])
      if (!joined) {
        throw new Error(`${reason}: the public startup handler ${handle.label} did not settle within ${timeoutMs}ms`)
      }
    }
    if (handle.closeSettlement !== undefined) {
      const joined = await Promise.race([
        handle.closeSettlement.promise.then(() => true),
        sleep(timeoutMs).then(() => false),
      ])
      if (!joined) {
        throw new Error(`${reason}: the public close handler ${handle.label} did not settle within ${timeoutMs}ms`)
      }
    }
  }
  appendNote('public-handlers-joined', {
    reason,
    launches: publicLaunches.map(handle => ({
      launchId: handle.launchId,
      settlement: handle.settlement !== undefined,
      closeSettlement: handle.closeSettlement !== undefined,
      startupSettledAt: handle.startupSettledAt ?? null,
      closeSettledAt: handle.closeSettledAt ?? null,
    })),
  })
  writeReceipt({})
}

/**
 * Close the ONE Supervisor lifecycle, drain the in-flight request chain with a
 * bounded wait, then reclaim every owned resource. A request that is still
 * pending after the bound cannot create anything: every spawn re-checks
 * `assertLifecycleOpen` synchronously before it runs.
 */
async function closeLifecycle(reason) {
  lifecycleClosed = true
  if (cleanupPromise !== undefined) return await cleanupPromise
  await Promise.race([queue.catch(() => undefined), sleep(5_000)])
  return await cleanup(reason)
}

async function cleanup(reason, options = {}) {
  const preserve = options.preserveRoot === true
  lifecycleClosed = true
  if (finalized) return { clean: true }
  if (cleanupPromise !== undefined) return await cleanupPromise
  cleanupPromise = (async () => {
    let clean = true
    let independentDaemonJoinBlocked = false
    let independentTerminalScopeProven = true
    // The ACP carriers are owned by this Supervisor. On abnormal teardown they
    // are closed here so FINALIZE never removes a root with a live socket or
    // public stdio group. P4-I's independent-daemon flags above remain part of
    // the same cleanup owner.
    try {
      await releaseAcpOccupantInternal(reason)
    } catch (error) {
      clean = false
      appendNote('acp-occupant-cleanup-failed', { reason, detail: boundedError(error) })
    }
    if (acpPathReplacement !== undefined) {
      try {
        await restoreAcpPathInternal(reason)
      } catch (error) {
        clean = false
        appendNote('acp-path-restore-failed', { reason, detail: boundedError(error) })
      }
    }
    try {
      await closeAcpCarriers(reason)
    } catch (error) {
      clean = false
      appendNote('acp-carrier-cleanup-failed', { reason: boundedError(error) })
    }
    let accountSettlementNoted = false
    let releaseAccountHostOperations
    let accountSettlement
    if (accountResourcesPresent()) {
      const hostOperations = new Promise(resolve => { releaseAccountHostOperations = resolve })
      accountSettlement = settleAccountResources(reason, { hostOperations, abnormal: true })
    }
    const settleAccounts = async () => {
      releaseAccountHostOperations?.()
      if (accountSettlement === undefined) return
      try {
        await accountSettlement
      } catch (error) {
        clean = false
        if (!accountSettlementNoted) {
          accountSettlementNoted = true
          appendNote('account-resource-settlement-failed', { reason: boundedError(error) })
        }
      }
    }
    // A synchronous real installer may still be running inside a bootstrap
    // handler. Removing its root or reporting a terminal phase while it writes
    // would be a false quiescence; wait for the real settlement first.
    if (installInProgress) {
      const installStarted = Date.now()
      while (installInProgress && Date.now() - installStarted < 600_000) await sleep(100)
      if (installInProgress) {
        await settleAccounts()
        throw new Error(`${reason}: the profile install did not settle within 600000ms; the Scene is NOT_QUIESCED`)
      }
    }
    writeReceipt({
      phase: 'CLEANUP_STARTED',
      notes: [...(receipt?.notes ?? []), { event: 'cleanup-started', detail: { reason }, at: now() }],
    })
    if (options.failure !== undefined && scene?.kind === 'process') {
      const liveClients = qualificationClients.filter(handle => !handle.exited).map(handle => ({
        entryId: handle.entryId, pid: handle.child?.pid ?? null, birth: handle.birth ?? null,
      }))
      const liveHelpers = qualificationHelpers.filter(handle => !handle.exited).map(handle => ({
        entryId: handle.entryId, pid: handle.child.pid, birth: handle.birth,
      }))
      appendNote('finalize-compensation-started', { liveClients, liveHelpers, reason })
      await processProbeHold('finalize-compensation-started', { liveClients, liveHelpers }, { continueAfterKill: true })
    }
    try {
      // The test-only admin seat is a real kernel claim. Release only an
      // actual owned hold or in-flight bind; unrelated Scenes must not write
      // independentDaemon facts.
      if (independentAdminSeat !== undefined || independentAdminSeatAcquisition !== undefined) {
        const adminSeatRelease = await releaseIndependentAdminSeat(reason)
        if (adminSeatRelease.unresolved) {
          clean = false
          independentDaemonJoinBlocked = true
        }
      }
      // The one-shot qualification Client is a Supervisor-owned process group:
      // reclaim it BEFORE the Host generations and before the scene root.
      await terminateQualificationClient(reason)
      if (scene?.kind === 'process') {
        const authorityCleanup = await waitForPublicAuthoritySettlement(reason)
        if (authorityCleanup?.blocking?.length > 0) {
          // A failed G1 join is a NOT_QUIESCED result. Do not run generic
          // destructive cleanup against the same unjoined owner.
          throw new Error(`the G1 cleanup settlement is not clean: ${JSON.stringify(authorityCleanup.blocking)}`)
        }
        // A headless daemon producer registered a real spawn and, while its
        // CLI parent is alive, may still be observing the direct Host child.
        // Join that same settlement owner BEFORE the generic helper
        // termination; a captured Host row remains reclaimable afterwards.
        if (independentDaemonProducers.length > 0) {
          try {
            await settleIndependentDaemonHandlers(`cleanup:${reason}`)
          } catch (error) {
            clean = false
            independentDaemonJoinBlocked = true
            appendNote('independent-daemon-producer-join-failed', {
              reason: boundedErrorText(error),
            })
          }
        }
        if (!independentDaemonJoinBlocked) {
          // Generic reclaim for every process Scene, including Scenes with no
          // G1 producer. The per-handle termination promise makes this
          // idempotent with the G1 handler settlement.
          const problems = await terminateAllProcessEntries(reason)
          if (problems.length > 0) {
            clean = false
            for (const problem of problems) appendNote('process-entry-termination-failed', problem)
          }
        } else {
          // The producer/Host ownership is unresolved: do not run generic
          // destructive compensation against the same owner. The root and the
          // truthful NOT_QUIESCED result stay for diagnosis.
          appendNote('independent-daemon-destructive-cleanup-skipped', { reason })
        }
        // The fixed second-home obligation is consumed BEFORE the primary Host
        // is released. An unproven alias terminal retains the primary seat and
        // the root instead of continuing to a "clean" stop.
        try {
          await settleCrossHomeObligations(`cleanup:${reason}`)
        } catch (error) {
          clean = false
          appendNote('cross-home-settlement-failed', { reason: boundedErrorText(error) })
          throw error
        }
      }
      // Public daemon launches are REAL installed-CLI PTYs: close every
      // foreground session, then reclaim the public Hosts they started. The
      // registered public Host rows keep the generic discovery-fallback scan
      // from claiming them as unattributed internal Hosts.
      if (scene?.kind === 'process') {
        let publicHandlersJoined = true
        if (publicLaunches.length > 0) {
          try {
            await settlePublicLaunchHandlers(`cleanup:${reason}`)
          } catch (error) {
            clean = false
            publicHandlersJoined = false
            appendNote('public-handler-join-failed', { reason: boundedError(error) })
          }
        }
        writeReceipt({
          cleanup: {
            ...(receipt?.cleanup ?? {}),
            publicHandlersJoined,
            independentDaemonProducersJoined: !independentDaemonJoinBlocked,
          },
        })
        if (publicHandlersJoined) {
          await settlePendingProcessNativeOperation(`cleanup:${reason}:public`)
          for (const handle of [...publicLaunches].reverse()) {
            if (handle.closed) continue
            try {
              await reclaimPublicLaunch(handle, `cleanup:${reason}`)
            } catch (error) {
              clean = false
              appendNote('public-daemon-launch-reclaim-failed', {
                launchId: handle.launchId,
                reason: boundedErrorText(error),
              })
            }
          }
        } else {
          clean = false
        }
        if (publicHandlersJoined && !independentDaemonJoinBlocked) {
          for (const host of [...publicHosts].reverse()) {
            if (host.reclaimed === true) continue
            try {
              await reclaimPublicHost(host, `cleanup:${reason}`)
            } catch (error) {
              clean = false
              appendNote('public-host-reclaim-failed', {
                pid: host.pid,
                birth: host.birth,
                reason: boundedErrorText(error),
              })
            }
          }
          if (publicOwnershipRefusal !== undefined) {
            // The refusal is a REAL failed admission, never a pass: preserve the
            // NOT_QUIESCED phase + root while the separate compensation result is
            // recorded truthfully.
            clean = false
            writeReceipt({
              publicOwnershipRefused: publicOwnershipRefusal,
              compensation: { ...(receipt?.compensation ?? {}), publicOwnershipRefused: { ...publicOwnershipRefusal } },
            })
          }
          try {
            await auditPublicLaunchLedger(`cleanup:${reason}`)
          } catch (error) {
            clean = false
            appendNote('public-daemon-ledger-audit-failed', { reason: boundedErrorText(error) })
          }
        } else if (publicHandlersJoined && independentDaemonJoinBlocked) {
          clean = false
          appendNote('independent-daemon-public-host-reclaim-skipped', { reason })
        }
      }
      // A process Scene's native Clients are owned by THIS process. Let the ONE
      // in-flight native operation reach its real settlement first, then close
      // every handle; a root is never removed while a native call still owns it.
      if (scene?.kind === 'process') {
        await settlePendingProcessNativeOperation(`cleanup:${reason}`)
        for (const handle of [...processClients].reverse()) {
          if (handle.closed) continue
          try {
            await settleProcessClientHandler(handle, `cleanup:${reason}`)
            await settleProcessClientClose(handle, `cleanup:${reason}`)
            await reclaimProcessClient(handle, `cleanup:${reason}`)
          } catch (error) {
            clean = false
            appendNote('process-client-reclaim-failed', { clientId: handle.clientId, reason: boundedError(error) })
          }
        }
      }
      // A Scene Client's production discovery fallback can start a detached
      // Host this Supervisor never created. Audit and reclaim it before any
      // terminal quiescence claim or root removal. A native Scene skips this
      // FIRST pass: the manager-owned Host legitimately runs local-host.mjs
      // under the Scene root but belongs to the reserved service, not to a
      // Client fallback; it is stopped by cleanupNativeManagedService below
      // and the post-host audit then owns any true leftover.
      if (isNativeScene()) {
        // Native-only compensation runs BEFORE the Host generations are stopped:
        // the registered Client/shell PIDs are validated against uid, kernel
        // birth, command and the run-owned scratch, never by name or group.
        try {
          await reclaimNativeClients(`cleanup:${reason}`)
        } catch (error) {
          clean = false
          appendNote('native-client-reclaim-failed', { reason: boundedError(error) })
        }
      } else if (scene?.kind === 'process') {
        try {
          await reclaimClientFallbackHosts(`cleanup:${reason}:client`)
        } catch (error) {
          clean = false
          appendNote('process-fallback-host-audit-failed', { reason: boundedError(error) })
        }
      } else {
        await reclaimClientFallbackHosts(`cleanup:${reason}:client`)
      }
      if (accountSettlement !== undefined) await accountBrowserClosedPromise
      for (const handle of [...hosts].reverse()) {
        try {
          // A leader whose OS process already exited is not a live target: its
          // registered close must settle before the group/seat audit.
          if (!handle.exited && (handle.child.exitCode !== null || handle.child.signalCode !== null)) {
            await waitForHostClose(handle, `${reason}: pending close`, KILL_GRACE_MS)
          }
          if (handle.exited) {
            await waitForGroupGone(hostPgid(handle), 15_000)
            await assertHostGroupGone(handle, reason)
          } else {
            await terminateHost(handle, reason)
          }
        } catch (error) {
          clean = false
          appendNote('host-termination-failed', {
            hostId: handle.hostId,
            generation: handle.generation,
            reason: boundedError(error),
            detail: redactText(error instanceof Error ? error.message : String(error)).slice(0, 400),
          })
          if (scene?.kind !== 'process') throw error
        }
      }
      activeHost = undefined
      await settleAccounts()
      if (scene !== undefined) {
        // Only the supervisor owns the scene root. A worker crash may leave a
        // tui-test Client behind; the official record files are re-read BEFORE
        // the root is removed so a live replacement child can never be hidden
        // by the Supervisor's own cleanup.
        if (isNativeScene()) {
          const nativeCleanup = await cleanupNativeManagedService(reason)
          if (!nativeCleanup.clean) {
            clean = false
            appendNote('native-service-cleanup-failed', { reason: nativeCleanup.reason })
          }
        } else {
          auditClientLedger(`cleanup:${reason}`)
        }
        if (scene.kind === 'process') {
          try {
            await auditProcessClientLedger(`cleanup:${reason}`)
          } catch (error) {
            clean = false
            appendNote('process-client-audit-failed', {
              reason: boundedError(error),
              detail: (error instanceof Error ? error.message : String(error)).slice(0, 400),
            })
          }
        }
        await reclaimClientFallbackHosts(`cleanup:${reason}:post-host`)
        await assertSceneHostSeatFree(`cleanup:${reason}`)
        if (scene.kind === 'process') {
          await assertClientSeatFree(scene.installation, processScope.scopeId, `cleanup:${reason}`)
        }
        if (clean && acpOccupant === undefined && acpScopeReservation !== undefined
          && !hosts.some(handle => !handle.exited)
          && [...acpCarriers.values()].every(carrier => carrier.terminalSettled === true)) {
          try {
            cleanupAcpEndpointReservation(reason)
          } catch (error) {
            clean = false
            appendNote('acp-endpoint-reclaim-failed', { reason, detail: boundedError(error) })
          }
        }
        // Both seats are terminal before the scoped input is restored, so no
        // live consumer and no owner of the seat observes a half-restored copy.
        if (scene.kind === 'process' && processInstallationMutation !== undefined && clean) {
          try {
            await restoreInstallationMutation({ compensating: true })
          } catch (error) {
            clean = false
            appendNote('installation-mutation-restore-failed', {
              fault: processInstallationMutation?.fault ?? null,
              reason: boundedError(error),
              detail: redactText(error instanceof Error ? error.message : String(error)).slice(0, 400),
            })
          }
        }
        if (processBootstrapCliPatch !== undefined && clean) {
          const patch = processBootstrapCliPatch
          try {
            if (patch.previous === undefined) rmSync(patch.path, { force: true })
            else atomicReplaceFile(patch.path, patch.previous.bytes, patch.previous.mode, 'bootstrap CLI patch restore')
            processBootstrapCliPatch = undefined
          } catch (error) {
            clean = false
            appendNote('bootstrap-cli-patch-restore-failed', {
              path: patch.path,
              reason: boundedError(error),
              detail: redactText(error instanceof Error ? error.message : String(error)).slice(0, 300),
            })
          }
        }
        if (scene.kind === 'process') {
          try {
            await assertCrossHomePostRelease(`cleanup:${reason}: post-release`)
          } catch (error) {
            clean = false
            appendNote('cross-home-post-release-failed', { reason: boundedErrorText(error) })
          }
        }
        await settleAccounts()
        if (independentDaemonSceneMode !== undefined) {
          try {
            await assertIndependentSceneTerminalScope(`cleanup:${reason}`)
          } catch (error) {
            clean = false
            independentTerminalScopeProven = false
            appendNote('independent-terminal-scope-failed', { reason: boundedErrorText(error) })
          }
        }
        const crossHomeFacts = scene.kind === 'process'
          ? qualificationClients.filter(handle => handle.crossHome !== undefined)
            .map(handle => ({ entryId: handle.entryId, ...publicCrossHomeFacts(handle) }))
          : []
        const crossHomeSeatsFree = crossHomeFacts.every(facts => facts.settled === true)
        const aliasUnproven = crossHomeFacts.length > 0 && !crossHomeSeatsFree
        // An unresolved independent producer can leave a live captured Host
        // whose ownership is not proven. The final receipt must not claim the
        // Host/qualification seats free in that state.
        const seatsUnproven = aliasUnproven || independentDaemonJoinBlocked || !independentTerminalScopeProven
        const compensation = options.failure === undefined ? undefined : {
          attempted: true,
          completed: clean,
          failure: boundedErrorText(options.failure),
          attemptedAt: now(),
        }
        if (!clean) {
          writeReceipt({
            phase: 'NOT_QUIESCED',
            ...(compensation === undefined ? {} : { compensation }),
            cleanup: {
              ...(receipt?.cleanup ?? {}),
              reason,
              completedAt: now(),
              hostsExited: hosts.every(handle => handle.exited),
              hostSeatFree: seatsUnproven ? false : true,
              qualificationSeatFree: scene.kind === 'process' ? (seatsUnproven ? false : true) : undefined,
              independentDaemonProducersJoined: !independentDaemonJoinBlocked,
              ...(independentDaemonJoinBlocked ? { independentDaemonJoinBlocked: true } : {}),
              crossHome: crossHomeFacts,
              crossHomeSeatsFree,
              sceneRootRemoved: false,
            },
          })
          throw new Error(`${reason}: the Scene is not quiesced; the root is preserved for diagnosis`)
        }
        if (!preserve) await cleanupSceneRoot(reason)
        writeReceipt({
          phase: preserve ? 'NOT_QUIESCED' : 'ABORTED_CLEAN',
          ...(compensation === undefined ? {} : { compensation }),
          ...(options.failure === undefined ? {} : { errorName: boundedError(options.failure), errorDetail: String(boundedError(options.failure)).slice(0, 600) }),
          cleanup: {
            ...(receipt?.cleanup ?? {}),
            reason,
            completedAt: now(),
            hostsExited: hosts.every(handle => handle.exited),
            hostSeatFree: true,
            qualificationSeatFree: scene.kind === 'process' ? true : undefined,
            crossHome: crossHomeFacts,
            crossHomeSeatsFree,
            sceneRootRemoved: scene === undefined ? undefined : !existsSync(scene.workDir),
          },
        })
        receiptTerminal = true
        return { clean: true, compensation }
      }
      installInProgress = false
      writeReceipt({
        phase: preserve || !clean ? 'NOT_QUIESCED' : 'ABORTED_CLEAN',
        cleanup: {
          ...(receipt?.cleanup ?? {}),
          reason,
          completedAt: now(),
          hostsExited: hosts.every(handle => handle.exited),
          sceneRootRemoved: scene === undefined ? undefined : !existsSync(scene.workDir),
        },
        install: { ...(receipt?.install ?? {}), inProgress: false },
      })
      receiptTerminal = true
    } catch (error) {
      clean = false
      await settleAccounts()
      const crossHomeFacts = scene?.kind === 'process'
        ? qualificationClients.filter(handle => handle.crossHome !== undefined)
          .map(handle => ({ entryId: handle.entryId, ...publicCrossHomeFacts(handle) }))
        : []
      const crossHomeSeatsFree = crossHomeFacts.every(facts => facts.settled === true)
      const aliasUnproven = crossHomeFacts.length > 0 && !crossHomeSeatsFree
      writeReceipt({
        phase: 'NOT_QUIESCED',
        cleanup: {
          ...(receipt?.cleanup ?? {}),
          reason,
          errorName: boundedError(error),
          completedAt: now(),
          ...(crossHomeFacts.length === 0 ? {} : {
            hostSeatFree: false,
            qualificationSeatFree: false,
            crossHome: crossHomeFacts,
            crossHomeSeatsFree,
            sceneRootRemoved: false,
          }),
          ...(aliasUnproven ? { aliasUnproven: true } : {}),
        },
      })
      receiptTerminal = true
    }
    return { clean }
  })()
  return await cleanupPromise
}


// ── native managed-service bridge helpers ─────────────────────────────────
// The Supervisor owns every persistent native fact; the shared contract module
// owns the classification decisions. These helpers only feed it real inputs.

/** Whether this Scene uses the native managed-service bridge. */
function isNativeScene() {
  if (scene?.kind === 'upgrade') return scene.pair?.policy === 'native'
  return scene?.kind === 'process' && scene.native === true
}

function requireNativeScene(label) {
  if (!isNativeScene() || nativeRuntime === undefined) {
    throw new Error(`${label}: this is not a native Scene`)
  }
  return nativeRuntime
}

function requireNativeRuntime(label) {
  const runtime = requireNativeScene(label)
  if (runtime.reservation === undefined) {
    throw new Error(`${label}: no managed service was reserved`)
  }
  return runtime
}

function writeNativeRecord(record) {
  nativeRuntime.record = record
  writeReceipt({ native: record })
}

/** Read `/proc/<pid>/status` Uid (first/real column) on Linux. */
function readLinuxProcessUid(pid) {
  let raw
  try {
    raw = readFileSync(`/proc/${String(pid)}/status`, 'utf8')
  } catch {
    return undefined
  }
  const match = /^Uid:\s+(\d+)/mu.exec(raw)
  return match === null ? undefined : Number(match[1])
}

/** The exact environment value of one live process, or undefined. */
function processEnvironmentValue(pid, key) {
  if (process.platform === 'linux') {
    let raw
    try {
      raw = readFileSync(`/proc/${String(pid)}/environ`, 'utf8')
    } catch {
      return undefined
    }
    for (const entry of raw.split('\0')) {
      if (entry.startsWith(`${key}=`)) return entry.slice(key.length + 1)
    }
    return undefined
  }
  let raw
  try {
    raw = execFileSync('ps', ['eww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8' })
  } catch {
    return undefined
  }
  const match = new RegExp(`(?:^|\\s)${key}=([^\\s]*)`, 'u').exec(raw)
  return match?.[1]
}

/** One live process's kernel birth + real uid, or null when unprovable. */
function nativeProcessSnapshot(pid) {
  if (typeof readKernelProcess !== 'function') return null
  let observation
  try {
    observation = readKernelProcess(pid)
  } catch {
    return null
  }
  if (observation.kind !== 'alive') return null
  const identity = observation.identity
  const uid = identity.platform === 'darwin' ? identity.uid : readLinuxProcessUid(pid)
  if (!Number.isInteger(uid) || uid <= 0) return null
  const command = processCommandLine(pid)
  if (typeof command !== 'string' || command === '') return null
  return { uid, birth: serializeKernelIdentity(identity), command }
}

/** The classifier's kernel fact for one manager-named Host main PID. */
function nativeKernelFacts(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return { status: 'unknown', uid: null }
  if (typeof readKernelProcess !== 'function') return { status: 'unknown', uid: null }
  let observation
  try {
    observation = readKernelProcess(pid)
  } catch {
    return { status: 'unknown', uid: null }
  }
  if (observation.kind === 'gone') return { status: 'gone', uid: null }
  if (observation.kind === 'unknown') return { status: 'unknown', uid: null }
  const identity = observation.identity
  if (identity.pid !== pid) return { status: 'different', uid: null }
  const uid = identity.platform === 'darwin' ? identity.uid : readLinuxProcessUid(pid)
  if (!Number.isInteger(uid) || uid <= 0) return { status: 'unknown', uid: null }
  return { status: 'alive', uid }
}

/** The exact CLI child's fresh kernel birth for the sticky ownership fence. */
function nativeCliKernelFacts(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || typeof readKernelProcess !== 'function') return { status: 'unknown' }
  let observation
  try {
    observation = readKernelProcess(pid)
  } catch {
    return { status: 'unknown' }
  }
  if (observation.kind === 'gone') return { status: 'gone' }
  if (observation.kind === 'unknown') return { status: 'unknown' }
  return { status: 'alive', birth: serializeKernelIdentity(observation.identity) }
}

/**
 * Record a sticky exact-child obligation. The in-memory single-CLI slot may be
 * cleared when its promise settles, but this fence blocks every later manager
 * command until the same kernel child is independently proved gone.
 */
function setNativeCliFence(verb, error, pending) {
  const runtime = requireNativeScene('native CLI fence')
  const pid = Number.isInteger(error?.pid)
    ? error.pid
    : (Number.isInteger(pending?.pid) ? pending.pid : null)
  let kernelIdentity = pending?.kernelIdentity ?? null
  if (pid !== null && kernelIdentity === null) {
    const fresh = nativeCliKernelFacts(pid)
    if (fresh.status === 'alive') kernelIdentity = fresh.birth
  }
  runtime.cliFence = { verb, pid, kernelIdentity, at: now(), reason: String(error?.message ?? 'NOT_QUIESCED') }
  appendNote('native-cli-unquiesced', { verb, pid, reason: runtime.cliFence.reason })
}

/** Fresh terminal state of one recorded managed-Host kernel identity. */
function nativeHostIdentityState(identity) {
  const fresh = nativeCliKernelFacts(identity.pid)
  if (fresh.status === 'gone') return 'gone'
  if (fresh.status === 'unknown') return 'unknown'
  return fresh.birth === identity.kernelIdentity ? 'alive' : 'different'
}

/** Fresh fence verdict; a proven gone/reused child is the only way to lift it. */
function refreshNativeCliFence() {
  const runtime = requireNativeScene('native CLI fence')
  const fence = runtime.cliFence
  if (fence === undefined) return { state: 'clear', pid: null }
  const kernel = fence.pid === null ? null : nativeCliKernelFacts(fence.pid)
  const decision = classifyNativeCliFence({ fence, kernel })
  if (decision.state === 'clear') {
    runtime.cliFence = undefined
    appendNote('native-cli-fence-released', { pid: fence.pid, verb: fence.verb })
  }
  return decision
}

/** Capture the ownership facts of ONE Worker-owned Client/shell PID. */
function captureNativeClientIdentity(pid, { requireScratch, scratch }) {
  const snapshot = nativeProcessSnapshot(pid)
  if (snapshot === null) {
    throw new Error(`NATIVE_CLIENT_IDENTITY_UNPROVEN: process ${String(pid)} is not a readable live process`)
  }
  let observedScratch = null
  if (requireScratch) {
    observedScratch = processEnvironmentValue(pid, 'SPLIT_PROCESS_SCRATCH')
    if (typeof observedScratch !== 'string' || observedScratch !== scratch) {
      throw new Error(`NATIVE_CLIENT_IDENTITY_UNPROVEN: process ${String(pid)} does not carry this Scene's scratch`)
    }
  }
  return { pid, uid: snapshot.uid, birth: snapshot.birth, command: snapshot.command, scratch: observedScratch }
}

/**
 * Fresh ownership verdict for one registered native process. A different
 * kernel birth means the numeric PID was reused: our process is gone and the
 * new process is never signalled.
 */
function nativeRegisteredProcessState(registered) {
  if (typeof readKernelProcess !== 'function') return { state: 'unknown', reason: 'KERNEL_IDENTITY_UNAVAILABLE' }
  let kernel
  try {
    kernel = readKernelProcess(registered.pid)
  } catch {
    return { state: 'unknown', reason: 'KERNEL_READ_FAILED' }
  }
  const liveness = classifyRegisteredProcessLiveness({
    kernel,
    birth: registered.birth,
    readSnapshot: () => readNativeClientSnapshot({
      pid: registered.pid,
      requireScratch: registered.scratch !== null,
      readSnapshot: nativeProcessSnapshot,
      readEnvironment: processEnvironmentValue,
    }),
    rereadKernel: () => readKernelProcess(registered.pid),
  })
  if (liveness.state !== 'alive') return liveness
  const snapshot = liveness.snapshot
  const observed = {
    pid: registered.pid,
    uid: snapshot.uid,
    birth: snapshot.birth,
    scratch: snapshot.scratch,
    entry: snapshot.command,
  }
  const decision = classifyNativeClientOwnership({
    registered: {
      pid: registered.pid,
      uid: registered.uid,
      birth: registered.birth,
      scratch: registered.scratch,
      entry: registered.command,
    },
    observed,
    sceneRoot: scene.workDir,
    uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
  })
  return decision.owned ? { state: 'owned' } : { state: 'unowned', reason: decision.reason }
}

/** The complete (newline-terminated) official Client records; a half line is ignored. */
function readCompleteClientRecords(recordFile) {
  const text = readFileSync(recordFile, 'utf8')
  const end = text.endsWith('\n') ? text.length - 1 : text.lastIndexOf('\n')
  if (end < 0) return []
  const records = []
  for (const [index, line] of text.slice(0, end).split('\n').entries()) {
    if (line === '') continue
    try {
      records.push(JSON.parse(line))
    } catch (error) {
      throw new Error(`the official Client record line ${String(index + 1)} is invalid JSON: ${boundedError(error)}`)
    }
  }
  return records
}

/** The fixed instance registry path of this reservation's scope. */
function nativeInstanceRegistryPath(reservation) {
  return join(reservation.dshHome, 'run', 'dsh-pi-tui', reservation.scopeId, 'instance.json')
}

/** Strictly read this scope's instance registry; malformed data is unverifiable. */
function readNativeInstanceRegistry(reservation) {
  const path = nativeInstanceRegistryPath(reservation)
  let value
  try {
    value = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
  if (value === null || typeof value !== 'object') return null
  if (value.scopeId !== reservation.scopeId) return null
  if (!Number.isInteger(value.hostPid) || value.hostPid <= 0) return null
  if (typeof value.instanceId !== 'string' || value.instanceId === '') return null
  if (typeof value.buildId !== 'string' || value.buildId === '') return null
  return value
}

/**
 * Bind one manager-named Host PID to the official authenticated identity. A
 * Client's own `host-authenticated` record is preferred; the official instance
 * registry plus a fresh kernel re-read is the fallback. An unknown identity is
 * never converted into an owned one.
 */
function findNativeHostIdentity(pid, reservation) {
  let kernel
  try {
    kernel = readKernelProcess(pid)
  } catch {
    return null
  }
  if (kernel.kind !== 'alive') return null
  const kernelIdentity = serializeKernelIdentity(kernel.identity)
  for (const client of receipt.clients ?? []) {
    if (typeof client.recordFile !== 'string' || client.recordFile === '') continue
    let records
    try {
      records = readCompleteClientRecords(client.recordFile)
    } catch {
      continue
    }
    for (const record of records) {
      if (record?.m4a0 !== 'host-authenticated') continue
      const host = record.host
      if (host === null || typeof host !== 'object') continue
      if (host.hostPid !== pid || host.scopeId !== reservation.scopeId) continue
      // An old host-authenticated record must not authenticate a new process
      // that reused the numeric PID. Compare the schema-specific kernel birth.
      if (!nativeIdentityRecordMatches(host, kernel.identity)) continue
      if (typeof host.instanceId !== 'string' || host.instanceId === '') continue
      if (typeof host.buildId !== 'string' || host.buildId === '') continue
      return {
        pid,
        scopeId: host.scopeId,
        instanceId: host.instanceId,
        kernelIdentity,
        buildId: host.buildId,
        source: 'official-client-auth-record',
      }
    }
  }
  const registry = readNativeInstanceRegistry(reservation)
  if (registry !== null && registry.hostPid === pid && nativeIdentityRecordMatches(registry, kernel.identity)) {
    return {
      pid,
      scopeId: registry.scopeId,
      instanceId: registry.instanceId,
      kernelIdentity,
      buildId: registry.buildId,
      source: 'official-registry-and-kernel-verified',
    }
  }
  return null
}

/** The real Linux user runtime, proven by lstat before any daemon CLI uses it. */
function verifiedLinuxRuntimeDir(uid) {
  const path = `/run/user/${String(uid)}`
  let info
  try {
    info = lstatSync(path)
  } catch {
    return undefined
  }
  if (info.isSymbolicLink() || !info.isDirectory() || info.uid !== uid) return undefined
  return path
}

/** The real session-bus socket of the verified runtime, or undefined. */
function verifiedLinuxBusPath(runtimeDir, uid) {
  const path = join(runtimeDir, 'bus')
  let info
  try {
    info = lstatSync(path)
  } catch {
    return undefined
  }
  if (info.uid !== uid || !info.isSocket()) return undefined
  return path
}

/** The exact official daemon CLI installation this run may call. */
function nativeDaemonInstallation() {
  const runtime = requireNativeRuntime('daemon')
  const reservation = runtime.reservation
  if (process.platform === 'linux') {
    const runtimeDir = verifiedLinuxRuntimeDir(reservation.uid)
    if (runtimeDir === undefined) {
      throw new Error('NATIVE_SYSTEMD_USER_ENV_UNAVAILABLE: the verified /run/user/<uid> runtime directory is unavailable')
    }
    return {
      dshInvocation: scene.installation.dshInvocation,
      profileDir: scene.installation.profileDir,
      env: scene.installation.env,
      platform: 'linux',
      runtimeDir,
      busPath: verifiedLinuxBusPath(runtimeDir, reservation.uid) ?? null,
    }
  }
  return {
    dshInvocation: scene.installation.dshInvocation,
    profileDir: scene.installation.profileDir,
    env: scene.installation.env,
    platform: 'darwin',
    runtimeDir: null,
    busPath: null,
  }
}

/** The commit-point hooks of ONE official daemon CLI child. */
function nativeCliHooks(verb, { mutating = true, recordOperation = true } = {}) {
  if (!recordOperation) return {}
  return {
    onIssued: ({ at }) => {
      const record = nativeRuntime.record
      nativeRuntime.record = {
        ...record,
        lifecycle: mutating ? 'mutating' : record.lifecycle,
        lastOperation: { verb, phase: 'ISSUED', pid: null, exitCode: null, signal: null, at },
      }
      writeReceipt({ native: nativeRuntime.record })
    },
    onSpawned: ({ pid, at }) => {
      if (nativeRuntime?.cliPending !== undefined) {
        nativeRuntime.cliPending.pid = pid
        const kernel = nativeCliKernelFacts(pid)
        if (kernel.status === 'alive') nativeRuntime.cliPending.kernelIdentity = kernel.birth
      }
      const record = nativeRuntime.record
      nativeRuntime.record = {
        ...record,
        lastOperation: { ...(record.lastOperation ?? { verb, at }), verb, pid },
      }
      writeReceipt({ native: nativeRuntime.record })
    },
    onExited: ({ exitCode, signal, at }) => {
      const record = nativeRuntime.record
      nativeRuntime.record = {
        ...record,
        lastOperation: {
          verb,
          phase: 'EXITED',
          pid: record.lastOperation?.pid ?? null,
          exitCode,
          signal,
          at,
        },
      }
      writeReceipt({ native: nativeRuntime.record })
    },
    onNotQuiesced: ({ pid, at }) => {
      const record = nativeRuntime.record
      nativeRuntime.record = {
        ...record,
        lastOperation: {
          verb,
          phase: 'UNKNOWN',
          pid,
          exitCode: null,
          signal: null,
          at,
        },
      }
      writeReceipt({ native: nativeRuntime.record })
    },
  }
}

/** Execute ONE fixed daemon verb through the scene-level cancellation scope. */
async function executeNativeDaemonVerb(verb, { mutating = true, abortSignal, recordOperation = true, autostart } = {}) {
  const runtime = requireNativeRuntime(`daemon ${verb}`)
  return await runFixedDaemonVerb({
    installation: nativeDaemonInstallation(),
    verb,
    ...(autostart === true ? { autostart: true } : {}),
    // Business commands share the Scene cancellation scope; the dedicated
    // cleanup sequence owns its own scope so an earlier abort cannot silently
    // skip the official stop/uninstall.
    abortSignal: abortSignal ?? runtime.abortController.signal,
    hooks: nativeCliHooks(verb, { mutating, recordOperation }),
  })
}

/**
 * The ONE official CLI owner. Every real child (including read-only `status`)
 * enters the same in-flight slot and the same sticky terminal fence before it
 * spawns. A closed lifecycle is re-checked after every async precondition;
 * cleanup verbs may pass `allowClosed` because the cleanup itself is the owner
 * of the closing lifecycle.
 */
async function runNativeCli(verb, { mutating = true, abortSignal, recordOperation = true, allowClosed = false, autostart } = {}) {
  const runtime = requireNativeRuntime(`daemon ${verb}`)
  return await runOwnedNativeCli({
    slot: runtime,
    verb,
    allowClosed,
    lifecycleClosed,
    refreshFence: () => refreshNativeCliFence(),
    setFence: (failedVerb, error) => setNativeCliFence(failedVerb, error, runtime.cliPending),
    execute: async action => await executeNativeDaemonVerb(action, { mutating, abortSignal, recordOperation, autostart }),
  })
}

/**
 * The Process Scene's status-derived authenticated identity. The official
 * management command performs the product's own authenticated handshake; the
 * Supervisor re-proves the answer belongs to THIS reservation's manager
 * MainPID and the published registry/kernel material. An Upgrade Scene keeps
 * its existing official Client-record proof unchanged.
 */
function statusNativeHostIdentity(status, reservation, inspection) {
  if (scene?.kind !== 'process') return null
  if (status.host !== 'ready' || status.manager !== reservation.manager
    || status.unit !== reservation.unitName || !Number.isInteger(status.pid)) return null
  if (inspection.mainPid !== status.pid) return null
  let files
  try {
    files = readScopeFiles(scene.installation.dshHome, reservation.scopeId)
  } catch {
    return null
  }
  if (files.registry.hostPid !== status.pid
    || files.registry.scopeId !== reservation.scopeId
    || files.registry.buildId !== scene.scope.buildId) {
    return null
  }
  try {
    assertPublishedHostMatchesKernel(files.registry, 'native status Host')
  } catch {
    return null
  }
  const kernel = readKernelProcess(status.pid)
  if (kernel.kind !== 'alive') return null
  return {
    pid: status.pid,
    scopeId: reservation.scopeId,
    instanceId: files.registry.instanceId,
    kernelIdentity: serializeKernelIdentity(kernel.identity),
    buildId: scene.scope.buildId,
    source: 'official-registry-and-kernel-verified',
  }
}

/**
 * Read the real manager/profile/Host facts and fold them into the ONE native
 * receipt. A status query is only attempted when the raw observation is safe to
 * query; helper unverifiability never authorizes a manager mutation.
 */
async function observeNativeService({ runStatus = true, lifecycle } = {}) {
  const runtime = requireNativeRuntime('verify')
  const reservation = runtime.reservation
  const inspection = await runtime.adapter.inspectManagedService(reservation)
  const kernel = inspection.mainPid === null ? null : nativeKernelFacts(inspection.mainPid)
  let status = null
  const canQueryStatus = runStatus
    && !lifecycleClosed
    && inspection.file !== 'foreign'
    && inspection.file !== 'unverifiable'
    && inspection.managerState !== 'unknown'
  if (canQueryStatus) {
    try {
      const result = await runNativeCli('status', { mutating: false, recordOperation: false })
      status = parseManagedDaemonStatus(result.stdout)
    } catch (error) {
      appendNote('native-status-unavailable', { code: error?.code ?? boundedError(error) })
    }
  }
  let identity = null
  if (status !== null
    && status.host === 'ready'
    && status.manager === reservation.manager
    && status.unit === reservation.unitName
    && Number.isInteger(status.pid)) {
    identity = findNativeHostIdentity(status.pid, reservation)
    if (identity === null) identity = statusNativeHostIdentity(status, reservation, inspection)
  }
  const authenticatedHost = identity === null
    ? null
    : { ready: true, pid: identity.pid, scopeId: identity.scopeId, instanceId: identity.instanceId }
  const observation = classifyManagedInspection({
    reservation,
    history: { everObservedInstalled: runtime.record.everObservedInstalled },
    inspection,
    authenticatedHost,
    kernel,
    verifiedAt: now(),
  })
  let record = applyServiceObservation(runtime.record, observation, lifecycle === undefined ? {} : { lifecycle })
  if (identity !== null && observation.authenticatedHostReady) {
    record = { ...record, hostIdentities: mergeHostIdentityLedger(record.hostIdentities, identity) }
  }
  // A business pre-cleanup observation that completes after the lifecycle
  // closed must not overwrite the cleanup-owned live receipt. The cleanup
  // observation is the only late writer allowed.
  if (!nativeObservationCommitAllowed({ lifecycleClosed, cleanupOwned: lifecycle === 'cleaning' })) {
    return { reservation, observation: record.observed }
  }
  writeNativeRecord(record)
  return { reservation, observation: record.observed }
}

/**
 * The ONE idempotent native cleanup. Official stop/uninstall are attempted only
 * for a strictly owned service of this run; unknown/foreign state goes straight
 * to the helper, which must re-prove ownership before it acts.
 */
async function cleanupNativeManagedService(reason) {
  if (nativeCleanupPromise !== undefined) return await nativeCleanupPromise
  nativeCleanupPromise = (async () => {
    if (!isNativeScene() || nativeRuntime === undefined || nativeRuntime.reservation === undefined) {
      return { clean: true, reason: 'no-native-reservation' }
    }
    const runtime = nativeRuntime
    const reservation = runtime.reservation
    runtime.cleanupStarted = true
    runtime.abortController.abort()
    const pending = runtime.cliPending
    if (pending !== undefined) {
      let rejection
      await pending.promise.catch(error => { rejection = error })
      const unquiesced = isNativeDaemonUnquiesced(rejection)
      if (unquiesced !== null) setNativeCliFence(pending.verb, unquiesced, pending)
      runtime.cliPending = undefined
      await Promise.resolve()
    }
    const mutationDrain = await waitForOwnedMutation({
      mutation: runtime.mutationPending,
      timeoutMs: MUTATING_HELPER_GRACE_MS,
    })
    if (!mutationDrain.settled) {
      // The helper may still commit a manager file change. No manager cleanup
      // and no root removal may run; keep the Scene NOT_QUIESCED.
      writeNativeRecord({
        ...runtime.record,
        lifecycle: 'unverifiable',
        cleanup: {
          attempted: true,
          officialStop: 'not-attempted',
          officialUninstall: 'not-attempted',
          fallback: 'not-attempted',
          reason: 'NATIVE_MUTATION_NOT_QUIESCED',
        },
      })
      return { clean: false, reason: 'NATIVE_MUTATION_NOT_QUIESCED' }
    }
    const fence = refreshNativeCliFence()
    const cliFence = fence.state === 'clear' ? null : fence
    const cleanupAbort = new AbortController()
    const result = await cleanupNativeService({
      reservation,
      record: runtime.record,
      adapter: runtime.adapter,
      cliFence,
      observe: async () => (await observeNativeService({ runStatus: false, lifecycle: 'cleaning' })).observation,
      runOfficialVerb: async verb => await runNativeCli(verb, {
        mutating: false,
        abortSignal: cleanupAbort.signal,
        recordOperation: false,
        allowClosed: true,
      }),
      writeRecord: record => writeNativeRecord(record),
      readRecord: () => runtime.record,
      probeKernel: async pid => (pid === null ? null : nativeKernelFacts(pid)),
      probeHostKernel: identity => nativeHostIdentityState(identity),
      probeClients: async () => (receipt.clients ?? []).map(client => ({
        label: String(client.label),
        gone: nativeRegisteredClientGone(client),
      })),
      verifiedAt: now(),
    })
    if (!result.clean) {
      appendNote('native-cleanup-failed', { reason: result.reason })
    }
    return result
  })()
  return await nativeCleanupPromise
}

/** Whether one registered native Client process set is proven gone. */
function nativeRegisteredClientGone(client) {
  const identities = client.nativeOs
  if (identities === undefined) return false
  for (const registered of [...(identities.business ?? []), ...(identities.shell === null ? [] : [identities.shell])]) {
    const state = nativeRegisteredProcessState(registered)
    if (state.state === 'unknown' || state.state === 'owned' || state.state === 'unowned') return false
  }
  return true
}

/**
 * Native-only compensation for a dead Worker: terminate ONLY registered PIDs
 * whose uid, kernel birth, command and run-owned scratch still prove ownership.
 * Never a process group, never a name pattern, never an unregistered PID.
 */
async function reclaimNativeClients(reason) {
  if (!isNativeScene()) return
  const problems = []
  for (const client of receipt.clients ?? []) {
    const identities = client.nativeOs
    if (identities === undefined) {
      problems.push(`${String(client.label)}: no native OS identity was registered`)
      continue
    }
    const registered = [...(identities.business ?? []), ...(identities.shell === null ? [] : [identities.shell])]
    for (const identity of registered) {
      const state = nativeRegisteredProcessState(identity)
      if (state.state === 'gone') continue
      if (state.state !== 'owned') {
        problems.push(`${String(client.label)}: PID ${String(identity.pid)} is not provably this run's process (${String(state.reason ?? state.state)})`)
        continue
      }
      try {
        process.kill(identity.pid, 'SIGTERM')
      } catch {
        continue
      }
      const deadline = Date.now() + TERM_GRACE_MS
      while (Date.now() < deadline && nativeRegisteredProcessState(identity).state === 'owned') {
        await sleep(50)
      }
      if (nativeRegisteredProcessState(identity).state === 'owned') {
        try { process.kill(identity.pid, 'SIGKILL') } catch { /* already gone */ }
        const killDeadline = Date.now() + KILL_GRACE_MS
        while (Date.now() < killDeadline && nativeRegisteredProcessState(identity).state === 'owned') {
          await sleep(50)
        }
      }
      const after = nativeRegisteredProcessState(identity)
      if (after.state === 'owned') {
        problems.push(`${String(client.label)}: PID ${String(identity.pid)} survived TERM/KILL`)
      } else if (after.state === 'unknown') {
        problems.push(`${String(client.label)}: PID ${String(identity.pid)} cannot be proven gone (${String(after.reason)})`)
      }
    }
    // Complete official JSONL records may name a replacement PID that never
    // reached a REPORT. A live one is unproven ownership, never silently clean.
    if (typeof client.recordFile === 'string' && existsSync(client.recordFile)) {
      try {
        const reported = new Set(registered.map(value => value.pid))
        for (const record of readCompleteClientRecords(client.recordFile)) {
          if (record?.m4a0 !== 'client-started' && record?.m4a0 !== 'ready') continue
          if (!Number.isInteger(record.pid) || record.pid <= 0) continue
          if (reported.has(record.pid)) continue
          let kernel = { kind: 'unknown' }
          if (typeof readKernelProcess === 'function') {
            try {
              kernel = readKernelProcess(record.pid)
            } catch {
              kernel = { kind: 'unknown' }
            }
          }
          const recordLiveness = classifyKernelLiveness(kernel)
          if (recordLiveness.state === 'alive') {
            problems.push(`${String(client.label)}: live official record PID ${String(record.pid)} has no registered OS identity`)
          } else if (recordLiveness.state === 'unknown') {
            problems.push(`${String(client.label)}: official record PID ${String(record.pid)} cannot be proven terminated (${String(recordLiveness.reason)})`)
          }
        }
      } catch (error) {
        problems.push(`${String(client.label)}: official records are unreadable (${boundedError(error)})`)
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`${reason}: native Client reclaim failed: ${problems.join('; ')}`)
  }
}

function publicInstallation(installation) {
  return {
    workDir: installation.workDir,
    dshHome: installation.dshHome,
    profileDir: installation.profileDir,
    profilePackage: installation.profilePackage,
    entries: installation.entries,
    anchor: installation.anchor,
    base: installation.base,
    scratch: installation.scratch,
  }
}

/** The durable receipt projection: roots/build facts, never the spawn environment. */
function receiptInstallation(installation) {
  const { env: _env, ...baseFacts } = installation.base ?? {}
  return { ...publicInstallation(installation), base: baseFacts }
}

function installedPackageFacts(packageRoot, expectedVersion, targetDshVersion, label) {
  const root = realpathSync(packageRoot)
  const manifest = readJson(join(root, 'package.json'), `${label} package.json`)
  if (manifest.name !== EXPECTED_PACKAGE_NAME) {
    throw new Error(`${label}: installed package name is ${String(manifest.name)}`)
  }
  if (expectedVersion !== undefined && manifest.version !== expectedVersion) {
    throw new Error(`${label}: installed package version ${String(manifest.version)} != expected ${expectedVersion}`)
  }
  const hostEntry = realpathSync(join(root, 'dist', 'local-host.mjs'))
  const clientEntry = realpathSync(join(root, 'dist', 'local-client.mjs'))
  return {
    packageRoot: root,
    version: manifest.version,
    buildId: productionBuildId(root, targetDshVersion),
    payloadHash: installedPayloadHash(root),
    entries: { host: hostEntry, client: clientEntry },
  }
}

function assertPairReceipt(pair, expectedPairSha) {
  if (expectedPairSha === null || typeof expectedPairSha !== 'object') {
    throw new Error('INPUT_UNQUALIFIED: BOOTSTRAP_UPGRADE requires expectedPairSha')
  }
  if (expectedPairSha.old !== pair.old.sha256 || expectedPairSha.new !== pair.new.sha256) {
    throw new Error('INPUT_UNQUALIFIED: INPUT_PAIR_CHANGED (INVALID_TEST_PAIRING, not a product regression): '
      + 'the Supervisor re-read different old/new package bytes than the Worker preflight')
  }
}

/**
 * A side-by-side package runs as a REAL installed package, but its declared
 * `@deepseek-ai/*` peers belong to the ONE isolated DSH runtime anchored by the
 * harness. Link only those peer packages into the side directory; the side
 * payload itself is never copied or rewritten. This is the same peer closure the
 * official profile runner supplies to the active profile install.
 */
function linkSideBuildRuntimePeers(sideDir, installation, packageRoot) {
  const targetDir = join(sideDir, 'node_modules', '@deepseek-ai')
  mkdirSync(targetDir, { recursive: true })
  // The isolated harness's hidden pnpm hoist carries the exact DSH family the
  // anchor install resolved. Link exactly the peer packages this side payload
  // declares; the payload itself and its dependency closure are untouched.
  const hoistDir = join(installation.harnessDir, 'node_modules', '.pnpm', 'node_modules', '@deepseek-ai')
  if (!existsSync(hoistDir)) {
    throw new Error(`the isolated DSH harness has no @deepseek-ai family closure at ${hoistDir}`)
  }
  const manifest = readJson(join(packageRoot, 'package.json'), 'side package.json')
  const names = Object.keys(manifest.peerDependencies ?? {}).filter(name => name.startsWith('@deepseek-ai/'))
  for (const name of names) {
    const linkPath = join(targetDir, name.slice('@deepseek-ai/'.length))
    if (existsSync(linkPath)) continue
    const source = join(hoistDir, name.slice('@deepseek-ai/'.length))
    if (!existsSync(source)) {
      throw new Error(`the isolated DSH harness does not carry the declared peer ${name}`)
    }
    symlinkSync(realpathSync(source), linkPath, 'dir')
  }
}

async function installProfilePackage(tarball) {
  const before = existsSync(scene.installation.profilePackage)
    ? installedPayloadHash(realpathSync(scene.installation.profilePackage))
    : undefined
  installInProgress = true
  writeReceipt({ install: { inProgress: true, completed: false, startedAt: now(), completedAt: undefined } })
  try {
    const installEnv = installCacheEnvironment(scene.installation.env, scene.installCacheRoot)
    installPlugin(scene.installation.dshInvocation, tarball, scene.installation.harnessDir, installEnv, false)
    const facts = installedPackageFacts(
      join(scene.installation.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui'),
      undefined,
      scene.pair.targetDshVersion,
      'active profile',
    )
    if (before !== undefined && before === facts.payloadHash) {
      throw new Error('the active profile package payload did not change after the official install')
    }
    installInProgress = false
    writeReceipt({ install: { inProgress: false, completed: true, startedAt: receipt.install?.startedAt, completedAt: now() } })
    return facts
  } catch (error) {
    installInProgress = false
    writeReceipt({ install: { inProgress: false, completed: false, failedAt: now() } })
    throw error
  }
}

/**
 * Bootstrap the ONE immutable single-package process Scene.
 *
 * The Worker's preflight facts are NOT trusted: this process re-reads the real
 * candidate bytes, the exact DSH pin and the SHA256 before it creates a root,
 * installs anything or starts a Host. The install uses the existing bundled
 * single-package provisioning, and the read-only product scope authority
 * publishes the exact scope/seat BEFORE the first Host can exist.
 */
async function handleBootstrapProcess(message) {
  await modulesReady
  if (scene !== undefined) throw new Error('BOOTSTRAP_PROCESS: scene already exists')
  if (!Number.isInteger(message.workerPid) || message.workerPid <= 0
    || !Number.isInteger(message.workerPpid) || message.workerPpid <= 0) {
    throw new Error('INPUT_UNQUALIFIED: BOOTSTRAP_PROCESS requires real workerPid and workerPpid')
  }
  if (typeof message.sceneId !== 'string' || message.sceneId === '') {
    throw new Error('INPUT_UNQUALIFIED: BOOTSTRAP_PROCESS requires a sceneId')
  }
  if (typeof message.expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(message.expectedSha256)) {
    throw new Error('INPUT_UNQUALIFIED: BOOTSTRAP_PROCESS requires the expected candidate SHA256')
  }
  const tmpBase = validateTmpBase(message.tmpBase)
  if (message.independentDaemon !== undefined
    && message.independentDaemon !== 'plain'
    && message.independentDaemon !== 'held-work') {
    throw new Error('INPUT_UNQUALIFIED: BOOTSTRAP_PROCESS independentDaemon must be plain or held-work')
  }
  if (message.independentDaemon !== undefined && message.browser === true) {
    throw new Error('INPUT_UNQUALIFIED: BOOTSTRAP_PROCESS independentDaemon and browser are mutually exclusive')
  }
  independentDaemonSceneMode = message.independentDaemon
  if (message.browser !== undefined && message.browser !== true) {
    throw new Error('INPUT_UNQUALIFIED: BOOTSTRAP_PROCESS browser intent must be omitted or true')
  }
  if (message.native !== undefined && message.native !== 'systemd' && message.native !== 'launchd') {
    throw new Error('INPUT_UNQUALIFIED: BOOTSTRAP_PROCESS native intent must be systemd or launchd')
  }
  const nativeIntent = message.native === 'systemd' || message.native === 'launchd'
  if (nativeIntent && (message.browser === true || message.independentDaemon !== undefined)) {
    throw new Error('INPUT_UNQUALIFIED: BOOTSTRAP_PROCESS native and browser/independentDaemon intents are mutually exclusive')
  }
  if (message.workload !== undefined) {
    if (message.workload !== 'held-work' && message.workload !== 'host-default-environment') {
      throw new Error('INPUT_UNQUALIFIED: BOOTSTRAP_PROCESS workload must be held-work or host-default-environment')
    }
    if (!nativeIntent) throw new Error('INPUT_UNQUALIFIED: BOOTSTRAP_PROCESS workload requires the native intent')
  }
  nativeProcessWorkloadMode = message.workload
  processBrowserIntent = message.browser === true
  if (processBrowserIntent) {
    accountBrowserModule = await import(pathToFileURL(join(SUPERVISOR_DIR, 'split-process-account-browser.mjs')).href)
    accountBrowserModule.assertAccountBrowserInput()
    browserModule = await import(pathToFileURL(join(SUPERVISOR_DIR, 'split-process-browser.mjs')).href)
    webBrowserModule = await import(pathToFileURL(join(SUPERVISOR_DIR, 'split-process-web-browser.mjs')).href)
  }
  // The resource owner mirrors the Worker wrapper's canonical-input contract: a
  // symlink alias is refused BEFORE any receipt, root or install exists. The
  // historical validators keep resolving aliases for their other consumers.
  if (tmpBase !== message.tmpBase) {
    throw new Error(`INPUT_UNQUALIFIED: BOOTSTRAP_PROCESS requires a canonical tmpBase, not a symlink alias: ${message.tmpBase} -> ${tmpBase}`)
  }
  // Native admission and platform-helper loading happen BEFORE the Scene root,
  // Profile install or any manager IO. The explicit opt-in is part of the
  // admission: without it the real current-user manager is never touched. The
  // Darwin branch runs the EXISTING fixed U4 preflight and uses the account
  // home it proved; the Worker never performs a second manager check.
  let nativeAdmission
  let nativeAdapter
  nativeAccountHome = undefined
  nativeAdmittedUid = undefined
  if (nativeIntent) {
    if (message.native === 'systemd' && process.env.SPLIT_PROCESS_MANAGED_HOST_ISOLATED !== '1') {
      throw new Error('NATIVE_SYSTEMD_USER_ENV_UNAVAILABLE: set SPLIT_PROCESS_MANAGED_HOST_ISOLATED=1 to consent to scoped current-user manager operations')
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    nativeAdmission = nativeBootstrapAdmission({ policy: 'native', manager: message.native, platform: process.platform, uid })
    if (nativeAdmission.manager === 'launchd') {
      const helper = await import(pathToFileURL(nativeManagerHelperPath('launchd')).href)
      const admitted = await helper.preflightLaunchdTestEnvironment()
      nativeAccountHome = admitted.accountHome
      nativeAdmittedUid = admitted.uid
    }
    nativeAdapter = await loadNativeManagerAdapter(nativeAdmission.manager)
  }
  initReceipt(tmpBase, { pid: message.workerPid, ppid: message.workerPpid }, {
    kind: 'process',
    sceneId: message.sceneId,
    parentRunId: typeof message.parentRunId === 'string' && message.parentRunId !== '' ? message.parentRunId : undefined,
    installation: undefined,
    scope: undefined,
    installFacts: undefined,
    processClients: [],
    publicLaunches: [],
    publicHosts: [],
    processNativeOperations: [],
    qualificationHelpers: [],
    installationMutation: undefined,
  })
  let root
  let installation
  let scope
  let installFacts
  try {
    processCandidate = inspectImmutableSplitCandidate(message.tarball)
    if (processCandidate.candidateSha256 !== message.expectedSha256) {
      throw codedInputError('INPUT_CANDIDATE_CHANGED',
        'the Supervisor re-read different candidate bytes than the Worker preflight')
    }
    // The run root is the ONE directory this Supervisor will later remove; its
    // name makes the provenance of a retained root unmistakable.
    assertLifecycleOpen('BOOTSTRAP_PROCESS before the Scene root')
    // The shared download cache is account-level state, not a Scene resource:
    // it is validated before the root/install/Host exists and is never removed
    // by Scene cleanup. Only this explicit Process branch opts in.
    const installCacheRoot = prepareInstallCache({
      tmpBase,
      override: process.env.SPLIT_VITEST_PNPM_CACHE_ROOT,
      candidateTarballs: [processCandidate.tarball],
    })
    root = createTestTempDir('dsh-split-process-foundation.', tmpBase)
    scene = { kind: 'process', workDir: root }
    installInProgress = true
    appendNote('bootstrap-root-created', { sceneRoot: root })
    writeReceipt({
      phase: 'PROCESS_BOOTSTRAP_ROOT_CREATED',
      sceneRoot: root,
      candidate: {
        tarball: processCandidate.tarball,
        sha256: processCandidate.candidateSha256,
        version: processCandidate.manifest?.version,
        manifestPin: processCandidate.manifestPin,
        dshVersion: processCandidate.targetDshVersion,
        stat: processCandidate.stat,
      },
      install: { inProgress: true, completed: false, startedAt: now(), completedAt: undefined },
    })
    // A synchronous real installer runs here. The external bootstrap-install
    // probe window is this durable in-progress receipt plus the real installer
    // process tree; no artificial delay is inserted.
    installation = createSplitSmokeProfile({
      tarball: processCandidate.tarball,
      targetDshVersion: processCandidate.targetDshVersion,
      workDir: root,
      clientPlatformProvisioning: 'bundled',
      installCacheRoot,
    })
    assertImmutableSplitCandidateUnchanged(processCandidate)
    if (process.env.SPLIT_VITEST_PROCESS_FAILURE_POINT === 'after-profile-install') {
      // Negative control: the real installation completed and the Supervisor
      // must fail closed BEFORE any Host exists, then remove its own root.
      throw new Error('SPLIT_VITEST_INTENTIONAL_FAILURE: setup failed after the profile install')
    }
    installFacts = installedPackageFacts(
      installation.profilePackage,
      processCandidate.manifest?.version,
      processCandidate.targetDshVersion,
      'process profile',
    )
    scope = materializeBuild(inspectInstalledProfileScope({
      dshHome: installation.dshHome,
      profileDir: installation.profileDir,
      packageRoot: installFacts.packageRoot,
      dshVersion: processCandidate.targetDshVersion,
    }), installFacts.packageRoot)
    if (scope.buildId !== installFacts.buildId) {
      throw new Error('the read-only installed scope does not name the installed package build')
    }
    processScope = scope
    initializeAcpScopeReservation(scope)
    scene = { kind: 'process', workDir: root, installation, installFacts, scope, native: nativeIntent }
    if (nativeIntent) {
      // One single-candidate Scene: the reservation's build fact is the real
      // installed build, never a fabricated old/new pair.
      nativeRuntime = {
        manager: nativeAdmission.manager,
        adapter: nativeAdapter,
        reservation: undefined,
        record: undefined,
        currentProfile: { role: 'single', installGeneration: 1, ...installFacts },
        cliPending: undefined,
        cliFence: undefined,
        mutationPending: undefined,
        cleanupStarted: false,
        abortController: new AbortController(),
      }
      if (nativeProcessWorkloadMode === 'held-work') {
        nativeProcessWorkload = { mode: 'held-work', ...prepareIndependentDaemonHeldWork(root, installation) }
      } else if (nativeProcessWorkloadMode === 'host-default-environment') {
        nativeProcessWorkload = prepareHostDefaultEnvironmentWorkload(root, installation)
      }
    }
    if (independentDaemonSceneMode === 'held-work') {
      independentDaemonFixtureFacts = prepareIndependentDaemonHeldWork(root, installation)
    }
    installInProgress = false
    writeReceipt({
      phase: 'INSTALL_COMPLETE',
      install: { inProgress: false, completed: true, startedAt: receipt.install?.startedAt, completedAt: now() },
      installation: {
        ...receiptInstallation(installation),
        profilePackage: installation.profilePackage,
        clientPlatformProvisioning: installation.clientPlatformProvisioning,
      },
      scope: {
        scopeId: scope.scopeId,
        buildId: scope.buildId,
        bundleVersion: scope.bundleVersion,
        dshVersion: scope.dshVersion,
        hostSeat: hostSeatDescriptor(scope.scopeId),
        qualificationSeat: qualificationSeatDescriptor(scope.scopeId, installation.dshHome),
      },
      installFacts,
    })
  } catch (error) {
    installInProgress = false
    nativeRuntime = undefined
    nativeProcessWorkload = undefined
    let cleanupError
    if (root !== undefined) {
      try {
        rmSync(root, { recursive: true, force: true })
        scene = undefined
      } catch (removeError) {
        cleanupError = boundedError(removeError)
      }
    }
    writeReceipt({
      phase: cleanupError === undefined ? 'ABORTED_CLEAN' : 'NOT_QUIESCED',
      errorName: boundedError(error),
      cleanupError,
      install: { inProgress: false, completed: false, failedAt: now() },
    })
    throw error
  }
  if (disconnected || process.connected !== true) {
    await cleanup('worker-disconnected-during-bootstrap')
    return undefined
  }
  writeReceipt({ phase: 'SCENE_READY' })
  return {
    workDir: root,
    candidate: {
      tarball: processCandidate.tarball,
      candidateSha256: processCandidate.candidateSha256,
      version: processCandidate.manifest?.version,
      manifestPin: processCandidate.manifestPin,
      targetDshVersion: processCandidate.targetDshVersion,
    },
    installation: publicInstallation(installation),
    scope: {
      scopeId: scope.scopeId,
      buildId: scope.buildId,
      bundleVersion: scope.bundleVersion,
      dshVersion: scope.dshVersion,
      hostSeat: hostSeatDescriptor(scope.scopeId),
      qualificationSeat: qualificationSeatDescriptor(scope.scopeId, installation.dshHome),
    },
    ...(independentDaemonSceneMode === undefined ? {} : {
      independentDaemon: {
        mode: independentDaemonSceneMode,
        ...(independentDaemonFixtureFacts ?? {}),
      },
    }),
    ...(nativeIntent ? { native: { manager: nativeAdmission.manager } } : {}),
    ...(nativeProcessWorkload === undefined ? {} : { nativeWorkload: nativeProcessWorkerWorkload(nativeProcessWorkload) }),
  }
}

async function handleBootstrapUpgrade(message) {
  await modulesReady
  if (scene !== undefined) throw new Error('BOOTSTRAP_UPGRADE: scene already exists')
  if (!Number.isInteger(message.workerPid) || message.workerPid <= 0
    || !Number.isInteger(message.workerPpid) || message.workerPpid <= 0) {
    throw new Error('INPUT_UNQUALIFIED: BOOTSTRAP_UPGRADE requires real workerPid and workerPpid')
  }
  if (typeof message.sceneId !== 'string' || message.sceneId === '') {
    throw new Error('INPUT_UNQUALIFIED: BOOTSTRAP_UPGRADE requires a sceneId')
  }
  const policy = message.policy ?? 'default'
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  const admission = nativeBootstrapAdmission({ policy, manager: message.manager, platform: process.platform, uid })
  // The fixed platform helper is loaded BEFORE any Scene root, Profile install
  // or manager call. A default Scene never reaches this branch or this import.
  const nativeAdapter = admission.native
    ? await loadNativeManagerAdapter(admission.manager)
    : undefined
  installInProgress = true
  const tmpBase = validateTmpBase(message.tmpBase)
  initReceipt(tmpBase, { pid: message.workerPid, ppid: message.workerPpid }, {
    kind: 'upgrade',
    sceneId: message.sceneId,
    parentRunId: typeof message.parentRunId === 'string' && message.parentRunId !== '' ? message.parentRunId : undefined,
    native: null,
  })
  let root
  let pair
  let installation
  let c1Work
  let oldProfile
  let currentProfile
  try {
    pair = inspectSplitUpgradePair(message.oldTgz, message.newTgz, { policy })
    assertPairReceipt(pair, message.expectedPairSha)
    // The account-level download cache is validated after the real pair
    // receipt and before any Scene root, install or manager mutation. The
    // Upgrade lifecycle uses the same shared qualifier as the Process branch,
    // but admits BOTH real candidate input directories.
    const installCacheRoot = prepareInstallCache({
      tmpBase,
      override: process.env.SPLIT_VITEST_PNPM_CACHE_ROOT,
      candidateTarballs: [pair.old.path, pair.new.path],
    })
    root = createTestTempDir('upgrade-scene-', tmpBase)
    scene = { kind: 'upgrade', workDir: root, pair, installCacheRoot, sideOld: undefined, sideNew: undefined, profileInstall: undefined }
    if (nativeAdapter !== undefined) {
      nativeRuntime = {
        manager: admission.manager,
        adapter: nativeAdapter,
        reservation: undefined,
        record: undefined,
        currentProfile: undefined,
        cliPending: undefined,
        cliFence: undefined,
        mutationPending: undefined,
        cleanupStarted: false,
        abortController: new AbortController(),
      }
    }
    appendNote('bootstrap-root-created', { sceneRoot: root })
    writeReceipt({
      phase: 'UPGRADE_BOOTSTRAP_ROOT_CREATED',
      sceneRoot: root,
      pair: {
        old: { path: pair.old.path, version: pair.old.version, sha256: pair.old.sha256, manifestPin: pair.old.manifestPin },
        new: { path: pair.new.path, version: pair.new.version, sha256: pair.new.sha256, manifestPin: pair.new.manifestPin },
        targetDshVersion: pair.targetDshVersion,
        policy: pair.policy,
      },
      install: { inProgress: true, completed: false, startedAt: now(), completedAt: undefined },
    })
    installation = createSplitSmokeProfile({
      tarball: pair.old.path,
      targetDshVersion: pair.targetDshVersion,
      workDir: root,
      clientPlatformProvisioning: 'legacy-preseed',
      installCacheRoot,
    })
    c1Work = writeC1WorkFixture(installation.profileDir, root)
    oldProfile = installedPackageFacts(installation.profilePackage, pair.old.version, pair.targetDshVersion, 'old profile')
    currentProfile = { role: 'old', installGeneration: 1, ...oldProfile }
    if (nativeRuntime !== undefined) nativeRuntime.currentProfile = currentProfile
    scene = { kind: 'upgrade', workDir: root, pair, installation, installCacheRoot, c1Work, sideOld: undefined, sideNew: undefined, profileInstall: oldProfile }
  } catch (error) {
    installInProgress = false
    let cleanupError
    if (root !== undefined) {
      try {
        rmSync(root, { recursive: true, force: true })
        scene = undefined
      } catch (removeError) {
        cleanupError = boundedError(removeError)
      }
    }
    writeReceipt({
      phase: 'NOT_QUIESCED',
      errorName: boundedError(error),
      cleanupError,
      install: { inProgress: false, completed: false, failedAt: now() },
    })
    throw error
  }
  installInProgress = false
  writeReceipt({
    phase: 'INSTALL_COMPLETE',
    install: { inProgress: false, completed: true, startedAt: receipt.install?.startedAt, completedAt: now() },
    profile: { old: oldProfile, current: currentProfile },
  })
  if (disconnected || process.connected !== true) {
    await cleanup('worker-disconnected-during-bootstrap')
    return undefined
  }
  writeReceipt({
    phase: 'SCENE_READY',
    profile: { old: oldProfile, current: currentProfile },
  })
  return {
    workDir: root,
    pair,
    installation: publicInstallation(installation),
    c1Work: { patchPath: c1Work.patchPath },
    oldProfile,
    ...(nativeRuntime === undefined ? {} : { native: { manager: nativeRuntime.manager } }),
  }
}

async function handleUpgradeInstallSide(message, role) {
  if (scene?.kind !== 'upgrade') throw new Error('UPGRADE_INSTALL_SIDE: no upgrade scene')
  if (role !== 'old' && role !== 'new') throw new Error(`UPGRADE_INSTALL_SIDE: unknown role ${String(role)}`)
  assertSplitUpgradePairStillQualified(scene.pair)
  const dir = join(scene.workDir, role === 'old' ? 'side-old' : 'side-new')
  installInProgress = true
  writeReceipt({
    phase: role === 'old' ? 'SIDE_OLD_INSTALL_STARTED' : 'SIDE_NEW_INSTALL_STARTED',
    notes: [...(receipt?.notes ?? []), { event: `${role}-side-install-started`, detail: { dir }, at: now() }],
    install: { inProgress: true, completed: false, startedAt: now(), completedAt: undefined },
  })
  let facts
  try {
    const installEnv = installCacheEnvironment(scene.installation.env, scene.installCacheRoot)
    const packageRoot = installSideBuild(
      dir,
      scene.pair[role].path,
      installEnv,
      scene.pair.targetDshVersion,
      { legacyClientPeers: role === 'old' },
    )
    facts = installedPackageFacts(packageRoot, scene.pair[role].version, scene.pair.targetDshVersion, `side-${role}`)
    linkSideBuildRuntimePeers(dir, scene.installation, packageRoot)
    if (role === 'old') scene.sideOld = facts
    else {
      if (scene.sideOld !== undefined && scene.sideOld.version === facts.version && scene.sideOld.buildId === facts.buildId) {
        throw new Error('INPUT_UNQUALIFIED: INPUT_PAIR_BUILD_ID_EQUAL (INVALID_TEST_PAIRING, not a product regression): '
          + 'the same-SemVer native pair produced identical production build ids')
      }
      scene.sideNew = facts
    }
    installInProgress = false
    writeReceipt({
      install: { inProgress: false, completed: true, startedAt: receipt.install?.startedAt, completedAt: now() },
      sideBuilds: {
        ...(receipt.sideBuilds ?? {}),
        [role]: { packageRoot: facts.packageRoot, version: facts.version, buildId: facts.buildId, payloadHash: facts.payloadHash },
      },
      phase: role === 'old' ? 'SIDE_OLD_INSTALLED' : 'SIDE_NEW_INSTALLED',
    })
    return facts
  } catch (error) {
    installInProgress = false
    writeReceipt({ install: { inProgress: false, completed: false, failedAt: now() }, phase: 'NOT_QUIESCED', errorName: boundedError(error) })
    throw error
  }
}

async function handleUpgradeInstallNewProfileForReload() {
  if (scene?.kind !== 'upgrade') throw new Error('UPGRADE_INSTALL_NEW_PROFILE_FOR_RELOAD: no upgrade scene')
  if (nativeRuntime !== undefined) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_FOR_RELOAD: a native Scene installs Profiles through installManagedProfile')
  }
  if (activeHost === undefined) throw new Error('UPGRADE_INSTALL_NEW_PROFILE_FOR_RELOAD: no active Host')
  if (activeHost.source !== 'side-old' || scene.sideOld === undefined) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_FOR_RELOAD: the active Host must run from the side-old package root')
  }
  const sideOldRelative = relative(scene.sideOld.packageRoot, activeHost.entryRealpath)
  if (sideOldRelative === '' || sideOldRelative === '..' || sideOldRelative.startsWith(`..${sep}`)) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_FOR_RELOAD: the active Host entry is outside the side-old package')
  }
  assertSplitUpgradePairStillQualified(scene.pair)
  const sideOldHashBefore = installedPayloadHash(scene.sideOld.packageRoot)
  if (sideOldHashBefore !== scene.sideOld.payloadHash) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_FOR_RELOAD: the side-old payload changed')
  }
  const hostPidBefore = activeHost.child.pid
  const pgidBefore = hostPgid(activeHost)
  if (!pidAlive(hostPidBefore) || !processGroupAlive(pgidBefore)) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_FOR_RELOAD: the active Host is not alive before the profile update')
  }
  const statusBefore = await queryHostStatus(activeHost)
  const identityBefore = safeIdentity(statusBefore.localHost)
  const facts = await installProfilePackage(scene.pair.new.path)
  if (process.env.SPLIT_VITEST_UPGRADE_HOST_EXIT_AFTER_PROFILE_INSTALL === '1') {
    // Test-harness negative control for the fresh-liveness contract: the
    // install succeeded, but the owned Host disappears before the post-install
    // status check. This must be observed as a failure, never papered over by
    // the cached ready record.
    await terminateHost(activeHost, 'injected-host-exit-during-profile-install')
  }
  if (activeHost.exited || activeHost.child.exitCode !== null || activeHost.child.signalCode !== null
    || !pidAlive(hostPidBefore) || !processGroupAlive(pgidBefore)) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_FOR_RELOAD: the active Host exited during the profile update')
  }
  const statusAfter = await queryHostStatus(activeHost)
  assertIdentityKept(safeIdentity(statusAfter.localHost), identityBefore, 'UPGRADE_INSTALL_NEW_PROFILE_FOR_RELOAD')
  const sideOldHashAfter = installedPayloadHash(scene.sideOld.packageRoot)
  if (sideOldHashAfter !== sideOldHashBefore) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_FOR_RELOAD: the official install modified the live side-old payload')
  }
  scene.profileInstall = facts
  writeReceipt({ profile: { ...(receipt.profile ?? {}), newForReload: facts }, phase: 'NEW_PROFILE_INSTALLED_FOR_RELOAD' })
  return facts
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

async function handleUpgradeInstallNewProfileWhileActive(message) {
  if (scene?.kind !== 'upgrade') throw new Error('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: no upgrade scene')
  if (nativeRuntime !== undefined) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: a native Scene installs Profiles through installManagedProfile')
  }
  if (scene.liveUpgradeInstalled === true) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: pair.new was already installed while active')
  }
  const handle = activeHost
  if (handle === undefined || handle.hostId !== message?.hostId) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: unknown or inactive Host')
  }
  if (handle.source !== 'profile' || handle.generation !== 1 || handle.scenario !== 'active-profile-upgrade') {
    throw new Error(
      `UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: requires generation-1 profile Host running active-profile-upgrade (got source=${String(handle.source)} gen=${String(handle.generation)} scenario=${String(handle.scenario)})`,
    )
  }
  if (scene.profileInstall?.version !== scene.pair.old.version) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: profile is not on pair.old before live install')
  }
  assertSplitUpgradePairStillQualified(scene.pair)
  assertLifecycleOpen('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE')
  const oldRealpath = realpathSync(scene.installation.profilePackage)
  const oldPayloadHash = installedPayloadHash(oldRealpath)
  if (oldPayloadHash !== scene.profileInstall.payloadHash) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: installed profile payload does not match recorded pair.old payloadHash')
  }
  const oldEntryRealpath = realpathSync(join(oldRealpath, 'dist', 'local-host.mjs'))
  if (oldEntryRealpath !== handle.entryRealpath) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: active Host entry does not match installed profile package')
  }
  const assertHeldTurnStillPending = () => {
    const eventsPath = join(handle.workRoot, 'events.jsonl')
    if (!existsSync(eventsPath)) {
      throw new Error('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: no C1 event log exists for the active Host')
    }
    const c1Events = readFileSync(eventsPath, 'utf8')
      .split('\n')
      .filter(line => line.trim() !== '')
      .map(line => JSON.parse(line))
    const heldEvent = c1Events.find(event => event.kind === 'long-turn-held')
    if (heldEvent === undefined) {
      throw new Error('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: no held Turn observed before live install')
    }
    const releasedAlready = c1Events.some(
      event => event.kind === 'long-turn-released' && event.sessionId === heldEvent.sessionId,
    )
    if (releasedAlready) {
      throw new Error('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: held Turn already released before live install')
    }
    return heldEvent
  }
  const heldEventBefore = assertHeldTurnStillPending()
  const hostPidBefore = handle.child.pid
  const pgidBefore = hostPgid(handle)
  const birthBefore = readHostStarttime(hostPidBefore)
  if (!pidAlive(hostPidBefore) || !processGroupAlive(pgidBefore) || birthBefore === undefined) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: active Host is not alive or has no readable kernel birth before live install')
  }
  const statusBefore = await queryHostStatus(handle)
  // Re-check lifecycle, active Host identity/birth, payload, pair and held Turn
  // immediately before the synchronous official installer after the last await.
  assertLifecycleOpen('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE')
  if (activeHost !== handle || handle.exited || handle.child.exitCode !== null || handle.child.signalCode !== null
    || !pidAlive(hostPidBefore) || !processGroupAlive(pgidBefore) || readHostStarttime(hostPidBefore) !== birthBefore) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: active Host changed or exited before live install admission')
  }
  assertSplitUpgradePairStillQualified(scene.pair)
  if (realpathSync(scene.installation.profilePackage) !== oldRealpath
    || installedPayloadHash(oldRealpath) !== scene.profileInstall.payloadHash) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: profile package changed before live install admission')
  }
  const heldEventAtSink = assertHeldTurnStillPending()
  if (heldEventAtSink.sessionId !== heldEventBefore.sessionId || heldEventAtSink.attempt !== heldEventBefore.attempt) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: held Turn identity changed before live install admission')
  }
  const identityBefore = safeIdentity(statusBefore.localHost)
  const rootOwnerBefore = statusBefore.rootRuntimeOwner
  if (rootOwnerBefore?.state !== 'active' || typeof rootOwnerBefore?.fiberUid !== 'number') {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: active Host has no verified rootRuntimeOwner before live install')
  }
  const oldOwnerSha = sha256File(join(oldRealpath, 'dist', 'host-runtime-owner.mjs'))
  const oldPrefsSha = sha256File(join(oldRealpath, 'dist', 'preferences.mjs'))
  const facts = await installProfilePackage(scene.pair.new.path)
  if (handle.exited || handle.child.exitCode !== null || handle.child.signalCode !== null
    || !pidAlive(hostPidBefore) || !processGroupAlive(pgidBefore)) {
    throw new Error('UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: active Host exited during live profile install')
  }
  const statusAfter = await queryHostStatus(handle)
  assertIdentityKept(safeIdentity(statusAfter.localHost), identityBefore, 'UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE')
  if (statusAfter.rootRuntimeOwner?.state !== 'active' || statusAfter.rootRuntimeOwner?.fiberUid !== rootOwnerBefore.fiberUid) {
    throw new Error(
      `UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: rootRuntimeOwner changed during live install (${JSON.stringify(rootOwnerBefore)} -> ${JSON.stringify(statusAfter.rootRuntimeOwner)})`,
    )
  }
  const newRealpath = realpathSync(scene.installation.profilePackage)
  const newOwnerSha = sha256File(join(newRealpath, 'dist', 'host-runtime-owner.mjs'))
  const newPrefsSha = sha256File(join(newRealpath, 'dist', 'preferences.mjs'))
  const ownerBytesChanged = newOwnerSha !== oldOwnerSha
  const preferencesBytesChanged = newPrefsSha !== oldPrefsSha
  if (!ownerBytesChanged || !preferencesBytesChanged) {
    throw new Error(
      `UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE: expected changed installed owner and preferences bytes (ownerChanged=${String(ownerBytesChanged)}, prefsChanged=${String(preferencesBytesChanged)})`,
    )
  }
  scene.profileInstall = facts
  scene.liveUpgradeInstalled = true
  const result = {
    ...facts,
    oldRealpath,
    newRealpath,
    ownerBytesChanged,
    preferencesBytesChanged,
  }
  writeReceipt({
    profile: { ...(receipt.profile ?? {}), newWhileActive: result },
    phase: 'NEW_PROFILE_INSTALLED_WHILE_ACTIVE',
  })
  return result
}

async function handleUpgradeActivateNewProfileAfterStop() {
  if (scene?.kind !== 'upgrade') throw new Error('UPGRADE_ACTIVATE_NEW_PROFILE_AFTER_STOP: no upgrade scene')
  if (nativeRuntime !== undefined) {
    throw new Error('UPGRADE_ACTIVATE_NEW_PROFILE_AFTER_STOP: a native Scene installs Profiles through installManagedProfile')
  }
  if (activeHost !== undefined) throw new Error('UPGRADE_ACTIVATE_NEW_PROFILE_AFTER_STOP: a Host is still active')
  const first = hosts[0]
  if (first === undefined || first.generation !== 1) {
    throw new Error('UPGRADE_ACTIVATE_NEW_PROFILE_AFTER_STOP: no old Profile Host generation was recorded')
  }
  if (!first.exited || first.exitResult?.code !== 0 || first.exitResult?.signal !== null) {
    throw new Error('UPGRADE_ACTIVATE_NEW_PROFILE_AFTER_STOP: the old Host was not officially stopped')
  }
  for (const handle of hosts) await assertHostGroupGone(handle, 'UPGRADE_ACTIVATE_NEW_PROFILE_AFTER_STOP')
  assertSplitUpgradePairStillQualified(scene.pair)
  const facts = await installProfilePackage(scene.pair.new.path)
  scene.profileInstall = facts
  writeReceipt({ profile: { ...(receipt.profile ?? {}), new: facts }, phase: 'NEW_PROFILE_ACTIVATED' })
  return facts
}


/** The ONE durable native reservation, written BEFORE any native install/start. */
async function handleNativeReserveManagedService() {
  const runtime = requireNativeScene('NATIVE_RESERVE_MANAGED_SERVICE')
  if (runtime.reservation !== undefined) {
    throw new Error('NATIVE_RESERVE_MANAGED_SERVICE: the managed service is already reserved')
  }
  const nativeProcess = scene.kind === 'process'
  // A Process Scene has no seed Host: the canonical installed scope and build
  // were already proved by bootstrap. An Upgrade Scene keeps its real seed
  // exit/pair obligations unchanged.
  let scopeId
  if (nativeProcess) {
    if (processScope === undefined) throw new Error('NATIVE_RESERVE_MANAGED_SERVICE: the process scope is not recorded')
    scopeId = processScope.scopeId
    if (hosts.length !== 0) {
      throw new Error('NATIVE_RESERVE_MANAGED_SERVICE: a single-candidate Process Scene records no Host generation')
    }
  } else {
    const seed = hosts[0]
    scopeId = seed?.ready?.localHost?.scopeId
    if (typeof scopeId !== 'string' || scopeId === '') {
      throw new Error('NATIVE_RESERVE_MANAGED_SERVICE: the seed Host published no official scope identity')
    }
    for (const handle of hosts) await assertHostGroupGone(handle, 'NATIVE_RESERVE_MANAGED_SERVICE')
  }
  await assertSceneHostSeatFree('NATIVE_RESERVE_MANAGED_SERVICE')
  const current = runtime.currentProfile
  if (current === undefined) throw new Error('NATIVE_RESERVE_MANAGED_SERVICE: the current Profile install is not recorded')
  const targetDshVersion = nativeProcess ? processCandidate.targetDshVersion : scene.pair.targetDshVersion
  const packageRoot = realpathSync(scene.installation.profilePackage)
  const installedBuildId = productionBuildId(packageRoot, targetDshVersion)
  const installedPayload = installedPayloadHash(packageRoot)
  const profileBuildIdMatch = installedBuildId === current.buildId && installedPayload === current.payloadHash
  if (nativeProcess) {
    // Real Process admission only: no active Host and the installed Profile
    // build/payload must match the bootstrap receipt. The seat is already read
    // by assertSceneHostSeatFree above; no synthetic scene projection.
    if (activeHost !== undefined) {
      throw new Error('NATIVE_HOST_STILL_ACTIVE: a Host is still active before the Process native reservation')
    }
    if (!profileBuildIdMatch) {
      throw new Error('NATIVE_INSTALLED_BUILD_UNVERIFIED: the installed Profile build does not match this run receipt')
    }
  } else {
    const hostFacts = hosts.map(handle => ({
      generation: handle.generation,
      exited: handle.exited,
      exitCode: handle.exitResult?.code ?? null,
      exitSignal: handle.exitResult?.signal ?? null,
      groupGone: !processGroupAlive(hostPgid(handle)),
    }))
    assertManagedReservationScene({
      kind: scene.kind,
      policy: scene.pair.policy,
      manager: runtime.manager,
      selectedManager: runtime.manager,
      activeHost: activeHost !== undefined,
      hosts: hostFacts,
      seatFree: true,
      profileBuildIdMatch,
    })
  }
  // The shared transaction asks the helper, classifies the raw facts and then
  // durably writes the single receipt BEFORE the Worker is acknowledged.
  const result = await executeNativeServiceReservation({
    reservationInput: {
      manager: runtime.manager,
      uid: nativeAdmittedUid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined),
      accountHome: nativeAccountHome ?? realpathSync(userInfo().homedir),
      profileRealpath: realpathSync(scene.installation.profileDir),
      dshHome: realpathSync(scene.installation.dshHome),
      scopeId,
      oldBuildId: current.buildId,
      sceneId: receipt.sceneId,
      parentRunId: receipt.parentRunId ?? null,
    },
    adapter: runtime.adapter,
    writeDurable: async record => {
      assertLifecycleOpen('NATIVE_RESERVE_MANAGED_SERVICE')
      runtime.reservation = record.reservation
      runtime.record = record
      writeReceipt({ phase: 'NATIVE_SERVICE_RESERVED', native: record })
    },
    verifiedAt: now(),
  })
  return { reservation: result.reservation, observation: result.observation }
}

/** Read the real manager/Profile/Host facts; never a Worker-provided identity. */
async function handleNativeVerifyManagedService() {
  requireNativeRuntime('NATIVE_VERIFY_MANAGED_SERVICE')
  return await observeNativeService({ runStatus: true })
}

/** Execute ONE fixed official daemon verb through the single CLI slot. */
async function handleNativeRunProfileDaemon(message) {
  const runtime = requireNativeRuntime('NATIVE_RUN_PROFILE_DAEMON')
  const verb = message.verb
  if (!['status', 'install', 'start', 'restart', 'stop', 'uninstall', 'enable', 'disable', 'logs'].includes(verb)) {
    throw new Error(`NATIVE_RUN_PROFILE_DAEMON: unsupported daemon verb ${String(verb)}`)
  }
  if (message.expectExitFailure !== undefined && message.expectExitFailure !== true) {
    throw new Error('INPUT_UNQUALIFIED: NATIVE_RUN_PROFILE_DAEMON expectExitFailure must be omitted or true')
  }
  if (message.autostart !== undefined && message.autostart !== true) {
    throw new Error('INPUT_UNQUALIFIED: NATIVE_RUN_PROFILE_DAEMON autostart must be omitted or true')
  }
  const autostart = message.autostart === true
  if (autostart && verb !== 'install') {
    throw new Error('INPUT_UNQUALIFIED: NATIVE_RUN_PROFILE_DAEMON autostart is admitted only for install')
  }
  if (autostart && (scene.kind !== 'process' || runtime.manager !== 'launchd')) {
    throw new Error('INPUT_UNQUALIFIED: NATIVE_RUN_PROFILE_DAEMON autostart requires a native Process launchd Scene')
  }
  const expectExitFailure = message.expectExitFailure === true
  if (runtime.cliPending !== undefined) {
    throw new Error(`NATIVE_CLI_BUSY: daemon ${String(runtime.cliPending.verb)} is still in flight`)
  }
  const previousFence = refreshNativeCliFence()
  if (previousFence.state !== 'clear') {
    throw new Error(`NATIVE_CLI_NOT_QUIESCED: a previous daemon child is not proven reaped (${previousFence.state}, pid ${String(previousFence.pid)})`)
  }
  const nativeProcess = scene.kind === 'process'
  const readOnly = verb === 'status' || verb === 'logs'
  if (!readOnly) {
    const verified = await observeNativeService({ runStatus: false })
    const decision = allowNativeMutation({
      reservation: runtime.reservation,
      observation: verified.observation,
      verb,
      cliBusy: false,
    })
    if (!decision.allowed) {
      throw new Error(`NATIVE_DAEMON_NOT_ADMITTED: daemon ${verb} refused (${String(decision.reason)})`)
    }
  }
  let result
  try {
    result = await runNativeCli(verb, { mutating: !readOnly, autostart })
    // Every successful official mutation is verified against the real manager
    // before the Worker receives the exit facts; a pure read already is its own
    // observation.
    if (!readOnly) await observeNativeService({ runStatus: true })
    // Restore the original Upgrade status -> raw receipt observation. The new
    // Process status and the bounded logs read do not take this extra step.
    else if (verb === 'status' && !nativeProcess) await observeNativeService({ runStatus: false })
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    const unquiesced = isNativeDaemonUnquiesced(error)
    const topCode = unquiesced !== null ? 'NOT_QUIESCED' : error?.code
    // The ONE explicit negative-control path: the official child really exited
    // nonzero. Only the real terminal facts are returned; timeout, signalled,
    // spawn failure, an unsettled child or a manager fence never qualifies.
    const exitedNonzero = expectExitFailure
      && unquiesced === null
      && error?.code === 'NATIVE_DAEMON_FAILED'
      && Number.isInteger(error?.exitCode)
      && error.exitCode !== 0
      && error?.signal === null
      && typeof error?.stdout === 'string'
      && typeof error?.stderr === 'string'
    const terminalPhase = topCode === 'NATIVE_DAEMON_CANCELLED' && error?.issued !== false
      ? 'CANCELLED'
      : topCode === 'NATIVE_DAEMON_TIMEOUT' || topCode === 'NOT_QUIESCED'
        || topCode === 'NATIVE_DAEMON_SPAWN_FAILED'
        ? 'UNKNOWN'
        : undefined
    if (terminalPhase !== undefined && runtime.record?.lastOperation !== undefined && runtime.record.lastOperation !== null) {
      runtime.record = {
        ...runtime.record,
        lastOperation: { ...runtime.record.lastOperation, phase: terminalPhase },
      }
      writeReceipt({ native: runtime.record })
    }
    // A committed-but-unacknowledged command is never called "not executed":
    // re-read the real manager unless the CLI child itself is still unsettled.
    if (!lifecycleClosed && unquiesced === null) {
      let observeError
      try {
        await observeNativeService({ runStatus: false })
      } catch (readError) {
        observeError = readError
      }
      if (exitedNonzero && observeError === undefined) {
        if (verb === 'start' || verb === 'restart') {
          const fallback = livePublicHostPids()
          if (fallback.length > 0) {
            throw new Error(`NATIVE_DAEMON_FAILED: daemon ${verb} exited nonzero but a detached fallback Host is live: ${JSON.stringify(fallback)}`)
          }
        }
        return {
          exitCode: error.exitCode,
          stdout: error.stdout,
          stderr: error.stderr,
          expectedFailure: true,
        }
      }
      const combined = combineNativeFailures(error, observeError)
      throw combined === error ? error : combined
    }
    throw error
  }
}

/** Install the new or the old Profile through the official DSH command. */
async function handleNativeInstallManagedProfile(message) {
  const runtime = requireNativeRuntime('NATIVE_INSTALL_MANAGED_PROFILE')
  const role = message.role
  if (role !== 'new' && role !== 'old') {
    throw new Error(`NATIVE_INSTALL_MANAGED_PROFILE: unknown role ${String(role)}`)
  }
  const current = runtime.currentProfile
  if (current === undefined) throw new Error('NATIVE_INSTALL_MANAGED_PROFILE: the current Profile install is not recorded')
  if (role === 'new' && current.role !== 'old') {
    throw new Error('NATIVE_PROFILE_INSTALL_ORDER: a new Profile install requires the old Profile as current')
  }
  if (role === 'old' && current.role !== 'new') {
    throw new Error('NATIVE_PROFILE_INSTALL_ORDER: a rollback install requires the new Profile as current')
  }
  if (role === 'old') {
    const verified = await observeNativeService({ runStatus: false })
    // Linux may roll back over a strictly verified installed-inactive unit:
    // the product's verified restart adopts the current install. macOS must
    // recreate the LaunchAgent plist, so an installed job is refused.
    assertNativeRollbackAdmission({ manager: runtime.manager, observation: verified.observation })
  }
  // The lifecycle may have closed while the manager was read. Re-check
  // synchronously at the official install boundary, not only at dispatch entry.
  assertLifecycleOpen('NATIVE_INSTALL_MANAGED_PROFILE')
  const facts = await installProfilePackage(scene.pair[role].path)
  const installGeneration = current.installGeneration + 1
  try {
    assertNativeManagedProfileInstall({
      role,
      pair: scene.pair,
      oldBuildId: runtime.reservation.oldBuildId,
      installed: facts,
    })
  } catch (error) {
    // The official package install committed. Record the REAL installed facts
    // (never "not installed") and fail; the run cleanup reclaims the service.
    const committed = { role, installGeneration, ...facts }
    scene.profileInstall = facts
    runtime.currentProfile = committed
    writeReceipt({
      profile: { ...(receipt.profile ?? {}), current: committed },
      phase: 'NOT_QUIESCED',
      errorName: boundedError(error),
      notes: [...(receipt?.notes ?? []), { event: 'native-profile-install-committed', detail: { role, buildId: facts.buildId }, at: now() }],
    })
    throw error
  }
  const installed = { role, installGeneration, ...facts }
  scene.profileInstall = facts
  runtime.currentProfile = installed
  writeReceipt({
    profile: {
      ...(receipt.profile ?? {}),
      current: installed,
      ...(role === 'new' ? { new: facts } : { rollback: facts }),
    },
    phase: role === 'new' ? 'NATIVE_NEW_PROFILE_INSTALLED' : 'NATIVE_OLD_PROFILE_REINSTALLED',
  })
  return facts
}

/** The launchd-only, fixed user customization transaction. */
async function handleNativeCustomizeManagedService(message) {
  const runtime = requireNativeRuntime('NATIVE_CUSTOMIZE_MANAGED_SERVICE')
  if (runtime.manager !== 'launchd') {
    throw new Error('NATIVE_CUSTOMIZE_NOT_LAUNCHD: managed-service customization is launchd-only')
  }
  const customization = requireLaunchdCustomization(message.customization)
  if (typeof runtime.adapter.customizeManagedService !== 'function') {
    throw new Error('NATIVE_MANAGER_ADAPTER_INVALID: the launchd helper exposes no customizeManagedService')
  }
  const verified = await observeNativeService({ runStatus: false })
  const observation = verified.observation
  if (observation.file !== 'owned' || observation.ownerVerified !== true || observation.fileFacts === null) {
    throw new Error('NATIVE_CUSTOMIZE_UNOWNED: the managed plist is not strictly owned by this run')
  }
  if (observation.state !== 'installed-inactive' && observation.state !== 'managed-active') {
    throw new Error(`NATIVE_CUSTOMIZE_UNOWNED: the managed plist is not an installed definition (${observation.state})`)
  }
  if (runtime.record.fileIdentity === null) {
    throw new Error('NATIVE_CUSTOMIZE_UNOWNED: the managed plist has no recorded file identity')
  }
  assertLifecycleOpen('NATIVE_CUSTOMIZE_MANAGED_SERVICE')
  /**
   * The helper performs real manager/plist IO. Track the whole customize
   * transaction so disconnect cleanup either waits for its terminal state or
   * preserves the Scene as NOT_QUIESCED; it may never remove the root while the
   * helper can still commit.
   */
  let settleMutation
  const mutationTerminal = new Promise(resolve => { settleMutation = resolve })
  runtime.mutationPending = { verb: 'customize', promise: mutationTerminal }
  // If cleanup already timed out on this transaction, the late commit must not
  // erase its NOT_QUIESCED terminal state; keep the mutation facts but preserve
  // the cleanup reason and the unverifiable lifecycle.
  const commitCustomizeRecord = (next) => {
    const timedOut = runtime.cleanupStarted && runtime.record?.cleanup?.reason === 'NATIVE_MUTATION_NOT_QUIESCED'
    writeNativeRecord(timedOut
      ? { ...next, lifecycle: 'unverifiable', cleanup: runtime.record.cleanup }
      : next)
    return timedOut
  }
  /**
   * The helper already replaced the plist. Any result that does not prove this
   * run's owned definition and the returned file identity is an UNKNOWN commit,
   * never an EXITED success. The live and persistent records carry that state.
   */
  const uncertainCommit = (errorName, record = runtime.record) => {
    commitCustomizeRecord({
      ...record,
      lifecycle: 'unverifiable',
      lastOperation: { verb: 'customize', phase: 'UNKNOWN', pid: null, exitCode: null, signal: null, at: now() },
    })
    writeReceipt({ phase: 'NOT_QUIESCED', errorName })
  }
  try {
    let result
    try {
      result = await runtime.adapter.customizeManagedService({
        ...runtime.reservation,
        fileIdentity: runtime.record.fileIdentity,
      }, customization)
    } catch (error) {
      // The helper failed at an unknown point: it may or may not have replaced
      // the plist. Keep the live and persistent record uncertain.
      uncertainCommit(boundedError(error))
      throw error
    }
    const inspection = result?.observation
    if (inspection === undefined || inspection === null) {
      uncertainCommit('NATIVE_CUSTOMIZE_INVALID')
      throw new Error('NATIVE_CUSTOMIZE_INVALID: the helper returned no observation')
    }
    let nextObservation
    try {
      const kernel = inspection.mainPid === null ? null : nativeKernelFacts(inspection.mainPid)
      nextObservation = classifyManagedInspection({
        reservation: runtime.reservation,
        history: { everObservedInstalled: runtime.record.everObservedInstalled },
        inspection,
        kernel,
        verifiedAt: now(),
      })
    } catch (error) {
      // The raw helper observation cannot be classified at the commit boundary.
      uncertainCommit(boundedError(error))
      throw error
    }
    const record = applyServiceObservation(runtime.record, nextObservation)
    // Only a proven owned target of this run may be acknowledged. A classified
    // `unverifiable`/foreign/removed observation is a committed-but-unproven
    // customization, even when the helper returned an owned file identity.
    if (!isAcceptedCustomizedObservation(nextObservation)) {
      uncertainCommit('NATIVE_CUSTOMIZE_UNVERIFIABLE', record)
      throw new Error(`NATIVE_CUSTOMIZE_UNVERIFIABLE: the customized plist is not a proven owned definition (${nextObservation.state})`)
    }
    const returnedIdentity = result.fileIdentity
    const invalidIdentity = (message) => {
      // The helper may already have replaced the plist. Never present the old
      // identity as current; the live and persistent record both carry the
      // unverifiable committed state.
      uncertainCommit('NATIVE_CUSTOMIZE_IDENTITY_MISMATCH', record)
      throw new Error(`NATIVE_CUSTOMIZE_IDENTITY_MISMATCH: ${message}`)
    }
    if (returnedIdentity === null || returnedIdentity === undefined) {
      invalidIdentity('the helper returned no customized file identity')
    }
    if (typeof returnedIdentity.device !== 'string' || typeof returnedIdentity.inode !== 'string'
      || typeof returnedIdentity.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(returnedIdentity.sha256)) {
      invalidIdentity('the helper returned an invalid file identity')
    }
    if (record.fileIdentity === null
      || record.fileIdentity.device !== returnedIdentity.device
      || record.fileIdentity.inode !== returnedIdentity.inode
      || record.fileIdentity.sha256 !== returnedIdentity.sha256) {
      invalidIdentity('the receipt identity is not the observed customized file')
    }
    const committed = {
      ...record,
      lastOperation: { verb: 'customize', phase: 'EXITED', pid: null, exitCode: 0, signal: null, at: now() },
    }
    // The updated real file identity is durable in BOTH the live record and the
    // receipt before the Worker is acknowledged; a later status rebuild starts
    // from the committed identity, never the previous one.
    const timedOut = commitCustomizeRecord(committed)
    if (!timedOut) writeReceipt({ phase: 'NATIVE_SERVICE_CUSTOMIZED' })
    if (lifecycleClosed) {
      // The helper transaction already committed. The record above is the truth;
      // the Worker must not receive a success acknowledgement from a closing Scene.
      throw new Error('NATIVE_SCENE_CLOSED: the managed-plist customization committed while the Scene was closing')
    }
    return { reservation: runtime.reservation, observation: committed.observed }
  } finally {
    settleMutation()
    runtime.mutationPending = undefined
  }
}

/** Re-bind the Client entry to the CURRENT install receipt before any spawn. */
async function handleNativeCurrentProfile() {
  const runtime = requireNativeScene('NATIVE_CURRENT_PROFILE')
  const current = runtime.currentProfile
  if (current === undefined) {
    throw new Error('NATIVE_PROFILE_INSTALL_UNRECORDED: the current Profile install is not recorded')
  }
  const packageRoot = realpathSync(join(scene.installation.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui'))
  const manifest = readJson(join(packageRoot, 'package.json'), 'current profile package.json')
  const onDisk = {
    packageRoot,
    version: manifest.version,
    buildId: productionBuildId(packageRoot, scene.pair.targetDshVersion),
    payloadHash: installedPayloadHash(packageRoot),
    entries: {
      host: realpathSync(join(packageRoot, 'dist', 'local-host.mjs')),
      client: realpathSync(join(packageRoot, 'dist', 'local-client.mjs')),
    },
  }
  const verdict = classifyCurrentProfile({ receipt: current, current: onDisk })
  if (!verdict.current) {
    throw new Error(`${verdict.reason}: the current Profile package does not match this run's install receipt`)
  }
  return {
    packageRoot,
    version: onDisk.version,
    buildId: onDisk.buildId,
    payloadHash: onDisk.payloadHash,
    entries: onDisk.entries,
  }
}

const MCP_FIXTURE_MODES = new Set(['lifecycle', 'configuration'])
const EXTENSION_FIXTURE_MODES = new Set(['config', 'loader'])
const MCP_STDIO_MODES = ['healthy', 'fail', 'give-up', 'nonclosing']
const MCP_HTTP_FIXTURE_KIND = 'mcp-http-fixture'
const PROCESS_TEST_FIXTURE_ROOT = fileURLToPath(new URL('../../', import.meta.url))

function processFixtureSource(relativePath) {
  const source = join(PROCESS_TEST_FIXTURE_ROOT, relativePath)
  if (!existsSync(source)) throw new Error(`the test fixture source is missing: ${relativePath}`)
  return source
}

/** Copy one checked-in test fixture into a Scene-private 0600 file. */
function copySceneFixture(sourceRelative, target) {
  writeFileSync(target, readFileSync(processFixtureSource(sourceRelative)), { mode: 0o600, flag: 'wx' })
  return target
}

function requirePreparedMcpFixtures(mode, label) {
  if (processMcpFixtures === undefined || processMcpFixtures.mode !== mode) {
    throw new Error(`${label}: this Scene prepared no ${mode} MCP fixture set`)
  }
  return processMcpFixtures
}

/**
 * The exact MCP server overlay used by the lifecycle Host. It patches the ONE
 * candidate `mcp-manager` row through the existing C1 command-line overlay;
 * no second manager row and no production server is touched.
 */
function mcpLifecycleOverlay(fixtures) {
  const args = mode => fixtures.stdio.args[mode].map(argument => JSON.stringify(argument)).join(', ')
  const command = JSON.stringify(fixtures.stdio.command)
  return [
    '',
    '- id: mcp-manager',
    '  config:',
    '    servers:',
    '      fixture-stdio:',
    '        transport: stdio',
    `        command: ${command}`,
    `        args: [${args('healthy')}]`,
    '        enabled: true',
    '      fixture-http:',
    '        transport: streamable-http',
    `        url: ${JSON.stringify(fixtures.http.url)}`,
    '        enabled: true',
    '      fixture-disabled:',
    '        transport: stdio',
    `        command: ${command}`,
    `        args: [${args('healthy')}]`,
    '        enabled: false',
    '      fixture-credentials:',
    '        transport: stdio',
    `        command: ${command}`,
    `        args: [${args('healthy')}]`,
    '        enabled: true',
    '        env:',
    '          TOKEN: "${credential:MCP_TEST_MISSING}"',
    '      fixture-fail:',
    '        transport: stdio',
    `        command: ${command}`,
    `        args: [${args('fail')}]`,
    '        enabled: true',
    '        reconnect:',
    '          enabled: false',
    '      fixture-give-up:',
    '        transport: stdio',
    `        command: ${command}`,
    `        args: [${args('give-up')}]`,
    '        enabled: true',
    '        reconnect:',
    '          enabled: true',
    '          initialDelayMs: 1',
    '          maxDelayMs: 1',
    '          maxAttempts: 1',
    '      fixture-nonclosing:',
    '        transport: stdio',
    `        command: ${command}`,
    `        args: [${args('nonclosing')}]`,
    '        enabled: true',
    '        startupTimeoutMs: 5000',
    '        closeTimeoutMs: 120',
    '',
  ].join('\n')
}

/** The private patch-only bundle installed UNDER the USER layer. */
function mcpInheritedBundlePatch(fixtures) {
  const args = fixtures.stdio.args.healthy.map(argument => JSON.stringify(argument)).join(', ')
  return [
    '- id: mcp-manager',
    '  config:',
    '    servers:',
    '      inherited-fixture:',
    '        transport: stdio',
    `        command: ${JSON.stringify(fixtures.stdio.command)}`,
    `        args: [${args}]`,
    '        enabled: true',
    '',
  ].join('\n')
}

/**
 * Safe projection of the target `mcp-manager.servers` keys from a composed
 * config dump or the profile USER patch. The raw dump is never retained.
 */
function projectMcpServerKeys(text) {
  const keys = new Set()
  let inManager = false
  let serverIndent
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.replace(/\r$/u, '')
    const rowStart = /^- id:\s*(\S+)\s*$/u.exec(line)
    if (rowStart !== null) {
      inManager = rowStart[1] === 'mcp-manager'
      serverIndent = undefined
      continue
    }
    if (!inManager) continue
    const servers = /^(\s+)servers:\s*$/u.exec(line)
    if (servers !== null) {
      serverIndent = servers[1].length
      continue
    }
    if (serverIndent === undefined || line.trim() === '') continue
    const indent = line.length - line.trimStart().length
    if (indent <= serverIndent) {
      serverIndent = undefined
      continue
    }
    if (indent !== serverIndent + 2) continue
    const name = /^\s*([^\s:#][^:]*):\s*$/u.exec(line)
    if (name === null) continue
    keys.add(name[1].trim().replace(/^['"]|['"]$/gu, ''))
  }
  return [...keys]
}

function runConfigDump(args, label) {
  try {
    return execFileSync(scene.installation.dshInvocation[0],
      [...scene.installation.dshInvocation.slice(1), ...args], {
        cwd: scene.installation.profileDir,
        env: scene.installation.env,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: 180_000,
      })
  } catch (error) {
    throw new Error(`${label} failed: ${boundedErrorText(error)}`)
  }
}

/** Parse the private JSONL log this Supervisor owns. */
function readMcpFixtureRecords(logPath) {
  const text = readFileSync(logPath, 'utf8')
  const records = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    records.push(JSON.parse(line))
  }
  return records
}

async function startMcpHttpFixture({ dir, logPath }) {
  const script = join(dir, 'streamable-http.mjs')
  copySceneFixture('test/fixtures/mcp-servers/streamable-http.mjs', script)
  const child = spawn(process.execPath, [script, logPath], {
    cwd: dir,
    env: scene.installation.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  })
  const entryId = `mcp-http-fixture-${String(Date.now())}-${randomUUID().slice(0, 8)}`
  const handle = registerHelperHandle({
    entryId,
    kind: MCP_HTTP_FIXTURE_KIND,
    label: 'MCP Streamable HTTP fixture',
    child,
    dir,
  })
  const startedAt = Date.now()
  for (;;) {
    const ready = handle.records.find(record => record?.op === 'mcp-http-fixture'
      && record.state === 'listening' && typeof record.url === 'string')
    if (ready !== undefined) {
      return {
        url: ready.url,
        pid: child.pid,
        entryId,
        logPath,
        script,
      }
    }
    if (handle.exited) {
      throw new Error(`the MCP Streamable HTTP fixture exited before listening: ${JSON.stringify(handle.exitResult ?? null)}`)
    }
    if (Date.now() - startedAt > 60_000) {
      throw new Error('the MCP Streamable HTTP fixture did not report a real listen-ready record')
    }
    await sleep(25)
  }
}

async function stopMcpHttpFixture(http) {
  const handle = qualificationHelpers.find(entry => entry.entryId === http.entryId)
  if (handle === undefined) throw new Error('the MCP Streamable HTTP fixture helper is not registered')
  let exit = handle.exitResult
  if (handle.exited !== true) {
    handle.child.stdin.write('close\n')
    exit = await waitForEntryClose(handle, 'MCP Streamable HTTP fixture close', 30_000)
    await assertHostGroupGone(handle, 'MCP Streamable HTTP fixture close')
    if (exit.code !== 0 || exit.signal !== null) {
      throw new Error(`the MCP Streamable HTTP fixture did not close normally: ${JSON.stringify(exit)}`)
    }
    const records = readMcpFixtureRecords(http.logPath)
    if (records.some(record => record?.event === 'shutdown-timeout')) {
      throw new Error('the MCP Streamable HTTP fixture never completed its real close (shutdown-timeout)')
    }
    if (!records.some(record => record?.event === 'closed')) {
      throw new Error('the MCP Streamable HTTP fixture exited without a real closed record')
    }
    handle.finished = true
    handle.terminal = {
      outcome: 'helper',
      exit,
      markers: entryStderrMarkers(handle),
      stdoutBytes: 0,
      stderrBytes: 0,
    }
    syncQualificationHelpersReceipt()
  } else if (handle.finished !== true) {
    throw new Error(`the MCP Streamable HTTP fixture exited abnormally: ${JSON.stringify(handle.exitResult ?? null)}`)
  }
  return {
    entryId: handle.entryId,
    pid: handle.child.pid,
    exit: exit ?? { code: null, signal: null },
    closed: true,
  }
}

async function handlePrepareMcpFixtures(message) {
  requireProcessScene('PREPARE_MCP_FIXTURES')
  assertLifecycleOpen('PREPARE_MCP_FIXTURES')
  if (processInstallationMutation !== undefined) {
    throw codedInputError('INPUT_INSTALLATION_MUTATED', 'PREPARE_MCP_FIXTURES is not allowed under a mutated installation')
  }
  const mode = message.mode
  if (!MCP_FIXTURE_MODES.has(mode)) {
    throw codedInputError('INPUT_MCP_FIXTURE_MODE', `PREPARE_MCP_FIXTURES: unknown mode ${JSON.stringify(mode)}`)
  }
  if (processMcpFixtures !== undefined) {
    if (processMcpFixtures.mode !== mode) {
      throw new Error(`PREPARE_MCP_FIXTURES: this Scene already prepared the ${processMcpFixtures.mode} fixture set`)
    }
    return publicMcpFixtures(processMcpFixtures)
  }
  if (hosts.length > 0 || activeHost !== undefined) {
    throw new Error('PREPARE_MCP_FIXTURES: fixtures must be prepared before any Host generation')
  }
  if (processClients.length > 0) {
    throw new Error('PREPARE_MCP_FIXTURES: fixtures must be prepared before any Client')
  }
  const dir = join(scene.workDir, `mcp-fixtures-${mode}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  copySceneFixture('test/fixtures/mcp-servers/stdio.mjs', join(dir, 'stdio.mjs'))
  const logPath = join(dir, 'stdio-log.jsonl')
  writeFileSync(logPath, '', { mode: 0o600, flag: 'wx' })
  const httpLogPath = join(dir, 'http-log.jsonl')
  writeFileSync(httpLogPath, '', { mode: 0o600, flag: 'wx' })
  const pluginLogPath = join(dir, 'plugin-log.jsonl')
  writeFileSync(pluginLogPath, '', { mode: 0o600, flag: 'wx' })
  const stdio = {
    command: process.execPath,
    script: join(dir, 'stdio.mjs'),
    logPath,
    args: Object.fromEntries(MCP_STDIO_MODES.map(name => [
      name,
      [join(dir, 'stdio.mjs'), name, logPath],
    ])),
  }
  const fixtures = {
    mode,
    dir,
    stdio,
    pluginLogPath,
    ...(mode === 'lifecycle' ? { unregisterPath: join(dir, 'unregister.release') } : {}),
  }
  try {
    // The install mutation admission runs before this Scene owns any live
    // helper; the HTTP listener starts only after the installation action.
    if (mode === 'configuration') await prepareMcpInheritedBundle(fixtures)
    fixtures.http = await startMcpHttpFixture({ dir, logPath: httpLogPath })
    await processProbeHold('mcp-http-helper-ready', {
      httpPid: fixtures.http.pid,
      httpEntryId: fixtures.http.entryId,
      workerPid: receipt.worker?.pid,
      workerPpid: receipt.worker?.ppid,
      workerBirth: receipt.worker?.birth,
    })
  } catch (error) {
    if (fixtures.http !== undefined) {
      try {
        await stopMcpHttpFixture(fixtures.http)
      } catch (stopError) {
        throw new AggregateError([error, stopError], 'MCP fixture preparation failed and its HTTP helper cleanup also failed')
      }
    }
    throw error
  }
  processMcpFixtures = fixtures
  return publicMcpFixtures(fixtures)
}

async function prepareMcpInheritedBundle(fixtures) {
  await assertNoLiveMutationConsumers({ allowStableHost: false, label: 'PREPARE_MCP_FIXTURES configuration' })
  const packageName = '@dpt-test/mcp-inherited'
  const staging = join(fixtures.dir, 'inherited-bundle')
  mkdirSync(staging, { recursive: true, mode: 0o700 })
  writeFileSync(join(staging, 'cordis.patch.yml'), mcpInheritedBundlePatch(fixtures), { mode: 0o600 })
  writeFileSync(join(staging, 'package.json'), `${JSON.stringify({
    name: packageName,
    version: '1.0.0',
    private: false,
    description: 'Test-only private MCP inherited-config bundle',
    files: ['cordis.patch.yml'],
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    peerDependencies: { '@xmoon76/dsh-pi-tui': `^${scene.installFacts.version}` },
  }, undefined, 2)}\n`, { mode: 0o600 })
  const packDir = join(fixtures.dir, 'packed')
  mkdirSync(packDir, { recursive: true, mode: 0o700 })
  let packed
  try {
    packed = execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', packDir], {
      cwd: staging,
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch (error) {
    throw new Error(`the private MCP inherited bundle could not be packed: ${boundedErrorText(error)}`)
  }
  const files = JSON.parse(packed)
  if (!Array.isArray(files) || typeof files[0]?.filename !== 'string') {
    throw new Error('npm pack returned no file for the private MCP inherited bundle')
  }
  const tarball = join(packDir, files[0].filename)
  const install = await runTrackedOnce(scene.installation.dshInvocation,
    ['plugin', '--profile', 'pi-tui', 'add', tarball],
    scene.installation.profileDir, scene.installation.env,
    'install the private MCP inherited bundle', 300_000)
  if (install.terminal.exit.code !== 0 || install.terminal.exit.signal !== null) {
    throw new Error(`the private MCP inherited bundle installation failed: ${JSON.stringify(install.terminal.exit)}`)
  }
  const installedDir = join(scene.installation.profileDir, 'node_modules', ...packageName.split('/'))
  if (!existsSync(join(installedDir, 'package.json'))) {
    throw new Error('the official profile did not install the private MCP inherited bundle')
  }
  const userPatchPath = join(scene.installation.profileDir, 'cordis.patch.yml')
  const userBytes = existsSync(userPatchPath) ? readFileSync(userPatchPath, 'utf8') : ''
  const defaultKeys = projectMcpServerKeys(runConfigDump(
    ['--profile', 'pi-tui', '--dump-default-config'], 'the MCP default config dump'))
  const effectiveKeys = projectMcpServerKeys(runConfigDump(
    ['--profile', 'pi-tui', '--dump-config'], 'the MCP effective config dump'))
  if (!defaultKeys.includes('inherited-fixture')) {
    throw new Error(`the private bundle did not reach the default composition: ${JSON.stringify(defaultKeys)}`)
  }
  if (!effectiveKeys.includes('inherited-fixture')) {
    throw new Error(`the private bundle did not reach the effective composition: ${JSON.stringify(effectiveKeys)}`)
  }
  if (projectMcpServerKeys(userBytes).includes('inherited-fixture')) {
    throw new Error('the inherited fixture must not be present in the USER layer')
  }
  fixtures.inherited = {
    packageName,
    serverName: 'inherited-fixture',
    installedDir,
    userPatchPath,
    defaultKeys,
    effectiveKeys,
    userKeysBefore: projectMcpServerKeys(userBytes),
  }
}

function publicMcpFixtures(fixtures) {
  return {
    mode: fixtures.mode,
    dir: fixtures.dir,
    stdio: {
      command: fixtures.stdio.command,
      script: fixtures.stdio.script,
      logPath: fixtures.stdio.logPath,
      args: fixtures.stdio.args,
    },
    http: {
      url: fixtures.http.url,
      pid: fixtures.http.pid,
      entryId: fixtures.http.entryId,
      logPath: fixtures.http.logPath,
      script: fixtures.http.script,
    },
    pluginLogPath: fixtures.pluginLogPath,
    ...(fixtures.unregisterPath === undefined ? {} : { unregisterPath: fixtures.unregisterPath }),
    ...(fixtures.inherited === undefined ? {} : { inherited: fixtures.inherited }),
  }
}

async function handleStopMcpFixtures() {
  requireProcessScene('STOP_MCP_FIXTURES')
  if (processMcpFixtures === undefined) return { http: null }
  return { http: await stopMcpHttpFixture(processMcpFixtures.http) }
}

async function handleInstallExtensionFixtures(message) {
  requireProcessScene('INSTALL_EXTENSION_FIXTURES')
  assertLifecycleOpen('INSTALL_EXTENSION_FIXTURES')
  if (processInstallationMutation !== undefined) {
    throw codedInputError('INPUT_INSTALLATION_MUTATED', 'INSTALL_EXTENSION_FIXTURES is not allowed under a mutated installation')
  }
  const mode = message.mode
  if (!EXTENSION_FIXTURE_MODES.has(mode)) {
    throw codedInputError('INPUT_EXTENSION_FIXTURE_MODE', `INSTALL_EXTENSION_FIXTURES: unknown mode ${JSON.stringify(mode)}`)
  }
  if (processExtensionFixtures !== undefined) {
    if (processExtensionFixtures.mode !== mode) {
      throw new Error(`INSTALL_EXTENSION_FIXTURES: this Scene already installed the ${processExtensionFixtures.mode} fixture set`)
    }
    return publicExtensionFixtures(processExtensionFixtures)
  }
  if (hosts.length > 0 || activeHost !== undefined || processClients.length > 0) {
    throw new Error('INSTALL_EXTENSION_FIXTURES: fixtures must be installed before any Host or Client')
  }
  await assertNoLiveMutationConsumers({ allowStableHost: false, label: 'INSTALL_EXTENSION_FIXTURES' })
  const dir = join(scene.workDir, `extension-fixtures-${mode}`)
  const stagingDir = join(dir, 'staging')
  const packDir = join(dir, 'packed')
  for (const target of [dir, stagingDir, packDir]) mkdirSync(target, { recursive: true, mode: 0o700 })
  const sentinelPath = join(dir, 'sentinel.jsonl')
  writeFileSync(sentinelPath, '', { mode: 0o600, flag: 'wx' })
  const installOrder = mode === 'config' ? ['a', 'b'] : ['b', 'a', 'dual', 'plain']
  const packages = {}
  for (const name of installOrder) {
    const source = processFixtureSource(`test/fixtures/r8-extension-config/${name}`)
    const target = join(stagingDir, name)
    cpSync(source, target, { recursive: true })
    const manifestPath = join(target, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.peerDependencies = { '@xmoon76/dsh-pi-tui': `^${scene.installFacts.version}` }
    writeFileSync(manifestPath, `${JSON.stringify(manifest, undefined, 2)}\n`, { mode: 0o600 })
    if (name === 'a') {
      const tuiPath = join(target, 'dist', 'tui.mjs')
      const tui = readFileSync(tuiPath, 'utf8')
      const marker = "{ id: 'omega', label: 'Omega', op: 'set', value: 'omega' },"
      if (!tui.includes(marker)) {
        throw new Error('the extension fixture A persisted choices lost their omega option')
      }
      writeFileSync(tuiPath, tui.replace(marker,
        `${marker}\n        { id: 'sigma', label: 'Sigma', op: 'set', value: 'sigma' },`), { mode: 0o600 })
    }
    let packed
    try {
      packed = execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', packDir], {
        cwd: target,
        encoding: 'utf8',
        timeout: 120_000,
        maxBuffer: 16 * 1024 * 1024,
      })
    } catch (error) {
      throw new Error(`the extension fixture ${name} could not be packed: ${boundedErrorText(error)}`)
    }
    const files = JSON.parse(packed)
    if (!Array.isArray(files) || typeof files[0]?.filename !== 'string') {
      throw new Error(`npm pack returned no file for the extension fixture ${name}`)
    }
    const install = await runTrackedOnce(scene.installation.dshInvocation,
      ['plugin', '--profile', 'pi-tui', 'add', join(packDir, files[0].filename)],
      scene.installation.profileDir, scene.installation.env,
      `install the extension fixture ${name}`, 300_000)
    if (install.terminal.exit.code !== 0 || install.terminal.exit.signal !== null) {
      throw new Error(`the extension fixture ${name} installation failed: ${JSON.stringify(install.terminal.exit)}`)
    }
    const installedDir = realpathSync(join(scene.installation.profileDir, 'node_modules', ...manifest.name.split('/')))
    const installedManifest = JSON.parse(readFileSync(join(installedDir, 'package.json'), 'utf8'))
    if (installedManifest.name !== manifest.name) {
      throw new Error(`the installed extension fixture identity changed: ${String(installedManifest.name)}`)
    }
    const tuiExport = installedManifest.exports?.['./tui']
    packages[name] = {
      name: installedManifest.name,
      version: installedManifest.version,
      dir: installedDir,
      ...(typeof tuiExport === 'string'
        ? { tuiEntry: realpathSync(join(installedDir, tuiExport)) }
        : {}),
    }
  }
  const fixtures = { mode, dir, sentinelPath, stagingDir, packages }
  processExtensionFixtures = fixtures
  return publicExtensionFixtures(fixtures)
}

function publicExtensionFixtures(fixtures) {
  return {
    mode: fixtures.mode,
    dir: fixtures.dir,
    sentinelPath: fixtures.sentinelPath,
    packages: fixtures.packages,
  }
}

async function handleSetExtensionFixtureBytes(message) {
  requireProcessScene('SET_EXTENSION_FIXTURE_BYTES')
  assertLifecycleOpen('SET_EXTENSION_FIXTURE_BYTES')
  const operation = message.operation
  if (operation !== 'changed' && operation !== 'original') {
    throw codedInputError('INPUT_EXTENSION_FIXTURE_BYTES', 'SET_EXTENSION_FIXTURE_BYTES: operation must be changed or original')
  }
  if (processExtensionFixtures === undefined || processExtensionFixtures.mode !== 'loader') {
    throw new Error('SET_EXTENSION_FIXTURE_BYTES: this Scene installed no loader fixture set')
  }
  const pkg = processExtensionFixtures.packages.a
  if (pkg?.tuiEntry === undefined) throw new Error('SET_EXTENSION_FIXTURE_BYTES: fixture A exposes no resolved ./tui file')
  const profileRoot = realpathSync(scene.installation.profileDir)
  const candidateRoot = realpathSync(scene.installFacts.packageRoot)
  const entryPath = pkg.tuiEntry
  const parent = realpathSync(dirname(entryPath))
  if (parent !== dirname(entryPath)) {
    throw new Error('SET_EXTENSION_FIXTURE_BYTES: the installed fixture parent is not canonical')
  }
  const entryReal = realpathSync(entryPath)
  const relativeToProfile = relative(profileRoot, entryReal)
  if (relativeToProfile === '' || relativeToProfile === '..' || relativeToProfile.startsWith(`..${sep}`)) {
    throw new Error('SET_EXTENSION_FIXTURE_BYTES: the resolved ./tui file is outside this Scene profile')
  }
  const relativeToCandidate = relative(candidateRoot, entryReal)
  if (relativeToCandidate === '' || (!relativeToCandidate.startsWith(`..${sep}`) && relativeToCandidate !== '..')) {
    throw new Error('SET_EXTENSION_FIXTURE_BYTES: the product package is never a fixture mutation target')
  }
  if (lstatSync(entryReal).isSymbolicLink() || !statSync(entryReal).isFile()) {
    throw new Error('SET_EXTENSION_FIXTURE_BYTES: the installed fixture ./tui entry is not a regular file')
  }
  // Exact A leaf admission: the RECORDED canonical package root, the canonical
  // parent, lstat of the recorded entry (not a symlink/retarget) and
  // entryReal === entryPath. No dependency-tree scan or identity ledger.
  const packageRoot = realpathSync(pkg.dir)
  if (packageRoot !== pkg.dir) {
    throw new Error('SET_EXTENSION_FIXTURE_BYTES: the recorded fixture A package root is not canonical')
  }
  const relativePackage = relative(packageRoot, entryPath)
  if (relativePackage === '' || relativePackage === '..' || relativePackage.startsWith(`..${sep}`)) {
    throw new Error('SET_EXTENSION_FIXTURE_BYTES: the recorded ./tui entry is outside fixture A')
  }
  if (entryReal !== entryPath) {
    throw new Error('SET_EXTENSION_FIXTURE_BYTES: the resolved ./tui leaf is a retargeted path')
  }
  if (lstatSync(entryPath).isSymbolicLink() || !lstatSync(entryPath).isFile()) {
    throw new Error('SET_EXTENSION_FIXTURE_BYTES: the recorded ./tui leaf is not a regular file')
  }
  const relativeParent = relative(packageRoot, parent)
  if (relativeParent === '' || relativeParent === '..' || relativeParent.startsWith(`..${sep}`)) {
    throw new Error('SET_EXTENSION_FIXTURE_BYTES: the ./tui parent is outside fixture A')
  }
  const stagingPath = join(processExtensionFixtures.stagingDir, 'a', 'dist', 'tui.mjs')
  const original = readFileSync(stagingPath)
  const originalText = original.toString('utf8')
  if (!originalText.includes('R8-A-LIVE')) {
    throw new Error('SET_EXTENSION_FIXTURE_BYTES: the private staging fixture lost its live marker')
  }
  const bytes = operation === 'changed'
    ? Buffer.from(originalText.replace('R8-A-LIVE', 'R8-A-NEW'))
    : original
  // pnpm may hard-link the installed file from its content store. The atomic
  // rename below replaces only THIS profile directory entry; the shared store
  // inode is never written, so the operation remains Scene-private.
  const stats = statSync(entryReal)
  const temporary = join(parent, `.tui-${randomUUID()}.tmp`)
  writeFileSync(temporary, bytes, { mode: stats.mode & 0o777, flag: 'wx' })
  renameSync(temporary, entryReal)
  const after = readFileSync(entryReal)
  return {
    operation,
    path: entryReal,
    sha256: createHash('sha256').update(after).digest('hex'),
    bytes: after.length,
    changed: after.toString('utf8').includes('R8-A-NEW'),
  }
}

async function handleStartHost(message) {
  assertNoIndependentDaemonMode('START_HOST')
  if (scene === undefined) throw new Error('START_HOST: no scene')
  if (nativeRuntime?.reservation !== undefined) {
    throw new Error('START_HOST: a native managed service owns this Scene; use runProfileDaemon')
  }
  if (activeHost !== undefined) throw new Error('START_HOST: one active Host per scene is supported')
  if (scene.kind === 'process') assertNoBootstrapCliPatch('START_HOST')
  if (message.webUi !== undefined && message.webUi !== true && message.webUi !== 'fresh') {
    throw codedInputError('INPUT_WEB_UI_MODE', 'START_HOST: webUi must be omitted, true or fresh')
  }
  if (message.webFault !== undefined && message.webFault !== 'duplicate-modules') {
    throw codedInputError('INPUT_WEB_FAULT', 'START_HOST: webFault must be omitted or duplicate-modules')
  }
  if (scene.kind !== 'process' && (message.webUi !== undefined || message.webFault !== undefined)) {
    throw new Error('START_HOST: only a process Scene accepts the Web UI fixture')
  }
  webUiMode = message.webUi === undefined
    ? undefined
    : message.webUi === 'fresh' ? 'fresh' : 'acknowledged'
  if (webUiMode !== undefined && scene.kind === 'process' && !processBrowserIntent && webUiMode === 'fresh') {
    throw new Error('START_HOST: a fresh Web Welcome requires the Scene Browser intent')
  }
  if (scene.kind !== 'process' && message.crashSignal !== undefined) {
    throw new Error('START_HOST: only a process Scene accepts a declared Host crash signal')
  }
  if (scene.kind !== 'process' && message.shellCompletionLocality !== undefined) {
    throw new Error('START_HOST: only a process Scene accepts shellCompletionLocality')
  }
  if (scene.kind !== 'process' && message.herdr !== undefined) {
    throw new Error('START_HOST: only a process Scene accepts the Herdr fixture')
  }
  if (message.daemonUiControl !== undefined) {
    if (message.daemonUiControl !== true) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST daemonUiControl may only be true when set')
    }
    if (scene.kind !== 'process') {
      throw new Error('START_HOST: only a process Scene accepts daemonUiControl')
    }
    const conflicting = [
      'scenario', 'browser', 'crashSignal', 'shellCompletionLocality', 'holdTool', 'holdChild',
      'questionEligibility', 'timedQuestion', 'cancelAgent', 'imageProbe', 'imageSha256',
      'commandCancel', 'reasoningEffort', 'webUi', 'webFault', 'enableSessionSearch',
      'extensionFixtures', 'herdr', 'acpMutationBarrier', 'extraEnv',
    ].filter(name => message[name] !== undefined)
    if (conflicting.length > 0) {
      throw new Error(`INPUT_UNQUALIFIED: START_HOST daemonUiControl excludes other startup options (${conflicting.join(', ')})`)
    }
  }

  let source = 'profile'
  let entry
  let entryRealpath
  let buildId
  let expectedVersion
  let expectedScopeId
  let workRoot
  let env
  let scenario
  let crashSignal
  let shellCompletionLocality = false
  let workloadRoot
  let holdReleasePath
  let lifecycleControlPath
  let scopedMcpServerPath
  let jobWorkRoot
  let toolReleasePath
  let childReleasePath
  let eligibilityBarrierPath
  let timedAfterBarrierPath
  let timedDuplicateBarrierPath
  let timedExpiredBarrierPath
  let cancelAgentBarrierPath
  let imageProbePath
  let commandCancelReleasePath
  let webChangesNonce
  let herdr
  let acpMutationBarrierPath
  let daemonUiControl = false
  const webFault = message.webFault
  if (scene.kind === 'process') {
    scenario = message.scenario
    crashSignal = message.crashSignal
    if (message.acpMutationBarrier !== undefined && message.acpMutationBarrier !== true) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST acpMutationBarrier may only be true when set')
    }
    if (message.acpCrash !== undefined && message.acpCrash !== true) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST acpCrash may only be true when set')
    }
    const acpMutationBarrier = message.acpMutationBarrier === true
    const acpCrash = message.acpCrash === true
    if (acpMutationBarrier && acpCrash) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST ACP mutation and crash controls are mutually exclusive')
    }
    if (acpMutationBarrier && (scenario !== undefined || crashSignal !== undefined)) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST acpMutationBarrier requires an ordinary ready Host')
    }
    if (acpCrash && (crashSignal !== 'SIGKILL' || scenario !== undefined)) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST acpCrash requires crashSignal SIGKILL and no workload scenario')
    }
    if (scenario !== undefined && !PROCESS_HOST_SCENARIOS.has(scenario)) {
      throw new Error(`START_HOST: unknown process workload scenario ${JSON.stringify(scenario)}`)
    }
    if (message.herdr !== undefined && message.herdr !== true) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST herdr may only be true when set')
    }
    if (message.herdr === true && (scenario !== 'long-turn' && scenario !== 'question')) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST herdr requires the long-turn or question workload')
    }
    if (crashSignal !== undefined && !PROCESS_HOST_CRASH_SIGNALS.has(crashSignal)) {
      throw new Error(`START_HOST: unknown process crash signal ${JSON.stringify(crashSignal)}`)
    }
    if (crashSignal !== undefined && scenario !== 'long-turn' && !acpCrash) {
      throw new Error('START_HOST: a declared crash signal requires the long-turn workload')
    }
    const watchSessionId = message.watchSessionId
    if (watchSessionId !== undefined) {
      if (typeof watchSessionId !== 'string' || watchSessionId === ''
        || watchSessionId === '.' || watchSessionId === '..'
        || watchSessionId.includes('/') || watchSessionId.includes('\\')
        || watchSessionId.includes('\0')) {
        throw new Error('START_HOST: watchSessionId must be one plain Session id')
      }
      if (scenario !== 'acp-projection' || hosts.length !== 1) {
        throw new Error('START_HOST: watchSessionId is only allowed on the second acp-projection generation')
      }
      if (!sceneSessionExists(watchSessionId)) {
        throw new Error('START_HOST: watchSessionId names no real Session of this Scene profile')
      }
    }
    if (scenario === 'acp-projection' && hosts.length === 1 && watchSessionId === undefined) {
      throw new Error('START_HOST: the second acp-projection generation requires watchSessionId')
    }
    if (message.extraEnv !== undefined) {
      throw new Error('START_HOST: a process scene does not accept arbitrary extra environment')
    }
    if (message.keylessApproval !== undefined && message.keylessApproval !== true) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST keylessApproval may only be true when set')
    }
    if (message.keylessApproval === true && scenario !== 'approval-allow') {
      throw new Error('INPUT_UNQUALIFIED: START_HOST keylessApproval requires the approval-allow workload')
    }
    if (message.officialKeyedQuestion !== undefined && message.officialKeyedQuestion !== true) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST officialKeyedQuestion may only be true when set')
    }
    if (message.officialKeyedQuestion === true && scenario !== 'question') {
      throw new Error('INPUT_UNQUALIFIED: START_HOST officialKeyedQuestion requires the question workload')
    }
    if (message.officialKeyedQuestion === true && message.timedQuestion === true) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST officialKeyedQuestion and timedQuestion are separate variants')
    }
    if (message.sharedQuestionKey !== undefined && message.sharedQuestionKey !== true) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST sharedQuestionKey may only be true when set')
    }
    if (message.sharedQuestionKey === true && scenario !== 'question') {
      throw new Error('INPUT_UNQUALIFIED: START_HOST sharedQuestionKey requires the question workload')
    }
    if (message.interactionChildFork !== undefined && message.interactionChildFork !== true) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST interactionChildFork may only be true when set')
    }
    if (message.interactionChildFork === true && scenario !== 'child') {
      throw new Error('INPUT_UNQUALIFIED: START_HOST interactionChildFork requires the child workload')
    }
    if (message.extensionFixtures !== undefined && message.extensionFixtures !== true) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST extensionFixtures may only be true when set')
    }
    if (message.extensionFixtures === true
      && (processExtensionFixtures === undefined || processExtensionFixtures.mode !== 'loader')) {
      throw new Error('START_HOST: extensionFixtures requires the loaded Client-extension fixture set')
    }
    if (scenario === 'mcp-server-lifecycle') requirePreparedMcpFixtures('lifecycle', 'START_HOST')
    if (scenario === 'mcp-server-config') requirePreparedMcpFixtures('configuration', 'START_HOST')
    if (message.shellCompletionLocality !== undefined && message.shellCompletionLocality !== true) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST shellCompletionLocality may only be true when set')
    }
    shellCompletionLocality = message.shellCompletionLocality === true
    if (shellCompletionLocality && (scenario !== undefined || crashSignal !== undefined)) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST shellCompletionLocality requires an ordinary Host without workload or crash variants')
    }
    const variants = {
      holdTool: message.holdTool === true ? 'foreground-tool' : undefined,
      holdChild: message.holdChild === true ? 'child' : undefined,
      questionEligibility: message.questionEligibility === true ? 'question' : undefined,
      timedQuestion: message.timedQuestion === true ? 'question' : undefined,
      cancelAgent: message.cancelAgent === true ? 'approval-allow' : undefined,
      commandCancel: message.commandCancel === true ? 'command-cancel' : undefined,
    }
    for (const [name, requiredScenario] of Object.entries(variants)) {
      if (message[name] !== undefined && message[name] !== true) {
        throw new Error(`INPUT_UNQUALIFIED: START_HOST ${name} may only be true when set`)
      }
      if (requiredScenario !== undefined && scenario !== requiredScenario) {
        throw new Error(`INPUT_UNQUALIFIED: START_HOST ${name} requires scenario ${requiredScenario}`)
      }
    }
    if (message.questionEligibility === true && message.timedQuestion === true) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST question eligibility and timed Question are separate fixed variants')
    }
    if (message.imageProbe !== undefined && message.imageProbe !== true) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST imageProbe may only be true when set')
    }
    if (message.imageProbe === true && scenario !== 'acp-po4a') {
      throw new Error('INPUT_UNQUALIFIED: START_HOST imageProbe requires scenario acp-po4a')
    }
    if (message.imageSha256 !== undefined
      && (typeof message.imageSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(message.imageSha256))) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST imageSha256 must be a lowercase SHA-256')
    }
    if (message.imageSha256 !== undefined && message.imageProbe !== true) {
      throw new Error('INPUT_UNQUALIFIED: START_HOST imageSha256 requires imageProbe')
    }
    // A next generation is allowed only after the previous one is provably
    // stopped: a finished qualification attempt with its declared terminal, or
    // an ordinary generation with a clean exit. A bare `finished` flag is not
    // enough — the attempt's terminal contract was already validated against
    // its real records, exit and group.
    for (const previous of hosts) {
      if (!previous.exited) throw new Error('START_HOST: the previous Host generation has not stopped')
      await assertHostGroupGone(previous, 'START_HOST: previous generation')
      const cleanExit = previous.exitResult?.code === 0 && previous.exitResult?.signal === null
      if (previous.acceptedHost === true) {
        // The ONE explicit qualification exception: ACCEPT_HOST_WINNER validated
        // the ready identity/seat/terminal owner before setting this flag.
        if (!cleanExit) {
          throw new Error(`START_HOST: the accepted Host exited abnormally: ${JSON.stringify(previous.exitResult ?? null)}`)
        }
        continue
      }
      if (previous.finished === true) {
        // FINISH_ENTRY validated this attempt's whole terminal contract. A
        // finished attempt (including a declared refusal or a stopped window)
        // is a legal predecessor; only an UN-finished mode-bearing contender is
        // not, regardless of its exit code.
        if (previous.terminal === undefined) {
          throw new Error('START_HOST: the previous attempt has no validated terminal facts')
        }
        continue
      }
      if (previous.mode !== undefined) {
        throw new Error('START_HOST: an un-finished Host attempt cannot become a previous generation')
      }
      if (!cleanExit) {
        throw new Error(`START_HOST: the previous Host generation exited abnormally: ${JSON.stringify(previous.exitResult ?? null)}`)
      }
    }
    for (const fallback of fallbackHosts) {
      if (fallback.normalStopRequired !== true) continue
      if (fallback.reclaimed !== true) {
        throw new Error(`START_HOST: the discovered Host PID ${String(fallback.pid)} has not been normally reclaimed`)
      }
      if (fallback.normalStop !== true) {
        throw new Error(`START_HOST: the discovered Host PID ${String(fallback.pid)} was not stopped through RECLAIM_DISCOVERED_HOST`)
      }
    }
    if (processInstallationMutation !== undefined) {
      throw codedInputError('INPUT_INSTALLATION_MUTATED', 'START_HOST is not allowed under a mutated installation')
    }
    await assertSceneHostSeatFree('START_HOST: previous generation')
    const facts = assertProcessInstalledFacts('START_HOST')
    if (processScope === undefined) throw new Error('START_HOST: the process scope is not recorded')
    entry = facts.entries.host
    entryRealpath = realpathSync(entry)
    buildId = facts.buildId
    expectedVersion = facts.version
    expectedScopeId = processScope.scopeId
    daemonUiControl = message.daemonUiControl === true
    if (daemonUiControl) {
      const service = inspectPublicProfileService('pi-tui', expectedScopeId)
      if (service.kind !== 'absent') {
        throw new Error(`START_HOST: daemonUiControl requires an absent Profile service definition (${String(service.filePath)})`)
      }
    }
    const generationLabel = String(hosts.length + 1)
    workRoot = join(scene.workDir, `host-${generationLabel}`)
    mkdirSync(workRoot, { recursive: true, mode: 0o700 })
    const hostScratch = join(scene.workDir, `host-scratch-${generationLabel}`)
    mkdirSync(hostScratch, { recursive: true, mode: 0o700 })
    // The curated install environment already carries the offline LLM patch.
    // A workload is prepared once, on demand, with the existing C1 fixture; its
    // roots are Supervisor-owned and no Worker path/environment is accepted.
    env = {
      ...scene.installation.base.env,
      DSH_PI_TUI_ENTRY_RECORDS: '1',
      SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
      SPLIT_PROCESS_PROFILE: 'pi-tui',
      SPLIT_PROCESS_SCRATCH: hostScratch,
    }
    if (message.acpMutationBarrier === true) {
      // The controller waits for this file to exist; writing it now means the
      // barrier starts released. Re-arming removes it through the fixed
      // handler below; the Worker never receives the path.
      acpMutationBarrierPath = join(workRoot, 'acp-mutation.barrier')
      writeFileSync(acpMutationBarrierPath, 'release\n', { mode: 0o600, flag: 'wx' })
      env.SPLIT_PROCESS_HOST_ACP_MUTATION_BARRIER = acpMutationBarrierPath
    }
    if (shellCompletionLocality) {
      const completionBin = join(workRoot, 'completion-bin')
      mkdirSync(completionBin, { recursive: true, mode: 0o700 })
      writeFileSync(
        join(completionBin, 'workspace-command-host'),
        '#!/bin/sh\nprintf "host-fixture-command\\n"\n',
        { mode: 0o700, flag: 'wx' },
      )
      const basePath = env.PATH ?? process.env.PATH ?? '/usr/bin:/bin'
      env.PATH = `${completionBin}:${basePath}`
      env.WORKSPACE_COMPLETION_HOST = 'host-fixture'
      delete env.WORKSPACE_COMPLETION_CLIENT
    }
    const earlierDedicated = hosts.some(previous => PROCESS_DEDICATED_SCENARIOS.has(previous.scenario))
    if (hosts.length > 0 && (earlierDedicated || (scenario !== undefined && PROCESS_DEDICATED_SCENARIOS.has(scenario)))) {
      const allowedCrossGen = hosts.length === 1 && (
        (hosts[0].scenario === 'shell-execution' && scenario === 'shell-sandbox')
        || (hosts[0].scenario === 'history-search' && scenario === 'history-queue')
        || (hosts[0].scenario === 'model-defaults' && scenario === 'model-defaults')
        || (hosts[0].scenario === 'session-policy' && scenario === 'session-policy-replay')
      )
      if (!allowedCrossGen) {
        throw new Error(`INPUT_UNQUALIFIED: START_HOST does not allow transitioning from ${String(hosts.at(-1)?.scenario)} to ${String(scenario)}`)
      }
    }
    const needsAccountPlatform = scenario === 'f7b-credential-records' || scenario === 'account-composition'
    let accountPatchPath
    if (needsAccountPlatform) {
      if (accountBrowserModule === undefined) {
        accountBrowserModule = await import(pathToFileURL(join(SUPERVISOR_DIR, 'split-process-account-browser.mjs')).href)
      }
      accountPlatform = accountBrowserModule.createAccountPlatform({
        expectedDshVersion: processCandidate.targetDshVersion,
        onCheckpoint: (point, detail) => {
          appendNote(point, { ...detail, workerPid: receipt.worker?.pid, workerPpid: receipt.worker?.ppid, workerBirth: receipt.worker?.birth })
          writeReceipt({
            accountBrowser: {
              ...(receipt.accountBrowser ?? {}),
              point,
              ...detail,
              ...accountBrowser?.observation(),
              workerPid: receipt.worker?.pid,
            },
          })
        },
      })
      const platformOrigin = await accountPlatform.start()
      env.C1_ACCOUNT_ISSUER = platformOrigin
      accountPatchPath = join(workRoot, `${scenario}-platform.patch.yml`)
      accountPlatformPatchText = [
        '- id: deepseek-account',
        '  config:',
        `    platformOrigin: '${platformOrigin}'`,
        `    inferenceOrigin: '${platformOrigin}'`,
        `    harnessOrigin: '${platformOrigin}'`,
        `    baseURL: '${platformOrigin}/anthropic'`,
        '    allowLoopbackHttp: true',
        '    requestTimeoutMs: 3000',
        '    attemptTimeoutMs: 120000',
        '    logoutMaxRetries: 0',
        '- id: llm-deepseek-account',
        '  config:',
        `    baseURL: '${platformOrigin}/anthropic'`,
        '    modelsTimeoutMs: 3000',
        '- id: ui-settings-general',
        '  config:',
        "    welcomeNoticeVersion: '2026-09-28.1'",
        '',
      ].join('\n')
    }
    if (scenario !== undefined && scenario !== 'account-composition') {
      const fixtureKind = scenario === 'shell-execution' || scenario === 'shell-sandbox' || scenario === 'shell-lifecycle'
        ? 'shell-policy'
        : scenario === 'client-file-upload' || scenario === 'host-command-attachments'
          ? 'file-probe'
          : scenario === 'history-search' || scenario === 'history-queue'
            ? 'history-extra'
            : scenario === 'model-defaults'
              ? 'model-defaults'
              : scenario === 'web-provider-settings'
                ? 'web-settings-probe'
                : scenario === 'mcp-server-lifecycle' || scenario === 'mcp-server-config'
                  ? 'mcp-manager'
                  : scenario === 'acp-scoped-mcp-b1' || scenario === 'acp-command'
                    ? 'scoped-mcp-b1'
                    : 'default'
      if (processC1Work !== undefined && processC1WorkKind !== fixtureKind) {
        throw new Error(`INPUT_UNQUALIFIED: START_HOST fixture options (${fixtureKind}) conflict with earlier Host workload (${String(processC1WorkKind)})`)
      }
      if (processC1Work === undefined) {
        const fixtureOptions = fixtureKind === 'shell-policy'
          ? { shellPolicyPatches: true }
          : fixtureKind === 'file-probe'
            ? { fileProbe: true }
            : fixtureKind === 'history-extra'
              ? { historyExtra: true }
              : fixtureKind === 'model-defaults'
                ? { keepBaseDefaultModel: true }
                : fixtureKind === 'web-settings-probe'
                  ? { webSettingsProbe: true }
                  : fixtureKind === 'mcp-manager'
                    ? { mcpManagerProbe: true }
                    : fixtureKind === 'scoped-mcp-b1'
                    ? { scopedMcpB1: true }
                    : scenario === 'f7a-authorization' || scenario === 'f7b-credential-records'
                      ? { officialAuthorization: true, officialCredentials: true }
                      : message.enableSessionSearch === true
                        ? { enableSessionSearch: true }
                        : {}
        processC1Work = writeC1WorkFixture(scene.installation.profileDir, scene.workDir, fixtureOptions)
        processC1WorkKind = fixtureKind
      }
      const workloadLabel = `${scenario}-${generationLabel}`
      workloadRoot = scenario === 'job'
        ? join(scene.installation.profileDir, `c1-job-${workloadLabel}`)
        : join(scene.workDir, `c1-workload-${workloadLabel}`)
      mkdirSync(workloadRoot, { recursive: true, mode: 0o700 })
      if (scenario === 'skills-catalog') {
        // The migrated Skills catalogue's private fault controls live under
        // this Supervisor-owned workload root; the Worker never supplies the
        // path or a marker itself.
        const skillObservationDir = join(workloadRoot, 'skill-observation')
        mkdirSync(skillObservationDir, { recursive: true, mode: 0o700 })
        env.C1_SKILLS_FAULT_DIR = skillObservationDir
      }
      if (message.herdr === true) {
        // The Host's own complete environment proves the negative control:
        // the Split Host never creates a reporter, so its fake log stays empty.
        const herdrDir = join(workloadRoot, 'herdr')
        mkdirSync(herdrDir, { recursive: true, mode: 0o700 })
        herdr = prepareHerdrCliFixture(herdrDir, `host-${generationLabel}`)
        Object.assign(env, herdr.env)
      }
      if (scenario === 'job') jobWorkRoot = workloadRoot
      if (scenario === 'account-composition') env.C1_WORK_ROOT = workloadRoot
      const c1Selector = scenario === 'shell-execution' || scenario === 'shell-sandbox' || scenario === 'shell-lifecycle'
        ? 'f1-shell'
        : scenario === 'client-file-upload'
          ? 'f4-file'
          : scenario === 'host-command-attachments'
            ? 'command-file-receipt'
            : scenario === 'history-queue'
              ? 'long-turn'
              : scenario === 'model-defaults'
                ? 'unowned-job'
                : scenario === 'session-policy'
                  ? 'session-policy-f8'
                  : scenario === 'session-policy-replay'
                    ? 'session-policy-f8-replay'
                    : scenario === 'web-provider-settings'
                      ? 'web-settings-f3'
                      : scenario === 'acp-interaction'
                        ? 'acp-po3b'
                        : scenario === 'acp-question'
                          ? 'question'
                          : scenario === 'acp-content-input'
                            ? 'acp-po4a'
                            : scenario === 'acp-content-output'
                              ? 'acp-po4c'
                              : scenario === 'acp-stream'
                                ? 'acp-transient'
                                : scenario
      if (accountPatchPath === undefined) {
        env.SPLIT_PROCESS_EXTRA_PATCH = processC1Work.patchPath
      } else {
        const basePatch = readFileSync(processC1Work.patchPath, 'utf8').trimEnd()
        writeFileSync(accountPatchPath, `${basePatch}\n${accountPlatformPatchText}`, { mode: 0o600 })
        env.SPLIT_PROCESS_EXTRA_PATCH = accountPatchPath
      }
      env.C1_SCENARIO = c1Selector
      env.C1_WORK_ROOT = workloadRoot
      if (scenario === 'acp-question') {
        // The official timed-question preset is the ONLY workload patch this
        // selector uses; the legacy timed-question env variants stay unset.
        env.SPLIT_PROCESS_EXTRA_PATCH = processC1Work.timedPatchPath
      }
      if (scenario === 'acp-interaction') {
        // One fixed interaction workload: the held long Turn and the
        // reverse-steer approval barrier live under the Supervisor-owned
        // generation root; no Worker path or generic control is accepted.
        holdReleasePath = join(workloadRoot, 'long-turn.release')
        env.C1_HOLD_LONG_TURN = holdReleasePath
        env.C1_PO3B_REVERSE_APPROVAL = join(workloadRoot, 'reverse-approval.release')
        env.C1_EXTRA_MODEL = 'c1-pro'
        env.C1_MODEL_S1_ROUTE = 'c1-pro'
        env.C1_ACP_VIEW_INTERACTION = '1'
      }
      if (scenario === 'acp-content-input') {
        // ACP-C content input: the Supervisor derives every fixture control
        // from its own generation root; the Worker creates the Host workspace
        // under its Scene root before START_HOST. The marker only enables the
        // new-selector fixture behaviour; legacy ACP scenarios stay identical.
        const probeDir = join(workloadRoot, 'image-probe')
        mkdirSync(probeDir, { recursive: true, mode: 0o700 })
        imageProbePath = join(probeDir, 'image-probe.jsonl')
        env.C1_ACP_CONTENT_VITEST = '1'
        env.C1_PO4A_IMAGE_CAPABLE = '1'
        env.C1_PO4A_IMAGE_PROBE_DIR = probeDir
        env.C1_PO4A_IMAGE_LIMITS_JSON = JSON.stringify({ maxImageBytes: 2 * 1024 * 1024 })
        env.C1_PO4E = '1'
        env.C1_PO4E_HOLD = join(workloadRoot, 'file-upload.release')
        env.C1_PO4A_TUI_HOLD = join(workloadRoot, 'tui.release')
        env.C1_PO4A_ADMISSION_HOLD = join(workloadRoot, 'image-admission.arm')
        env.C1_PO4A_ADMISSION_RELEASE = join(workloadRoot, 'image-admission.release')
        env.C1_PO4B_EXPECTED_WORKSPACE = realpathSync(join(scene.workDir, 'acp-input-workspace'))
      }
      if (scenario === 'acp-content-output') {
        // ACP-C output capacity: the two near-ceiling images are generated by
        // the Worker under the same Scene root before START_HOST; the
        // Supervisor owns the fixed image limits and the late-read barrier.
        env.C1_ACP_CONTENT_VITEST = '1'
        env.C1_PO4C_IMAGE_DIR = join(scene.workDir, 'acp-output-images')
        env.C1_PO4C_IMAGE_LIMITS_JSON = JSON.stringify({
          maxImageBytes: 4 * 1024 * 1024,
          maxImagesPerMessage: 1,
          maxMessageImageBytes: 512 * 1024,
        })
        env.C1_PO4C_READ_ARM = join(workloadRoot, 'output-read.arm')
        env.C1_PO4C_READ_RELEASE = join(workloadRoot, 'output-read.release')
      }
      if (scenario === 'acp-stream') {
        env.C1_ACP_CONTENT_VITEST = '1'
        env.C1_HOLD_ACP_TRANSIENT = join(workloadRoot, 'stream.release')
      }
      if (scenario === 'mcp-server-lifecycle') {
        // The lifecycle servers are injected by THIS Scene's own command-line
        // overlay (read/watch/probe/restart only); the USER layer stays the
        // only configuration write sink for the separate configuration Scene.
        appendFileSync(processC1Work.patchPath, mcpLifecycleOverlay(processMcpFixtures))
        env.C1_FR3_UNREGISTER = processMcpFixtures.unregisterPath
      }
      if (scenario === 'mcp-server-lifecycle' || scenario === 'mcp-server-config') {
        // The plugin-owned server records its real process terminal in this
        // Scene's private log; an ordinary Host keeps its env unchanged.
        env.C1_FR3_PLUGIN_LOG = processMcpFixtures.pluginLogPath
      }
      // The C1 workload owns the same official model-request evidence sink the
      // offline surface fixture created for the Scene. Keep that Scene input
      // when the C1 fixture has no per-workload path of its own.
      env.SPLIT_PROCESS_PROMPT_EVIDENCE = processC1Work.promptEvidencePath ?? env.SPLIT_PROCESS_PROMPT_EVIDENCE
      if (scenario === 'web-provider-settings') {
        // The fixture seeds the official rc.2 sections and stores the unique
        // non-functional credential through the official services. The endpoint
        // is a loopback-only sentinel; no search request is ever made.
        env.C1_F3_BASE_URL = 'http://web-user:web-masked@127.0.0.1:9/v1/web-search?token=web-query'
        env.C1_F3_SECRET = `sk-web-sentinel-${randomUUID()}`
      }
      if (scenario === 'web-workspace-changes') {
        webChangesNonce = `web-${randomUUID().slice(0, 8)}`
        env.C1_CHANGES_NONCE = webChangesNonce
      }
      if (scenario === 'model-defaults') {
        env.C1_EXTRA_MODEL = 'c1-pro'
      }
      if (scenario === 'session-policy' || scenario === 'session-policy-replay') {
        const policyWorkspace = join(scene.workDir, 'policy-workspace')
        mkdirSync(policyWorkspace, { recursive: true, mode: 0o700 })
        env.C1_F8_SESSION_A = 'policy-session-a'
        env.C1_F8_SESSION_B = 'policy-session-b'
        env.C1_F8_CWD = realpathSync(policyWorkspace)
      }
      if (scenario === 'shell-execution' || scenario === 'shell-sandbox' || scenario === 'shell-lifecycle') {
        const shellWorkspace = join(scene.workDir, 'shell-workspace')
        mkdirSync(shellWorkspace, { recursive: true, mode: 0o700 })
        const canonicalShellWorkspace = realpathSync(shellWorkspace)
        if (scenario !== 'shell-sandbox') processC1Work.seedMigratedPreferences()
        env.SPLIT_PROCESS_EXTRA_PATCH = scenario === 'shell-sandbox'
          ? processC1Work.sandboxPatchPath
          : processC1Work.bypassPatchPath
        env.C1_F1_SESSION_ID = scenario === 'shell-execution'
          ? 'shell-execution-session'
          : scenario === 'shell-sandbox'
            ? 'shell-sandbox-session'
            : 'shell-lifecycle-source'
        if (scenario === 'shell-lifecycle') {
          env.C1_F1_OTHER_SESSION_ID = 'shell-lifecycle-target'
        }
        env.C1_F1_SESSION_CWD = canonicalShellWorkspace
        env.C1_F1_SETTINGS_NAMESPACE = 'pi-tui-preferences'
        if (scenario === 'shell-execution') {
          const completionBin = join(workRoot, 'completion-bin')
          mkdirSync(completionBin, { recursive: true, mode: 0o700 })
          writeFileSync(
            join(completionBin, 'workspace-command-host'),
            '#!/bin/sh\nprintf "host-fixture-command\\n"\n',
            { mode: 0o700, flag: 'wx' },
          )
          const basePath = env.PATH ?? process.env.PATH ?? '/usr/bin:/bin'
          env.PATH = `${completionBin}:${basePath}`
          env.WORKSPACE_COMPLETION_HOST = 'host-fixture'
          delete env.WORKSPACE_COMPLETION_CLIENT
        }
      }
      if (scenario === 'client-file-upload') {
        const uploadWorkspace = join(scene.workDir, 'file-upload-workspace')
        mkdirSync(uploadWorkspace, { recursive: true, mode: 0o700 })
        const probeDir = join(workloadRoot, 'attachment-probe')
        mkdirSync(probeDir, { recursive: true, mode: 0o700 })
        const skillsDir = join(workloadRoot, 'skills')
        const skillDir = join(skillsDir, 'file-attachment-skill')
        mkdirSync(skillDir, { recursive: true, mode: 0o700 })
        writeFileSync(join(skillDir, 'SKILL.md'), [
          '---',
          'name: file-attachment-skill',
          'description: Host-discovered file attachment qualification skill',
          'user-invocable: true',
          '---',
          '',
          'HOST_FILE_ATTACHMENT_SKILL_BODY',
          '',
        ].join('\n'), { mode: 0o600 })
        env.C1_F4_SESSION_ID = 'file-upload-session'
        env.C1_F4_SESSION_CWD = realpathSync(uploadWorkspace)
        env.C1_F4_PROBE_DIR = probeDir
        env.DSH_BUNDLED_SKILL_DIR = skillsDir
      }
      if (scenario === 'host-command-attachments') {
        const commandWorkspace = join(scene.workDir, 'command-attachments-workspace')
        mkdirSync(commandWorkspace, { recursive: true, mode: 0o700 })
        env.C1_CFR_SESSION_ID = 'command-attachments-session'
        env.C1_CFR_SESSION_CWD = realpathSync(commandWorkspace)
      }
      if (scenario === 'history-search' || scenario === 'history-queue') {
        for (const dirName of Object.values(HISTORY_DIRECTORY_TARGETS)) {
          mkdirSync(join(scene.workDir, dirName), { recursive: true, mode: 0o700 })
        }
        env.HISTORY_SEARCH_EXTRA_PROOF = join(workloadRoot, 'history-events.jsonl')
        env.HISTORY_SEARCH_CWD_TARGET = realpathSync(join(scene.workDir, HISTORY_DIRECTORY_TARGETS.second))
      }
      if (scenario === 'long-turn' || scenario === 'history-queue') {
        holdReleasePath = join(workloadRoot, 'long-turn.release')
        env.C1_HOLD_LONG_TURN = holdReleasePath
      }
      if (scenario === 'acp-scoped-mcp-b1') {
        lifecycleControlPath = join(workloadRoot, 'lifecycle-control')
        mkdirSync(lifecycleControlPath, { recursive: true, mode: 0o700 })
        holdReleasePath = join(workloadRoot, 'b1-long-turn.release')
        env.C1_HOLD_LONG_TURN = holdReleasePath
        env.C1_LIFECYCLE_CONTROL = lifecycleControlPath
        env.C1_B1_CONTROL = join(workloadRoot, 'b1-control.json')
        scopedMcpServerPath = processC1Work.scopedMcpServerPath
        if (typeof scopedMcpServerPath !== 'string' || scopedMcpServerPath === '') {
          throw new Error('START_HOST: acp-scoped-mcp-b1 requires the real scoped MCP server fixture')
        }
      }
      if (scenario === 'acp-projection') {
        // The real declared route capacity and the scripted provider occupancy
        // that make the official step-pressure compaction run from this real
        // request pressure. The cold generation additionally watches ONE
        // existing root Session through the official live registries.
        env.C1_PROJECTION_CONTEXT_WINDOW = '200000'
        env.C1_PROJECTION_PRESSURE_TOKENS = '150000'
        if (watchSessionId !== undefined) env.C1_WATCH_SESSION = watchSessionId
      }
      if (scenario === 'acp-command') {
        // The command/compaction scene owns the real scoped MCP fixture, one
        // per-generation lifecycle control directory and its two hold roots.
        lifecycleControlPath = join(workloadRoot, 'lifecycle-control')
        mkdirSync(lifecycleControlPath, { recursive: true, mode: 0o700 })
        env.C1_LIFECYCLE_CONTROL = lifecycleControlPath
        env.C1_COMPACT_HOLD = join(workloadRoot, 'acp-command-compaction-hold')
        env.C1_TURN_HOLD = join(workloadRoot, 'acp-command-turn-hold')
        scopedMcpServerPath = processC1Work.scopedMcpServerPath
        if (typeof scopedMcpServerPath !== 'string' || scopedMcpServerPath === '') {
          throw new Error('START_HOST: acp-command requires the real scoped MCP server fixture')
        }
      }
      if (scenario === 'acp-session-config') {
        lifecycleControlPath = join(workloadRoot, 'lifecycle-control')
        mkdirSync(lifecycleControlPath, { recursive: true, mode: 0o700 })
        env.C1_LIFECYCLE_CONTROL = lifecycleControlPath
        // The one extra offline route and its real context/reasoning metadata
        // are the official Session model/effort write targets.
        env.C1_EXTRA_MODEL = 'c1-model-b'
        env.C1_MODEL_S1_ROUTE = 'c1-model-b'
      }
      if (scenario === 'acp-system-prompt') {
        env.C1_SYSTEM_PROMPT_CONTROL = join(workloadRoot, 'acp-system-prompt-control.json')
        env.C1_SYSTEM_PROMPT_HOLD = join(workloadRoot, 'acp-system-prompt-hold.release')
      }
      if (message.holdTool === true) {
        toolReleasePath = join(workloadRoot, 'tool.release')
        env.C1_HOLD_TOOL = toolReleasePath
      }
      if (message.holdChild === true) {
        childReleasePath = join(workloadRoot, 'child.release')
        env.C1_HOLD_CHILD = childReleasePath
      }
      if (message.keylessApproval === true) {
        env.C1_INTERACTION_KEYLESS_APPROVAL = '1'
      }
      if (message.officialKeyedQuestion === true) {
        env.SPLIT_PROCESS_EXTRA_PATCH = processC1Work.timedPatchPath
      }
      if (message.sharedQuestionKey === true) {
        env.SPLIT_PROCESS_EXTRA_PATCH = processC1Work.timedPatchPath
        env.C1_SHARED_QUESTION_CALL_ID = 'interaction-shared-question-key'
      }
      if (message.interactionChildFork === true) {
        lifecycleControlPath = join(workloadRoot, 'lifecycle-control')
        mkdirSync(lifecycleControlPath, { recursive: true, mode: 0o700 })
        env.C1_LIFECYCLE_CONTROL = lifecycleControlPath
        env.C1_INTERACTION_CHILD = '1'
      }
      if (message.questionEligibility === true) {
        eligibilityBarrierPath = join(workloadRoot, 'non-answering-peer.barrier')
        env.C1_HAS_LIVE_CLIENT_PROBE = '1'
        env.C1_NON_ANSWERING_PEER_PROBE = eligibilityBarrierPath
      }
      if (message.timedQuestion === true) {
        env.SPLIT_PROCESS_EXTRA_PATCH = processC1Work.timedPatchPath
        timedAfterBarrierPath = join(workloadRoot, 'after-timed.barrier')
        timedDuplicateBarrierPath = join(workloadRoot, 'duplicate-answer.barrier')
        timedExpiredBarrierPath = join(workloadRoot, 'expired-answer.barrier')
        env.C1_TIMED_QUESTION = '1'
        env.C1_HOLD_AFTER_TIMED = timedAfterBarrierPath
        env.C1_ANSWER_PROBE_DUPLICATE = timedDuplicateBarrierPath
        env.C1_ANSWER_PROBE_EXPIRED = timedExpiredBarrierPath
      }
      if (message.imageProbe === true) {
        const probeDir = join(workloadRoot, 'image-probe')
        mkdirSync(probeDir, { recursive: true, mode: 0o700 })
        imageProbePath = join(probeDir, 'image-probe.jsonl')
        env.C1_PO4A_IMAGE_CAPABLE = '1'
        env.C1_PO4A_IMAGE_PROBE_DIR = probeDir
        if (message.imageSha256 !== undefined) env.C1_PO4A_EXPECTED_IMAGE_SHA256 = message.imageSha256
      }
      if (message.reasoningEffort === true) env.C1_NATIVE_REASONING_EFFORT = '1'
      if (message.commandCancel === true) {
        commandCancelReleasePath = join(workloadRoot, 'command.release')
        env.C1_COMMAND_CANCEL_ROOT = workloadRoot
      }
      if (message.cancelAgent === true) {
        cancelAgentBarrierPath = join(workloadRoot, 'approval-cancel.release')
        env.C1_CANCEL_AGENT = cancelAgentBarrierPath
      }
    }
    if (webUiMode !== undefined) {
      // The isolated Web fixture facts the official Browser needs: the
      // first-run notice acknowledgement (except the fresh-Welcome case) and
      // the Workspace Controller's private Documents override. Neither enables
      // a Web row, seeds the auto-start preference or writes a user Welcome.
      const basePatch = env.SPLIT_PROCESS_EXTRA_PATCH
      const rows = []
      if (basePatch !== undefined) rows.push(readFileSync(basePatch, 'utf8').trimEnd())
      if (webUiMode !== 'fresh') {
        rows.push(
          '- id: ui-settings-general',
          '  config:',
          `    welcomeNoticeVersion: '${PR_A_WELCOME_NOTICE_VERSION}'`,
        )
      }
      const documentsDirectory = join(workRoot, 'documents')
      mkdirSync(documentsDirectory, { recursive: true, mode: 0o700 })
      rows.push(
        '- id: workspace-controller',
        '  config:',
        `    documentsDirectory: '${documentsDirectory}'`,
      )
      const webUiPatchPath = join(workRoot, 'web-ui-fixture.patch.yml')
      writeFileSync(webUiPatchPath, `${rows.join('\n')}\n`, { mode: 0o600 })
      env.SPLIT_PROCESS_EXTRA_PATCH = webUiPatchPath
    }
    if (webFault === 'duplicate-modules') {
      // One real second Loader owner for the official client-modules package.
      // The Web roster's official singleton admission must refuse the enable and
      // withdraw whatever it mounted; no production service is patched.
      const basePatch = env.SPLIT_PROCESS_EXTRA_PATCH
      const base = basePatch === undefined ? '' : `${readFileSync(basePatch, 'utf8').trimEnd()}\n`
      const faultPatchPath = join(workRoot, 'web-duplicate-modules.patch.yml')
      writeFileSync(faultPatchPath, `${base}- insert:\n    - id: modules-duplicate\n      name: '@deepseek-ai/dsh-client-modules'\n      disabled: true\n`, { mode: 0o600 })
      env.SPLIT_PROCESS_EXTRA_PATCH = faultPatchPath
    }
    if (accountPatchPath !== undefined && env.SPLIT_PROCESS_EXTRA_PATCH !== accountPatchPath) {
      const basePatch = readFileSync(env.SPLIT_PROCESS_EXTRA_PATCH, 'utf8').trimEnd()
      writeFileSync(accountPatchPath, `${basePatch}\n${accountPlatformPatchText}`, { mode: 0o600 })
      env.SPLIT_PROCESS_EXTRA_PATCH = accountPatchPath
    }
    if (message.extensionFixtures === true) {
      // The extension fixtures record their real import/apply/dispose facts
      // through this Scene-private sentinel. A normal Host keeps its env.
      env.R8_EXTENSION_CONFIG_SENTINEL = processExtensionFixtures.sentinelPath
    }
  } else {
    source = message.source ?? 'profile'
    if (source !== 'profile' && source !== 'side-old') {
      throw new Error(`START_HOST: upgrade scenes only start profile or side-old Hosts, got ${String(source)}`)
    }
    if (source === 'side-old') {
      if (scene.sideOld === undefined) throw new Error('START_HOST: side-old has not been installed')
      if (installedPayloadHash(scene.sideOld.packageRoot) !== scene.sideOld.payloadHash) {
        throw new Error('START_HOST: the side-old payload changed after its installation')
      }
      expectedVersion = scene.pair.old.version
      entry = scene.sideOld.entries.host
      buildId = scene.sideOld.buildId
    } else {
      const packageRoot = realpathSync(scene.installation.profilePackage)
      const expected = scene.profileInstall
      if (expected === undefined) throw new Error('START_HOST: the active profile install facts are missing')
      if (installedPayloadHash(packageRoot) !== expected.payloadHash) {
        throw new Error('START_HOST: the active profile payload changed after its installation')
      }
      expectedVersion = expected.version
      entry = realpathSync(join(packageRoot, 'dist', 'local-host.mjs'))
      buildId = productionBuildId(packageRoot, scene.pair.targetDshVersion)
    }
    entryRealpath = realpathSync(entry)
  }

  if (env === undefined) {
    workRoot = join(scene.workDir, `c1-${message.scenario}-${String(hosts.length + 1)}`)
    mkdirSync(workRoot, { recursive: true, mode: 0o700 })
    env = {
      ...scene.installation.base.env,
      SPLIT_PROCESS_EXTRA_PATCH: scene.c1Work.patchPath,
      C1_SCENARIO: message.scenario,
      C1_WORK_ROOT: workRoot,
      ...(scene.kind === 'upgrade' && (message.scenario === 'long-turn' || message.scenario === 'active-profile-upgrade')
        ? { C1_HOLD_LONG_TURN: join(workRoot, 'long-turn.release') }
        : {}),
      ...(scene.kind === 'upgrade' && message.scenario === 'active-profile-upgrade'
        ? {
          C1_HOLD_JOB: join(scene.installation.base.cwd, '.upg-job.release'),
          C1_HOLD_CHILD: join(workRoot, 'child.release'),
          C1_HMR_CONTROL_LOG: join(workRoot, 'hmr-control.jsonl'),
        }
        : {}),
      DSH_PI_TUI_ENTRY_RECORDS: '1',
      SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
      SPLIT_PROCESS_PROFILE: 'pi-tui',
      SPLIT_PROCESS_SCRATCH: join(scene.workDir, `host-scratch-${message.scenario}-${String(hosts.length + 1)}`),
    }
    mkdirSync(env.SPLIT_PROCESS_SCRATCH, { recursive: true, mode: 0o700 })
  }
  const hostLabel = message.scenario ?? 'split-process'
  // Same lifecycle gate as the qualification Client: a queued/in-flight
  // START_HOST must never create a detached Host after cleanup took over.
  assertLifecycleOpen('START_HOST')
  const child = spawn(process.execPath, [entryRealpath], {
    cwd: scene.installation.base.cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  })
  let settleClose
  const closePromise = new Promise(resolve => { settleClose = resolve })
  const records = []
  let stderr = ''
  createInterface({ input: child.stdout }).on('line', line => {
    const trimmed = line.trim()
    if (trimmed === '') return
    try {
      records.push(JSON.parse(trimmed))
    } catch {
      stderr += `${trimmed}\n`
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr += chunk })
  const generation = hosts.length + 1
  const hostId = `host-${String(generation)}-${String(child.pid)}-${String(Date.now())}`
  const handle = {
    hostId,
    generation,
    source,
    scenario: scenario ?? message.scenario,
    crashSignal,
    shellCompletionLocality,
    workloadRoot,
    holdReleasePath,
    lifecycleControlPath,
    scopedMcpServerPath,
    jobWorkRoot,
    toolReleasePath,
    childReleasePath,
    eligibilityBarrierPath,
    timedAfterBarrierPath,
    timedDuplicateBarrierPath,
    timedExpiredBarrierPath,
    cancelAgentBarrierPath,
    imageProbePath,
    commandCancelReleasePath,
    acpMutationBarrierPath,
    webUi: webUiMode ?? null,
    webFault: webFault ?? null,
    webChangesNonce,
    daemonUiControl,
    herdr,
    child,
    records,
    workRoot,
    entryRealpath,
    buildId,
    expectedVersion,
    expectedScopeId,
    ready: undefined,
    businessPid: null,
    startedAt: now(),
    starttime: readHostStarttime(child.pid),
    birth: (() => {
      try {
        const observation = readKernelProcess(child.pid)
        return observation.kind === 'alive' ? serializeKernelIdentity(observation.identity) : undefined
      } catch {
        return undefined
      }
    })(),
    closePromise,
    closedAt: undefined,
    exited: false,
    exitResult: undefined,
    spawnError: undefined,
    pgid: child.pid ?? null,
    uiStoppedFacts: undefined,
  }
  activeHost = handle
  hosts.push(handle)
  // Every handler closes over its OWN generation object. A later generation
  // must never receive an earlier child's close/error event.
  child.once('error', error => {
    handle.spawnError = error
    writeReceipt({ phase: 'HOST_SPAWN_ERROR', errorName: boundedError(error), hostId, generation })
  })
  child.once('close', (code, signal) => {
    handle.exited = true
    handle.exitResult = { code, signal }
    handle.closedAt = now()
    settleClose({ code, signal })
    syncHostReceipt()
  })
  appendNote('host-spawned', {
    hostId,
    generation,
    source,
    pid: child.pid ?? null,
    workerPid: receipt.worker?.pid,
    workRoot,
  })
  syncHostReceipt({ phase: 'HOST_SPAWNED' })
  progress(message.requestId, 'HOST_SPAWNED', { hostId, generation, pid: child.pid ?? null, workRoot })
  if (scene.kind === 'process') {
    // The durable checkpoint (host PID/birth/group and, once known, the seat)
    // is written BEFORE this bounded hold; only an external Worker death
    // releases it and the handler always fails afterwards.
    await processProbeHold('host-spawned-before-ack', {
      hostId,
      generation,
      hostPid: child.pid ?? null,
      hostBirth: handle.starttime,
      scopeId: expectedScopeId,
      seat: hostSeatDescriptor(expectedScopeId),
      workerPid: receipt.worker?.pid,
      workerPpid: receipt.worker?.ppid,
    })
  }
  if (process.env.SPLIT_VITEST_UPGRADE_KILL_POINT === 'new-host-spawned-before-ack' && generation === 2) {
    appendNote('host-spawned-before-ack-barrier', {
      hostId,
      generation,
      hostPid: child.pid ?? null,
      workerPid: receipt.worker?.pid,
      workerPpid: receipt.worker?.ppid,
    })
    writeReceipt({ phase: 'HOST_SPAWNED_BEFORE_ACK' })
    await waitForWorkerKillBarrier()
    throw new Error('START_HOST: worker was killed at the host-spawned-before-ack barrier')
  }

  let ready
  try {
    ready = await waitForHostRecord(handle, record => record.m4a0 === 'ready' || record.m4a0 === 'failure',
      `${hostLabel} Host ready`, HOST_READY_TIMEOUT_MS)
  } catch (error) {
    if (handle.spawnError !== undefined && child.pid === undefined) {
      handle.exited = true
      handle.exitResult = { code: null, signal: null }
      handle.closedAt = now()
    } else {
      await terminateHost(handle, 'START_HOST wait failed').catch(() => undefined)
    }
    throw error
  }
  if (ready.m4a0 === 'failure') {
    await terminateHost(handle, 'Host reported startup failure').catch(() => undefined)
    throw new Error(`${hostLabel} Host boot failed: ${JSON.stringify({
      code: ready.code,
      error: ready.error,
      phase: ready.phase,
    })}${stderr === '' ? '' : ' (Host stderr present)'}`)
  }
  if (scene.kind === 'process') {
    const localHost = ready.localHost
    if (localHost === undefined || localHost === null) {
      await terminateHost(handle, 'Host published no identity').catch(() => undefined)
      throw new Error('START_HOST: the process Host published no authenticated identity')
    }
    if (localHost.buildId !== handle.buildId) {
      await terminateHost(handle, 'Host build identity mismatch').catch(() => undefined)
      throw new Error(`START_HOST: Host published buildId ${String(localHost.buildId)} but the installed package is ${String(handle.buildId)}`)
    }
    if (localHost.scopeId !== expectedScopeId) {
      await terminateHost(handle, 'Host scope identity mismatch').catch(() => undefined)
      throw new Error('START_HOST: Host published a scope different from the installed profile scope')
    }
    try {
      assertHostIdentityMatchesKernel(localHost, child.pid, 'START_HOST')
    } catch (error) {
      await terminateHost(handle, 'Host kernel identity mismatch').catch(() => undefined)
      throw error
    }
  } else if (scene.kind === 'upgrade' && ready.localHost?.buildId !== handle.buildId) {
    await terminateHost(handle, 'Host build identity mismatch').catch(() => undefined)
    throw new Error(`START_HOST: Host published buildId ${String(ready.localHost?.buildId)} but the installed ${source} package is ${String(handle.buildId)}`)
  }
  handle.ready = ready
  handle.businessPid = ready.pid ?? null
  syncHostReceipt({ phase: 'HOST_READY' })
  return {
    hostId,
    generation,
    ready,
    workRoot,
    source,
    scenario: handle.scenario ?? null,
    crashSignal: handle.crashSignal ?? null,
    workloadRoot: handle.workloadRoot ?? null,
    holdReleasePath: handle.holdReleasePath ?? null,
    lifecycleControlPath: handle.lifecycleControlPath ?? null,
    scopedMcpServerPath: handle.scopedMcpServerPath ?? null,
    jobWorkRoot: handle.jobWorkRoot ?? null,
    toolReleasePath: handle.toolReleasePath ?? null,
    childReleasePath: handle.childReleasePath ?? null,
    eligibilityBarrierPath: handle.eligibilityBarrierPath ?? null,
    timedAfterBarrierPath: handle.timedAfterBarrierPath ?? null,
    timedDuplicateBarrierPath: handle.timedDuplicateBarrierPath ?? null,
    timedExpiredBarrierPath: handle.timedExpiredBarrierPath ?? null,
    cancelAgentBarrierPath: handle.cancelAgentBarrierPath ?? null,
    imageProbePath: handle.imageProbePath ?? null,
    commandCancelReleasePath: handle.commandCancelReleasePath ?? null,
    webUi: handle.webUi ?? null,
    webFault: handle.webFault ?? null,
    webChangesNonce: handle.webChangesNonce ?? null,
    daemonUiControl: handle.daemonUiControl === true,
    hostBirth: handle.birth ?? null,
    hostStarttime: handle.starttime ?? null,
    promptEvidencePath: typeof env?.SPLIT_PROCESS_PROMPT_EVIDENCE === 'string'
      ? env.SPLIT_PROCESS_PROMPT_EVIDENCE
      : null,
    herdr: handle.herdr === undefined || handle.herdr === null
      ? null
      : {
          paneId: handle.herdr.paneId,
          binPath: handle.herdr.binPath,
          socketPath: handle.herdr.socketPath,
          logPath: handle.herdr.logPath,
        },
    buildId: handle.buildId,
    scopeId: expectedScopeId,
    pgid: hostPgid(handle),
    entryRealpath: handle.entryRealpath,
  }
}

async function queryHostStatus(handle) {
  if (handle === undefined || handle.exited || handle.child.exitCode !== null || handle.child.signalCode !== null) {
    throw new Error('HOST_STATUS: Host already exited')
  }
  if (!pidAlive(handle.child.pid) || !processGroupAlive(hostPgid(handle))) {
    throw new Error('HOST_STATUS: Host OS process or process group is not alive')
  }
  const hostRequestId = `supervisor-host-status-${String(++hostStatusSequence)}`
  handle.child.stdin.write(`${JSON.stringify({ op: 'status', requestId: hostRequestId })}\n`)
  const status = await waitForHostRecord(handle,
    record => record.m4a0 === 'status' && record.requestId === hostRequestId,
    `Host status ${hostRequestId}`, 30_000)
  if (status.localHost === undefined || status.localHost === null) {
    throw new Error('HOST_STATUS: the official status response carries no localHost identity')
  }
  return status
}

async function handleHostStatus(message) {
  const handle = activeHost
  if (handle === undefined || handle.hostId !== message.hostId) throw new Error('HOST_STATUS: unknown hostId')
  const status = await queryHostStatus(handle)
  if (handle.daemonUiControl === true) {
    // The real stop admission writes `stop-requested` synchronously, before the
    // asynchronous stop; the live status observation must still see NONE for
    // this exact registered Host. This is the accepted no-stop negative, not a
    // separate E2E count of the in-process admin call.
    const stopAdmissions = handle.records.filter(record => record?.m4a0 === 'stop-requested'
      && record.processRole === 'host' && record.pid === handle.child.pid)
    if (stopAdmissions.length > 0) {
      throw new Error('HOST_STATUS: the live daemonUiControl Host already admitted a stop request')
    }
  }
  return status
}

function requireAccountSceneHost(message, label) {
  requireProcessScene(label)
  if (!browserAdmissionOpen) throw new Error(`${label}: Browser resource admission is closed`)
  const handle = activeHost
  if (handle === undefined || handle.hostId !== message.hostId) throw new Error(`${label}: unknown hostId`)
  if (handle.exited) throw new Error(`${label}: Host already exited`)
  if (accountPlatform === undefined) throw new Error(`${label}: this Host has no controlled Account Platform`)
  return handle
}

function accountBrowserOwner() {
  if (!browserAdmissionOpen) throw new Error('ACCOUNT_BROWSER_ACTION: Browser resource admission is closed')
  if (accountBrowser === undefined) {
    if (accountBrowserModule === undefined) throw new Error('ACCOUNT_BROWSER_ACTION: the Browser owner module is not loaded')
    accountBrowser = accountBrowserModule.createAccountBrowser({
      platform: accountPlatform,
      browser: sharedBrowserResource(),
      onCheckpoint: (point, detail) => {
        appendNote(point, { ...detail, workerPid: receipt.worker?.pid, workerPpid: receipt.worker?.ppid, workerBirth: receipt.worker?.birth })
        writeReceipt({ accountBrowser: { ...(receipt.accountBrowser ?? {}), point, ...detail, ...accountBrowser?.observation(), workerPid: receipt.worker?.pid } })
      },
    })
  }
  return accountBrowser
}

async function handleAccountPlatformObservation(message) {
  requireAccountSceneHost(message, 'ACCOUNT_PLATFORM_OBSERVATION')
  const facts = accountPlatform.observation()
  writeReceipt({ accountPlatform: facts })
  return facts
}

async function handleAccountBrowserAction(message) {
  const handle = requireAccountSceneHost(message, 'ACCOUNT_BROWSER_ACTION')
  if (!processBrowserIntent) throw new Error('ACCOUNT_BROWSER_ACTION: this Scene has no browser intent')
  const action = message.action
  if (action === null || typeof action !== 'object') throw new Error('ACCOUNT_BROWSER_ACTION: action must be an object')
  if (action.kind === 'prepare') {
    return await accountBrowserOwner().prepare()
  }
  if (action.kind === 'complete-oauth') {
    if (typeof action.authorizeUrl !== 'string') throw new Error('ACCOUNT_BROWSER_ACTION: authorizeUrl must be a string')
    const url = new URL(action.authorizeUrl)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
      throw new Error('ACCOUNT_BROWSER_ACTION: authorizeUrl must be a loopback HTTP URL')
    }
    if (accountPlatform === undefined || !accountPlatform.matchesCurrentAuthorizeUrl(action.authorizeUrl)) {
      throw new Error('ACCOUNT_BROWSER_ACTION: authorizeUrl is not the current Platform attempt')
    }
    return {
      completed: await accountBrowserOwner().completeOAuth(action.authorizeUrl, { holdRequest: action.holdRequest === true }),
    }
  }
  if (action.kind === 'web-menu') {
    const files = readScopeFiles(scene.installation.dshHome, processScope.scopeId)
    const launch = JSON.parse(readFileSync(join(files.scopeDir, 'launch.json'), 'utf8'))
    const authenticated = new URL(launch.connectUrl)
    authenticated.pathname = '/'
    authenticated.hash = ''
    if (authenticated.origin !== handle.ready.localHost.origin) {
      throw new Error('ACCOUNT_BROWSER_ACTION: Web launch material does not match the authenticated Host')
    }
    return await accountBrowserOwner().readWebAccountMenu(authenticated.href)
  }
  throw new Error(`ACCOUNT_BROWSER_ACTION: unsupported action ${JSON.stringify(action.kind)}`)
}

/**
 * The ONE shared Browser resource of this Supervisor. Account and Web are
 * consumers of the same launch/connection/context/close ownership; the
 * Supervisor never lets either consumer create a second Chromium world.
 */
function sharedBrowserResource() {
  if (browserResource === undefined) {
    if (browserModule === undefined) throw new Error('the shared Browser module is not loaded')
    browserResource = browserModule.createBrowserResource({
      checkpointPrefix: 'process-browser',
      captureKernelIdentity: pid => workerKernelBirth(pid) ?? null,
      browserProcessTerminal: accountBrowserProcessTerminal,
      onCheckpoint: (point, detail) => publishSharedBrowserCheckpoint(point, detail),
    })
  }
  return browserResource
}

/** Publish one shared-resource checkpoint under the ACTIVE consumer's receipt. */
function publishSharedBrowserCheckpoint(point, detail) {
  const suffix = point.startsWith('process-browser')
    ? point.slice('process-browser'.length)
    : `-${point}`
  const worker = {
    workerPid: receipt.worker?.pid,
    workerPpid: receipt.worker?.ppid,
    workerBirth: receipt.worker?.birth,
  }
  if (accountBrowser !== undefined) {
    const mapped = `account-browser${suffix}`
    appendNote(mapped, { ...detail, ...worker })
    writeReceipt({
      accountBrowser: {
        ...(receipt.accountBrowser ?? {}),
        point: mapped,
        ...detail,
        ...accountBrowser.observation(),
        workerPid: receipt.worker?.pid,
      },
    })
    return
  }
  if (webBrowser !== undefined) {
    const mapped = `web-browser${suffix}`
    appendNote(mapped, { ...detail, ...worker })
    writeReceipt({
      webBrowser: {
        ...(receipt.webBrowser ?? {}),
        point: mapped,
        ...detail,
        ...webBrowser.observation(),
        workerPid: receipt.worker?.pid,
      },
    })
    return
  }
  appendNote(point, { ...detail, ...worker })
}

function requireWebSceneHost(message, label) {
  requireProcessScene(label)
  if (!browserAdmissionOpen) throw new Error(`${label}: Browser resource admission is closed`)
  const handle = activeHost
  if (handle === undefined || handle.hostId !== message.hostId) throw new Error(`${label}: unknown hostId`)
  if (handle.exited) throw new Error(`${label}: Host already exited`)
  return handle
}

/**
 * The current Host's official launch material. The raw token never leaves this
 * function's caller; the Web consumer receives only the index URL it must
 * navigate to, and no Worker payload ever carries it.
 */
function webHostAccess(handle = activeHost) {
  requireProcessScene('WEB_HOST_ACCESS')
  if (handle === undefined || handle.exited) throw new Error('WEB_HOST_ACCESS: no live Host')
  const scopeId = handle.ready?.localHost?.scopeId ?? processScope?.scopeId
  if (typeof scopeId !== 'string' || scopeId === '') throw new Error('WEB_HOST_ACCESS: the Host scope is not recorded')
  const files = readScopeFiles(scene.installation.dshHome, scopeId)
  const launch = files.launch
  const origin = handle.ready?.localHost?.origin
  if (typeof launch?.connectUrl !== 'string') throw new Error('WEB_HOST_ACCESS: the Host launch material is missing')
  let connect
  try {
    connect = new URL(launch.connectUrl)
  } catch {
    throw new Error('WEB_HOST_ACCESS: the Host launch material is unreadable')
  }
  if (connect.origin !== origin) throw new Error('WEB_HOST_ACCESS: the launch material does not match the authenticated Host')
  const token = connect.searchParams.get('token')
  if (typeof token !== 'string' || token === '') throw new Error('WEB_HOST_ACCESS: the launch material carries no token')
  const launchUrl = new URL('/', origin)
  launchUrl.searchParams.set('token', token)
  return {
    hostId: handle.hostId,
    instanceId: handle.ready?.localHost?.instanceId ?? null,
    origin,
    launchUrl: launchUrl.href,
  }
}

function webBrowserOwner() {
  if (!browserAdmissionOpen) throw new Error('WEB_BROWSER_ACTION: Browser resource admission is closed')
  if (!processBrowserIntent) throw new Error('WEB_BROWSER_ACTION: this Scene has no Browser intent')
  if (webBrowser === undefined) {
    if (webBrowserModule === undefined) throw new Error('WEB_BROWSER_ACTION: the Web Browser module is not loaded')
    if (webUploadRoot === undefined) {
      webUploadRoot = join(scene.workDir, 'web-upload')
      mkdirSync(webUploadRoot, { recursive: true, mode: 0o700 })
    }
    webBrowser = webBrowserModule.createWebBrowser({
      browser: sharedBrowserResource(),
      hostAccess: () => webHostAccess(),
      runRoot: webUploadRoot,
      onCheckpoint: (point, detail) => {
        appendNote(point, { ...detail, workerPid: receipt.worker?.pid, workerPpid: receipt.worker?.ppid, workerBirth: receipt.worker?.birth })
        writeReceipt({ webBrowser: { ...(receipt.webBrowser ?? {}), point, ...detail, ...webBrowser?.observation(), workerPid: receipt.worker?.pid } })
      },
    })
  }
  return webBrowser
}

/** The fixed Web Browser action vocabulary and its Worker-supplied fields. */
const WEB_BROWSER_ACTION_FIELDS = new Map([
  ['login', new Set()],
  ['login-fresh', new Set()],
  ['reload', new Set()],
  ['new-session', new Set(['workspaceId'])],
  ['workspaces', new Set()],
  ['open-session', new Set(['sessionId'])],
  ['send-prompt', new Set(['text'])],
  ['conversation', new Set(['marker', 'required', 'minCount'])],
  ['question-read', new Set()],
  ['question-settled', new Set(['callId'])],
  ['question-answer', new Set(['option'])],
  ['approval-read', new Set()],
  ['approval-settled', new Set(['approvalId'])],
  ['approval-answer', new Set(['button'])],
  ['plugin-inventory', new Set()],
  ['message-feedback', new Set()],
  ['reference', new Set(['sessionId', 'candidateSessionId', 'marker'])],
  ['welcome', new Set(['theme', 'acknowledge'])],
  ['appearance-theme', new Set(['theme'])],
  ['theme-read', new Set()],
  ['upload', new Set(['file', 'marker'])],
  ['workspace-shell', new Set(['marker'])],
  ['changed-files', new Set(['sessionId'])],
  ['changed-diff', new Set(['sessionId', 'seq'])],
  ['offline', new Set(['marks'])],
  ['session-markdown', new Set(['sessionId', 'marker'])],
  ['old-auth-probe', new Set()],
  ['http-negatives', new Set()],
  ['authenticated-source-negatives', new Set()],
  ['observation-marks', new Set()],
  ['observation', new Set()],
  ['body-text', new Set()],
  ['authenticated-api', new Set()],
  ['authenticated-local-host', new Set()],
])

function sceneSessionExists(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  const root = join(scene.installation.dshHome, 'sessions')
  if (!existsSync(root)) return false
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    if (existsSync(join(root, project.name, sessionId))) return true
  }
  return false
}

async function handleWebBrowserAction(message) {
  assertLifecycleOpen('WEB_BROWSER_ACTION')
  const action = message.action
  if (action === null || typeof action !== 'object' || Array.isArray(action)) {
    throw new Error('WEB_BROWSER_ACTION: action must be an object')
  }
  const kind = action.kind
  if (typeof kind !== 'string' || !WEB_BROWSER_ACTION_FIELDS.has(kind)) {
    throw new Error(`WEB_BROWSER_ACTION: unsupported action ${JSON.stringify(kind)}`)
  }
  // `offline` is the one read that survives the observed Host death: it
  // observes the SAME Browser page already bound to the killed Host. Every
  // other action requires the live current Host.
  const crashedOffline = kind === 'offline'
    && typeof message.hostId === 'string'
    && hosts.some(handle => handle.hostId === message.hostId && (handle.exited === true || handle.finished === true))
  if (!crashedOffline) requireWebSceneHost(message, 'WEB_BROWSER_ACTION')
  const allowed = WEB_BROWSER_ACTION_FIELDS.get(kind)
  const unexpected = Object.keys(action).filter(key => key !== 'kind' && !allowed.has(key))
  if (unexpected.length > 0) {
    throw new Error(`WEB_BROWSER_ACTION: ${kind} rejects fields ${unexpected.join(', ')}`)
  }
  if (typeof action.sessionId === 'string' && !sceneSessionExists(action.sessionId)) {
    throw new Error(`WEB_BROWSER_ACTION: ${kind} names an unknown Scene Session`)
  }
  const payload = await webBrowserOwner().action(kind,
    kind === 'offline' ? { ...action, hostId: message.hostId } : action)
  return payload
}

/** The installed candidate's declared Web Loader rows (never live state). */
async function handleWebDeclaredRows() {
  requireProcessScene('WEB_DECLARED_ROWS')
  const rows = readDeclaredWebRows(scene.installation.profilePackage)
  return { rows: rows.map(row => ({ id: row.id, name: row.name, disabled: row.disabled })) }
}

/**
 * The authenticated index / graph / SSE facts of the CURRENT Host. The raw
 * token and cookie stay inside this function; only statuses and public graph
 * facts cross the Worker boundary.
 */
async function handleWebServingFacts(message) {
  const handle = requireWebSceneHost(message, 'WEB_SERVING_FACTS')
  const access = webHostAccess(handle)
  const files = readScopeFiles(scene.installation.dshHome, handle.ready.localHost.scopeId)
  const facts = await readHostWebIndex(access.origin, files.launch, 'WEB_SERVING_FACTS')
  const graph = facts.graph
  const graphBatches = []
  if (graph !== undefined && Array.isArray(graph.batches)) {
    for (const batch of graph.batches) {
      if (typeof batch?.url !== 'string') continue
      const response = await fetchStatus(new URL(batch.url, `${access.origin}/`).href)
      graphBatches.push({ phase: batch.phase ?? null, status: response.status, bytes: response.body.length })
    }
  }
  const unknownPlugin = await fetchStatus(`${access.origin}/plugins/@deepseek-ai/dsh-client-does-not-exist/client.js`)
  const sse = await sseProbe(access.origin, '/plugins/events')
  let sseFirst
  if (sse.chunk !== '') {
    const data = sse.chunk.split('\n')
      .filter(line => line.startsWith('data: '))
      .map(line => line.slice(6))[0]
    if (data !== undefined) {
      try {
        const parsed = JSON.parse(data)
        sseFirst = { type: parsed.type ?? null, rev: parsed.graph?.rev ?? parsed.rev ?? null }
      } catch {
        sseFirst = { type: 'unparsed', rev: null }
      }
    }
  }
  return {
    tokenPresent: typeof facts.token === 'string' && facts.token !== '',
    exchangeStatus: facts.exchange.status,
    exchangeNoStore: /\bno-store\b/iu.test(facts.exchange.headers.get('cache-control') ?? ''),
    cookieIssued: facts.cookie !== '',
    indexStatus: facts.index.status,
    hasModuleLoader: facts.hasModuleLoader,
    graphReleaseVersion: graph?.release?.version ?? null,
    graphRev: graph?.rev ?? null,
    graphEntries: Array.isArray(graph?.entries) ? graph.entries.length : 0,
    graphEntryIds: Array.isArray(graph?.entries)
      ? graph.entries.map(entry => entry?.id).filter(id => typeof id === 'string').slice(0, 300)
      : [],
    graphBatches,
    unknownPluginStatus: unknownPlugin.status,
    sseStatus: sse.status,
    sseContentType: sse.contentType,
    sseFirst: sseFirst ?? null,
  }
}

/** The isolated platform opener stub: it records only safe URL-shape facts. */
function webCliOpenerStub(origin, token) {
  if (webCliOpener === undefined) {
    const bin = join(scene.workDir, 'web-cli-bin')
    mkdirSync(bin, { recursive: true, mode: 0o700 })
    const log = join(scene.workDir, 'web-cli-opener.json')
    const name = process.platform === 'darwin' ? 'open' : 'xdg-open'
    const script = join(bin, name)
    writeFileSync(script, [
      '#!/bin/sh',
      'umask 077',
      'url="$1"',
      'origin="$WEB_OPEN_ORIGIN"',
      'log="$WEB_OPEN_LOG"',
      'same=0',
      'token=0',
      'single=0',
      'match=0',
      'case "$url" in',
      '  "$origin"/\\?token=*) same=1;;',
      'esac',
      'case "$url" in',
      '  *\\?token=*\\&*) single=0;;',
      '  *\\?token=*) single=1;;',
      'esac',
      'case "$url" in',
      '  *\\?token=*) token=1; got="${url#*\\?token=}"; got="${got%%&*}" ;;',
      '  *) got="" ;;',
      'esac',
      'if [ "$token" = "1" ] && [ "$got" = "$WEB_OPEN_TOKEN" ]; then match=1; fi',
      'printf \'{"sameOrigin":%s,"token":%s,"tokenMatch":%s,"singleToken":%s}\\n\' "$same" "$token" "$match" "$single" >> "$log"',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 })
    webCliOpener = { bin, log, name }
  }
  // The expected origin/token are per invocation: the current active Host's
  // own launch material. The token is passed only through the opener's
  // environment and is never written to a file.
  return { ...webCliOpener, origin, token }
}

/** Classify both Web CLI streams and project one safe result. */
async function projectWebCliStdout(verb, stdout, stderr, access, exit, truncated) {
  if (truncated) throw new Error(`WEB_CLI_OUTPUT: ${verb} exceeded the bounded capture`)
  if (/https?:\/\//iu.test(stderr) || /token=/iu.test(stderr) || /cookie=/iu.test(stderr)) {
    throw new Error('WEB_CLI_STDERR: a Web CLI diagnostic leaked credential material')
  }
  const stderrLines = stderr.split('\n').map(line => line.trim()).filter(line => line !== '')
  if (stderrLines.length > 1) {
    throw new Error('WEB_CLI_STDERR: the Web CLI wrote more than one diagnostic line')
  }
  const codeMatch = stderrLines.length === 0
    ? null
    : /^dsh-pi-tui web: ([A-Z_]+): (.+)$/u.exec(stderrLines[0])
  if (stderrLines.length === 1 && codeMatch === null) {
    throw new Error('WEB_CLI_STDERR: the Web CLI wrote an unrecognized diagnostic')
  }
  const stderrFacts = {
    stderrEmpty: stderrLines.length === 0,
    stderrCode: codeMatch?.[1] ?? null,
    recoveryHint: codeMatch === null ? false : /daemon start/u.test(codeMatch[2]),
  }
  const stderrSummary = codeMatch === null ? '' : codeMatch[1]
  if (exit !== undefined && exit.code !== 0) {
    // A failed `open` must not have invoked the local opener at all.
    const openerFacts = verb === 'open' && webCliOpener !== undefined
      ? {
          openerInvocations: existsSync(webCliOpener.log)
            ? readFileSync(webCliOpener.log, 'utf8').split('\n').filter(line => line !== '').length
            : 0,
        }
      : {}
    if (stdout === '') return { stdout: '', facts: { ...stderrFacts, ...openerFacts }, stderrSummary }
    if ((verb === 'enable' || verb === 'disable' || verb === 'status')
      && /^web=(enabled|disabled|changing|unavailable)\n$/u.test(stdout)) {
      return {
        stdout,
        facts: { state: stdout.slice(4, -1), stdoutShape: 'state-line', ...stderrFacts, ...openerFacts },
        stderrSummary,
      }
    }
    throw new Error(`WEB_CLI_STDOUT: ${verb} wrote an unexpected failure stdout shape (${String(stdout.length)} bytes)`)
  }
  if (stderrLines.length > 0) throw new Error('WEB_CLI_STDERR: a successful Web CLI call wrote stderr')
  if (verb === 'status' || verb === 'enable' || verb === 'disable') {
    const match = /^web=(enabled|disabled|changing|unavailable)\n$/u.exec(stdout)
    if (match === null) {
      throw new Error(`WEB_CLI_STDOUT: ${verb} did not print exactly one state line (${String(stdout.length)} bytes)`)
    }
    return { stdout, facts: { state: match[1], stdoutShape: 'state-line', ...stderrFacts }, stderrSummary: '' }
  }
  if (verb === 'url') {
    if (!stdout.endsWith('\n') || stdout.slice(0, -1).includes('\n')) {
      throw new Error('WEB_CLI_STDOUT: url must print exactly one line')
    }
    if (access === undefined) throw new Error('WEB_CLI_STDOUT: url succeeded without a live Host')
    let url
    try {
      url = new URL(stdout.trim())
    } catch {
      throw new Error('WEB_CLI_STDOUT: url stdout is not a URL')
    }
    if (url.protocol !== 'http:' || url.origin !== access.origin || url.pathname !== '/'
      || url.username !== '' || url.password !== '' || url.hash !== ''
      || [...url.searchParams.keys()].length !== 1
      || url.searchParams.getAll('token').length !== 1
      || url.searchParams.get('token') === '') {
      throw new Error('WEB_CLI_STDOUT: url stdout is not one canonical authenticated loopback URL')
    }
    const exchange = await fetch(url.href, { redirect: 'manual', cache: 'no-store' })
    const setCookie = exchange.headers.getSetCookie?.() ?? []
    const cookie = setCookie[0]?.split(';', 1)[0] ?? ''
    await exchange.body?.cancel()
    if (exchange.status !== 303 || cookie === ''
      || !/\bno-store\b/iu.test(exchange.headers.get('cache-control') ?? '')) {
      throw new Error('WEB_CLI_STDOUT: the url token exchange did not produce the official cookie')
    }
    const index = await fetch(`${access.origin}/`, { headers: { cookie }, redirect: 'manual', cache: 'no-store' })
    const body = await index.text()
    if (index.status !== 200 || !body.includes('__ModuleLoader__')) {
      throw new Error('WEB_CLI_STDOUT: the url cookie did not reach the official Web index')
    }
    // The URL is deliberately not returned, retained or written anywhere.
    return {
      stdout: '',
      facts: {
        urlShape: 'canonical',
        tokenPresent: true,
        exchangeStatus: exchange.status,
        exchangeNoStore: true,
        cookieIssued: true,
        indexStatus: index.status,
        hasModuleLoader: true,
        ...stderrFacts,
      },
      stderrSummary: '',
    }
  }
  if (verb === 'open') {
    if (stdout !== 'browser=requested\n') {
      throw new Error('WEB_CLI_STDOUT: open did not print exactly browser=requested')
    }
    if (webCliOpener === undefined) throw new Error('WEB_CLI_STDOUT: the opener stub was not installed')
    // The owned CLI helper has already reached its terminal; the opener's own
    // complete record is read only now, never during a partial write.
    const openerDeadline = Date.now() + 5_000
    let text = ''
    for (;;) {
      const current = existsSync(webCliOpener.log) ? readFileSync(webCliOpener.log, 'utf8') : ''
      if (current.endsWith('\n') && current.trim() !== '') {
        text = current
        break
      }
      if (Date.now() >= openerDeadline) throw new Error('WEB_CLI_STDOUT: the opener stub was never invoked')
      await sleep(25)
    }
    const invocations = text.split('\n').filter(line => line !== '')
    if (invocations.length !== 1) {
      throw new Error(`WEB_CLI_STDOUT: the opener stub ran ${String(invocations.length)} times`)
    }
    let parsed
    try {
      parsed = JSON.parse(invocations[0])
    } catch {
      throw new Error('WEB_CLI_STDOUT: the opener stub wrote an unreadable fact')
    }
    if (parsed.sameOrigin !== 1 || parsed.token !== 1 || parsed.tokenMatch !== 1 || parsed.singleToken !== 1) {
      throw new Error('WEB_CLI_STDOUT: the opener did not receive the current Host canonical token URL')
    }
    return {
      stdout,
      facts: {
        openerInvocations: invocations.length,
        openerSameOrigin: true,
        openerTokenPresent: true,
        openerTokenMatch: true,
        openerSingleToken: true,
        urlEmitted: false,
        ...stderrFacts,
      },
      stderrSummary: '',
    }
  }
  throw new Error(`WEB_CLI_STDOUT: unsupported verb ${JSON.stringify(verb)}`)
}

async function handleWebCli(message) {
  requireProcessScene('WEB_CLI')
  assertLifecycleOpen('WEB_CLI')
  const verb = message.verb
  if (verb !== 'status' && verb !== 'enable' && verb !== 'disable' && verb !== 'url' && verb !== 'open') {
    throw codedInputError('INPUT_WEB_CLI_VERB', `WEB_CLI: unknown verb ${JSON.stringify(verb)}`)
  }
  const handle = activeHost
  const live = handle !== undefined && !handle.exited
  const access = live ? webHostAccess(handle) : undefined
  const openerToken = access === undefined ? undefined : new URL(access.launchUrl).searchParams.get('token') ?? undefined
  const opener = webCliOpenerStub(access?.origin ?? '', openerToken)
  const env = {
    ...scene.installation.base.env,
    PATH: `${opener.bin}:${scene.installation.base.env.PATH ?? process.env.PATH ?? '/usr/bin:/bin'}`,
    WEB_OPEN_LOG: opener.log,
    WEB_OPEN_ORIGIN: access?.origin ?? '',
    WEB_OPEN_TOKEN: opener.token ?? '',
  }
  const handleResult = await runTrackedOnce(
    scene.installation.dshInvocation,
    ['--profile', 'pi-tui', 'web', verb],
    scene.installation.profileDir,
    env,
    `installed web CLI ${verb}`,
    180_000,
    {
      projectStdout: async (stdout, exit, meta) =>
        await projectWebCliStdout(verb, stdout, meta.stderr, access, exit, meta.truncated),
    },
  )
  const projection = handleResult.cliProjection ?? { stdout: '', facts: {} }
  const facts = projection.facts
  return {
    verb,
    exit: handleResult.terminal.exit,
    stdout: projection.stdout,
    stderr: '',
    stderrEmpty: facts.stderrEmpty === true,
    stderrCode: facts.stderrCode ?? null,
    facts,
    helperEntryId: handleResult.entryId,
  }
}

/**
 * Fixed anonymous / wrong-source / forged-cookie probes against the ONE
 * Owner-only Web control route. The owner cookie is derived through the real
 * launch token so a valid-but-wrong-source request is actually authenticated.
 */
async function handleWebControlNegatives(message) {
  const handle = requireWebSceneHost(message, 'WEB_CONTROL_NEGATIVES')
  const access = webHostAccess(handle)
  const files = readScopeFiles(scene.installation.dshHome, handle.ready.localHost.scopeId)
  const connectUrl = new URL(files.launch.connectUrl)
  connectUrl.searchParams.set('interactions', 'answer')
  const exchange = await fetch(connectUrl, { redirect: 'manual', cache: 'no-store' })
  const setCookie = exchange.headers.getSetCookie?.() ?? []
  const cookie = setCookie[0]?.split(';', 1)[0]?.trim() ?? ''
  await exchange.body?.cancel()
  if (exchange.status !== 302 || cookie === '') {
    throw new Error('WEB_CONTROL_NEGATIVES: the real /connect handshake did not mint an owner cookie')
  }
  const forged = withInvalidSignature(cookie)
  const instanceId = handle.ready?.localHost?.instanceId
  if (typeof instanceId !== 'string' || instanceId === '') {
    throw new Error('WEB_CONTROL_NEGATIVES: the Host has no published instance id')
  }
  const route = `${access.origin}/api/pi-tui.web-control`
  const bodyFor = op => JSON.stringify({ schema: 1, instanceId, op })
  const anonymousGet = await httpStatus(route)
  const anonymousPost = await httpStatus(route, { 'content-type': 'application/json' }, 'POST', bodyFor('enable'))
  const forgedGet = await httpStatus(route, { cookie: forged })
  const forgedEnable = await httpStatus(route, { 'content-type': 'application/json', cookie: forged }, 'POST', bodyFor('enable'))
  const ownerGet = await rawHttp(route, { cookie })
  const ownerBody = ownerGet.body
  let ownerState
  try {
    const parsed = JSON.parse(ownerBody)
    if (parsed?.schema === 1 && parsed.instanceId === instanceId) ownerState = parsed.state
  } catch {
    ownerState = undefined
  }
  const wrongHost = await httpStatus(route, { cookie, Host: 'wrong-host.example' })
  const wrongOrigin = await httpStatus(route, { cookie, origin: 'http://wrong-origin.example', 'content-type': 'application/json' }, 'POST', bodyFor('disable'))
  // A real authenticated request for a FOREIGN Host instance is the legacy
  // admission negative: it is not a forged cookie and must not dispatch here.
  const foreignInstance = '22222222-2222-4222-8222-222222222222'
  const wrongInstance = await httpStatus(route,
    { cookie, 'content-type': 'application/json' },
    'POST', JSON.stringify({ schema: 1, instanceId: foreignInstance, op: 'enable' }))
  const unknownOp = await httpStatus(route,
    { cookie, 'content-type': 'application/json' },
    'POST', JSON.stringify({ schema: 1, instanceId, op: 'destroy' }))
  const extraField = await httpStatus(route,
    { cookie, 'content-type': 'application/json' },
    'POST', JSON.stringify({ schema: 1, instanceId, op: 'enable', extra: true }))
  const crossSite = await httpStatus(route, {
    cookie,
    'content-type': 'application/json',
    origin: 'http://evil.example',
    'sec-fetch-site': 'cross-site',
  }, 'POST', bodyFor('disable'))
  return {
    anonymousGet,
    anonymousPost,
    forgedGet,
    forgedEnable,
    ownerGet: ownerGet.status,
    ownerState: ownerState ?? null,
    wrongHostAuthenticated: wrongHost,
    wrongOriginAuthenticated: wrongOrigin,
    wrongInstance,
    unknownOp,
    extraField,
    crossSiteAuthenticated: crossSite,
  }
}

/**
 * Real Owner-only ACP status/control routes. The Host is a P4-I-owned public
 * daemon producer, so the authenticated scope files are the authority; no
 * active Host handle or Worker-supplied path is accepted.
 */
async function handleAcpControlNegatives(message) {
  const label = 'ACP_CONTROL_NEGATIVES'
  if (scene?.kind !== 'process') throw new Error(`${label}: a process Scene is required`)
  if (independentDaemonSceneMode === undefined) throw new Error(`${label}: the Scene was not bootstrapped with independentDaemon`)
  if (message.hostId !== undefined) throw new Error(`${label}: this handler accepts no Worker-supplied hostId`)
  const files = readScopeFiles(scene.installation.dshHome, processScope.scopeId)
  const origin = files.registry?.origin
  const launch = files.launch
  const instanceId = files.registry?.instanceId
  if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(origin) || launch === undefined
    || typeof instanceId !== 'string' || instanceId === '') {
    throw new Error(`${label}: the public Host has no authenticated scope/instance`)
  }
  const cookie = await exchangeCookie(origin, launch)
  const forged = withInvalidSignature(cookie)
  const statusRoute = `${origin}/api/pi-tui.acp-status`
  const controlRoute = `${origin}/api/pi-tui.acp-control`
  const bodyFor = op => JSON.stringify({ schema: 1, instanceId, op })
  const parseState = body => {
    try {
      const parsed = JSON.parse(body)
      const state = parsed?.schema === 1 && parsed?.instanceId === instanceId ? parsed?.status?.state : undefined
      return typeof state === 'string' && ['enabled', 'disabled', 'changing', 'unavailable'].includes(state) ? state : null
    } catch {
      return null
    }
  }
  const owner = await rawHttp(statusRoute, { cookie })
  const ownerState = parseState(owner.body)
  // A refused control body must still be a real mutation of the opposite state:
  // Off uses enable; Enabled uses disable. An idempotent "enable" cannot prove
  // that an unauthenticated mutation was denied.
  const op = ownerState === 'enabled' ? 'disable' : 'enable'
  const anonymousGet = await httpStatus(statusRoute)
  const anonymousControl = await httpStatus(controlRoute, { 'content-type': 'application/json' }, 'POST', bodyFor(op))
  const forgedGet = await httpStatus(statusRoute, { cookie: forged })
  const forgedControl = await httpStatus(controlRoute, { 'content-type': 'application/json', cookie: forged }, 'POST', bodyFor(op))
  const wrongInstance = await httpStatus(controlRoute, { cookie, 'content-type': 'application/json' },
    'POST', JSON.stringify({ schema: 1, instanceId: '22222222-2222-4222-8222-222222222222', op }))
  const unknownOp = await httpStatus(controlRoute, { cookie, 'content-type': 'application/json' },
    'POST', JSON.stringify({ schema: 1, instanceId, op: 'destroy' }))
  const extraField = await httpStatus(controlRoute, { cookie, 'content-type': 'application/json' },
    'POST', JSON.stringify({ schema: 1, instanceId, op, extra: true }))
  const oversize = await httpStatus(controlRoute, { cookie, 'content-type': 'application/json' },
    'POST', JSON.stringify({ schema: 1, instanceId, op, pad: 'x'.repeat(600) }))
  const wrongMethod = await httpStatus(controlRoute, { cookie })
  const after = await rawHttp(statusRoute, { cookie })
  return {
    anonymousGet,
    anonymousControl,
    forgedGet,
    forgedControl,
    ownerStatus: owner.status,
    ownerState,
    ownerInstanceId: instanceId,
    ownerCacheControl: owner.cacheControl,
    wrongInstance,
    unknownOp,
    extraField,
    oversize,
    wrongMethod,
    stateAfter: parseState(after.body),
  }
}

/** One bounded raw HTTP status with explicit headers (no Browser API). */
function httpStatus(url, headers = {}, method = 'GET', body) {
  return new Promise(resolve => {
    const request = httpRequest(url, { method, headers, timeout: 10_000 }, response => {
      response.destroy()
      resolve(response.statusCode ?? 0)
    })
    request.on('timeout', () => { request.destroy(); resolve('timeout') })
    request.on('error', error => resolve(`refused:${error?.code ?? error?.name ?? 'error'}`))
    if (body !== undefined) request.write(body)
    request.end()
  })
}

/** One raw HTTP read bounded by a short timeout (body text, no secrets retained). */
function rawHttp(url, headers = {}, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method, headers, timeout: 10_000 }, response => {
      const chunks = []
      response.on('data', chunk => { chunks.push(chunk) })
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
        cacheControl: response.headers['cache-control'] ?? null,
      }))
      response.on('error', reject)
    })
    request.on('timeout', () => { request.destroy(new Error('WEB_CONTROL_NEGATIVES: request timed out')) })
    request.on('error', reject)
    if (body !== undefined) request.write(body)
    request.end()
  })
}

async function handleAccountCallback(message) {
  const handle = requireAccountSceneHost(message, 'ACCOUNT_CALLBACK_CONTROL')
  if (message.control !== 'wrong-state' && message.control !== 'wrong-code') {
    throw new Error('ACCOUNT_CALLBACK_CONTROL: unsupported callback control')
  }
  const origin = handle.ready?.localHost?.origin
  if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(origin)) {
    throw new Error('ACCOUNT_CALLBACK_CONTROL: the Host has no authenticated loopback origin')
  }
  const response = await accountPlatform.callback(message.control, origin)
  return { control: message.control, status: response.status }
}

async function handleHoldAccountHost(message) {
  const handle = requireAccountSceneHost(message, 'HOLD_ACCOUNT_HOST_FOR_CARRIER_GAP')
  return holdHostForCarrierGap(handle,
    'HOLD_ACCOUNT_HOST_FOR_CARRIER_GAP', 'account-host-carrier-gap-held')
}

async function handleReleaseAccountHost(message) {
  const handle = requireAccountSceneHost(message, 'RELEASE_ACCOUNT_HOST_CARRIER_GAP')
  if (accountHostHold === undefined || accountHostHold.hostId !== handle.hostId) {
    throw new Error('RELEASE_ACCOUNT_HOST_CARRIER_GAP: this Host is not held')
  }
  await releaseHostCarrierGap('RELEASE_ACCOUNT_HOST_CARRIER_GAP', 'account-host-carrier-gap-released')
  writeReceipt({ accountHostHold: null })
}

function requireAcpMutationBarrierHost(message, label) {
  requireProcessScene(label)
  assertLifecycleOpen(label)
  const handle = activeHost
  if (handle === undefined || handle.hostId !== message.hostId) throw new Error(`${label}: unknown hostId`)
  if (handle.exited) throw new Error(`${label}: Host already exited`)
  if (handle.ready === undefined) throw new Error(`${label}: the Host is not ready`)
  const path = handle.acpMutationBarrierPath
  if (typeof path !== 'string' || path === '') {
    throw new Error(`${label}: this Host was not started with the ACP mutation barrier`)
  }
  return { handle, path }
}

async function handleRearmAcpMutationBarrier(message) {
  const { path } = requireAcpMutationBarrierHost(message, 'REARM_ACP_MUTATION_BARRIER')
  try {
    unlinkSync(path)
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('REARM_ACP_MUTATION_BARRIER: the barrier is already armed')
    throw new Error(`REARM_ACP_MUTATION_BARRIER: the released barrier could not be removed: ${boundedError(error)}`)
  }
  appendNote('acp-mutation-barrier-armed', { path: basename(path) })
  writeReceipt({})
  return { armed: true }
}

async function handleReleaseAcpMutationBarrier(message) {
  const { path } = requireAcpMutationBarrierHost(message, 'RELEASE_ACP_MUTATION_BARRIER')
  try {
    writeFileSync(path, 'release\n', { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if (error?.code === 'EEXIST') throw new Error('RELEASE_ACP_MUTATION_BARRIER: the barrier is already released')
    throw new Error(`RELEASE_ACP_MUTATION_BARRIER: the barrier could not be released: ${boundedError(error)}`)
  }
  appendNote('acp-mutation-barrier-released', { path: basename(path) })
  writeReceipt({})
  return { released: true }
}

// ─────────────────────────────────────────────────────────────────────────────
// ACP carrier: the ONE Supervisor-owned transport IO for the raw UDS and the
// public stdio bridge. The Worker never receives a path, PID or child handle;
// it pulls bytes through the fixed IPC ops below. Nothing here parses ACP:
// the Worker's official SDK / raw driver owns the protocol.
// ─────────────────────────────────────────────────────────────────────────────

const acpCarriers = new Map()
let acpCarrierSequence = 0
/** The ONE endpoint inode this Scene's real Host actually bound and a consumer proved. */
/** The ONE canonical ACP scope reserved before the first possible bind/fixture. */
let acpScopeReservation
const acpPendingConnects = new Set()
/** The ONE registered logical-path replacement in front of a live listener. */
let acpPathReplacement
const ACP_CARRIER_CHUNK_BYTES = 64 * 1024
const ACP_CARRIER_WIRE_LIMIT = 1024 * 1024
const ACP_SUN_PATH_BYTES = 104

function acpCarrierById(carrierId, label) {
  const carrier = acpCarriers.get(carrierId)
  if (carrier === undefined) throw new Error(`${label}: unknown ACP carrier ${JSON.stringify(carrierId)}`)
  return carrier
}

function acpScopeDirFor(scopeId) {
  if (typeof scopeId !== 'string' || !/^[0-9a-f]{64}$/u.test(scopeId)) {
    throw new Error('ACP_CARRIER: the Host has no canonical scope id')
  }
  return process.platform === 'darwin'
    ? join('/private/tmp', `dpt-${String(process.getuid())}-${scopeId.slice(0, 40)}`)
    : processScope.dir
}

function acpEndpointFor(scopeId) {
  return join(acpScopeDirFor(scopeId), 'acp.sock')
}

function acpRawConnectTarget(endpoint, scopeDir) {
  if (process.platform === 'linux' && Buffer.byteLength(endpoint, 'utf8') + 1 > ACP_SUN_PATH_BYTES) {
    const dirFd = openSync(scopeDir, 'r')
    return {
      target: `/proc/self/fd/${String(dirFd)}/acp.sock`,
      release: () => { try { closeSync(dirFd) } catch { /* the connect no longer needs it */ } },
    }
  }
  return { target: endpoint, release: () => {} }
}

function resolveAcpCarrierHost(hostId, label) {
  requireProcessScene(label)
  assertLifecycleOpen(label)
  const handle = hosts.find(candidate => candidate.hostId === hostId)
  if (handle === undefined) throw new Error(`${label}: unknown hostId`)
  if (handle.exited) throw new Error(`${label}: the Host/attempt already exited`)
  const scopeId = handle.expectedScopeId ?? handle.ready?.localHost?.scopeId
  if (typeof scopeId !== 'string' || scopeId === '') throw new Error(`${label}: the Host has no recorded scope id`)
  return { handle, scopeId }
}

/** Record the exact bytes the carrier actually pulled or drained from the real stream. */
function recordAcpCarrierWire(carrier, chunk) {
  carrier.bytesIn += chunk.length
  if (carrier.wireOverflow) return
  if (carrier.wireBytes + chunk.length > ACP_CARRIER_WIRE_LIMIT) {
    carrier.wireOverflow = true
    carrier.wire = []
    carrier.wireBytes = 0
    return
  }
  carrier.wire.push(Buffer.from(chunk))
  carrier.wireBytes += chunk.length
}

function settleAcpCarrierTerminal(carrier, terminal) {
  if (carrier.terminalSettled) return
  carrier.terminalSettled = true
  carrier.terminal.resolve(terminal)
}

/** Resolve only when both the real stream EOF and the child exit are known. */
function maybeSettleAcpCarrierTerminal(carrier) {
  if (carrier.kind === 'raw') {
    if (carrier.streamClosed === true) {
      settleAcpCarrierTerminal(carrier, carrier.error === undefined
        ? { kind: 'socket-close', broken: carrier.outputBroken === true }
        : { kind: 'transport-error', code: carrier.error.code })
    }
    return
  }
  if (carrier.childExit !== undefined && carrier.eof) {
    settleAcpCarrierTerminal(carrier, {
      kind: 'exit',
      code: carrier.childExit.code,
      signal: carrier.childExit.signal,
    })
  }
}

function wakeAcpCarrierRead(carrier) {
  const waiter = carrier.readWaiter
  if (waiter === undefined) return
  if (carrier.error !== undefined) {
    carrier.readWaiter = undefined
    clearTimeout(waiter.timer)
    waiter.reject(new Error(`${carrier.label}: ${carrier.error.code}: ${carrier.error.message}`))
    return
  }
  const available = carrier.stream.readableLength
  if (available === 0 && !carrier.eof) {
    // A zero-byte read is the paused-stream demand that lets Node observe a
    // pending EOF/FIN without consuming or queuing any bytes.
    carrier.stream.read(0)
    return
  }
  const chunk = available === 0 ? null : carrier.stream.read(Math.min(ACP_CARRIER_CHUNK_BYTES, available))
  if (chunk !== null) {
    carrier.stream.pause()
    recordAcpCarrierWire(carrier, chunk)
    carrier.readWaiter = undefined
    clearTimeout(waiter.timer)
    waiter.resolve({ data: chunk.toString('base64'), eof: false, bytes: chunk.length })
    return
  }
  if (carrier.eof) {
    carrier.readWaiter = undefined
    clearTimeout(waiter.timer)
    waiter.resolve({ data: '', eof: true, bytes: 0 })
  }
}

function createAcpCarrier({ kind, label, hostId, endpoint, stream, child, helper, hostPid, hostBirth, scopeId }) {
  const carrier = {
    carrierId: `acp-carrier-${String(++acpCarrierSequence)}-${String(Date.now())}`,
    kind,
    label,
    hostId,
    endpoint,
    stream,
    child,
    helper,
    hostPid,
    hostBirth,
    scopeId,
    bytesIn: 0,
    bytesOut: 0,
    wire: [],
    wireBytes: 0,
    wireOverflow: false,
    wireComplete: false,
    eof: false,
    error: undefined,
    terminal: Promise.withResolvers(),
    terminalSettled: false,
    readWaiter: undefined,
    outputBroken: false,
    streamClosed: false,
    inputEnded: false,
    closed: false,
    childExit: undefined,
  }
  acpCarriers.set(carrier.carrierId, carrier)
  // Paused mode is the ONLY mode: bytes enter Node's own internal buffer only
  // when the ONE Worker pull asks for them. No second read-ahead queue.
  stream.pause()
  stream.on('readable', () => { wakeAcpCarrierRead(carrier) })
  stream.on('end', () => {
    carrier.eof = true
    carrier.wireComplete = carrier.wireOverflow !== true && carrier.outputBroken !== true
    wakeAcpCarrierRead(carrier)
    maybeSettleAcpCarrierTerminal(carrier)
  })
  stream.on('close', () => {
    carrier.streamClosed = true
    carrier.eof = true
    // `close` is not proof of a complete stdout stream; only the actual `end`
    // (or an explicit terminal drain that observed it) sets wireComplete.
    wakeAcpCarrierRead(carrier)
    maybeSettleAcpCarrierTerminal(carrier)
  })
  stream.on('error', error => {
    carrier.error = { code: 'ACP_CARRIER_IO_ERROR', message: boundedError(error) }
    carrier.eof = true
    carrier.wireComplete = false
    wakeAcpCarrierRead(carrier)
    maybeSettleAcpCarrierTerminal(carrier)
  })
  if (child !== undefined) {
    child.once('close', (code, signal) => {
      carrier.childExit = { code, signal }
      appendNote('acp-carrier-closed', {
        carrierId: carrier.carrierId,
        code,
        signal,
        stderrBytes: typeof carrier.stderrText === 'string' ? carrier.stderrText.length : 0,
      })
      syncQualificationHelpersReceipt()
      maybeSettleAcpCarrierTerminal(carrier)
    })
    child.once('error', error => {
      carrier.error = { code: 'ACP_CARRIER_SPAWN_ERROR', message: boundedError(error) }
      carrier.eof = true
      carrier.wireComplete = false
      wakeAcpCarrierRead(carrier)
      // A spawn error is a failed qualification, not a synthetic child exit.
      settleAcpCarrierTerminal(carrier, { kind: 'transport-error', code: carrier.error.code })
    })
  }
  return carrier
}

function acpCarrierWireFacts(carrier) {
  const complete = carrier.wireComplete && !carrier.wireOverflow
  const wire = Buffer.concat(carrier.wire)
  const validation = complete ? protocolOnly(wire) : { valid: false, frames: 0 }
  return {
    bytes: carrier.bytesIn,
    complete,
    valid: validation.valid,
    frames: validation.frames,
  }
}

function carrierFacts(carrier) {
  if (carrier.kind === 'stdio' && carrier.relay === undefined) tryCaptureAcpStdioRelay(carrier)
  return {
    carrierId: carrier.carrierId,
    kind: carrier.kind,
    label: carrier.label,
    hostId: carrier.hostId,
    pid: carrier.child?.pid ?? null,
    birth: carrier.helper?.birth ?? null,
    hostPid: carrier.hostPid,
    hostBirth: carrier.hostBirth,
    scopeId: carrier.scopeId,
    endpoint: carrier.endpoint,
    bytesIn: carrier.bytesIn,
    bytesOut: carrier.bytesOut,
    wire: acpCarrierWireFacts(carrier),
    eof: carrier.eof,
    error: carrier.error?.code ?? null,
    stderr: typeof carrier.stderr?.text === 'string' ? carrier.stderr.text.slice(0, 16_000) : '',
    relayPid: carrier.relay?.pid ?? null,
    relayBirth: carrier.relay?.birth ?? null,
    relayEntry: carrier.relay?.entry ?? null,
    parentPid: carrier.child?.pid ?? null,
    parentBirth: carrier.helper?.birth ?? null,
  }
}

/**
 * Capture the ONE real installed relay edge behind the public `dsh acp stdio`
 * command. The parent may legitimately exec the relay in place; that case is
 * recorded explicitly instead of fabricating a second process.
 */
function tryCaptureAcpStdioRelay(carrier) {
  if (carrier.kind !== 'stdio' || carrier.child === undefined) return carrier.relay
  if (carrier.child.exitCode !== null || carrier.child.signalCode !== null) return carrier.relay
  const observation = requirePublicObservation('ACP_CARRIER_FACTS')
  let expectedEntry
  try {
    expectedEntry = realpathSync(join(scene.installation.profilePackage, 'dist', 'acp-stdio.mjs'))
  } catch (error) {
    if (error?.code === 'ENOENT') return carrier.relay
    throw error
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  const parentBirth = captureEntryBirth(carrier.child, 'ACP stdio relay')
  if (parentBirth === undefined) return carrier.relay
  const children = observation.children(carrier.child.pid)
  if (children.kind === 'ok') {
    const captured = []
    for (const pid of children.pids) {
      const result = observation.capture(pid, {
        entry: expectedEntry,
        home: scene.installation.dshHome,
        uid,
        requireEnv: true,
        parentPid: carrier.child.pid,
        parentBirth,
      })
      if (result.kind === 'captured') captured.push(result.process)
      if (result.kind === 'unknown') return carrier.relay
    }
    if (captured.length > 1) throw new Error('ACP_CARRIER_FACTS: more than one installed relay child is live')
    if (captured.length === 1) {
      carrier.relay = captured[0]
      appendNote('acp-carrier-relay-captured', {
        carrierId: carrier.carrierId,
        relayPid: captured[0].pid,
        relayBirth: captured[0].birth,
        relayEntry: captured[0].entry,
        exec: false,
      })
      writeReceipt({})
      return carrier.relay
    }
  }
  // The installed daemon launcher spawns the adapter as its child. There is no
  // evidence-backed in-place exec fallback; an uncaptured live child stays
  // unproven and the caller must not claim a relay identity.
  return carrier.relay
}

async function handleOpenAcpCarrierRaw(message) {
  const label = 'OPEN_ACP_RAW'
  const { handle, scopeId } = resolveAcpCarrierHost(message.hostId, label)
  if (typeof message.label !== 'string' || message.label === '') throw new Error(`${label}: label is required`)
  const endpoint = acpEndpointFor(scopeId)
  const scopeDir = acpScopeDirFor(scopeId)
  const { target, release } = acpRawConnectTarget(endpoint, scopeDir)
  let released = false
  const releaseOnce = () => { if (released) return; released = true; release() }
  const candidate = netConnect(target)
  const pendingSettlement = Promise.withResolvers()
  const pending = { socket: candidate, release: releaseOnce, settled: false, done: pendingSettlement.promise }
  candidate.once('close', () => pendingSettlement.resolve())
  acpPendingConnects.add(pending)
  let socket
  try {
    socket = await new Promise((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        candidate.off('connect', connected)
        candidate.off('error', failed)
        candidate.off('close', closed)
      }
      const connected = () => { if (settled) return; settled = true; cleanup(); resolve(candidate) }
      const failed = error => { if (settled) return; settled = true; cleanup(); reject(new Error(`${label}: ${boundedError(error)}`)) }
      const closed = () => { if (settled) return; settled = true; cleanup(); reject(new Error(`${label}: the ACP socket closed before connect`)) }
      candidate.once('connect', connected)
      candidate.once('error', failed)
      candidate.once('close', closed)
    })
  } catch (error) {
    try { candidate.destroy() } catch { /* already gone */ }
    await Promise.race([pending.done, sleep(5_000).then(() => {
      throw new Error(`${label}: the failed ACP connect did not close`)
    })])
    pending.settled = true
    acpPendingConnects.delete(pending)
    releaseOnce()
    throw error
  }
  if (lifecycleClosed) {
    try { socket.destroy() } catch { /* already gone */ }
    await Promise.race([pending.done, sleep(5_000).then(() => {
      throw new Error(`${label}: the late ACP connect did not close`)
    })])
    pending.settled = true
    acpPendingConnects.delete(pending)
    releaseOnce()
    throw new Error(`${label}: the carrier lifecycle closed during connect`)
  }
  try {
    const facts = acpPathFacts(endpoint)
    rememberAcpEndpointReservation(scopeId, endpoint, facts, `${label}: admitted producer`)
    acpScopeReservation.producer = { hostId: handle.hostId, hostBirth: handle.birth, hostPid: handle.child.pid }
  } catch (error) {
    try { socket.destroy() } catch { /* already gone */ }
    await Promise.race([pending.done, sleep(5_000).then(() => {
      throw new Error(`${label}: the failed producer capture did not close`)
    })])
    pending.settled = true
    acpPendingConnects.delete(pending)
    releaseOnce()
    throw error
  }
  pending.settled = true
  acpPendingConnects.delete(pending)
  releaseOnce()
  const carrier = createAcpCarrier({
    kind: 'raw',
    label: message.label,
    hostId: handle.hostId,
    endpoint,
    stream: socket,
    hostPid: handle.child.pid,
    hostBirth: handle.birth,
    scopeId,
  })
  appendNote('acp-carrier-opened', { carrierId: carrier.carrierId, kind: 'raw', hostId: handle.hostId })
  writeReceipt({})
  return carrierFacts(carrier)
}

async function handleOpenAcpCarrierStdio(message) {
  const label = 'OPEN_ACP_STDIO'
  requireProcessScene(label)
  assertLifecycleOpen(label)
  if (typeof message.label !== 'string' || message.label === '') throw new Error(`${label}: label is required`)
  const bound = typeof message.hostId === 'string'
    ? resolveAcpCarrierHost(message.hostId, label)
    : undefined
  // The stdio bridge is a real consumer of the existing ACP root; capture the
  // creator identity before any initialize response can fail, so a failed
  // SDK initialization still has deterministic FINALIZE ownership. This is
  // test-only ownership evidence, not a product endpoint fact.
  if (bound !== undefined) {
    const scope = acpScopeReservation
    if (scope !== undefined && scope.scopeId === bound.scopeId) {
      const rootFacts = acpPathFacts(scope.root)
      if (rootFacts.present) {
        if (!rootFacts.isDirectory || rootFacts.isSymbolicLink
          || rootFacts.uid !== process.getuid?.() || rootFacts.mode !== 0o700) {
          throw new Error(`${label}: the ACP root is not the owned 0700 directory`)
        }
        if (scope.ownedRootFacts !== undefined
          && (scope.ownedRootFacts.dev !== rootFacts.dev || scope.ownedRootFacts.ino !== rootFacts.ino)) {
          throw new Error(`${label}: the ACP root identity changed after capture`)
        }
        scope.ownedRoot = true
        scope.ownedRootFacts = { dev: rootFacts.dev, ino: rootFacts.ino }
      }
    }
  }
  const program = scene.installation.dshInvocation[0]
  const argv = [...scene.installation.dshInvocation.slice(1), '--profile', 'pi-tui', 'acp', 'stdio']
  const env = { ...scene.installation.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith('SPLIT_PROCESS_')) throw new Error(`${label}: the public stdio environment carries internal ${key}`)
  }
  const child = spawn(program, argv, {
    cwd: scene.installation.profileDir,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  })
  const entryId = `acp-stdio-${String(++acpCarrierSequence)}-${String(child.pid)}-${String(Date.now())}`
  const helper = registerHelperHandle({
    entryId,
    kind: 'bootstrap-cli',
    label: message.label,
    child,
    dir: scene.installation.profileDir,
    projected: true,
  })
  const stderr = { text: '' }
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { if (stderr.text.length < 16_000) stderr.text += chunk })
  const carrier = createAcpCarrier({
    kind: 'stdio',
    label: message.label,
    hostId: bound?.handle.hostId ?? null,
    endpoint: bound === undefined ? null : acpEndpointFor(bound.scopeId),
    stream: child.stdout,
    child,
    helper,
    hostPid: bound?.handle.child.pid ?? null,
    hostBirth: bound?.handle.birth ?? null,
    scopeId: bound?.scopeId ?? processScope?.scopeId ?? null,
  })
  carrier.stderr = stderr
  appendNote('acp-carrier-opened', { carrierId: carrier.carrierId, kind: 'stdio', parentPid: child.pid })
  writeReceipt({})
  const facts = carrierFacts(carrier)
  facts.argv = argv
  return facts
}

// ─────────────────────────────────────────────────────────────────────────────
// ACP endpoint reservations and owned foreign occupants. The Worker receives
// bounded path facts only; it never names, creates or removes a pathname.
// ─────────────────────────────────────────────────────────────────────────────

let acpOccupant
const ACP_FOREIGN_FILE_BYTES = Buffer.from('dsh-pi-tui-acp-foreign-file\n', 'utf8')
const ACP_FOREIGN_LISTENER_MARKER = 'dsh-pi-tui-acp-foreign-listener\n'

function initializeAcpScopeReservation(scope) {
  const endpoint = acpEndpointFor(scope.scopeId)
  const root = acpScopeDirFor(scope.scopeId)
  const rootBaseline = acpPathFacts(root)
  const endpointBaseline = acpPathFacts(endpoint)
  if (endpointBaseline.present) {
    throw new Error('ACP scope reservation: the isolated scope already has an endpoint')
  }
  if (process.platform === 'darwin' && rootBaseline.present) {
    throw new Error('ACP scope reservation: the isolated Darwin root already exists')
  }
  acpScopeReservation = {
    scopeId: scope.scopeId,
    endpoint,
    root,
    rootBaseline,
    endpointBaseline,
    ownedEndpoint: undefined,
    ownedRoot: false,
    ownedRootFacts: undefined,
  }
}

function rememberAcpEndpointReservation(scopeId, endpoint, facts, label = 'ACP endpoint reservation') {
  if (acpScopeReservation === undefined || acpScopeReservation.scopeId !== scopeId
    || acpScopeReservation.endpoint !== endpoint) {
    throw new Error(`${label}: the endpoint is not this Scene's canonical ACP scope`)
  }
  if (!facts.isSocket || facts.dev === null || facts.ino === null || facts.uid !== process.getuid?.()) {
    throw new Error(`${label}: the endpoint is not the current UID's live socket`)
  }
  const rootFacts = acpPathFacts(acpScopeReservation.root)
  if (rootFacts.present) {
    if (!rootFacts.isDirectory || rootFacts.isSymbolicLink || rootFacts.uid !== process.getuid?.() || rootFacts.mode !== 0o700) {
      throw new Error(`${label}: the ACP root is not the owned 0700 directory`)
    }
    if (acpScopeReservation.ownedRootFacts !== undefined
      && (acpScopeReservation.ownedRootFacts.dev !== rootFacts.dev
        || acpScopeReservation.ownedRootFacts.ino !== rootFacts.ino)) {
      throw new Error(`${label}: the ACP root identity changed after capture`)
    }
    acpScopeReservation.ownedRoot = true
    acpScopeReservation.ownedRootFacts = { dev: rootFacts.dev, ino: rootFacts.ino }
  }
  const current = acpScopeReservation.ownedEndpoint
  if (current !== undefined) {
    if (current.dev === facts.dev && current.ino === facts.ino) return acpScopeReservation
    const prior = acpPathFacts(endpoint)
    const priorStillOwned = prior.present && prior.isSocket && prior.dev === current.dev && prior.ino === current.ino
    if (priorStillOwned) throw new Error(`${label}: the Scene already owns a different live ACP endpoint`)
    if ([...acpCarriers.values()].some(carrier => carrier.scopeId === scopeId
      && carrier.terminalSettled !== true)) {
      throw new Error(`${label}: a prior ACP carrier has no proven terminal`)
    }
  }
  acpScopeReservation.ownedEndpoint = { dev: facts.dev, ino: facts.ino }
  return acpScopeReservation
}

/** Capture the endpoint before the first await that can connect to it. */
function captureAcpEndpointReservation(scopeId, endpoint, label) {
  const facts = acpPathFacts(endpoint)
  return rememberAcpEndpointReservation(scopeId, endpoint, facts, label)
}

function acpPathFacts(path) {
  try {
    const stats = lstatSync(path)
    return {
      present: true,
      isSocket: stats.isSocket(),
      isDirectory: stats.isDirectory(),
      isFile: stats.isFile(),
      isSymbolicLink: stats.isSymbolicLink(),
      dev: stats.dev,
      ino: stats.ino,
      uid: stats.uid,
      mode: stats.mode & 0o7777,
      size: stats.size,
      ctimeMs: stats.ctimeMs,
      mtimeMs: stats.mtimeMs,
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        present: false,
        isSocket: false,
        isDirectory: false,
        isFile: false,
        isSymbolicLink: false,
        dev: null,
        ino: null,
        uid: null,
        mode: null,
        size: null,
        ctimeMs: null,
        mtimeMs: null,
      }
    }
    throw new Error(`ACP path facts: ${boundedError(error)}`)
  }
}

function acpEndpointFactsOf(scopeId) {
  const endpoint = acpEndpointFor(scopeId)
  const scopeDir = acpScopeDirFor(scopeId)
  return {
    scopeId,
    endpoint,
    scopeDir,
    root: acpPathFacts(scopeDir),
    socket: acpPathFacts(endpoint),
  }
}

function resolveAcpScopeId(message, label) {
  requireProcessScene(label)
  assertLifecycleOpen(label)
  if (message.hostId === undefined) {
    if (processScope === undefined) throw new Error(`${label}: the process scope is not recorded`)
    return processScope.scopeId
  }
  if (typeof message.hostId !== 'string' || message.hostId === '') {
    throw new Error(`${label}: hostId must be a non-empty string when supplied`)
  }
  const handle = hosts.find(candidate => candidate.hostId === message.hostId)
  if (handle === undefined) throw new Error(`${label}: unknown hostId`)
  const scopeId = handle.expectedScopeId ?? handle.ready?.localHost?.scopeId
  if (typeof scopeId !== 'string' || !/^[0-9a-f]{64}$/u.test(scopeId)) {
    throw new Error(`${label}: the Host has no canonical scope id`)
  }
  return scopeId
}

function requireAcpFixtureHost(message, label) {
  if (message.hostId === undefined) return undefined
  const handle = hosts.find(candidate => candidate.hostId === message.hostId)
  if (handle === undefined) throw new Error(`${label}: unknown hostId`)
  if (handle.exited) throw new Error(`${label}: the Host already exited`)
  if (handle.kind === 'host-attempt' && handle.ready === undefined) {
    throw new Error(`${label}: the Host attempt is not ready`)
  }
  return handle
}

/** Admit the ONE deterministic owner-only ACP root; create only when absent. */
function admitAcpRoot(scopeId, label) {
  if (process.platform === 'darwin') {
    const parent = acpPathFacts('/private/tmp')
    if (!parent.present || parent.isSymbolicLink || !parent.isDirectory || parent.uid !== 0 || (parent.mode & 0o1000) === 0) {
      throw new Error(`${label}: the Darwin socket parent is not the OS-owned sticky directory`)
    }
  }
  const scopeDir = acpScopeDirFor(scopeId)
  const existing = acpPathFacts(scopeDir)
  if (existing.present) {
    if (existing.isSymbolicLink || !existing.isDirectory) {
      throw new Error(`${label}: the ACP root is not a real directory`)
    }
    if (existing.uid !== process.getuid()) throw new Error(`${label}: the ACP root is not owned by this uid`)
    if (existing.mode !== 0o700) throw new Error(`${label}: the ACP root is not 0700`)
    return { scopeDir, created: false }
  }
  mkdirSync(scopeDir, { recursive: true, mode: 0o700 })
  chmodSync(scopeDir, 0o700)
  const created = acpPathFacts(scopeDir)
  if (!created.isDirectory || created.uid !== process.getuid() || created.mode !== 0o700) {
    throw new Error(`${label}: the created ACP root is not the expected owned 0700 directory`)
  }
  if (acpScopeReservation !== undefined && acpScopeReservation.scopeId === scopeId) {
    acpScopeReservation.ownedRoot = true
    acpScopeReservation.ownedRootFacts = { dev: created.dev, ino: created.ino }
  }
  return { scopeDir, created: true }
}

function acpOccupantFactsOf(scopeId) {
  return {
    ...acpEndpointFactsOf(scopeId),
    occupant: acpOccupant === undefined
      ? null
      : {
          kind: acpOccupant.kind,
          accepted: acpOccupant.accepted ?? 0,
        },
  }
}

async function handleAcpEndpointFacts(message) {
  const scopeId = resolveAcpScopeId(message, 'ACP_ENDPOINT_FACTS')
  return acpOccupantFactsOf(scopeId)
}

async function handlePrepareAcpOccupant(message) {
  const label = 'PREPARE_ACP_OCCUPANT'
  requireProcessScene(label)
  assertLifecycleOpen(label)
  const kind = message.kind
  if (kind !== 'regular-file' && kind !== 'live-listener' && kind !== 'unsafe-root-symlink') {
    throw codedInputError('INPUT_ACP_OCCUPANT_KIND', `${label}: unsupported occupant kind ${JSON.stringify(kind)}`)
  }
  if (acpOccupant !== undefined) throw new Error(`${label}: one ACP occupant is already active`)
  requireAcpFixtureHost(message, label)
  const scopeId = resolveAcpScopeId(message, label)
  const endpoint = acpEndpointFor(scopeId)
  const scopeDir = acpScopeDirFor(scopeId)

  if (kind === 'unsafe-root-symlink') {
    if (process.platform !== 'darwin') {
      throw new Error(`${label}: the unsafe-root-symlink occupant is the Darwin failsoft fixture`)
    }
    const root = acpPathFacts(scopeDir)
    if (root.present) throw new Error(`${label}: the Darwin root already exists; refusing to replace it`)
    const target = join(scene.workDir, 'acp-unsafe-root-target')
    if (existsSync(target)) throw new Error(`${label}: the fixture target already exists`)
    mkdirSync(target, { mode: 0o700 })
    chmodSync(target, 0o700)
    symlinkSync(target, scopeDir)
    const linked = acpPathFacts(scopeDir)
    if (!linked.isSymbolicLink || readlinkSync(scopeDir) !== target) {
      throw new Error(`${label}: the unsafe root symlink was not created exactly`)
    }
    if (readdirSync(target).length !== 0) throw new Error(`${label}: the fixture target must start empty`)
    acpOccupant = { kind, scopeId, endpoint, scopeDir, target }
    appendNote('acp-occupant-prepared', { kind, scopeId, root: 'symlink', endpoint: basename(endpoint) })
    writeReceipt({})
    return acpOccupantFactsOf(scopeId)
  }

  const rootAdmission = admitAcpRoot(scopeId, label)
  const beforeEndpoint = acpPathFacts(endpoint)
  if (beforeEndpoint.present) {
    throw new Error(`${label}: the endpoint already exists; refusing to replace foreign material`)
  }

  if (kind === 'regular-file') {
    writeFileSync(endpoint, ACP_FOREIGN_FILE_BYTES, { mode: 0o600, flag: 'wx' })
    const created = acpPathFacts(endpoint)
    if (!created.isFile || created.isSymbolicLink || created.uid !== process.getuid()) {
      throw new Error(`${label}: the regular-file occupant is not the expected owned file`)
    }
    acpOccupant = { kind, scopeId, endpoint, scopeDir, dev: created.dev, ino: created.ino, size: created.size, rootAdmission }
    appendNote('acp-occupant-prepared', { kind, scopeId, dev: created.dev, ino: created.ino })
    writeReceipt({})
    return acpOccupantFactsOf(scopeId)
  }

  // A real foreign listener at the exact endpoint. The server answers every
  // accepted connection with one allowlisted marker so reachability is a real
  // kernel connect, never `server.listening` alone.
  const server = createNetServer(socket => {
    if (acpOccupant !== undefined && acpOccupant.server === server) acpOccupant.accepted += 1
    socket.on('error', () => { /* the probe owns its own socket */ })
    socket.end(ACP_FOREIGN_LISTENER_MARKER)
  })
  let bindTarget = endpoint
  let dirFd
  if (process.platform === 'linux' && Buffer.byteLength(endpoint, 'utf8') + 1 > ACP_SUN_PATH_BYTES) {
    dirFd = openSync(scopeDir, 'r')
    bindTarget = `/proc/self/fd/${String(dirFd)}/${basename(endpoint)}`
  }
  const pending = { kind, scopeId, endpoint, scopeDir, server, dirFd, accepted: 0, rootAdmission, pending: true }
  acpOccupant = pending
  try {
    await new Promise((resolve, reject) => {
      const failed = error => {
        server.off('listening', listening)
        reject(new Error(`${label}: the foreign listener could not bind: ${boundedError(error)}`))
      }
      const listening = () => {
        server.off('error', failed)
        resolve()
      }
      server.once('error', failed)
      server.once('listening', listening)
      server.listen(bindTarget)
    })
  } catch (error) {
    acpOccupant = undefined
    if (dirFd !== undefined) {
      try { closeSync(dirFd) } catch { /* the bind already failed */ }
    }
    throw error
  }
  const created = acpPathFacts(endpoint)
  if (!created.isSocket || created.uid !== process.getuid()) {
    acpOccupant = undefined
    try { server.close() } catch { /* the bind failed */ }
    if (dirFd !== undefined) {
      try { closeSync(dirFd) } catch { /* the bind failed */ }
    }
    throw new Error(`${label}: the live-listener occupant is not a real owned socket`)
  }
  Object.assign(pending, { dev: created.dev, ino: created.ino, pending: false })
  acpOccupant = pending
  appendNote('acp-occupant-prepared', { kind, scopeId, dev: created.dev, ino: created.ino })
  writeReceipt({})
  return acpOccupantFactsOf(scopeId)
}

async function releaseAcpOccupantInternal(reason) {
  if (acpOccupant === undefined) return undefined
  const occupant = acpOccupant
  if (occupant.kind === 'regular-file') {
    const current = acpPathFacts(occupant.endpoint)
    if (current.present) {
      if (!current.isFile || current.isSymbolicLink || current.dev !== occupant.dev || current.ino !== occupant.ino) {
        throw new Error(`${reason}: the regular-file occupant identity changed; refusing to remove it`)
      }
      if (!readFileSync(occupant.endpoint).equals(ACP_FOREIGN_FILE_BYTES)) {
        throw new Error(`${reason}: the regular-file occupant bytes changed; refusing to remove it`)
      }
      unlinkSync(occupant.endpoint)
    }
    if (acpPathFacts(occupant.endpoint).present) {
      throw new Error(`${reason}: the regular-file occupant is still present after removal`)
    }
  } else if (occupant.kind === 'live-listener') {
    if (occupant.pending !== true && occupant.server !== undefined) {
      const beforeClose = acpPathFacts(occupant.endpoint)
      if (!beforeClose.present || !beforeClose.isSocket
        || beforeClose.dev !== occupant.dev || beforeClose.ino !== occupant.ino) {
        throw new Error(`${reason}: the live-listener pathname is no longer the captured owned socket`)
      }
    }
    if (occupant.server !== undefined) {
      const server = occupant.server
      await new Promise(resolve => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    }
    if (occupant.dirFd !== undefined) {
      try { closeSync(occupant.dirFd) } catch { /* the fd is already closed */ }
    }
    if (occupant.pending === true) {
      acpOccupant = undefined
      if (acpPathFacts(occupant.endpoint).present) {
        throw new Error(`${reason}: a pending ACP listener left an unproven endpoint pathname`)
      }
      appendNote('acp-occupant-released', { kind: occupant.kind, reason })
      writeReceipt({})
      return { released: true, ...acpEndpointFactsOf(occupant.scopeId) }
    }
    const current = acpPathFacts(occupant.endpoint)
    if (current.present) {
      if (!current.isSocket || current.dev !== occupant.dev || current.ino !== occupant.ino) {
        throw new Error(`${reason}: the endpoint inode is no longer the owned foreign listener`)
      }
      unlinkSync(occupant.endpoint)
    }
    if (acpPathFacts(occupant.endpoint).present) {
      throw new Error(`${reason}: the foreign listener endpoint is still present after removal`)
    }
  } else if (occupant.kind === 'unsafe-root-symlink') {
    const current = acpPathFacts(occupant.scopeDir)
    if (!current.isSymbolicLink || readlinkSync(occupant.scopeDir) !== occupant.target) {
      throw new Error(`${reason}: the unsafe root symlink identity changed; refusing to remove it`)
    }
    const target = acpPathFacts(occupant.target)
    if (!target.isDirectory || target.uid !== process.getuid() || target.mode !== 0o700) {
      throw new Error(`${reason}: the unsafe root target is not the owned 0700 directory`)
    }
    if (readdirSync(occupant.target).length !== 0) {
      throw new Error(`${reason}: the unsafe root target is not empty`)
    }
    unlinkSync(occupant.scopeDir)
    rmdirSync(occupant.target)
  } else {
    throw new Error(`${reason}: unknown ACP occupant kind ${String(occupant.kind)}`)
  }
  acpOccupant = undefined
  appendNote('acp-occupant-released', { kind: occupant.kind, reason })
  writeReceipt({})
  return { released: true, ...acpEndpointFactsOf(occupant.scopeId) }
}

async function handleReleaseAcpOccupant(message) {
  requireProcessScene('RELEASE_ACP_OCCUPANT')
  assertLifecycleOpen('RELEASE_ACP_OCCUPANT')
  if (acpOccupant === undefined) throw new Error('RELEASE_ACP_OCCUPANT: no ACP occupant is active')
  if (message.kind !== undefined && message.kind !== acpOccupant.kind) {
    throw new Error(`RELEASE_ACP_OCCUPANT: active occupant is ${String(acpOccupant.kind)}, not ${String(message.kind)}`)
  }
  return await releaseAcpOccupantInternal('RELEASE_ACP_OCCUPANT')
}

async function handleProbeAcpConnect(message) {
  const label = 'PROBE_ACP_CONNECT'
  const scopeId = resolveAcpScopeId(message, label)
  const endpoint = acpEndpointFor(scopeId)
  const scopeDir = acpScopeDirFor(scopeId)
  const { target, release } = acpRawConnectTarget(endpoint, scopeDir)
  try {
    return await new Promise(resolve => {
      const socket = netConnect(target)
      let connected = false
      let marker = ''
      let settled = false
      const finish = result => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        resolve(result)
      }
      const timer = setTimeout(() => {
        finish(connected ? { connected: true, marker } : { connected: false, code: 'PROBE_TIMEOUT' })
      }, 5_000)
      socket.once('connect', () => { connected = true })
      socket.on('data', chunk => {
        marker += chunk.toString('utf8')
        if (marker.includes('\n')) finish({ connected: true, marker: marker.slice(0, marker.indexOf('\n')) })
      })
      socket.once('error', error => finish({ connected: false, code: error?.code ?? 'UNKNOWN' }))
    })
  } finally {
    release()
  }
}

const ACP_CLI_ARGS = new Map([
  ['help', ['acp', '--help']],
  ['bare', ['acp']],
  ['stdio-session', ['acp', 'stdio', '--session', 'probe']],
  ['root-help', ['--help']],
  ['status', ['acp', 'status']],
  ['enable', ['acp', 'enable']],
  ['disable', ['acp', 'disable']],
])

async function handleRunAcpCli(message) {
  const label = 'RUN_ACP_CLI'
  requireProcessScene(label)
  assertLifecycleOpen(label)
  const kind = message.kind
  const args = ACP_CLI_ARGS.get(kind)
  if (args === undefined) throw codedInputError('INPUT_ACP_CLI_KIND', `${label}: unknown kind ${JSON.stringify(kind)}`)
  const helper = await runTrackedOnce(scene.installation.dshInvocation, ['--profile', 'pi-tui', ...args],
    scene.installation.profileDir, scene.installation.env, `${label} ${kind}`, 120_000, {
      projectStdout: async (stdout, exit, { stderr, truncated }) => ({
        stdout,
        stderrSummary: stderr,
        exit,
        truncated,
      }),
    })
  const projection = helper.cliProjection
  if (projection?.truncated === true) throw new Error(`${label}: the CLI output exceeded the bounded transcript`)
  if (kind === 'enable' && helper.exitResult.code === 0 && processScope !== undefined) {
    const facts = acpPathFacts(acpEndpointFor(processScope.scopeId))
    if (facts.isSocket) rememberAcpEndpointReservation(processScope.scopeId, acpEndpointFor(processScope.scopeId), facts, `${label}: enable producer`)
  }
  return {
    kind,
    exit: helper.exitResult,
    stdout: projection?.stdout ?? '',
    stderr: projection?.stderrSummary ?? '',
    stdoutBytes: projection?.stdout?.length ?? 0,
    stderrBytes: projection?.stderrSummary?.length ?? 0,
  }
}

/** Reclaim ONLY the endpoint inode the real Host bound and a consumer proved. */
function cleanupAcpEndpointReservation(reason) {
  const scope = acpScopeReservation
  if (scope === undefined) return
  const endpoint = acpPathFacts(scope.endpoint)
  const privateDir = join(scope.root, '.acp-priv')
  const privateSocket = join(privateDir, 'acp.sock')
  const privateSocketFacts = acpPathFacts(privateSocket)
  if (process.platform !== 'darwin') {
    if (!endpoint.present && !privateSocketFacts.present) return
    if (endpoint.present) {
      if (scope.ownedEndpoint === undefined || !endpoint.isSocket
        || endpoint.dev !== scope.ownedEndpoint.dev || endpoint.ino !== scope.ownedEndpoint.ino) {
        throw new Error(`${reason}: the ACP endpoint has no exact captured owner`)
      }
      unlinkSync(scope.endpoint)
    }
    if (privateSocketFacts.present) throw new Error(`${reason}: the private ACP bind socket has no captured owner`)
    appendNote('acp-endpoint-reclaimed', {
      scopeId: scope.scopeId,
      dev: scope.ownedEndpoint?.dev ?? null,
      ino: scope.ownedEndpoint?.ino ?? null,
      reason,
    })
    writeReceipt({})
    return
  }
  const rootFacts = acpPathFacts(scope.root)
  if (scope.ownedRoot !== true || scope.ownedRootFacts === undefined) {
    if (rootFacts.present || endpoint.present || privateSocketFacts.present) {
      throw new Error(`${reason}: ACP material exists without a captured creator identity`)
    }
    return
  }
  if (!rootFacts.present) {
    if (endpoint.present || privateSocketFacts.present) throw new Error(`${reason}: ACP material exists without its root`)
    return
  }
  if (!rootFacts.isDirectory || rootFacts.isSymbolicLink || rootFacts.uid !== process.getuid?.() || rootFacts.mode !== 0o700
    || rootFacts.dev !== scope.ownedRootFacts.dev || rootFacts.ino !== scope.ownedRootFacts.ino) {
    throw new Error(`${reason}: the Darwin ACP root is not the captured owned directory`)
  }
  if (endpoint.present) {
    if (scope.ownedEndpoint === undefined || !endpoint.isSocket
      || endpoint.dev !== scope.ownedEndpoint.dev || endpoint.ino !== scope.ownedEndpoint.ino) {
      throw new Error(`${reason}: the ACP endpoint has no exact captured owner`)
    }
    unlinkSync(scope.endpoint)
  }
  if (privateSocketFacts.present) throw new Error(`${reason}: the private ACP bind socket has no captured owner`)
  if (acpPathFacts(privateDir).present) {
    if (!acpPathFacts(privateDir).isDirectory || acpPathFacts(privateDir).isSymbolicLink
      || readdirSync(privateDir).length !== 0) {
      throw new Error(`${reason}: the Darwin private bind directory is not empty and owned`)
    }
    rmdirSync(privateDir)
  }
  if (readdirSync(scope.root).length !== 0) throw new Error(`${reason}: the Darwin ACP root is not empty`)
  rmdirSync(scope.root)
  appendNote('acp-endpoint-reclaimed', {
    scopeId: scope.scopeId,
    dev: scope.ownedEndpoint?.dev ?? null,
    ino: scope.ownedEndpoint?.ino ?? null,
    reason,
  })
  writeReceipt({})
}

async function handleReplaceAcpPath(message) {
  const label = 'REPLACE_ACP_PATH'
  const { handle, scopeId } = resolveAcpCarrierHost(message.hostId, label)
  if (acpPathReplacement !== undefined) throw new Error(`${label}: an ACP path replacement is already active`)
  if (acpOccupant !== undefined) throw new Error(`${label}: an ACP occupant is already active`)
  const endpoint = acpEndpointFor(scopeId)
  const scopeDir = acpScopeDirFor(scopeId)
  const facts = acpPathFacts(endpoint)
  if (!facts.isSocket || facts.uid === null || facts.uid !== process.getuid?.()) {
    throw new Error(`${label}: the live endpoint is not the owned socket`)
  }
  const saved = join(scopeDir, `.acp-sock.saved-${String(process.pid)}-${String(Date.now())}`)
  if (existsSync(saved)) throw new Error(`${label}: the reserved saved path already exists`)
  acpPathReplacement = {
    hostId: handle.hostId, scopeId, endpoint, saved, dev: facts.dev, ino: facts.ino,
    sentinelDev: undefined, sentinelIno: undefined, pending: true,
  }
  renameSync(endpoint, saved)
  try {
    writeFileSync(endpoint, ACP_FOREIGN_FILE_BYTES, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    const savedNow = acpPathFacts(saved)
    const destination = acpPathFacts(endpoint)
    const safeRollback = savedNow.isSocket && savedNow.dev === facts.dev && savedNow.ino === facts.ino
      && destination.present === false
    if (!safeRollback) {
      // The destination is not authoritatively absent or the saved socket is not
      // the captured one. Keep the registered transaction; never overwrite an
      // unknown occupant during compensation.
      throw new Error(`${label}: the sentinel could not be created and rollback is not authorized: ${boundedError(error)}`)
    }
    try {
      renameSync(saved, endpoint)
      acpPathReplacement = undefined
    } catch (rollbackError) {
      throw new AggregateError([
        new Error(`${label}: the sentinel could not be created: ${boundedError(error)}`),
        new Error(`${label}: the saved socket rollback failed: ${boundedError(rollbackError)}`),
      ], `${label}: sentinel and rollback both failed`)
    }
    throw new Error(`${label}: the sentinel could not be created: ${boundedError(error)}`)
  }
  const sentinel = acpPathFacts(endpoint)
  const savedFacts = acpPathFacts(saved)
  if (!sentinel.isFile || sentinel.isSymbolicLink || !savedFacts.isSocket
    || savedFacts.dev !== facts.dev || savedFacts.ino !== facts.ino) {
    // Do not unlink or rename through an unproven destination. The transaction
    // stays registered for the exact restore path or NOT_QUIESCED evidence.
    throw new Error(`${label}: the replaced path does not carry the exact saved socket/sentinel identity`)
  }
  acpPathReplacement = {
    hostId: handle.hostId,
    scopeId,
    endpoint,
    saved,
    dev: facts.dev,
    ino: facts.ino,
    sentinelDev: sentinel.dev,
    sentinelIno: sentinel.ino,
    pending: false,
  }
  appendNote('acp-path-replaced', { scopeId, dev: facts.dev, ino: facts.ino })
  writeReceipt({})
  return acpEndpointFactsOf(scopeId)
}

async function restoreAcpPathInternal(reason) {
  const replacement = acpPathReplacement
  if (replacement === undefined) return undefined
  const saved = acpPathFacts(replacement.saved)
  const sentinel = acpPathFacts(replacement.endpoint)
  if (!saved.isSocket || saved.dev !== replacement.dev || saved.ino !== replacement.ino) {
    throw new Error(`${reason}: the saved live ACP socket identity changed`)
  }
  if (!sentinel.isFile || sentinel.isSymbolicLink
    || sentinel.dev !== replacement.sentinelDev || sentinel.ino !== replacement.sentinelIno) {
    throw new Error(`${reason}: the replaced ACP path sentinel identity changed`)
  }
  if (!readFileSync(replacement.endpoint).equals(ACP_FOREIGN_FILE_BYTES)) {
    throw new Error(`${reason}: the replaced ACP path sentinel bytes changed`)
  }
  unlinkSync(replacement.endpoint)
  renameSync(replacement.saved, replacement.endpoint)
  const restored = acpPathFacts(replacement.endpoint)
  if (!restored.isSocket || restored.dev !== replacement.dev || restored.ino !== replacement.ino) {
    throw new Error(`${reason}: the restored ACP endpoint is not the saved live socket`)
  }
  acpPathReplacement = undefined
  appendNote('acp-path-restored', { scopeId: replacement.scopeId, dev: replacement.dev, ino: replacement.ino })
  writeReceipt({})
  return acpEndpointFactsOf(replacement.scopeId)
}

async function handleRestoreAcpPath(message) {
  requireProcessScene('RESTORE_ACP_PATH')
  assertLifecycleOpen('RESTORE_ACP_PATH')
  if (acpPathReplacement === undefined) throw new Error('RESTORE_ACP_PATH: no ACP path replacement is active')
  return await restoreAcpPathInternal('RESTORE_ACP_PATH')
}

function handleAcpCarrierFacts(message) {
  return carrierFacts(acpCarrierById(message.carrierId, 'ACP_CARRIER_FACTS'))
}

async function handleAcpCarrierRead(message) {
  const carrier = acpCarrierById(message.carrierId, 'ACP_CARRIER_READ')
  const timeoutMs = Number.isInteger(message.timeoutMs) && message.timeoutMs > 0 ? message.timeoutMs : 120_000
  if (carrier.readWaiter !== undefined) throw new Error('ACP_CARRIER_READ: one outstanding read per carrier')
  if (carrier.error !== undefined) {
    throw new Error(`${carrier.label}: ${carrier.error.code}: ${carrier.error.message}`)
  }
  if (carrier.eof) return { data: '', eof: true, bytes: 0 }
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      carrier.readWaiter = undefined
      reject(new Error(`${carrier.label}: no ACP output within ${String(timeoutMs)}ms (in=${String(carrier.bytesIn)} out=${String(carrier.bytesOut)} readable=${String(carrier.stream.readableLength)} eof=${String(carrier.eof)} child=${JSON.stringify(carrier.childExit)})`))
    }, timeoutMs)
    carrier.readWaiter = { resolve, reject, timer }
    wakeAcpCarrierRead(carrier)
    if (carrier.readWaiter !== undefined) {
      // Node may have already emitted the persistent readable edge before the
      // demand was installed. Re-check the paused buffer without adding a
      // second reader or a data/resume pump.
      setImmediate(() => { if (carrier.readWaiter !== undefined) wakeAcpCarrierRead(carrier) })
    }
  })
}

async function handleAcpCarrierWrite(message) {
  const carrier = acpCarrierById(message.carrierId, 'ACP_CARRIER_WRITE')
  const data = Buffer.from(String(message.data ?? ''), 'base64')
  if (data.length === 0) throw new Error('ACP_CARRIER_WRITE: an empty write is never a frame')
  if (data.length > ACP_CARRIER_CHUNK_BYTES) throw new Error('ACP_CARRIER_WRITE: one IPC write exceeds 64 KiB')
  const target = carrier.kind === 'raw' ? carrier.stream : carrier.child?.stdin
  if (target === undefined) throw new Error('ACP_CARRIER_WRITE: the carrier has no write side')
  await new Promise((resolve, reject) => {
    target.write(data, error => {
      if (error !== undefined && error !== null) reject(new Error(`ACP_CARRIER_WRITE: ${boundedError(error)}`))
      else resolve()
    })
  })
  carrier.bytesOut += data.length
  return { written: data.length, bytesOut: carrier.bytesOut }
}

async function handleAcpCarrierEnd(message) {
  const carrier = acpCarrierById(message.carrierId, 'ACP_CARRIER_END')
  if (carrier.kind === 'raw') carrier.stream.end()
  else carrier.child?.stdin.end()
  carrier.inputEnded = true
  return { ended: true }
}

async function handleAcpCarrierWait(message) {
  const carrier = acpCarrierById(message.carrierId, 'ACP_CARRIER_WAIT')
  const terminal = await carrier.terminal.promise
  if (carrier.kind === 'stdio') {
    try {
      await assertHostGroupGone(carrier.helper, 'ACP_CARRIER_WAIT')
    } catch (error) {
      throw new Error(`ACP_CARRIER_WAIT: ${boundedError(error)}`)
    }
    // The public child is now the same terminal fact the existing CLI helpers
    // publish: its group is gone and FINALIZE may admit the Scene.
    carrier.helper.finished = true
    carrier.helper.terminal = {
      outcome: 'cli',
      exit: { code: terminal.code ?? null, signal: terminal.signal ?? null },
    }
    syncQualificationHelpersReceipt()
  }
  return { ...terminal, facts: carrierFacts(carrier) }
}

async function handleAcpCarrierOutputBreak(message) {
  const carrier = acpCarrierById(message.carrierId, 'ACP_CARRIER_OUTPUT_BREAK')
  if (carrier.kind !== 'stdio') throw new Error('ACP_CARRIER_OUTPUT_BREAK: raw has no child stdout to break')
  carrier.outputBroken = true
  carrier.eof = true
  carrier.wireComplete = false
  carrier.child.stdout.destroy()
  wakeAcpCarrierRead(carrier)
  maybeSettleAcpCarrierTerminal(carrier)
  return { broken: true }
}

async function handleAcpCarrierSignalParent(message) {
  const carrier = acpCarrierById(message.carrierId, 'ACP_CARRIER_SIGNAL_PARENT')
  if (carrier.kind !== 'stdio') throw new Error('ACP_CARRIER_SIGNAL_PARENT: raw has no public parent')
  if (!ENTRY_SIGNALS.has(message.signal) || message.signal === 'SIGKILL') {
    throw new Error(`ACP_CARRIER_SIGNAL_PARENT: unsupported signal ${JSON.stringify(message.signal)}`)
  }
  if (carrier.child.exitCode !== null || carrier.child.signalCode !== null) {
    throw new Error('ACP_CARRIER_SIGNAL_PARENT: the parent already exited')
  }
  if (typeof carrier.helper?.birth !== 'string' || carrier.helper.birth === '') {
    throw new Error('ACP_CARRIER_SIGNAL_PARENT: the public parent has no saved kernel birth')
  }
  const observed = readKernelProcess(carrier.child.pid)
  if (observed.kind !== 'alive' || serializeKernelIdentity(observed.identity) !== carrier.helper.birth) {
    throw new Error('ACP_CARRIER_SIGNAL_PARENT: the public parent is not the saved kernel birth')
  }
  process.kill(carrier.child.pid, message.signal)
  appendNote('acp-carrier-parent-signalled', { carrierId: carrier.carrierId, signal: message.signal })
  return { signalled: message.signal }
}

async function handleAcpCarrierClose(message) {
  const carrier = acpCarrierById(message.carrierId, 'ACP_CARRIER_CLOSE')
  if (carrier.closed) return { closed: true, terminal: await carrier.terminal.promise }
  carrier.closed = true
  if (carrier.kind === 'raw') {
    carrier.stream.destroy()
    return { closed: true, terminal: await carrier.terminal.promise }
  }
  try { carrier.child.stdin.end() } catch { /* already closed */ }
  // The public CLI owns its own exit; drain its actual stdout to EOF, then
  // join the actual child terminal. Abnormal compensation is FINALIZE-owned.
  const terminal = await carrier.terminal.promise
  return { closed: true, terminal }
}

/** Kill the exact owned stdio parent/relay group on abnormal teardown only. */
function forceCloseAcpStdioCarrier(carrier, reason) {
  const child = carrier.child
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return
  if (typeof carrier.helper?.birth !== 'string' || carrier.helper.birth === '') {
    throw new Error(`${reason}: the public stdio parent has no saved kernel birth`)
  }
  assertKernelGroupSignalOwnership(processKernelReaders(), child.pid, carrier.helper.birth, reason)
  process.kill(-child.pid, 'SIGKILL')
}

async function handleProbeAcpCarrierLive(message) {
  const label = 'PROBE_ACP_CARRIER_LIVE'
  requireProcessScene(label)
  assertLifecycleOpen(label)
  const raw = acpCarrierById(message.rawCarrierId, label)
  const stdio = acpCarrierById(message.stdioCarrierId, label)
  if (raw.kind !== 'raw' || stdio.kind !== 'stdio') {
    throw new Error(`${label}: the carrier kinds are not raw+stdio`)
  }
  if (raw.terminalSettled || stdio.terminalSettled || raw.closed || stdio.closed) {
    throw new Error(`${label}: a carrier is already terminal`)
  }
  if (raw.bytesIn <= 0 || raw.bytesOut <= 0 || stdio.bytesIn <= 0 || stdio.bytesOut <= 0) {
    throw new Error(`${label}: both carriers must have completed a real initialized exchange`)
  }
  if (raw.hostPid === null || raw.hostBirth === null || raw.endpoint === null
    || raw.scopeId === null || stdio.hostPid !== raw.hostPid || stdio.hostBirth !== raw.hostBirth) {
    throw new Error(`${label}: the raw/stdio carriers do not share one captured Host identity`)
  }
  const hostObservation = readKernelProcess(raw.hostPid)
  if (hostObservation.kind !== 'alive'
    || serializeKernelIdentity(hostObservation.identity) !== raw.hostBirth) {
    throw new Error(`${label}: the shared Host is not the live kernel birth`)
  }
  captureAcpEndpointReservation(raw.scopeId, raw.endpoint, `${label}: live raw carrier`)
  if (stdio.child.exitCode !== null || stdio.child.signalCode !== null) {
    throw new Error(`${label}: the public stdio parent already exited`)
  }
  const relay = tryCaptureAcpStdioRelay(stdio)
  if (relay === undefined) throw new Error(`${label}: the installed public relay identity is not captured`)
  if (relay.pid === stdio.child.pid) throw new Error(`${label}: the relay identity is not distinct from the public parent`)
  const relayObservation = readKernelProcess(relay.pid)
  if (relayObservation.kind !== 'alive'
    || serializeKernelIdentity(relayObservation.identity) !== relay.birth) {
    throw new Error(`${label}: the public relay is not the live kernel birth`)
  }
  const rawFacts = carrierFacts(raw)
  const stdioFacts = carrierFacts(stdio)
  await processProbeHold('acp-carrier-live', {
    workerPid: receipt.worker?.pid,
    workerPpid: receipt.worker?.ppid,
    workerBirth: receipt.worker?.birth,
    hostPid: raw.hostPid,
    hostBirth: raw.hostBirth,
    endpoint: raw.endpoint,
    scopeId: raw.scopeId,
    raw: rawFacts,
    stdio: stdioFacts,
    relay: { pid: relay.pid, birth: relay.birth, entry: relay.entry, parentPid: stdio.child.pid },
  })
  return { point: 'acp-carrier-live', raw: rawFacts, stdio: stdioFacts }
}

async function handleProbeAcpBoundBeforeReady(message) {
  const label = 'PROBE_ACP_BOUND_BEFORE_READY'
  requireProcessScene(label)
  assertLifecycleOpen(label)
  const handle = findHostAttemptById(message.entryId, label)
  if (handle.mode !== 'acp-bound') throw new Error(`${label}: the attempt is not an acp-bound generation`)
  if (handle.ready !== undefined || handle.readyRecord !== undefined) {
    throw new Error(`${label}: the attempt already reached Ready`)
  }
  if (handle.exited || handle.child.exitCode !== null || handle.child.signalCode !== null) {
    throw new Error(`${label}: the bound attempt already exited`)
  }
  if (typeof handle.birth !== 'string' || handle.birth === '') {
    throw new Error(`${label}: the bound attempt has no captured kernel birth`)
  }
  const scopeId = handle.expectedScopeId
  if (typeof scopeId !== 'string' || !/^[0-9a-f]{64}$/u.test(scopeId)) {
    throw new Error(`${label}: the bound attempt has no canonical scope id`)
  }
  const endpoint = acpEndpointFor(scopeId)
  const endpointFacts = acpPathFacts(endpoint)
  if (!endpointFacts.isSocket) throw new Error(`${label}: the native endpoint is not bound`)
  captureAcpEndpointReservation(scopeId, endpoint, `${label}: pre-Ready boundary`)
  const registryPath = join(processScope.dir, 'instance.json')
  const launchPath = join(processScope.dir, 'launch.json')
  if (acpPathFacts(registryPath).present) {
    throw new Error(`${label}: a pre-Ready generation already published the registry`)
  }
  if (acpPathFacts(launchPath).present) {
    throw new Error(`${label}: a pre-Ready generation already published launch material`)
  }
  const autostart = (handle.records ?? []).find(record => record?.m4a0 === 'acp-autostart'
    && record?.pid === handle.child.pid && record?.phase === 'pre-ready' && record?.status === 'enabled')
  if (autostart === undefined) throw new Error(`${label}: the matching pre-ready acp-autostart record is missing`)
  const rootFacts = acpPathFacts(acpScopeDirFor(scopeId))
  const socketFacts = acpPathFacts(endpoint)
  const privateBindPath = join(acpScopeDirFor(scopeId), '.acp-priv', 'acp.sock')
  if (acpPathFacts(privateBindPath).present) throw new Error(`${label}: the private bind socket was not retired`)
  if (rootFacts.mode !== 0o700 || rootFacts.uid !== process.getuid?.()) {
    throw new Error(`${label}: the bound ACP root is not the owned 0700 directory`)
  }
  if (socketFacts.mode !== 0o600 || socketFacts.uid !== process.getuid?.()) {
    throw new Error(`${label}: the bound ACP socket is not the owned 0600 socket`)
  }
  const endpointBytes = Buffer.byteLength(endpoint, 'utf8')
  if (process.platform === 'linux' && endpointBytes <= ACP_SUN_PATH_BYTES) {
    throw new Error(`${label}: the Linux bound probe is not the long logical path`)
  }
  const barrier = handle.barriers?.bound
  if (typeof barrier !== 'string' || barrier === '') {
    throw new Error(`${label}: the bound attempt has no registered barrier`)
  }
  if (existsSync(barrier)) throw new Error(`${label}: the bound barrier is already released`)
  assertProcessHostSignalOwnership(handle, label)
  await processProbeHold('acp-bound-before-ready', {
    workerPid: receipt.worker?.pid,
    workerPpid: receipt.worker?.ppid,
    workerBirth: receipt.worker?.birth,
    attemptId: handle.entryId,
    hostId: handle.hostId,
    pid: handle.child.pid,
    birth: handle.birth,
    pgid: hostPgid(handle),
    scopeId,
    endpoint,
    endpointBytes,
    registryPath,
    launchPath,
    rootMode: rootFacts.mode,
    rootUid: rootFacts.uid,
    socketMode: socketFacts.mode,
    socketUid: socketFacts.uid,
    privateBindAbsent: true,
    autostartPid: autostart.pid,
    barrier: basename(barrier),
    barrierPath: barrier,
    ready: false,
    registryAbsent: true,
  })
  return { point: 'acp-bound-before-ready', attemptId: handle.entryId, pid: handle.child.pid, birth: handle.birth, scopeId }
}

/** Normal FINALIZE: prove the product retired its endpoint; only reclaim an exact owned empty Darwin root. */
function assertAcpNormalTerminal(reason) {
  for (const carrier of acpCarriers.values()) {
    if (carrier.terminalSettled !== true) {
      throw new Error(`${reason}: ACP carrier ${carrier.label} has no proven terminal`)
    }
  }
  const scope = acpScopeReservation
  if (scope === undefined) return
  if (acpPathFacts(scope.endpoint).present) {
    throw new Error(`${reason}: the ACP endpoint is still present after the Host terminal`)
  }
  const privateDir = join(scope.root, '.acp-priv')
  const privateSocket = join(privateDir, 'acp.sock')
  if (acpPathFacts(privateSocket).present) {
    throw new Error(`${reason}: the private ACP bind socket is still present after the Host terminal`)
  }
  if (process.platform !== 'darwin') {
    if (acpPathFacts(privateDir).present) {
      const facts = acpPathFacts(privateDir)
      if (!facts.isDirectory || facts.isSymbolicLink || facts.uid !== process.getuid?.() || readdirSync(privateDir).length !== 0) {
        throw new Error(`${reason}: the private ACP directory is not empty and owned`)
      }
      rmdirSync(privateDir)
    }
    return
  }
  const rootFacts = acpPathFacts(scope.root)
  if (!rootFacts.present) return
  if (scope.ownedRoot !== true || scope.ownedRootFacts === undefined) {
    throw new Error(`${reason}: the Darwin ACP root has no captured creator identity`)
  }
  if (!rootFacts.isDirectory || rootFacts.isSymbolicLink || rootFacts.uid !== process.getuid?.() || rootFacts.mode !== 0o700
    || rootFacts.dev !== scope.ownedRootFacts.dev || rootFacts.ino !== scope.ownedRootFacts.ino) {
    throw new Error(`${reason}: the Darwin ACP root is not the captured owned 0700 directory`)
  }
  if (acpPathFacts(privateDir).present) {
    const privFacts = acpPathFacts(privateDir)
    if (!privFacts.isDirectory || privFacts.isSymbolicLink || privFacts.uid !== process.getuid?.()) {
      throw new Error(`${reason}: the Darwin private ACP directory is not owned`)
    }
    if (readdirSync(privateDir).length !== 0) throw new Error(`${reason}: the Darwin private ACP directory is not empty`)
    rmdirSync(privateDir)
  }
  if (readdirSync(scope.root).length !== 0) throw new Error(`${reason}: the Darwin ACP root is not empty`)
  rmdirSync(scope.root)
}

async function closeAcpCarriers(reason) {
  const failures = []
  for (const pending of [...acpPendingConnects]) {
    if (pending.settled) continue
    try {
      try { pending.socket.destroy() } catch { /* already gone */ }
      await Promise.race([pending.done, sleep(5_000).then(() => {
        throw new Error(`${reason}: a pending ACP connect did not close`)
      })])
      pending.settled = true
      acpPendingConnects.delete(pending)
      pending.release()
    } catch (error) {
      failures.push(new Error(`pending ACP connect: ${boundedError(error)}`))
    }
  }
  const allCarriers = [...acpCarriers.values()]
  const live = allCarriers.filter(carrier => carrier.terminalSettled !== true)
  for (const carrier of live) {
    carrier.closed = true
    try {
      if (carrier.kind === 'raw') {
        carrier.stream.destroy()
      } else {
        try { carrier.child.stdin.end() } catch { /* already closed */ }
        forceCloseAcpStdioCarrier(carrier, `${reason}: ACP stdio`)
      }
    } catch (error) {
      failures.push(new Error(`${carrier.label}: ${boundedError(error)}`))
    }
  }
  for (const carrier of live) {
    if (carrier.terminalSettled) continue
    try {
      let timer
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${carrier.label}: ACP carrier terminal did not settle after close`)), 15_000)
      })
      try {
        await Promise.race([carrier.terminal.promise, timeout])
      } finally {
        clearTimeout(timer)
      }
      if (!carrier.terminalSettled) throw new Error(`${carrier.label}: ACP carrier terminal remains unproven`)
    } catch (error) {
      failures.push(new Error(`${carrier.label}: ${boundedError(error)}`))
    }
  }
  for (const carrier of allCarriers) {
    if (carrier.kind !== 'stdio') continue
    try {
      await assertHostGroupGone(carrier.helper, `${reason}: ACP stdio group`)
      carrier.helper.finished = true
      syncQualificationHelpersReceipt()
    } catch (error) {
      failures.push(new Error(`${carrier.label}: ${boundedError(error)}`))
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `${reason}: ACP carrier shutdown is not terminal`)
  }
  if (reason !== undefined) appendNote('acp-carriers-closed', { reason, count: live.length })
}

/** The Herdr carrier-gap hold is the SAME slot/owner with a narrower admission. */
function requireHerdrSceneHost(message, label) {
  requireProcessScene(label)
  assertLifecycleOpen(label)
  const handle = activeHost
  if (handle === undefined || handle.hostId !== message.hostId) throw new Error(`${label}: unknown hostId`)
  if (handle.exited) throw new Error(`${label}: Host already exited`)
  if (handle.ready === undefined) throw new Error(`${label}: the Host is not ready`)
  if (handle.herdr === undefined) throw new Error(`${label}: this Host is not Herdr-enabled`)
  if (handle.scenario !== 'long-turn') throw new Error(`${label}: a Herdr carrier gap requires the long-turn Host`)
  return handle
}

async function handleHoldHerdrHost(message) {
  const handle = requireHerdrSceneHost(message, 'HOLD_HERDR_HOST_FOR_CARRIER_GAP')
  const facts = holdHostForCarrierGap(handle,
    'HOLD_HERDR_HOST_FOR_CARRIER_GAP', 'herdr-host-carrier-gap-held')
  // The ONE new lifecycle checkpoint: the exact held Host is registered NOW,
  // so an external Worker death must be compensated by the existing owner.
  await processProbeHold('herdr-host-carrier-gap-held', {
    hostId: handle.hostId,
    hostPid: handle.child.pid,
    hostBirth: handle.birth,
    scopeId: processScope?.scopeId,
    held: true,
    workerPid: receipt.worker?.pid,
    workerPpid: receipt.worker?.ppid,
  })
  return facts
}

async function handleReleaseHerdrHost(message) {
  const handle = requireHerdrSceneHost(message, 'RELEASE_HERDR_HOST_CARRIER_GAP')
  if (accountHostHold === undefined || accountHostHold.hostId !== handle.hostId) {
    throw new Error('RELEASE_HERDR_HOST_CARRIER_GAP: this Host is not held')
  }
  await releaseHostCarrierGap('RELEASE_HERDR_HOST_CARRIER_GAP', 'herdr-host-carrier-gap-released')
  writeReceipt({ accountHostHold: null })
}

async function handleUpgradeReleaseHeldTurn(message) {
  if (scene?.kind !== 'upgrade') throw new Error('UPGRADE_RELEASE_HELD_TURN: no upgrade scene')
  const handle = activeHost
  if (handle === undefined || handle.hostId !== message.hostId) throw new Error('UPGRADE_RELEASE_HELD_TURN: unknown hostId')
  if (handle.exited || handle.child.exitCode !== null || handle.child.signalCode !== null) {
    throw new Error('UPGRADE_RELEASE_HELD_TURN: Host already exited')
  }
  if (!pidAlive(handle.child.pid) || !processGroupAlive(hostPgid(handle))) {
    throw new Error('UPGRADE_RELEASE_HELD_TURN: Host OS process or process group is not alive')
  }
  const releasePath = join(handle.workRoot, 'long-turn.release')
  if ((handle.scenario !== 'long-turn' && handle.scenario !== 'active-profile-upgrade') || !existsSync(join(handle.workRoot, 'events.jsonl'))) {
    throw new Error('UPGRADE_RELEASE_HELD_TURN: the active Host is not the long-turn generation')
  }
  const status = await queryHostStatus(handle)
  const identity = safeIdentity(status.localHost)
  writeFileSync(releasePath, 'release\n', { mode: 0o600, flag: 'wx' })
  appendNote('long-turn-released', {
    hostId: handle.hostId,
    generation: handle.generation,
    releasePath,
    instanceId: identity.instanceId,
  })
  writeReceipt({ phase: 'LONG_TURN_RELEASED' })
  return { hostId: handle.hostId, generation: handle.generation, releasePath }
}

async function handleUpgradeRemoveProfileForReloadRefusal(message) {
  if (scene?.kind !== 'upgrade') throw new Error('UPGRADE_REMOVE_PROFILE_FOR_RELOAD_REFUSAL: no upgrade scene')
  const handle = activeHost
  if (handle === undefined || handle.hostId !== message.hostId) throw new Error('UPGRADE_REMOVE_PROFILE_FOR_RELOAD_REFUSAL: unknown hostId')
  if (handle.source !== 'side-old' || scene.sideOld === undefined) {
    throw new Error('UPGRADE_REMOVE_PROFILE_FOR_RELOAD_REFUSAL: the active Host must run from the side-old package root')
  }
  if (handle.exited || handle.child.exitCode !== null || handle.child.signalCode !== null
    || !pidAlive(handle.child.pid) || !processGroupAlive(hostPgid(handle))) {
    throw new Error('UPGRADE_REMOVE_PROFILE_FOR_RELOAD_REFUSAL: the active Host is not alive')
  }
  const statusBefore = await queryHostStatus(handle)
  const identityBefore = safeIdentity(statusBefore.localHost)
  const sideOldHashBefore = installedPayloadHash(scene.sideOld.packageRoot)
  const profilePackageRoot = join(scene.installation.profileDir, 'node_modules', EXPECTED_PACKAGE_NAME)
  if (!existsSync(profilePackageRoot)) {
    throw new Error('UPGRADE_REMOVE_PROFILE_FOR_RELOAD_REFUSAL: the profile package is not installed before removal')
  }
  const installEnv = installCacheEnvironment(scene.installation.env, scene.installCacheRoot)
  const result = runDsh(scene.installation.dshInvocation,
    ['plugin', '--profile', 'pi-tui', 'remove', EXPECTED_PACKAGE_NAME],
    scene.installation.harnessDir, installEnv)
  if (result.status !== 0) {
    throw new Error(`UPGRADE_REMOVE_PROFILE_FOR_RELOAD_REFUSAL: the official DSH remove failed (status ${String(result.status)})`)
  }
  if (existsSync(profilePackageRoot)) {
    throw new Error('UPGRADE_REMOVE_PROFILE_FOR_RELOAD_REFUSAL: the official removal left the profile package behind')
  }
  const statusAfter = await queryHostStatus(handle)
  assertIdentityKept(safeIdentity(statusAfter.localHost), identityBefore, 'UPGRADE_REMOVE_PROFILE_FOR_RELOAD_REFUSAL')
  if (installedPayloadHash(scene.sideOld.packageRoot) !== sideOldHashBefore) {
    throw new Error('UPGRADE_REMOVE_PROFILE_FOR_RELOAD_REFUSAL: the official removal changed the live side-old payload')
  }
  writeReceipt({ phase: 'PROFILE_REMOVED_FOR_RELOAD_REFUSAL' })
  return { removed: true, profilePackageRoot, hostStatus: statusAfter }
}

async function handleUpgradeProbeSideNewClientHostFoundation(message) {
  if (scene?.kind !== 'upgrade') throw new Error('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: no upgrade scene')
  if (activeQualificationClient !== undefined) {
    throw new Error('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: a qualification Client is already in progress')
  }
  const host = activeHost
  // `activeHost` is the ONE live generation and its hostId carries that
  // generation's PID/timestamp, so an earlier generation can never satisfy
  // this request. The proof below is additionally bound to this generation's
  // real PID/instance and recorded with its generation number.
  if (host === undefined || host.hostId !== message.hostId) {
    throw new Error('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: unknown hostId')
  }
  if (host.exited || host.child.exitCode !== null || host.child.signalCode !== null
    || !pidAlive(host.child.pid) || !processGroupAlive(hostPgid(host))) {
    throw new Error('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: the active Host is not alive')
  }
  const sideNew = scene.sideNew
  if (sideNew === undefined) {
    throw new Error('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: side-new has not been installed')
  }
  if (installedPayloadHash(sideNew.packageRoot) !== sideNew.payloadHash) {
    throw new Error('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: the side-new payload changed after its installation')
  }
  if (productionBuildId(sideNew.packageRoot, scene.pair.targetDshVersion) !== sideNew.buildId) {
    throw new Error('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: the side-new build identity changed')
  }
  const entry = realpathSync(sideNew.entries.client)
  const entryRelative = relative(sideNew.packageRoot, entry)
  if (entryRelative === '' || entryRelative === '..' || entryRelative.startsWith(`..${sep}`)) {
    throw new Error('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: the Client entry is outside the installed side-new package')
  }
  // The ONE premise of this proof: a NEW Client build against an OLD Host build.
  if (host.buildId === sideNew.buildId) {
    throw new Error('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: the active Host already runs the installed side-new build')
  }
  assertLifecycleOpen('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION')
  appendNote('qualification-status-issued', {
    hostId: host.hostId,
    generation: host.generation,
    pid: host.child.pid ?? null,
  })
  const statusBefore = await queryHostStatus(host)
  // The status await is a lifecycle TOCTOU point: a Worker disconnect can take
  // over cleanup while this handler is suspended. Never continue a spawn after
  // the lifecycle closed.
  assertLifecycleOpen('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION after status')
  const identityBefore = safeIdentity(statusBefore.localHost)
  if (identityBefore.hostPid !== host.child.pid) {
    throw new Error('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: the Host identity does not name the Supervisor-owned process')
  }
  if (process.env.SPLIT_VITEST_UPGRADE_KILL_POINT === 'qualification-pre-spawn') {
    // Deterministic barrier for the pre-registration window: the Host status
    // was already received and no qualification Client exists yet.
    appendNote('qualification-pre-spawn-hold', {
      hostId: host.hostId,
      generation: host.generation,
      pid: host.child.pid ?? null,
      statusRecordReceived: true,
    })
    writeReceipt({ phase: 'QUALIFICATION_PRE_SPAWN_HOLD' })
    await waitForWorkerKillBarrier()
    // The ONLY stop here is the shared lifecycle admission gate. When the
    // Worker died, the gate rejects and no Client exists. The handler then
    // continues along the real production path (spawn and register) whenever
    // the gate does not reject, so the external negative observes a real late
    // registration or leak instead of a fabricated short-circuit PASS.
    assertLifecycleOpen('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION after the pre-spawn barrier')
  }
  if (process.env.SPLIT_VITEST_UPGRADE_QUALIFICATION_HOST_DEATH === '1') {
    // Controlled negative control for the reported window: the old Host A
    // crashes AFTER the Supervisor's status-before proof and BEFORE the
    // qualification Client's own ensureLocalHost() discovery runs.
    await crashHost(host, 'injected Host death before qualification discovery')
    appendNote('qualification-host-death-injected', {
      hostId: host.hostId,
      generation: host.generation,
      pid: host.child.pid ?? null,
      starttime: host.starttime,
    })
    writeReceipt({ phase: 'QUALIFICATION_HOST_DEATH_INJECTED' })
  }

  // Last synchronous gate before the only spawn in this handler: no await may
  // interleave between this check and the registration below.
  assertLifecycleOpen('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION before spawn')
  const sequence = ++qualificationClientSequence
  const clientDir = join(scene.workDir, `qualification-client-${String(sequence)}`)
  mkdirSync(clientDir, { recursive: true, mode: 0o700 })
  const scratch = join(clientDir, 'scratch')
  mkdirSync(scratch, { recursive: true, mode: 0o700 })
  const child = spawn(process.execPath, [entry], {
    cwd: scene.installation.base.cwd,
    env: {
      ...scene.installation.base.env,
      DSH_PI_TUI_ENTRY_RECORDS: '1',
      SPLIT_PROCESS_CLIENT_MODE: 'qualification',
      SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
      SPLIT_PROCESS_PROFILE: 'pi-tui',
      SPLIT_PROCESS_SCRATCH: scratch,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  })
  // Register the self-owned one-shot process at the synchronous spawn boundary,
  // before any await or external event: a Worker SIGKILL must never leave it
  // unowned.
  const handle = {
    child,
    pgid: child.pid ?? null,
    scratch,
    hostId: host.hostId,
    generation: host.generation,
    startedAt: now(),
    starttime: readHostStarttime(child.pid),
    records: [],
    spawnError: undefined,
    exited: false,
    exitResult: undefined,
    closedAt: undefined,
    termination: undefined,
  }
  qualificationClients.push(handle)
  activeQualificationClient = handle
  child.once('error', error => { handle.spawnError = error })
  createInterface({ input: child.stdout }).on('line', line => {
    const trimmed = line.trim()
    if (trimmed === '') return
    try {
      handle.records.push(JSON.parse(trimmed))
    } catch {
      // Non-protocol bytes are not records; they never become evidence.
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', () => { /* never carried into the receipt or proof */ })
  child.once('close', (code, signal) => {
    handle.exited = true
    handle.exitResult = { code, signal }
    handle.closedAt = now()
    syncQualificationClientReceipt()
  })
  appendNote('qualification-client-active', {
    pid: child.pid ?? null,
    pgid: handle.pgid,
    starttime: handle.starttime,
    hostId: host.hostId,
    generation: host.generation,
    hostBuildId: host.buildId,
    clientBuildId: sideNew.buildId,
  })
  syncQualificationClientReceipt({ phase: 'QUALIFICATION_CLIENT_ACTIVE' })
  if (process.env.SPLIT_VITEST_UPGRADE_KILL_POINT === 'qualification-client-active') {
    await waitForWorkerKillBarrier()
    throw new Error('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: worker was killed at the qualification-client-active barrier')
  }

  const requestId = `qualification-host-foundation-${String(sequence)}`
  try {
    child.stdin.write(`${JSON.stringify({ op: 'qualification-host-foundation', requestId })}\n`)
    const proof = await waitForQualificationRecord(
      handle,
      record => record?.m4b2hf === 'host-rpc-proof' && record.requestId === requestId,
      'UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION proof',
      QUALIFICATION_PROOF_TIMEOUT_MS,
    )
    if (proof.clientPid !== child.pid) {
      throw new Error(`UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: the proof names Client PID ${String(proof.clientPid)}, not ${String(child.pid)}`)
    }
    if (proof.hostPid !== identityBefore.hostPid) {
      throw new Error(`UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: the proof names Host PID ${String(proof.hostPid)}, not ${String(identityBefore.hostPid)}`)
    }
    if (proof.hostInstanceId !== identityBefore.instanceId) {
      throw new Error('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: the proof names another Host instance')
    }
    for (const field of ['officialSessionList', 'privateFileRpc', 'terminalSnapshot', 'cleaned']) {
      if (proof[field] !== true) {
        throw new Error(`UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: the proof field ${field} is not true`)
      }
    }
    child.stdin.write(`${JSON.stringify({ op: 'shutdown' })}\n`)
    const exit = await waitForChildClose(child, QUALIFICATION_SHUTDOWN_GRACE_MS)
    handle.exited = true
    handle.exitResult = exit
    handle.closedAt = now()
    if (exit.code !== 0 || exit.signal !== null) {
      throw new Error(`UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: the qualification Client exit was ${JSON.stringify(exit)}`)
    }
    await assertHostGroupGone(handle, 'UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION')
    await assertClientSeatFree(scene.installation, String(identityBefore.scopeId), 'UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION')
    const fallback = await reclaimClientFallbackHosts('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION proof')
    if (fallback.length > 0) {
      throw new Error(`UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: the qualification Client started ${String(fallback.length)} unattributed Host(s); the proof is not trustworthy`)
    }
    const statusAfter = await queryHostStatus(host)
    assertIdentityKept(safeIdentity(statusAfter.localHost), identityBefore, 'UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION')
    if (!pidAlive(host.child.pid) || !processGroupAlive(hostPgid(host))) {
      throw new Error('UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION: the old Host is no longer alive after the proof')
    }
    activeQualificationClient = undefined
    syncQualificationClientReceipt()
    appendNote('qualification-client-proof', {
      clientPid: proof.clientPid,
      hostPid: proof.hostPid,
      hostInstanceId: proof.hostInstanceId,
      exitCode: exit.code,
    })
    writeReceipt({ phase: 'QUALIFICATION_CLIENT_PROOF' })
    return {
      clientPid: proof.clientPid,
      hostPid: proof.hostPid,
      hostInstanceId: proof.hostInstanceId,
      officialSessionList: true,
      privateFileRpc: true,
      terminalSnapshot: true,
      cleaned: true,
      exitCode: 0,
    }
  } catch (error) {
    try {
      await terminateQualificationClient('qualification proof failed')
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError],
        'UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION failed and its qualification Client cleanup also failed')
    }
    throw error
  }
}

// ── process Scene: typed Client requests over the ONE IPC wire ────────────

/** One canonical directory strictly inside the Scene root. */
function requireProcessSceneDirectory(raw, name) {
  if (typeof raw !== 'string' || raw === '' || !isAbsolute(raw)) {
    throw new Error(`INPUT_UNQUALIFIED: START_PROCESS_CLIENT requires an absolute ${name} directory`)
  }
  let real
  try {
    real = realpathSync(raw)
  } catch (error) {
    throw new Error(`INPUT_UNQUALIFIED: START_PROCESS_CLIENT ${name} does not exist (${boundedError(error)})`)
  }
  if (real !== raw) {
    throw new Error(`INPUT_UNQUALIFIED: START_PROCESS_CLIENT ${name} must be a canonical path (${real})`)
  }
  if (!statSync(real).isDirectory()) {
    throw new Error(`INPUT_UNQUALIFIED: START_PROCESS_CLIENT ${name} is not a directory`)
  }
  const rel = relative(scene.workDir, real)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new Error(`INPUT_UNQUALIFIED: START_PROCESS_CLIENT ${name} must be inside the Scene root`)
  }
  return real
}

function requireProcessDimension(value, name, fallback, maximum) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new Error(`INPUT_UNQUALIFIED: START_PROCESS_CLIENT ${name} must be a positive integer <= ${String(maximum)}`)
  }
  return value
}

/** The real tui-test shell identity: uid + kernel birth, no guessed `ps` text. */
function captureShellIdentity(pid, label) {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: tui-test returned no real shell PID`)
  }
  const observation = readKernelProcess(pid)
  if (observation.kind !== 'alive') {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the tui-test shell PID ${String(pid)} has no readable kernel identity`)
  }
  const uid = observation.identity.platform === 'darwin' ? observation.identity.uid : readLinuxProcessUid(pid)
  if (typeof process.getuid === 'function' && uid !== process.getuid()) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the tui-test shell PID ${String(pid)} is not owned by this user`)
  }
  return { identity: observation.identity, uid, birth: serializeKernelIdentity(observation.identity) }
}

/** gone | reused | alive | unknown for one captured kernel identity. */
function processIdentityState(identity) {
  let observation
  try {
    observation = readKernelProcess(identity.pid)
  } catch {
    return 'unknown'
  }
  const liveness = classifyKernelLiveness(observation)
  if (liveness.state === 'unknown') return 'unknown'
  if (liveness.state === 'gone') return 'gone'
  return sameKernelProcess(identity, observation) === 'same' ? 'alive' : 'reused'
}

/** Bounded proof that one captured identity no longer names this run. */
async function waitForProcessIdentityTerminal(identity, reason, timeoutMs = 10_000) {
  const started = Date.now()
  for (;;) {
    const state = processIdentityState(identity)
    if (state === 'gone' || state === 'reused') return state
    if (state === 'unknown') {
      throw new Error(`${reason}: the kernel state of PID ${String(identity.pid)} is unverifiable`)
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${reason}: PID ${String(identity.pid)} is still the process this run captured`)
    }
    await sleep(50)
  }
}

function assertHostReplacementRefusal(handle, reason) {
  let facts = handle.replacementRefusalFacts
  if (facts === undefined) {
    // CLOSE-time observation: the successor must be a live authenticated
    // instance in the same scope. FINALIZE later validates the SAME recorded
    // facts; it must not demand that the successor still be live after the
    // test stopped it through its own owner.
    const predecessor = hosts.find(value => value.hostId === handle.hostId)
    const successor = activeHost
    if (predecessor === undefined || successor === undefined || predecessor === successor) {
      throw new Error(`${reason}: ${handle.label} has no recorded predecessor and live successor Host pair`)
    }
    if (predecessor.finished !== true || predecessor.terminal?.outcome !== 'business-crash'
      || predecessor.terminal?.signal !== 'SIGKILL') {
      throw new Error(`${reason}: the predecessor Host was not finished as a SIGKILL business crash`)
    }
    if (successor.exited || successor.ready === undefined || successor.hostId === predecessor.hostId
      || successor.ready.localHost?.instanceId === predecessor.ready?.localHost?.instanceId) {
      throw new Error(`${reason}: the successor Host is not a different authenticated live instance`)
    }
    assertHostIdentityMatchesKernel(successor.ready.localHost, successor.child.pid, `${reason} successor Host`)
    if (!pidAlive(successor.child.pid) || !processGroupAlive(hostPgid(successor))) {
      throw new Error(`${reason}: the successor Host child/group is not live`)
    }
    if (successor.ready.localHost?.scopeId !== predecessor.ready?.localHost?.scopeId) {
      throw new Error(`${reason}: the successor Host is not in the same scope`)
    }
    facts = {
      predecessorHostId: predecessor.hostId,
      predecessorInstanceId: predecessor.ready?.localHost?.instanceId,
      predecessorTerminal: predecessor.terminal,
      successorHostId: successor.hostId,
      successorInstanceId: successor.ready.localHost.instanceId,
      successorScopeId: successor.ready.localHost.scopeId,
    }
    handle.replacementRefusalFacts = facts
  }
  const records = readOfficialClientRecords(handle.recordFile, handle.label)
  const failures = records.filter(record => record?.m4a0 === 'failure' && record.code === 'HOST_IDENTITY_MISMATCH')
  if (failures.length !== 1) throw new Error(`${reason}: ${handle.label} does not have exactly one HOST_IDENTITY_MISMATCH failure`)
  const failure = failures[0]
  const cleanups = records.filter(record => record?.m4a0 === 'shutdown-stage' && record.phase === 'cleanup-complete')
  // A replacement refusal is a truthful Client failure: cleanup must settle
  // with zero errors, but the cleanup record retains failure=true.
  if (cleanups.length !== 1 || cleanups[0].failure !== true || cleanups[0].errors !== 0) {
    throw new Error(`${reason}: ${handle.label} has no unique clean shutdown cleanup-complete record after the refusal`)
  }
  if (records.some(record => record?.m4a0 === 'cleanup-failure')) {
    throw new Error(`${reason}: ${handle.label} recorded a cleanup failure`)
  }
  const closedRecords = records.filter(record => record?.m4b2s === 'client-closed')
  if (closedRecords.length !== 1) throw new Error(`${reason}: ${handle.label} has no unique final owner inventory`)
  const closed = closedRecords[0]
  if (closed.sessionOpen !== false || closed.surfaceMounted !== false || closed.openSessionId !== undefined) {
    throw new Error(`${reason}: ${handle.label} final inventory still owns a Session or surface`)
  }
  for (const owner of ['typert', 'connection', 'remote', 'fileUpload', 'sessions', 'jobs']) {
    if (closed.owners?.[owner] !== 0) {
      throw new Error(`${reason}: ${handle.label} left ${owner} owner alive after the refusal`)
    }
  }
  const failureIndex = records.indexOf(failure)
  if (records.slice(failureIndex + 1).some(record => record?.m4b2s === 'surface-status'
    && (record.sessionOpen === true || record.surfaceMounted === true))) {
    throw new Error(`${reason}: ${handle.label} kept a Session or surface mounted after the refusal`)
  }
  if (records.some(record => record?.host?.instanceId === facts.successorInstanceId)) {
    throw new Error(`${reason}: ${handle.label} recorded the successor Host identity`)
  }
  if (records.some(record => record?.m4b2s === 'surface-status' && record.transport === 'connected'
    && record.generationId !== undefined && record.host?.instanceId === facts.successorInstanceId)) {
    throw new Error(`${reason}: ${handle.label} adopted a generation of the successor Host`)
  }
}

/**
 * The unsolicited-disconnect terminal of one sibling Client after the real UI
 * stopped its Host: the product's own local-discovery refusal, one clean
 * shutdown inventory and no successor Host adoption. The Host is already
 * terminal; this Client never sent a stop.
 */
function assertHostStopDisconnectTerminal(handle, reason) {
  if (hosts.find(candidate => candidate.hostId === handle.hostId)?.uiStoppedFacts === undefined) {
    throw new Error(`${reason}: ${handle.label} closed before the old Host terminal was observed`)
  }
  const records = readOfficialClientRecords(handle.recordFile, handle.label)
  const failures = records.filter(record => record?.m4a0 === 'failure' && record.code === 'LOCAL_FILE_UNSAFE')
  if (failures.length !== 1) {
    throw new Error(`${reason}: ${handle.label} has no unique LOCAL_FILE_UNSAFE failure`)
  }
  if (records.some(record => record?.m4a0 === 'cleanup-failure')) {
    throw new Error(`${reason}: ${handle.label} recorded a cleanup failure`)
  }
  const cleanups = records.filter(record => record?.m4a0 === 'shutdown-stage' && record.phase === 'cleanup-complete')
  if (cleanups.length !== 1 || cleanups[0].failure !== true || cleanups[0].errors !== 0) {
    throw new Error(`${reason}: ${handle.label} has no unique clean shutdown cleanup-complete record after the disconnect`)
  }
  const closedRecords = records.filter(record => record?.m4b2s === 'client-closed')
  if (closedRecords.length !== 1) throw new Error(`${reason}: ${handle.label} has no unique final owner inventory`)
  const closed = closedRecords[0]
  if (closed.sessionOpen !== false || closed.surfaceMounted !== false || closed.openSessionId !== undefined) {
    throw new Error(`${reason}: ${handle.label} final inventory still owns a Session or surface`)
  }
  for (const owner of ['typert', 'connection', 'remote', 'fileUpload', 'sessions', 'jobs']) {
    if (closed.owners?.[owner] !== 0) {
      throw new Error(`${reason}: ${handle.label} left ${owner} owner alive after the disconnect`)
    }
  }
  const failureIndex = records.indexOf(failures[0])
  if (records.slice(failureIndex + 1).some(record => record?.m4b2s === 'surface-status'
    && (record.sessionOpen === true || record.surfaceMounted === true))) {
    throw new Error(`${reason}: ${handle.label} kept a Session or surface mounted after the disconnect`)
  }
  const hostInstanceId = handle.readyHost?.instanceId
  if (typeof hostInstanceId !== 'string' || hostInstanceId === '') {
    throw new Error(`${reason}: ${handle.label} has no authenticated original Host identity`)
  }
  if (records.some(record => record?.m4b2s === 'surface-status' && record.transport === 'connected'
    && record.host?.instanceId !== undefined && record.host.instanceId !== hostInstanceId)) {
    throw new Error(`${reason}: ${handle.label} adopted a connected generation of another Host`)
  }
  const businessPid = handle.businessPids[0]
  if (!Number.isInteger(businessPid)
    || records.filter(record => record?.m4a0 === 'client-started' && record.pid === businessPid).length !== 1) {
    throw new Error(`${reason}: ${handle.label} does not carry exactly one client-started record for its business PID`)
  }
  if (failures[0].pid !== businessPid) {
    throw new Error(`${reason}: ${handle.label} failure belongs to another business PID`)
  }
}

/**
 * The common terminal-resource proof of one process Client: its exact native
 * session is gone and every captured shell/business identity is gone or a
 * provably different PID. A live identity, or an unverifiable one, fails.
 */
function assertProcessClientTerminalContract(handle, reason, terminal = handle.verifiedTerminal) {
  if (terminal === undefined) throw new Error(`${reason}: ${handle.label} has no verified terminal fact`)
  if (handle.terminalMode === 'terminal-owner-loss') {
    if (terminal.kind !== 'owner-loss'
      || terminal.ownerPid !== handle.owner?.pid
      || terminal.ownerExit?.code !== null
      || terminal.ownerExit?.signal !== 'SIGKILL') {
      throw new Error(`${reason}: ${handle.label} has no verified terminal-owner-loss fact`)
    }
    return
  }
  if (terminal.kind !== 'native') throw new Error(`${reason}: ${handle.label} has no native terminal fact`)
  if (handle.expectedFailure === 'client-domain-module-absent') {
    if (terminal.code !== 1 || terminal.signal !== null) {
      throw new Error(`${reason}: ${handle.label} module-absence terminal ${JSON.stringify(terminal)} is not code 1 with no signal`)
    }
    return
  }
  if (handle.terminalMode === 'business-kill') {
    if (handle.businessKillSent !== true) {
      throw new Error(`${reason}: ${handle.label} has no successful business SIGKILL dispatch`)
    }
    const nativeSignal = terminal.code === null && terminal.signal === 'SIGKILL'
    const wrapperExit = terminal.code === 137 && terminal.signal === null
    if (!nativeSignal && !wrapperExit) {
      throw new Error(`${reason}: ${handle.label} terminal ${JSON.stringify(terminal)} is neither native SIGKILL nor raw wrapper exit 137`)
    }
    return
  }
  if (handle.terminalMode === 'business-hangup') {
    if (handle.businessHangupSent !== true) {
      throw new Error(`${reason}: ${handle.label} has no successful business SIGHUP dispatch`)
    }
    const nativeSignal = terminal.code === null && terminal.signal === 'SIGHUP'
    const wrapperExit = terminal.code === 129 && terminal.signal === null
    if (!nativeSignal && !wrapperExit) {
      throw new Error(`${reason}: ${handle.label} terminal ${JSON.stringify(terminal)} is neither native SIGHUP nor raw wrapper exit 129`)
    }
    return
  }
  if (handle.terminalMode === 'host-replacement-refusal') {
    if (terminal.code !== 1 || terminal.signal !== null) {
      throw new Error(`${reason}: ${handle.label} refusal terminal ${JSON.stringify(terminal)} is not code 1 with no signal`)
    }
    assertHostReplacementRefusal(handle, reason)
    return
  }
  if (handle.terminalMode === 'host-stop-disconnect') {
    if (terminal.code !== 1 || terminal.signal !== null) {
      throw new Error(`${reason}: ${handle.label} unsolicited-disconnect terminal ${JSON.stringify(terminal)} is not code 1 with no signal`)
    }
    assertHostStopDisconnectTerminal(handle, reason)
    return
  }
  const expected = handle.terminalMode === 'sigint'
    ? { code: 130, signal: null }
    : handle.terminalMode === 'hmr-failure'
      ? { code: 1, signal: null }
      : { code: 0, signal: null }
  if (terminal.code !== expected.code || terminal.signal !== expected.signal) {
    throw new Error(`${reason}: ${handle.label} terminal ${JSON.stringify(terminal)} is not the declared ${JSON.stringify(expected)}`)
  }
  if (handle.terminalMode === 'hmr-failure') {
    const records = readOfficialClientRecords(handle.recordFile, handle.label)
    const count = op => records.filter(record => record?.m4b2s === 'qualification' && record?.op === op).length
    if (count('hmr-revision-start') !== 1 || count('hmr-revision-retired') !== 1 || count('hmr-revision-failure') !== 1) {
      throw new Error(`${reason}: ${handle.label} HMR failure records are not exactly one start/retired/failure`)
    }
    if (records.some(record => record?.m4b2s === 'qualification' && record?.op === 'hmr-revision-ready')) {
      throw new Error(`${reason}: ${handle.label} HMR failure published a replacement Ready`)
    }
    const closed = records.find(record => record?.m4b2s === 'client-closed')
    if (closed === undefined) throw new Error(`${reason}: ${handle.label} HMR failure has no client-closed inventory`)
    for (const owner of ['typert', 'connection', 'remote', 'fileUpload', 'sessions', 'jobs']) {
      if (closed.owners?.[owner] !== 0) throw new Error(`${reason}: ${handle.label} HMR failure left ${owner} owner alive`)
    }
  }
}

async function assertProcessClientQuiesced(handle, reason) {
  if (handle.terminalMode === 'terminal-owner-loss') {
    if (handle.shellIdentity === undefined || handle.businessIdentities.length === 0) {
      throw new Error(`${reason}: ${handle.label} has no captured shell/business identity to prove Owner quiescence`)
    }
    if (handle.owner?.exit === undefined) throw new Error(`${reason}: ${handle.label} PTY Owner has not exited`)
    if (handle.ownerLossAttempted === true) {
      if (handle.owner.exit.code !== null || handle.owner.exit.signal !== 'SIGKILL') {
        throw new Error(`${reason}: ${handle.label} PTY Owner has no verified SIGKILL exit`)
      }
    } else if (!(handle.owner.exit.code === 0 && handle.owner.exit.signal === null)
      && !(handle.owner.exit.code === null && handle.owner.exit.signal === 'SIGKILL')) {
      throw new Error(`${reason}: ${handle.label} PTY Owner cleanup was neither a normal close nor an owned emergency kill`)
    }
    if (handle.shellIdentity !== undefined) {
      await waitForProcessIdentityTerminal(handle.shellIdentity.identity, `${reason}: ${handle.label} shell`)
    }
    for (const value of handle.businessIdentities) {
      await waitForProcessIdentityTerminal(value.identity, `${reason}: ${handle.label} business`)
    }
    return
  }
  const openSessions = new Set(await openTuiSessions())
  if (openSessions.has(handle.sessionId)) {
    throw new Error(`${reason}: ${handle.label} left its native TUI session open`)
  }
  if (handle.shellIdentity !== undefined) {
    await waitForProcessIdentityTerminal(handle.shellIdentity.identity, `${reason}: ${handle.label} shell`)
  }
  for (const value of handle.businessIdentities) {
    await waitForProcessIdentityTerminal(value.identity, `${reason}: ${handle.label} business`)
  }
}

/** Register the real fallback Host one Client's product discovery started. */
function registerProcessFallbackHost(handle, hostFacts, label, scratchBaseline) {
  const pid = hostFacts.hostPid
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the discovered Host carries no real PID`)
  }
  if (hostFacts.scopeId !== processScope.scopeId) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the discovered Host names another scope`)
  }
  if (hostFacts.buildId !== handle.expectedBuildId) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the discovered Host runs another build`)
  }
  const snapshot = nativeProcessSnapshot(pid)
  if (snapshot === null) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the discovered Host PID ${String(pid)} has no readable identity`)
  }
  if (!snapshot.command.includes('local-host.mjs') || !snapshot.command.includes(scene.workDir)) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the discovered Host does not run this Scene's Host entry`)
  }
  if (processEnvironmentValue(pid, 'SPLIT_PROCESS_SCRATCH') !== handle.scratch) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the discovered Host does not carry this Client's scratch`)
  }
  // `starttime` keeps the SAME OS representation the shared fallback reclaim
  // reads, so the registered row is updated in place instead of duplicated;
  // `birth` carries the precise kernel identity the external probe compares.
  const starttime = readHostStarttime(pid)
  if (starttime === undefined) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the discovered Host PID ${String(pid)} has no readable OS birth`)
  }
  const record = {
    pid,
    pgid: pid,
    starttime,
    birth: snapshot.birth,
    origin: 'product-discovery-fallback',
    scratch: handle.scratch,
    clientId: handle.clientId,
    label: handle.label,
    scopeId: hostFacts.scopeId,
    instanceId: hostFacts.instanceId,
    buildId: hostFacts.buildId,
    uid: snapshot.uid,
    detectedAt: now(),
    reclaimed: false,
    normalStopRequired: handle.kind === undefined,
    scratchBaseline: handle.kind === undefined
      ? (scratchBaseline ?? readdirSync(processScope.dir).filter(name => name.startsWith('host-scratch-')))
      : undefined,
    exitObserved: undefined,
  }
  assertProcessFallbackOwnership(pid, handle.scratch, record, 'PROCESS_FALLBACK registration')
  fallbackHosts.push(record)
  syncFallbackHostsReceipt()
  appendNote('process-fallback-host-registered', {
    pid,
    birth: snapshot.birth,
    clientId: handle.clientId,
    scopeId: hostFacts.scopeId,
    instanceId: hostFacts.instanceId,
  })
  return record
}

/** The one PTY Owner used ONLY by a declared terminal-owner-loss Client. */
function startProcessPtyOwner({ traceDirectory, artifactsDirectory }) {
  const child = spawn(process.execPath, [PROCESS_PTY_OWNER], {
    cwd: scene.workDir,
    env: { PATH: process.env.PATH ?? '', HOME: scene.workDir },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  const pending = new Map()
  let requestId = 0
  let stderr = ''
  const ready = Promise.withResolvers()
  const owner = {
    child,
    pid: Number.isInteger(child.pid) ? child.pid : undefined,
    birth: undefined,
    uid: undefined,
    pending,
    ready,
    spawnError: undefined,
    validationError: undefined,
    stderr: () => stderr,
    exit: undefined,
  }
  child.once('spawn', () => ready.resolve())
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { if (stderr.length < 32_000) stderr += chunk })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    if (stderr.length < 32_000) stderr += chunk
  })
  // Register the real child BEFORE any identity check or await. A spawn error
  // can arrive on the next tick; it settles every wait and never fabricates a
  // native close.
  child.once('error', error => {
    owner.spawnError = error
    ready.reject(error)
    for (const waiter of pending.values()) waiter.reject(error)
    pending.clear()
  })
  child.once('close', (code, signal) => {
    owner.exit = { code, signal }
    for (const waiter of pending.values()) {
      waiter.reject(new Error(`PTY Owner exited before ${waiter.requestId}: ${JSON.stringify(owner.exit)}`))
    }
    pending.clear()
  })
  child.on('message', message => {
    if (message?.type === 'owner-response' || message?.type === 'owner-error') {
      const waiter = pending.get(message.requestId)
      if (waiter === undefined) return
      pending.delete(message.requestId)
      if (message.type === 'owner-error' || message.ok !== true) {
        waiter.reject(new Error(`PTY Owner ${message.requestId} failed: ${String(message.message ?? 'unknown')}`))
      } else {
        waiter.resolve(message)
      }
      return
    }
    if (message?.type === 'owner-fatal') {
      for (const waiter of pending.values()) waiter.reject(new Error(`PTY Owner fatal: ${String(message.message)}`))
      pending.clear()
    }
  })
  owner.request = async (op, payload = {}, timeoutMs = 120_000) => {
    if (owner.spawnError !== undefined) throw owner.spawnError
    await ready.promise
    if (!child.connected) throw new Error(`PTY Owner ${op} cannot be requested: the IPC channel is closed`)
    const id = `pty-owner-${String(++requestId)}`
    let timer
    const result = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`PTY Owner ${op} timed out after ${String(timeoutMs)}ms`))
      }, timeoutMs)
      pending.set(id, {
        requestId: id,
        resolve: value => { clearTimeout(timer); resolve(value) },
        reject: error => { clearTimeout(timer); reject(error) },
      })
    })
    try {
      child.send({ requestId: id, op, ...payload })
    } catch (error) {
      pending.delete(id)
      clearTimeout(timer)
      throw error
    }
    return await result
  }
  if (owner.pid === undefined) {
    owner.validationError = new Error('START_PROCESS_CLIENT: the PTY Owner child has no real PID')
    return owner
  }
  try {
    const observation = readKernelProcess(owner.pid)
    if (observation.kind !== 'alive' || observation.identity.ppid !== process.pid) {
      throw new Error('START_PROCESS_CLIENT: the PTY Owner is not the live direct child')
    }
    const uid = readLinuxProcessUid(owner.pid)
    if (typeof process.getuid === 'function' && uid !== process.getuid()) {
      throw new Error('START_PROCESS_CLIENT: the PTY Owner is not owned by this user')
    }
    const snapshot = nativeProcessSnapshot(owner.pid)
    if (snapshot === null || !snapshot.command.includes(PROCESS_PTY_OWNER)) {
      throw new Error('START_PROCESS_CLIENT: the PTY Owner does not run this Scene helper entry')
    }
    owner.birth = serializeKernelIdentity(observation.identity)
    owner.uid = uid
  } catch (error) {
    owner.validationError = error
  }
  return owner
}

/** Prove the child Owner holds the real master for the Client's controlling tty. */
function assertProcessPtyOwnerMaster(handle, shellPid, reason) {
  if (process.platform !== 'linux') throw new Error(`${reason}: the PTY Owner proof is Linux-only`)
  const ownerPid = handle.owner.pid
  if (!Number.isInteger(ownerPid) || !Number.isInteger(shellPid)) throw new Error(`${reason}: missing real PTY Owner/shell PID`)
  const readLinks = pid => {
    try {
      return Object.fromEntries(readdirSync(`/proc/${String(pid)}/fd`).map(name => {
        try { return [name, readlinkSync(`/proc/${String(pid)}/fd/${name}`)] } catch { return [name, '<unreadable>'] }
      }))
    } catch (error) {
      throw new Error(`${reason}: cannot read fd table of PID ${String(pid)} (${boundedError(error)})`)
    }
  }
  const ownerLinks = readLinks(ownerPid)
  const unreadable = Object.entries(ownerLinks).filter(([, link]) => link === '<unreadable>')
  if (unreadable.length > 0) throw new Error(`${reason}: the Owner fd table has unreadable entries ${JSON.stringify(unreadable)}`)
  const ownerMasters = Object.entries(ownerLinks).filter(([, link]) => link === '/dev/ptmx')
  if (ownerMasters.length === 0) throw new Error(`${reason}: the Owner holds no /dev/ptmx master`)
  const shellLinks = readLinks(shellPid)
  const shellTty = shellLinks['0']
  if (typeof shellTty !== 'string' || !shellTty.startsWith('/dev/pts/')) {
    throw new Error(`${reason}: the Client shell has no controlling pts`)
  }
  const shellTtyMatch = /^\/dev\/pts\/(\d+)$/u.exec(shellTty)
  if (shellTtyMatch === null) throw new Error(`${reason}: the Client shell controlling tty is not a pts index`)
  const shellTtyIndex = Number(shellTtyMatch[1])
  const ttyIndex = fd => {
    try {
      const info = readFileSync(`/proc/${String(ownerPid)}/fdinfo/${String(fd)}`, 'utf8')
      const match = /^tty-index:\s*(\d+)$/mu.exec(info)
      return match === null ? undefined : Number(match[1])
    } catch (error) {
      throw new Error(`${reason}: cannot read Owner tty-index for fd ${String(fd)} (${boundedError(error)})`)
    }
  }
  const ownerMasterIndexes = ownerMasters.map(([fd]) => ttyIndex(fd))
  const matchingOwnerMasters = ownerMasterIndexes.filter(index => index === shellTtyIndex)
  if (matchingOwnerMasters.length === 0) {
    throw new Error(`${reason}: the Owner holds no /dev/ptmx master for ${shellTty}`)
  }
  if (ownerMasterIndexes.some(index => index !== shellTtyIndex)) {
    throw new Error(`${reason}: the Owner holds a /dev/ptmx master for another tty (${JSON.stringify(ownerMasterIndexes)} vs ${String(shellTtyIndex)})`)
  }
  const selfLinks = readLinks(process.pid)
  const selfMasters = Object.entries(selfLinks).filter(([, link]) => link === '/dev/ptmx')
  for (const [fd] of selfMasters) {
    try {
      const info = readFileSync(`/proc/${String(process.pid)}/fdinfo/${String(fd)}`, 'utf8')
      const match = /^tty-index:\s*(\d+)$/mu.exec(info)
      if (match !== null && Number(match[1]) === shellTtyIndex) {
        throw new Error(`${reason}: the Supervisor also holds the matching /dev/ptmx master for ${shellTty}`)
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('also holds')) throw error
      throw new Error(`${reason}: cannot audit the Supervisor ptmx fd ${String(fd)} (${boundedError(error)})`)
    }
  }
  const shellObservation = readKernelProcess(shellPid)
  if (shellObservation.kind !== 'alive' || shellObservation.identity.ppid !== ownerPid) {
    throw new Error(`${reason}: the Client shell is not the Owner's direct child`)
  }
  return { ownerPid, ownerMasters: ownerMasters.length, matchingOwnerMasters: matchingOwnerMasters.length, shellPid, shellTty, shellTtyIndex, parentMasters: 0 }
}

async function closeProcessPtyOwner(handle, reason) {
  if (handle.owner === undefined) return
  if (handle.owner.spawnError !== undefined) throw new Error(`${reason}: the PTY Owner spawn failed: ${boundedError(handle.owner.spawnError)}`)
  if (handle.owner.exit !== undefined) {
    if (handle.owner.exit.code !== 0 && handle.owner.exit.signal !== null) {
      throw new Error(`${reason}: the PTY Owner exited abnormally: ${JSON.stringify(handle.owner.exit)}`)
    }
    return
  }
  const closed = await handle.owner.request('close', {}, 30_000).catch(error => {
    handle.owner.closeError = error
    return undefined
  })
  const started = Date.now()
  while (handle.owner.exit === undefined && Date.now() - started < 10_000) await sleep(50)
  if (handle.owner.exit === undefined) {
    throw new Error(`${reason}: the PTY Owner did not exit after close${closed === undefined ? ` (${String(handle.owner.closeError?.message ?? 'close failed')})` : ''}`)
  }
  if (handle.owner.exit.code !== 0 || handle.owner.exit.signal !== null) {
    throw new Error(`${reason}: the PTY Owner close was abnormal: ${JSON.stringify(handle.owner.exit)}`)
  }
}

async function waitProcessPtyOwnerTerminal(handle, reason, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (handle.owner.exit === undefined && Date.now() < deadline) await sleep(50)
  if (handle.owner.exit === undefined) throw new Error(`${reason}: the PTY Owner did not terminate within ${String(timeoutMs)}ms`)
  if (handle.owner.exit.code !== null || handle.owner.exit.signal !== 'SIGKILL') {
    throw new Error(`${reason}: the PTY Owner terminal was not the intentional SIGKILL: ${JSON.stringify(handle.owner.exit)}`)
  }
  const remaining = () => deadline - Date.now()
  if (handle.shellIdentity !== undefined) {
    if (remaining() <= 0) throw new Error(`${reason}: the shared Owner terminal deadline expired before the shell`)
    await waitForProcessIdentityTerminal(handle.shellIdentity.identity, `${reason}: Client shell`, remaining())
  }
  for (const value of handle.businessIdentities) {
    if (remaining() <= 0) throw new Error(`${reason}: the shared Owner terminal deadline expired before the business identity`)
    await waitForProcessIdentityTerminal(value.identity, `${reason}: Client business`, remaining())
  }
  return true
}

function assertProcessClientBusinessLive(handle, business, label) {
  if (business === undefined || processIdentityState(business.identity) !== 'alive') {
    throw new Error(`${label}: the captured business Client identity is not fresh-live`)
  }
  const fresh = captureProcessClientIdentity(business.identity.pid, label, {
    expectedEntry: handle.expectedEntry,
    scratch: handle.scratch,
  })
  if (fresh.birth !== business.birth) {
    throw new Error(`${label}: the business Client birth changed before admission`)
  }
}

function assertProcessClientActiveHost(handle, label) {
  const host = activeHost
  if (host === undefined || handle.hostId !== host.hostId || host.exited
    || host.child.exitCode !== null || host.child.signalCode !== null
    || !pidAlive(host.child.pid) || !processGroupAlive(hostPgid(host)) || host.ready === undefined) {
    throw new Error(`${label}: the same active ready Host is not live`)
  }
  if (handle.readyHost !== undefined) {
    assertHostIdentityMatchesKernel(handle.readyHost, host.child.pid, `${label} ready Host`)
    if (handle.readyHost.instanceId !== host.ready?.localHost?.instanceId) {
      throw new Error(`${label}: the authenticated Host identity changed`)
    }
  }
  return host
}

function assertProcessClientSignalHost(handle, signal, label) {
  try {
    assertProcessClientActiveHost(handle, label)
    return
  } catch (error) {
    if (signal !== 'SIGTERM') throw error
    const host = hosts.find(value => value.hostId === handle.hostId)
    if (host?.finished !== true || host.terminal?.outcome !== 'business-crash'
      || !PROCESS_HOST_CRASH_SIGNALS.has(host.terminal?.signal)
      || host.ready?.localHost?.hostPid !== handle.readyHost?.hostPid) {
      throw error
    }
  }
}

function releaseProcessClientBarrier(path, label) {
  try {
    writeFileSync(path, 'release\n', { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if (error?.code === 'EEXIST') throw new Error(`${label}: the barrier was already released`)
    throw error
  }
}

async function completeProcessClientNativeTerminal(handle, expected, label) {
  const exit = await withProcessNativeOperation('client-pready-terminal', handle.clientId,
    () => waitForTerminalExit(handle.terminal, handle.label, 120_000))
  if (exit.code !== expected.code || exit.signal !== expected.signal) {
    throw new Error(`${label}: native exit ${JSON.stringify(exit)} is not ${JSON.stringify(expected)}`)
  }
  await withProcessNativeOperation('client-pready-close', handle.clientId, () => handle.terminal.closeQuiet())
  await assertProcessClientQuiesced(handle, label)
  handle.verifiedTerminal = { kind: 'native', code: exit.code, signal: exit.signal }
  handle.exited = true
  handle.exitResult = exit
  handle.closed = true
  handle.closedAt = now()
  handle.closeFailure = undefined
  syncProcessClientsReceipt({ phase: 'PROCESS_CLIENT_CLOSED' })
  return exit
}

function assertDomainAbsenceClientEntry(label) {
  if (scene.installFacts === undefined || processCandidate === undefined) {
    throw new Error(`${label}: the pre-mutation installation facts are missing`)
  }
  const expected = realpathSync(scene.installFacts.entries.client)
  const actual = realpathSync(expected)
  const stat = lstatSync(actual)
  if (actual !== expected || !stat.isFile() || stat.isSymbolicLink()
    || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    throw new Error(`${label}: the unaffected installed Client entry is not the same owned regular file`)
  }
  const rel = relative(scene.workDir, actual)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new Error(`${label}: the unaffected installed Client entry escapes the Scene`)
  }
  return { ...scene.installFacts, entries: { ...scene.installFacts.entries, client: actual } }
}

/**
 * Adopt ONE existing canonical directory through the official generated
 * `workspace.create` Remote, using the ordinary registered helper lifecycle
 * (`qualificationHelpers`) instead of a parallel peer ledger.
 */
async function handleWorkspaceCreate(message) {
  requireProcessScene('WORKSPACE_CREATE')
  assertLifecycleOpen('WORKSPACE_CREATE')
  assertNoBootstrapCliPatch('WORKSPACE_CREATE')
  if (activeHost === undefined || activeHost.exited || activeHost.child.exitCode !== null
    || activeHost.child.signalCode !== null || activeHost.ready === undefined) {
    throw new Error('WORKSPACE_CREATE: no live ready Scene Host')
  }
  const workspacePath = requireProcessSceneDirectory(message.workspacePath, 'workspacePath')
  const facts = assertProcessInstalledFacts('WORKSPACE_CREATE')
  const peerDir = join(scene.workDir, 'peers', `workspace-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`)
  const home = join(peerDir, 'home')
  const scratch = join(peerDir, 'scratch')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(scratch, { recursive: true, mode: 0o700 })
  const child = spawn(process.execPath, [facts.entries.client], {
    cwd: scene.workDir,
    env: {
      ...scene.installation.base.env,
      HOME: home,
      DSH_PI_TUI_ENTRY_RECORDS: '1',
      SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
      SPLIT_PROCESS_PROFILE: 'pi-tui',
      SPLIT_PROCESS_CLIENT_MODE: 'peer',
      SPLIT_PROCESS_SCRATCH: scratch,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  })
  const entryId = `workspace-peer-${String(++qualificationHelperSequence)}-${String(child.pid)}-${String(Date.now())}`
  const handle = registerHelperHandle({ entryId, kind: 'workspace-peer', label: 'WORKSPACE_CREATE Peer', child, dir: peerDir })
  const closePeer = async reason => {
    // The registered close event is the only close authority, including for a
    // Peer that already exited. Exit codes never substitute for that event.
    let writeFailure
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.stdin.write(`${JSON.stringify({ op: 'shutdown' })}\n`)
      } catch (error) {
        writeFailure = error instanceof Error ? error.message : String(error)
      }
    }
    const exit = await waitForEntryClose(handle, `${reason} close`, 30_000)
    if (writeFailure !== undefined) {
      throw new Error(`${reason}: the Peer shutdown request failed (${writeFailure})`)
    }
    if (exit.code !== 0 || exit.signal !== null) {
      throw new Error(`${reason}: the Peer did not close cleanly (${JSON.stringify(exit)})`)
    }
    await assertHostGroupGone(handle, reason)
    handle.finished = true
    handle.terminal = { outcome: 'workspace-peer-closed', exit }
    syncQualificationHelpersReceipt()
    return exit
  }
  try {
    const ready = await waitForEntryRecord(handle, { m4a0: 'ready' }, 'the Peer ready', 180_000)
    if (typeof ready.hostPid !== 'number' || ready.hostPid !== activeHost.child.pid) {
      throw new Error('WORKSPACE_CREATE: the Peer attached to another Host')
    }
    const requestId = `workspace-create-${randomUUID()}`
    child.stdin.write(`${JSON.stringify({
      op: 'qualification-workspace-create',
      requestId,
      workspacePath,
    })}\n`)
    const record = await waitForEntryRecord(handle,
      { op: 'workspace-create', requestId }, 'the official workspace.create result', 120_000)
    if (record.ok !== true) {
      throw new Error(`WORKSPACE_CREATE: the official workspace.create failed: ${JSON.stringify(record.errorCode ?? null)}`)
    }
    if (typeof record.workspaceId !== 'string' || record.workspaceId === '') {
      throw new Error('WORKSPACE_CREATE: the official workspace.create returned no workspace id')
    }
    const exit = await closePeer('WORKSPACE_CREATE')
    return {
      ok: true,
      created: record.created === true,
      workspaceId: record.workspaceId,
      peerPid: child.pid,
      peerEntryId: entryId,
      peerExit: exit,
      workspacePath,
    }
  } catch (error) {
    let cleanupError
    try {
      await terminateOwnedEntry(handle, 'WORKSPACE_CREATE failure')
    } catch (failure) {
      cleanupError = failure
    }
    if (cleanupError !== undefined) {
      throw new AggregateError([error, cleanupError], 'WORKSPACE_CREATE failed and its Peer cleanup also failed')
    }
    throw error
  }
}

async function handleStartProcessClient(message) {
  assertNoIndependentDaemonMode('START_PROCESS_CLIENT')
  requireProcessScene('START_PROCESS_CLIENT')
  assertLifecycleOpen('START_PROCESS_CLIENT')
  assertNoBootstrapCliPatch('START_PROCESS_CLIENT')
  const label = message.label
  if (typeof label !== 'string' || label === '') {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT requires a non-empty label')
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u.test(label)) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT label must be a path-safe lowercase component')
  }
  if (processClients.some(client => client.label === label)) {
    throw new Error(`START_PROCESS_CLIENT: the Client label ${label} is already registered in this Scene`)
  }
  const cwd = requireProcessSceneDirectory(message.cwd, 'cwd')
  const home = requireProcessSceneDirectory(message.home, 'home')
  const cols = requireProcessDimension(message.cols, 'cols', 140, 400)
  const rows = requireProcessDimension(message.rows, 'rows', 40, 200)
  if (message.sessionId !== undefined && (typeof message.sessionId !== 'string' || message.sessionId === '')) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT sessionId must be non-empty when set')
  }
  const hmr = message.hmr
  const dropPromptAck = message.dropPromptAck === true
  const settingsFault = message.settingsFault
  const terminalMode = message.terminal ?? 'normal'
  const startupStop = message.startupStop
  const expectedFailure = message.expectedFailure
  const privateRpcProof = message.privateRpcProof === true
  const readAuthorityProof = message.readAuthorityProof === true
  const holdSerialize = message.holdSerialize === true
  const invalidWorkspacePath = message.invalidWorkspacePath === true
  const recoverFromHostId = message.recoverFromHostId
  const attachRecoveredHostId = message.attachRecoveredHostId
  const extensionFixture = message.extensionFixture
  if (extensionFixture !== undefined
    && extensionFixture !== 'config-probe' && extensionFixture !== 'loader'
    && extensionFixture !== 'import-fault' && extensionFixture !== 'apply-fault') {
    throw codedInputError('INPUT_EXTENSION_FIXTURE_KIND',
      `START_PROCESS_CLIENT: unknown extension fixture ${JSON.stringify(extensionFixture)}`)
  }
  if (extensionFixture !== undefined) {
    if (processExtensionFixtures === undefined) {
      throw new Error('START_PROCESS_CLIENT: this Scene installed no Client-extension fixture set')
    }
    if (extensionFixture !== 'config-probe' && processExtensionFixtures.mode !== 'loader') {
      throw new Error(`START_PROCESS_CLIENT: ${extensionFixture} requires the loader fixture set`)
    }
    const loaderHmr = extensionFixture === 'loader' && hmr === 'replace'
    if ((hmr !== undefined && !loaderHmr) || dropPromptAck || terminalMode !== 'normal'
      || startupStop !== undefined || expectedFailure !== undefined || privateRpcProof
      || readAuthorityProof || holdSerialize || invalidWorkspacePath
      || recoverFromHostId !== undefined || attachRecoveredHostId !== undefined) {
      throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT extensionFixture requires the ordinary mounted terminal path (loader may opt into replace HMR)')
    }
  }
  if (settingsFault !== undefined && !PROCESS_CLIENT_SETTINGS_FAULTS.has(settingsFault)) {
    throw new Error(`INPUT_UNQUALIFIED: START_PROCESS_CLIENT unknown settingsFault ${JSON.stringify(settingsFault)}`)
  }
  if (settingsFault !== undefined
    && (hmr !== undefined || dropPromptAck || terminalMode !== 'normal'
      || startupStop !== undefined || expectedFailure !== undefined
      || privateRpcProof || readAuthorityProof || holdSerialize || invalidWorkspacePath
      || recoverFromHostId !== undefined || attachRecoveredHostId !== undefined)) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT settingsFault requires the ordinary mounted terminal path')
  }
  if (startupStop !== undefined && !PROCESS_STARTUP_STOP_STAGES.has(startupStop)) {
    throw new Error(`INPUT_UNQUALIFIED: START_PROCESS_CLIENT unknown startup-stop stage ${JSON.stringify(startupStop)}`)
  }
  if (expectedFailure !== undefined && expectedFailure !== 'client-domain-module-absent') {
    throw new Error(`INPUT_UNQUALIFIED: START_PROCESS_CLIENT unknown expected failure ${JSON.stringify(expectedFailure)}`)
  }
  for (const [name, value] of [['privateRpcProof', privateRpcProof], ['holdSerialize', holdSerialize], ['invalidWorkspacePath', invalidWorkspacePath]]) {
    if (message[name] !== undefined && message[name] !== true) {
      throw new Error(`INPUT_UNQUALIFIED: START_PROCESS_CLIENT ${name} may only be true when set`)
    }
  }
  if (startupStop !== undefined && expectedFailure !== undefined) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT cannot combine startupStop and expectedFailure')
  }
  if ((startupStop !== undefined || expectedFailure !== undefined)
    && (hmr !== undefined || dropPromptAck || terminalMode !== 'normal' || recoverFromHostId !== undefined || attachRecoveredHostId !== undefined)) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT pre-ready failure/stop excludes HMR, ACK drop, terminal modes and recovery')
  }
  if (message.readAuthorityProof !== undefined && message.readAuthorityProof !== true) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT readAuthorityProof may only be true when set')
  }
  if ((startupStop !== undefined || expectedFailure !== undefined)
    && (privateRpcProof || readAuthorityProof || holdSerialize || invalidWorkspacePath)) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT pre-ready failure/stop excludes serializer and read probes')
  }
  if (holdSerialize && invalidWorkspacePath) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT cannot hold serialization and probe an invalid Workspace at once')
  }
  if (hmr !== undefined && !PROCESS_CLIENT_HMR_MODES.has(hmr)) {
    throw new Error(`INPUT_UNQUALIFIED: START_PROCESS_CLIENT unknown hmr mode ${JSON.stringify(hmr)}`)
  }
  if (message.dropPromptAck !== undefined && message.dropPromptAck !== true) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT dropPromptAck may only be true when set')
  }
  if (!PROCESS_CLIENT_TERMINAL_MODES.has(terminalMode)) {
    throw new Error(`INPUT_UNQUALIFIED: START_PROCESS_CLIENT unknown terminal mode ${JSON.stringify(terminalMode)}`)
  }
  if (hmr !== undefined && dropPromptAck) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT cannot combine HMR and a dropped prompt ACK')
  }
  if (terminalMode === 'hmr-failure' && hmr !== 'mount-failure') {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT hmr-failure terminal requires the mount-failure mode')
  }
  if (terminalMode === 'sigint' && (hmr !== undefined || dropPromptAck)) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT SIGINT terminal excludes HMR and ACK-drop modes')
  }
  if (terminalMode === 'terminal-owner-loss' && process.platform !== 'linux') {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT terminal-owner-loss is implemented on Linux only')
  }
  if (terminalMode === 'terminal-owner-loss' && (hmr !== undefined || dropPromptAck)) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT terminal-owner-loss excludes HMR and ACK-drop modes')
  }
  if (terminalMode === 'business-kill'
    && (hmr !== undefined || dropPromptAck || startupStop !== undefined || expectedFailure !== undefined
      || privateRpcProof || readAuthorityProof || holdSerialize || invalidWorkspacePath)) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT business-kill excludes every other fault/probe mode')
  }
  if ((terminalMode === 'business-hangup' || terminalMode === 'host-replacement-refusal'
    || terminalMode === 'host-stop-disconnect')
    && (hmr !== undefined || dropPromptAck || startupStop !== undefined || expectedFailure !== undefined
      || privateRpcProof || readAuthorityProof || holdSerialize || invalidWorkspacePath)) {
    throw new Error(`INPUT_UNQUALIFIED: START_PROCESS_CLIENT ${terminalMode} excludes every other fault/probe mode`)
  }
  if ((privateRpcProof || readAuthorityProof || holdSerialize || invalidWorkspacePath)
    && (hmr !== undefined || dropPromptAck || terminalMode !== 'normal'
      || startupStop !== undefined || expectedFailure !== undefined)) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT private/read/serializer/Workspace probes require the ordinary ready terminal path')
  }
  if ((privateRpcProof ? 1 : 0) + (readAuthorityProof ? 1 : 0) + (holdSerialize ? 1 : 0) > 1) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT private RPC, read authority and serializer probes are mutually exclusive')
  }
  if (readAuthorityProof && invalidWorkspacePath) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT read authority excludes invalid Workspace probes')
  }
  if (readAuthorityProof && (recoverFromHostId !== undefined || attachRecoveredHostId !== undefined)) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT read authority excludes recovery and attach')
  }
  if (hmr === 'hold' && terminalMode !== 'normal') {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT HMR hold requires the normal terminal contract')
  }
  if (hmr === 'replace' && terminalMode !== 'normal') {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT HMR replacement requires the normal terminal contract')
  }
  if (hmr === 'mount-failure' && terminalMode !== 'normal' && terminalMode !== 'hmr-failure') {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT mount failure only permits normal or hmr-failure terminal')
  }
  const fallbackProbe = process.env.SPLIT_VITEST_PROCESS_PROBE_POINT === 'fallback-host-ready'
  const recovery = recoverFromHostId !== undefined
  const attach = attachRecoveredHostId !== undefined
  if (recovery && attach) throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT cannot recover and attach at once')
  if (recovery || attach) {
    if (hmr !== undefined || dropPromptAck || terminalMode !== 'normal'
      || privateRpcProof || holdSerialize || invalidWorkspacePath) {
      throw new Error('INPUT_UNQUALIFIED: a recovered-Host Client requires the ordinary terminal contract')
    }
    if (recovery && (typeof recoverFromHostId !== 'string' || recoverFromHostId === '')) {
      throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT recoverFromHostId must be a non-empty hostId')
    }
    if (attach && (typeof attachRecoveredHostId !== 'string' || attachRecoveredHostId === '')) {
      throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT attachRecoveredHostId must name the discovery Client')
    }
    if (recovery && message.sessionId !== undefined) {
      throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT recoverFromHostId starts a sessionless Client')
    }
    if (attach && (typeof message.sessionId !== 'string' || message.sessionId === '')) {
      throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT attachRecoveredHostId requires the recovered Session id')
    }
    if (activeHost !== undefined) {
      throw new Error('START_PROCESS_CLIENT: a recovered-Host Client must start without an active Scene Host')
    }
    if (processClients.some(client => !client.closed || client.verifiedTerminal === undefined)) {
      throw new Error('START_PROCESS_CLIENT: every older Client must be verified terminal before recovery')
    }
    await auditProcessClientLedger('START_PROCESS_CLIENT recovery admission')
    if (recovery && fallbackHosts.some(record => record.reclaimed !== true)) {
      throw new Error('START_PROCESS_CLIENT: an earlier discovered Host is still attached')
    }
  }
  let recoveryHost
  let recoveredRecord
  if (recovery) {
    recoveryHost = hosts.find(handle => handle.hostId === recoverFromHostId && handle.crashSignal !== undefined)
    if (recoveryHost === undefined) {
      throw new Error('START_PROCESS_CLIENT: recoverFromHostId does not name a declared-crash Host')
    }
    if (recoveryHost.finished !== true || recoveryHost.terminal?.outcome !== 'business-crash') {
      throw new Error('START_PROCESS_CLIENT: the predecessor Host has no verified business-crash terminal')
    }
    await assertHostGroupGone(recoveryHost, 'START_PROCESS_CLIENT recovery predecessor')
    await assertSceneHostSeatFree('START_PROCESS_CLIENT recovery predecessor')
  }
  if (attach) {
    const discoveryClient = processClients.find(client => client.clientId === attachRecoveredHostId)
    if (discoveryClient === undefined || !discoveryClient.closed) {
      throw new Error('START_PROCESS_CLIENT: attachRecoveredHostId must name a closed discovery Client')
    }
    recoveredRecord = fallbackHosts.find(record => record.clientId === attachRecoveredHostId)
    if (recoveredRecord === undefined || recoveredRecord.reclaimed === true) {
      throw new Error('START_PROCESS_CLIENT: the discovery Client registered no live recovered Host')
    }
    assertProcessFallbackOwnership(recoveredRecord.pid, recoveredRecord.scratch, recoveredRecord,
      'START_PROCESS_CLIENT attach recovered Host')
  }
  let host = activeHost
  if (fallbackProbe) {
    if (host !== undefined || hosts.length > 0) {
      throw new Error('START_PROCESS_CLIENT: the fallback-host-ready probe must run without an explicit Host')
    }
  } else if (recovery || attach) {
    host = undefined
  } else {
    if (host === undefined) throw new Error('START_PROCESS_CLIENT: no ready Host exists in this Scene')
    if (host.exited || host.child.exitCode !== null || host.child.signalCode !== null
      || !pidAlive(host.child.pid) || !processGroupAlive(hostPgid(host))) {
      throw new Error('START_PROCESS_CLIENT: the Scene Host is not alive')
    }
    if (host.ready === undefined) throw new Error('START_PROCESS_CLIENT: the Scene Host is not ready')
    if (host.ready.localHost?.scopeId !== processScope?.scopeId) {
      throw new Error('START_PROCESS_CLIENT: the ready Host is not this Scene scope')
    }
    if (terminalMode === 'host-replacement-refusal' && host.crashSignal !== 'SIGKILL') {
      throw new Error('START_PROCESS_CLIENT: host-replacement-refusal requires a declared SIGKILL predecessor')
    }
    if (settingsFault === 'model-default-ack-loss' && (host.scenario !== 'model-defaults' || message.sessionId !== undefined)) {
      throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT model-default-ack-loss requires a sessionless Client on the model-defaults Host')
    }
    if (settingsFault === 'preset-roster-read' && (host.scenario !== undefined || message.sessionId !== undefined)) {
      throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT preset-roster-read requires a sessionless Client on an ordinary Host')
    }
    if (settingsFault === 'backend-stale-event'
      && (host.daemonUiControl !== true || host.scenario !== undefined || message.sessionId !== undefined)) {
      throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT backend-stale-event requires a sessionless Client on the daemonUiControl ordinary Host')
    }
    if (terminalMode === 'host-stop-disconnect'
      && (host.daemonUiControl !== true || host.scenario !== undefined || message.sessionId !== undefined)) {
      throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT host-stop-disconnect requires a sessionless Client on the daemonUiControl ordinary Host')
    }
  }
  if (settingsFault !== undefined && (fallbackProbe || recovery || attach)) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT settingsFault requires an active Scene Host')
  }
  if (message.herdr !== undefined && message.herdr !== true) {
    throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT herdr may only be true when set')
  }
  if (message.herdr === true) {
    if (fallbackProbe || recovery || attach) {
      throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT herdr requires an active Scene Host')
    }
    if (hmr !== undefined || dropPromptAck || settingsFault !== undefined || startupStop !== undefined
      || expectedFailure !== undefined || privateRpcProof || readAuthorityProof || holdSerialize
      || invalidWorkspacePath) {
      throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT herdr requires the ordinary ready terminal path')
    }
    if (terminalMode !== 'normal' && terminalMode !== 'business-kill' && terminalMode !== 'host-replacement-refusal') {
      throw new Error('INPUT_UNQUALIFIED: START_PROCESS_CLIENT herdr does not support this terminal mode')
    }
    if (host === undefined || host.herdr === undefined) {
      throw new Error('START_PROCESS_CLIENT: the Herdr fixture requires a Herdr-enabled ready Host')
    }
    if (host.scenario !== 'long-turn' && host.scenario !== 'question') {
      throw new Error('INPUT_UNQUALIFIED: the Herdr fixture requires the long-turn or question Host')
    }
  }
  const domainAbsence = expectedFailure === 'client-domain-module-absent'
  if (domainAbsence && processInstallationMutation?.fault !== expectedFailure) {
    throw codedInputError('INPUT_INSTALLATION_FAULT',
      'START_PROCESS_CLIENT: client-domain-module-absent requires its registered installation fault')
  }
  if (!domainAbsence && processInstallationMutation !== undefined) {
    throw codedInputError('INPUT_INSTALLATION_MUTATED',
      `START_PROCESS_CLIENT: ${String(processInstallationMutation.fault)} does not admit this Client start`)
  }
  const facts = domainAbsence
    ? assertDomainAbsenceClientEntry('START_PROCESS_CLIENT client-domain-module-absent')
    : assertProcessInstalledFacts('START_PROCESS_CLIENT')
  const fallbackScratchBaseline = [...processFallbackScratchBaseline]
  const sequence = ++processClientSequence
  const clientDir = join(scene.workDir, 'process-clients', `${label}-${String(sequence)}`)
  mkdirSync(clientDir, { recursive: true, mode: 0o700 })
  const scratch = join(clientDir, 'scratch')
  mkdirSync(scratch, { recursive: true, mode: 0o700 })
  const recordFile = join(clientDir, 'records.jsonl')
  writeFileSync(recordFile, '', { mode: 0o600, flag: 'wx' })
  const clientId = `split-process-client-${String(sequence)}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
  const holdBarrier = hmr === 'hold' ? join(clientDir, 'hmr-hold.barrier') : undefined
  const startupBarrier = startupStop === undefined ? undefined : join(clientDir, `startup-${startupStop}.barrier`)
  const serializeBarrierPath = holdSerialize ? join(clientDir, 'serialize-hold.barrier') : undefined
  const workspaceIntentPath = invalidWorkspacePath ? join(clientDir, 'invalid-workspace') : undefined
  const readAuthorityRequestPath = readAuthorityProof ? join(clientDir, 'read-authority-request.json') : undefined
  let herdr
  if (message.herdr === true) {
    const herdrDir = join(clientDir, 'herdr')
    mkdirSync(herdrDir, { recursive: true, mode: 0o700 })
    herdr = prepareHerdrCliFixture(herdrDir, `client-${label}-${String(sequence)}`)
  }
  // A migrated `skills-catalog` Host's ordinary Clients get their OWN private
  // diagnostics sink: the `catalog applied` line is a same-Client sync fact.
  const catalogLogPath = host?.scenario === 'skills-catalog' ? join(clientDir, 'catalog.log') : undefined
  const presetRosterFaultDir = settingsFault === 'preset-roster-read' ? join(scratch, 'preset-roster-fault') : undefined
  if (presetRosterFaultDir !== undefined) {
    mkdirSync(presetRosterFaultDir, { recursive: true, mode: 0o700 })
  }
  const presetRosterFailMarkerPath = presetRosterFaultDir === undefined ? undefined : join(presetRosterFaultDir, 'fail')
  const readAuthorityKind = readAuthorityProof
    ? (PROCESS_HISTORY_SCENARIOS.has(host?.scenario) ? 'history-search-proof' : 'read-authority-proof')
    : undefined
  const clientShellCompletionLocality = (
    (host?.shellCompletionLocality === true && message.sessionId === undefined)
    || host?.scenario === 'shell-execution'
  )
    && startupStop === undefined
    && expectedFailure === undefined
    && terminalMode === 'normal'
    && hmr === undefined
    && !dropPromptAck
    && settingsFault === undefined
    && !recovery
    && !attach
    && !fallbackProbe
  let clientCompletionBin
  if (clientShellCompletionLocality) {
    clientCompletionBin = join(clientDir, 'completion-bin')
    mkdirSync(clientCompletionBin, { recursive: true, mode: 0o700 })
    writeFileSync(
      join(clientCompletionBin, 'workspace-command-client'),
      '#!/bin/sh\nprintf "client-fixture-command\\n"\n',
      { mode: 0o700, flag: 'wx' },
    )
  }
  for (const barrier of [holdBarrier, startupBarrier, serializeBarrierPath, workspaceIntentPath, presetRosterFailMarkerPath]) {
    if (barrier !== undefined && existsSync(barrier)) {
      throw new Error(`START_PROCESS_CLIENT: the Supervisor-allocated barrier already exists: ${barrier}`)
    }
  }
  // The reservation is durable BEFORE any native handle exists, so a Worker
  // death in any startup window remains owned by this process. The native
  // terminal/owner is attached only after the row is visible in the receipt.
  const handle = {
    clientId,
    label,
    sessionId: null,
    terminal: undefined,
    owner: undefined,
    recordFile,
    scratch,
    clientDir,
    cwd,
    home,
    hostId: recoveryHost?.hostId ?? recoveredRecord?.clientId ?? host?.hostId ?? null,
    generation: recoveryHost?.generation ?? host?.generation ?? null,
    expectedEntry: facts.entries.client,
    expectedBuildId: facts.buildId,
    hmr,
    dropPromptAck,
    settingsFault,
    presetRosterFailMarkerPath,
    terminalMode,
    startupStop,
    startupBarrier,
    expectedFailure,
    privateRpcProof,
    readAuthorityProof,
    readAuthorityKind,
    readAuthorityRequestPath,
    readAuthorityNonce: undefined,
    readAuthorityOp: undefined,
    holdSerialize,
    serializeBarrierPath,
    invalidWorkspacePath,
    workspaceIntentPath,
    businessKillSent: false,
    businessHangupSent: false,
    replacementRefusalFacts: undefined,
    exitHint: undefined,
    holdBarrier,
    herdr,
    catalogLogPath,
    recoverFromHostId,
    attachRecoveredHostId,
    recoveryHost,
    recoveredRecord,
    ownerLossTerminal: undefined,
    verifiedTerminal: undefined,
    signalIntents: [],
    shellPid: null,
    shellIdentity: undefined,
    businessPids: [],
    businessIdentities: [],
    readyHost: undefined,
    reservedAt: now(),
    openedAt: undefined,
    readyAt: undefined,
    exited: false,
    exitResult: undefined,
    closedAt: undefined,
    closed: false,
  }
  processClients.push(handle)
  handle.settlement = Promise.withResolvers()
  let splitTerminal
  try {
    if (terminalMode === 'terminal-owner-loss') {
      handle.owner = startProcessPtyOwner({
        traceDirectory: join(scene.workDir, 'trace'),
        artifactsDirectory: join(scene.workDir, 'artifacts'),
      })
      if (handle.owner.validationError !== undefined) throw handle.owner.validationError
      if (handle.owner.birth === undefined) throw new Error(`${label}: the PTY Owner produced no readable kernel identity`)
      const created = await withProcessNativeOperation('client-owner-create', clientId, () => handle.owner.request('create', {
        prefix: 'split-process-owner',
        traceDirectory: join(scene.workDir, 'trace'),
        artifactsDirectory: join(scene.workDir, 'artifacts'),
      }))
      handle.sessionId = String(created.sessionId)
    } else {
      splitTerminal = createSplitTerminal({
        prefix: 'split-process',
        traceDirectory: join(scene.workDir, 'trace'),
        artifactsDirectory: join(scene.workDir, 'artifacts'),
      })
      handle.terminal = splitTerminal.terminal
      handle.sessionId = splitTerminal.sessionId
    }
  } catch (error) {
    handle.exited = true
    handle.exitResult = { code: null, signal: null }
    handle.closeFailure = error
    syncProcessClientsReceipt()
    const cleanupError = await closeProcessPtyOwner(handle, 'START_PROCESS_CLIENT PTY Owner create failure')
      .then(() => undefined)
      .catch(failure => failure)
    handle.settlement.resolve()
    if (cleanupError !== undefined) {
      throw new AggregateError([error, cleanupError], `${label}: the PTY Owner create failed and its cleanup also failed`)
    }
    throw error
  }
  syncProcessClientsReceipt()
  try {
  appendNote('process-client-reserved', {
    clientId,
    label,
    sessionId: handle.sessionId,
    hostId: handle.hostId,
    generation: handle.generation,
    cwd,
    home,
    scratch,
    recordFile,
    expectedEntry: handle.expectedEntry,
    expectedBuildId: handle.expectedBuildId,
  })
  syncProcessClientsReceipt({ phase: 'PROCESS_CLIENT_RESERVED' })
  await processProbeHold('client-reserved-before-spawn', {
    clientId,
    label,
    sessionId: handle.sessionId,
    hostId: handle.hostId,
    hostPid: host?.child.pid ?? null,
    hostBirth: host?.starttime ?? null,
    scopeId: processScope?.scopeId,
    workerPid: receipt.worker?.pid,
    workerPpid: receipt.worker?.ppid,
  })
  // No await may interleave between this gate and the ONE native spawn.
  assertLifecycleOpen('START_PROCESS_CLIENT before spawn')
  const env = {
    ...scene.installation.base.env,
    HOME: home,
    DSH_PI_TUI_ENTRY_RECORDS: '1',
    SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
    SPLIT_PROCESS_PROFILE: 'pi-tui',
    SPLIT_PROCESS_CLIENT_MODE: 'surface',
    SPLIT_PROCESS_SCRATCH: scratch,
    SPLIT_PROCESS_CLIENT_RECORD_FILE: recordFile,
    ...(message.sessionId === undefined ? {} : { SPLIT_PROCESS_CLIENT_SESSION: message.sessionId }),
    ...(hmr === 'replace' || hmr === 'mount-failure' || hmr === 'hold'
      ? { SPLIT_PROCESS_CLIENT_HMR_PROBE: '1' }
      : {}),
    ...(hmr === 'mount-failure' ? { SPLIT_PROCESS_CLIENT_HMR_FAIL: '1' } : {}),
    ...(hmr === 'hold' ? { SPLIT_PROCESS_CLIENT_HMR_HOLD: `surface@${String(holdBarrier)}` } : {}),
    ...(dropPromptAck ? { SPLIT_PROCESS_CLIENT_DROP_PROMPT_ACK: '1' } : {}),
    ...(settingsFault === 'model-default-ack-loss' ? { SPLIT_PROCESS_CLIENT_DROP_MODEL_ACK: '1' } : {}),
    ...(settingsFault === 'backend-stale-event' ? { SPLIT_PROCESS_CLIENT_SUPPRESS_SETTINGS_EVENT: '1' } : {}),
    ...(presetRosterFaultDir === undefined ? {} : { SPLIT_PROCESS_CLIENT_FAIL_PRESET_ROSTER: presetRosterFaultDir }),
    ...(startupStop === 'domain' || startupStop === 'surface'
      ? { SPLIT_PROCESS_CLIENT_HOLD_ASSEMBLY: `${startupStop}@${String(startupBarrier)}` }
      : {}),
    ...(startupStop === 'loader-gate' ? { SPLIT_PROCESS_CLIENT_HOLD_STARTUP_GATE: startupBarrier } : {}),
    ...(startupStop === 'before-start' ? { SPLIT_PROCESS_CLIENT_HOLD_BEFORE_START: startupBarrier } : {}),
    ...(privateRpcProof ? { SPLIT_PROCESS_CLIENT_PRIVATE_RPC_PROOF: '1' } : {}),
    ...(readAuthorityProof && readAuthorityKind === 'history-search-proof'
      ? { SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: readAuthorityRequestPath }
      : readAuthorityProof
        ? { SPLIT_PROCESS_CLIENT_READ_AUTHORITY_PROOF: readAuthorityRequestPath }
        : {}),
    ...(holdSerialize ? { SPLIT_PROCESS_CLIENT_HOLD_SERIALIZE: serializeBarrierPath } : {}),
    ...(invalidWorkspacePath ? { SPLIT_PROCESS_CLIENT_WORKSPACE_INTENT_PATH: workspaceIntentPath } : {}),
    ...(extensionFixture === undefined
      ? {}
      : { R8_EXTENSION_CONFIG_SENTINEL: processExtensionFixtures.sentinelPath }),
    ...(extensionFixture === 'config-probe'
      ? {
          SPLIT_PROCESS_CLIENT_EXTENSION_CONFIG_PROBE: '1',
          SPLIT_PROCESS_CLIENT_EXTENSION_CONFIG_PACKAGES: JSON.stringify({
            a: processExtensionFixtures.packages.a.name,
            b: processExtensionFixtures.packages.b.name,
            negative: `${processExtensionFixtures.packages.a.name}-renamed`,
          }),
        }
      : {}),
    ...(extensionFixture === 'import-fault' || extensionFixture === 'apply-fault'
      ? { R8_EXTENSION_CLIENT_FAULT: extensionFixture === 'import-fault' ? 'a-import' : 'a-apply' }
      : {}),
    ...(clientCompletionBin === undefined
      ? {}
      : {
          PATH: `${clientCompletionBin}:${scene.installation.base.env.PATH ?? process.env.PATH ?? '/usr/bin:/bin'}`,
          WORKSPACE_COMPLETION_CLIENT: 'client-fixture',
        }),
    ...(herdr === undefined ? {} : herdr.env),
    ...(catalogLogPath === undefined ? {} : { DSH_PI_TUI_LOG: catalogLogPath, DSH_PI_TUI_LOG_LEVEL: 'info' }),
  }
  if (clientCompletionBin !== undefined) delete env.WORKSPACE_COMPLETION_HOST
  if (settingsFault !== 'model-default-ack-loss') delete env.SPLIT_PROCESS_CLIENT_DROP_MODEL_ACK
  if (settingsFault !== 'backend-stale-event') delete env.SPLIT_PROCESS_CLIENT_SUPPRESS_SETTINGS_EVENT
  if (presetRosterFaultDir === undefined) delete env.SPLIT_PROCESS_CLIENT_FAIL_PRESET_ROSTER
  let opened
  try {
    if (handle.owner !== undefined) {
      const ownerRun = await withProcessNativeOperation('client-owner-run', clientId, () => handle.owner.request('run', {
        entry: facts.entries.client,
        cwd,
        cols,
        rows,
        env,
      }, 180_000))
      opened = { session: ownerRun.sessionId, shell_pid: ownerRun.shellPid }
    } else {
      opened = await withProcessNativeOperation('client-run', clientId, () => handle.terminal.run(
        terminalMode === 'business-kill' || terminalMode === 'business-hangup' ? '/bin/sh' : process.execPath,
        terminalMode === 'business-kill' || terminalMode === 'business-hangup'
          ? ['-c', '"$@"; status=$?; exit "$status"', `split-process-${terminalMode}`, process.execPath, facts.entries.client]
          : [facts.entries.client],
        { cwd, cols, rows, waitReady: false, env },
      ))
    }
  } catch (error) {
    // The native run may have failed before returning. Its handle is still
    // owned here; close it and prove the terminal state before rethrowing.
    let cleanupError
    try {
      if (handle.owner !== undefined) {
        await closeProcessPtyOwner(handle, 'START_PROCESS_CLIENT owner run failure')
      } else {
        await withProcessNativeOperation('client-run-reclaim', clientId, () => handle.terminal.closeQuiet())
      }
      await assertProcessClientQuiesced(handle, 'START_PROCESS_CLIENT run failure')
    } catch (failure) {
      cleanupError = failure
    }
    handle.exited = true
    handle.exitResult = handle.exitResult ?? { code: null, signal: null }
    if (cleanupError === undefined) {
      handle.closed = true
      handle.closedAt = now()
    } else {
      handle.closeFailure = cleanupError
    }
    syncProcessClientsReceipt()
    if (cleanupError !== undefined) {
      throw new AggregateError([error, cleanupError], `${label}: the native run failed and its Client cleanup also failed`)
    }
    throw error
  }
  if (opened.session !== handle.sessionId) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the native session identity changed at run()`)
  }
  // The returned native identity is registered BEFORE the cancellation branch:
  // a lifecycle that closed while the native run was in flight still reclaims
  // exactly the shell the run returned.
  handle.openedAt = now()
  handle.shellPid = Number.isInteger(opened.shell_pid) ? opened.shell_pid : null
  handle.shellIdentity = captureShellIdentity(handle.shellPid, `${label} shell`)
  if (handle.owner !== undefined) {
    handle.ptyOwnerFacts = assertProcessPtyOwnerMaster(handle, handle.shellPid, `${label} PTY Owner`)
  }
  syncProcessClientsReceipt({ phase: 'PROCESS_CLIENT_OPENED' })
  if (lifecycleClosed || disconnected) {
    await reclaimProcessClient(handle, 'START_PROCESS_CLIENT after a closed lifecycle')
    throw new Error('START_PROCESS_CLIENT: the Supervisor lifecycle closed while the native run was in flight')
  }
  // The real shell/session identity is already registered and durable here;
  // the Worker still has no ACK.
  await processProbeHold('client-opened-before-ack', {
    clientId,
    label,
    sessionId: handle.sessionId,
    shellPid: handle.shellPid,
    shellBirth: handle.shellIdentity.birth,
    hostId: handle.hostId,
    hostPid: host?.child.pid ?? null,
    workerPid: receipt.worker?.pid,
    workerPpid: receipt.worker?.ppid,
  })
  const started = await waitForProcessClientRecord(
    handle,
    record => record.m4a0 === 'client-started',
    `${label} official client-started record`,
    120_000,
  )
  if (lifecycleClosed || disconnected) {
    await reclaimProcessClient(handle, 'START_PROCESS_CLIENT after a closed lifecycle')
    throw new Error('START_PROCESS_CLIENT: the Supervisor lifecycle closed before the Client was authenticated')
  }
  const business = captureProcessClientIdentity(started.pid, `${label} client-started`, {
    expectedEntry: facts.entries.client,
    scratch,
  })
  handle.businessPids = [started.pid]
  handle.businessIdentities = [business]
  syncProcessClientsReceipt()
  if (startupStop !== undefined) {
    const host = assertProcessClientActiveHost(handle, `${label} startup-stop ${startupStop}`)
    const match = startupStop === 'domain' || startupStop === 'surface'
      ? record => record?.m4b2s === 'qualification' && record.op === 'assembly-hold'
        && record.stage === startupStop && record.barrier === startupBarrier
      : startupStop === 'loader-gate'
        ? record => record?.m4b2s === 'qualification' && record.op === 'startup-gate-hold'
          && record.stage === 'loader-gate' && record.barrier === startupBarrier
        : record => record?.m4a0 === 'qualification' && record.op === 'before-start-hold'
          && record.pid === started.pid
    const held = await waitForProcessClientRecord(handle, match, `${label} ${startupStop} hold`, 120_000)
    if ((startupStop === 'domain' || startupStop === 'surface' || startupStop === 'loader-gate')
      && held.barrier !== startupBarrier) {
      throw new Error(`${label}: the hold record names another barrier`)
    }
    assertProcessClientBusinessLive(handle, business, `${label} startup-stop ${startupStop}`)
    assertProcessClientActiveHost(handle, `${label} startup-stop ${startupStop}`)
    if (processNativeOperations.size > 0) throw new Error(`${label}: a native operation is in flight before startup-stop`)
    process.kill(started.pid, 'SIGTERM')
    handle.signalIntents.push('SIGTERM')
    appendNote('process-client-startup-stop-signalled', {
      clientId, stage: startupStop, pid: started.pid, birth: business.birth,
      hostPid: host.child.pid, hostInstanceId: host.ready.localHost.instanceId,
    })
    writeReceipt({})
    const admitted = await waitForProcessClientRecord(handle,
      record => record?.m4a0 === 'signal' && record.signal === 'SIGTERM' && record.pid === started.pid,
      `${label} startup-stop SIGTERM admission`, 30_000)
    if (admitted.pid !== started.pid) throw new Error(`${label}: startup-stop signal admission names another PID`)
    releaseProcessClientBarrier(startupBarrier, `${label} startup-stop ${startupStop}`)
    const exit = await completeProcessClientNativeTerminal(handle, { code: 0, signal: null }, `${label} startup-stop ${startupStop}`)
    assertProcessClientTerminalContract(handle, `${label} startup-stop ${startupStop}`)
    const terminalRecords = readOfficialClientRecords(handle.recordFile, handle.label)
    if (terminalRecords.some(record => record?.m4a0 === 'failure' || record?.m4a0 === 'cleanup-failure' || record?.m4a0 === 'ready')) {
      throw new Error(`${label}: startup-stop reported a failure, cleanup-failure or Ready`)
    }
    const closed = terminalRecords.find(record => record?.m4b2s === 'client-closed')
    if (closed !== undefined) {
      for (const owner of ['typert', 'connection', 'remote', 'fileUpload', 'sessions', 'jobs']) {
        if (closed.owners?.[owner] !== 0) throw new Error(`${label}: startup-stop left ${owner} owner alive`)
      }
    }
    return {
      clientId, label, sessionId: handle.sessionId, stage: startupStop,
      pid: started.pid, birth: business.birth,
      hostPid: host.child.pid, hostInstanceId: host.ready.localHost.instanceId,
      exit, terminal: handle.verifiedTerminal,
    }
  }
  if (domainAbsence) {
    const host = assertProcessClientActiveHost(handle, `${label} missing Client Domain module`)
    const failure = await waitForProcessClientRecord(handle,
      record => record?.m4a0 === 'failure' && record.pid === started.pid,
      `${label} missing Client Domain module failure`, 120_000)
    const moduleName = '@deepseek-ai/dsh-api-session-controller/client'
    const diagnostic = [failure.error, failure.cause, failure.stack].filter(value => typeof value === 'string').join('\n')
    if (!diagnostic.includes(processInstallationMutation.target)
      && !diagnostic.includes(processInstallationMutation.resolvedEntry)
      && !diagnostic.includes(processInstallationMutation.moduleSuffix)
      && !diagnostic.includes(moduleName)) {
      throw new Error(`${label}: the real failure does not name the missing Client Domain module`)
    }
    const records = readOfficialClientRecords(handle.recordFile, handle.label)
    if (records.some(record => record?.m4a0 === 'ready')) throw new Error(`${label}: module absence published Ready`)
    assertProcessClientActiveHost(handle, `${label} missing Client Domain module terminal`)
    const exit = await completeProcessClientNativeTerminal(handle, { code: 1, signal: null }, `${label} missing Client Domain module`)
    const terminalRecords = readOfficialClientRecords(handle.recordFile, handle.label)
    if (terminalRecords.filter(record => record?.m4a0 === 'failure').length !== 1
      || terminalRecords.some(record => record?.m4a0 === 'cleanup-failure' || record?.m4a0 === 'ready')) {
      throw new Error(`${label}: module absence did not produce exactly one failure with no cleanup failure or Ready`)
    }
    return {
      clientId, label, sessionId: handle.sessionId,
      pid: started.pid, birth: business.birth,
      hostPid: host.child.pid, hostInstanceId: host.ready.localHost.instanceId,
      exit,
      failure: { code: failure.code ?? null, phase: failure.phase ?? null, moduleAbsent: true },
      terminal: handle.verifiedTerminal,
    }
  }
  if (terminalMode === 'terminal-owner-loss') {
    await processProbeHold('terminal-owner-client-opened-before-ack', {
      clientId,
      label,
      sessionId: handle.sessionId,
      ownerPid: handle.owner.pid,
      ownerBirth: handle.owner.birth,
      shellPid: handle.shellPid,
      shellBirth: handle.shellIdentity.birth,
      businessPid: started.pid,
      businessBirth: business.birth,
      hostId: handle.hostId,
      workerPid: receipt.worker?.pid,
      workerPpid: receipt.worker?.ppid,
    })
  }
  const authenticated = await waitForProcessClientRecord(
    handle,
    record => record.m4a0 === 'host-authenticated',
    `${label} official host-authenticated record`,
    120_000,
  )
  const authenticatedHost = assertProcessHostRecord(handle, authenticated, `${label} host-authenticated`)
  assertHostIdentityMatchesKernel(authenticatedHost, authenticatedHost.hostPid, `${label} host-authenticated`)
  if (fallbackProbe || recovery) {
    handle.fallbackHostRecord = registerProcessFallbackHost(handle, authenticatedHost, `${label} host-authenticated`, fallbackScratchBaseline)
  } else if (attach) {
    if (authenticatedHost.hostPid !== recoveredRecord.pid
      || authenticatedHost.instanceId !== recoveredRecord.instanceId) {
      throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the Client authenticated a Host other than the recovered Host`)
    }
    handle.fallbackHostRecord = recoveredRecord
  } else if (authenticatedHost.hostPid !== host.child.pid) {
    // A normal anchor must never be silently rebound to a discovery fallback.
    registerProcessFallbackHost(handle, authenticatedHost, `${label} unexpected fallback`, fallbackScratchBaseline)
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the Client authenticated a Host other than this Scene's ready Host`)
  }
  if (lifecycleClosed || disconnected) {
    await reclaimProcessClient(handle, 'START_PROCESS_CLIENT after a closed lifecycle')
    throw new Error('START_PROCESS_CLIENT: the Supervisor lifecycle closed before the Client was ready')
  }
  const ready = await waitForProcessClientRecord(
    handle,
    record => record.m4a0 === 'ready',
    `${label} official ready record`,
    120_000,
  )
  if (ready.pid !== started.pid) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the ready record names another business PID`)
  }
  if (ready.transport !== 'connected' || ready.surfaceMounted !== true) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the ready record is not a connected mounted surface (${JSON.stringify({
      transport: ready.transport,
      surfaceMounted: ready.surfaceMounted,
    })})`)
  }
  if (message.sessionId === undefined) {
    if (ready.sessionOpen !== false) {
      throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: a sessionless Client reported an open Session`)
    }
  } else if (ready.sessionOpen !== true || ready.openSessionId !== message.sessionId) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the Client did not open the requested Session`)
  }
  const readyHost = assertProcessHostRecord(handle, ready, `${label} ready`)
  assertHostIdentityMatchesKernel(readyHost, readyHost.hostPid, `${label} ready`)
  if (fallbackProbe || recovery) {
    if (readyHost.instanceId !== authenticatedHost.instanceId || readyHost.hostPid !== authenticatedHost.hostPid
      || readyHost.hostPid !== handle.fallbackHostRecord.pid) {
      throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the ready Host is not the recovered discovery Host`)
    }
  } else if (attach) {
    if (readyHost.hostPid !== recoveredRecord.pid || readyHost.instanceId !== recoveredRecord.instanceId) {
      throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the ready Host is not the recovered Host`)
    }
  } else if (readyHost.hostPid !== host.child.pid) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the ready Host is not this Scene's ready Host`)
  }
  handle.readyHost = {
    hostPid: readyHost.hostPid,
    instanceId: readyHost.instanceId,
    scopeId: readyHost.scopeId,
    buildId: readyHost.buildId,
    transport: ready.transport,
    surfaceMounted: ready.surfaceMounted,
    sessionOpen: ready.sessionOpen,
    openSessionId: ready.openSessionId,
    generationId: ready.generationId,
    shellPid: handle.shellPid,
    businessPid: started.pid,
  }
  handle.readyAt = now()
  syncProcessClientsReceipt({ phase: 'PROCESS_CLIENT_READY' })
  await processProbeHold('fallback-host-ready', {
    clientId,
    label,
    sessionId: handle.sessionId,
    hostPid: readyHost.hostPid,
    hostInstanceId: readyHost.instanceId,
    scopeId: processScope.scopeId,
    fallbackHosts: fallbackHosts.map(value => ({ pid: value.pid, birth: value.starttime, reclaimed: value.reclaimed })),
    workerPid: receipt.worker?.pid,
    workerPpid: receipt.worker?.ppid,
  })
  return {
    clientId,
    label,
    sessionId: handle.sessionId,
    recordFile,
    cwd,
    home,
    cols,
    rows,
    shellPid: handle.shellPid,
    businessPids: handle.businessPids,
    hmr: handle.hmr ?? null,
    dropPromptAck: handle.dropPromptAck === true,
    settingsFault: handle.settingsFault ?? null,
    presetRosterFailMarkerPath: handle.presetRosterFailMarkerPath ?? null,
    terminal: handle.terminalMode,
    startupStop: handle.startupStop ?? null,
    expectedFailure: handle.expectedFailure ?? null,
    privateRpcProof: handle.privateRpcProof === true,
    readAuthorityProof: handle.readAuthorityProof === true,
    holdSerialize: handle.holdSerialize === true,
    serializeBarrierPath: handle.serializeBarrierPath ?? null,
    invalidWorkspacePath: handle.invalidWorkspacePath === true,
    workspaceIntentPath: handle.workspaceIntentPath ?? null,
    holdBarrier: handle.holdBarrier ?? null,
    herdr: handle.herdr == null ? null : {
      paneId: handle.herdr.paneId,
      binPath: handle.herdr.binPath,
      socketPath: handle.herdr.socketPath,
      logPath: handle.herdr.logPath,
    },
    catalogLogPath: handle.catalogLogPath ?? null,
    ownerPid: handle.owner?.pid ?? null,
    ownerBirth: handle.owner?.birth ?? null,
    ptyOwnerFacts: handle.ptyOwnerFacts ?? null,
    ready: handle.readyHost,
  }
  } finally {
    handle.settlement.resolve()
  }
}

function requireProcessClientRequest(message, label) {
  requireProcessScene(label)
  assertLifecycleOpen(label)
  const handle = processClientById(message.clientId, label)
  if (handle.closed) throw new Error(`${label}: the Client ${handle.label} is already closed`)
  return handle
}

async function handleProcessClientInput(message) {
  const handle = requireProcessClientRequest(message, 'PROCESS_CLIENT_INPUT')
  const input = message.input
  if (input === null || typeof input !== 'object') {
    throw new Error('INPUT_UNQUALIFIED: PROCESS_CLIENT_INPUT requires an input object')
  }
  if (handle.owner !== undefined) {
    throw new Error('INPUT_UNQUALIFIED: PROCESS_CLIENT_INPUT is not available on a terminal-owner-loss Client')
  }
  let body
  if (input.type === 'type') {
    if (typeof input.text !== 'string') {
      throw new Error('INPUT_UNQUALIFIED: PROCESS_CLIENT_INPUT type requires text')
    }
    body = () => handle.terminal.type(input.text)
  } else if (input.type === 'press') {
    if (!Array.isArray(input.keys) || input.keys.length === 0
      || input.keys.some(key => typeof key !== 'string' || key === '')) {
      throw new Error('INPUT_UNQUALIFIED: PROCESS_CLIENT_INPUT press requires a non-empty key list')
    }
    body = () => handle.terminal.press(...input.keys)
  } else if (input.type === 'submit') {
    if (input.text !== undefined && typeof input.text !== 'string') {
      throw new Error('INPUT_UNQUALIFIED: PROCESS_CLIENT_INPUT submit text must be a string')
    }
    body = () => (input.text === undefined ? handle.terminal.submit() : handle.terminal.submit(input.text))
  } else if (input.type === 'paste') {
    if (typeof input.text !== 'string' || input.text.length === 0
      || Buffer.byteLength(input.text, 'utf8') > 65_536
      || input.text.includes('\x1b') || input.text.includes('\0')) {
      throw new Error('INPUT_UNQUALIFIED: PROCESS_CLIENT_INPUT paste requires non-empty UTF-8 text (<= 64KiB) without ESC or NUL')
    }
    if (typeof handle.terminal.write !== 'function') {
      throw new Error('PROCESS_CLIENT_INPUT: installed terminal backend does not expose write(data)')
    }
    body = () => handle.terminal.write(`\x1b[200~${input.text}\x1b[201~`)
  } else {
    throw new Error('INPUT_UNQUALIFIED: PROCESS_CLIENT_INPUT type must be one of type/press/submit/paste')
  }
  await withProcessNativeOperation(`client-${String(input.type)}`, handle.clientId, body)
  return { ok: true }
}

async function handleProcessClientText(message) {
  const handle = requireProcessClientRequest(message, 'PROCESS_CLIENT_TEXT')
  // The CURRENT visible screen is the only observable; scrollback is never a
  // substitute for what the surface paints now.
  if (handle.owner !== undefined) {
    const text = await withProcessNativeOperation('client-owner-text', handle.clientId, () => handle.owner.request('text', {}, 30_000))
    return { text: String(text.text) }
  }
  const text = await withProcessNativeOperation('client-text', handle.clientId, () => handle.terminal.text({ full: false }))
  return { text }
}

async function handleProcessClientState(message) {
  requireProcessScene('PROCESS_CLIENT_STATE')
  assertLifecycleOpen('PROCESS_CLIENT_STATE')
  const handle = processClientById(message.clientId, 'PROCESS_CLIENT_STATE')
  if (handle.closed) {
    // The terminal fact of a closed Client is its recorded exit; the native
    // handle is gone and must never be touched again.
    return {
      clientId: handle.clientId,
      label: handle.label,
      sessionId: handle.sessionId,
      shellPid: handle.shellPid,
      businessPids: handle.businessPids,
      exited: true,
      exitCode: handle.exitResult?.code ?? null,
      exitSignal: handle.exitResult?.signal ?? null,
      kind: handle.verifiedTerminal?.kind ?? handle.ownerLossTerminal?.kind ?? 'native',
      terminal: handle.verifiedTerminal ?? handle.ownerLossTerminal ?? null,
      sessionListed: handle.terminalMode === 'terminal-owner-loss' ? false : new Set(await openTuiSessions()).has(handle.sessionId),
      shellState: handle.shellIdentity === undefined ? 'unknown' : processIdentityState(handle.shellIdentity.identity),
      businessStates: handle.businessIdentities.map(value => ({
        pid: value.identity.pid,
        state: processIdentityState(value.identity),
      })),
    }
  }
  if (handle.owner !== undefined) {
    const ownerState = await withProcessNativeOperation('client-owner-state', handle.clientId, () => handle.owner.request('state', {}, 30_000))
    return {
      clientId: handle.clientId,
      label: handle.label,
      sessionId: handle.sessionId,
      shellPid: handle.shellPid,
      businessPids: handle.businessPids,
      exited: Boolean(ownerState.state?.exited),
      exitCode: null,
      exitSignal: ownerState.state?.exit_signal ?? null,
      kind: 'owner-loss',
      terminal: handle.ownerLossTerminal ?? null,
      sessionListed: false,
      shellState: handle.shellIdentity === undefined ? 'unknown' : processIdentityState(handle.shellIdentity.identity),
      businessStates: handle.businessIdentities.map(value => ({
        pid: value.identity.pid,
        state: processIdentityState(value.identity),
      })),
    }
  }
  const state = await withProcessNativeOperation('client-state', handle.clientId, () => handle.terminal.state())
  const openSessions = new Set(await openTuiSessions())
  const signalOnlyExit = handle.terminalMode === 'business-kill' && state.exited === null && state.exit_signal === 'SIGKILL'
    || handle.terminalMode === 'business-hangup' && state.exited === null && state.exit_signal === 'SIGHUP'
  if ((state.exited !== null || signalOnlyExit) && !handle.exited) {
    handle.exited = true
    handle.exitResult = { code: state.exited, signal: state.exit_signal ?? null }
    handle.closedAt = handle.closedAt ?? now()
    syncProcessClientsReceipt()
  }
  return {
    clientId: handle.clientId,
    label: handle.label,
    sessionId: handle.sessionId,
    shellPid: handle.shellPid,
    businessPids: handle.businessPids,
    exited: state.exited !== null || signalOnlyExit,
    exitCode: state.exited,
    exitSignal: state.exit_signal ?? null,
    sessionListed: openSessions.has(handle.sessionId),
    shellState: handle.shellIdentity === undefined ? 'unknown' : processIdentityState(handle.shellIdentity.identity),
    businessStates: handle.businessIdentities.map(value => ({
      pid: value.identity.pid,
      state: processIdentityState(value.identity),
    })),
    cols: state.cols,
    rows: state.rows,
  }
}

const READ_AUTHORITY_TERMINALS = {
  read: ['facts', 'failed'],
  activity: ['activity-result', 'failed'],
  workspaces: ['workspaces-ended', 'workspaces-failed', 'failed'],
  'directory-browse': ['directory-browse', 'directory-browse-rejected', 'failed'],
  'answer-continued': ['continued-answer', 'failed'],
  'settings-stale-cas': ['settings-stale-cas', 'failed'],
  'settings-negative-writes': ['settings-negative-writes', 'failed'],
}
const HISTORY_READ_AUTHORITY_TERMINALS = {
  'history-search': ['result', 'failed'],
  'history-read-text': ['result', 'failed'],
  'history-session-recall': ['result', 'failed'],
}
const DIRECTORY_BROWSE_TARGETS = new Set(['home', 'fixture', 'missing', 'relative'])
const DIRECTORY_BROWSE_INTERRUPTIONS = new Set(['caller', 'carrier'])
const READ_AUTHORITY_WINDOWS = {
  activity: { warm: 3_000, cold: 4_000 },
  workspaces: {
    'peer-baseline': { mode: 'single-generation', windowMs: 15_000, maxFrames: 1 },
    stream: { mode: 'single-generation', windowMs: 90_000, maxFrames: 32 },
    recovering: { mode: 'recovering', windowMs: 120_000, maxFrames: 64 },
  },
}

function assertPriorReadAuthoritySettled(handle) {
  if (handle.readAuthorityNonce === undefined) return
  const isHistory = handle.readAuthorityKind === 'history-search-proof'
  const terminal = isHistory
    ? HISTORY_READ_AUTHORITY_TERMINALS[handle.readAuthorityOp]
    : READ_AUTHORITY_TERMINALS[handle.readAuthorityOp]
  const records = readOfficialClientRecords(handle.recordFile, handle.label)
  const settled = records.some(record => record?.m4b2s === 'qualification'
    && record.op === handle.readAuthorityKind && record.nonce === handle.readAuthorityNonce
    && terminal.includes(record.phase))
  if (!settled) {
    throw new Error(`PROCESS_CLIENT_READ_AUTHORITY: ${handle.label} still has an unsettled ${handle.readAuthorityOp} request`)
  }
}

function assertObservedContinuedPair(handle, sessionId, callId) {
  const records = readOfficialClientRecords(handle.recordFile, handle.label)
  const observed = records.some(record => record?.m4b2s === 'qualification'
    && record.op === 'read-authority-proof' && record.phase === 'facts'
    && Array.isArray(record.facts) && record.facts.some(fact => fact?.sessionId === sessionId
      && Array.isArray(fact.continuedQuestionCallIds) && fact.continuedQuestionCallIds.includes(callId)))
  if (!observed) {
    throw new Error('INPUT_UNQUALIFIED: answer-continued requires a Session/callId already observed by this Client')
  }
}

/**
 * The ONE declared read-authority input: typed, bounded values become a
 * private request file in this Client's Supervisor-owned directory, then one
 * SIGUSR2 reaches the exact live business PID. No Worker path, env, PID or
 * generic RPC is accepted.
 */
function handleProcessClientReadAuthority(message) {
  requireProcessScene('PROCESS_CLIENT_READ_AUTHORITY')
  assertLifecycleOpen('PROCESS_CLIENT_READ_AUTHORITY')
  const handle = processClientById(message.clientId, 'PROCESS_CLIENT_READ_AUTHORITY')
  if (handle.terminalMode !== 'normal' || handle.readAuthorityRequestPath === undefined || handle.closed) {
    throw new Error('PROCESS_CLIENT_READ_AUTHORITY: the Client does not declare the ordinary read-authority contract')
  }
  const request = message.request
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('INPUT_UNQUALIFIED: PROCESS_CLIENT_READ_AUTHORITY requires a typed request object')
  }
  const op = request.op
  const isHistory = handle.readAuthorityKind === 'history-search-proof'
  const validOps = isHistory ? HISTORY_READ_AUTHORITY_TERMINALS : READ_AUTHORITY_TERMINALS
  if (typeof op !== 'string' || !Object.hasOwn(validOps, op)) {
    throw new Error(`INPUT_UNQUALIFIED: PROCESS_CLIENT_READ_AUTHORITY unknown op ${JSON.stringify(op)}`)
  }
  let payload
  if (isHistory) {
    if (op === 'history-search') {
      const scope = request.scope
      if (scope !== 'all' && scope !== 'session' && scope !== 'directory') {
        throw new Error(`INPUT_UNQUALIFIED: history-search scope must be all, session or directory`)
      }
      const allowed = scope === 'session'
        ? ['op', 'scope', 'sessionId', 'query', 'limit', 'cursor']
        : scope === 'directory'
          ? ['op', 'scope', 'target', 'query', 'limit', 'cursor']
          : ['op', 'scope', 'query', 'limit', 'cursor']
      const unexpected = Object.keys(request).filter(key => !allowed.includes(key))
      if (unexpected.length > 0) {
        throw new Error(`INPUT_UNQUALIFIED: PROCESS_CLIENT_READ_AUTHORITY ${op} rejects fields ${unexpected.join(', ')}`)
      }
      const { query, limit, cursor } = request
      if (typeof query !== 'string' || query.length > 128) {
        throw new Error('INPUT_UNQUALIFIED: history-search query must be a string of at most 128 UTF-16 code units')
      }
      if (limit !== 1 && limit !== 25) {
        throw new Error('INPUT_UNQUALIFIED: history-search limit must be 1 or 25')
      }
      if (cursor !== undefined
        && (typeof cursor !== 'string' || cursor.length === 0 || Buffer.byteLength(cursor, 'utf8') > 2048)) {
        throw new Error('INPUT_UNQUALIFIED: history-search cursor must be a non-empty string of at most 2048 UTF-8 bytes')
      }
      if (scope === 'session') {
        if (typeof request.sessionId !== 'string' || request.sessionId === '' || request.sessionId.length > 200) {
          throw new Error('INPUT_UNQUALIFIED: history-search session scope requires a bounded non-empty sessionId')
        }
        payload = {
          op: 'search',
          scope,
          sessionId: request.sessionId,
          query,
          limit,
          ...(cursor === undefined ? {} : { cursor }),
        }
      } else if (scope === 'directory') {
        const dirName = Object.hasOwn(HISTORY_DIRECTORY_TARGETS, request.target)
          ? HISTORY_DIRECTORY_TARGETS[request.target]
          : undefined
        if (dirName === undefined) {
          throw new Error('INPUT_UNQUALIFIED: history-search directory target must be first, second or other')
        }
        const dirPath = realpathSync(join(scene.workDir, dirName))
        payload = {
          op: 'search',
          scope,
          cwd: dirPath,
          query,
          limit,
          ...(cursor === undefined ? {} : { cursor }),
        }
      } else {
        payload = {
          op: 'search',
          scope,
          query,
          limit,
          ...(cursor === undefined ? {} : { cursor }),
        }
      }
    } else if (op === 'history-read-text') {
      const unexpected = Object.keys(request).filter(key => !['op', 'sessionId', 'messageId', 'contentSha256', 'offset'].includes(key))
      if (unexpected.length > 0) {
        throw new Error(`INPUT_UNQUALIFIED: PROCESS_CLIENT_READ_AUTHORITY ${op} rejects fields ${unexpected.join(', ')}`)
      }
      const { sessionId, messageId, contentSha256, offset } = request
      if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > 200
        || typeof messageId !== 'string' || messageId === '' || messageId.length > 200) {
        throw new Error('INPUT_UNQUALIFIED: history-read-text requires bounded non-empty sessionId and messageId')
      }
      if (typeof contentSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(contentSha256)) {
        throw new Error('INPUT_UNQUALIFIED: history-read-text requires a 64-character lowercase hex contentSha256')
      }
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 4096) {
        throw new Error('INPUT_UNQUALIFIED: history-read-text offset must be a non-negative integer <= 4096')
      }
      payload = {
        op: 'readText',
        sessionId,
        messageId,
        contentSha256,
        offset,
        limit: 16,
      }
    } else {
      const unexpected = Object.keys(request).filter(key => !['op', 'sessionId'].includes(key))
      if (unexpected.length > 0) {
        throw new Error(`INPUT_UNQUALIFIED: PROCESS_CLIENT_READ_AUTHORITY ${op} rejects fields ${unexpected.join(', ')}`)
      }
      const { sessionId } = request
      if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > 200) {
        throw new Error('INPUT_UNQUALIFIED: history-session-recall requires a bounded non-empty sessionId')
      }
      payload = {
        op: 'readSessionRecall',
        sessionId,
      }
    }
  } else {
  const allowedFields = {
    read: ['op'],
    activity: ['op', 'window'],
    workspaces: ['op', 'window'],
    'directory-browse': ['op', 'target', 'interruption'],
    'answer-continued': ['op', 'sessionId', 'callId'],
    'settings-stale-cas': ['op', 'namespace'],
    'settings-negative-writes': ['op'],
  }
  const unexpected = Object.keys(request).filter(key => !allowedFields[op].includes(key))
  if (unexpected.length > 0) {
    throw new Error(`INPUT_UNQUALIFIED: PROCESS_CLIENT_READ_AUTHORITY ${op} rejects fields ${unexpected.join(', ')}`)
  }
  if (op === 'read') {
    payload = { op }
  } else if (op === 'activity') {
    if (!Object.hasOwn(READ_AUTHORITY_WINDOWS.activity, request.window)) {
      throw new Error('INPUT_UNQUALIFIED: activity window must be warm or cold')
    }
    const windowMs = READ_AUTHORITY_WINDOWS.activity[request.window]
    payload = { op, windowMs }
  } else if (op === 'workspaces') {
    if (!Object.hasOwn(READ_AUTHORITY_WINDOWS.workspaces, request.window)) {
      throw new Error('INPUT_UNQUALIFIED: workspaces window is not declared')
    }
    const window = READ_AUTHORITY_WINDOWS.workspaces[request.window]
    payload = { op, ...window }
  } else if (op === 'directory-browse') {
    const { target, interruption } = request
    if (typeof target !== 'string' || !DIRECTORY_BROWSE_TARGETS.has(target)) {
      throw new Error('INPUT_UNQUALIFIED: directory-browse target is not declared')
    }
    if (interruption !== undefined
      && (typeof interruption !== 'string' || !DIRECTORY_BROWSE_INTERRUPTIONS.has(interruption))) {
      throw new Error('INPUT_UNQUALIFIED: directory-browse interruption must be caller or carrier')
    }
    if (interruption !== undefined && target !== 'fixture') {
      throw new Error('INPUT_UNQUALIFIED: directory-browse interruption is allowed only for the fixture target')
    }
    const rawHostHome = scene.installation.base.env?.HOME
    if (typeof rawHostHome !== 'string' || rawHostHome === '' || !existsSync(rawHostHome)) {
      throw new Error('PROCESS_CLIENT_READ_AUTHORITY: the Scene Host HOME is unavailable')
    }
    const hostHome = realpathSync(rawHostHome)
    const sceneRoot = realpathSync(scene.workDir)
    const homeRel = relative(sceneRoot, hostHome)
    if (homeRel === '..' || homeRel.startsWith(`..${sep}`) || isAbsolute(homeRel)) {
      throw new Error('PROCESS_CLIENT_READ_AUTHORITY: the Scene Host HOME escapes the Scene root')
    }
    let browsePath
    if (target === 'fixture') {
      const candidate = join(hostHome, 'directory-probe')
      if (existsSync(candidate)) {
        const resolved = realpathSync(candidate)
        const rel = relative(hostHome, resolved)
        if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
          throw new Error('PROCESS_CLIENT_READ_AUTHORITY: directory-probe escapes the Scene Host HOME')
        }
        browsePath = resolved
      } else {
        browsePath = candidate
      }
    } else if (target === 'missing') {
      browsePath = join(hostHome, 'directory-probe-missing')
    } else if (target === 'relative') {
      browsePath = 'directory-probe'
    }
    const abort = interruption === 'caller' ? true : interruption === 'carrier' ? 'drop' : undefined
    payload = {
      op,
      ...(browsePath === undefined ? {} : { path: browsePath }),
      ...(abort === undefined ? {} : { abort }),
    }
  } else if (op === 'settings-stale-cas') {
    if (request.namespace !== 'web' && request.namespace !== 'web-deepseek-api') {
      throw new Error('INPUT_UNQUALIFIED: settings-stale-cas namespace must be web or web-deepseek-api')
    }
    payload = { op, namespace: request.namespace }
  } else if (op === 'settings-negative-writes') {
    payload = { op }
  } else {
    const { sessionId, callId } = request
    if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > 200
      || typeof callId !== 'string' || callId === '' || callId.length > 200) {
      throw new Error('INPUT_UNQUALIFIED: answer-continued requires a bounded sessionId and callId')
    }
    assertObservedContinuedPair(handle, sessionId, callId)
    payload = {
      op,
      sessionId,
      callId,
      answers: { answers: [{ id: 'c1-question', selected: ['Proceed'] }] },
    }
  }
  }
  assertPriorReadAuthoritySettled(handle)
  const business = handle.businessIdentities[0]
  assertProcessClientBusinessLive(handle, business, 'PROCESS_CLIENT_READ_AUTHORITY')
  assertProcessClientActiveHost(handle, 'PROCESS_CLIENT_READ_AUTHORITY')
  if (handle.exited || processNativeOperations.size > 0) {
    throw new Error('PROCESS_CLIENT_READ_AUTHORITY: the Client is not in its live idle lifecycle')
  }
  const nonce = `${handle.clientId}-read-${String(++processReadAuthoritySequence)}`
  writeFileSync(handle.readAuthorityRequestPath, JSON.stringify({ nonce, ...payload }), { mode: 0o600 })
  try {
    process.kill(business.identity.pid, 'SIGUSR2')
  } catch (error) {
    throw new Error(`PROCESS_CLIENT_READ_AUTHORITY: the read probe dispatch failed (${String(error?.code ?? 'unknown')})`)
  }
  handle.readAuthorityNonce = nonce
  handle.readAuthorityOp = op
  appendNote('process-client-read-authority-dispatched', {
    clientId: handle.clientId,
    nonce,
    op,
    pid: business.identity.pid,
    birth: business.birth,
  })
  writeReceipt({})
  return { clientId: handle.clientId, nonce, op }
}

async function handleSignalProcessClient(message) {
  requireProcessScene('SIGNAL_PROCESS_CLIENT')
  assertLifecycleOpen('SIGNAL_PROCESS_CLIENT')
  const handle = processClientById(message.clientId, 'SIGNAL_PROCESS_CLIENT')
  if (handle.closed) throw new Error('SIGNAL_PROCESS_CLIENT: the Client is already closed')
  const signal = message.signal
  if (!PROCESS_CLIENT_SIGNALS.has(signal)) {
    throw new Error(`INPUT_UNQUALIFIED: SIGNAL_PROCESS_CLIENT unsupported signal ${JSON.stringify(signal)}`)
  }
  if (handle.terminalMode === 'terminal-owner-loss') {
    throw new Error('SIGNAL_PROCESS_CLIENT: a terminal-owner-loss Client never receives a test signal')
  }
  if (handle.readyAt === undefined || handle.businessIdentities.length === 0) {
    throw new Error('SIGNAL_PROCESS_CLIENT: the Client is not ready')
  }
  if (signal === 'SIGKILL') {
    if (handle.terminalMode !== 'business-kill') throw new Error('SIGNAL_PROCESS_CLIENT: SIGKILL requires the declared business-kill terminal')
    if (handle.businessKillSent === true) throw new Error('SIGNAL_PROCESS_CLIENT: the business SIGKILL was already sent')
  } else if (signal === 'SIGHUP') {
    if (handle.terminalMode !== 'business-hangup') throw new Error('SIGNAL_PROCESS_CLIENT: SIGHUP requires the declared business-hangup terminal')
    if (handle.businessHangupSent === true) throw new Error('SIGNAL_PROCESS_CLIENT: the business SIGHUP was already sent')
  } else if (signal === 'SIGUSR1') {
    if (handle.terminalMode !== 'normal') throw new Error('SIGNAL_PROCESS_CLIENT: SIGUSR1 requires the ordinary terminal contract')
    if (handle.signalIntents.includes('SIGUSR1')) throw new Error('SIGNAL_PROCESS_CLIENT: SIGUSR1 was already sent')
  } else if (signal === 'SIGUSR2') {
    if (handle.hmr === undefined && !handle.privateRpcProof && !handle.holdSerialize) {
      throw new Error('SIGNAL_PROCESS_CLIENT: SIGUSR2 requires a declared HMR/private-RPC/serializer mode')
    }
    if ((handle.hmr !== undefined && handle.hmrSignalled === true)
      || (handle.hmr === undefined && handle.holdSerialize && handle.signalIntents.includes('SIGUSR2'))) {
      throw new Error('SIGNAL_PROCESS_CLIENT: the one SIGUSR2 replacement was already requested')
    }
  } else if (signal === 'SIGINT') {
    if (handle.terminalMode !== 'sigint') throw new Error('SIGNAL_PROCESS_CLIENT: SIGINT requires the declared sigint terminal')
    if (handle.signalIntents.includes('SIGINT')) throw new Error('SIGNAL_PROCESS_CLIENT: SIGINT was already sent')
  } else if (signal === 'SIGTERM') {
    if (handle.terminalMode !== 'normal') throw new Error('SIGNAL_PROCESS_CLIENT: SIGTERM requires the ordinary terminal contract')
    if (handle.signalIntents.includes('SIGTERM')) throw new Error('SIGNAL_PROCESS_CLIENT: SIGTERM was already sent')
  }
  const business = handle.businessIdentities[0]
  if (signal === 'SIGKILL' || signal === 'SIGHUP') {
    // This is the destructive business boundary: every proof is synchronous and
    // the final exact-PID signal has no await between its fence and effect.
    assertProcessClientBusinessLive(handle, business, `SIGNAL_PROCESS_CLIENT business ${signal}`)
    const host = assertProcessClientActiveHost(handle, `SIGNAL_PROCESS_CLIENT business ${signal}`)
    if (host.ready.localHost.hostPid !== handle.readyHost.hostPid
      || host.ready.localHost.instanceId !== handle.readyHost.instanceId) {
      throw new Error(`SIGNAL_PROCESS_CLIENT: the business ${signal} Host identity changed`)
    }
    if (handle.exited || processNativeOperations.size > 0) {
      throw new Error(`SIGNAL_PROCESS_CLIENT: the business ${signal} Client is not in its live idle lifecycle`)
    }
    try {
      process.kill(business.identity.pid, signal)
    } catch (error) {
      throw new Error(`SIGNAL_PROCESS_CLIENT: business ${signal} failed (${String(error?.code ?? 'unknown')})`)
    }
    if (signal === 'SIGKILL') handle.businessKillSent = true
    else handle.businessHangupSent = true
    handle.signalIntents.push(signal)
    appendNote(signal === 'SIGKILL' ? 'process-client-business-kill-sent' : 'process-client-business-hangup-sent', {
      clientId: handle.clientId, pid: business.identity.pid, birth: business.birth,
      hostPid: host.child.pid, hostInstanceId: host.ready.localHost.instanceId,
      signal,
    })
    syncProcessClientsReceipt()
    return { clientId: handle.clientId, signal, pid: business.identity.pid, birth: business.birth }
  }
  assertProcessClientBusinessLive(handle, business, `SIGNAL_PROCESS_CLIENT ${signal}`)
  assertProcessClientSignalHost(handle, signal, `SIGNAL_PROCESS_CLIENT ${signal}`)
  if (signal === 'SIGUSR2' && handle.hmr !== undefined) handle.hmrSignalled = true
  handle.signalIntents.push(signal)
  appendNote('process-client-signalled', {
    clientId: handle.clientId,
    pid: business.identity.pid,
    birth: business.birth,
    signal,
    terminal: handle.terminalMode,
  })
  writeReceipt({})
  try {
    process.kill(business.identity.pid, signal)
  } catch (error) {
    if (error?.code !== 'ESRCH') {
      throw new Error(`SIGNAL_PROCESS_CLIENT: the captured business PID ${String(business.identity.pid)} could not be signalled (${String(error?.code ?? 'unknown')})`)
    }
  }
  if (signal === 'SIGINT' || signal === 'SIGTERM') {
    await waitForProcessClientRecord(handle,
      value => value?.m4a0 === 'signal' && value.signal === signal && value.pid === business.identity.pid,
      `${handle.label} ${signal} admission`, 30_000)
  } else if (signal === 'SIGUSR1') {
    await waitForProcessClientRecord(handle,
      value => value?.m4b2s === 'qualification' && value.op === 'drop-websocket'
        && value.pid === business.identity.pid,
      `${handle.label} SIGUSR1 mux drop`, 30_000)
  }
  syncProcessClientsReceipt()
  return { clientId: handle.clientId, signal, pid: business.identity.pid, birth: business.birth }
}

/**
 * The ONE declared terminal-owner loss. This is the only positive path that
 * kills the PTY Owner; it never touches the business Client, its group or the
 * Host. The Owner's real close and the Client's actual kernel terminal are both
 * required before the tagged terminal fact exists.
 */
async function handleProcessClientTerminalLoss(message) {
  requireProcessScene('PROCESS_CLIENT_TERMINAL_LOSS')
  assertLifecycleOpen('PROCESS_CLIENT_TERMINAL_LOSS')
  const handle = processClientById(message.clientId, 'PROCESS_CLIENT_TERMINAL_LOSS')
  if (handle.terminalMode !== 'terminal-owner-loss') {
    throw new Error('PROCESS_CLIENT_TERMINAL_LOSS: the Client did not declare the terminal-owner-loss contract')
  }
  if (handle.closed) throw new Error('PROCESS_CLIENT_TERMINAL_LOSS: the Client is already closed')
  if (handle.readyAt === undefined) throw new Error('PROCESS_CLIENT_TERMINAL_LOSS: the Client is not ready')
  if (handle.owner === undefined || handle.owner.exit !== undefined) {
    throw new Error('PROCESS_CLIENT_TERMINAL_LOSS: the PTY Owner is not live')
  }
  if (processNativeOperations.size > 0) {
    throw new Error('PROCESS_CLIENT_TERMINAL_LOSS: a native operation is still in flight')
  }
  if (handle.ownerLossAttempted === true) throw new Error('PROCESS_CLIENT_TERMINAL_LOSS: the Owner loss was already attempted')
  if (activeHost === undefined) throw new Error('PROCESS_CLIENT_TERMINAL_LOSS: the business Host is not active')
  const ownerObservation = readKernelProcess(handle.owner.pid)
  if (ownerObservation.kind !== 'alive'
    || serializeKernelIdentity(ownerObservation.identity) !== handle.owner.birth
    || ownerObservation.identity.ppid !== process.pid) {
    throw new Error('PROCESS_CLIENT_TERMINAL_LOSS: the PTY Owner lost its captured kernel/parent identity')
  }
  if (handle.shellIdentity === undefined || processIdentityState(handle.shellIdentity.identity) !== 'alive') {
    throw new Error('PROCESS_CLIENT_TERMINAL_LOSS: the Client shell is not fresh-live before the fault')
  }
  for (const value of handle.businessIdentities) {
    if (processIdentityState(value.identity) !== 'alive') {
      throw new Error('PROCESS_CLIENT_TERMINAL_LOSS: a captured business identity is not fresh-live before the fault')
    }
  }
  assertProcessPtyOwnerMaster(handle, handle.shellPid, 'PROCESS_CLIENT_TERMINAL_LOSS')
  handle.ownerLossAttempted = true
  appendNote('process-client-terminal-owner-loss', {
    clientId: handle.clientId,
    ownerPid: handle.owner.pid,
    ownerBirth: handle.owner.birth,
    shellPid: handle.shellPid,
    shellBirth: handle.shellIdentity?.birth,
    businessPids: handle.businessPids,
    hostPid: activeHost.child.pid,
  })
  writeReceipt({})
  // The only fault signal: the exact Supervisor-owned PTY Owner. The Client
  // receives the kernel's terminal HUP; no test facility signal is sent to it.
  process.kill(handle.owner.pid, 'SIGKILL')
  await waitProcessPtyOwnerTerminal(handle, 'PROCESS_CLIENT_TERMINAL_LOSS', 20_000)
  const hostStatus = await queryHostStatus(activeHost)
  if (hostStatus.localHost?.hostPid !== activeHost.child.pid
    || hostStatus.localHost?.instanceId !== activeHost.ready?.localHost?.instanceId) {
    throw new Error('PROCESS_CLIENT_TERMINAL_LOSS: the business Host identity changed')
  }
  handle.ownerLossTerminal = {
    kind: 'owner-loss',
    ownerPid: handle.owner.pid,
    ownerBirth: handle.owner.birth,
    ownerExit: handle.owner.exit,
    shellPid: handle.shellPid,
    businessPids: [...handle.businessPids],
    hostPid: activeHost.child.pid,
    hostInstanceId: hostStatus.localHost.instanceId,
    terminalAt: now(),
  }
  handle.verifiedTerminal = handle.ownerLossTerminal
  handle.exited = true
  handle.exitResult = { code: null, signal: null }
  handle.closed = true
  handle.closedAt = now()
  handle.closeFailure = undefined
  syncProcessClientsReceipt({ phase: 'PROCESS_CLIENT_CLOSED' })
  return {
    clientId: handle.clientId,
    kind: 'owner-loss',
    terminal: handle.ownerLossTerminal,
    exitCode: null,
    exitSignal: null,
    ownerPid: handle.owner.pid,
    ownerExit: handle.owner.exit,
    hostPid: activeHost.child.pid,
    hostInstanceId: hostStatus.localHost.instanceId,
  }
}

const POST_EXIT_LEFT_RUNNING = 'The daemon Host was not stopped by this action.'
const POST_EXIT_STOPPED = 'Daemon Host stopped for this Profile.'

/**
 * Classify the ONE real post-exit production hint from the full final output.
 * Exactly one of the two fixed complete lines must be present; an unconfirmed
 * stop is never an ordinary detach, and an ambiguous/absent hint fails.
 */
function classifyPostExitHint(text, label) {
  const lines = text.split(/\r?\n/u).map(line => line.trimEnd())
  const left = lines.filter(line => line === POST_EXIT_LEFT_RUNNING).length
  const stopped = lines.filter(line => line === POST_EXIT_STOPPED).length
  if (lines.some(line => line.startsWith('Daemon Host stop was not confirmed'))) {
    throw new Error(`${label}: the post-exit output carries an unconfirmed Host stop`)
  }
  if ((left > 0) === (stopped > 0)) {
    throw new Error(`${label}: the post-exit output carries no unique production Host-stop hint`)
  }
  return stopped > 0 ? 'stopped' : 'left-running'
}

async function handleCloseProcessClient(message) {
  requireProcessScene('CLOSE_PROCESS_CLIENT')
  assertLifecycleOpen('CLOSE_PROCESS_CLIENT')
  const handle = processClientById(message.clientId, 'CLOSE_PROCESS_CLIENT')
  const observeExitHint = message.observeExitHint === true
  if (message.observeExitHint !== undefined && message.observeExitHint !== true) {
    throw new Error('INPUT_UNQUALIFIED: CLOSE_PROCESS_CLIENT observeExitHint may only be true when set')
  }
  if (observeExitHint && handle.terminalMode !== 'normal') {
    throw new Error(`INPUT_UNQUALIFIED: CLOSE_PROCESS_CLIENT observeExitHint requires the ordinary exit terminal (${handle.terminalMode})`)
  }
  if (handle.closeFailure !== undefined) throw handle.closeFailure
  if (handle.closed) {
    if (observeExitHint && handle.exitHint === undefined) {
      throw new Error(`CLOSE_PROCESS_CLIENT: ${handle.label} can no longer observe its post-exit hint`)
    }
    return {
      clientId: handle.clientId,
      kind: handle.verifiedTerminal?.kind ?? 'native',
      exitCode: handle.exitResult?.code ?? null,
      exitSignal: handle.exitResult?.signal ?? null,
      ownerPid: handle.owner?.pid ?? null,
      ownerExit: handle.owner?.exit ?? null,
      terminal: handle.verifiedTerminal ?? null,
      ...(handle.exitHint === undefined ? {} : { exitHint: handle.exitHint }),
      closedAt: handle.closedAt,
    }
  }
  handle.closeSettlement = Promise.withResolvers()
  try {
    if (handle.terminalMode === 'host-stop-disconnect'
      && hosts.find(candidate => candidate.hostId === handle.hostId)?.uiStoppedFacts === undefined) {
      const failure = new Error(`CLOSE_PROCESS_CLIENT: ${handle.label} cannot close before the old Host terminal was observed`)
      handle.closeFailure = failure
      syncProcessClientsReceipt()
      writeReceipt({ phase: 'NOT_QUIESCED', errorName: boundedError(failure) })
      throw failure
    }
    if (handle.terminalMode === 'terminal-owner-loss') {
      if (handle.ownerLossTerminal === undefined || handle.ownerLossAttempted !== true) {
        const failure = new Error(`CLOSE_PROCESS_CLIENT: ${handle.label} has no verified terminal-owner-loss fact`)
        handle.closeFailure = failure
        syncProcessClientsReceipt()
        throw failure
      }
      handle.verifiedTerminal = handle.ownerLossTerminal
      assertProcessClientTerminalContract(handle, 'CLOSE_PROCESS_CLIENT')
      await assertProcessClientQuiesced(handle, 'CLOSE_PROCESS_CLIENT')
      handle.closed = true
      handle.closedAt = now()
      handle.closeFailure = undefined
      syncProcessClientsReceipt({ phase: 'PROCESS_CLIENT_CLOSED' })
      return {
        clientId: handle.clientId,
        kind: 'owner-loss',
        exitCode: null,
        exitSignal: null,
        ownerPid: handle.owner.pid,
        ownerExit: handle.owner.exit,
        terminal: handle.verifiedTerminal,
        closedAt: handle.closedAt,
      }
    }
    let failure
    let exit
    try {
      const admittedSignal = handle.terminalMode === 'business-kill' ? 'SIGKILL'
        : handle.terminalMode === 'business-hangup' ? 'SIGHUP' : undefined
      exit = await withProcessNativeOperation('client-close', handle.clientId,
        () => waitForTerminalExit(handle.terminal, handle.label, 120_000,
          admittedSignal === undefined ? {} : { allowSignalOnly: admittedSignal }))
      const terminal = { kind: 'native', code: exit.code, signal: exit.signal }
      assertProcessClientTerminalContract(handle, 'CLOSE_PROCESS_CLIENT', terminal)
      if (handle.terminalMode === 'sigint') {
        const records = readOfficialClientRecords(handle.recordFile, handle.label)
        const businessPid = handle.businessPids[0]
        const admitted = records.find(record => record?.m4a0 === 'signal' && record.signal === 'SIGINT' && record.pid === businessPid)
        if (admitted === undefined) throw new Error(`CLOSE_PROCESS_CLIENT: ${handle.label} has no SIGINT admission record from its business PID`)
      }
      if (handle.terminalMode === 'business-kill' || handle.terminalMode === 'business-hangup') {
        assertProcessClientActiveHost(handle, `CLOSE_PROCESS_CLIENT ${handle.terminalMode}`)
      }
      handle.verifiedTerminal = terminal
    } catch (error) {
      failure = error
    }
    if (observeExitHint && failure === undefined) {
      try {
        if (exit === undefined || exit.code !== 0 || exit.signal !== null) {
          throw new Error(`CLOSE_PROCESS_CLIENT: ${handle.label} cannot read a post-exit hint from ${JSON.stringify(exit ?? null)}`)
        }
        // The real final output is read BEFORE the native handle is closed, on
        // the same ONE close transaction. The raw text is never retained in the
        // receipt; only the classified enum is cached.
        const text = await withProcessNativeOperation('client-close-text', handle.clientId,
          () => handle.terminal.text({ full: true }))
        handle.exitHint = classifyPostExitHint(text, `CLOSE_PROCESS_CLIENT: ${handle.label}`)
      } catch (error) {
        failure = error
      }
    }
    try {
      await withProcessNativeOperation('client-close-native', handle.clientId, () => handle.terminal.closeQuiet())
    } catch (error) {
      // The native child already reached its declared exit. tui-test may have
      // removed that session itself; only a still-open session is a cleanup
      // failure. A missing session is the terminal fact, not a second defect.
      const stillOpen = new Set(await openTuiSessions()).has(handle.sessionId)
      if (stillOpen) failure = failure === undefined ? error : new AggregateError([failure, error], `${handle.label}: close and native teardown both failed`)
    }
    try {
      await assertProcessClientQuiesced(handle, 'CLOSE_PROCESS_CLIENT')
    } catch (error) {
      failure = failure === undefined ? error : new AggregateError([failure, error], `${handle.label}: close did not reach a quiescent terminal state`)
    }
    handle.exited = true
    handle.exitResult = exit ?? handle.exitResult
    if (failure !== undefined) {
      handle.closeFailure = failure
      syncProcessClientsReceipt()
      writeReceipt({ phase: 'NOT_QUIESCED', errorName: boundedError(failure) })
      throw failure
    }
    handle.closed = true
    handle.closedAt = now()
    handle.closeFailure = undefined
    syncProcessClientsReceipt({ phase: 'PROCESS_CLIENT_CLOSED' })
    return {
      clientId: handle.clientId,
      kind: 'native',
      exitCode: handle.exitResult?.code ?? null,
      exitSignal: handle.exitResult?.signal ?? null,
      terminal: handle.verifiedTerminal ?? null,
      ...(handle.exitHint === undefined ? {} : { exitHint: handle.exitHint }),
      closedAt: handle.closedAt,
    }
  } finally {
    handle.closeSettlement.resolve()
  }
}

/**
 * Observe (never perform) the exact terminal of one ordinary Host stopped by
 * the REAL exit UI. Only the registered actor Client that requested the stop
 * and whose post-exit hint proved it may address this Host; the Host must be an
 * ordinary `daemonUiControl` generation that did not crash and is not a public,
 * independent or native owner. One read-only observation after the real close:
 * exact SIGTERM admission, kernel identity terminal, group terminal, scope
 * material/seat free, admin seat free, no service definition.
 */
async function handleObserveUiStoppedHost(message) {
  requireProcessScene('OBSERVE_UI_STOPPED_HOST')
  assertLifecycleOpen('OBSERVE_UI_STOPPED_HOST')
  assertNoIndependentDaemonMode('OBSERVE_UI_STOPPED_HOST')
  assertNoBootstrapCliPatch('OBSERVE_UI_STOPPED_HOST')
  if (nativeRuntime !== undefined) {
    throw new Error('OBSERVE_UI_STOPPED_HOST: a native managed owner owns this Scene')
  }
  const host = hosts.find(value => value.hostId === message.hostId)
  if (host === undefined) throw new Error('OBSERVE_UI_STOPPED_HOST: unknown hostId')
  if (host.daemonUiControl !== true || host.scenario !== undefined || host.crashSignal !== undefined
    || host.mode !== undefined || host.acceptedHost === true) {
    throw new Error('OBSERVE_UI_STOPPED_HOST: the Host is not the ordinary daemonUiControl generation')
  }
  if (!Number.isInteger(host.child.pid) || host.ready?.localHost === undefined) {
    throw new Error('OBSERVE_UI_STOPPED_HOST: the Host carries no authenticated identity')
  }
  if (publicHosts.some(candidate => candidate.pid === host.child.pid)) {
    throw new Error('OBSERVE_UI_STOPPED_HOST: the Host is a public-ledger owner')
  }
  const actor = processClientById(message.clientId, 'OBSERVE_UI_STOPPED_HOST')
  if (actor.hostId !== host.hostId) {
    throw new Error('OBSERVE_UI_STOPPED_HOST: the actor Client is not attached to this Host')
  }
  if (actor.readyHost === undefined
    || actor.readyHost.hostPid !== host.ready.localHost.hostPid
    || actor.readyHost.instanceId !== host.ready.localHost.instanceId) {
    throw new Error('OBSERVE_UI_STOPPED_HOST: the actor Client is not authenticated to this exact Host')
  }
  if (actor.terminalMode !== 'normal' || actor.closed !== true
    || actor.verifiedTerminal?.kind !== 'native'
    || actor.verifiedTerminal.code !== 0 || actor.verifiedTerminal.signal !== null) {
    throw new Error('OBSERVE_UI_STOPPED_HOST: the actor Client did not close normally')
  }
  if (actor.exitHint !== 'stopped') {
    throw new Error('OBSERVE_UI_STOPPED_HOST: the actor Client did not prove the confirmed Host stop')
  }
  if (host.uiStoppedFacts !== undefined) {
    if (host.uiStoppedFacts.actorClientId !== actor.clientId) {
      throw new Error('OBSERVE_UI_STOPPED_HOST: another actor already proved this Host terminal')
    }
    return host.uiStoppedFacts
  }
  const reason = `OBSERVE_UI_STOPPED_HOST ${host.hostId}`
  const exit = await waitForHostClose(host, `${reason} Host close`, 60_000)
  if (exit.code !== 0 || exit.signal !== null) {
    throw new Error(`${reason}: the Host close was not code 0 with no signal (${JSON.stringify(exit)})`)
  }
  host.exited = true
  host.exitResult = exit
  if (activeHost === host) activeHost = undefined
  await assertHostGroupGone(host, `${reason} group`)
  const groupMembers = kernelGroupLiveMemberPids(processKernelReaders(), hostPgid(host), `${reason} group`)
  if (groupMembers.length > 0) {
    throw new Error(`${reason}: the Host group still has live members: ${JSON.stringify(groupMembers)}`)
  }
  const identity = publishedKernelIdentity(host.ready.localHost)
  const identityState = await waitForProcessIdentityTerminal(identity, `${reason} identity`, 60_000)
  const stopRequests = host.records.filter(record => record?.m4a0 === 'stop-requested'
    && record.processRole === 'host' && record.pid === host.child.pid && record.signal === 'SIGTERM')
  if (stopRequests.length !== 1) {
    throw new Error(`${reason}: the Host carries no unique official SIGTERM stop-requested record (${String(stopRequests.length)})`)
  }
  await assertStoppedScopeMaterialAndSeats(reason)
  const scopeId = host.ready.localHost.scopeId
  const adminSeatHeld = await hostSeatHeld(adminSeatDescriptor(scopeId), `${reason} admin seat`)
  if (adminSeatHeld) throw new Error(`${reason}: the admin seat is still held`)
  const service = inspectPublicProfileService('pi-tui', scopeId)
  if (service.kind !== 'absent') {
    throw new Error(`${reason}: the Profile service definition is present (${String(service.filePath)})`)
  }
  const facts = {
    hostId: host.hostId,
    actorClientId: actor.clientId,
    exit: { code: exit.code, signal: exit.signal },
    stopRequested: { signal: 'SIGTERM', records: stopRequests.length },
    identityState,
    groupMembers: groupMembers.length,
    registry: 'absent',
    launch: 'absent',
    hostSeatHeld: false,
    adminSeatHeld: false,
    service: 'absent',
  }
  // ONE per-Host proof, committed only after every read-only exit/signal/
  // identity/group/material/seat/service check passed. A Client resolves this
  // fact through its own registered hostId; no per-Client copy exists.
  host.uiStoppedFacts = facts
  syncHostReceipt({ phase: 'UI_STOPPED_HOST_OBSERVED' })
  return facts
}

/**
 * Wait for one START_PROCESS_CLIENT handler to reach its own settlement.
 * A closing lifecycle aborts its record waits, so this is bounded.
 */
async function settleProcessClientHandler(handle, reason, timeoutMs = 120_000) {
  const settlement = handle.settlement
  if (settlement === undefined) return
  const settled = await Promise.race([
    settlement.promise.then(() => true),
    sleep(timeoutMs).then(() => false),
  ])
  if (!settled) {
    throw new Error(`${reason}: the ${handle.label} handler did not settle within ${timeoutMs}ms`)
  }
}

/** Wait for one in-flight normal-close handler to reach its own settlement. */
async function settleProcessClientClose(handle, reason, timeoutMs = 120_000) {
  const settlement = handle.closeSettlement
  if (settlement === undefined) return
  const settled = await Promise.race([
    settlement.promise.then(() => true),
    sleep(timeoutMs).then(() => false),
  ])
  if (!settled) {
    throw new Error(`${reason}: the ${handle.label} close handler did not settle within ${timeoutMs}ms`)
  }
}

/** Reclaim one process Client after a Worker death or a failed close. */
async function reclaimProcessClient(handle, reason) {
  if (handle.closed) return
  if (handle.reclaimPromise !== undefined) return await handle.reclaimPromise
  handle.reclaimPromise = (async () => {
    // A handler that already entered a native call owns the settlement; close
    // only after that operation really returned. Never race a second native call.
    const started = Date.now()
    while (processNativeOperations.size > 0 && Date.now() - started < 120_000) await sleep(50)
    let failure
    if (processNativeOperations.size > 0) {
      failure = new Error(`${reason}: a native operation is still unsettled after 120000ms`)
    } else if (handle.terminalMode === 'terminal-owner-loss') {
      try {
        if (handle.owner?.exit === undefined) {
          await closeProcessPtyOwner(handle, `${reason}: PTY Owner cleanup`)
        }
      } catch (error) {
        failure = error
      }
      if (handle.owner?.exit === undefined) {
        try {
          const observation = readKernelProcess(handle.owner.pid)
          if (observation.kind !== 'alive'
            || serializeKernelIdentity(observation.identity) !== handle.owner.birth
            || observation.identity.ppid !== process.pid) {
            throw new Error(`${reason}: the PTY Owner is no longer the captured live child`)
          }
          process.kill(handle.owner.pid, 'SIGKILL')
          const ownerDeadline = Date.now() + 10_000
          while (handle.owner.exit === undefined && Date.now() < ownerDeadline) await sleep(50)
          if (handle.owner.exit === undefined) throw new Error(`${reason}: the PTY Owner did not exit after the owned kill`)
        } catch (error) {
          failure = failure === undefined ? error : new AggregateError([failure, error], `${reason}: ${handle.label} owner cleanup failed`)
        }
      }
    } else {
      try {
        await withProcessNativeOperation('client-reclaim', handle.clientId, () => handle.terminal.closeQuiet())
      } catch (error) {
        const stillOpen = new Set(await openTuiSessions()).has(handle.sessionId)
        if (stillOpen) failure = error
      }
    }
    if (handle.terminalMode === 'terminal-owner-loss') {
      if (handle.owner?.exit === undefined) {
        failure = failure ?? new Error(`${reason}: the PTY Owner has no terminal fact`)
      } else if (handle.ownerLossAttempted === true) {
        try {
          await waitProcessPtyOwnerTerminal(handle, `${reason}: PTY Owner terminal`, 20_000)
        } catch (error) {
          failure = failure === undefined ? error : new AggregateError([failure, error], `${reason}: ${handle.label} owner terminal failed`)
        }
      }
    }
    try {
      await assertProcessClientQuiesced(handle, reason)
    } catch (error) {
      failure = failure === undefined ? error : new AggregateError([failure, error], `${reason}: ${handle.label} reclaim failed`)
    }
    handle.exited = true
    handle.exitResult = handle.exitResult ?? { code: null, signal: null }
    if (failure !== undefined) {
      handle.closeFailure = failure
      syncProcessClientsReceipt()
      throw failure
    }
    handle.closed = true
    handle.closedAt = now()
    handle.closeFailure = undefined
    syncProcessClientsReceipt()
  })()
  return await handle.reclaimPromise
}

/**
 * The terminal audit shared by normal finalization and abnormal reclaim: every
 * process Client's exact native session is gone, every captured identity is
 * gone or reused, the official ledger parses completely, and no live
 * unregistered business PID remains. It never decides business PASS.
 */
async function auditProcessClientLedger(reason) {
  if (scene?.kind !== 'process') return
  const problems = []
  const openSessions = new Set(await openTuiSessions())
  for (const handle of processClients) {
    if (!handle.closed) problems.push(`${handle.label}: the Client is not closed`)
    if (handle.terminalMode !== 'terminal-owner-loss' && openSessions.has(handle.sessionId)) {
      problems.push(`${handle.label}: its native TUI session is still open`)
    }
    if (handle.terminalMode === 'terminal-owner-loss') {
      if (handle.owner?.exit === undefined) problems.push(`${handle.label}: its PTY Owner has no terminal fact`)
      else if (handle.ownerLossAttempted === true
        && (handle.owner.exit.code !== null || handle.owner.exit.signal !== 'SIGKILL')) {
        problems.push(`${handle.label}: its PTY Owner did not terminate by the intentional SIGKILL`)
      } else if (handle.ownerLossAttempted !== true
        && !(handle.owner.exit.code === 0 && handle.owner.exit.signal === null)
        && !(handle.owner.exit.code === null && handle.owner.exit.signal === 'SIGKILL')) {
        problems.push(`${handle.label}: its PTY Owner cleanup was not a normal close`)
      }
    }
    try {
      const records = readOfficialClientRecords(handle.recordFile, handle.label)
      const started = records.find(record => record?.m4a0 === 'client-started')
      // A Client killed before its record sink wrote anything never published a
      // business identity; only a Client that DID reach ready must have one.
      if (started === undefined && handle.readyAt !== undefined) {
        problems.push(`${handle.label}: the official ledger carries no client-started record`)
      }
      const registered = new Set(handle.businessIdentities.map(value => value.identity.pid))
      for (const record of records) {
        if (record?.m4a0 !== 'client-started' && record?.m4a0 !== 'ready') continue
        if (!Number.isInteger(record.pid) || record.pid <= 0) {
          problems.push(`${handle.label}: an official record carries no real business PID`)
          continue
        }
        if (!registered.has(record.pid) && pidAlive(record.pid)) {
          problems.push(`${handle.label}: live unreported business PID ${String(record.pid)} cannot be proven dead or foreign`)
        }
      }
    } catch (error) {
      problems.push(`${handle.label}: ${boundedError(error)}`)
    }
    if (handle.shellIdentity !== undefined) {
      const state = processIdentityState(handle.shellIdentity.identity)
      if (state === 'alive' || state === 'unknown') problems.push(`${handle.label}: its shell PID ${String(handle.shellIdentity.identity.pid)} is ${state}`)
    }
    for (const value of handle.businessIdentities) {
      const state = processIdentityState(value.identity)
      if (state === 'alive' || state === 'unknown') problems.push(`${handle.label}: its business PID ${String(value.identity.pid)} is ${state}`)
    }
  }
  if (problems.length > 0) throw new Error(`${reason}: process Client ledger audit failed: ${problems.join('; ')}`)
}

// ── process Scene: public daemon entry (real installed CLI, native PTY) ───
//
// The public daemon launch is the REAL installed `dsh --profile …` CLI under a
// native PTY. The CLI spawns the foreground Client itself and that Client
// starts/discovers the public Host; this Supervisor only owns the PTY handle,
// observes the real OS identities and reclaims the resources it can prove.
// Public evidence therefore never reads the internal Client JSONL (the public
// Client legitimately has no record sink) and never substitutes a registry
// fact for a live kernel identity.

const PUBLIC_DAEMON_BACKENDS = new Set(['daemon', 'direct', '', 'wire-local'])
const PUBLIC_DAEMON_COMPOSER = /❯/u
const PUBLIC_DAEMON_READY_TIMEOUT_MS = 240_000

function publicLaunchById(launchId, label) {
  if (typeof launchId !== 'string' || launchId === '') {
    throw new Error(`INPUT_UNQUALIFIED: ${label} requires a non-empty launchId`)
  }
  const handle = publicLaunches.find(value => value.launchId === launchId)
  if (handle === undefined) throw new Error(`${label}: unknown public launchId ${String(launchId)}`)
  return handle
}

/** The ONE producer that owns a captured public Host row (PTY or headless). */
function publicAttemptOwner(host) {
  return publicLaunches.find(candidate => candidate.launchId === host.attemptByLaunchId)
    ?? independentDaemonProducers.find(candidate => candidate.producerId === host.attemptByLaunchId)
}

function publicDaemonHostFacts(host) {
  return {
    pid: host.pid,
    birth: host.birth,
    native: host.native === true,
    instanceId: host.instanceId,
    scopeId: host.scopeId,
    buildId: host.buildId,
    origin: host.origin,
    protocol: host.protocol,
    bundleVersion: host.bundleVersion,
    dshVersion: host.dshVersion,
    schema: host.schema,
    pgid: host.pgid,
    sid: host.sid,
    ppidAtCapture: host.ppidAtCapture,
    parentBirthAtCapture: host.parentBirthAtCapture,
    officialProfile: host.officialProfile ?? null,
    officialAnchor: host.officialAnchor ?? null,
    reservedProfile: host.reservedProfile,
    registeredAt: host.registeredAt,
    authenticatedAt: host.authenticatedAt ?? null,
    attemptByLaunchId: host.attemptByLaunchId ?? null,
    published: host.published === true,
    winner: host.winner === true,
    settled: host.settled === true,
    terminalOutcome: host.terminalOutcome ?? null,
    reclaimed: host.reclaimed === true,
    normalStop: host.normalStop === true,
    stoppedAt: host.stoppedAt,
  }
}

function publicLaunchFacts(handle) {
  return {
    launchId: handle.launchId,
    label: handle.label,
    profile: handle.profile,
    alias: handle.alias ?? null,
    sessionId: handle.sessionId,
    launchCwd: handle.launchCwd,
    shellPid: handle.shellPid,
    shellBirth: handle.shellIdentity?.birth ?? null,
    shellPgid: handle.shellIdentity?.identity.pgid ?? null,
    shellTty: handle.shellTty ?? null,
    nativeRunAttempted: handle.nativeRunAttempted === true,
    nativeSessionTerminal: handle.nativeSessionTerminal === true,
    foregroundGroupTerminal: handle.foregroundGroupTerminal === true,
    cli: handle.cli ?? null,
    client: handle.client ?? null,
    host: handle.host == null ? null : publicDaemonHostFacts(handle.host),
    hostAttempt: handle.hostCandidate == null ? null : publicDaemonHostFacts(handle.hostCandidate),
    backend: handle.backend ?? null,
    startedAt: handle.startedAt,
    openedAt: handle.openedAt,
    readyAt: handle.readyAt,
    startupSettledAt: handle.startupSettledAt ?? null,
    closeSettledAt: handle.closeSettledAt ?? null,
    surface: handle.surfaceProbe ?? null,
    exited: handle.exited === true,
    exitCode: handle.exitResult?.code ?? null,
    exitSignal: handle.exitResult?.signal ?? null,
    closed: handle.closed === true,
    closedAt: handle.closedAt,
    refused: handle.refused === true,
    exitTextBytes: typeof handle.exitText === 'string' ? handle.exitText.length : null,
    verifiedTerminal: handle.verifiedTerminal ?? null,
    terminalOutcome: handle.terminalOutcome ?? null,
    hostStopped: handle.hostStopped ?? null,
    herdr: handle.herdr ?? null,
  }
}

function syncPublicLaunchReceipt(update = {}) {
  writeReceipt({
    ...update,
    publicLaunches: publicLaunches.map(publicLaunchFacts),
    publicHosts: publicHosts.map(publicDaemonHostFacts),
  })
}

function requirePublicObservation(label) {
  if (typeof isPublicObservationPlatformSupported !== 'function'
    || isPublicObservationPlatformSupported() !== true) {
    throw codedInputError('INPUT_PUBLIC_DAEMON_PLATFORM',
      `${label}: the real public daemon PTY qualification is implemented on Linux and macOS only`)
  }
  if (publicObservation === undefined) {
    publicObservation = createPublicObservation({
      anchor: scene.installation.anchor,
      koffiEntry: process.platform === 'darwin' ? resolveDshKoffi(scene.installation.anchor) : undefined,
      kernel: {
        read: readKernelProcess,
        serialize: serializeKernelIdentity,
        classify: classifyKernelLiveness,
        listMembers: listKernelGroupMembers,
      },
    })
  }
  return publicObservation
}

/** The exact installed public process entry, resolved to its real path. */
function publicInstalledEntry(role) {
  return realpathSync(join(scene.installation.profilePackage, 'dist', role))
}

/** The expected public facts come from the Scene reservation, never the candidate. */
function publicObservationExpectation(marker, options = {}) {
  return {
    birth: options.birth,
    entry: options.expectedEntry ?? marker,
    receiptEntry: options.receiptEntry ?? marker,
    home: scene.installation.dshHome,
    profile: options.profile,
    anchor: options.expectAnchor === false ? undefined : scene.installation.anchor,
    uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
    requireEnv: options.requireEnv !== false,
    forbidEnv: options.forbidEnv ?? [],
    parentPid: options.parentPid,
    parentBirth: options.parentBirth,
    tty: options.tty,
    groupLeader: options.groupLeader === true,
  }
}

function capturePublicProcess(pid, marker, label, options = {}) {
  return requirePublicObservation(label).capture(pid, publicObservationExpectation(marker, options))
}

function scanPublicProcessTree(rootPid, marker, label, options = {}) {
  return requirePublicObservation(label).scan(rootPid, publicObservationExpectation(marker, options), {
    includeRoot: options.includeRoot === true,
    excludePids: options.excludePids,
  })
}

/** present | absent for one exact path; an unreadable path is unknown, never absent. */
function publicPathPresence(path, reason) {
  try {
    return requirePublicObservation(reason).presence(path)
  } catch (error) {
    throw new Error(`${reason}: ${boundedError(error)}`)
  }
}

/** The captured shell's controlling-tty facts for foreground admission. */
function assertPublicParentEdge(pid, parentPid, parentBirth, label, childBirth) {
  const edge = requirePublicObservation(label).parentEdge(pid, parentPid, parentBirth, childBirth)
  if (edge.proven !== true) {
    throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the PID ${String(pid)} parent edge is not proven (${String(edge.reason)})`)
  }
  return edge
}

function capturePublicShellTty(pid, label) {
  const tty = requirePublicObservation(label).ttyCompareFacts(pid)
  if (tty === null) throw new Error(`${label}: the native public shell has no readable controlling tty`)
  return tty
}

/**
 * Wait for one public entry role OR a real early exit. A refused CLI is a
 * business fact, not a discovery timeout: the caller reads the actual exit and
 * frame instead of inventing a missing process.
 */
async function waitForPublicProcessOrExit(handle, rootPid, marker, label, timeoutMs, options = {}) {
  const started = Date.now()
  let lastUnknown = []
  let lastNotTarget = []
  for (;;) {
    const scan = scanPublicProcessTree(rootPid, marker, label, options)
    if (scan.kind === 'found') return { kind: 'process', process: scan.process }
    if (scan.kind === 'none') { lastUnknown = scan.unknown; lastNotTarget = scan.notTarget ?? [] }
    if (scan.kind === 'unknown') { lastUnknown = [{ code: scan.code ?? 'UNKNOWN', detail: scan.detail ?? null }]; lastNotTarget = [] }
    assertPublicAdmissionOpen(label)
    const state = await withProcessNativeOperation('public-daemon-process-state', handle.launchId,
      () => handle.terminal.state()).catch(() => undefined)
    if (state !== undefined && state.exited !== null) {
      const text = await withProcessNativeOperation('public-daemon-process-exit-text', handle.launchId,
        () => handle.terminal.text({ full: true })).catch(() => '')
      return { kind: 'exit', exit: { code: state.exited, signal: state.exit_signal ?? null }, text }
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no real ${marker} process and no real exit under PID ${String(rootPid)} within ${String(timeoutMs)}ms${lastUnknown.length === 0 ? '' : `; unresolved unknown reads: ${JSON.stringify(lastUnknown)}`}${lastNotTarget.length === 0 ? '' : `; not-target reasons: ${JSON.stringify(lastNotTarget)}`}`)
    }
    await sleep(25)
  }
}

function finishPublicRefusal(handle, outcome) {
  handle.refused = true
  handle.exited = true
  handle.exitResult = outcome.exit
  handle.exitText = outcome.text
  handle.verifiedTerminal = { kind: 'native', code: outcome.exit.code, signal: outcome.exit.signal }
  syncPublicLaunchReceipt({ phase: 'PUBLIC_DAEMON_REFUSED' })
  return { ...publicLaunchReturnFacts(handle), exit: outcome.exit, text: outcome.text }
}

async function waitForPublicProcess(rootPid, marker, label, timeoutMs, options = {}) {
  const started = Date.now()
  let lastUnknown = []
  for (;;) {
    const scan = scanPublicProcessTree(rootPid, marker, label, options)
    if (scan.kind === 'found') return scan.process
    if (scan.kind === 'none') lastUnknown = scan.unknown
    if (scan.kind === 'unknown') lastUnknown = [{ code: scan.code ?? 'UNKNOWN', detail: scan.detail ?? null }]
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no real ${marker} process under PID ${String(rootPid)} within ${String(timeoutMs)}ms${lastUnknown.length === 0 ? '' : `; unresolved unknown reads: ${JSON.stringify(lastUnknown)}`}`)
    }
    await sleep(25)
  }
}

/**
 * A later public Client may attach to the SAME live public Host instead of
 * starting one. Readiness is the real painted surface together with the
 * provably still-live existing Host; a new Host child wins if the product
 * actually started one.
 */
/**
 * A launch with NO backend environment fact follows the persisted Profile. The
 * CLI supervisor paints nothing, so a painted composer with no local-client.mjs
 * child is Direct; an actual Client child is Daemon. Both are observed real
 * facts, never inferred from the absence of an env value.
 */
async function waitForPublicProfileBackendKind(handle, label, timeoutMs = 120_000) {
  const started = Date.now()
  let lastUnknown = []
  for (;;) {
    assertPublicAdmissionOpen(label)
    const scan = scanPublicProcessTree(handle.cli.pid, 'local-client.mjs', `${label} profile Client`, {
      expectedEntry: publicInstalledEntry('local-client.mjs'),
      receiptEntry: 'local-client.mjs',
      expectedProfile: undefined,
      profile: handle.profile,
      parentPid: handle.cli.pid,
      parentBirth: handle.cli.birth,
      tty: { kind: 'foreground', shell: handle.shellTty },
    })
    if (scan.kind === 'found') return { kind: 'daemon', client: scan.process }
    if (scan.kind === 'none') lastUnknown = scan.unknown
    const state = await withProcessNativeOperation('public-daemon-profile-state', handle.launchId,
      () => handle.terminal.state()).catch(() => undefined)
    if (state !== undefined && state.exited !== null) {
      return {
        kind: 'exit',
        exit: { code: state.exited, signal: state.exit_signal ?? null },
        text: await withProcessNativeOperation('public-daemon-profile-text', handle.launchId,
          () => handle.terminal.text({ full: true })).catch(() => ''),
      }
    }
    const frame = await withProcessNativeOperation('public-daemon-profile-frame', handle.launchId,
      () => handle.terminal.text({ full: false })).catch(() => '')
    if (publicComposerVisible(frame)) {
      // The CLI itself paints nothing in daemon mode; the Client child must be
      // observed before a composer can exist there. One settling read avoids
      // classifying a just-spawned Client as Direct.
      await sleep(50)
      const late = scanPublicProcessTree(handle.cli.pid, 'local-client.mjs', `${label} profile Client`, {
        expectedEntry: publicInstalledEntry('local-client.mjs'),
        receiptEntry: 'local-client.mjs',
        profile: handle.profile,
        parentPid: handle.cli.pid,
        parentBirth: handle.cli.birth,
        tty: { kind: 'foreground', shell: handle.shellTty },
      })
      if (late.kind === 'found') return { kind: 'daemon', client: late.process }
      if (late.kind === 'none' && late.unknown.length === 0) return { kind: 'direct' }
      lastUnknown = late.kind === 'none' ? late.unknown : [{ code: late.code ?? 'unknown' }]
      if (Date.now() - started >= timeoutMs) {
        throw new Error(`${label}: a painted composer has unresolved client-read unknowns within ${String(timeoutMs)}ms: ${JSON.stringify(lastUnknown)}`)
      }
      await sleep(25)
      continue
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: neither a real Client nor a painted Direct composer appeared within ${String(timeoutMs)}ms${lastUnknown.length === 0 ? '' : `; unresolved unknown reads: ${JSON.stringify(lastUnknown)}`}`)
    }
    await sleep(25)
  }
}

async function waitForPublicHostChildOrUsableSurface(handle, existing, label, surface) {
  const started = Date.now()
  let lastUnknown = []
  for (;;) {
    assertPublicAdmissionOpen(label)
    const hostScan = scanPublicProcessTree(handle.client.pid, 'local-host.mjs', `${label} new Host child`, {
      expectedEntry: publicInstalledEntry('local-host.mjs'),
      receiptEntry: 'local-host.mjs',
      profile: handle.profile,
      parentPid: handle.client.pid,
      parentBirth: handle.client.birth,
      tty: { kind: 'detached' },
      groupLeader: true,
      forbidEnv: ['DSH_PI_TUI_BACKEND'],
    })
    if (hostScan.kind === 'found') {
      return { kind: 'new', host: { ...hostScan.process } }
    }
    if (hostScan.kind === 'none') lastUnknown = hostScan.unknown
    if (hostScan.kind === 'unknown') lastUnknown = [{ code: hostScan.code ?? 'unknown' }]
    const state = await withProcessNativeOperation('public-daemon-reuse-state', handle.launchId,
      () => handle.terminal.state()).catch(() => undefined)
    if (state !== undefined && state.exited !== null) {
      throw new Error(`${label}: the public CLI exited while the existing Host was live and no new Host started`)
    }
    const frame = await withProcessNativeOperation('public-daemon-reuse-frame', handle.launchId,
      () => handle.terminal.text({ full: false })).catch(() => '')
    if (lastUnknown.length > 0) {
      if (Date.now() - started >= 180_000) {
        throw new Error(`${label}: a reusable surface appeared while the Host-child scan had unresolved unknowns: ${JSON.stringify(lastUnknown)}`)
      }
      await sleep(50)
      continue
    }
    if (surface === 'workspace') {
      if (frame.includes('Choose workspace') || frame.includes('Sessions')) {
        return {
          kind: 'reuse',
          surface: { marker: 'workspace', typed: false, cleared: true, frame },
        }
      }
    } else if (publicComposerVisible(frame)) {
      return {
        kind: 'reuse',
        surface: await waitForPublicUsableSurface(handle, `${label} reused daemon surface`),
      }
    }
    if (Date.now() - started >= 180_000) {
      throw new Error(`${label}: the public Client neither started a Host nor reached a usable surface within 180000ms; last=${JSON.stringify(frame.slice(-1200))}`)
    }
    await sleep(50)
  }
}

async function waitForPublicHostChild(clientPid, clientBirth, label, timeoutMs, profile) {
  const started = Date.now()
  let lastUnknown = []
  for (;;) {
    assertPublicAdmissionOpen(label)
    const scan = scanPublicProcessTree(clientPid, 'local-host.mjs', label, {
      expectedEntry: publicInstalledEntry('local-host.mjs'),
      receiptEntry: 'local-host.mjs',
      profile,
      parentPid: clientPid,
      parentBirth: clientBirth,
      tty: { kind: 'detached' },
      groupLeader: true,
      forbidEnv: ['DSH_PI_TUI_BACKEND'],
    })
    if (scan.kind === 'found') return scan.process
    if (scan.kind === 'none') lastUnknown = scan.unknown
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the public Client started no admitted local-host.mjs child within ${String(timeoutMs)}ms${lastUnknown.length === 0 ? '' : `; unresolved unknown reads: ${JSON.stringify(lastUnknown)}`}`)
    }
    await sleep(20)
  }
}

function publicFrameOf(text) {
  return typeof text === 'string' ? text : ''
}

function publicComposerVisible(frame) {
  return PUBLIC_DAEMON_COMPOSER.test(publicFrameOf(frame))
}

async function waitForPublicFrame(handle, predicate, label, timeoutMs) {
  const started = Date.now()
  for (;;) {
    assertPublicAdmissionOpen(label)
    const text = await withProcessNativeOperation('public-daemon-text', handle.launchId,
      () => handle.terminal.text({ full: false }))
    if (predicate(text)) return text
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the public launch never painted the expected frame within ${String(timeoutMs)}ms; last=${JSON.stringify(text.slice(-1200))}`)
    }
    await sleep(50)
  }
}

/**
 * Wait for the real painted, usable composer: the marker exists, a printable
 * probe really enters the composer, and Ctrl+U clears it. A border, registry
 * record or authenticated Host alone is not user-ready evidence.
 */
async function waitForPublicUsableSurface(handle, label, timeoutMs = PUBLIC_DAEMON_READY_TIMEOUT_MS) {
  const started = Date.now()
  for (;;) {
    assertPublicAdmissionOpen(label)
    const state = await withProcessNativeOperation('public-daemon-surface-state', handle.launchId,
      () => handle.terminal.state()).catch(() => undefined)
    if (state !== undefined && state.exited !== null) {
      const text = await withProcessNativeOperation('public-daemon-surface-text', handle.launchId,
        () => handle.terminal.text({ full: true })).catch(() => '')
      throw new Error(`${label}: the public CLI exited before a usable surface (exit=${JSON.stringify({ code: state.exited, signal: state.exit_signal ?? null })}); text=${JSON.stringify(text.slice(-1200))}`)
    }
    const frame = await withProcessNativeOperation('public-daemon-surface-frame', handle.launchId,
      () => handle.terminal.text({ full: false })).catch(() => '')
    if (publicComposerVisible(frame)) {
      await withProcessNativeOperation('public-daemon-probe-type', handle.launchId,
        () => handle.terminal.type('x'))
      const accepted = await waitForPublicFrame(handle, text => /❯\s*x/u.test(text), `${label} composer probe`, 30_000)
      await withProcessNativeOperation('public-daemon-probe-clear', handle.launchId,
        () => handle.terminal.press('Ctrl+U'))
      const cleared = await waitForPublicFrame(handle, text => !/❯\s*x/u.test(text), `${label} composer clear`, 30_000)
      return { marker: 'composer', typed: accepted.includes('x'), cleared: !/❯\s*x/u.test(cleared), frame: cleared }
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the public launch painted no usable composer within ${String(timeoutMs)}ms; last=${JSON.stringify(publicFrameOf(frame).slice(-1200))}`)
    }
    await sleep(100)
  }
}

async function waitForPublicWorkspaceSurface(handle, label, timeoutMs = PUBLIC_DAEMON_READY_TIMEOUT_MS) {
  const started = Date.now()
  for (;;) {
    const state = await handle.terminal.state().catch(() => undefined)
    if (state !== undefined && state.exited !== null) {
      const text = await handle.terminal.text({ full: true }).catch(() => '')
      throw new Error(`${label}: the public CLI exited before the Session Workspace painted (exit=${JSON.stringify({ code: state.exited, signal: state.exit_signal ?? null })}); text=${JSON.stringify(text.slice(-1200))}`)
    }
    const frame = await handle.terminal.text({ full: false }).catch(() => '')
    if (frame.includes('Choose workspace') || frame.includes('Sessions')) {
      return { marker: 'workspace', typed: false, cleared: true, frame }
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the public launch painted no Session Workspace within ${String(timeoutMs)}ms; last=${JSON.stringify(frame.slice(-1200))}`)
    }
    await sleep(100)
  }
}

function assertPublicHostRecord(host, registry, launch) {
  if (registry === null || typeof registry !== 'object') throw new Error('the public Host registry is not an object')
  if (registry.hostPid !== host.pid) throw new Error('the public Host registry names another PID')
  if (host.instanceId !== undefined && registry.instanceId !== host.instanceId) {
    throw new Error('the public Host registry names another instance')
  }
  if (registry.scopeId !== processScope.scopeId) throw new Error('the public Host registry names another scope')
  if (registry.buildId !== processScope.buildId) throw new Error('the public Host registry names another build')
  if (registry.profileRealpath !== processScope.profileRealpath) throw new Error('the public Host registry names another profile')
  if (registry.protocol !== 'dsh-pi-tui/local/3') throw new Error(`the public Host registry carries an unexpected protocol: ${String(registry.protocol)}`)
  if (launch === null || typeof launch !== 'object') throw new Error('the public Host launch record is not an object')
  const launchKeys = Object.keys(launch).sort().join(',')
  if (launchKeys !== 'connectUrl,instanceId,schema') throw new Error(`the public Host launch record has unexpected keys: ${launchKeys}`)
  if (launch.schema !== 1) throw new Error('the public Host launch record has an unexpected schema')
  if (launch.instanceId !== registry.instanceId) throw new Error('the public Host launch record names another instance')
  let connectUrl
  try {
    connectUrl = new URL(String(launch.connectUrl))
  } catch {
    throw new Error('the public Host launch record carries no valid connect URL')
  }
  if (connectUrl.origin !== registry.origin || connectUrl.pathname !== '/connect'
    || connectUrl.username !== '' || connectUrl.password !== '' || connectUrl.hash !== ''
    || connectUrl.searchParams.getAll('token').length !== 1
    || (connectUrl.searchParams.get('token') ?? '') === ''
    || [...connectUrl.searchParams.keys()].length !== 1) {
    throw new Error('the public Host launch record is not the Host-owned /connect token URL')
  }
}

/**
 * Resolve the ONE published winner from the captured attempt ledger by exact
 * PID AND kernel birth. A published PID that is not a captured attempt is
 * NOT_VERIFIED; the loser is never inferred from a numeric pid alone.
 */
function assertPublicPairColdFacts(pair) {
  if (pair.handles.length !== 2) {
    throw new Error('PUBLIC_PAIR_NOT_VERIFIED: both cold producers must be registered')
  }
  const attempts = pair.handles.map(handle => handle.hostCandidate)
  if (attempts.some(attempt => attempt === undefined)) {
    throw new Error('PUBLIC_PAIR_NOT_VERIFIED: both cold producers must capture a real Host attempt before publication')
  }
  // Linux birth is startTicks at clock-tick resolution, so two legitimate
  // concurrent Hosts can share a birth string. The ledger identity is the
  // exact PID+birth pair; distinct PIDs with the same birth are still distinct
  // attempts, and the distinct controlling devices below prove two producers.
  const attemptKeys = attempts.map(attempt => `${String(attempt.pid)}:${attempt.birth}`)
  if (new Set(attemptKeys).size !== 2) {
    throw new Error(`PUBLIC_PAIR_NOT_VERIFIED: the two cold producers did not capture distinct Host PID+birth identities (${JSON.stringify(attemptKeys)})`)
  }
  for (const handle of pair.handles) {
    if (handle.registryAbsentBefore !== true || handle.registryAbsentAfter !== true) {
      throw new Error(`PUBLIC_PAIR_NOT_VERIFIED: ${handle.label} did not record strict registry ENOENT on both sides of its live attempt capture`)
    }
    if (handle.openedAt === undefined || handle.nativeRunAttempted !== true) {
      throw new Error(`PUBLIC_PAIR_NOT_VERIFIED: ${handle.label} was not a real native cold producer`)
    }
  }
  const tty = pair.handles[0].shellTty
  const other = pair.handles[1].shellTty
  const device = value => value?.platform === 'darwin' ? value.eTdev : value?.ttyNr
  const firstDevice = device(tty)
  const secondDevice = device(other)
  if (firstDevice === undefined || secondDevice === undefined || firstDevice === secondDevice
    || firstDevice === 0 || firstDevice === 0xffffffff || secondDevice === 0 || secondDevice === 0xffffffff) {
    throw new Error('PUBLIC_PAIR_NOT_VERIFIED: the two cold producers do not have distinct controlling-terminal devices')
  }
}

function bindPublicPairWinner(pair, registry) {
  assertPublicPairColdFacts(pair)
  const publishedBirth = serializeKernelIdentity(publishedKernelIdentity(registry))
  const candidates = publicHosts.filter(host => host.pid === registry.hostPid)
  if (candidates.length !== 1) {
    throw new Error(`PUBLIC_PAIR_NOT_VERIFIED: the published Host PID ${String(registry.hostPid)} matches ${String(candidates.length)} captured attempts`)
  }
  const winner = candidates[0]
  if (winner.birth !== publishedBirth) {
    throw new Error('PUBLIC_PAIR_NOT_VERIFIED: the published kernel birth is not the captured Host attempt birth')
  }
  if (pair.winner !== undefined && pair.winner !== winner) {
    throw new Error('PUBLIC_PAIR_NOT_VERIFIED: the batch resolved two different winners')
  }
  if (pair.pendingWinner !== undefined && pair.pendingWinner !== winner) {
    throw new Error('PUBLIC_PAIR_NOT_VERIFIED: the batch resolved two different pending winners')
  }
  if (publicIdentityState({ pid: winner.pid, birth: winner.birth, entry: 'local-host.mjs' }) !== 'alive') {
    throw new Error('PUBLIC_PAIR_NOT_VERIFIED: the published winner is not the captured live kernel process')
  }
  pair.pendingWinner = winner
  for (const handle of pair.handles) handle.host = winner
  return winner
}

function commitPublicPairWinner(pair) {
  const winner = pair.pendingWinner
  if (winner === undefined) throw new Error('PUBLIC_PAIR_NOT_VERIFIED: no pending published winner was resolved')
  if (pair.winner !== undefined && pair.winner !== winner) {
    throw new Error('PUBLIC_PAIR_NOT_VERIFIED: the batch committed two different winners')
  }
  pair.winner = winner
  winner.published = true
  winner.winner = true
  for (const handle of pair.handles) handle.host = winner
  return winner
}

async function waitForPublicHostRegistry(handle, timeoutMs = 180_000) {
  const registryPath = join(processScope.dir, 'instance.json')
  const launchPath = join(processScope.dir, 'launch.json')
  const started = Date.now()
  let lastMaterialError
  for (;;) {
    assertPublicAdmissionOpen(`${handle.label} public Host registry`)
    if (publicPathPresence(registryPath, 'public Host registry') === 'present'
      && publicPathPresence(launchPath, 'public Host launch') === 'present') {
      try {
        const files = readScopeFiles(scene.installation.dshHome, processScope.scopeId)
        if (files.registryMode !== 0o600 || files.launchMode !== 0o600) {
          throw new Error(`the public Host material is not 0600 (${String(files.registryMode)}/${String(files.launchMode)})`)
        }
        assertPublishedHostMatchesKernel(files.registry, 'public Host registry')
        if (handle.pair !== undefined) {
          const winner = bindPublicPairWinner(handle.pair, files.registry)
          assertPublicHostRecord(winner, files.registry, files.launch)
        } else {
          if (handle.host === undefined) throw new Error('the public Host row was not bound before its registry')
          assertPublicHostRecord(handle.host, files.registry, files.launch)
        }
        return { registry: files.registry, launch: files.launch, registryPath, launchPath }
      } catch (error) {
        lastMaterialError = error
      }
    }
    const state = await withProcessNativeOperation('public-daemon-registry-state', handle.launchId,
      () => handle.terminal.state()).catch(() => undefined)
    if (state !== undefined && state.exited !== null) {
      throw new Error(`the public CLI exited before its Host published registry material (exit=${JSON.stringify({ code: state.exited, signal: state.exit_signal ?? null })})`)
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`the public Host published no usable registry/launch material within ${String(timeoutMs)}ms${lastMaterialError === undefined ? '' : `: ${boundedError(lastMaterialError)}`}`)
    }
    await sleep(50)
  }
}

/**
 * Authenticate the public Host through the official `/connect` Cookie exchange
 * and Owner identity route. The Cookie is memory-only and never enters a
 * receipt. A transient route failure while the Host is still booting is retried
 * within the one bounded window; a dead/mismatched Host fails closed.
 */
/**
 * The PTY-free core authentication poll: real `/connect` Cookie exchange and
 * Owner identity route, with the caller's real producer terminal source. A
 * headless producer passes no `producerState` because its CLI may legitimately
 * finish while the already-captured detached Host authenticates.
 */
async function authenticatePublicHost(handle, registry, launch, timeoutMs = 120_000, options = {}) {
  const started = Date.now()
  let lastError
  for (;;) {
    if (options.allowClosed !== true) assertPublicAdmissionOpen(`${handle.label} public Host authentication`)
    try {
      const cookie = await exchangeCookie(registry.origin, launch)
      const response = await readAuthenticatedIdentity(registry.origin, cookie, 'public Host authentication')
      assertClientHostMatchesPublished(response.identity, registry, 'public Host authentication')
      assertPublishedHostMatchesKernel(registry, 'public Host authentication')
      return { identity: response.identity, authenticatedAt: now() }
    } catch (error) {
      lastError = error
      if (options.producerState !== undefined) {
        const state = await options.producerState()
        if (state !== undefined && state.exited !== null && state.exited !== undefined) {
          throw new Error(`${handle.label}: the public CLI exited during Host authentication (exit=${JSON.stringify(state.exited)})`)
        }
      }
      if (Date.now() - started >= timeoutMs) {
        throw new Error(`public Host authentication did not settle within ${String(timeoutMs)}ms: ${boundedError(lastError)}`)
      }
      await sleep(100)
    }
  }
}

async function waitForPublicHostAuthentication(handle, registry, launch, timeoutMs = 120_000, options = {}) {
  return await authenticatePublicHost(handle, registry, launch, timeoutMs, {
    ...options,
    producerState: async () => {
      if (handle.terminal === undefined) return { exited: null }
      const state = await withProcessNativeOperation('public-daemon-auth-state', handle.launchId,
        () => handle.terminal.state()).catch(() => undefined)
      if (state === undefined || state.exited === null) return { exited: null }
      return { exited: { code: state.exited, signal: state.exit_signal ?? null } }
    },
  })
}

/** Apply the existing offline-LLM stub to the disposable profile's own patch layer. */
function applyPublicProfileLlmPatch() {
  if (publicProfileLlmPatch !== undefined) return
  const patchPath = join(scene.installation.profileDir, 'cordis.patch.yml')
  // The packaged PATH workload already installs the REAL C1 provider route as
  // ordinary profile configuration. Appending the ordinary surface stub would
  // overwrite its agent-default-model row; the explicit workload keeps its own.
  if (nativeProcessWorkloadMode === 'host-default-environment') {
    publicProfileLlmPatch = { path: patchPath, previous: undefined, appended: false }
    return
  }
  const stub = readFileSync(scene.installation.surfaceLlm.patchPath, 'utf8')
  const previous = existsSync(patchPath)
    ? { bytes: readFileSync(patchPath), mode: statSync(patchPath).mode & 0o777 }
    : undefined
  const current = previous?.bytes.toString('utf8') ?? ''
  if (current.includes(scene.installation.surfaceLlm.stubPath)) {
    publicProfileLlmPatch = { path: patchPath, previous, appended: false }
    return
  }
  // An empty profile patch is the YAML `[]` flow document; a block sequence
  // after it is invalid YAML, so replace the empty document exactly like the
  // existing public smoke fixture does.
  const document = current.split('\n').filter(line => line.trim() !== '[]').join('\n').replace(/\s*$/u, '')
  writeFileSync(patchPath, `${document}${document === '' ? '' : '\n'}${stub}`, { mode: 0o600 })
  publicProfileLlmPatch = { path: patchPath, previous, appended: true }
}

/**
 * Create the ONE controlled Herdr executable + its real-argv log for one Pane
 * owner. The script bytes and the log format are the public-launch fixture's
 * existing contract: public callers keep their exact pane ids, paths and env.
 */
function prepareHerdrCliFixture(dir, paneId) {
  const binPath = join(dir, 'herdr-fake')
  const logPath = join(dir, 'herdr.log')
  writeFileSync(binPath, `#!/bin/sh
{
  printf '%s' "$PPID"
  for arg in "$@"; do printf '\\t%s' "$arg"; done
  printf '\\n'
} >> "$HERDR_FAKE_LOG"
`, { mode: 0o700 })
  writeFileSync(logPath, '', { mode: 0o600, flag: 'wx' })
  return {
    paneId,
    binPath,
    socketPath: join(dir, 'herdr.sock'),
    logPath,
    env: {
      HERDR_ENV: '1',
      HERDR_PANE_ID: paneId,
      HERDR_BIN_PATH: binPath,
      HERDR_SOCKET_PATH: join(dir, 'herdr.sock'),
      HERDR_FAKE_LOG: logPath,
    },
  }
}

/** Create the controlled Herdr executable + its real-argv log for one launch. */
function preparePublicHerdr(clientDir, label) {
  return prepareHerdrCliFixture(clientDir, `public-${label}-${String(publicLaunchSequence)}`)
}

function publicCliArgs(message, profileName) {
  const args = message.args ?? {}
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON args must be an object')
  }
  const argv = []
  if (args.session !== undefined) {
    if (typeof args.session !== 'string' || args.session === '') {
      throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON session must be a non-empty string')
    }
    argv.push('--session', args.session)
  }
  if (args.continue !== undefined) {
    if (args.continue !== true) throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON continue may only be true')
    argv.push('-c')
  }
  if (args.preset !== undefined) {
    if (typeof args.preset !== 'string' || args.preset === '') {
      throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON preset must be a non-empty string')
    }
    argv.push('--preset', args.preset)
  }
  return { argv: ['--profile', profileName, ...argv], args }
}

function assertPublicLaunchInputs(message) {
  const label = message.label
  if (typeof label !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u.test(label)) {
    throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON label must be a path-safe lowercase component')
  }
  if (publicLaunches.some(handle => handle.label === label)) {
    throw new Error(`START_PUBLIC_DAEMON: the launch label ${label} is already registered in this Scene`)
  }
  const profile = message.profile ?? 'pi-tui'
  if (typeof profile !== 'string' || !/^[a-z0-9][a-z0-9-]{0,40}$/u.test(profile)) {
    throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON profile must be a public profile name')
  }
  if (message.backend !== undefined && !PUBLIC_DAEMON_BACKENDS.has(message.backend)) {
    throw new Error(`INPUT_UNQUALIFIED: START_PUBLIC_DAEMON backend must be one of ${[...PUBLIC_DAEMON_BACKENDS].map(value => JSON.stringify(value)).join(', ')}`)
  }
  if (message.alias !== undefined && (typeof message.alias !== 'string' || !/^[a-z0-9][a-z0-9-]{0,40}$/u.test(message.alias))) {
    throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON alias must be a public profile name')
  }
  const cols = message.cols ?? 140
  const rows = message.rows ?? 40
  if (!Number.isInteger(cols) || cols < 20 || cols > 400) throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON cols must be an integer in 20..400')
  if (!Number.isInteger(rows) || rows < 10 || rows > 200) throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON rows must be an integer in 10..200')
  const surface = message.surface ?? 'chat'
  if (surface !== 'chat' && surface !== 'workspace') {
    throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON surface must be chat or workspace')
  }
  const ownWorkspace = message.ownWorkspace === true
  if (message.ownWorkspace !== undefined && message.ownWorkspace !== true) {
    throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON ownWorkspace may only be true when set')
  }
  if (ownWorkspace && (profile !== 'pi-tui' || message.alias !== undefined || message.backend !== 'daemon'
    || surface !== 'chat' || message.replayCommand !== undefined)) {
    throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON ownWorkspace requires one canonical daemon/chat launch without alias or replay')
  }
  return { label, profile, alias: message.alias, cols, rows, surface, ownWorkspace }
}

/**
 * No foreign/live public Host may own the fresh process scope before a cold
 * start. The global scan is a witness only: an unreadable same-user Node
 * process is `OBSERVATION_UNQUALIFIED`, never silently skipped.
 */
function livePublicHostPids() {
  const obs = requirePublicObservation('public global Host scan')
  const listing = obs.allPids()
  if (listing.kind !== 'ok') {
    throw new Error(`PUBLIC_COLD_SCAN_UNKNOWN: the global pid enumeration is ${listing.kind}/${String(listing.code)}`)
  }
  const entry = publicInstalledEntry('local-host.mjs')
  const home = scene.installation.dshHome
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  const nodeName = scene.installation.dshInvocation[0].split('/').at(-1)
  const knownHostPids = new Set(publicHosts.map(host => host.pid))
  const pids = []
  for (const pid of listing.pids) {
    if (pid === process.pid) continue
    const light = obs.basic(pid)
    if (light.kind === 'gone') continue
    if (light.kind !== 'ok') {
      throw new Error(`PUBLIC_COLD_SCAN_UNKNOWN: PID ${String(pid)} is unreadable (${light.code})`)
    }
    if (uid !== undefined && light.uid !== uid) continue
    // Linux comm is mutable and cannot prove a non-target executable. The
    // qualified Darwin path keeps its existing advisory prefilter; Linux is
    // classified by the actual detached leader + argv entry + capture below.
    if (process.platform === 'darwin'
      && !knownHostPids.has(pid)
      && light.name !== nodeName
      && light.name !== 'node') continue
    const identity = obs.observe(pid)
    if (identity.kind === 'gone') continue
    if (identity.kind !== 'alive') {
      throw new Error(`PUBLIC_COLD_SCAN_UNKNOWN: PID ${String(pid)} identity is unreadable (${String(identity.code)})`)
    }
    // A public Host candidate is always its own detached group/session leader.
    // A non-leader Node process is positively not a Host candidate.
    if (identity.pgid !== pid || identity.sid !== pid) continue
    const argv = obs.argvEntry(pid)
    if (argv.kind === 'gone') continue
    if (argv.kind !== 'ok') {
      throw new Error(`PUBLIC_COLD_SCAN_UNKNOWN: PID ${String(pid)} argv is unreadable (${argv.code})`)
    }
    if (argv.entry !== entry) continue
    const captured = obs.capture(pid, { entry, home, uid, requireEnv: true })
    if (captured.kind === 'captured') {
      pids.push({ pid, birth: captured.process.birth })
      continue
    }
    if (captured.kind === 'unknown') {
      throw new Error(`PUBLIC_COLD_SCAN_UNKNOWN: PID ${String(pid)} did not admit (${captured.code})`)
    }
  }
  return pids
}

/**
 * The current scope's real surface-Client observation. A surface Client holds
 * no qualification seat and is not a detached group leader, so it needs its
 * own exact installed-entry/private-home identity filter over the SAME public
 * process observer. An unreadable same-user candidate is unknown, never absent.
 */
function livePublicClientPids() {
  const obs = requirePublicObservation('public global Client scan')
  const listing = obs.allPids()
  if (listing.kind !== 'ok') {
    throw new Error(`PUBLIC_CLIENT_SCAN_UNKNOWN: the global pid enumeration is ${listing.kind}/${String(listing.code)}`)
  }
  const entry = publicInstalledEntry('local-client.mjs')
  const home = scene.installation.dshHome
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  const pids = []
  for (const pid of listing.pids) {
    if (pid === process.pid) continue
    const light = obs.basic(pid)
    if (light.kind === 'gone') continue
    if (light.kind !== 'ok') {
      throw new Error(`PUBLIC_CLIENT_SCAN_UNKNOWN: PID ${String(pid)} is unreadable (${String(light.code)})`)
    }
    if (uid !== undefined && light.uid !== uid) continue
    const identity = obs.observe(pid)
    if (identity.kind === 'gone') continue
    if (identity.kind !== 'alive') {
      throw new Error(`PUBLIC_CLIENT_SCAN_UNKNOWN: PID ${String(pid)} identity is unreadable (${String(identity.code)})`)
    }
    const argv = obs.argvEntry(pid)
    if (argv.kind === 'gone') continue
    if (argv.kind === 'ok') {
      // No/nonabsolute/different argv[1] is positively unrelated to the exact
      // reserved installed Client entry.
      if (argv.entry !== entry) continue
    } else if (argv.kind === 'unknown' && argv.code === 'ENTRY_UNREADABLE') {
      // ENTRY_UNREADABLE means an absolute argv[1] whose canonicalization
      // failed and carries the raw argv. Only the exact reserved absolute
      // entry is a plausible target; any other invalid absolute entry is
      // positively unrelated. The plausible target still goes through the
      // full capture/admission and remains unknown on failure.
      const raw = argv.argv
      if (!Array.isArray(raw)) {
        throw new Error(`PUBLIC_CLIENT_SCAN_UNKNOWN: PID ${String(pid)} ENTRY_UNREADABLE carries no argv`)
      }
      if (raw[1] !== entry) continue
    } else {
      throw new Error(`PUBLIC_CLIENT_SCAN_UNKNOWN: PID ${String(pid)} argv is unreadable (${String(argv.code)})`)
    }
    const captured = obs.capture(pid, { entry, home, uid, requireEnv: true })
    if (captured.kind === 'captured') {
      pids.push({ pid, birth: captured.process.birth, entry: 'local-client.mjs' })
      continue
    }
    if (captured.kind === 'unknown') {
      throw new Error(`PUBLIC_CLIENT_SCAN_UNKNOWN: PID ${String(pid)} did not admit (${captured.code})`)
    }
  }
  return pids
}

/** The real profile-scoped admin seat descriptor (same primitives as the product). */
function adminSeatDescriptor(scopeId) {
  if (process.platform === 'linux') {
    return { kind: 'linux-abstract', name: `${INDEPENDENT_ADMIN_SEAT_PREFIX}${scopeId.slice(0, 40)}` }
  }
  if (process.platform === 'darwin') {
    const hostSeat = hostSeatDescriptor(scopeId)
    return { kind: 'darwin-file', path: join(dirname(hostSeat.path), `seat-admin-${scopeId}.lock`) }
  }
  throw new Error(`no admin seat descriptor is implemented for ${process.platform}`)
}

/**
 * The already-computed scope fact must contain no live surface Client outside
 * the management owner. This is the single result-boundary consumption.
 */
function assertNoLiveSurfaceClients(scope, reason) {
  if (scope.liveClients.length > 0) {
    throw new Error(`${reason}: live surface Client(s) exist outside the management owner: ${JSON.stringify(scope.liveClients)}`)
  }
}

/**
 * The independent Scene's terminal scope: no live surface Client and the real
 * admin kernel seat free. Used at the normal pre-root FINALIZE cut and the
 * abnormal pre-root cleanup cut; it never signals or reclaims a Client.
 */
async function assertIndependentSceneTerminalScope(reason) {
  assertNoLiveSurfaceClients({ liveClients: livePublicClientPids() }, reason)
  const adminSeat = adminSeatDescriptor(processScope.scopeId)
  if (await hostSeatHeld(adminSeat, `${reason} independent admin seat`)) {
    throw new Error(`${reason}: the independent admin seat is still held by the kernel`)
  }
}

/**
 * The exact product Linux unit name: the real profile slug plus the first 16
 * characters of the canonical scope. Keep this identical to
 * src/app/remote-process/local-host-manager.ts buildUnitName/profileUnitSlug;
 * this is a read-only qualification check, never a second unit authority.
 */
function publicProfileUnitName(profile, scopeId) {
  let slug = ''
  for (const character of profile) slug += /[A-Za-z0-9_.-]/u.test(character) ? character : '_'
  if (slug === '') slug = 'profile'
  if (!/[A-Za-z0-9]/u.test(slug[0])) slug = `p${slug}`
  if (slug.length > 32) slug = slug.slice(0, 32)
  return `dsh-pi-tui@${slug}-${scopeId.slice(0, 16)}.service`
}

/**
 * The product's read-only unit-directory inspection: follow the real account
 * home and each existing component, return undefined only when a component is
 * ENOENT, and fail closed on any unreadable/non-directory component. The exact
 * unit file is lstat'ed: only ENOENT is proven absence; any other error is
 * unknown.
 */
function inspectPublicProfileUnit(profile, scopeId) {
  const home = realpathSync(userInfo().homedir)
  if (!statSync(home).isDirectory()) {
    throw new Error('PUBLIC_COLD_UNIT_UNKNOWN: the account home is not a directory')
  }
  let current = home
  for (const component of ['.config', 'systemd', 'user']) {
    const next = join(current, component)
    let real
    try {
      real = realpathSync(next)
    } catch (error) {
      if (error.code === 'ENOENT') return { kind: 'absent', dir: undefined }
      throw new Error(`PUBLIC_COLD_UNIT_UNKNOWN: the unit directory ${component} is not readable`)
    }
    if (!statSync(real).isDirectory()) {
      throw new Error(`PUBLIC_COLD_UNIT_UNKNOWN: the unit directory ${component} is not a directory`)
    }
    current = next
  }
  const unitName = publicProfileUnitName(profile, scopeId)
  const filePath = join(current, unitName)
  try {
    lstatSync(filePath)
  } catch (error) {
    if (error.code === 'ENOENT') return { kind: 'absent', dir: current, unitName, filePath }
    throw new Error(`PUBLIC_COLD_UNIT_UNKNOWN: the unit path is not accessible: ${filePath}`)
  }
  return { kind: 'exists', dir: current, unitName, filePath }
}

/** The product's exact macOS LaunchAgent label for one scope. */
function publicProfileLaunchAgentLabel(scopeId) {
  return `com.xmoon.dsh-pi-tui.${scopeId.slice(0, 40)}`
}

/**
 * Read-only inspection of THIS Profile's installed service definition. Only
 * ENOENT proves absence; an existing (even foreign/broken) file makes the basic
 * process qualification inapplicable. No manager command is invoked.
 */
function inspectPublicProfileService(profile, scopeId) {
  if (process.platform === 'darwin') {
    const home = realpathSync(userInfo().homedir)
    if (!statSync(home).isDirectory()) {
      throw new Error('PUBLIC_COLD_UNIT_UNKNOWN: the account home is not a directory')
    }
    const label = publicProfileLaunchAgentLabel(scopeId)
    const dir = join(home, 'Library', 'LaunchAgents')
    const filePath = join(dir, `${label}.plist`)
    let real
    try {
      real = realpathSync(dir)
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { kind: 'absent', manager: 'launchd', label, dir, filePath }
      }
      throw new Error('PUBLIC_COLD_UNIT_UNKNOWN: the LaunchAgents directory is not readable')
    }
    if (!statSync(real).isDirectory()) {
      throw new Error('PUBLIC_COLD_UNIT_UNKNOWN: the LaunchAgents path is not a directory')
    }
    try {
      lstatSync(filePath)
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { kind: 'absent', manager: 'launchd', label, dir, filePath }
      }
      throw new Error('PUBLIC_COLD_UNIT_UNKNOWN: the LaunchAgent path is not accessible')
    }
    return { kind: 'exists', manager: 'launchd', label, dir, filePath }
  }
  const unit = inspectPublicProfileUnit(profile, scopeId)
  return { ...unit, manager: 'systemd' }
}

async function assertPublicColdStartOwnership(label, profile) {
  if (processScope === undefined) throw new Error(`${label}: the process scope is not recorded`)
  await assertSceneHostSeatFree(`${label}: cold Host seat`)
  await assertClientSeatFree(scene.installation, processScope.scopeId, `${label}: cold qualification seat`)
  for (const name of ['instance.json', 'launch.json']) {
    if (publicPathPresence(join(processScope.dir, name), `${label}: cold material`) !== 'absent') {
      throw new Error(`${label}: a cold start found existing/unknown public Host material ${name}`)
    }
  }
  const liveHosts = livePublicHostPids()
  if (liveHosts.length > 0) {
    throw new Error(`${label}: a cold start found a live public Host for this scope: ${JSON.stringify(liveHosts)}`)
  }
  const service = inspectPublicProfileService(profile, processScope.scopeId)
  if (service.kind === 'exists') {
    throw new Error(`${label}: a cold start found the actual account-home service definition ${service.filePath}`)
  }
  appendNote('public-cold-unit-absent', {
    path: service.filePath ?? null,
    unitName: service.unitName ?? service.label ?? publicProfileUnitName(profile, processScope.scopeId),
    profile,
    manager: 'process',
  })
}

/** The warm path may only reuse the SAME registered, authenticated, live Host. */
async function findWarmPublicHost(label) {
  const candidates = publicHosts.filter(host => host.reclaimed !== true
    && host.winner === true
    && host.instanceId !== undefined
    && host.authenticatedAt !== undefined)
  if (candidates.length !== 1) {
    throw new Error(`${label}: a warm launch requires exactly one registered authenticated Host, found ${String(candidates.length)}`)
  }
  const host = candidates[0]
  if (publicIdentityState(host) !== 'alive') {
    throw new Error(`${label}: the registered warm Host is not the same live kernel process`)
  }
  const files = readScopeFiles(scene.installation.dshHome, processScope.scopeId)
  if (files.registryMode !== 0o600 || files.launchMode !== 0o600) {
    throw new Error(`${label}: the warm Host material is not 0600 (${String(files.registryMode)}/${String(files.launchMode)})`)
  }
  assertPublicHostRecord(host, files.registry, files.launch)
  assertPublishedHostMatchesKernel(files.registry, `${label}: warm published Host`)
  const ownerLaunch = publicLaunches.find(handle => handle.host === host && handle.terminal !== undefined)
  if (ownerLaunch === undefined) throw new Error(`${label}: the warm Host has no owning public launch`)
  await waitForPublicHostAuthentication(ownerLaunch, files.registry, files.launch, 30_000)
  return host
}

/** Register one REAL captured public Host attempt in the single scope ledger. */
function registerPublicHostCandidate(hostChild, handle, edge) {
  if (publicHosts.some(host => host.pid === hostChild.pid && host.birth === hostChild.birth)) {
    throw new Error(`START_PUBLIC_DAEMON: the public Host candidate ${String(hostChild.pid)} was registered twice`)
  }
  const host = {
    pid: hostChild.pid,
    birth: hostChild.birth,
    instanceId: undefined,
    reservedProfile: handle.profile,
    scopeId: processScope.scopeId,
    buildId: processScope.buildId,
    origin: undefined,
    protocol: undefined,
    bundleVersion: undefined,
    dshVersion: undefined,
    schema: undefined,
    pgid: hostChild.pgid,
    sid: hostChild.sid,
    ppidAtCapture: hostChild.ppid,
    parentBirthAtCapture: hostChild.parentBirth,
    officialProfile: hostChild.officialProfile,
    officialAnchor: hostChild.officialAnchor,
    tty: hostChild.tty,
    attemptByLaunchId: handle.launchId,
    pairId: handle.pair?.pairId ?? null,
    edge,
    published: false,
    winner: false,
    settled: false,
    registeredAt: now(),
    reclaimed: false,
    normalStop: false,
  }
  publicHosts.push(host)
  handle.hostCandidate = host
  return host
}

async function handleStartPublicDaemon(message) {
  return await startPublicLaunch(message, undefined)
}

/** The pair operation accepts only two cold daemon launches in this one Scene. */
function assertPublicColdPairInputs(message) {
  if (!Array.isArray(message.launches) || message.launches.length !== 2) {
    throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON_COLD_PAIR requires exactly two launches')
  }
  const labels = new Set()
  return message.launches.map(launch => {
    if (launch === null || typeof launch !== 'object' || Array.isArray(launch)) {
      throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON_COLD_PAIR launches must be objects')
    }
    if (typeof launch.label !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u.test(launch.label)) {
      throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON_COLD_PAIR labels must be path-safe lowercase components')
    }
    if (labels.has(launch.label)) throw new Error('INPUT_UNQUALIFIED: the two cold launches need distinct labels')
    labels.add(launch.label)
    if (launch.backend !== 'daemon') throw new Error('INPUT_UNQUALIFIED: the cold pair needs an explicit daemon backend')
    if (launch.profile !== undefined && launch.profile !== 'pi-tui') {
      throw new Error('INPUT_UNQUALIFIED: the cold pair only qualifies the canonical pi-tui profile')
    }
    for (const key of ['alias', 'args', 'replayCommand', 'herdr', 'loaderDump', 'ownWorkspace']) {
      if (launch[key] !== undefined) throw new Error(`INPUT_UNQUALIFIED: the cold pair does not accept ${key}`)
    }
    if (launch.surface !== undefined && launch.surface !== 'chat') {
      throw new Error('INPUT_UNQUALIFIED: the cold pair starts on the ordinary composer')
    }
    return {
      label: launch.label,
      backend: 'daemon',
      profile: 'pi-tui',
      cols: launch.cols ?? 140,
      rows: launch.rows ?? 40,
      surface: 'chat',
    }
  })
}

/**
 * The unpublished contender is settled only by its own kernel terminal and
 * empty group; the winner's registry/seat/material are never inspected or
 * removed here.
 */
async function settlePublicPairLosers(pair) {
  if (pair.winner === undefined) throw new Error('PUBLIC_PAIR_NOT_VERIFIED: no published winner to keep')
  for (const handle of pair.handles) {
    const candidate = handle.hostCandidate
    if (candidate === undefined || candidate === pair.winner) continue
    if (candidate.settled === true) continue
    const started = Date.now()
    for (;;) {
      const state = publicIdentityState({ pid: candidate.pid, birth: candidate.birth, entry: 'local-host.mjs' })
      if (state === 'gone' || state === 'reused') {
        const members = kernelGroupLiveMemberPids(processKernelReaders(), candidate.pid, 'cold-pair loser group')
        if (members.length > 0) {
          throw new Error(`PUBLIC_PAIR_NOT_VERIFIED: the unpublished contender group still has live members: ${JSON.stringify(members)}`)
        }
        candidate.settled = true
        candidate.terminalOutcome = 'candidate-exited'
        appendNote('public-daemon-loser-settled', { pid: candidate.pid, birth: candidate.birth, winnerPid: pair.winner.pid })
        syncPublicLaunchReceipt()
        break
      }
      if (state === 'unknown') {
        throw new Error('PUBLIC_PAIR_NOT_VERIFIED: the unpublished contender kernel identity is unknown')
      }
      if (Date.now() - started >= 30_000) {
        throw new Error(`PUBLIC_PAIR_NOT_VERIFIED: the unpublished contender PID ${String(candidate.pid)} is still live`)
      }
      await sleep(20)
    }
  }
  return true
}

async function handleStartPublicDaemonColdPair(message) {
  assertNoIndependentDaemonMode('START_PUBLIC_DAEMON_COLD_PAIR')
  requireProcessScene('START_PUBLIC_DAEMON_COLD_PAIR')
  assertLifecycleOpen('START_PUBLIC_DAEMON_COLD_PAIR')
  requirePublicObservation('START_PUBLIC_DAEMON_COLD_PAIR')
  const launches = assertPublicColdPairInputs(message)
  if (publicLaunches.some(launch => launch.closed !== true)
    || publicHosts.some(host => host.reclaimed !== true)) {
    throw new Error('START_PUBLIC_DAEMON_COLD_PAIR: a cold pair needs a fresh Scene without live public launches/Hosts')
  }
  const pair = {
    pairId: `public-cold-pair-${String(++publicLaunchSequence)}`,
    admissionOpen: true,
    handles: [],
    winner: undefined,
    authentication: undefined,
    loserSettled: undefined,
  }
  publicActivePair = pair
  try {
    await assertPublicColdStartOwnership('cold-pair', 'pi-tui')
    const results = await Promise.allSettled(launches.map(launch => startPublicLaunch(launch, pair)))
    const failures = results.filter(result => result.status === 'rejected')
    if (failures.length > 0) {
      pair.admissionOpen = false
      const details = failures.map(result => boundedErrorText(result.reason))
      appendNote('public-cold-pair-failed', { details })
      throw new AggregateError(
        failures.map(result => result.reason),
        `START_PUBLIC_DAEMON_COLD_PAIR: ${String(failures.length)} cold producer(s) failed: ${details.join(' | ')}`,
      )
    }
    if (pair.winner === undefined) throw new Error('START_PUBLIC_DAEMON_COLD_PAIR: no published winner was resolved')
    if (pair.handles.length !== 2) throw new Error('START_PUBLIC_DAEMON_COLD_PAIR: both launches must be registered')
    pair.loserSettled ??= settlePublicPairLosers(pair)
    await pair.loserSettled
    const facts = results.map(result => result.value)
    for (const handle of pair.handles) {
      if (handle.readyAt === undefined) throw new Error(`START_PUBLIC_DAEMON_COLD_PAIR: ${handle.label} did not reach ready`)
      if (handle.host !== pair.winner) throw new Error(`START_PUBLIC_DAEMON_COLD_PAIR: ${handle.label} did not share the winner`)
      if (handle.hostCandidate !== pair.winner && handle.hostCandidate?.settled !== true) {
        throw new Error(`START_PUBLIC_DAEMON_COLD_PAIR: ${handle.label} contender did not settle`)
      }
    }
    return {
      pairId: pair.pairId,
      winner: publicDaemonHostFacts(pair.winner),
      launches: facts,
    }
  } finally {
    pair.admissionOpen = false
    publicActivePair = undefined
    syncPublicLaunchReceipt()
    writeReceipt({
      publicColdPair: {
        pairId: pair.pairId,
        launchIds: pair.handles.map(handle => handle.launchId),
        winnerPid: pair.winner?.pid ?? null,
        winnerBirth: pair.winner?.birth ?? null,
        winnerInstanceId: pair.winner?.instanceId ?? null,
        attempts: pair.handles.map(handle => handle.hostCandidate === undefined ? null : {
          pid: handle.hostCandidate.pid,
          birth: handle.hostCandidate.birth,
          winner: handle.hostCandidate === pair.winner,
          settled: handle.hostCandidate.settled === true,
          registryAbsentBefore: handle.registryAbsentBefore === true,
          registryAbsentAfter: handle.registryAbsentAfter === true,
          shellTty: handle.shellTty === undefined ? null : {
            platform: handle.shellTty.platform,
            device: handle.shellTty.platform === 'darwin' ? handle.shellTty.eTdev : handle.shellTty.ttyNr,
          },
        }),
      },
    })
  }
}

/**
 * The native public producer route, decided from REAL manager and material
 * facts only. A live detached public Host already registered by this Scene
 * always wins (the product authenticates and reuses it before manager work);
 * otherwise a native Process Scene with this run's reservation is either a
 * managed-active attach or a cold start through this run's installed inactive
 * unit. A reserved-but-absent service keeps the ordinary detached branch.
 */
async function probeNativePublicRoute() {
  if (publicHosts.some(host => host.winner === true && host.reclaimed !== true)) {
    return { mode: 'detached' }
  }
  if (!isNativeScene() || nativeRuntime?.reservation === undefined) return { mode: undefined }
  const runtime = nativeRuntime
  if (runtime.record === undefined) throw new Error('START_PUBLIC_DAEMON: the native reservation record is missing')
  const inspection = await runtime.adapter.inspectManagedService(runtime.reservation)
  const observation = classifyManagedInspection({
    reservation: runtime.reservation,
    history: { everObservedInstalled: runtime.record.everObservedInstalled === true },
    inspection,
    kernel: inspection.mainPid === null ? null : nativeKernelFacts(inspection.mainPid),
    verifiedAt: now(),
  })
  if (observation.state === 'reserved-but-absent' || observation.state === 'removed') return { mode: 'detached' }
  if (observation.state === 'installed-inactive') return { mode: 'cold' }
  if (observation.state !== 'managed-active' || observation.mainPid === null) {
    throw new Error(`START_PUBLIC_DAEMON: the native managed service is not a usable public route (${observation.state}: ${String(observation.reason)})`)
  }
  const kernel = readKernelProcess(observation.mainPid)
  if (kernel.kind !== 'alive') {
    throw new Error('START_PUBLIC_DAEMON: the managed Host MainPID is not the live kernel process')
  }
  const files = readScopeFiles(scene.installation.dshHome, processScope.scopeId)
  if (files.registryMode !== 0o600 || files.launchMode !== 0o600) {
    throw new Error('START_PUBLIC_DAEMON: the managed Host material is not 0600')
  }
  if (files.registry.hostPid !== observation.mainPid
    || files.registry.scopeId !== processScope.scopeId
    || files.registry.buildId !== processScope.buildId) {
    throw new Error('START_PUBLIC_DAEMON: the managed Host material does not name this run scope/build')
  }
  assertPublishedHostMatchesKernel(files.registry, 'START_PUBLIC_DAEMON native Host')
  const identity = kernel.identity
  const host = {
    pid: observation.mainPid,
    birth: serializeKernelIdentity(identity),
    native: true,
    instanceId: files.registry.instanceId,
    scopeId: processScope.scopeId,
    buildId: processScope.buildId,
    origin: files.registry.origin,
    protocol: files.registry.protocol,
    bundleVersion: files.registry.bundleVersion,
    dshVersion: files.registry.dshVersion,
    schema: files.registry.schema,
    pgid: identity.pgid,
    sid: identity.sid,
    ppidAtCapture: identity.ppid,
    parentBirthAtCapture: null,
    officialProfile: processEnvironmentValue(observation.mainPid, 'SPLIT_PROCESS_PROFILE') ?? null,
    officialAnchor: processEnvironmentValue(observation.mainPid, 'SPLIT_PROCESS_DSH_ANCHOR') ?? null,
    reservedProfile: 'pi-tui',
    registryPath: files.registryPath,
    launchPath: files.launchPath,
    registeredAt: now(),
    published: false,
    winner: false,
    settled: false,
    reclaimed: false,
    normalStop: false,
    edge: 'native-manager-main-pid',
  }
  return { mode: 'warm', host }
}

/** The one native cold-start admission: the run-owned inactive unit may start. */
async function assertNativePublicColdAdmission(label) {
  await assertSceneHostSeatFree(`${label}: native cold Host seat`)
  await assertClientSeatFree(scene.installation, processScope.scopeId, `${label}: native cold qualification seat`)
  for (const name of ['instance.json', 'launch.json']) {
    if (publicPathPresence(join(processScope.dir, name), `${label}: native cold material`) !== 'absent') {
      throw new Error(`${label}: a native cold start found existing/unknown public Host material ${name}`)
    }
  }
  if (publicHosts.some(host => host.reclaimed !== true)) {
    throw new Error(`${label}: a native cold start found another registered public Host row`)
  }
  const liveHosts = livePublicHostPids()
  if (liveHosts.length > 0) {
    throw new Error(`${label}: a native cold start found a live Host for this scope: ${JSON.stringify(liveHosts)}`)
  }
  appendNote('native-public-cold-unit', {
    unitName: nativeRuntime?.reservation?.unitName ?? null,
    unitPath: nativeRuntime?.reservation?.unitPath ?? null,
  })
}

/**
 * The unexpected-detached-child guard: a native cold public start must be
 * performed by the manager, never by a Client fallback. A real detached child
 * is captured in the ledger and fails the start.
 */
function assertNoDetachedNativeFallback(handle, label) {
  if (handle.client === undefined) return
  const scan = scanPublicProcessTree(handle.client.pid, 'local-host.mjs', `${label} native fallback scan`, {
    expectedEntry: publicInstalledEntry('local-host.mjs'),
    receiptEntry: 'local-host.mjs',
    profile: handle.profile,
    parentPid: handle.client.pid,
    parentBirth: handle.client.birth,
    tty: { kind: 'detached' },
    groupLeader: true,
    forbidEnv: ['DSH_PI_TUI_BACKEND'],
  })
  if (scan.kind === 'found') {
    registerPublicHostCandidate(scan.process, handle, 'unexpected-native-detached-child')
    throw new Error(`${label}: the native public start spawned an unexpected detached Host child (PID ${String(scan.process.pid)})`)
  }
}

/**
 * Wait for the real manager to run this run's unit and publish the
 * authenticated identity. The Host is never expected as a Client child and no
 * detached `publicHosts` winner is written; the one authoritative fact is the
 * manager's MainPID plus the fresh authenticated registry/kernel identity.
 */
async function waitForNativePublicHost(handle, label, timeoutMs = 180_000) {
  const runtime = requireNativeRuntime(label)
  const started = Date.now()
  let lastState = 'not-observed'
  let lastReason = null
  for (;;) {
    assertPublicAdmissionOpen(label)
    assertNoDetachedNativeFallback(handle, label)
    const inspection = await runtime.adapter.inspectManagedService(runtime.reservation)
    const observation = classifyManagedInspection({
      reservation: runtime.reservation,
      history: { everObservedInstalled: runtime.record?.everObservedInstalled === true },
      inspection,
      kernel: inspection.mainPid === null ? null : nativeKernelFacts(inspection.mainPid),
      verifiedAt: now(),
    })
    lastState = observation.state
    lastReason = observation.reason
    if (observation.state === 'managed-active' && observation.mainPid !== null) {
      const kernel = readKernelProcess(observation.mainPid)
      if (kernel.kind === 'alive') {
        handle.host = {
          pid: observation.mainPid,
          birth: serializeKernelIdentity(kernel.identity),
          native: true,
          instanceId: undefined,
          scopeId: processScope.scopeId,
          buildId: processScope.buildId,
          pgid: kernel.identity.pgid,
          sid: kernel.identity.sid,
          ppidAtCapture: kernel.identity.ppid,
          parentBirthAtCapture: null,
          officialProfile: processEnvironmentValue(observation.mainPid, 'SPLIT_PROCESS_PROFILE') ?? null,
          officialAnchor: processEnvironmentValue(observation.mainPid, 'SPLIT_PROCESS_DSH_ANCHOR') ?? null,
          reservedProfile: handle.profile,
          registeredAt: now(),
          published: false,
          winner: false,
          settled: false,
          reclaimed: false,
          normalStop: false,
          edge: 'native-manager-main-pid',
        }
        return handle.host
      }
    }
    const state = await withProcessNativeOperation('public-daemon-native-state', handle.launchId,
      () => handle.terminal.state()).catch(() => undefined)
    if (state !== undefined && state.exited !== null) {
      throw new Error(`${label}: the public CLI exited before the managed Host became active (exit=${JSON.stringify(state.exited)})`)
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the managed Host never became active within ${String(timeoutMs)}ms (${lastState}: ${String(lastReason)})`)
    }
    await sleep(50)
  }
}

/**
 * Bind the already-captured native Host row to the real published registry and
 * authenticated identity, then re-prove the manager still runs that same PID.
 */
async function completeNativePublicHost(handle, label) {
  const host = handle.host
  if (host === undefined) throw new Error(`${label}: the native Host row was not bound before its material`)
  const material = await waitForPublicHostRegistry(handle)
  const authentication = await waitForPublicHostAuthentication(handle, material.registry, material.launch)
  host.instanceId = material.registry.instanceId
  host.origin = material.registry.origin
  host.protocol = material.registry.protocol
  host.bundleVersion = material.registry.bundleVersion
  host.dshVersion = material.registry.dshVersion
  host.schema = material.registry.schema
  host.registryPath = material.registryPath
  host.launchPath = material.launchPath
  host.authenticatedAt = authentication.authenticatedAt
  host.identity = authentication.identity
  // Fold the authenticated Host into the ONE native record through the same
  // status-derived identity path every later observation uses. This is also the
  // durable fact an external probe reads at the managed-attached checkpoint.
  const verified = await observeNativeService({ runStatus: true })
  if (verified.observation.state !== 'managed-active'
    || verified.observation.mainPid !== host.pid
    || verified.observation.authenticatedHostReady !== true) {
    throw new Error(`${label}: the manager observation does not match the authenticated native Host (${verified.observation.state}/${String(verified.observation.reason)})`)
  }
  appendNote('native-public-host-authenticated', {
    launchId: handle.launchId,
    hostPid: host.pid,
    hostBirth: host.birth,
    instanceId: host.instanceId,
    unitName: verified.reservation.unitName,
    mainPid: verified.observation.mainPid,
  })
  return { material, authentication, observation: verified.observation }
}

/**
 * The warm native attach: the managed Host already exists, so the Client must
 * reach a usable surface without starting a Host. A real Client/CLI exit is a
 * product refusal result (the caller returns it as facts); an unexpected new
 * detached child is a real failure.
 */
async function waitForNativeReuseSurfaceOrExit(handle, label, surface, timeoutMs = 180_000) {
  const started = Date.now()
  for (;;) {
    assertPublicAdmissionOpen(label)
    assertNoDetachedNativeFallback(handle, label)
    const state = await withProcessNativeOperation('public-daemon-native-reuse-state', handle.launchId,
      () => handle.terminal.state()).catch(() => undefined)
    if (state !== undefined && state.exited !== null) {
      const text = await withProcessNativeOperation('public-daemon-native-reuse-text', handle.launchId,
        () => handle.terminal.text({ full: true })).catch(() => '')
      return { kind: 'exit', exit: { code: state.exited, signal: state.exit_signal ?? null }, text }
    }
    const frame = await withProcessNativeOperation('public-daemon-native-reuse-frame', handle.launchId,
      () => handle.terminal.text({ full: false })).catch(() => '')
    if (surface === 'workspace') {
      if (frame.includes('Choose workspace') || frame.includes('Sessions')) {
        return { kind: 'surface', surface: { marker: 'workspace', typed: false, cleared: true, frame } }
      }
    } else if (publicComposerVisible(frame)) {
      return { kind: 'surface', surface: await waitForPublicUsableSurface(handle, `${label} reused native surface`) }
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the warm native Client neither reached a usable surface nor exited within ${String(timeoutMs)}ms; last=${JSON.stringify(frame.slice(-1200))}`)
    }
    await sleep(50)
  }
}

/** The one external managed-attached kill checkpoint. */
async function nativeAttachedCheckpoint(handle, label) {
  if (nativeAttachedProbeDelivered) return
  if (process.env.SPLIT_VITEST_PROCESS_PROBE_POINT !== 'managed-host-client-attached') return
  nativeAttachedProbeDelivered = true
  await processProbeHold('managed-host-client-attached', {
    launchId: handle.launchId,
    label,
    cliPid: handle.cli?.pid ?? null,
    cliBirth: handle.cli?.birth ?? null,
    clientPid: handle.client?.pid ?? null,
    clientBirth: handle.client?.birth ?? null,
    hostPid: handle.host?.pid ?? null,
    hostBirth: handle.host?.birth ?? null,
    hostInstanceId: handle.host?.instanceId ?? null,
    scopeId: processScope.scopeId,
    unitName: nativeRuntime?.reservation?.unitName ?? null,
    unitPath: nativeRuntime?.reservation?.unitPath ?? null,
    registryPublished: true,
    authenticated: true,
    ackOutstanding: true,
  })
}

async function startPublicLaunch(message, pair) {
  assertNoIndependentDaemonMode('START_PUBLIC_DAEMON')
  requireProcessScene('START_PUBLIC_DAEMON')
  assertLifecycleOpen('START_PUBLIC_DAEMON')
  requirePublicObservation('START_PUBLIC_DAEMON')
  const { label, profile, alias, cols, rows, surface, ownWorkspace } = assertPublicLaunchInputs(message)
  const pathEnvironment = message.pathEnvironment
  if (pathEnvironment !== undefined) {
    if (pathEnvironment !== 'host' && pathEnvironment !== 'peer') {
      throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON pathEnvironment must be host or peer')
    }
    if (!isNativeScene() || nativeProcessWorkloadMode !== 'host-default-environment' || nativeProcessWorkload === undefined) {
      throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON pathEnvironment requires the native host-default-environment workload')
    }
  }
  if (processScope === undefined) throw new Error('START_PUBLIC_DAEMON: the process scope is not recorded')
  const sequence = ++publicLaunchSequence
  const launchDir = join(scene.workDir, 'public-launches', `${label}-${String(sequence)}`)
  mkdirSync(launchDir, { recursive: true, mode: 0o700 })
  const backend = message.replayCommand !== undefined ? 'daemon' : message.backend
  const handle = {
    launchId: `public-daemon-${String(sequence)}-${String(Date.now().toString(36))}`,
    label,
    profile: alias ?? profile,
    alias: alias ?? null,
    aliasPath: undefined,
    initialSurface: surface,
    backend: backend ?? null,
    sequence,
    launchedDir: launchDir,
    launchCwd: scene.installation.profileDir,
    sessionId: null,
    terminal: undefined,
    shellPid: null,
    shellIdentity: undefined,
    cli: undefined,
    client: undefined,
    host: undefined,
    loaderDumpPath: undefined,
    loaderRows: undefined,
    herdr: undefined,
    reservedAt: now(),
    openedAt: undefined,
    readyAt: undefined,
    surfaceProbe: undefined,
    exited: false,
    exitResult: undefined,
    exitText: undefined,
    closed: false,
    closedAt: undefined,
    refused: false,
    verifiedTerminal: undefined,
    terminalOutcome: undefined,
    nativeSessionTerminal: false,
    foregroundGroupTerminal: false,
    nativeRunAttempted: false,
    hostStopped: undefined,
  }
  publicLaunches.push(handle)
  handle.pair = pair
  if (pair !== undefined) pair.handles.push(handle)
  handle.settlement = Promise.withResolvers()
  try {
  syncPublicLaunchReceipt()
  if (ownWorkspace) {
    assertLifecycleOpen('START_PUBLIC_DAEMON ownWorkspace allocation')
    const workspace = join(launchDir, 'workspace')
    mkdirSync(workspace, { mode: 0o700 })
    const canonical = realpathSync(workspace)
    const stat = statSync(canonical)
    const rel = relative(scene.workDir, canonical)
    if (canonical !== workspace || !stat.isDirectory()
      || (typeof process.getuid === 'function' && stat.uid !== process.getuid())
      || (stat.mode & 0o777) !== 0o700 || rel === '' || rel === '..' || rel.startsWith(`..${sep}`)) {
      throw new Error('START_PUBLIC_DAEMON: the private launch workspace is not a canonical owned Scene directory')
    }
    handle.launchCwd = canonical
    syncPublicLaunchReceipt()
  }
  let aliasPath
  if (alias !== undefined) {
    aliasPath = join(scene.installation.dshHome, 'profiles', alias)
    if (existsSync(aliasPath)) {
      if (realpathSync(aliasPath) !== realpathSync(scene.installation.profileDir)) {
        throw new Error(`START_PUBLIC_DAEMON: the private alias ${alias} does not resolve to the canonical profile`)
      }
    } else {
      symlinkSync(scene.installation.profileDir, aliasPath, 'dir')
    }
  }
  const profileName = alias ?? profile
  applyPublicProfileLlmPatch()
  const herdr = message.herdr === true ? preparePublicHerdr(launchDir, label) : undefined
  const loaderDumpPath = message.loaderDump === true ? join(launchDir, 'loader-rows.json') : undefined
  if (loaderDumpPath !== undefined && existsSync(loaderDumpPath)) {
    throw new Error('START_PUBLIC_DAEMON: the qualification Loader dump target already exists')
  }
  let program
  let argv
  if (message.replayCommand !== undefined) {
    if (!Array.isArray(message.replayCommand) || message.replayCommand.some(value => typeof value !== 'string')) {
      throw new Error('INPUT_UNQUALIFIED: START_PUBLIC_DAEMON replayCommand must be a string array')
    }
    const captured = message.replayCommand
    const expected = ['env', 'DSH_PI_TUI_BACKEND=daemon', 'dsh', '--profile', profileName, '--session']
    if (captured.length !== 7 || expected.some((value, index) => captured[index] !== value)
      || typeof captured[6] !== 'string' || captured[6] === '') {
      throw new Error(`INPUT_UNQUALIFIED: the captured Herdr resume argv is not the declared public shape: ${JSON.stringify(captured)}`)
    }
    const binDir = join(launchDir, 'bin')
    mkdirSync(binDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(binDir, 'dsh'), `#!/bin/sh
exec ${JSON.stringify(scene.installation.dshInvocation[0])} ${JSON.stringify(scene.installation.dshInvocation[1])} "$@"
`, { mode: 0o700 })
    program = 'env'
    argv = captured
    aliasPath = aliasPath ?? join(scene.installation.dshHome, 'profiles', profileName)
  } else {
    const built = publicCliArgs(message, profileName)
    program = scene.installation.dshInvocation[0]
    argv = [...scene.installation.dshInvocation.slice(1), ...built.argv]
  }
  const pathEnv = pathEnvironment === 'host'
    ? (backend === 'direct' ? nativeProcessWorkload.directEnvironment : nativeProcessWorkload.detachedEnvironment)
    : pathEnvironment === 'peer'
      ? nativeProcessWorkload.peerClientEnvironment
      : {}
  const env = {
    ...scene.installation.env,
    ...pathEnv,
    ...(backend === undefined ? {} : { DSH_PI_TUI_BACKEND: backend }),
    ...(loaderDumpPath === undefined ? {} : { M62A_LOADER_DUMP: loaderDumpPath }),
    ...(herdr === undefined ? {} : herdr.env),
    ...(message.replayCommand === undefined ? {} : {
      PATH: `${join(launchDir, 'bin')}:${scene.installation.env.PATH ?? ''}`,
    }),
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith('SPLIT_PROCESS_')) {
      throw new Error(`START_PUBLIC_DAEMON: the public entry environment carries the internal ${key}`)
    }
  }
  handle.profile = profileName
  handle.aliasPath = aliasPath
  handle.loaderDumpPath = loaderDumpPath
  handle.herdr = herdr
  syncPublicLaunchReceipt()
    // The native route is a real manager fact, never inferred from the Scene
    // intent: a live detached Host wins, then a managed-active attach, then a
    // cold start through this run's installed inactive unit.
    const nativeRoute = isNativeScene() && nativeRuntime?.reservation !== undefined
      ? await probeNativePublicRoute()
      : { mode: undefined }
    let warmHost
    let nativeStart
    if (nativeRoute.mode === 'warm') {
      if (pair !== undefined) throw new Error(`${label}: a cold-pair launch found a live managed Host`)
      warmHost = nativeRoute.host
      nativeStart = 'warm'
    } else if (nativeRoute.mode === 'cold') {
      if (pair !== undefined) throw new Error(`${label}: a cold-pair launch cannot start through a managed unit`)
      nativeStart = 'cold'
      await assertNativePublicColdAdmission(label)
    } else {
      const cold = !publicHosts.some(host => host.winner === true && host.reclaimed !== true)
        && !publicLaunches.some(candidate => candidate.host !== undefined && candidate.host.reclaimed !== true)
      if (cold) {
        if (pair === undefined) await assertPublicColdStartOwnership(label, profileName)
      } else {
        if (pair !== undefined) throw new Error(`${label}: a cold-pair launch found a warm/live public Host`)
        warmHost = await findWarmPublicHost(label)
      }
    }
    handle.pair = pair
    assertPublicAdmissionOpen(`${label} public startup after discovery`)
    const splitTerminal = createSplitTerminal({
      prefix: 'public-daemon',
      traceDirectory: join(scene.workDir, 'trace'),
      artifactsDirectory: join(scene.workDir, 'artifacts'),
    })
    handle.terminal = splitTerminal.terminal
    handle.sessionId = splitTerminal.sessionId
    syncPublicLaunchReceipt()
    appendNote('public-daemon-reserved', {
      launchId: handle.launchId,
      label,
      profile: profileName,
      alias: handle.alias,
      backend: handle.backend,
      sessionId: handle.sessionId,
      cols,
      rows,
      argv,
    })
    writeReceipt({ phase: 'PUBLIC_DAEMON_RESERVED' })
    assertPublicAdmissionOpen(`${label} public startup before native run`)
    handle.nativeRunAttempted = true
    const opened = await withProcessNativeOperation('public-daemon-run', handle.launchId, () => {
      assertPublicAdmissionOpen(`${label} public native run`)
      return handle.terminal.run(
        program,
        argv,
        { cwd: handle.launchCwd, cols, rows, waitReady: false, env },
      )
    })
    if (opened.session !== handle.sessionId) {
      throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the public native session identity changed at run()`)
    }
    handle.openedAt = now()
    handle.shellPid = Number.isInteger(opened.shell_pid) ? opened.shell_pid : null
    handle.shellIdentity = captureShellIdentity(handle.shellPid, `${label} public shell`)
    handle.shellTty = capturePublicShellTty(handle.shellPid, `${label} public shell`)
    syncPublicLaunchReceipt({ phase: 'PUBLIC_DAEMON_OPENED' })
    if (handle.backend === 'wire-local' || handle.backend === '') {
      const exit = await waitForTerminalExit(handle.terminal, `${label} illegal backend`, 60_000)
      return finishPublicRefusal(handle, {
        exit,
        text: await handle.terminal.text({ full: true }).catch(() => ''),
      })
    }
    const cliOutcome = await waitForPublicProcessOrExit(handle, handle.shellPid,
      realpathSync(scene.installation.dshInvocation[1]), `${label} public CLI`, 120_000, {
        includeRoot: true,
        expectedEntry: realpathSync(scene.installation.dshInvocation[1]),
        receiptEntry: scene.installation.dshInvocation[1],
        expectAnchor: false,
        tty: { kind: 'foreground', shell: handle.shellTty },
      })
    if (cliOutcome.kind === 'exit') return finishPublicRefusal(handle, cliOutcome)
    handle.cli = cliOutcome.process
    if (handle.cli.pid === handle.shellPid && handle.cli.birth !== handle.shellIdentity.birth) {
      const original = handle.shellIdentity
      const fresh = captureShellIdentity(handle.shellPid, `${label} public CLI=shell after exec`)
      const before = original.identity
      const after = fresh.identity
      const sameKernelProcess = before.platform === after.platform && before.pid === after.pid
        && (before.platform === 'linux'
          ? before.startTicks === after.startTicks
          : before.bootUUID === after.bootUUID
            && before.uniqueId === after.uniqueId
            && before.startSec === after.startSec
            && before.startUsec === after.startUsec)
      if (!sameKernelProcess || fresh.birth !== handle.cli.birth) {
        throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the captured CLI birth is not the same CLI=shell kernel process`)
      }
      handle.shellExecTransition = {
        from: original.birth,
        to: fresh.birth,
        at: now(),
      }
      appendNote('public-shell-exec-transition', handle.shellExecTransition)
      handle.shellIdentity = fresh
    }
    if (handle.cli.pid !== handle.shellPid && handle.cli.ppid !== handle.shellPid) {
      throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the public CLI is not a direct child of the native shell`)
    }
    if (handle.cli.pid !== handle.shellPid) {
      assertPublicParentEdge(handle.cli.pid, handle.shellPid, handle.shellIdentity.birth, `${label} public CLI`, handle.cli.birth)
    }
    if (handle.cli.pid === handle.shellPid) {
      // A direct native spawn has no intermediate shell; the same kernel
      // identity is one process, never a fabricated edge.
      handle.shellTty = capturePublicShellTty(handle.shellPid, `${label} public CLI/shell`)
    }
    syncPublicLaunchReceipt()
    appendNote('public-daemon-cli-captured', {
      launchId: handle.launchId,
      shellPid: handle.shellPid,
      shellBirth: handle.shellIdentity.birth,
      cliPid: handle.cli.pid,
      cliBirth: handle.cli.birth,
    })
    writeReceipt({})
    if (handle.backend === 'direct') {
      handle.surfaceProbe = surface === 'workspace'
        ? await waitForPublicWorkspaceSurface(handle, `${label} direct workspace surface`)
        : await waitForPublicUsableSurface(handle, `${label} direct surface`)
      handle.readyAt = now()
      syncPublicLaunchReceipt({ phase: 'PUBLIC_DAEMON_READY' })
      return publicLaunchReturnFacts(handle)
    }
    let clientOutcome
    if (handle.backend === null) {
      const kind = await waitForPublicProfileBackendKind(handle, label)
      if (kind.kind === 'exit') return finishPublicRefusal(handle, kind)
      if (kind.kind === 'direct') {
        handle.surfaceProbe = surface === 'workspace'
          ? await waitForPublicWorkspaceSurface(handle, `${label} persisted-direct workspace surface`)
          : await waitForPublicUsableSurface(handle, `${label} persisted-direct surface`)
        handle.readyAt = now()
        syncPublicLaunchReceipt({ phase: 'PUBLIC_DAEMON_READY' })
        return publicLaunchReturnFacts(handle)
      }
      clientOutcome = { kind: 'process', process: kind.client }
    } else {
      clientOutcome = await waitForPublicProcessOrExit(handle, handle.cli.pid,
        'local-client.mjs', `${label} public Client`, 120_000, {
          expectedEntry: publicInstalledEntry('local-client.mjs'),
          receiptEntry: 'local-client.mjs',
          profile: handle.profile,
          parentPid: handle.cli.pid,
          parentBirth: handle.cli.birth,
          tty: { kind: 'foreground', shell: handle.shellTty },
        })
    }
    if (clientOutcome.kind === 'exit') return finishPublicRefusal(handle, clientOutcome)
    handle.client = clientOutcome.process
    if (handle.client.ppid !== handle.cli.pid || handle.client.parentBirth !== handle.cli.birth) {
      throw new Error(`CLIENT_IDENTITY_UNVERIFIED: ${label}: the public Client is not a birth-bound direct child of the public CLI`)
    }
    syncPublicLaunchReceipt()
    appendNote('public-daemon-client-captured', {
      launchId: handle.launchId,
      cliPid: handle.cli.pid,
      clientPid: handle.client.pid,
      clientBirth: handle.client.birth,
    })
    writeReceipt({})
    if (nativeStart !== undefined) {
      if (nativeStart === 'warm') {
        handle.host = warmHost
        const outcome = await waitForNativeReuseSurfaceOrExit(handle, label, surface)
        if (outcome.kind === 'exit') return finishPublicRefusal(handle, outcome)
        handle.surfaceProbe = outcome.surface
        await completeNativePublicHost(handle, label)
        handle.readyAt = now()
        syncPublicLaunchReceipt({ phase: 'PUBLIC_DAEMON_READY' })
        await nativeAttachedCheckpoint(handle, label)
        return publicLaunchReturnFacts(handle)
      }
      // Cold native start: the manager runs the installed inactive unit. The
      // Host is proved by both the manager MainPID and the fresh authenticated
      // registry/kernel identity, never by a detached Client child.
      await waitForNativePublicHost(handle, label)
      await completeNativePublicHost(handle, label)
      handle.surfaceProbe = surface === 'workspace'
        ? await waitForPublicWorkspaceSurface(handle, `${label} native managed workspace surface`)
        : await waitForPublicUsableSurface(handle, `${label} native managed surface`)
      handle.readyAt = now()
      syncPublicLaunchReceipt({ phase: 'PUBLIC_DAEMON_READY' })
      await nativeAttachedCheckpoint(handle, label)
      return publicLaunchReturnFacts(handle)
    }
    const reusable = warmHost
    let hostChild
    let reusedSurface
    if (reusable !== undefined) {
      const outcome = await waitForPublicHostChildOrUsableSurface(handle, reusable, label, surface)
      if (outcome.kind === 'reuse') {
        reusedSurface = outcome.surface
        handle.host = reusable
        syncPublicLaunchReceipt()
        appendNote('public-daemon-host-reused', {
          launchId: handle.launchId,
          hostPid: reusable.pid,
          hostBirth: reusable.birth,
          instanceId: reusable.instanceId,
          clientPid: handle.client.pid,
        })
      } else {
        // Never drop a real detached candidate just because a warm launch should
        // have reused the registered winner.
        const unexpected = registerPublicHostCandidate(outcome.host, handle, 'unexpected-warm-new-host')
        handle.host = unexpected
        syncPublicLaunchReceipt()
        throw new Error(`${label}: a warm launch started a new Host instead of reusing the registered one`)
      }
    } else {
      const registryPathBefore = join(processScope.dir, 'instance.json')
      handle.registryAbsentBefore = publicPathPresence(registryPathBefore, `${label}: registry absence before capture`) === 'absent'
      hostChild = await waitForPublicHostChild(handle.client.pid, handle.client.birth, `${label} public Host`, 180_000, handle.profile)
    }
    if (hostChild !== undefined) {
      const host = registerPublicHostCandidate(hostChild, handle, 'client-direct-child-before-registry')
      handle.host = host
      syncPublicLaunchReceipt({ phase: 'PUBLIC_DAEMON_HOST_CAPTURED' })
    }
    const registryPath = join(processScope.dir, 'instance.json')
    handle.registryAbsentAfter = publicPathPresence(registryPath, `${label}: registry absence after capture`) === 'absent'
    const registryAbsent = handle.registryAbsentAfter
    if (hostChild !== undefined && process.env.SPLIT_VITEST_PROCESS_PROBE_POINT === 'public-daemon-before-registry') {
      await processProbeHold('public-daemon-before-registry', {
        launchId: handle.launchId,
        label,
        workerPid: receipt.worker?.pid,
        workerPpid: receipt.worker?.ppid,
        shellPid: handle.shellPid,
        shellBirth: handle.shellIdentity.birth,
        cliPid: handle.cli.pid,
        cliBirth: handle.cli.birth,
        clientPid: handle.client.pid,
        clientBirth: handle.client.birth,
        hostPid: handle.host.pid,
        hostBirth: handle.host.birth,
        hostPpid: handle.host.ppidAtCapture,
        scopeId: processScope.scopeId,
        registryPath,
        registryAbsent,
        registryAbsentBefore: handle.registryAbsentBefore === true,
        registryAbsentAfter: handle.registryAbsentAfter === true,
        ackOutstanding: true,
      })
    }
    const material = await waitForPublicHostRegistry(handle)
    const host = handle.host
    if (host === undefined) throw new Error('START_PUBLIC_DAEMON: the public Host row was not bound')
    let authentication
    if (pair !== undefined) {
      pair.authentication ??= waitForPublicHostAuthentication(pair.handles[0], material.registry, material.launch)
      authentication = await pair.authentication
      commitPublicPairWinner(pair)
    } else {
      authentication = await waitForPublicHostAuthentication(handle, material.registry, material.launch)
    }
    host.instanceId = material.registry.instanceId
    host.origin = material.registry.origin
    host.protocol = material.registry.protocol
    host.bundleVersion = material.registry.bundleVersion
    host.dshVersion = material.registry.dshVersion
    host.schema = material.registry.schema
    host.registryPath = material.registryPath
    host.launchPath = material.launchPath
    host.authenticatedAt = authentication.authenticatedAt
    host.identity = authentication.identity
    if (pair === undefined || host === pair.winner) {
      host.published = true
      host.winner = true
    }
    syncPublicLaunchReceipt({ phase: 'PUBLIC_DAEMON_HOST_AUTHENTICATED' })
    if (loaderDumpPath !== undefined) {
      handle.loaderRows = await waitForPublicLoaderRows(handle, loaderDumpPath, `${label} Loader dump`)
      syncPublicLaunchReceipt()
    }
    handle.surfaceProbe = reusedSurface ?? (surface === 'workspace'
      ? await waitForPublicWorkspaceSurface(handle, `${label} daemon workspace surface`)
      : await waitForPublicUsableSurface(handle, `${label} daemon surface`))
    handle.readyAt = now()
    syncPublicLaunchReceipt({ phase: 'PUBLIC_DAEMON_READY' })
    if (pair !== undefined) {
      pair.loserSettled ??= settlePublicPairLosers(pair)
      await pair.loserSettled
    }
    if (process.env.SPLIT_VITEST_PROCESS_PROBE_POINT === 'public-daemon-before-ready-ack') {
      await processProbeHold('public-daemon-before-ready-ack', {
        launchId: handle.launchId,
        label,
        workerPid: receipt.worker?.pid,
        workerPpid: receipt.worker?.ppid,
        shellPid: handle.shellPid,
        shellBirth: handle.shellIdentity.birth,
        cliPid: handle.cli.pid,
        cliBirth: handle.cli.birth,
        clientPid: handle.client.pid,
        clientBirth: handle.client.birth,
        hostPid: host.pid,
        hostBirth: host.birth,
        instanceId: host.instanceId,
        origin: host.origin,
        scopeId: host.scopeId,
        registryPublished: true,
        authenticated: true,
        surface: handle.surfaceProbe,
        ackOutstanding: true,
      })
    }
    return publicLaunchReturnFacts(handle)
  } catch (error) {
    handle.startFailure = error
    if (pair !== undefined) pair.admissionOpen = false
    syncPublicLaunchReceipt()
    throw error
  } finally {
    handle.settlement.resolve()
    handle.startupSettledAt = now()
    syncPublicLaunchReceipt()
  }
}

function publicLaunchReturnFacts(handle) {
  return {
    launchId: handle.launchId,
    label: handle.label,
    profile: handle.profile,
    alias: handle.alias,
    sessionId: handle.sessionId,
    launchCwd: handle.launchCwd,
    backend: handle.backend,
    shellPid: handle.shellPid,
    shellBirth: handle.shellIdentity?.birth ?? null,
    shellPgid: handle.shellIdentity?.identity.pgid ?? null,
    shellTty: handle.shellTty ?? null,
    nativeRunAttempted: handle.nativeRunAttempted === true,
    nativeSessionTerminal: handle.nativeSessionTerminal === true,
    foregroundGroupTerminal: handle.foregroundGroupTerminal === true,
    cli: handle.cli ?? null,
    client: handle.client ?? null,
    host: handle.host == null ? null : publicDaemonHostFacts(handle.host),
    hostAttempt: handle.hostCandidate == null ? null : publicDaemonHostFacts(handle.hostCandidate),
    registryAbsentBefore: handle.registryAbsentBefore === true,
    registryAbsentAfter: handle.registryAbsentAfter === true,
    ready: handle.readyAt !== undefined,
    refused: handle.refused === true,
    exit: handle.exitResult ?? null,
    surface: handle.surfaceProbe ?? null,
    loaderRows: handle.loaderRows ?? null,
    herdr: handle.herdr == null ? null : {
      paneId: handle.herdr.paneId,
      binPath: handle.herdr.binPath,
      socketPath: handle.herdr.socketPath,
      logPath: handle.herdr.logPath,
    },
  }
}

async function waitForPublicLoaderRows(handle, target, label, timeoutMs = 30_000) {
  const started = Date.now()
  for (;;) {
    assertPublicAdmissionOpen(label)
    if (existsSync(target)) {
      const rows = JSON.parse(readFileSync(target, 'utf8'))
      if (!Array.isArray(rows)) throw new Error(`${label}: the Loader dump is not an array`)
      if (rows.length > 0) {
        if ((statSync(target).mode & 0o777) !== 0o600) throw new Error(`${label}: the Loader dump is not 0600`)
        return rows
      }
    }
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: no evaluated Loader rows appeared within ${String(timeoutMs)}ms`)
    await sleep(50)
  }
}

function requirePublicDaemonRequest(message, label) {
  requireProcessScene(label)
  assertLifecycleOpen(label)
  const handle = publicLaunchById(message.launchId, label)
  if (handle.closed) throw new Error(`${label}: the public launch ${handle.label} is already closed`)
  return handle
}

async function handlePublicDaemonInput(message) {
  const handle = requirePublicDaemonRequest(message, 'PUBLIC_DAEMON_INPUT')
  const input = message.input
  if (input === null || typeof input !== 'object') throw new Error('INPUT_UNQUALIFIED: PUBLIC_DAEMON_INPUT requires an input object')
  let body
  if (input.type === 'type') {
    if (typeof input.text !== 'string') throw new Error('INPUT_UNQUALIFIED: PUBLIC_DAEMON_INPUT type requires text')
    body = () => handle.terminal.type(input.text)
  } else if (input.type === 'press') {
    if (!Array.isArray(input.keys) || input.keys.length === 0 || input.keys.some(key => typeof key !== 'string' || key === '')) {
      throw new Error('INPUT_UNQUALIFIED: PUBLIC_DAEMON_INPUT press requires a non-empty key list')
    }
    body = () => handle.terminal.press(...input.keys)
  } else if (input.type === 'mouseClick') {
    if (!Number.isSafeInteger(input.x) || !Number.isSafeInteger(input.y) || input.x < 0 || input.y < 0) {
      throw new Error('INPUT_UNQUALIFIED: PUBLIC_DAEMON_INPUT mouseClick requires non-negative integer coordinates')
    }
    body = async () => {
      const size = await handle.terminal.getSize()
      if (input.x >= size.cols || input.y >= size.rows) {
        throw new Error('INPUT_UNQUALIFIED: PUBLIC_DAEMON_INPUT mouseClick coordinate is outside the current terminal')
      }
      await handle.terminal.mouse.click(input.x, input.y)
    }
  } else if (input.type === 'submit') {
    if (input.text !== undefined && typeof input.text !== 'string') throw new Error('INPUT_UNQUALIFIED: PUBLIC_DAEMON_INPUT submit text must be a string')
    body = () => (input.text === undefined ? handle.terminal.submit() : handle.terminal.submit(input.text))
  } else {
    throw new Error('INPUT_UNQUALIFIED: PUBLIC_DAEMON_INPUT type must be one of type/press/mouseClick/submit')
  }
  await withProcessNativeOperation(`public-daemon-${String(input.type)}`, handle.launchId, body)
  return { ok: true }
}

/** An attempted-but-uncaptured entry is unknown, never a safe `gone`. */
function publicRowIdentityState(handle, entry) {
  if (entry !== undefined) return publicIdentityState(entry)
  return handle.nativeRunAttempted === true ? 'unknown' : 'gone'
}

async function handlePublicDaemonKernelState(message) {
  requireProcessScene('PUBLIC_DAEMON_KERNEL_STATE')
  const handle = publicLaunchById(message.launchId, 'PUBLIC_DAEMON_KERNEL_STATE')
  return {
    launchId: handle.launchId,
    label: handle.label,
    exited: handle.exited === true,
    closed: handle.closed === true,
    exitCode: handle.exitResult?.code ?? null,
    exitSignal: handle.exitResult?.signal ?? null,
    cliState: publicRowIdentityState(handle, handle.cli),
    clientState: publicRowIdentityState(handle, handle.client),
    hostState: publicRowIdentityState(handle, handle.host),
    cliPid: handle.cli?.pid ?? null,
    clientPid: handle.client?.pid ?? null,
    hostPid: handle.host?.pid ?? null,
    hostInstanceId: handle.host?.instanceId ?? null,
    hostBirth: handle.host?.birth ?? null,
  }
}

async function handlePublicDaemonText(message) {
  const handle = requirePublicDaemonRequest(message, 'PUBLIC_DAEMON_TEXT')
  const full = message.full === true
  const text = await withProcessNativeOperation('public-daemon-text', handle.launchId, () => handle.terminal.text({ full }))
  return { text }
}

async function handlePublicDaemonState(message) {
  const handle = requirePublicDaemonRequest(message, 'PUBLIC_DAEMON_STATE')
  if (handle.closed) {
    return {
      launchId: handle.launchId,
      label: handle.label,
      sessionId: handle.sessionId,
      exited: true,
      exitCode: handle.exitResult?.code ?? null,
      exitSignal: handle.exitResult?.signal ?? null,
      closed: true,
      cliState: publicRowIdentityState(handle, handle.cli),
      clientState: publicRowIdentityState(handle, handle.client),
      hostState: publicRowIdentityState(handle, handle.host),
      hostBirth: handle.host?.birth ?? null,
    }
  }
  const state = await withProcessNativeOperation('public-daemon-state', handle.launchId, () => handle.terminal.state())
  if (state.exited !== null && !handle.exited) {
    handle.exited = true
    handle.exitResult = { code: state.exited, signal: state.exit_signal ?? null }
    handle.closedAt = handle.closedAt ?? now()
    handle.exitText = await handle.terminal.text({ full: true }).catch(() => handle.exitText)
    syncPublicLaunchReceipt()
  }
  return {
    launchId: handle.launchId,
    label: handle.label,
    sessionId: handle.sessionId,
    exited: state.exited !== null,
    exitCode: state.exited,
    exitSignal: state.exit_signal ?? null,
    closed: false,
    cliState: publicRowIdentityState(handle, handle.cli),
    clientState: publicRowIdentityState(handle, handle.client),
    hostState: publicRowIdentityState(handle, handle.host),
    hostBirth: handle.host?.birth ?? null,
    cols: state.cols,
    rows: state.rows,
  }
}

function publicIdentityState(processFacts) {
  if (processFacts === undefined) return 'gone'
  const observation = readKernelProcess(processFacts.pid)
  if (observation.kind === 'unknown') return 'unknown'
  if (observation.kind === 'gone') return 'gone'
  return serializeKernelIdentity(observation.identity) === processFacts.birth
    ? (classifyKernelLiveness(observation).state === 'alive' ? 'alive' : 'gone')
    : 'reused'
}

async function handlePublicDaemonClose(message) {
  const handle = publicLaunchById(message.launchId, 'PUBLIC_DAEMON_CLOSE')
  if (handle.closed) return { ...publicLaunchFacts(handle), ok: true }
  if (handle.closeFailure !== undefined) throw handle.closeFailure
  assertLifecycleOpen('PUBLIC_DAEMON_CLOSE')
  handle.closeSettlement = handle.closeSettlement ?? Promise.withResolvers()
  let failure
  try {
    if (!handle.exited) {
      const exit = await withProcessNativeOperation('public-daemon-close-exit', handle.launchId,
        () => waitForTerminalExit(handle.terminal, handle.label, 120_000))
      handle.exitResult = exit
      handle.exited = true
    }
    handle.exitText = await withProcessNativeOperation('public-daemon-close-text', handle.launchId,
      () => handle.terminal.text({ full: true })).catch(() => handle.exitText)
  } catch (error) {
    failure = error
  }
  try {
    await withProcessNativeOperation('public-daemon-close-native', handle.launchId, () => handle.terminal.closeQuiet())
  } catch (error) {
    const stillOpen = new Set(await openTuiSessions()).has(handle.sessionId)
    if (stillOpen) failure = failure === undefined ? error : new AggregateError([failure, error], `${handle.label}: public close and native teardown both failed`)
  }
  try {
    await assertPublicLaunchTerminalContract(handle, 'PUBLIC_DAEMON_CLOSE')
  } catch (error) {
    failure = failure === undefined ? error : new AggregateError([failure, error], `${handle.label}: public launch did not reach a quiescent terminal`)
  }
  if (failure !== undefined) {
    handle.closeFailure = failure
    handle.closeSettlement.resolve()
    handle.closeSettledAt = now()
    syncPublicLaunchReceipt()
    throw failure
  }
  handle.closed = true
  handle.closedAt = now()
  const verifiedExit = handle.exitResult !== undefined
    && (Number.isInteger(handle.exitResult.code) || handle.exitResult.signal !== null)
  handle.verifiedTerminal = verifiedExit
    ? { kind: 'native', code: handle.exitResult.code, signal: handle.exitResult.signal }
    : { kind: 'unknown', code: null, signal: null }
  handle.terminalOutcome = verifiedExit ? 'native-exit' : 'unknown-abort'
  handle.closeSettlement.resolve()
  handle.closeSettledAt = now()
  syncPublicLaunchReceipt({ phase: 'PUBLIC_DAEMON_CLOSED' })
  return publicLaunchFacts(handle)
}

/** The public launch must be really gone: no native session, no CLI/Client identity. */
async function assertPublicLaunchTerminalContract(handle, reason) {
  const openSessions = new Set(await openTuiSessions())
  if (openSessions.has(handle.sessionId)) throw new Error(`${reason}: ${handle.label} left its native public session open`)
  handle.nativeSessionTerminal = true
  for (const entry of [handle.cli, handle.client]) {
    if (entry === undefined) continue
    const state = publicIdentityState(entry)
    if (state === 'alive' || state === 'unknown') {
      throw new Error(`${reason}: ${handle.label} ${entry.entry} PID ${String(entry.pid)} is ${state}`)
    }
  }
  if (handle.shellIdentity === undefined) {
    if (handle.nativeRunAttempted === true) {
      throw new Error(`${reason}: ${handle.label} attempted a native run without a captured foreground identity`)
    }
    // A provably never-started reservation has no process/group to prove.
    handle.foregroundGroupTerminal = true
  } else {
    const state = processIdentityState(handle.shellIdentity.identity)
    if (state === 'alive' || state === 'unknown') {
      throw new Error(`${reason}: ${handle.label} native shell PID ${String(handle.shellPid)} is ${state}`)
    }
    const pgid = handle.shellIdentity.identity.pgid
    if (Number.isInteger(pgid)) {
      const members = kernelGroupLiveMemberPids(processKernelReaders(), pgid, `${reason} public shell group`)
      if (members.length > 0) throw new Error(`${reason}: ${handle.label} foreground group still has live members: ${JSON.stringify(members)}`)
    }
    handle.foregroundGroupTerminal = true
  }
}

async function handlePublicDaemonReclaim(message) {
  requireProcessScene('PUBLIC_DAEMON_RECLAIM')
  const handle = publicLaunchById(message.launchId, 'PUBLIC_DAEMON_RECLAIM')
  if (handle.closed) return publicLaunchFacts(handle)
  await reclaimPublicLaunch(handle, 'PUBLIC_DAEMON_RECLAIM')
  return publicLaunchFacts(handle)
}

async function handlePublicDaemonTerminateCli(message) {
  const handle = requirePublicDaemonRequest(message, 'PUBLIC_DAEMON_TERMINATE_CLI')
  if (handle.cli === undefined) throw new Error('PUBLIC_DAEMON_TERMINATE_CLI: the public CLI was never captured')
  if (handle.client === undefined) throw new Error('PUBLIC_DAEMON_TERMINATE_CLI: the public Client was never captured')
  if (handle.host === undefined) throw new Error('PUBLIC_DAEMON_TERMINATE_CLI: the shared public Host was never captured')
  if (handle.cliTerminated === true) throw new Error('PUBLIC_DAEMON_TERMINATE_CLI: the one declared CLI TERM was already sent')
  const obs = requirePublicObservation('PUBLIC_DAEMON_TERMINATE_CLI')
  const authority = obs.observeFull(handle.cli.pid)
  if (authority.kind === 'gone') throw new Error('PUBLIC_DAEMON_TERMINATE_CLI: the captured CLI is gone')
  if (authority.kind !== 'alive') {
    throw new Error(`PUBLIC_DAEMON_TERMINATE_CLI: the captured CLI is unreadable (${String(authority.code)})`)
  }
  const admitted = obs.admit(authority, {
    birth: handle.cli.birth,
    entry: realpathSync(scene.installation.dshInvocation[1]),
    home: scene.installation.dshHome,
    uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
    requireEnv: true,
    tty: { kind: 'foreground', shell: handle.shellTty },
  })
  if (admitted.admitted !== true) {
    throw new Error(`PUBLIC_DAEMON_TERMINATE_CLI: the captured CLI authority refused (${String(admitted.reason)})`)
  }
  if (handle.cli.pid !== handle.shellPid) {
    assertPublicParentEdge(handle.cli.pid, handle.shellPid, handle.shellIdentity.birth, 'PUBLIC_DAEMON_TERMINATE_CLI')
  }
  const clientBefore = publicIdentityState(handle.client)
  if (clientBefore !== 'alive') throw new Error(`PUBLIC_DAEMON_TERMINATE_CLI: the public Client is ${clientBefore} before TERM`)
  const hostBefore = publicIdentityState({ pid: handle.host.pid, birth: handle.host.birth, entry: 'local-host.mjs' })
  if (hostBefore !== 'alive') throw new Error(`PUBLIC_DAEMON_TERMINATE_CLI: the public Host is ${hostBefore} before TERM`)

  handle.cliTerminated = true
  appendNote('public-daemon-cli-terminated', {
    launchId: handle.launchId,
    cliPid: handle.cli.pid,
    cliBirth: handle.cli.birth,
    clientPid: handle.client.pid,
    clientBirth: handle.client.birth,
    hostPid: handle.host.pid,
    signal: 'SIGTERM',
  })
  const sentAt = now()
  process.kill(handle.cli.pid, 'SIGTERM')

  let clientGoneAt
  let cliGoneAt
  let clientTerminalWhileCliLive = false
  let cliLiveBirthAtClientTerminal = null
  let sameSampleGone = false
  let firstSampleBothGone = false
  let samples = 0
  const started = Date.now()
  for (;;) {
    samples += 1
    const clientState = publicIdentityState(handle.client)
    const cliState = publicIdentityState(handle.cli)
    const clientGone = clientState === 'gone' || clientState === 'reused'
    const cliGone = cliState === 'gone' || cliState === 'reused'
    if (samples === 1 && clientGone && cliGone) firstSampleBothGone = true
    if (clientGone && clientGoneAt === undefined) clientGoneAt = now()
    if (cliGone && cliGoneAt === undefined) cliGoneAt = now()
    if (clientGone && !cliGone && clientTerminalWhileCliLive !== true) {
      const fresh = obs.observe(handle.cli.pid)
      if (fresh.kind === 'alive' && fresh.birth === handle.cli.birth) {
        clientTerminalWhileCliLive = true
        cliLiveBirthAtClientTerminal = fresh.birth
      }
    }
    if (cliGone && !clientGone) break
    if (clientGone && cliGone) {
      sameSampleGone = clientGoneAt === cliGoneAt
      break
    }
    if (Date.now() - started >= 60_000) break
    await sleep(5)
  }
  const order = clientTerminalWhileCliLive && cliGoneAt !== undefined
    ? 'client-terminal-while-cli-live'
    : cliGoneAt !== undefined && clientGoneAt !== undefined && clientGoneAt < cliGoneAt
      ? 'client-first'
      : 'NOT_VERIFIED'
  handle.cliTermOrder = {
    sentAt,
    observedAt: now(),
    samples,
    clientGoneAt: clientGoneAt ?? null,
    cliGoneAt: cliGoneAt ?? null,
    clientTerminalWhileCliLive,
    cliLiveBirthAtClientTerminal,
    sameSampleGone,
    firstSampleBothGone,
    order,
  }
  appendNote('public-daemon-cli-term-order', { launchId: handle.launchId, ...handle.cliTermOrder })
  syncPublicLaunchReceipt()
  writeReceipt({ publicCliTermOrder: { launchId: handle.launchId, ...handle.cliTermOrder } })
  if (order !== 'client-terminal-while-cli-live') {
    throw new Error(`PUBLIC_DAEMON_TERMINATE_CLI: the strict Client-before-CLI terminal order was not observed: ${JSON.stringify(handle.cliTermOrder)}`)
  }
  return {
    launchId: handle.launchId,
    pid: handle.cli.pid,
    birth: handle.cli.birth,
    signal: 'SIGTERM',
    outcome: handle.cliTermOrder,
  }
}

function parseDaemonStatusFields(text) {
  const lines = String(text).split('\n')
  const start = lines.findLastIndex(line => line.startsWith('profile='))
  const fields = {}
  if (start >= 0) {
    for (const line of lines.slice(start)) {
      const at = line.indexOf('=')
      if (at > 0 && !line.includes(' ')) fields[line.slice(0, at)] = line.slice(at + 1)
    }
  }
  return fields
}

async function handlePublicScopeState() {
  requireProcessScene('PUBLIC_SCOPE_STATE')
  assertLifecycleOpen('PUBLIC_SCOPE_STATE')
  const registry = publicPathPresence(join(processScope.dir, 'instance.json'), 'PUBLIC_SCOPE_STATE registry')
  const launch = publicPathPresence(join(processScope.dir, 'launch.json'), 'PUBLIC_SCOPE_STATE launch')
  const hosts = livePublicHostPids()
  if (hosts.length === 0) {
    await assertSceneHostSeatFree('PUBLIC_SCOPE_STATE')
    await assertClientSeatFree(scene.installation, processScope.scopeId, 'PUBLIC_SCOPE_STATE')
  }
  return { registry, launch, hosts: hosts.map(host => ({ pid: host.pid, birth: host.birth })) }
}

async function handlePublicDaemonStatus(message) {
  requireProcessScene('PUBLIC_DAEMON_STATUS')
  assertLifecycleOpen('PUBLIC_DAEMON_STATUS')
  const handle = publicLaunchById(message.launchId, 'PUBLIC_DAEMON_STATUS')
  const profileName = handle.profile
  const helper = await runTrackedOnce(scene.installation.dshInvocation,
    ['--profile', profileName, 'daemon', 'status'],
    scene.installation.profileDir,
    scene.installation.env,
    `${handle.label} public daemon status`,
    120_000)
  const output = helper.outputText ?? ''
  const fields = parseDaemonStatusFields(output)
  return {
    exit: helper.exitResult,
    fields,
    stdoutBytes: output.length,
  }
}

/**
 * The fixed held-work profile row is the REAL legacy daemon workload fixture,
 * copied into this Scene's private profile. Its proof/marker paths are
 * Scene-private and its model route keeps the delivered default
 * `c1-qualification/c1`; no production hook or extra Agent scheduler exists.
 */
function prepareIndependentDaemonHeldWork(root, installation) {
  // The public management CLI also boots the profile. The legacy workload row
  // must therefore run only in the real Host entry, never in the short-lived
  // CLI supervisor: the wrapper is a fixture activation guard, not a product
  // hook, and the legacy fixture bytes stay untouched.
  const legacyPath = join(installation.profileDir, 'independent-daemon-inflight-work.legacy.mjs')
  copySceneFixture('scripts/fixtures/daemon-control-inflight-work.mjs', legacyPath)
  const fixturePath = join(installation.profileDir, 'independent-daemon-inflight-work.mjs')
  writeFileSync(fixturePath, `import { basename } from 'node:path'
import { apply as applyLegacy } from './independent-daemon-inflight-work.legacy.mjs'

export const name = 'independent-daemon-inflight-work'
export const inject = ['llm', 'agents', 'tools']

/** Only the real Host entry activates this fixture, never the management CLI. */
export function apply(ctx, config) {
  if (basename(process.argv[1] ?? '') !== 'local-host.mjs') return
  return applyLegacy(ctx, config)
}
`, { mode: 0o600, flag: 'wx' })
  const proofPath = join(root, 'independent-daemon-inflight.proof.jsonl')
  writeFileSync(proofPath, '', { mode: 0o600, flag: 'wx' })
  const markerPath = join(root, 'independent-daemon-inflight.marker')
  const sessionId = `independent-daemon-inflight-${String(process.pid)}-${String(Date.now())}`
  const patchPath = join(installation.profileDir, 'cordis.patch.yml')
  const patch = [
    '- insert:',
    '    - id: independent-daemon-inflight-work',
    `      name: '${pathToFileURL(fixturePath).href}'`,
    '      inject: [llm, agents, tools]',
    '      config:',
    `        proofPath: '${proofPath}'`,
    `        sessionId: '${sessionId}'`,
    `        markerPath: '${markerPath}'`,
    `        cwd: '${installation.profileDir}'`,
    '- id: agent-default-model',
    '  config:',
    '    provider: c1-qualification',
    '    model: c1',
    '',
  ].join('\n')
  atomicReplaceFile(patchPath, Buffer.from(patch), 0o600, 'independent daemon held-work profile patch')
  return { fixturePath, proofPath, markerPath, sessionId }
}

/**
 * The fixed harmless raw-shell control the real system shell runs without any
 * Host bootstrap. The probe names and markers are the existing PATH workload's
 * public fixture contract; this PR reuses them, never renames them.
 */
const HOST_PATH_RAW_SHELL_CONTROL = [
  'for p in dsh-pr1-user-probe dsh-pr1-mise-probe dsh-pr1-cargo-probe dsh-pr1-pnpm-probe dsh-pr1-client-only-probe; do',
  'if command -v "$p" >/dev/null 2>&1; then printf "PR1_RAW_PRESENT=%s\\n" "$p"; else printf "PR1_ABSENT=%s\\n" "$p"; fi;',
  'done;',
  'dsh-pr1-shadow-probe;',
  'printf "PR1_RAW_SHELL=%s\\n" "${DSH_SHELL:-unset}"',
].join(' ')

/** One run-owned executable probe under the synthetic HOME/work root. */
function writeHostPathProbe(path, line) {
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' '${line}'\n`, { mode: 0o700 })
  chmodSync(path, 0o700)
}

/**
 * The legacy PATH probe layout: default user/shims directories under one
 * synthetic HOME plus an explicit directory that shadows one same-name probe
 * and a Client-only directory the Host must never discover.
 */
function createHostPathProbes(root, hostHome, nonce) {
  const localBin = join(hostHome, '.local', 'bin')
  const miseShims = join(hostHome, '.local', 'share', 'mise', 'shims')
  const cargoBin = join(hostHome, '.cargo', 'bin')
  // The real per-OS pnpm default both Host startup paths resolve:
  // Darwin uses `$HOME/Library/pnpm`, Linux `$HOME/.local/share/pnpm`.
  const pnpmDir = process.platform === 'darwin'
    ? join(hostHome, 'Library', 'pnpm')
    : join(hostHome, '.local', 'share', 'pnpm')
  const explicitBin = join(root, 'explicit bin')
  const clientOnlyBin = join(root, 'client-only bin')
  for (const dir of [localBin, miseShims, cargoBin, pnpmDir, explicitBin, clientOnlyBin]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
  }
  writeHostPathProbe(join(localBin, 'dsh-pr1-user-probe'), `PR1_USER=default:${nonce}`)
  writeHostPathProbe(join(miseShims, 'dsh-pr1-mise-probe'), `PR1_MISE=${nonce}`)
  writeHostPathProbe(join(cargoBin, 'dsh-pr1-cargo-probe'), `PR1_CARGO=${nonce}`)
  writeHostPathProbe(join(pnpmDir, 'dsh-pr1-pnpm-probe'), `PR1_PNPM=${nonce}`)
  writeHostPathProbe(join(localBin, 'dsh-pr1-shadow-probe'), `PR1_SHADOW=DEFAULT_SHADOWED:${nonce}`)
  writeHostPathProbe(join(explicitBin, 'dsh-pr1-shadow-probe'), `PR1_SHADOW=EXPLICIT_FIRST:${nonce}`)
  writeHostPathProbe(join(clientOnlyBin, 'dsh-pr1-client-only-probe'), `PR1_CLIENT_ONLY=${nonce}`)
  return { localBin, miseShims, cargoBin, pnpmDir, explicitBin, clientOnlyBin }
}

/** Merge the run-owned C1 workload rows into the disposable Profile patch. */
function mountHostPathWorkRows(installation, patchPath) {
  const userPatch = join(installation.profileDir, 'cordis.patch.yml')
  const existing = existsSync(userPatch) ? (parseYaml(readFileSync(userPatch, 'utf8')) ?? []) : []
  const rows = parseYaml(readFileSync(patchPath, 'utf8'))
  if (!Array.isArray(existing) || !Array.isArray(rows)) {
    throw new Error('the PATH workload Profile patch or its C1 rows are not a YAML array')
  }
  atomicReplaceFile(userPatch, Buffer.from(stringifyYaml([...existing, ...rows])), 0o600,
    'host-default-environment profile patch')
}

/**
 * The Worker-facing workload facts. Supervisor-internal launch environments and
 * private path construction inputs stay in the Supervisor process.
 */
function nativeProcessWorkerWorkload(workload) {
  if (workload === undefined) return undefined
  if (workload.mode === 'held-work') return workload
  return {
    mode: workload.mode,
    nonce: workload.nonce,
    sentinel: workload.sentinel,
    hostHome: workload.hostHome,
    hostWorkRoot: workload.hostWorkRoot,
    explicitBin: workload.explicitBin,
    rawEnvironment: workload.rawEnvironment,
    managedEnvironment: workload.managedEnvironment,
    markers: workload.markers,
    probeCommands: workload.probeCommands,
    rawShellControl: workload.rawShellControl,
  }
}

/**
 * Prepare the REAL PATH workload for ONE native Process Scene: the legacy C1
 * scenario (fixed per-Session foreground/background/subprocess markers) plus
 * the private synthetic HOME, explicit/client-only probe bins and work roots.
 * The Supervisor owns these inputs; the Worker selects only the fixed
 * `host`/`peer` environment and never supplies a path or variable.
 */
function prepareHostDefaultEnvironmentWorkload(root, installation) {
  const nonce = randomUUID().slice(0, 10)
  const sentinel = `pr1-fake-api-key-${nonce}`
  const hostHome = join(root, 'pr1-host-home')
  const clientHomeB = join(root, 'pr1-client-home-b')
  const hostWorkRoot = join(root, 'pr1-host-work')
  const directWorkRoot = join(root, 'pr1-direct-work')
  for (const dir of [hostHome, clientHomeB, hostWorkRoot, directWorkRoot]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
  }
  const probes = createHostPathProbes(root, hostHome, nonce)
  const fixture = writeC1WorkFixture(installation.profileDir, root)
  mountHostPathWorkRows(installation, fixture.patchPath)
  const rawEnvironment = { HOME: hostHome, PATH: `${probes.explicitBin}:/usr/bin:/bin` }
  const detachedEnvironment = {
    ...rawEnvironment,
    C1_SCENARIO: 'host-default-environment',
    C1_WORK_ROOT: hostWorkRoot,
    PR1_API_KEY: sentinel,
  }
  const directEnvironment = { ...detachedEnvironment, C1_WORK_ROOT: directWorkRoot }
  const peerClientEnvironment = { HOME: clientHomeB, PATH: `${probes.clientOnlyBin}:/usr/bin:/bin` }
  // Every tool override is pinned at the run-owned service boundary, so a
  // manager environment cannot change which candidate this Scene exercises.
  const managedEnvironment = {
    ...detachedEnvironment,
    XDG_DATA_HOME: join(hostHome, '.local', 'share'),
    MISE_SHIMS_DIR: probes.miseShims,
    CARGO_HOME: join(hostHome, '.cargo'),
    PNPM_HOME: probes.pnpmDir,
  }
  return {
    mode: 'host-default-environment',
    nonce,
    sentinel,
    hostHome,
    clientHomeB,
    hostWorkRoot,
    directWorkRoot,
    explicitBin: probes.explicitBin,
    clientOnlyBin: probes.clientOnlyBin,
    rawEnvironment,
    detachedEnvironment,
    directEnvironment,
    peerClientEnvironment,
    managedEnvironment,
    markers: {
      user: `PR1_USER=default:${nonce}`,
      mise: `PR1_MISE=${nonce}`,
      cargo: `PR1_CARGO=${nonce}`,
      pnpm: `PR1_PNPM=${nonce}`,
      explicitShadow: `PR1_SHADOW=EXPLICIT_FIRST:${nonce}`,
    },
    probeCommands: {
      user: 'dsh-pr1-user-probe',
      mise: 'dsh-pr1-mise-probe',
      cargo: 'dsh-pr1-cargo-probe',
      pnpm: 'dsh-pr1-pnpm-probe',
      shadow: 'dsh-pr1-shadow-probe',
      clientOnly: 'dsh-pr1-client-only-probe',
    },
    rawShellControl: HOST_PATH_RAW_SHELL_CONTROL,
  }
}

/** The receipt projection of the headless producers and their admin hold. */
function syncIndependentDaemonReceipt(update = {}) {
  writeReceipt({
    publicHosts: publicHosts.map(publicDaemonHostFacts),
    independentDaemon: {
      mode: independentDaemonSceneMode ?? null,
      fixtures: independentDaemonFixtureFacts ?? null,
      adminSeatHeld: independentAdminSeat !== undefined,
      producers: independentDaemonProducers.map(producer => ({
        producerId: producer.producerId,
        label: producer.label,
        verb: producer.verb,
        registeredAt: producer.registeredAt,
        spawnedAt: producer.spawnedAt ?? null,
        settled: producer.settled === true,
        helper: producer.helper === undefined ? null : publicEntryFacts(producer.helper),
        host: producer.hostCandidate === undefined ? null : publicDaemonHostFacts(producer.hostCandidate),
        previousHost: producer.previousHost === undefined ? null : publicDaemonHostFacts(producer.previousHost),
        command: producer.command === undefined ? null : {
          exit: producer.command.exit,
          stdoutBytes: producer.command.stdoutBytes,
          stderrBytes: producer.command.stderrBytes,
          truncated: producer.command.truncated,
        },
      })),
    },
    ...update,
  })
}

function assertIndependentDaemonScene(label) {
  if (scene?.kind !== 'process') {
    throw new Error(`${label}: the independent daemon operation requires a process Scene`)
  }
  if (independentDaemonSceneMode === undefined) {
    throw new Error(`${label}: the Scene was not bootstrapped with independentDaemon`)
  }
}

function assertNoIndependentDaemonMode(label) {
  if (independentDaemonSceneMode !== undefined) {
    throw new Error(`${label}: a Scene bootstrapped for independent daemon operations cannot start another producer path`)
  }
}

/** The current scope's real read-only service/seat/material facts. */
async function independentDaemonScopeFacts() {
  const service = inspectPublicProfileService('pi-tui', processScope.scopeId)
  const hostSeat = hostSeatDescriptor(processScope.scopeId)
  const adminSeat = adminSeatDescriptor(processScope.scopeId)
  const accountScopeDir = hostSeat.kind === 'darwin-file'
    ? publicPathPresence(dirname(hostSeat.path), 'independent daemon account scope directory')
    : null
  return {
    scopeId: processScope.scopeId,
    registry: publicPathPresence(join(processScope.dir, 'instance.json'), 'independent daemon registry'),
    launch: publicPathPresence(join(processScope.dir, 'launch.json'), 'independent daemon launch'),
    service: service.kind,
    manager: service.manager,
    unit: service.unitName ?? service.label ?? null,
    liveHosts: livePublicHostPids().map(host => ({ pid: host.pid, birth: host.birth })),
    liveClients: livePublicClientPids(),
    hostSeatHeld: await hostSeatHeld(hostSeat, 'independent daemon host seat facts'),
    adminSeatHeld: await hostSeatHeld(adminSeat, 'independent daemon admin seat facts'),
    accountScopeDir,
    adminSeatAcquisitionPending: independentAdminSeatAcquisition !== undefined,
  }
}

function validateIndependentDaemonInput(message) {
  const verb = message.verb
  if (!INDEPENDENT_DAEMON_VERBS.has(verb)) {
    throw new Error(`INPUT_UNQUALIFIED: INDEPENDENT_DAEMON verb must be one of ${[...INDEPENDENT_DAEMON_VERBS].join(', ')}`)
  }
  const label = message.label ?? verb
  if (typeof label !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u.test(label)) {
    throw new Error('INPUT_UNQUALIFIED: INDEPENDENT_DAEMON label must be a path-safe lowercase component')
  }
  if (message.backend !== undefined && !INDEPENDENT_DAEMON_BACKENDS.has(message.backend)) {
    throw new Error('INPUT_UNQUALIFIED: INDEPENDENT_DAEMON backend must be omitted, direct, daemon or wire-local')
  }
  if (message.backend !== undefined && verb !== 'status') {
    throw new Error('INPUT_UNQUALIFIED: only daemon status accepts a backend override')
  }
  if (message.lines !== undefined) {
    if (verb !== 'logs') throw new Error('INPUT_UNQUALIFIED: only daemon logs accepts a lines bound')
    if (!Number.isInteger(message.lines) || message.lines < 1 || message.lines > 1000) {
      throw new Error('INPUT_UNQUALIFIED: daemon logs lines must be an integer in 1..1000')
    }
  }
  return {
    verb,
    label,
    backend: verb === 'status' ? (message.backend ?? 'omitted') : undefined,
    lines: verb === 'logs' ? message.lines : undefined,
  }
}

function beginIndependentDaemonProducer(label, verb) {
  const producer = {
    producerId: `independent-daemon-${String(++independentDaemonProducerSequence)}-${String(Date.now().toString(36))}`,
    launchId: undefined,
    profile: 'pi-tui',
    pair: undefined,
    label,
    verb,
    registeredAt: now(),
    spawnedAt: undefined,
    sponsored: undefined,
    helper: undefined,
    hostCandidate: undefined,
    previousHost: undefined,
    command: undefined,
    exit: undefined,
    helperSettlementPromise: undefined,
    settlementError: undefined,
    settled: false,
    settlement: Promise.withResolvers(),
  }
  producer.launchId = producer.producerId
  independentDaemonProducers.push(producer)
  syncIndependentDaemonReceipt()
  return producer
}

function independentDaemonArgv(verb, lines) {
  const argv = ['--profile', 'pi-tui', 'daemon', verb]
  if (verb === 'logs' && lines !== undefined) argv.push('--lines', String(lines))
  return argv
}

function spawnIndependentDaemonProducer(producer, backend) {
  assertLifecycleOpen(`${producer.label} independent daemon producer`)
  const env = { ...scene.installation.env }
  if (backend !== undefined && backend !== 'omitted') env.DSH_PI_TUI_BACKEND = backend
  const sponsored = spawnTrackedOnce(
    scene.installation.dshInvocation,
    independentDaemonArgv(producer.verb, producer.lines),
    scene.installation.profileDir,
    env,
    `${producer.label} independent daemon ${producer.verb}`,
    180_000,
    { kind: 'independent-daemon-cli', captureStreams: true },
  )
  producer.helper = sponsored.handle
  producer.spawnedAt = now()
  syncIndependentDaemonReceipt()
  return sponsored
}

/**
 * Consume the producer's real CLI close and terminal/group settlement exactly
 * once. Capture, registration or handler failure must still reach this owner;
 * a helper is only settled after `finishTrackedOnce` proved its close and group
 * terminal, and a rejected close waiter is recorded rather than inferred away.
 */
async function settleIndependentDaemonProducer(producer) {
  if (producer.helperSettlementPromise !== undefined) return await producer.helperSettlementPromise
  producer.helperSettlementPromise = (async () => {
    const sponsored = producer.sponsored
    if (sponsored === undefined) {
      producer.settlementError = 'the producer has no spawned CLI'
      return false
    }
    let exit
    try {
      exit = await sponsored.exit
    } catch (error) {
      producer.settlementError = `the CLI close waiter failed: ${boundedErrorText(error)}`
      return false
    }
    producer.exit = exit
    producer.command ??= {
      exit: { code: exit.code, signal: exit.signal },
      stdout: sponsored.output.stdout,
      stderr: sponsored.output.stderr,
      stdoutBytes: sponsored.output.stdout.length,
      stderrBytes: sponsored.output.stderr.length,
      truncated: sponsored.output.truncated,
    }
    let settled = false
    try {
      await finishTrackedOnce(sponsored.handle, sponsored.output, exit, `${producer.label} independent daemon ${producer.verb}`, {
        captureStreams: true,
        projectStdout: () => ({ stdout: '<captured>', stderrSummary: '' }),
      })
      settled = true
    } catch (error) {
      producer.settlementError = `the CLI terminal/group settlement failed: ${boundedErrorText(error)}`
      // finishTrackedOnce sets `finished` only after the real close and group
      // audit; a projection-only failure still proves the helper terminal.
      if (sponsored.handle.finished === true && sponsored.handle.exited === true) {
        settled = true
      }
    } finally {
      syncIndependentDaemonReceipt()
    }
    return settled
  })()
  return await producer.helperSettlementPromise
}

/**
 * Publish the producer's complete settlement. The handler/capture/auth/terminal
 * work and the real CLI close/group terminal are ONE joined fact: cleanup may
 * skip only this resolved projection, never a helper-terminal/handler-pending
 * producer.
 */
async function finishIndependentDaemonProducer(producer) {
  let settled = false
  try {
    settled = (await settleIndependentDaemonProducer(producer)) === true
  } catch (error) {
    producer.settlementError ??= boundedErrorText(error)
  }
  producer.settled = settled
  producer.settlement.resolve()
  syncIndependentDaemonReceipt()
}

/**
 * Observe the direct detached Host child while its real CLI parent is still
 * alive. The parent edge is the authority; a reparented/timed-out spawn is
 * `undefined`, never a guessed Host.
 */
async function waitForIndependentDaemonHost(producer, timeoutMs = 120_000) {
  const started = Date.now()
  let lastUnknown = []
  for (;;) {
    const scan = scanPublicProcessTree(producer.helper.child.pid, 'local-host.mjs', `${producer.label} Host`, {
      expectedEntry: publicInstalledEntry('local-host.mjs'),
      receiptEntry: 'local-host.mjs',
      profile: producer.profile,
      parentPid: producer.helper.child.pid,
      parentBirth: producer.helper.birth,
      tty: { kind: 'detached' },
      groupLeader: true,
      forbidEnv: ['DSH_PI_TUI_BACKEND'],
    })
    if (scan.kind === 'found') return scan.process
    if (scan.kind === 'none') lastUnknown = scan.unknown
    else lastUnknown = [{ code: scan.code ?? 'unknown', detail: scan.detail ?? null }]
    if (producer.helper.exited) return undefined
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${producer.label}: no direct local-host.mjs child appeared within ${String(timeoutMs)}ms${lastUnknown.length === 0 ? '' : `; unresolved reads: ${JSON.stringify(lastUnknown)}`}`)
    }
    await sleep(20)
  }
}

/** Wait for the captured Host's exact published registry/launch material. */
async function waitForIndependentDaemonHostMaterial(producer, timeoutMs = 180_000) {
  const host = producer.hostCandidate
  const registryPath = join(processScope.dir, 'instance.json')
  const launchPath = join(processScope.dir, 'launch.json')
  const started = Date.now()
  let lastError
  for (;;) {
    if (publicPathPresence(registryPath, `${producer.label} registry`) === 'present'
      && publicPathPresence(launchPath, `${producer.label} launch`) === 'present') {
      try {
        const files = readScopeFiles(scene.installation.dshHome, processScope.scopeId)
        if (files.registryMode !== 0o600 || files.launchMode !== 0o600) {
          throw new Error(`the Host material is not 0600 (${String(files.registryMode)}/${String(files.launchMode)})`)
        }
        assertPublicHostRecord(host, files.registry, files.launch)
        assertPublishedHostMatchesKernel(files.registry, `${producer.label} published Host`)
        return files
      } catch (error) {
        lastError = error
      }
    }
    if (producer.helper.exited && producer.helper.exitResult?.code !== 0) {
      throw new Error(`${producer.label}: the CLI exited ${JSON.stringify(producer.helper.exitResult)} before publishing the Host material${lastError === undefined ? '' : `: ${boundedError(lastError)}`}`)
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${producer.label}: the Host published no usable registry/launch material within ${String(timeoutMs)}ms${lastError === undefined ? '' : `: ${boundedError(lastError)}`}`)
    }
    await sleep(50)
  }
}

function commitIndependentDaemonHost(producer, files) {
  const host = producer.hostCandidate
  const registry = files.registry
  host.instanceId = registry.instanceId
  host.origin = registry.origin
  host.protocol = registry.protocol
  host.buildId = registry.buildId
  host.bundleVersion = registry.bundleVersion
  host.dshVersion = registry.dshVersion
  host.schema = registry.schema
  host.registryPath = files.registryPath
  host.launchPath = files.launchPath
  host.published = true
  host.winner = true
  syncIndependentDaemonReceipt()
  return host
}

/** The one authenticated current Host of this Scene, or a real refusal. */
function requireIndependentDaemonHost(reason) {
  const candidates = publicHosts.filter(host => host.reclaimed !== true
    && host.winner === true
    && host.instanceId !== undefined
    && host.authenticatedAt !== undefined)
  if (candidates.length !== 1) {
    throw new Error(`${reason}: expected exactly one authenticated independent Host, found ${String(candidates.length)}`)
  }
  const host = candidates[0]
  if (publicIdentityState({ pid: host.pid, birth: host.birth, entry: 'local-host.mjs' }) !== 'alive') {
    throw new Error(`${reason}: the recorded independent Host is not the live kernel process`)
  }
  return host
}

/** A read-only owned registration assertion used before start/restart/stop. */
async function assertIndependentDaemonHostCurrent(host, reason) {
  if (publicIdentityState({ pid: host.pid, birth: host.birth, entry: 'local-host.mjs' }) !== 'alive') {
    throw new Error(`${reason}: the independent Host is not the live kernel process`)
  }
  const files = readScopeFiles(scene.installation.dshHome, processScope.scopeId)
  if (files.registryMode !== 0o600 || files.launchMode !== 0o600) {
    throw new Error(`${reason}: the independent Host material is not 0600`)
  }
  assertPublicHostRecord(host, files.registry, files.launch)
  assertPublishedHostMatchesKernel(files.registry, reason)
  const authentication = await waitForPublicHostAuthentication(
    { label: reason, terminal: undefined },
    files.registry,
    files.launch,
    30_000,
    { allowClosed: true },
  )
  if (authentication.identity === undefined || host.instanceId !== files.registry.instanceId) {
    throw new Error(`${reason}: the current official authentication does not bind the recorded Host`)
  }
  assertPublicHostOwnership(host, `${reason}: post-auth`, host.birth)
  return files
}

/**
 * The shared destructive pre-proof: exact current material, official
 * authentication, then the exact kernel birth and detached group. It performs
 * no signal itself.
 */
async function assertPublicHostStoppable(host, reason) {
  await bindLatePublicHostRegistry(host, reason)
  assertPublicHostOwnership(host, `${reason}:before`)
  const files = readScopeFiles(scene.installation.dshHome, processScope.scopeId)
  const owner = publicAttemptOwner(host)
  if (owner === undefined) throw new Error(`${reason}: the public Host has no owning producer`)
  const authentication = await waitForPublicHostAuthentication(owner, files.registry, files.launch, 30_000, { allowClosed: true })
  if (authentication.identity === undefined || host.instanceId !== files.registry.instanceId) {
    throw new Error(`${reason}: the current official authentication does not bind the captured Host`)
  }
  assertPublicHostOwnership(host, `${reason}:post-auth`, host.birth)
  if (Number.isInteger(host.pgid)) {
    const members = kernelGroupLiveMemberPids(processKernelReaders(), host.pgid, `${reason}: group`)
      .filter(pid => pid !== host.pid)
    if (members.length > 0) throw new Error(`${reason}: the Host group has live members before the signal: ${JSON.stringify(members)}`)
  }
}

/**
 * The shared post-stop scope/material/seat proof: the exact Profile registry and
 * launch material are gone, the Host kernel seat and the qualification Client
 * seat are free. The caller owns the process-level terminal wait and the group
 * check that precede it.
 */
async function assertStoppedScopeMaterialAndSeats(reason) {
  const registryPath = join(processScope.dir, 'instance.json')
  const launchPath = join(processScope.dir, 'launch.json')
  const registryPresence = publicPathPresence(registryPath, `${reason} registry`)
  const launchPresence = publicPathPresence(launchPath, `${reason} launch`)
  if (registryPresence !== 'absent' || launchPresence !== 'absent') {
    throw new Error(`${reason}: scope material remains after product stop: registry=${registryPresence} launch=${launchPresence}`)
  }
  await assertSceneHostSeatFree(reason)
  await assertClientSeatFree(scene.installation, processScope.scopeId, reason)
}

/** The ONE post-stop terminal proof shared by PTY and headless control. */
async function assertStoppedPublicHostTerminal(host, reason) {
  await waitForPublicHostTerminal(host, reason, 60_000)
  if (Number.isInteger(host.pgid)) {
    const remaining = kernelGroupLiveMemberPids(processKernelReaders(), host.pgid, `${reason} group after stop`)
    if (remaining.length > 0) throw new Error(`${reason}: the Host group still has live members after stop: ${JSON.stringify(remaining)}`)
  }
  await assertStoppedScopeMaterialAndSeats(reason)
}

function markIndependentDaemonHostStopped(host, outcome) {
  host.reclaimed = true
  host.normalStop = true
  host.stoppedAt = now()
  host.terminalOutcome = outcome
  syncIndependentDaemonReceipt()
}

/**
 * The restart ordering cut: at the new direct-child capture, the previous Host
 * must already be the exact gone/reused kernel identity and its process group
 * terminal. No waiting is allowed here; a product that starts the successor
 * before the predecessor is terminal must fail this oracle.
 */
function assertIndependentPreviousHostTerminalAtCapture(host, label) {
  const state = publicIdentityState({ pid: host.pid, birth: host.birth, entry: 'local-host.mjs' })
  if (state !== 'gone' && state !== 'reused') {
    throw new Error(`${label}: the previous Host kernel is ${state} at the new-child capture cut`)
  }
  if (Number.isInteger(host.pgid)) {
    const members = kernelGroupLiveMemberPids(processKernelReaders(), host.pgid, `${label}: previous group`)
    if (members.length > 0) {
      throw new Error(`${label}: the previous Host group still has live members at the new-child capture cut: ${JSON.stringify(members)}`)
    }
  }
}

async function independentDaemonResult(producer, host, previousHost, extras = {}) {
  if (producer.command.truncated === true) {
    throw new Error(`${producer.label}: the bounded independent CLI output was truncated`)
  }
  const scope = await independentDaemonScopeFacts()
  assertNoLiveSurfaceClients(scope, producer.label)
  return {
    producerId: producer.producerId,
    label: producer.label,
    verb: producer.verb,
    exit: producer.command.exit,
    stdout: producer.command.stdout,
    stderr: producer.command.stderr,
    stdoutBytes: producer.command.stdoutBytes,
    stderrBytes: producer.command.stderrBytes,
    truncated: producer.command.truncated,
    helperEntryId: producer.helper.entryId,
    helperPid: producer.helper.child.pid ?? null,
    helperBirth: producer.helper.birth ?? null,
    helperFinished: producer.helper.finished === true,
    host: host === undefined || host === null ? null : publicDaemonHostFacts(host),
    previousHost: previousHost === undefined || previousHost === null ? null : publicDaemonHostFacts(previousHost),
    hosts: publicHosts.map(publicDaemonHostFacts),
    scope,
    ...extras,
  }
}

/**
 * Run one real public management invocation through the existing tracked-helper
 * lifecycle. start/restart additionally capture the direct detached Host child
 * while the CLI is alive and prove its authenticated identity. The command's
 * real exit/stdout/stderr are returned, never converted into fixture throws.
 */
async function runIndependentDaemonProducer(producer, backend, options = {}) {
  const sponsored = spawnIndependentDaemonProducer(producer, backend)
  producer.sponsored = sponsored
  const captureRequired = producer.verb === 'start' || producer.verb === 'restart'
  const capturePromise = captureRequired
    ? waitForIndependentDaemonHost(producer)
    : Promise.resolve(undefined)
  try {
    // Register the exact direct child while its CLI parent is still alive,
    // before any later failure can lose the ownership row.
    const captured = await capturePromise
    if (captured !== undefined) {
      producer.hostCandidate = registerPublicHostCandidate(captured, producer, 'cli-direct-child-before-registry')
      syncIndependentDaemonReceipt()
      if (producer.verb === 'restart') {
        const previousHost = options.previousHost
        if (previousHost === undefined) {
          throw new Error(`${producer.label}: restart had no previous Host to prove terminal`)
        }
        assertIndependentPreviousHostTerminalAtCapture(previousHost, `${producer.label} restart`)
      }
    }
    // Consume the real close/terminal obligation before any post-command
    // decision. A capture/registration failure still reaches the same join in
    // the finally block, so this producer is never marked settled first.
    await settleIndependentDaemonProducer(producer)
    if (producer.settlementError !== undefined) {
      throw new Error(`${producer.label}: ${producer.settlementError}`)
    }
    if (producer.exit === undefined) {
      throw new Error(`${producer.label}: the real CLI terminal is unproven`)
    }
    const exit = producer.exit
    if (captureRequired && producer.hostCandidate !== undefined) {
      const host = producer.hostCandidate
      await processProbeHold('independent-daemon-host-captured', {
        workerPid: receipt.worker?.pid,
        workerPpid: receipt.worker?.ppid,
        workerBirth: receipt.worker?.birth,
        producerId: producer.producerId,
        label: producer.label,
        verb: producer.verb,
        cliPid: producer.helper.child.pid,
        cliBirth: producer.helper.birth,
        hostPid: host.pid,
        hostBirth: host.birth,
        hostPpid: host.ppidAtCapture,
        hostParentBirth: host.parentBirthAtCapture,
        scopeId: processScope.scopeId,
        registry: publicPathPresence(join(processScope.dir, 'instance.json'), 'independent daemon checkpoint registry'),
        helperFinished: producer.helper.finished === true,
        ackOutstanding: true,
      })
      const files = await waitForIndependentDaemonHostMaterial(producer)
      const authentication = await waitForPublicHostAuthentication(producer, files.registry, files.launch, 120_000)
      host.authenticatedAt = authentication.authenticatedAt
      host.identity = authentication.identity
      commitIndependentDaemonHost(producer, files)
    }
    if (producer.verb === 'start') {
      if (producer.hostCandidate !== undefined) {
        return await independentDaemonResult(producer, producer.hostCandidate)
      }
      if (options.race !== true) {
        const warmHost = options.warmHost
        if (warmHost !== undefined && exit.code === 0) {
          await assertIndependentDaemonHostCurrent(warmHost, `${producer.label} warm reuse`)
          return await independentDaemonResult(producer, warmHost)
        }
        if (exit.code === 0) {
          throw new Error(`${producer.label}: a successful cold start captured no direct Host child`)
        }
      }
      return await independentDaemonResult(producer, undefined)
    }
    if (producer.verb === 'restart') {
      const previousHost = options.previousHost
      if (producer.hostCandidate === undefined) {
        if (exit.code === 0) throw new Error(`${producer.label}: a successful restart captured no new direct Host child`)
        return await independentDaemonResult(producer, undefined, previousHost)
      }
      if (exit.code === 0) {
        if (previousHost === undefined) throw new Error(`${producer.label}: restart had no previous Host to prove terminal`)
        // The ordering fact was asserted at the new-child capture. Re-prove it
        // after the successor authenticates, without waiting to manufacture it.
        assertIndependentPreviousHostTerminalAtCapture(previousHost, `${producer.label} restart post-auth`)
        markIndependentDaemonHostStopped(previousHost, 'restart-stopped')
      }
      return await independentDaemonResult(producer, producer.hostCandidate, previousHost)
    }
    if (producer.verb === 'stop') {
      const host = options.host
      if (exit.code === 0) {
        const fields = parseDaemonStatusFields(producer.command.stdout)
        if (fields.host !== 'stopped') {
          throw new Error(`${producer.label}: a successful stop did not report host=stopped: ${JSON.stringify(fields)}`)
        }
        if (host !== undefined) {
          await assertStoppedPublicHostTerminal(host, `${producer.label} stop`)
          markIndependentDaemonHostStopped(host, 'public-stop')
        }
      }
      return await independentDaemonResult(producer, host)
    }
    const host = publicHosts.find(candidate => candidate.reclaimed !== true && candidate.winner === true) ?? null
    if (producer.verb === 'status' && host !== null) {
      // The B isolation cut must observe the full current registration and
      // kernel identity, not a cached display projection.
      await assertIndependentDaemonHostCurrent(host, `${producer.label} status`)
    }
    return await independentDaemonResult(producer, host)
  } finally {
    await settleIndependentDaemonProducer(producer)
  }
}

async function handleIndependentDaemon(message) {
  await modulesReady
  assertIndependentDaemonScene('INDEPENDENT_DAEMON')
  assertLifecycleOpen('INDEPENDENT_DAEMON')
  assertNoBootstrapCliPatch('INDEPENDENT_DAEMON')
  const { verb, label, backend, lines } = validateIndependentDaemonInput(message)
  if (independentDaemonProducers.some(producer => producer.settled !== true)) {
    throw new Error('INDEPENDENT_DAEMON: another independent daemon producer is still in flight')
  }
  const active = publicHosts.filter(host => host.reclaimed !== true)
  const cold = active.length === 0
  let warmHost
  if (verb === 'start') {
    if (cold) {
      await assertPublicColdStartOwnership(`${label} independent daemon start`, 'pi-tui')
    } else {
      warmHost = requireIndependentDaemonHost(`${label} independent daemon warm start`)
      await assertIndependentDaemonHostCurrent(warmHost, `${label} independent daemon warm start`)
    }
  }
  let previousHost
  if (verb === 'restart') {
    previousHost = requireIndependentDaemonHost(`${label} independent daemon restart`)
    await assertIndependentDaemonHostCurrent(previousHost, `${label} independent daemon restart`)
  }
  let stopHost
  if (verb === 'stop') {
    const live = publicHosts.filter(host => host.reclaimed !== true
      && host.winner === true
      && host.authenticatedAt !== undefined)
    if (live.length > 1) throw new Error(`${label}: more than one authenticated Host exists for stop`)
    if (live.length === 1) {
      stopHost = live[0]
      await assertPublicHostStoppable(stopHost, `${label} independent daemon stop`)
    }
  }
  if (verb === 'uninstall') {
    if (!cold) warmHost = requireIndependentDaemonHost(`${label} independent daemon uninstall`)
  }
  const producer = beginIndependentDaemonProducer(label, verb)
  producer.lines = lines
  try {
    return await runIndependentDaemonProducer(producer, backend, { cold, warmHost, previousHost, host: stopHost })
  } catch (error) {
    producer.failure = boundedErrorText(error)
    throw error
  } finally {
    await finishIndependentDaemonProducer(producer)
  }
}

/**
 * Two real CLI starts in ONE Supervisor request. They must not be serialized by
 * a second Worker request: both children are spawned before either is awaited.
 */
async function handleIndependentDaemonRaceStart() {
  await modulesReady
  assertIndependentDaemonScene('INDEPENDENT_DAEMON_RACE_START')
  assertLifecycleOpen('INDEPENDENT_DAEMON_RACE_START')
  assertNoBootstrapCliPatch('INDEPENDENT_DAEMON_RACE_START')
  if (independentDaemonProducers.some(producer => producer.settled !== true)) {
    throw new Error('INDEPENDENT_DAEMON_RACE_START: another producer is still in flight')
  }
  if (publicHosts.some(host => host.reclaimed !== true)) {
    throw new Error('INDEPENDENT_DAEMON_RACE_START: the two-start race requires a cold Scene')
  }
  await assertPublicColdStartOwnership('independent daemon two-start race', 'pi-tui')
  const left = beginIndependentDaemonProducer('race-left', 'start')
  const right = beginIndependentDaemonProducer('race-right', 'start')
  try {
    const settled = await Promise.allSettled([
      runIndependentDaemonProducer(left, undefined, { race: true }),
      runIndependentDaemonProducer(right, undefined, { race: true }),
    ])
    for (const [index, outcome] of settled.entries()) {
      if (outcome.status === 'rejected') {
        const producer = index === 0 ? left : right
        producer.failure = boundedErrorText(outcome.reason)
      }
    }
    const failures = settled.filter(outcome => outcome.status === 'rejected')
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map(outcome => outcome.reason),
        `INDEPENDENT_DAEMON_RACE_START: ${String(failures.length)} producer(s) failed`,
      )
    }
    const winners = publicHosts.filter(host => host.reclaimed !== true && host.winner === true)
    if (winners.length !== 1) {
      throw new Error(`INDEPENDENT_DAEMON_RACE_START: expected exactly one authenticated Host, found ${String(winners.length)}`)
    }
    const host = winners[0]
    if (host.authenticatedAt === undefined) {
      throw new Error('INDEPENDENT_DAEMON_RACE_START: the race winner is not authenticated')
    }
    const scope = await independentDaemonScopeFacts()
    assertNoLiveSurfaceClients(scope, 'INDEPENDENT_DAEMON_RACE_START')
    return {
      producers: settled.map(outcome => outcome.value),
      host: publicDaemonHostFacts(host),
      hosts: publicHosts.map(publicDaemonHostFacts),
      scope,
    }
  } finally {
    for (const producer of [left, right]) await finishIndependentDaemonProducer(producer)
  }
}

/**
 * Release the ONE assigned admin seat and join a bind that may still be in
 * flight. A bind canceled by cleanup is closed by whichever continuation gets
 * the real handle; an unresolved bind is reported as an ownership failure.
 */
async function releaseIndependentAdminSeat(reason) {
  let unresolved = false
  const acquisition = independentAdminSeatAcquisition
  if (acquisition !== undefined) {
    acquisition.cancelled = true
    let bindSettled = acquisition.promise === undefined
    let bindError
    let seat
    if (acquisition.promise !== undefined) {
      seat = await Promise.race([
        acquisition.promise.then(
          value => { bindSettled = true; return value },
          error => { bindSettled = true; bindError = error; return undefined },
        ),
        sleep(15_000).then(() => undefined),
      ])
    }
    if (!bindSettled) {
      // A timeout is unknown ownership, not a release.
      unresolved = true
      appendNote('independent-admin-seat-acquisition-unresolved', { reason })
    } else if (seat !== undefined) {
      if (acquisition.seat === undefined) acquisition.seat = seat
    } else if (bindError !== undefined) {
      // A completed refusal owns no seat; it is a joined outcome, not unknown.
      appendNote('independent-admin-seat-acquisition-refused', { reason, error: boundedErrorText(bindError) })
    }
    if (acquisition.seat !== undefined) {
      try {
        await acquisition.seat.close()
        acquisition.seat = undefined
      } catch (error) {
        unresolved = true
        appendNote('independent-admin-seat-acquisition-release-failed', { reason, error: boundedErrorText(error) })
      }
    }
    if (independentAdminSeatAcquisition === acquisition) independentAdminSeatAcquisition = undefined
  }
  if (independentAdminSeat !== undefined) {
    const held = independentAdminSeat
    try {
      await held.seat.close()
      if (independentAdminSeat === held) independentAdminSeat = undefined
    } catch (error) {
      unresolved = true
      appendNote('independent-admin-seat-release-failed', { reason, error: boundedErrorText(error) })
    }
  }
  syncIndependentDaemonReceipt()
  return { unresolved }
}

async function handleHoldIndependentAdminSeat() {
  await modulesReady
  assertIndependentDaemonScene('INDEPENDENT_ADMIN_SEAT_HOLD')
  assertLifecycleOpen('INDEPENDENT_ADMIN_SEAT_HOLD')
  assertNoBootstrapCliPatch('INDEPENDENT_ADMIN_SEAT_HOLD')
  if (independentAdminSeat !== undefined || independentAdminSeatAcquisition !== undefined) {
    throw new Error('INDEPENDENT_ADMIN_SEAT_HOLD: an admin seat is already acquired or pending')
  }
  if (independentDaemonProducers.some(producer => producer.settled !== true)) {
    throw new Error('INDEPENDENT_ADMIN_SEAT_HOLD: a mutating producer is still in flight')
  }
  const scopeId = processScope.scopeId
  const acquisition = { cancelled: false, promise: undefined, seat: undefined }
  independentAdminSeatAcquisition = acquisition
  try {
    if (process.platform === 'linux') {
      acquisition.promise = bindProcessSeat(`${INDEPENDENT_ADMIN_SEAT_PREFIX}${scopeId.slice(0, 40)}`, 'DAEMON_CONTROL_BUSY')
    } else if (process.platform === 'darwin') {
      acquisition.promise = bindDarwinKernelSeat(darwinHostProfileSeatDir(scopeId), scopeId, 'admin', 'DAEMON_CONTROL_BUSY')
    } else {
      throw new Error('INDEPENDENT_ADMIN_SEAT_HOLD: the real admin seat is implemented on Linux and macOS only')
    }
    const seat = await acquisition.promise
    acquisition.seat = seat
    if (acquisition.cancelled || lifecycleClosed) {
      await seat.close()
      acquisition.seat = undefined
      throw new Error('INDEPENDENT_ADMIN_SEAT_HOLD: the lifecycle closed during the real admin-seat bind')
    }
    independentAdminSeat = { seat, scopeId, platform: process.platform }
    syncIndependentDaemonReceipt()
    return {
      held: true,
      platform: process.platform,
      scopeId,
      kind: process.platform === 'darwin' ? 'darwin-file' : 'linux-abstract',
    }
  } finally {
    if (independentAdminSeatAcquisition === acquisition) independentAdminSeatAcquisition = undefined
    syncIndependentDaemonReceipt()
  }
}

async function handleReleaseIndependentAdminSeat() {
  await modulesReady
  assertIndependentDaemonScene('INDEPENDENT_ADMIN_SEAT_RELEASE')
  assertNoBootstrapCliPatch('INDEPENDENT_ADMIN_SEAT_RELEASE')
  if (independentAdminSeat === undefined && independentAdminSeatAcquisition === undefined) {
    throw new Error('INDEPENDENT_ADMIN_SEAT_RELEASE: no admin seat is held')
  }
  const result = await releaseIndependentAdminSeat('INDEPENDENT_ADMIN_SEAT_RELEASE')
  if (result.unresolved) throw new Error('INDEPENDENT_ADMIN_SEAT_RELEASE: the real seat release is unproven')
  return { released: true, platform: process.platform, scopeId: processScope.scopeId }
}

/**
 * Join every in-flight headless producer before the generic helper termination
 * can drop a real parent edge. A captured Host is durable: its CLI may be
 * terminated and joined. A producer with no captured Host keeps observing the
 * registered spawn until the bounded window ends, then is terminated by the
 * existing owned-entry primitive and joined.
 */
async function settleIndependentDaemonHandlers(reason) {
  const problems = []
  for (const producer of independentDaemonProducers) {
    if (producer.settled === true) continue
    // The handler's own finally publishes the complete handler + CLI/group
    // settlement. Await that existing owner; never skip a helper-terminal but
    // handler-pending producer, and never signal its unresolved parent here.
    const joined = await Promise.race([
      producer.settlement.promise.then(() => true),
      sleep(30_000).then(() => false),
    ])
    if (!joined || producer.settled !== true) {
      problems.push(`${producer.label}: the joined handler/CLI settlement is unproven (${producer.settlementError ?? 'unresolved'})`)
    }
  }
  const known = new Set(publicHosts.map(host => `${String(host.pid)}:${host.birth}`))
  const uncaptured = livePublicHostPids().filter(host => !known.has(`${String(host.pid)}:${host.birth}`))
  if (uncaptured.length > 0) {
    problems.push(`live public Host(s) exist without a captured producer edge: ${JSON.stringify(uncaptured)}`)
  }
  if (problems.length > 0) {
    throw new Error(`${reason}: independent daemon producers are not joined: ${problems.join('; ')}`)
  }
}

function auditIndependentDaemonLedger(reason) {
  const problems = []
  for (const producer of independentDaemonProducers) {
    if (producer.settled !== true) problems.push(`${producer.label}: the producer is not settled`)
    if (producer.command === undefined) problems.push(`${producer.label}: no real CLI terminal was recorded`)
    if (producer.helper !== undefined) {
      if (producer.helper.finished !== true) problems.push(`${producer.label}: the CLI helper is not finished`)
      const state = publicIdentityState({
        pid: producer.helper.child.pid,
        birth: producer.helper.birth,
        entry: 'installed-cli',
      })
      if (state === 'alive' || state === 'unknown') problems.push(`${producer.label}: the CLI helper is ${state}`)
    }
  }
  if (independentAdminSeat !== undefined) problems.push('the independent admin seat is still held')
  if (independentAdminSeatAcquisition !== undefined) problems.push('an independent admin-seat bind is still pending')
  if (problems.length > 0) throw new Error(`${reason}: independent daemon ledger audit failed: ${problems.join('; ')}`)
}

async function handlePublicDaemonHeadless(message) {
  requireProcessScene('PUBLIC_DAEMON_HEADLESS')
  assertLifecycleOpen('PUBLIC_DAEMON_HEADLESS')
  assertNoIndependentDaemonMode('PUBLIC_DAEMON_HEADLESS')
  const label = message.label
  if (typeof label !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u.test(label)) {
    throw new Error('INPUT_UNQUALIFIED: PUBLIC_DAEMON_HEADLESS label must be a path-safe lowercase component')
  }
  if (message.backend !== 'daemon') throw new Error('INPUT_UNQUALIFIED: PUBLIC_DAEMON_HEADLESS only exercises the daemon backend')
  const built = publicCliArgs({ args: message.args ?? {} }, 'pi-tui')
  const helper = await runTrackedOnce(scene.installation.dshInvocation,
    built.argv,
    scene.installation.profileDir,
    { ...scene.installation.env, DSH_PI_TUI_BACKEND: 'daemon' },
    `${label} headless daemon refusal`,
    120_000)
  return {
    exit: helper.exitResult,
    text: (helper.outputText ?? '').replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(-4000),
  }
}

function sceneNodeName() {
  return scene.installation.dshInvocation[0].split('/').at(-1)
}

/** Write the fixed authority-control fixtures; no caller-supplied command/PID/env. */
function writePublicAuthorityFixtures(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const child = join(dir, 'authority-child.mjs')
  writeFileSync(child, `import { writeFileSync } from 'node:fs'
const selected = {}
for (const key of ['DSH_HOME', 'SPLIT_PROCESS_PROFILE', 'SPLIT_PROCESS_DSH_ANCHOR', 'P1D_AUTH_DUPLICATE', 'P1D_AUTH_SPACE', 'P1D_AUTH_ASSIGN']) {
  selected[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : null
}
writeFileSync(process.env.P1D_AUTH_OUT, JSON.stringify({
  pid: process.pid,
  ppid: process.ppid,
  execPath: process.execPath,
  argv: process.argv,
  stdinIsTTY: process.stdin.isTTY === true,
  selected,
}))
setInterval(() => {}, 1000)
`, { mode: 0o600 })
  const parent = join(dir, 'authority-parent.mjs')
  writeFileSync(parent, `import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
const child = process.env.P1D_AUTH_CHILD
const shared = { ...process.env }
const first = spawn(process.execPath, [child], { stdio: 'inherit', env: { ...shared, P1D_AUTH_OUT: process.env.P1D_AUTH_CHILD_OUT } })
writeFileSync(process.env.P1D_AUTH_PARENT_OUT, JSON.stringify({ pid: process.pid, ppid: process.ppid, child: first.pid }))
let second
setInterval(() => {
  if (second === undefined && existsSync(process.env.P1D_AUTH_TRIGGER)) {
    second = spawn(process.execPath, [child], { stdio: 'ignore', env: { ...shared, P1D_AUTH_OUT: process.env.P1D_AUTH_SECOND_OUT } })
    writeFileSync(process.env.P1D_AUTH_SECOND_PID_OUT, JSON.stringify({ pid: second.pid }))
  }
}, 25)
setInterval(() => {}, 1000)
`, { mode: 0o600 })
  const otherDir = join(dir, 'other')
  mkdirSync(otherDir, { recursive: true, mode: 0o700 })
  const other = join(otherDir, 'authority-child.mjs')
  writeFileSync(other, readFileSync(child, 'utf8'), { mode: 0o600 })
  const python = join(dir, 'execve.py')
  writeFileSync(python, `import ctypes,json,os,sys,time
node=sys.argv[1]
child=sys.argv[2]
env=json.loads(os.environ["P1D_AUTH_EXEC_ENV"])
argv=[node,child]
pid=os.fork()
if pid == 0:
    libc=ctypes.CDLL(None,use_errno=True)
    libc.execve.argtypes=[ctypes.c_char_p,ctypes.POINTER(ctypes.c_char_p),ctypes.POINTER(ctypes.c_char_p)]
    argv_p=(ctypes.c_char_p*(len(argv)+1))(*[x.encode() for x in argv],None)
    env_p=(ctypes.c_char_p*(len(env)+1))(*[x.encode() for x in env],None)
    libc.execve(node.encode(),argv_p,env_p)
    os._exit(127)
while True:
    time.sleep(1)
`, { mode: 0o600 })
  const wrapper = join(dir, 'execve-wrapper.mjs')
  writeFileSync(wrapper, `import {spawn} from 'node:child_process'
const [python, node, child] = process.argv.slice(2)
spawn(python, [process.argv[1].replace(/execve-wrapper\\.mjs$/u, 'execve.py'), node, child], {
  stdio: 'ignore',
  env: process.env,
  detached: false,
})
setInterval(() => {}, 1000)
`, { mode: 0o600 })
  return { child, parent, other, python, wrapper }
}

async function waitForAuthorityFile(path, label, timeoutMs = 30_000) {
  const started = Date.now()
  for (;;) {
    if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'))
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: no fixture fact appeared within ${String(timeoutMs)}ms`)
    await sleep(20)
  }
}

function authorityAdmissionReason(obs, observation, expected) {
  const result = obs.admit(observation, expected)
  return result.admitted === true ? 'admitted' : result.reason
}

function registerAuthorityHelper({ entryId, kind, label, child, dir }) {
  const handle = registerHelperHandle({ entryId, kind, label, child, dir })
  handle.authorityKind = kind
  return handle
}

/** One fixed, fully controlled native authority-control run. */
async function handlePublicAuthorityControl(message) {
  assertNoIndependentDaemonMode('PUBLIC_AUTHORITY_CONTROL')
  requireProcessScene('PUBLIC_AUTHORITY_CONTROL')
  assertLifecycleOpen('PUBLIC_AUTHORITY_CONTROL')
  const obs = requirePublicObservation('PUBLIC_AUTHORITY_CONTROL')
  const dir = join(scene.workDir, 'public-authority')
  if (existsSync(dir)) throw new Error('PUBLIC_AUTHORITY_CONTROL: the fixed fixture directory already exists')
  const files = writePublicAuthorityFixtures(dir)
  const home = join(dir, 'home')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  const helpers = []
  const closeErrors = []
  let terminal
  let sentinel
  let sentinelHandle
  const facts = {
    kind: 'PUBLIC_AUTHORITY_CONTROL',
    platform: process.platform,
    probe: obs.probe(),
    negative: {},
    enumeration: {},
    registry: {},
    cleanup: {},
    sentinel: {},
  }
  try {
    publicAuthoritySettlement = (() => {
      let resolve
      const promise = new Promise(settle => { resolve = settle })
      return { promise, resolve, settled: false }
    })()
    const split = createSplitTerminal({
      prefix: 'public-authority',
      traceDirectory: join(scene.workDir, 'trace'),
      artifactsDirectory: join(scene.workDir, 'artifacts'),
    })
    terminal = split.terminal
    if (publicAuthorityProducer !== undefined) throw new Error('PUBLIC_AUTHORITY_CONTROL: a previous producer reservation is still registered')
    publicAuthorityProducer = {
      label: 'authority producer',
      terminal,
      sessionId: split.sessionId,
      admissionOpen: true,
      nativeRunAttempted: false,
      shellIdentity: undefined,
      settled: false,
    }
    assertPublicAuthorityAdmission('PUBLIC_AUTHORITY_CONTROL before sentinel')
    sentinel = spawn('/bin/sleep', ['120'], { stdio: 'ignore', detached: true })
    sentinelHandle = registerAuthorityHelper({
      entryId: 'public-authority-sentinel', kind: 'authority-sentinel', label: 'authority sentinel',
      child: sentinel, dir,
    })
    helpers.push(sentinelHandle)
    facts.sentinel = { pid: sentinel.pid, birth: sentinelHandle.birth }
    const out = {
      parent: join(dir, 'parent.json'),
      child: join(dir, 'child.json'),
      second: join(dir, 'second.json'),
      detached: join(dir, 'detached.json'),
      missing: join(dir, 'missing.json'),
      duplicate: join(dir, 'duplicate.json'),
      malformed: join(dir, 'malformed.json'),
      trigger: join(dir, 'spawn-second'),
    }
    const baseEnv = {
      ...scene.installation.env,
      DSH_HOME: home,
      SPLIT_PROCESS_PROFILE: 'pi-tui',
      SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
      P1D_AUTH_CHILD: files.child,
      P1D_AUTH_PARENT_OUT: out.parent,
      P1D_AUTH_CHILD_OUT: out.child,
      P1D_AUTH_TRIGGER: out.trigger,
      P1D_AUTH_SECOND_OUT: out.second,
      P1D_AUTH_SECOND_PID_OUT: join(dir, 'second-pid.json'),
      P1D_AUTH_DUPLICATE: 'first',
      P1D_AUTH_SPACE: 'a b c',
      P1D_AUTH_ASSIGN: 'x=y=z',
    }
    assertPublicAuthorityAdmission('PUBLIC_AUTHORITY_CONTROL before PTY run')
    publicAuthorityProducer.nativeRunAttempted = true
    const opened = await withProcessNativeOperation('public-authority-run', 'public-authority',
      () => terminal.run(process.execPath, [files.parent], {
        cwd: dir, cols: 120, rows: 40, waitReady: false, env: baseEnv,
      }))
    const shellPid = opened.shell_pid
    if (!Number.isInteger(shellPid) || shellPid <= 0) throw new Error('PUBLIC_AUTHORITY_CONTROL: the native PTY has no shell PID')
    const shellIdentity = captureShellIdentity(shellPid, 'PUBLIC_AUTHORITY_CONTROL shell')
    publicAuthorityProducer.shellPid = shellPid
    publicAuthorityProducer.shellIdentity = shellIdentity
    const shellTty = capturePublicShellTty(shellPid, 'PUBLIC_AUTHORITY_CONTROL shell')
    const parentGround = await waitForAuthorityFile(out.parent, 'authority parent')
    const parentObservation = obs.observeFull(shellPid)
    if (parentObservation.kind !== 'alive') {
      throw new Error(`PUBLIC_AUTHORITY_CONTROL: the controlled parent is ${parentObservation.kind}/${String(parentObservation.code)}`)
    }
    const parentExpected = {
      birth: parentObservation.birth,
      entry: files.parent,
      home,
      profile: 'pi-tui',
      anchor: scene.installation.anchor,
      uid,
      tty: { kind: 'foreground', shell: shellTty },
      requireEnv: true,
    }
    if (authorityAdmissionReason(obs, parentObservation, parentExpected) !== 'admitted') {
      throw new Error('PUBLIC_AUTHORITY_CONTROL: the controlled parent did not pass the public admission')
    }
    const childGround = await waitForAuthorityFile(out.child, 'authority child')
    const childObservation = obs.observeFull(childGround.pid, { parentPid: shellPid })
    if (childObservation.kind !== 'alive') {
      throw new Error(`PUBLIC_AUTHORITY_CONTROL: the controlled child is ${childObservation.kind}/${String(childObservation.code)}`)
    }
    const childExpected = {
      ...parentExpected,
      birth: childObservation.birth,
      entry: files.child,
      parentPid: shellPid,
      parentBirth: shellIdentity.birth,
    }
    const childAdmission = obs.admit(childObservation, childExpected)
    if (childAdmission.admitted !== true) {
      throw new Error(`PUBLIC_AUTHORITY_CONTROL: the controlled child did not pass the public admission (${String(childAdmission.reason)})`)
    }
    if (childGround.ppid !== shellPid || childGround.execPath !== process.execPath
      || childGround.argv[0] !== process.execPath || childGround.argv[1] !== files.child
      || childGround.stdinIsTTY !== true) {
      throw new Error('PUBLIC_AUTHORITY_CONTROL: the real child argv/ppid/tty ground truth disagrees with the observation')
    }
    for (const [key, value] of Object.entries({
      DSH_HOME: home,
      SPLIT_PROCESS_PROFILE: 'pi-tui',
      SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
      P1D_AUTH_DUPLICATE: 'first',
      P1D_AUTH_SPACE: 'a b c',
      P1D_AUTH_ASSIGN: 'x=y=z',
    })) {
      if (childObservation.envMap.get(key) !== value || childGround.selected[key] !== value) {
        throw new Error(`PUBLIC_AUTHORITY_CONTROL: the controlled env ${key} disagrees with the real child`)
      }
    }
    if (process.platform === 'darwin') {
      if (childObservation.procargs?.querySize !== childObservation.procargs?.used) {
        throw new Error('PUBLIC_AUTHORITY_CONTROL: the real procargs query/used sizes disagree')
      }
      facts.probe = { ...obs.probe(), procargs: childObservation.procargs, ctty: childObservation.tty }
    }

    const childPids = obs.children(shellPid)
    if (childPids.kind !== 'ok' || !childPids.pids.includes(childGround.pid)) {
      throw new Error('PUBLIC_AUTHORITY_CONTROL: the real child enumeration did not include the controlled child')
    }
    assertPublicAuthorityAdmission('PUBLIC_AUTHORITY_CONTROL before next producer')
    writeFileSync(out.trigger, '', { mode: 0o600 })
    const second = await waitForAuthorityFile(join(dir, 'second-pid.json'), 'authority second child')
    const secondGround = await waitForAuthorityFile(out.second, 'authority second facts')
    const grown = obs.children(shellPid)
    if (grown.kind !== 'ok' || !grown.pids.includes(childGround.pid) || !grown.pids.includes(secondGround.pid)) {
      throw new Error('PUBLIC_AUTHORITY_CONTROL: the child enumeration did not grow with the real second child')
    }
    facts.enumeration = {
      before: { count: childPids.count, capacity: childPids.capacity },
      after: { count: grown.count, capacity: grown.capacity, secondPid: second.pid },
    }

    // The one fixed detached target is owned by the common tracked-helper
    // lifecycle, not by a parent fixture or a local signal loop.
    assertPublicAuthorityAdmission('PUBLIC_AUTHORITY_CONTROL before next producer')
    const detachedChild = spawn(process.execPath, [files.child], {
      cwd: dir, stdio: 'ignore', detached: true,
      env: { ...baseEnv, P1D_AUTH_OUT: out.detached },
    })
    const detachedHandle = registerAuthorityHelper({
      entryId: 'public-authority-detached', kind: 'authority-detached', label: 'authority detached target',
      child: detachedChild, dir,
    })
    helpers.push(detachedHandle)
    const detachedGround = await waitForAuthorityFile(out.detached, 'authority detached target')
    const detachedObservation = obs.observeFull(detachedGround.pid)
    if (detachedObservation.kind !== 'alive') throw new Error('PUBLIC_AUTHORITY_CONTROL: the detached target is not observable')
    const detachedExpected = {
      ...parentExpected,
      birth: detachedObservation.birth,
      entry: files.child,
      tty: { kind: 'detached' },
      groupLeader: true,
    }
    if (obs.admit(detachedObservation, detachedExpected).admitted !== true) {
      throw new Error('PUBLIC_AUTHORITY_CONTROL: the real detached target did not pass the public admission')
    }
    const detachedGroup = obs.groupMembers(detachedGround.pid)
    if (detachedGroup.kind !== 'ok' || !detachedGroup.members.some(member => member.pid === detachedGround.pid)) {
      throw new Error('PUBLIC_AUTHORITY_CONTROL: the detached target group does not contain the exact birth member')
    }
    facts.group = { pid: detachedGround.pid, birth: detachedObservation.birth, members: detachedGroup.members.length }

    const reason = (observation, expected) => authorityAdmissionReason(obs, observation, expected)
    facts.negative.wrongBirth = reason(childObservation, { ...childExpected, birth: `${childObservation.birth}-mismatch` })
    facts.negative.wrongEntry = reason(childObservation, { ...childExpected, entry: files.other })
    facts.negative.wrongHome = reason(childObservation, { ...childExpected, home: join(dir, 'other-home') })
    facts.negative.wrongProfile = reason(childObservation, { ...childExpected, profile: 'other' })
    facts.negative.wrongAnchor = reason(childObservation, { ...childExpected, anchor: join(dir, 'other-anchor') })
    facts.negative.wrongTty = reason(childObservation, { ...childExpected, tty: { kind: 'detached' } })

    const missingEnv = { ...baseEnv }
    delete missingEnv.SPLIT_PROCESS_DSH_ANCHOR
    assertPublicAuthorityAdmission('PUBLIC_AUTHORITY_CONTROL before next producer')
    const missingChild = spawn(process.execPath, [files.child], {
      cwd: dir, stdio: 'ignore', detached: true,
      env: { ...missingEnv, P1D_AUTH_OUT: out.missing },
    })
    const missingHandle = registerAuthorityHelper({
      entryId: 'public-authority-missing-env', kind: 'authority-missing-env', label: 'authority missing-env',
      child: missingChild, dir,
    })
    helpers.push(missingHandle)
    const missingGround = await waitForAuthorityFile(out.missing, 'missing-env child')
    const missingObservation = obs.observeFull(missingGround.pid)
    if (missingObservation.kind !== 'alive') throw new Error('PUBLIC_AUTHORITY_CONTROL: the missing-env child is not observable')
    facts.negative.missingEnv = reason(missingObservation, { ...parentExpected, birth: missingObservation.birth, entry: files.child })

    const execEnv = Object.entries({
      ...baseEnv,
      P1D_AUTH_OUT: out.duplicate,
      P1D_AUTH_DUPLICATE: 'first',
      FOO: 'one',
      FOO: 'two',
    }).map(([key, value]) => `${key}=${value}`)
    execEnv.push('FOO=two')
    assertPublicAuthorityAdmission('PUBLIC_AUTHORITY_CONTROL before next producer')
    const duplicateChild = spawn(process.execPath, [files.wrapper, '/usr/bin/python3', process.execPath, files.child], {
      cwd: dir, stdio: 'ignore', detached: true,
      env: { ...baseEnv, P1D_AUTH_EXEC_ENV: JSON.stringify(execEnv) },
    })
    const duplicateHandle = registerAuthorityHelper({
      entryId: 'public-authority-duplicate-env', kind: 'authority-duplicate-env', label: 'authority duplicate-env',
      child: duplicateChild, dir,
    })
    helpers.push(duplicateHandle)
    const duplicateGround = await waitForAuthorityFile(out.duplicate, 'duplicate-env child')
    const duplicateObservation = obs.observeFull(duplicateGround.pid)
    facts.negative.duplicateEnv = duplicateObservation.kind === 'alive'
      ? reason(duplicateObservation, { ...parentExpected, birth: duplicateObservation.birth, entry: files.child })
      : duplicateObservation.code

    const malformedOnly = [
      ...execEnv.filter(item => !item.startsWith('FOO=') && !item.startsWith('P1D_AUTH_OUT=')),
      `P1D_AUTH_OUT=${out.malformed}`,
      'NOEQUALS',
    ]
    assertPublicAuthorityAdmission('PUBLIC_AUTHORITY_CONTROL before next producer')
    const malformedChild = spawn(process.execPath, [files.wrapper, '/usr/bin/python3', process.execPath, files.child], {
      cwd: dir, stdio: 'ignore', detached: true,
      env: { ...baseEnv, P1D_AUTH_EXEC_ENV: JSON.stringify(malformedOnly), P1D_AUTH_OUT: out.malformed },
    })
    const malformedHandle = registerAuthorityHelper({
      entryId: 'public-authority-malformed-env', kind: 'authority-malformed-env', label: 'authority malformed-env',
      child: malformedChild, dir,
    })
    helpers.push(malformedHandle)
    const malformedGround = await waitForAuthorityFile(out.malformed, 'malformed-env child')
    const malformedObservation = obs.observeFull(malformedGround.pid)
    facts.negative.malformedEnv = malformedObservation.kind === 'alive'
      ? reason(malformedObservation, { ...parentExpected, birth: malformedObservation.birth, entry: files.child })
      : malformedObservation.code

    const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', detached: true })
    gone.unref()
    await new Promise(resolve => gone.once('exit', resolve))
    await sleep(30)
    facts.negative.goneChild = obs.observeFull(gone.pid).kind
    const foreign = obs.observeFull(1)
    facts.negative.unknownRead = foreign.kind === 'alive' ? 'alive' : `${foreign.kind}/${String(foreign.code)}`

    const present = join(dir, 'present.json')
    writeFileSync(present, '{}', { mode: 0o600 })
    facts.registry.present = obs.presence(present)
    facts.registry.absent = obs.presence(join(dir, 'absent.json'))
    const lockedDir = join(dir, 'locked')
    mkdirSync(lockedDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(lockedDir, 'material'), '{}', { mode: 0o600 })
    chmodSync(lockedDir, 0o000)
    try {
      obs.presence(join(lockedDir, 'material'))
      facts.registry.unknown = 'UNEXPECTED_PRESENT'
    } catch (error) {
      facts.registry.unknown = error.code === 'PATH_UNKNOWN' ? 'unknown' : `UNEXPECTED:${String(error.code)}`
    } finally {
      chmodSync(lockedDir, 0o700)
    }

    const kernel = processKernelReaders()
    assertKernelGroupSignalOwnership(kernel, detachedGround.pid, detachedObservation.birth, 'PUBLIC_AUTHORITY_CONTROL positive admission')
    let wrongBirthRefusal
    try {
      assertKernelGroupSignalOwnership(kernel, detachedGround.pid, `${detachedObservation.birth}-mismatch`, 'PUBLIC_AUTHORITY_CONTROL wrong birth')
      wrongBirthRefusal = 'UNEXPECTED_PASS'
    } catch (error) {
      wrongBirthRefusal = boundedErrorText(error)
    }
    let goneRefusal
    try {
      assertKernelGroupSignalOwnership(kernel, gone.pid, 'gone-birth', 'PUBLIC_AUTHORITY_CONTROL gone')
      goneRefusal = 'UNEXPECTED_PASS'
    } catch (error) {
      goneRefusal = boundedErrorText(error)
    }
    facts.signalAdmission = {
      positive: 'passed',
      wrongBirth: wrongBirthRefusal,
      gone: goneRefusal,
      signalsSent: 0,
    }
    const sentinelAfter = obs.observe(sentinel.pid)
    facts.sentinel.after = sentinelAfter.kind === 'alive' ? sentinelAfter.birth : `${sentinelAfter.kind}/${String(sentinelAfter.code)}`
    if (sentinelAfter.kind !== 'alive' || sentinelAfter.birth !== sentinelHandle.birth) {
      throw new Error('PUBLIC_AUTHORITY_CONTROL: the foreign sentinel changed birth')
    }
    return facts
  } catch (error) {
    facts.errorName = boundedErrorText(error)
    facts.errorDetail = error instanceof Error && error.stack !== undefined ? redactText(error.stack).slice(0, 2000) : boundedErrorText(error)
    throw error
  } finally {
    for (const path of [join(dir, 'spawn-second')]) {
      try { unlinkSync(path) } catch (error) { if (error?.code !== 'ENOENT') closeErrors.push(`trigger ${path}: ${boundedErrorText(error)}`) }
    }
    let producerSettlementError
    try {
      await settlePublicAuthorityProducer('PUBLIC_AUTHORITY_CONTROL cleanup')
    } catch (error) {
      producerSettlementError = boundedErrorText(error)
    }
    const terminationProblems = await terminateAllProcessEntries('PUBLIC_AUTHORITY_CONTROL cleanup')
    for (const handle of qualificationHelpers) {
      if (handle.exited) handle.finished = true
    }
    const liveHelpers = qualificationHelpers.filter(handle => !handle.exited)
    const unfinishedHelpers = qualificationHelpers.filter(handle => handle.finished !== true)
    const unknownHelpers = qualificationHelpers.filter(handle => {
      const observation = readKernelProcess(handle.child.pid)
      return observation.kind === 'unknown'
    })
    const knownPids = new Set(qualificationHelpers.map(handle => handle.child.pid))
    const unregistered = []
    const listing = obs.allPids()
    if (listing.kind === 'ok') {
      for (const pid of listing.pids) {
        if (knownPids.has(pid) || pid === process.pid || pid === process.ppid) continue
        const argv = obs.argvEntry(pid)
        if (argv.kind !== 'ok' || argv.entry === null) continue
        if ([files.child, files.parent].some(candidate => obs.canonicalEntry(candidate) === argv.entry)) {
          unregistered.push({ pid, entry: argv.entry })
        }
      }
    }
    if (listing.kind !== 'ok') {
      unregistered.push({ scan: `${listing.kind}/${String(listing.code)}` })
    }
    const producer = publicAuthorityProducer
    if (producer?.closeError !== undefined && !closeErrors.includes(producer.closeError)) {
      closeErrors.push(`producer-close:${producer.closeError}`)
    }
    const sentinelGone = sentinel === undefined ? undefined : readKernelProcess(sentinel.pid).kind === 'gone'
    facts.cleanup = {
      registered: helpers.length,
      leaked: liveHelpers.length,
      unknown: unknownHelpers.length,
      leakedResources: liveHelpers.map(handle => ({ entryId: handle.entryId, pid: handle.child.pid, kind: handle.authorityKind ?? null })),
      unregistered,
      closeErrors,
      terminationProblems,
      producerSettlementError,
      producerSettled: producer?.settled === true,
      nativeSessionTerminal: producer?.nativeSessionTerminal === true,
      foregroundGroupTerminal: producer?.foregroundGroupTerminal === true,
      helpersTerminal: liveHelpers.length === 0,
      unfinishedHelpers: unfinishedHelpers.map(handle => handle.entryId),
      sentinelGone,
    }
    facts.cleanup.blocking = [
      ...(producerSettlementError === undefined ? [] : [`producer:${producerSettlementError}`]),
      ...(producer?.settled === true ? [] : ['producer-not-settled']),
      ...(liveHelpers.length > 0 ? [`live-helpers:${liveHelpers.length}`] : []),
      ...(unknownHelpers.length > 0 ? [`unknown-helpers:${unknownHelpers.length}`] : []),
      ...(unregistered.length > 0 ? [`unregistered:${unregistered.length}`] : []),
      ...(facts.errorName === undefined ? [] : [`primary-error:${facts.errorName}`]),
      ...(sentinel === undefined ? [] : sentinelGone === true ? [] : [`sentinel-not-gone:${String(sentinelGone)}`]),
      ...(terminationProblems.length > 0 ? terminationProblems.map(problem => `termination:${JSON.stringify(problem)}`) : []),
      ...closeErrors,
      ...(sentinel === undefined ? ['sentinel-not-spawned'] : []),
    ]
    writeReceipt({ publicAuthorityControl: facts })
    if (publicAuthoritySettlement !== undefined) {
      publicAuthoritySettlement.settled = true
      publicAuthoritySettlement.resolve(facts.cleanup)
    }
    if (facts.cleanup.blocking.length > 0) {
      throw new Error(`PUBLIC_AUTHORITY_CONTROL: cleanup is not quiesced: ${JSON.stringify(facts.cleanup.blocking)}`)
    }
  }
}

async function handlePublicDaemonStop(message) {
  requireProcessScene('PUBLIC_DAEMON_STOP')
  assertLifecycleOpen('PUBLIC_DAEMON_STOP')
  const handle = publicLaunchById(message.launchId, 'PUBLIC_DAEMON_STOP')
  const stillForeground = publicLaunches.filter(candidate => !candidate.closed)
  if (stillForeground.length > 0) {
    throw new Error(`PUBLIC_DAEMON_STOP: every public foreground session must be terminal before the Host stop: ${JSON.stringify(stillForeground.map(candidate => candidate.launchId))}`)
  }
  const host = handle.host
  if (host === undefined) throw new Error('PUBLIC_DAEMON_STOP: this public launch owns no Host')
  // This route stops ONE independent Host. In a native Scene it is admitted only
  // while the run-owned service definition is absent (never installed or since
  // removed) or a strictly owned inactive definition with no MainPID: a managed
  // Host is stopped through the official daemon CLI, never through the
  // detached-host route. The classifier already guarantees that both absent
  // states mean file=absent + managerObserved + not-loaded with no PID.
  if (isNativeScene() && nativeRuntime?.reservation !== undefined) {
    const verified = await observeNativeService({ runStatus: false })
    const state = verified.observation.state
    const detachedPrecondition = state === 'reserved-but-absent'
      || state === 'removed'
      || (state === 'installed-inactive' && verified.observation.mainPid === null)
    if (!detachedPrecondition) {
      throw new Error(`PUBLIC_DAEMON_STOP: the native managed service is not a detached-Host precondition (${state})`)
    }
  }
  if (host.published !== true || host.winner !== true) {
    throw new Error('PUBLIC_DAEMON_STOP: this Host is not the unique published/authenticated winner')
  }
  for (const attempt of publicHosts) {
    if (attempt === host || attempt.reclaimed === true) continue
    if (publicHostStillLive(attempt)) throw new Error(`PUBLIC_DAEMON_STOP: another captured Host attempt is still live: ${String(attempt.pid)}`)
    if (Number.isInteger(attempt.pgid)) {
      const members = kernelGroupLiveMemberPids(processKernelReaders(), attempt.pgid, 'PUBLIC_DAEMON_STOP other attempt group')
      if (members.length > 0) throw new Error(`PUBLIC_DAEMON_STOP: another attempt group still has live members: ${JSON.stringify(members)}`)
    }
  }
  if (host.reclaimed === true) return publicDaemonHostFacts(host)
  if (!publicHostStillLive(host)) {
    throw new Error('PUBLIC_DAEMON_STOP: the captured public Host is already dead before daemon stop')
  }
  await assertPublicHostStoppable(host, 'PUBLIC_DAEMON_STOP')
  assertPublicAdmissionOpen('PUBLIC_DAEMON_STOP before native stop')
  const helper = await runTrackedOnce(scene.installation.dshInvocation,
    ['--profile', handle.profile, 'daemon', 'stop'],
    scene.installation.profileDir,
    scene.installation.env,
    `${handle.label} public daemon stop`,
    180_000)
  if (helper.exitResult?.code !== 0 || helper.exitResult?.signal !== null) {
    throw new Error(`PUBLIC_DAEMON_STOP: the public daemon stop failed: exit=${JSON.stringify(helper.exitResult)} output=${JSON.stringify((helper.outputText ?? '').slice(-1200))}`)
  }
  const stoppedFields = parseDaemonStatusFields(helper.outputText ?? '')
  if (stoppedFields.host !== 'stopped') {
    throw new Error(`PUBLIC_DAEMON_STOP: the public daemon stop did not report host=stopped: ${JSON.stringify(stoppedFields)}`)
  }
  await assertStoppedPublicHostTerminal(host, 'PUBLIC_DAEMON_STOP')
  host.reclaimed = true
  host.normalStop = true
  host.stoppedAt = now()
  handle.hostStopped = { at: host.stoppedAt, exit: helper.exitResult, fields: parseDaemonStatusFields(helper.outputText ?? '') }
  appendNote('public-daemon-host-stopped', { launchId: handle.launchId, hostPid: host.pid, hostBirth: host.birth, instanceId: host.instanceId })
  syncPublicLaunchReceipt()
  return publicDaemonHostFacts(host)
}

function publicHostStillLive(host) {
  return publicIdentityState({ pid: host.pid, birth: host.birth, entry: 'local-host.mjs' }) === 'alive'
}

/** Wait until the captured public Host kernel identity is gone or provably reused. */
async function waitForPublicHostTerminal(host, reason, timeoutMs = 30_000) {
  const started = Date.now()
  for (;;) {
    const state = publicIdentityState({ pid: host.pid, birth: host.birth, entry: 'local-host.mjs' })
    if (state === 'gone' || state === 'reused') return state
    if (state === 'unknown') throw new Error(`${reason}: the public Host kernel identity is unverifiable`)
    if (Date.now() - started >= timeoutMs) throw new Error(`${reason}: the public Host PID ${String(host.pid)} is still the captured process`)
    await sleep(50)
  }
}

/**
 * The public Host ownership proof immediately before a destructive signal:
 * uid, exact kernel birth, detached group/session, installed Host entry, this
 * DSH home, and (when published) the product registry naming this instance.
 * An absent registry is admitted only through the captured pre-registry edge.
 */
function assertPublicHostOwnership(host, reason, expectedBirth = host.birth, options = {}) {
  const observation = requirePublicObservation(reason).observeFull(host.pid)
  if (observation.kind === 'gone') throw new Error(`${reason}: the public Host is gone`)
  if (observation.kind !== 'alive') {
    throw new Error(`${reason}: the public Host kernel observation is unknown (${String(observation.code)})`)
  }
  if (observation.birth !== host.birth) throw new Error(`${reason}: the public Host kernel birth changed`)
  const admitted = requirePublicObservation(reason).admit(observation, {
    birth: host.birth,
    entry: publicInstalledEntry('local-host.mjs'),
    home: scene.installation.dshHome,
    profile: host.reservedProfile,
    anchor: scene.installation.anchor,
    uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
    tty: { kind: 'detached' },
    groupLeader: true,
    requireEnv: true,
    forbidEnv: ['DSH_PI_TUI_BACKEND'],
  })
  if (admitted.admitted !== true) {
    const error = new Error(`${reason}: the public Host ownership admission refused (${String(admitted.reason)})`)
    if (admitted.reason === 'birth-mismatch') error.code = 'PUBLIC_HOST_BIRTH_MISMATCH'
    throw error
  }
  const birth = observation.birth
  if (birth !== expectedBirth) {
    const error = new Error(`${reason}: the public Host birth does not match the expected admission identity`)
    error.code = 'PUBLIC_HOST_BIRTH_MISMATCH'
    throw error
  }
  const identity = observation.identity
  if (identity.pgid !== host.pid || identity.sid !== host.pid) {
    throw new Error(`${reason}: the public Host is not its own detached group/session leader`)
  }
  const registryPath = join(processScope.dir, 'instance.json')
  const launchPath = join(processScope.dir, 'launch.json')
  const hasRegistry = publicPathPresence(registryPath, `${reason}: registry`) === 'present'
  const hasLaunch = publicPathPresence(launchPath, `${reason}: launch`) === 'present'
  if (hasRegistry || hasLaunch) {
    if (!hasRegistry || !hasLaunch) {
      throw new Error(`${reason}: the public Host left incomplete registry/launch material`)
    }
    const files = readScopeFiles(scene.installation.dshHome, processScope.scopeId)
    if (files.registryMode !== 0o600 || files.launchMode !== 0o600) {
      throw new Error(`${reason}: the public Host material is not 0600 (${String(files.registryMode)}/${String(files.launchMode)})`)
    }
    if (files.registry.hostPid !== host.pid) {
      const other = options.allowOtherWinner
      if (other === undefined || other === host || other.authenticatedAt === undefined
        || files.registry.hostPid !== other.pid) {
        throw new Error(`${reason}: the public Host material names another owner`)
      }
      assertPublicHostRecord(other, files.registry, files.launch)
      assertPublishedHostMatchesKernel(files.registry, `${reason}: other winner`)
      return { birth, identity, otherWinner: other }
    }
    if (host.authenticatedAt === undefined) {
      throw new Error(`${reason}: the published public Host was never authenticated`)
    }
    assertPublicHostRecord(host, files.registry, files.launch)
    assertPublishedHostMatchesKernel(files.registry, reason)
  } else if (host.instanceId !== undefined) {
    throw new Error(`${reason}: a published public Host lost its registry under a live kernel identity`)
  }
  return { birth, identity }
}

/**
 * A pre-registry abort can let the detached Host finish booting before the
 * Supervisor reclaims it. Absorb that late publication only after the exact
 * captured PID/birth/scope/build/profile material and the official Host
 * authentication agree; a partial, foreign or mismatched record still fails.
 */
async function bindLatePublicHostRegistry(host, reason, timeoutMs = 15_000) {
  if (host.instanceId !== undefined) return
  const registryPath = join(processScope.dir, 'instance.json')
  const launchPath = join(processScope.dir, 'launch.json')
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const hasRegistry = publicPathPresence(registryPath, `${reason}: late registry`) === 'present'
    const hasLaunch = publicPathPresence(launchPath, `${reason}: late launch`) === 'present'
    if (hasRegistry && hasLaunch) break
    if (Date.now() >= deadline) return
    await sleep(50)
  }
  const files = readScopeFiles(scene.installation.dshHome, processScope.scopeId)
  if (files.registryMode !== 0o600 || files.launchMode !== 0o600) {
    throw new Error(`${reason}: the late public Host material is not 0600 (${String(files.registryMode)}/${String(files.launchMode)})`)
  }
  const registry = files.registry
  const launch = files.launch
  if (registry.hostPid !== host.pid) {
    // The late material belongs to the published winner, not this attempt.
    return
  }
  assertPublicHostRecord(host, registry, launch)
  assertPublishedHostMatchesKernel(registry, `${reason}: late published Host`)
  const handle = publicAttemptOwner(host)
  if (handle === undefined) throw new Error(`${reason}: the late public Host has no owning producer`)
  const authentication = await waitForPublicHostAuthentication(handle, registry, launch, 120_000, { allowClosed: true })
  host.instanceId = registry.instanceId
  host.origin = registry.origin
  host.protocol = registry.protocol
  host.buildId = registry.buildId
  host.bundleVersion = registry.bundleVersion
  host.dshVersion = registry.dshVersion
  host.schema = registry.schema
  host.registryPath = registryPath
  host.launchPath = launchPath
  host.authenticatedAt = authentication.authenticatedAt
  host.identity = authentication.identity
  const pair = host.pairId === null || host.pairId === undefined
    ? undefined
    : publicLaunches.find(candidate => candidate.pair?.pairId === host.pairId)?.pair
  if (pair !== undefined) {
    if (pair.winner !== undefined && pair.winner !== host) {
      throw new Error(`${reason}: the late publication is a second pair winner`)
    }
    if (pair.winner === undefined) {
      pair.winner = host
      host.published = true
      host.winner = true
      for (const candidate of pair.handles) candidate.host = host
      appendNote('public-daemon-late-winner-bound', {
        pairId: pair.pairId,
        pid: host.pid,
        birth: host.birth,
        instanceId: host.instanceId,
      })
    }
  }
  syncPublicLaunchReceipt()
  appendNote('public-daemon-late-registry-bound', {
    launchId: handle.launchId,
    pid: host.pid,
    birth: host.birth,
    instanceId: host.instanceId,
    authenticatedAt: host.authenticatedAt,
  })
}

/** The ONE destructive public Host admission: prove ownership immediately before any signal. */
async function reclaimPublicHostWithAdmission(host, reason, options = {}) {
  if (host.reclaimed === true) return
  const registryPath = join(processScope.dir, 'instance.json')
  const goneLaunchPath = join(processScope.dir, 'launch.json')
  // An aborted pre-registry Host can finish booting and publish before cleanup.
  // Absorb that late publication through the SAME authenticated binding; a
  // cold-pair contender that publishes is a forbidden second publication.
  if (host.instanceId === undefined) {
    await bindLatePublicHostRegistry(host, `reclaimPublicHost:${reason}: late bind`, 15_000)
  }
  if (host.instanceId !== undefined && host.winner !== true) {
    if (host.pairId !== null && host.pairId !== undefined) {
      throw new Error(`reclaimPublicHost:${reason}: an unpublished cold-pair contender published`)
    }
    host.published = true
    host.winner = true
  }
  let candidateOnly = host.winner !== true && host.published !== true
  if (publicIdentityState({ pid: host.pid, birth: host.birth, entry: 'local-host.mjs' }) === 'gone') {
    if (Number.isInteger(host.pgid)) {
      const remaining = kernelGroupLiveMemberPids(processKernelReaders(), host.pgid, 'public Host group after exit')
      if (remaining.length > 0) {
        throw new Error(`reclaimPublicHost:${reason}: the gone public Host group still has live members: ${JSON.stringify(remaining)}`)
      }
    }
    if (candidateOnly) {
      // A normal unpublished loser is settled by its own terminal identity and
      // empty group. It owns no scope material or seat, and must never inspect
      // or remove the winner's material.
      host.settled = true
      host.terminalOutcome = 'candidate-exited'
      host.reclaimed = true
      host.stoppedAt = now()
      syncPublicLaunchReceipt()
      appendNote('public-daemon-loser-settled', { pid: host.pid, birth: host.birth, reason })
      return
    }
    const hasRegistry = publicPathPresence(registryPath, `reclaimPublicHost:${reason}: gone registry`) === 'present'
    const hasLaunch = publicPathPresence(goneLaunchPath, `reclaimPublicHost:${reason}: gone launch`) === 'present'
    if (hasRegistry || hasLaunch) {
      if (!hasRegistry || !hasLaunch || host.instanceId === undefined) {
        throw new Error(`reclaimPublicHost:${reason}: the gone public Host left incomplete/unowned material`)
      }
      const files = readScopeFiles(scene.installation.dshHome, processScope.scopeId)
      if (files.registryMode !== 0o600 || files.launchMode !== 0o600) {
        throw new Error(`reclaimPublicHost:${reason}: the gone public Host material is not 0600`)
      }
      assertPublicHostRecord(host, files.registry, files.launch)
      unlinkSync(registryPath)
      unlinkSync(goneLaunchPath)
      host.materialRemovedAt = now()
      appendNote('public-daemon-owned-material-removed', {
        launchId: host.attemptByLaunchId ?? null,
        hostPid: host.pid,
        instanceId: host.instanceId,
        phase: 'already-gone',
      })
    }
    await assertSceneHostSeatFree(`reclaimPublicHost:${reason}: already gone`)
    await assertClientSeatFree(scene.installation, processScope.scopeId, `reclaimPublicHost:${reason}: already gone`)
    host.reclaimed = true
    host.stoppedAt = now()
    syncPublicLaunchReceipt()
    return
  }
  if (candidateOnly) {
    const candidatePair = host.pairId === null || host.pairId === undefined
      ? undefined
      : publicLaunches.find(candidate => candidate.pair?.pairId === host.pairId)?.pair
    if (candidatePair !== undefined && candidatePair.winner === undefined) {
      // Reverse cleanup order can reach a non-publishing candidate before the
      // actual winner has been reconciled. Bind that winner through its own
      // authenticated late record first; never infer a winner from iteration.
      const registryPresent = publicPathPresence(registryPath, `reclaimPublicHost:${reason}: pair registry`) === 'present'
      const launchPresent = publicPathPresence(goneLaunchPath, `reclaimPublicHost:${reason}: pair launch`) === 'present'
      if (registryPresent && launchPresent) {
        const pairFiles = readScopeFiles(scene.installation.dshHome, processScope.scopeId)
        const published = publicHosts.find(candidate => candidate !== host
          && candidate.pid === pairFiles.registry.hostPid && candidate.pairId === host.pairId)
        if (published !== undefined) await bindLatePublicHostRegistry(published, `reclaimPublicHost:${reason}: pair winner`)
      }
    }
    const ownership = assertPublicHostOwnership(host, `reclaimPublicHost:${reason}`,
      options.expectedBirth ?? host.birth, { allowOtherWinner: candidatePair?.winner })
    const relatedHandles = candidatePair === undefined
      ? publicLaunches.filter(handle => handle.launchId === host.attemptByLaunchId)
      : candidatePair.handles
    const foregroundLive = relatedHandles.some(handle => handle.closed !== true
      && handle.nativeSessionTerminal !== true)
    if (foregroundLive) throw new Error(`reclaimPublicHost:${reason}: a public foreground session is still live`)
    appendNote('public-daemon-loser-terminated', { pid: host.pid, birth: ownership.birth, reason, signal: 'SIGTERM' })
    publicSignalAttempts += 1
    process.kill(host.pid, 'SIGTERM')
    try {
      await waitForPublicHostTerminal(host, `reclaimPublicHost:${reason}: candidate`, 30_000)
    } catch (error) {
      // A mid-boot candidate can be slow to settle on one platform/product
      // build. Re-prove the captured identity, then escalate exactly once.
      const fresh = assertPublicHostOwnership(host, `reclaimPublicHost:${reason}: candidate escalation`,
        options.expectedBirth ?? host.birth, { allowOtherWinner: candidatePair?.winner })
      appendNote('public-daemon-loser-escalated', { pid: host.pid, birth: fresh.birth, reason, signal: 'SIGKILL' })
      publicSignalAttempts += 1
      process.kill(host.pid, 'SIGKILL')
      await waitForPublicHostTerminal(host, `reclaimPublicHost:${reason}: candidate SIGKILL`, 10_000)
    }
    const candidateRemaining = kernelGroupLiveMemberPids(processKernelReaders(), host.pid, 'public Host candidate group')
    if (candidateRemaining.length > 0) {
      throw new Error(`reclaimPublicHost:${reason}: the candidate group still has live members: ${JSON.stringify(candidateRemaining)}`)
    }
    host.settled = true
    host.terminalOutcome = 'candidate-reclaimed'
    host.reclaimed = true
    host.stoppedAt = now()
    syncPublicLaunchReceipt()
    return
  }
  if (host.instanceId === undefined) {
    await bindLatePublicHostRegistry(host, `reclaimPublicHost:${reason}`)
  }
  const ownership = assertPublicHostOwnership(host, `reclaimPublicHost:${reason}`,
    options.expectedBirth ?? host.birth)
  const foregroundLive = publicLaunches.some(handle => handle.host === host && !handle.closed)
  if (foregroundLive) throw new Error(`reclaimPublicHost:${reason}: a public foreground session is still live`)
  const freshFiles = readScopeFiles(scene.installation.dshHome, processScope.scopeId)
  const authHandle = publicAttemptOwner(host)
  if (authHandle === undefined) throw new Error(`reclaimPublicHost:${reason}: the published Host has no owning producer`)
  const freshAuth = await waitForPublicHostAuthentication(authHandle, freshFiles.registry, freshFiles.launch, 30_000, { allowClosed: true })
  if (freshAuth.identity === undefined || host.instanceId !== freshFiles.registry.instanceId) {
    throw new Error(`reclaimPublicHost:${reason}: the fresh official authentication did not bind the published instance`)
  }
  // The authentication is an await: re-prove the exact current material and
  // captured identity immediately before the destructive effect.
  assertPublicHostOwnership(host, `reclaimPublicHost:${reason}: post-auth`, options.expectedBirth ?? host.birth)
  appendNote('public-host-terminated', { pid: host.pid, birth: ownership.birth, reason, signal: 'SIGTERM' })
  publicSignalAttempts += 1
  process.kill(host.pid, 'SIGTERM')
  try {
    await waitForPublicHostTerminal(host, `reclaimPublicHost:${reason}`, 30_000)
  } catch (error) {
    const escalationFiles = readScopeFiles(scene.installation.dshHome, processScope.scopeId)
    const escalationHandle = publicAttemptOwner(host)
    if (escalationHandle === undefined) throw new Error(`reclaimPublicHost:${reason}: the published Host has no owning producer`)
    const escalationAuth = await waitForPublicHostAuthentication(escalationHandle, escalationFiles.registry, escalationFiles.launch, 30_000, { allowClosed: true })
    if (escalationAuth.identity === undefined || host.instanceId !== escalationFiles.registry.instanceId) {
      throw new Error(`reclaimPublicHost:${reason}: the escalation lost current official authentication`)
    }
    const fresh = assertPublicHostOwnership(host, `reclaimPublicHost:${reason}: escalation`,
      options.expectedBirth ?? host.birth)
    appendNote('public-host-escalated', { pid: host.pid, birth: fresh.birth, reason, signal: 'SIGKILL' })
    publicSignalAttempts += 1
    process.kill(host.pid, 'SIGKILL')
    await waitForPublicHostTerminal(host, `reclaimPublicHost:${reason}: SIGKILL`, 10_000)
  }
  const remaining = kernelGroupLiveMemberPids(processKernelReaders(), host.pid, 'public Host group')
  if (remaining.length > 0) throw new Error(`reclaimPublicHost:${reason}: the public Host group still has live members: ${JSON.stringify(remaining)}`)
  await assertSceneHostSeatFree(`reclaimPublicHost:${reason}`)
  await assertClientSeatFree(scene.installation, processScope.scopeId, `reclaimPublicHost:${reason}`)
  const launchPath = join(processScope.dir, 'launch.json')
  const registryPresence = publicPathPresence(registryPath, `reclaimPublicHost:${reason}: registry`)
  const launchPresence = publicPathPresence(launchPath, `reclaimPublicHost:${reason}: launch`)
  if (registryPresence !== 'absent' || launchPresence !== 'absent') {
    if (registryPresence !== 'present' || launchPresence !== 'present') {
      throw new Error(`reclaimPublicHost:${reason}: the stopped public Host left incomplete/unknown registry/launch material`)
    }
    const after = readJson(registryPath, 'public Host registry after stop')
    const launch = readJson(launchPath, 'public Host launch after stop')
    if (host.instanceId === undefined || after.hostPid !== host.pid || after.instanceId !== host.instanceId) {
      throw new Error(`reclaimPublicHost:${reason}: the stopped public Host left material naming another instance`)
    }
    assertPublicHostRecord(host, after, launch)
    unlinkSync(registryPath)
    unlinkSync(launchPath)
    appendNote('public-daemon-owned-material-removed', {
      launchId: host.attemptByLaunchId ?? null,
      hostPid: host.pid,
      instanceId: host.instanceId,
    })
  }
  host.reclaimed = true
  host.stoppedAt = now()
  if (publicOwnershipRefusal !== undefined) {
    publicOwnershipRefusal.compensatedAt = now()
    publicOwnershipRefusal.compensationCompleted = true
    writeReceipt({ compensation: { ...(receipt?.compensation ?? {}), publicOwnershipRefused: { ...publicOwnershipRefusal } } })
  }
  syncPublicLaunchReceipt()
}

/**
 * The external negative control uses the SAME destructive admission boundary
 * with a mismatched expected birth. The admission itself refuses before any
 * TERM/KILL; the probe-owned release then starts the real compensation.
 */
async function reclaimPublicHost(host, reason, options = {}) {
  if (options.compensation !== true
    && process.env.SPLIT_VITEST_PROCESS_PROBE_POINT === 'public-daemon-ownership-refused'
    && publicOwnershipRefusal === undefined) {
    const wrongBirth = `${host.birth}-mismatch`
    const signalsBefore = publicSignalAttempts
    let refusalCode = 'UNEXPECTED_PASS'
    let refusalDetail = 'the mismatched ownership proof unexpectedly passed'
    try {
      await reclaimPublicHostWithAdmission(host, `${reason}:negative-admission`, { expectedBirth: wrongBirth })
    } catch (error) {
      refusalCode = typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : 'UNCODED'
      refusalDetail = redactText(error instanceof Error ? error.message : String(error))
    }
    const signalsSent = publicSignalAttempts - signalsBefore
    const targetLive = publicIdentityState({ pid: host.pid, birth: host.birth, entry: 'local-host.mjs' }) === 'alive'
    publicOwnershipRefusal = {
      launchId: publicLaunches.find(handle => handle.host === host)?.launchId ?? null,
      pid: host.pid,
      birth: host.birth,
      expectedBirth: wrongBirth,
      refusalCode,
      refusal: refusalDetail,
      targetLiveAtRefusal: targetLive,
      signalSent: signalsSent !== 0,
      signalAttempts: signalsSent,
      rootRetainedAtRefusal: existsSync(scene.workDir),
      registryPresent: existsSync(join(processScope.dir, 'instance.json')),
      refusedAt: now(),
    }
    appendNote('public-daemon-ownership-refused', publicOwnershipRefusal)
    writeReceipt({
      phase: refusalCode === 'PUBLIC_HOST_BIRTH_MISMATCH' ? 'NOT_QUIESCED' : 'FAILED',
      errorName: refusalCode === 'PUBLIC_HOST_BIRTH_MISMATCH'
        ? 'PUBLIC_DAEMON_OWNERSHIP_REFUSED'
        : 'PUBLIC_DAEMON_OWNERSHIP_GUARD_DID_NOT_REFUSE',
      publicOwnershipRefused: publicOwnershipRefusal,
    })
    if (refusalCode !== 'PUBLIC_HOST_BIRTH_MISMATCH') {
      throw new Error(`public-daemon-ownership-refused: the actual destructive admission returned ${refusalCode}/${refusalDetail}`)
    }
    const releasePath = process.env.SPLIT_VITEST_PUBLIC_REFUSAL_RELEASE
    if (typeof releasePath !== 'string' || releasePath === '') {
      throw new Error('public-daemon-ownership-refused: the external release path is not configured')
    }
    const started = Date.now()
    while (!existsSync(releasePath)) {
      if (Date.now() - started >= 120_000) {
        throw new Error('public-daemon-ownership-refused: the external probe never released the compensation')
      }
      await sleep(50)
    }
    publicOwnershipRefusal.releasedAt = now()
    publicOwnershipRefusal.compensationStartedAt = now()
    return await reclaimPublicHostWithAdmission(host, reason)
  }
  return await reclaimPublicHostWithAdmission(host, reason, options)
}

/**
 * Capture children that appeared after the startup handler settled but before
 * the native PTY is closed. Only the exact installed entries, this Scene's
 * DSH_HOME and the live captured parent edge are accepted; an uncapturable
 * process is unknown and must not be silently dropped.
 */
async function reconcilePublicLateProducers(handle, reason) {
  if (handle.closed) return
  if (handle.cli === undefined) {
    const scan = scanPublicProcessTree(handle.shellPid, realpathSync(scene.installation.dshInvocation[1]),
      `${reason} late public CLI`, {
        includeRoot: true,
        expectedEntry: realpathSync(scene.installation.dshInvocation[1]),
        receiptEntry: scene.installation.dshInvocation[1],
        expectAnchor: false,
        tty: { kind: 'foreground', shell: handle.shellTty },
      })
    if (scan.kind === 'found') {
      const captured = scan.process
      if (captured.pid !== handle.shellPid) {
        assertPublicParentEdge(captured.pid, handle.shellPid, handle.shellIdentity?.birth, `${reason} late public CLI`)
      }
      handle.cli = captured
      appendNote('public-daemon-late-cli-captured', { launchId: handle.launchId, pid: captured.pid, birth: captured.birth })
    }
  }
  if (handle.client === undefined && handle.cli !== undefined) {
    const scan = scanPublicProcessTree(handle.cli.pid, 'local-client.mjs', `${reason} late public Client`, {
      expectedEntry: publicInstalledEntry('local-client.mjs'),
      receiptEntry: 'local-client.mjs',
      profile: handle.profile,
      parentPid: handle.cli.pid,
      parentBirth: handle.cli.birth,
      tty: { kind: 'foreground', shell: handle.shellTty },
    })
    if (scan.kind === 'found') {
      handle.client = scan.process
      appendNote('public-daemon-late-client-captured', { launchId: handle.launchId, pid: scan.process.pid, birth: scan.process.birth })
    }
  }
  if (handle.host === undefined && handle.client !== undefined) {
    const scan = scanPublicProcessTree(handle.client.pid, 'local-host.mjs', `${reason} late public Host`, {
      expectedEntry: publicInstalledEntry('local-host.mjs'),
      receiptEntry: 'local-host.mjs',
      profile: handle.profile,
      parentPid: handle.client.pid,
      parentBirth: handle.client.birth,
      tty: { kind: 'detached' },
      groupLeader: true,
      forbidEnv: ['DSH_PI_TUI_BACKEND'],
    })
    if (scan.kind === 'found') {
      const host = registerPublicHostCandidate(scan.process, handle, 'client-direct-child-before-pty-close')
      handle.host = host
      appendNote('public-daemon-late-host-captured', {
        launchId: handle.launchId,
        pid: host.pid,
        birth: host.birth,
        clientPid: handle.client.pid,
      })
    }
  }
  const knownHosts = new Set(publicHosts.map(host => `${String(host.pid)}:${host.birth}`))
  // A native Scene's manager-owned Host is legitimately NOT a detached
  // `publicHosts` row. Only THIS Scene's recorded authenticated managed Host
  // identities and the current manager MainPID are exempt; any other live
  // public Host is still an uncaptured producer.
  if (isNativeScene()) {
    for (const identity of nativeRuntime?.record?.hostIdentities ?? []) {
      knownHosts.add(`${String(identity.pid)}:${identity.kernelIdentity}`)
    }
    if (handle.host?.native === true) knownHosts.add(`${String(handle.host.pid)}:${handle.host.birth}`)
    const managedMainPid = nativeRuntime?.record?.observed?.mainPid
    if (Number.isInteger(managedMainPid)) {
      const kernel = nativeCliKernelFacts(managedMainPid)
      if (kernel.status === 'alive' && typeof kernel.birth === 'string') {
        knownHosts.add(`${String(managedMainPid)}:${kernel.birth}`)
      }
    }
  }
  const uncaptured = livePublicHostPids()
    .filter(host => !knownHosts.has(`${String(host.pid)}:${host.birth}`))
  if (uncaptured.length > 0) {
    throw new Error(`${reason}: live public Host(s) exist without a captured parent edge: ${JSON.stringify(uncaptured)}`)
  }
  syncPublicLaunchReceipt()
}

async function reclaimPublicLaunch(handle, reason) {
  if (handle.closed) return
  if (handle.reclaimPromise !== undefined) return await handle.reclaimPromise
  handle.reclaimPromise = (async () => {
    await reconcilePublicLateProducers(handle, `${reason}: before-close`)
    // The real frame is captured BEFORE the PTY is closed; after closeQuiet the
    // native handle legitimately has no readable state, so terminal exit code is
    // unknown and never invented.
    handle.exitText = await withProcessNativeOperation('public-daemon-reclaim-text', handle.launchId,
      () => handle.terminal.text({ full: true })).catch(() => handle.exitText)
    try {
      await withProcessNativeOperation('public-daemon-reclaim-close', handle.launchId, () => handle.terminal.closeQuiet())
    } catch (error) {
      const stillOpen = new Set(await openTuiSessions()).has(handle.sessionId)
      if (stillOpen) throw error
    }
    await waitForPublicIdentityGone(handle.cli, `${reason}: ${handle.label} CLI`, 30_000)
    await waitForPublicIdentityGone(handle.client, `${reason}: ${handle.label} Client`, 30_000)
    await reconcilePublicLateProducers(handle, `${reason}: after-close`)
    if (handle.shellIdentity !== undefined) {
      await waitForProcessIdentityTerminal(handle.shellIdentity.identity, `${reason}: ${handle.label} shell`, 30_000)
    }
    if (new Set(await openTuiSessions()).has(handle.sessionId)) {
      throw new Error(`${reason}: ${handle.label} left its native public session open`)
    }
    await assertPublicLaunchTerminalContract(handle, reason)
    handle.exited = true
    const verifiedExit = handle.exitResult !== undefined
      && (Number.isInteger(handle.exitResult.code) || handle.exitResult.signal !== null)
    handle.verifiedTerminal = verifiedExit
      ? { kind: 'native', code: handle.exitResult.code, signal: handle.exitResult.signal }
      : { kind: 'unknown', code: null, signal: null }
    handle.terminalOutcome = verifiedExit ? 'native-exit' : 'unknown-abort'
    handle.closed = true
    handle.closedAt = now()
    syncPublicLaunchReceipt()
  })()
  return await handle.reclaimPromise
}

async function waitForPublicIdentityGone(processFacts, label, timeoutMs) {
  if (processFacts === undefined) return
  const started = Date.now()
  for (;;) {
    const state = publicIdentityState(processFacts)
    if (state === 'gone' || state === 'reused') return
    if (state === 'unknown') throw new Error(`${label}: the kernel identity is unverifiable`)
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: PID ${String(processFacts.pid)} is still the captured process`)
    await sleep(50)
  }
}

async function auditPublicLaunchLedger(reason) {
  if (scene?.kind !== 'process') return
  const problems = []
  const openSessions = new Set(await openTuiSessions())
  for (const handle of publicLaunches) {
    if (!handle.closed) problems.push(`${handle.label}: the public launch is not closed`)
    if (openSessions.has(handle.sessionId)) problems.push(`${handle.label}: its native public session is still open`)
    for (const [kind, entry] of [['CLI', handle.cli], ['Client', handle.client]]) {
      if (entry === undefined) continue
      const state = publicIdentityState(entry)
      if (state === 'alive' || state === 'unknown') problems.push(`${handle.label}: its ${kind} PID ${String(entry.pid)} is ${state}`)
    }
    if (handle.shellIdentity !== undefined) {
      const state = processIdentityState(handle.shellIdentity.identity)
      if (state === 'alive' || state === 'unknown') problems.push(`${handle.label}: its shell PID ${String(handle.shellPid)} is ${state}`)
    }
  }
  for (const host of publicHosts) {
    const state = publicIdentityState({ pid: host.pid, birth: host.birth, entry: 'local-host.mjs' })
    if (state === 'alive' || state === 'unknown') problems.push(`public Host PID ${String(host.pid)} is ${state}`)
  }
  if (problems.length > 0) throw new Error(`${reason}: public launch ledger audit failed: ${problems.join('; ')}`)
}

async function handleFinalize(message) {
  if (scene?.kind === 'process') {
    const preconditions = []
    try {
      const authorityCleanup = await waitForPublicAuthoritySettlement('FINALIZE')
      if (authorityCleanup?.blocking?.length > 0) {
        preconditions.push(`the G1 cleanup settlement is not clean: ${JSON.stringify(authorityCleanup.blocking)}`)
      }
    } catch (error) {
      preconditions.push(`the G1 cleanup settlement is unjoined: ${boundedErrorText(error)}`)
    }
    if (publicLaunches.length > 0) {
      try {
        await settlePublicLaunchHandlers('FINALIZE')
      } catch (error) {
        preconditions.push(boundedError(error))
      }
    }
    if (independentDaemonProducers.length > 0) {
      try {
        await settleIndependentDaemonHandlers('FINALIZE')
      } catch (error) {
        preconditions.push(boundedError(error))
      }
      for (const producer of independentDaemonProducers) {
        if (producer.settled !== true) {
          preconditions.push(`the independent daemon producer ${producer.label} is not settled`)
        }
        if (producer.helper !== undefined && producer.helper.finished !== true) {
          preconditions.push(`the independent daemon producer ${producer.label} helper is not finished`)
        }
      }
    }
    if (independentAdminSeat !== undefined) {
      preconditions.push('the independent admin seat is still held')
    }
    if (independentAdminSeatAcquisition !== undefined) {
      preconditions.push('an independent admin-seat bind is still pending')
    }
    for (const handle of qualificationClients) {
      if (handle.kind !== 'qualification-client') continue
      if (!handle.exited) preconditions.push(`the qualification Client ${String(handle.label)} is still live`)
      else if (handle.finished !== true) preconditions.push(`the qualification Client ${String(handle.label)} is not finished`)
      if (handle.crossHome !== undefined && handle.crossHome.settled !== true) {
        preconditions.push(`the cross-home reservation ${String(handle.label)} is not settled`)
      }
    }
    for (const handle of qualificationHelpers) {
      if (!handle.exited) preconditions.push(`the ${entryKindLabel(handle)} ${String(handle.label)} is still live`)
      else if (handle.finished !== true) preconditions.push(`the ${entryKindLabel(handle)} ${String(handle.label)} is not finished`)
    }
    const processClientPreconditionCount = preconditions.length
    for (const handle of processClients) {
      if (!handle.closed) preconditions.push(`the process Client ${String(handle.label)} is not closed`)
      if (handle.verifiedTerminal === undefined) {
        preconditions.push(`the process Client ${String(handle.label)} has no verified terminal fact`)
        continue
      }
      try {
        assertProcessClientTerminalContract(handle, 'FINALIZE')
      } catch (error) {
        preconditions.push(boundedError(error))
      }
    }
    const processClientPreconditionsPassed = preconditions.length === processClientPreconditionCount
    for (const handle of publicLaunches) {
      if (!handle.closed) preconditions.push(`the public daemon launch ${String(handle.label)} is not closed`)
      if (handle.verifiedTerminal === undefined) {
        preconditions.push(`the public daemon launch ${String(handle.label)} has no verified terminal fact`)
      }
    }
    for (const host of publicHosts) {
      if (host.winner === true) {
        if (host.reclaimed !== true) preconditions.push(`the public Host PID ${String(host.pid)} was not reclaimed`)
        else if (host.normalStop !== true) {
          preconditions.push(`the public Host PID ${String(host.pid)} was not stopped through the public daemon stop`)
        }
      } else if (host.settled !== true && host.reclaimed !== true) {
        preconditions.push(`the unpublished public Host candidate PID ${String(host.pid)} did not settle`)
      }
    }
    if (processClients.length > 0 && processClientPreconditionsPassed) {
      try {
        await auditProcessClientLedger('FINALIZE: pre-stop')
      } catch (error) {
        preconditions.push(`the process Client ledger is not terminal (${boundedError(error)})`)
      }
    }
    for (const fallback of fallbackHosts) {
      if (fallback.normalStopRequired !== true) continue
      if (fallback.reclaimed !== true) {
        preconditions.push(`the discovered Host PID ${String(fallback.pid)} was not reclaimed`)
      } else if (fallback.normalStop !== true) {
        preconditions.push(`the discovered Host PID ${String(fallback.pid)} was not normally stopped`)
      }
    }
    if (processInstallationMutation !== undefined) {
      preconditions.push(`the installed-copy mutation ${String(processInstallationMutation.fault)} is not restored`)
    }
    if (processBootstrapCliPatch !== undefined) preconditions.push('the inherited profile patch is not restored')
    if (message.clientsClosed !== true) preconditions.push('the Worker did not confirm its Clients closed')
    for (const carrier of acpCarriers.values()) {
      if (!carrier.closed && !carrier.terminalSettled) {
        preconditions.push(`the ACP carrier ${carrier.label} is not terminal`)
      }
    }
    if (acpOccupant !== undefined) {
      preconditions.push(`the ACP occupant ${String(acpOccupant.kind)} is still active`)
      try {
        await releaseAcpOccupantInternal('FINALIZE')
      } catch (error) {
        preconditions.push(boundedErrorText(error))
      }
    }
    if (acpPathReplacement !== undefined) {
      preconditions.push('the ACP logical path replacement is still active')
      try {
        await restoreAcpPathInternal('FINALIZE')
      } catch (error) {
        preconditions.push(boundedErrorText(error))
      }
    }
    for (const handle of hosts) {
      if (handle.mode !== undefined && handle.finished !== true && handle.acceptedHost !== true) {
        preconditions.push(`the Host attempt ${String(handle.label)} is not finished`)
      }
    }
    // The alias obligation was settled during FINISH_ENTRY; re-read the real
    // material/candidate/seat before the primary Host is released so a late
    // publication or candidate can never ride a stale `settled` boolean.
    for (const handle of qualificationClients) {
      if (handle.crossHome === undefined) continue
      try {
        await assertCrossHomePreRelease(handle.crossHome.primary, 'FINALIZE: pre-stop')
      } catch (error) {
        preconditions.push(boundedError(error))
      }
    }
    if (preconditions.length > 0) {
      throw new Error(`FINALIZE: Process terminal preconditions failed before Host stop: ${preconditions.join('; ')}`)
    }
  }
  let hostStopError
  // The one-shot qualification Client must already be gone on the normal path;
  // a still-live one is reclaimed so FINALIZE never leaks, then fails closed.
  if (activeQualificationClient !== undefined) {
    try {
      await terminateQualificationClient('FINALIZE')
    } catch (error) {
      hostStopError = hostStopError ?? error
    }
  }
  for (const handle of qualificationClients) {
    if (handle.kind === 'qualification-client') {
      // Process qualification terminals are validated in the Process preconditions.
      continue
    }
    if (handle.exitResult?.code !== 0 || handle.exitResult?.signal !== null) {
      hostStopError = hostStopError ?? new Error(
        `FINALIZE: qualification Client PID ${String(handle.child.pid)} did not exit normally: ${JSON.stringify(handle.exitResult ?? null)}`)
    }
  }
  // Native leftover Clients/shells are reclaimed BEFORE any Host stop, using
  // only their registered uid/kernel-birth/command/scratch ownership proof.
  if (isNativeScene()) {
    try {
      await reclaimNativeClients('FINALIZE')
    } catch (error) {
      hostStopError = hostStopError ?? error
    }
  }
  let releaseAccountHostOperations
  let accountSettlement
  if (accountResourcesPresent()) {
    const hostOperations = new Promise(resolve => { releaseAccountHostOperations = resolve })
    accountSettlement = settleAccountResources('FINALIZE', { hostOperations })
  }
  if (accountSettlement !== undefined) await accountBrowserClosedPromise
  try {
    // A failed native Client close must not prevent the final Host reclaim.
    if (activeHost !== undefined) {
      try {
        await officialStopHost(activeHost)
      } catch (error) {
        hostStopError = hostStopError ?? error
      }
    }
    for (const handle of hosts) {
      if (!handle.exited) {
        try {
          await terminateHost(handle, 'FINALIZE')
        } catch (error) {
          hostStopError = hostStopError ?? error
        }
      } else {
        try {
          await assertHostGroupGone(handle, 'FINALIZE')
        } catch (error) {
          hostStopError = hostStopError ?? error
        }
      }
    }
  } finally {
    releaseAccountHostOperations?.()
  }
  if (accountSettlement !== undefined) {
    try {
      await accountSettlement
    } catch (error) {
      hostStopError = hostStopError ?? error
    }
  }
  if (scene?.kind !== 'process' && message.clientsClosed !== true) {
    hostStopError = hostStopError ?? new Error('FINALIZE: worker did not confirm Clients closed')
  }
  if (isNativeScene()) {
    const nativeCleanup = await cleanupNativeManagedService('FINALIZE')
    if (!nativeCleanup.clean) {
      hostStopError = hostStopError ?? new Error(`FINALIZE: the native managed service is not reclaimed (${String(nativeCleanup.reason)})`)
    }
  } else {
    try {
      auditClientLedger('FINALIZE')
    } catch (error) {
      hostStopError = hostStopError ?? error
    }
  }
  if (hostStopError !== undefined) throw hostStopError
  for (const handle of hosts) {
    if (handle.finished === true) continue
    if (handle.exitResult?.code !== 0 || handle.exitResult?.signal !== null) {
      throw new Error(`FINALIZE: Host generation ${String(handle.generation)} did not exit normally: ${JSON.stringify(handle.exitResult)}`)
    }
  }
  for (const handle of hosts) {
    if (handle.finished === true && handle.terminal?.outcome === undefined) {
      throw new Error(`FINALIZE: Host generation ${String(handle.generation)} has an unvalidated terminal record`)
    }
  }
  try {
    await auditPublicLaunchLedger('FINALIZE')
  } catch (error) {
    hostStopError = hostStopError ?? error
  }
  try {
    auditIndependentDaemonLedger('FINALIZE')
  } catch (error) {
    hostStopError = hostStopError ?? error
  }
  try {
    await reclaimClientFallbackHosts('FINALIZE')
  } catch (error) {
    hostStopError = hostStopError ?? error
  }
  try {
    await assertSceneHostSeatFree('FINALIZE')
  } catch (error) {
    hostStopError = hostStopError ?? error
  }
  if (scene?.kind === 'process') {
    try {
      await assertClientSeatFree(scene.installation, processScope.scopeId, 'FINALIZE')
    } catch (error) {
      hostStopError = hostStopError ?? error
    }
  }
  if (scene?.kind === 'process' && independentDaemonSceneMode !== undefined) {
    try {
      await assertIndependentSceneTerminalScope('FINALIZE')
    } catch (error) {
      hostStopError = hostStopError ?? error
    }
  }
  if (scene?.kind === 'process') {
    try {
      await assertCrossHomePostRelease('FINALIZE: post-release')
    } catch (error) {
      hostStopError = hostStopError ?? error
    }
  }
  if (hostStopError !== undefined) throw hostStopError
  try {
    assertAcpNormalTerminal('FINALIZE')
  } catch (error) {
    hostStopError = hostStopError ?? error
  }
  if (hostStopError !== undefined) throw hostStopError
  if (scene !== undefined) {
    await cleanupSceneRoot('FINALIZE')
  }
  finalized = true
  const crossHomeFacts = scene?.kind === 'process'
    ? qualificationClients.filter(handle => handle.crossHome !== undefined)
      .map(handle => ({ entryId: handle.entryId, ...publicCrossHomeFacts(handle) }))
    : []
  writeReceipt({
    phase: 'FINALIZED',
    cleanup: {
      ...(receipt?.cleanup ?? {}),
      completedAt: now(),
      ...(scene?.kind === 'process'
        ? {
            hostsExited: hosts.every(handle => handle.exited),
            hostSeatFree: true,
            qualificationSeatFree: true,
            crossHome: crossHomeFacts,
            crossHomeSeatsFree: crossHomeFacts.every(facts => facts.settled === true),
          }
        : {}),
    },
  })
  receiptTerminal = true
}


/** Capture the OS ownership facts of a native Client/shell report at report time. */
function captureNativeReportIdentities({ shellPid, businessPids, scratch }) {
  if (!Number.isInteger(shellPid) || shellPid <= 0) {
    throw new Error('NATIVE_CLIENT_IDENTITY_UNPROVEN: REPORT client-started requires the real tui-test shell PID')
  }
  const shell = captureNativeClientIdentity(shellPid, { requireScratch: false })
  const business = businessPids.map(pid => captureNativeClientIdentity(pid, { requireScratch: true, scratch }))
  return { shell, business, recordedAt: now() }
}

async function handleReport(message) {
  const detail = message.detail === undefined ? undefined : message.detail
  if (message.event === 'client-started' && scene?.kind === 'process') {
    throw new Error('REPORT client-started: the Supervisor owns every process Client identity; a Worker report cannot register one')
  }
  if (message.event === 'client-started' && detail !== undefined) {
    if (receipt.clients?.some(client => client.label === detail.label)) {
      throw new Error(`REPORT client-started: the Client label ${String(detail.label)} is already registered`)
    }
    const businessPids = Array.isArray(detail.businessPids)
      ? detail.businessPids.filter(pid => Number.isInteger(pid) && pid > 0)
      : []
    const recordFile = scene?.kind === 'upgrade'
      ? assertOwnedRecordFile(detail.recordFile, 'REPORT client-started')
      : (typeof detail.recordFile === 'string' ? detail.recordFile : undefined)
    const clientScratch = scene?.kind === 'upgrade'
      ? assertOwnedSceneDirectory(detail.scratch, 'REPORT client-started')
      : undefined
    const nativeOs = isNativeScene()
      ? captureNativeReportIdentities({ shellPid: detail.shellPid, businessPids, scratch: clientScratch })
      : undefined
    receipt.clients = [...(receipt.clients ?? []), {
      label: detail.label,
      session: detail.session,
      shellPid: detail.shellPid ?? null,
      recordFile,
      ...(scene?.kind === 'upgrade' ? { scratch: clientScratch } : {}),
      businessPids,
      ...(scene?.kind === 'upgrade'
        ? { businessPidFacts: businessPids.map(pid => ({ pid, starttime: readHostStarttimeOrUndefined(pid) })) }
        : {}),
      ...(nativeOs === undefined ? {} : { nativeOs }),
      businessPid: businessPids.at(-1) ?? null,
      startedAt: now(),
    }]
    writeReceipt({})
    return
  }
  if (message.event === 'client-pids' && detail !== undefined) {
    if (scene?.kind !== 'upgrade') throw new Error('REPORT client-pids: only an upgrade scene has an official Client PID ledger')
    const client = (receipt.clients ?? []).find(value => value.label === detail.label)
    if (client === undefined) throw new Error(`REPORT client-pids: unknown Client label ${String(detail.label)}`)
    if (client.recordFile !== assertOwnedRecordFile(detail.recordFile, 'REPORT client-pids')) {
      throw new Error(`REPORT client-pids: ${String(detail.label)} does not match its registered recordFile`)
    }
    const merged = new Set(Array.isArray(client.businessPids) ? client.businessPids : [])
    const facts = new Map((client.businessPidFacts ?? []).map(value => [value.pid, value.starttime]))
    const additions = []
    for (const pid of Array.isArray(detail.businessPids) ? detail.businessPids : []) {
      if (!Number.isInteger(pid) || pid <= 0) continue
      if (merged.has(pid)) continue
      additions.push(pid)
      merged.add(pid)
      if (!facts.has(pid)) facts.set(pid, readHostStarttimeOrUndefined(pid))
    }
    if (isNativeScene()) {
      if (client.nativeOs === undefined) {
        throw new Error(`REPORT client-pids: ${String(detail.label)} has no registered native OS identity`)
      }
      for (const pid of additions) {
        client.nativeOs.business = [...(client.nativeOs.business ?? []),
          captureNativeClientIdentity(pid, { requireScratch: true, scratch: client.scratch })]
      }
    }
    client.businessPids = [...merged]
    client.businessPidFacts = [...facts].map(([pid, starttime]) => ({ pid, starttime }))
    client.businessPid = client.businessPids.at(-1) ?? null
    writeReceipt({})
    return
  }
  receipt.notes = [...(receipt.notes ?? []), { event: message.event, detail, at: now() }]
  writeReceipt({})
}

// ── process Scene: installed-entry qualification seams ───────────────────
//
// The process Project needs bounded observation of real installed entry
// processes that are NOT the normal ready Host/Client pair: concurrent Host
// contenders, one-shot qualification Clients, the installed regular CLI and
// real identity witnesses. Every one of them is a real detached child this
// Supervisor created; the Worker only holds an opaque entry id and the facts
// this process proves. There is no second process manager.

const HOST_ATTEMPT_MODES = new Set([
  'seat-race',
  'seat-conflict',
  'host-runtime-disabled',
  'tui-row-enabled',
  'connection-disabled',
  'session-controller-disabled',
  'workspace-controller-disabled',
  'host-runtime-absent',
  'host-bootstrap-absent',
  'scratch-removal-failure',
  'early-exit',
  'stop-during-publication',
  'deepseek-account-disabled',
  'acp-bound',
])

const QUALIFICATION_CLIENT_MODES = new Set([
  'attach',
  'seat-race',
  'omit-cookie',
  'startup-fatal',
  'refresh-unresponsive-once',
  'bootstrap-failure',
  'client-bootstrap-drift',
  'discover-after-host-death',
  'discover-with-pre-profile-failure',
  'discovery-refusal',
  'identity-changed',
  'cross-home-seat-refusal',
  'peer-stale-question',
  'peer-stale-approval',
  'peer-preferences',
  'peer-acp',
])

/**
 * The fixed discovery-refusal classes the Worker may pre-declare. Each maps to
 * the exact official product classification; the test still performs the real
 * private-file mutation and observes the real Client terminal.
 */
const DISCOVERY_REFUSALS = new Map([
  ['registry-symlink', 'LOCAL_FILE_UNSAFE'],
  ['launch-symlink', 'LOCAL_FILE_UNSAFE'],
  ['forged-instance', 'HOST_IDENTITY_MISMATCH'],
  ['forged-pid', 'HOST_IDENTITY_MISMATCH'],
  ['forged-build', 'HOST_IDENTITY_MISMATCH'],
  ['forged-origin', 'HOST_UNRESPONSIVE'],
  ['unresponsive-dummy-origin', 'HOST_UNRESPONSIVE'],
  ['protocol', 'HOST_PROTOCOL_INCOMPATIBLE'],
  ['wrong-token', 'HOST_AUTH_FAILED'],
  // Darwin: the scope directory is also the qualification-seat directory, so a
  // group/other-accessible scope is a real seat refusal, never a fake mode.
  ['scope-directory', 'SCOPE_DIRECTORY_UNSAFE'],
])

const ENTRY_SIGNALS = new Set(['SIGTERM', 'SIGINT', 'SIGKILL'])

const HOST_ATTEMPT_PATCHES = new Map([
  ['host-runtime-disabled', '- id: split-host-pi-tui-runtime\n  disabled: true\n'],
  ['tui-row-enabled', '- id: tui-app\n  disabled: false\n'],
  ['connection-disabled', '- id: split-host-connection\n  disabled: true\n'],
  ['session-controller-disabled', '- id: split-host-session-controller\n  disabled: true\n'],
  ['workspace-controller-disabled', '- id: workspace-controller\n  disabled: true\n'],
  ['deepseek-account-disabled', '- id: deepseek-account\n  disabled: true\n'],
])

/** The bounded set of secret/path fields never carried into a Worker fact. */
const ENTRY_REDACTED_KEYS = new Set([
  'token', 'cookie', 'setCookie', 'authorization', 'connectUrl', 'launch',
  'env', 'environment', 'secret', 'profileRealpath', 'profileDir', 'harnessDir',
  'stack', 'cause',
])

/** The real detached helper processes this Scene owns beyond Host/Client. */
const qualificationHelpers = []
let publicAuthorityProducer
let publicAuthoritySettlement
let qualificationHelperSequence = 0
/**
 * The ONE scoped installed-copy mutation of a process Scene, or undefined.
 * It records only what is needed to undo the change this Scene made.
 */
let processInstallationMutation

function entryKindLabel(handle) {
  switch (handle.kind) {
    case 'host-attempt': return 'Host attempt'
    case 'qualification-client': return 'qualification Client'
    case 'bootstrap-cli': return 'installed CLI'
    case 'identity-witness': return 'identity witness'
    case 'workspace-peer': return 'workspace Peer'
    default: return 'entry'
  }
}

function findEntryById(entryId, label) {
  if (typeof entryId !== 'string' || entryId === '') {
    throw new Error(`INPUT_UNQUALIFIED: ${label} requires a non-empty entryId`)
  }
  const host = hosts.find(handle => handle.hostId === entryId)
  if (host !== undefined) return host
  const client = qualificationClients.find(handle => handle.entryId === entryId)
  if (client !== undefined) return client
  const helper = qualificationHelpers.find(handle => handle.entryId === entryId)
  if (helper !== undefined) return helper
  throw new Error(`INPUT_UNQUALIFIED: ${label}: unknown entryId ${JSON.stringify(entryId)}`)
}

function findHostAttemptById(entryId, label) {
  const handle = findEntryById(entryId, label)
  if (handle.kind !== undefined && handle.kind !== 'host-attempt') {
    throw new Error(`INPUT_UNQUALIFIED: ${label}: entry ${entryId} is not a Host attempt`)
  }
  return handle
}

function findQualificationClientById(entryId, label) {
  const handle = findEntryById(entryId, label)
  if (handle.kind !== 'qualification-client' && handle.kind !== 'bootstrap-cli' && handle.kind !== 'identity-witness') {
    throw new Error(`INPUT_UNQUALIFIED: ${label}: entry ${entryId} is not a qualification Client`)
  }
  return handle
}

function captureEntryBirth(child, label) {
  if (!Number.isInteger(child.pid) || child.pid <= 0) return undefined
  try {
    const observation = readKernelProcess(child.pid)
    return observation.kind === 'alive' ? serializeKernelIdentity(observation.identity) : undefined
  } catch {
    return undefined
  }
}

function publicEntryFacts(handle) {
  const child = handle.child ?? handle.pid
  const pid = typeof child === 'object' ? child?.pid ?? null : child
  return {
    entryId: handle.entryId,
    hostId: handle.hostId ?? handle.entryId,
    kind: handle.kind,
    label: handle.label ?? null,
    mode: handle.mode ?? null,
    refusal: handle.refusal ?? null,
    expected: handle.expected ?? null,
    pid: pid ?? null,
    birth: handle.birth ?? null,
    pgid: handle.pgid ?? pid ?? null,
    starttime: handle.starttime ?? null,
    startedAt: handle.startedAt ?? null,
    closedAt: handle.closedAt ?? null,
    workRoot: handle.workRoot ?? null,
    scratch: handle.scratch ?? null,
    barriers: handle.barriers ?? {},
    signalIntent: handle.signalIntent ?? null,
    coStarted: handle.coStarted ?? null,
    ready: handle.readyRecord === undefined ? undefined : sanitizeEntryRecord(handle.readyRecord).value,
    exited: handle.exited === true,
    exitCode: handle.exitResult?.code ?? null,
    exitSignal: handle.exitResult?.signal ?? null,
    finished: handle.finished === true,
    terminal: handle.terminal === undefined ? null : sanitizeEntryRecord(handle.terminal),
    recordCount: handle.records?.length ?? 0,
    ...(handle.crossHome === undefined ? {} : { crossHome: publicCrossHomeFacts(handle) }),
  }
}

/**
 * Persist the raw stderr of one refused entry as 0600 private evidence inside
 * its own work directory. The receipt carries only the path and markers; raw
 * diagnostics never enter a Worker fact or the Vitest transcript.
 */
function writeEntryStderrEvidence(directory, text, label) {
  if (typeof directory !== 'string' || directory === '' || text === '') return undefined
  const path = join(directory, `${label}-stderr.log`)
  writeFileSync(path, text, { mode: 0o600 })
  chmodSync(path, 0o600)
  return path
}

function syncQualificationHelpersReceipt() {
  writeReceipt({ qualificationHelpers: qualificationHelpers.map(publicEntryFacts) })
}

function sanitizeEntryRecord(record) {
  const walk = (value, depth) => {
    if (value === null || value === undefined) return value
    if (typeof value === 'string') {
      if (typeof scene?.installation?.profileDir === 'string' && value.includes(scene.installation.profileDir)) {
        return '[scene-path]'
      }
      const redacted = redactText(value)
      return redacted.length > 2_000 ? `${redacted.slice(0, 2_000)}…` : redacted
    }
    if (typeof value !== 'object') return value
    if (depth >= 6) return '[depth-limit]'
    if (Array.isArray(value)) return value.slice(0, 200).map(item => walk(item, depth + 1))
    const result = {}
    for (const [key, item] of Object.entries(value)) {
      if (ENTRY_REDACTED_KEYS.has(key)) continue
      result[key] = walk(item, depth + 1)
    }
    if ((value.m4a0 === 'failure' || value.m4a0 === 'control-failure' || value.m4a0 === 'control-error')
      && 'error' in result) {
      // The raw failure text is private Supervisor evidence. Only the one
      // stable business conflict code is a Worker-visible fact.
      if (result.error === 'HOST_ALREADY_OWNED') result.error = 'HOST_ALREADY_OWNED'
      else delete result.error
    }
    return result
  }
  return walk(record, 0)
}

function entryRecordsOf(handle) {
  const records = (handle.records ?? []).map(record => sanitizeEntryRecord(record))
  const stderrMarkers = entryStderrMarkers(handle)
  return {
    entryId: handle.entryId,
    kind: handle.kind,
    mode: handle.mode ?? null,
    pid: handle.child?.pid ?? handle.pid ?? null,
    birth: handle.birth ?? null,
    exited: handle.exited === true,
    exitCode: handle.exitResult?.code ?? null,
    exitSignal: handle.exitResult?.signal ?? null,
    stderrMarkers,
    stderrBytes: (handle.stderrText ?? '').length,
    records,
    ...(handle.crossHome === undefined ? {} : { crossHome: publicCrossHomeFacts(handle) }),
  }
}

/** The fixed, non-secret stderr observations the qualification modes need. */
function entryStderrMarkers(handle) {
  const text = handle.stderrText ?? ''
  return {
    loaderImportFailed: /split-host-pi-tui-runtime \(@xmoon76\/dsh-pi-tui\/host-runtime\): failed to import/u.test(text),
    moduleNotFound: /ERR_MODULE_NOT_FOUND/u.test(text),
    requiredTuiSurfaceMissing: /required TUI surface did not mount/u.test(text)
      || /required TUI surface did not mount/u.test(handle.outputText ?? ''),
  }
}

function recordMatches(record, conditions) {
  if (record === null || typeof record !== 'object') return false
  return conditions.every(([key, value]) => record[key] === value)
}

/**
 * Await ONE official record of a registered entry. The wait is close-aware and
 * lifecycle-aware; an unrelated failure/control failure fails immediately so a
 * negative is never decided by the wrong terminal.
 */
async function waitForEntryRecord(handle, match, label, timeoutMs) {
  const conditions = Object.entries(match)
  if (conditions.length === 0) throw new Error(`INPUT_UNQUALIFIED: ${label} requires at least one record selector`)
  const started = Date.now()
  for (;;) {
    const record = (handle.records ?? []).find(value => recordMatches(value, conditions))
    if (record !== undefined) {
      if (record.m4a0 === 'ready') {
        handle.readyRecord = record
        if (handle.kind === 'qualification-client' && handle.mode === 'discover-after-host-death') {
          if (record.host === undefined || record.host === null) {
            throw new Error(`${label}: the discovered Host ready record carries no Host facts`)
          }
          if (activeHost === undefined) registerProcessFallbackHost(handle, record.host, `${label} discovered Host`)
        }
      }
      return sanitizeEntryRecord(record)
    }
    const control = (handle.records ?? []).find(value => value?.m4a0 === 'control-failure' || value?.m4a0 === 'control-error')
    if (control !== undefined) {
      throw new Error(`${label}: the entry reported ${String(control.m4a0)} (code=${String(control.code ?? 'none')}, phase=${String(control.phase ?? 'none')})`)
    }
    const failure = (handle.records ?? []).find(value => value?.m4a0 === 'failure')
    if (failure !== undefined && !recordMatches(failure, conditions)) {
      throw new Error(`${label}: the entry failed before the awaited record (code=${String(failure.code ?? 'none')}, phase=${String(failure.phase ?? 'none')})`)
    }
    if (handle.spawnError !== undefined) throw new Error(`${label}: the entry spawn failed (${boundedError(handle.spawnError)})`)
    if (handle.exited) throw new Error(`${label}: the entry exited before the awaited record`)
    if (lifecycleClosed) throw new Error(`${label}: the Supervisor lifecycle closed while the record was awaited`)
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: timed out after ${String(timeoutMs)}ms`)
    await sleep(25)
  }
}

/** The exact live-env observation of one registered entry, bounded. */
async function waitForEntryEnvironment(handle, target, label, timeoutMs = 30_000) {
  const started = Date.now()
  for (;;) {
    if (handle.exited) throw new Error(`${label}: the entry exited before its environment could be observed`)
    const present = processEnvironmentContains(handle.child.pid, `SPLIT_PROCESS_SCRATCH=${target}`)
    if (present === true) return
    if (present === false && Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the entry never carried the exact SPLIT_PROCESS_SCRATCH input`)
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the entry environment could not be observed within ${String(timeoutMs)}ms`)
    }
    await sleep(25)
  }
}

function requireSceneBarrier(raw, name) {
  if (typeof raw !== 'string' || raw === '' || !isAbsolute(raw)) {
    throw new Error(`INPUT_UNQUALIFIED: ${name} must be an absolute path`)
  }
  const relativePath = relative(scene.workDir, raw)
  if (relativePath === '' || relativePath === '..' || relativePath.startsWith(`..${sep}`)) {
    throw new Error(`INPUT_UNQUALIFIED: ${name} must be a contained Scene path`)
  }
  // Every caller requires an EXISTING directory. Resolve the real parent
  // before any side effect: a Scene-local symlink alias to the outside is
  // rejected by the canonical containment check without creating anything.
  const parentPath = dirname(raw)
  const parent = realpathSync(parentPath)
  const parentRel = relative(scene.workDir, parent)
  if (parentRel === '..' || parentRel.startsWith(`..${sep}`)) {
    throw new Error(`INPUT_UNQUALIFIED: ${name} must stay inside the Scene root`)
  }
  return { path: raw, parent }
}

function composeExtraPatch(attemptDir, mode) {
  const mutation = HOST_ATTEMPT_PATCHES.get(mode)
  if (mutation === undefined) return undefined
  // Keep the real offline LLM prerequisite and append the row mutation AFTER
  // it, the same overlay order the profile itself applies.
  const base = readFileSync(scene.installation.surfaceLlm.patchPath, 'utf8')
  const path = join(attemptDir, 'entry-mutation.patch.yml')
  writeFileSync(path, `${base.endsWith('\n') ? base : `${base}\n`}${mutation}`, { mode: 0o600 })
  return path
}

function hostAttemptEnv(mode, attemptDir, scratch) {
  const env = {
    ...scene.installation.base.env,
    DSH_PI_TUI_ENTRY_RECORDS: '1',
    SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
    SPLIT_PROCESS_PROFILE: 'pi-tui',
    SPLIT_PROCESS_SCRATCH: scratch,
  }
  const patchPath = composeExtraPatch(attemptDir, mode)
  if (patchPath !== undefined) env.SPLIT_PROCESS_EXTRA_PATCH = patchPath
  if (mode === 'scratch-removal-failure') env.SPLIT_PROCESS_HOST_FORCE_SCRATCH_REMOVE_FAILURE = '1'
  if (mode === 'early-exit') env.SPLIT_PROCESS_HOST_FORCE_EARLY_EXIT = '1'
  return env
}

/** The real installed Host entry of this Scene, independent of a live fault. */
function pristineHostEntry() {
  if (scene?.installFacts?.entries?.host === undefined) {
    throw new Error('the process Scene install facts have no Host entry')
  }
  return realpathSync(scene.installFacts.entries.host)
}

function pristineClientEntry() {
  if (scene?.installFacts?.entries?.client === undefined) {
    throw new Error('the process Scene install facts have no Client entry')
  }
  return realpathSync(scene.installFacts.entries.client)
}

function assertNoOtherUnfinishedHost(label, except) {
  for (const handle of hosts) {
    if (handle === except) continue
    if (!handle.exited) throw new Error(`${label}: Host/attempt ${String(handle.entryId ?? handle.hostId)} is still live`)
    if (handle.finished === true && handle.terminal?.outcome === 'signal') continue
    if (handle.mode !== undefined && handle.acceptedHost !== true) {
      if (handle.finished !== true) {
        throw new Error(`${label}: Host/attempt ${String(handle.entryId)} has not finished its declared terminal contract`)
      }
    } else if (handle.exitResult?.code !== 0 || handle.exitResult?.signal !== null) {
      throw new Error(`${label}: the previous Host generation exited abnormally: ${JSON.stringify(handle.exitResult ?? null)}`)
    }
  }
}

function requirePristineInstalledFacts(label) {
  if (processInstallationMutation !== undefined) {
    throw codedInputError('INPUT_INSTALLATION_MUTATED',
      `${label}: the installed copy is under the registered mutation ${processInstallationMutation.fault}`)
  }
  return assertProcessInstalledFacts(label)
}

async function handleStartHostAttempts(message) {
  assertNoIndependentDaemonMode('START_HOST_ATTEMPTS')
  requireProcessScene('START_HOST_ATTEMPTS')
  assertLifecycleOpen('START_HOST_ATTEMPTS')
  assertNoBootstrapCliPatch('START_HOST_ATTEMPTS')
  const mode = message.mode
  if (!HOST_ATTEMPT_MODES.has(mode)) {
    throw codedInputError('INPUT_HOST_ATTEMPT_MODE', `START_HOST_ATTEMPTS: unknown Host attempt mode ${JSON.stringify(mode)}`)
  }
  if (mode === 'seat-conflict') {
    // The conflict contender is the real negative of the LIVE winner; it is an
    // owned entry, not a new generation, and must not displace the winner.
    requireReadyHost('START_HOST_ATTEMPTS seat-conflict')
  } else {
    if (activeHost !== undefined) throw new Error('START_HOST_ATTEMPTS: an accepted Host is already active')
    assertNoOtherUnfinishedHost('START_HOST_ATTEMPTS')
  }
  const signal = message.signal
  if (mode === 'stop-during-publication') {
    if (!ENTRY_SIGNALS.has(signal) || signal === 'SIGKILL') {
      throw codedInputError('INPUT_HOST_ATTEMPT_SIGNAL', `START_HOST_ATTEMPTS: ${mode} requires SIGTERM or SIGINT`)
    }
  } else if (mode === 'acp-bound') {
    if (signal !== undefined && signal !== 'SIGTERM') {
      throw codedInputError('INPUT_HOST_ATTEMPT_SIGNAL', `START_HOST_ATTEMPTS: ${mode} accepts only an optional SIGTERM`)
    }
  } else if (signal !== undefined) {
    throw codedInputError('INPUT_HOST_ATTEMPT_SIGNAL', `START_HOST_ATTEMPTS: ${mode} does not accept a signal`)
  }
  const faultRequired = mode === 'host-runtime-absent' || mode === 'host-bootstrap-absent'
  if (faultRequired && processInstallationMutation?.fault !== mode) {
    throw codedInputError('INPUT_INSTALLATION_FAULT', `START_HOST_ATTEMPTS: ${mode} requires its registered installation fault`)
  }
  if (!faultRequired && processInstallationMutation !== undefined) {
    throw codedInputError('INPUT_INSTALLATION_MUTATED', `START_HOST_ATTEMPTS: ${mode} is not allowed under a mutated installation`)
  }
  const count = mode === 'seat-race' ? 3 : 1
  let scratchTarget
  if (mode === 'seat-conflict') {
    scratchTarget = requireSceneBarrier(message.scratchTarget, 'scratchTarget').path
    let targetReal
    try {
      targetReal = realpathSync(scratchTarget)
    } catch (error) {
      throw codedInputError('INPUT_HOST_ATTEMPT_SCRATCH', `START_HOST_ATTEMPTS: scratchTarget does not exist (${boundedError(error)})`)
    }
    if (targetReal !== scratchTarget) {
      throw codedInputError('INPUT_HOST_ATTEMPT_SCRATCH', 'START_HOST_ATTEMPTS: scratchTarget must be a canonical path')
    }
    if (!statSync(targetReal).isDirectory()) {
      throw codedInputError('INPUT_HOST_ATTEMPT_SCRATCH', 'START_HOST_ATTEMPTS: scratchTarget must be a directory')
    }
    scratchTarget = targetReal
  } else if (message.scratchTarget !== undefined) {
    throw codedInputError('INPUT_HOST_ATTEMPT_SCRATCH', `START_HOST_ATTEMPTS: ${mode} does not accept a scratchTarget`)
  }

  const pristine = faultRequired ? undefined : requirePristineInstalledFacts('START_HOST_ATTEMPTS')
  const entry = pristineHostEntry()
  const buildId = pristine?.buildId ?? processScope.buildId
  const expectedScopeId = processScope.scopeId
  const attempts = []
  for (let index = 0; index < count; index += 1) {
    const generation = hosts.length + 1
    const label = mode === 'seat-race' ? `seat-contender-${String(index + 1)}` : `host-attempt-${String(generation)}`
    const attemptDir = join(scene.workDir, `host-attempts`, `${String(generation)}-${String(index + 1)}`)
    mkdirSync(attemptDir, { recursive: true, mode: 0o700 })
    const scratch = join(attemptDir, 'scratch')
    mkdirSync(scratch, { recursive: true, mode: 0o700 })
    const env = hostAttemptEnv(mode, attemptDir, scratchTarget ?? scratch)
    const barriers = {}
    if (mode === 'stop-during-publication') {
      barriers.publish = join(attemptDir, 'publication.barrier')
      barriers.stop = join(attemptDir, 'shutdown.barrier')
      env.SPLIT_PROCESS_HOST_PUBLISH_BARRIER = barriers.publish
      env.SPLIT_PROCESS_HOST_STOP_BARRIER = barriers.stop
    }
    if (mode === 'acp-bound') {
      // The fixed capacity value is the test's own bounded control, never a
      // Worker-supplied environment override.
      env.DSH_PI_TUI_ACP_MAX_CONNECTIONS = '4'
      barriers.bound = join(attemptDir, 'acp-bound.barrier')
      env.SPLIT_PROCESS_HOST_ACP_BOUND_BARRIER = barriers.bound
    }
    if (scratchTarget !== undefined) env.SPLIT_PROCESS_SCRATCH = scratchTarget
    assertLifecycleOpen('START_HOST_ATTEMPTS before spawn')
    const child = spawn(process.execPath, [entry], {
      cwd: scene.installation.base.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    })
    const records = []
    const stderr = { text: '' }
    createInterface({ input: child.stdout }).on('line', line => {
      const trimmed = line.trim()
      if (trimmed === '') return
      try {
        records.push(JSON.parse(trimmed))
      } catch {
        stderr.text += `${trimmed}\n`
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => {
      if (stderr.text.length < 64_000) stderr.text += chunk
    })
    const entryId = `host-attempt-${String(generation)}-${String(child.pid)}-${String(Date.now())}`
    let settleClose
    const closePromise = new Promise(resolve => { settleClose = resolve })
    const handle = {
      entryId,
      hostId: entryId,
      kind: 'host-attempt',
      label,
      mode,
      declaredSignal: signal,
      signalIntent: undefined,
      expected: mode,
      child,
      records,
      get stderrText() { return stderr.text },
      workRoot: attemptDir,
      entryRealpath: entry,
      buildId,
      expectedScopeId,
      generation,
      scratch: scratchTarget ?? scratch,
      barriers,
      startedAt: now(),
      starttime: readHostStarttime(child.pid),
      birth: captureEntryBirth(child, label),
      closePromise,
      closedAt: undefined,
      exited: false,
      exitResult: undefined,
      spawnError: undefined,
      pgid: child.pid ?? null,
      ready: undefined,
      businessPid: null,
      finished: false,
      terminal: undefined,
    }
    hosts.push(handle)
    attempts.push(handle)
    child.once('error', error => {
      handle.spawnError = error
      writeReceipt({ phase: 'ENTRY_SPAWN_ERROR', errorName: boundedError(error), entryId })
    })
    child.once('close', (code, signalValue) => {
      handle.exited = true
      handle.exitResult = { code, signal: signalValue }
      handle.closedAt = now()
      settleClose({ code, signal: signalValue })
      appendNote('host-attempt-closed', {
        entryId,
        pid: child.pid ?? null,
        exitCode: code,
        exitSignal: signalValue,
        recordCount: records.length,
        recordTail: records.slice(-4).map(record => sanitizeEntryRecord(record)),
        stderrMarkers: entryStderrMarkers(handle),
        stderrEvidence: writeEntryStderrEvidence(attemptDir, stderr.text, 'host-attempt'),
      })
      syncHostReceipt()
    })
    appendNote('host-attempt-spawned', {
      entryId,
      mode,
      label,
      generation,
      pid: child.pid ?? null,
      birth: handle.birth ?? null,
      scratch: handle.scratch,
      workerPid: receipt.worker?.pid,
      workerPpid: receipt.worker?.ppid,
    })
    if (handle.birth === undefined) {
      // A spawn that never produced a readable kernel identity cannot later
      // authorize a signal; fail closed and let the normal reclaim own it.
      throw new Error(`START_HOST_ATTEMPTS: ${label} produced no readable kernel identity at spawn`)
    }
  }
  syncHostReceipt({ phase: count > 1 ? 'HOST_CONTENDERS_SPAWNED' : 'HOST_ATTEMPT_SPAWNED' })
  if (mode === 'seat-conflict') {
    await waitForEntryEnvironment(attempts[0], scratchTarget, 'START_HOST_ATTEMPTS')
    attempts[0].observedScratchEnv = scratchTarget
  }
  if (mode === 'seat-race') {
    // The batch spawn is synchronous; read the real kernel liveness right after
    // it so at least two contenders are proven to have actually co-started
    // before any wait. A sequential start loop cannot produce this fact.
    const coStarted = attempts.filter(handle => {
      try {
        return readKernelProcess(handle.child.pid).kind === 'alive'
      } catch {
        return false
      }
    }).length
    for (const handle of attempts) handle.coStarted = coStarted
    appendNote('host-contenders-spawned', {
      count,
      coStarted,
      attempts: attempts.map(handle => ({
        entryId: handle.entryId,
        pid: handle.child.pid,
        birth: handle.birth,
        pgid: handle.pgid,
        workRoot: handle.workRoot,
      })),
    })
    if (coStarted < 2) {
      throw new Error(`START_HOST_ATTEMPTS: only ${String(coStarted)} contender(s) were really alive at the batch boundary`)
    }
  }
  await processProbeHold('host-contenders-spawned', {
    count,
    attempts: attempts.map(handle => ({ entryId: handle.entryId, pid: handle.child.pid, birth: handle.birth })),
  })
  if (mode === 'host-runtime-absent') {
    appendNote('host-artifact-absent-started', {
      entryId: attempts[0].entryId,
      pid: attempts[0].child.pid,
      birth: attempts[0].birth,
      fault: processInstallationMutation?.fault ?? null,
      candidateSha256: processCandidate?.candidateSha256 ?? null,
    })
    writeReceipt({ phase: 'HOST_ARTIFACT_ABSENT_STARTED' })
    await processProbeHold('host-artifact-absent-started', {
      entryId: attempts[0].entryId,
      pid: attempts[0].child.pid,
      birth: attempts[0].birth,
      fault: processInstallationMutation?.fault ?? null,
    })
  }
  return { attempts: attempts.map(publicEntryFacts) }
}

function qualificationClientEnv(mode, clientDir, scratch, barrierPath) {
  const env = {
    ...scene.installation.base.env,
    DSH_PI_TUI_ENTRY_RECORDS: '1',
    SPLIT_PROCESS_CLIENT_MODE: PROCESS_PEER_MODES.has(mode) ? 'peer' : 'qualification',
    SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
    SPLIT_PROCESS_PROFILE: 'pi-tui',
    SPLIT_PROCESS_SCRATCH: scratch,
  }
  if (mode === 'omit-cookie') env.SPLIT_PROCESS_CLIENT_OMIT_COOKIE = '1'
  if (mode === 'startup-fatal') env.SPLIT_PROCESS_CLIENT_FORCE_STARTUP_FATAL = '1'
  if (mode === 'refresh-unresponsive-once') env.SPLIT_PROCESS_CLIENT_FORCE_REFRESH_UNRESPONSIVE_ONCE = '1'
  if (mode === 'bootstrap-failure') env.SPLIT_PROCESS_CLIENT_FORCE_FAILURE = 'client-bootstrap'
  if (mode === 'discover-with-pre-profile-failure') env.SPLIT_PROCESS_HOST_FORCE_BOOT_FAILURE = 'before-profile'
  if (barrierPath !== undefined) env.SPLIT_PROCESS_HOST_FOUNDATION_BARRIER = barrierPath
  return env
}

function qualificationClientLabel(mode, index) {
  return mode === 'seat-race' ? `qualification-contender-${String(index + 1)}` : `qualification-${mode}`
}

function requireReadyHost(label) {
  const host = activeHost
  if (host === undefined) throw new Error(`${label}: no accepted Host exists in this Scene`)
  if (host.exited || host.child.exitCode !== null || host.child.signalCode !== null
    || !pidAlive(host.child.pid) || !processGroupAlive(hostPgid(host))) {
    throw new Error(`${label}: the accepted Host is not alive`)
  }
  if (host.ready === undefined) throw new Error(`${label}: the accepted Host is not ready`)
  return host
}

/**
 * The Host a qualification Client may attach to: the ONE accepted generation,
 * or the ONE live discovery-fallback Host this Scene registered and verified.
 */
function requireAttachableHost(label) {
  if (activeHost !== undefined) return activeHost
  const candidates = fallbackHosts.filter(record => record.reclaimed !== true)
  if (candidates.length !== 1) {
    throw new Error(`${label}: no accepted Host exists in this Scene`)
  }
  const record = candidates[0]
  let observation
  try {
    observation = readKernelProcess(record.pid)
  } catch (error) {
    throw new Error(`${label}: the discovered Host kernel identity is unreadable (${boundedError(error)})`)
  }
  if (classifyKernelLiveness(observation).state !== 'alive'
    || serializeKernelIdentity(observation.identity) !== record.birth) {
    throw new Error(`${label}: the registered discovered Host is not the live kernel process`)
  }
  if (record.scopeId !== processScope.scopeId) {
    throw new Error(`${label}: the registered discovered Host names another scope`)
  }
  return record
}

function assertDiscoveredStaleHost(label) {
  if (activeHost !== undefined) throw new Error(`${label}: the stale-Host recovery must start without a live Host`)
  const killed = [...hosts].reverse().find(handle => handle.exited && handle.exitResult?.signal === 'SIGKILL')
  if (killed === undefined) {
    throw new Error(`${label}: no real SIGKILLed Host generation provides the stale registry premise`)
  }
  const registry = join(processScope.dir, 'instance.json')
  if (!existsSync(registry)) throw new Error(`${label}: the stale registry does not exist`)
  return killed
}

/**
 * One qualification Client handle. The close promise exists before any spawn
 * so the actual ChildProcess close listener can be attached immediately.
 */
function createQualificationClientHandle({
  entryId, mode, label, child, scratch, clientDir, barrierPath, expectedBuildId, expectedHostId, reservation, refusal,
}) {
  const records = []
  const stderr = { text: '' }
  let settleClose
  const closePromise = new Promise(resolve => { settleClose = resolve })
  const handle = {
    entryId,
    clientId: entryId,
    kind: 'qualification-client',
    label,
    mode,
    refusal,
    expected: mode,
    child,
    records,
    get stderrText() { return stderr.text },
    scratch,
    clientDir,
    barriers: barrierPath === undefined ? {} : { foundation: barrierPath },
    expectedBuildId,
    expectedHostId,
    startedAt: now(),
    starttime: undefined,
    birth: undefined,
    closePromise,
    closedAt: undefined,
    exited: false,
    exitResult: undefined,
    spawnError: undefined,
    finished: false,
    terminal: undefined,
    signalIntent: undefined,
    recordsSeen: 0,
    crossHome: reservation,
  }
  return { handle, settleClose, records, stderr }
}

/** Attach the real ChildProcess error/close listeners before any stream work. */
function attachQualificationClientChild(handle, child, settleClose, stderr) {
  handle.child = child
  child.once('error', error => {
    handle.spawnError = error
    writeReceipt({ phase: 'ENTRY_SPAWN_ERROR', errorName: boundedError(error), entryId: handle.entryId })
  })
  child.once('close', (code, signalValue) => {
    handle.exited = true
    handle.exitResult = { code, signal: signalValue }
    handle.closedAt = now()
    settleClose({ code, signal: signalValue })
    appendNote('qualification-client-closed', {
      entryId: handle.entryId,
      label: handle.label,
      exitCode: code,
      exitSignal: signalValue,
      recordCount: handle.records.length,
      recordTail: handle.records.slice(-4).map(record => sanitizeEntryRecord(record)),
      stderrMarkers: entryStderrMarkers(handle),
      stderrEvidence: writeEntryStderrEvidence(handle.clientDir, stderr.text, 'qualification-client'),
    })
    syncQualificationClientReceipt()
  })
  handle.starttime = readHostStarttime(child.pid)
}

async function handleStartQualificationClients(message) {
  assertNoIndependentDaemonMode('START_QUALIFICATION_CLIENTS')
  requireProcessScene('START_QUALIFICATION_CLIENTS')
  assertLifecycleOpen('START_QUALIFICATION_CLIENTS')
  assertNoBootstrapCliPatch('START_QUALIFICATION_CLIENTS')
  const mode = message.mode
  if (!QUALIFICATION_CLIENT_MODES.has(mode)) {
    throw codedInputError('INPUT_QUALIFICATION_CLIENT_MODE',
      `START_QUALIFICATION_CLIENTS: unknown qualification Client mode ${JSON.stringify(mode)}`)
  }
  let refusal
  if (mode === 'discovery-refusal') {
    refusal = message.refusal
    if (!DISCOVERY_REFUSALS.has(refusal)) {
      throw codedInputError('INPUT_DISCOVERY_REFUSAL',
        `START_QUALIFICATION_CLIENTS: discovery-refusal requires one of ${[...DISCOVERY_REFUSALS.keys()].join(', ')}`)
    }
  } else if (message.refusal !== undefined) {
    throw codedInputError('INPUT_DISCOVERY_REFUSAL', `START_QUALIFICATION_CLIENTS: ${mode} does not accept a refusal class`)
  }
  const count = mode === 'seat-race' ? 2 : 1
  const discovered = mode === 'discover-after-host-death'
  const preProfile = mode === 'discover-with-pre-profile-failure'
  let expectedBuildId
  if (discovered || preProfile) {
    if (discovered) assertDiscoveredStaleHost('START_QUALIFICATION_CLIENTS')
    else if (activeHost !== undefined) throw new Error('START_QUALIFICATION_CLIENTS: the pre-profile failure requires no live Host')
    expectedBuildId = processScope.buildId
  } else {
    requireAttachableHost('START_QUALIFICATION_CLIENTS')
    if (mode === 'client-bootstrap-drift') {
      if (processInstallationMutation?.fault !== 'client-bootstrap-drift') {
        throw codedInputError('INPUT_INSTALLATION_FAULT',
          'START_QUALIFICATION_CLIENTS: client-bootstrap-drift requires its registered installation fault')
      }
    } else if (processInstallationMutation !== undefined) {
      throw codedInputError('INPUT_INSTALLATION_MUTATED',
        `START_QUALIFICATION_CLIENTS: ${mode} is not allowed under a mutated installation`)
    }
    expectedBuildId = processScope.buildId
  }
  if (mode === 'peer-preferences' && message.foundationBarrier !== undefined) {
    throw codedInputError('INPUT_FOUNDATION_BARRIER',
      'START_QUALIFICATION_CLIENTS: peer-preferences does not accept foundationBarrier')
  }
  if (mode === 'peer-acp') {
    // The ACP control Peer must be bound to the stable accepted Host, never a
    // fallback/discovered candidate, and it has no foundation hold.
    if (message.foundationBarrier !== undefined) {
      throw codedInputError('INPUT_FOUNDATION_BARRIER',
        'START_QUALIFICATION_CLIENTS: peer-acp does not accept foundationBarrier')
    }
    requireReadyHost('START_QUALIFICATION_CLIENTS peer-acp')
  }
  const crossHome = mode === CROSS_HOME_MODE
  let fixedPrimary
  if (crossHome) {
    if (message.foundationBarrier !== undefined) {
      throw codedInputError('INPUT_FOUNDATION_BARRIER',
        `START_QUALIFICATION_CLIENTS: ${CROSS_HOME_MODE} does not accept foundationBarrier`)
    }
    if (qualificationClients.some(handle => handle.kind === 'qualification-client'
      && (!handle.exited || handle.finished !== true))) {
      throw new Error(`START_QUALIFICATION_CLIENTS: ${CROSS_HOME_MODE} requires no live or un-finished qualification Client`)
    }
    if (qualificationClients.some(handle => handle.crossHome !== undefined)) {
      throw new Error(`START_QUALIFICATION_CLIENTS: this Scene already owns a fixed cross-home reservation`)
    }
    if (activeHost === undefined) {
      throw new Error(`START_QUALIFICATION_CLIENTS: ${CROSS_HOME_MODE} requires the one accepted primary Host`)
    }
    if (publicLaunches.some(handle => !handle.closed)) {
      throw new Error(`START_QUALIFICATION_CLIENTS: ${CROSS_HOME_MODE} requires no live public daemon launch`)
    }
    fixedPrimary = requireReadyHost(`START_QUALIFICATION_CLIENTS ${CROSS_HOME_MODE}`)
    await assertCrossHomePrimaryBusy(fixedPrimary, `START_QUALIFICATION_CLIENTS ${CROSS_HOME_MODE} primary`)
    // The awaited primary proof can cross a disconnect. Do not create a
    // client directory, pending reservation, or alias effect after closure.
    assertLifecycleOpen(`START_QUALIFICATION_CLIENTS ${CROSS_HOME_MODE} after primary admission`)
  }
  const clients = []
  for (let index = 0; index < count; index += 1) {
    const sequence = ++qualificationClientSequence
    const clientDir = join(scene.workDir, 'qualification-clients', `${String(sequence)}-${String(index + 1)}`)
    mkdirSync(clientDir, { recursive: true, mode: 0o700 })
    const scratch = join(clientDir, 'scratch')
    mkdirSync(scratch, { recursive: true, mode: 0o700 })
    const barrierPath = message.foundationBarrier === true ? join(clientDir, 'foundation.barrier') : undefined
    const entry = pristineClientEntry()
    const env = qualificationClientEnv(mode, clientDir, scratch, barrierPath)
    const label = qualificationClientLabel(mode, index)
    const expectedHostId = crossHome ? fixedPrimary.hostId : (discovered ? null : activeHost?.hostId ?? null)

    let reservation
    let pending
    if (crossHome) {
      // The reservation and its one handle exist BEFORE the first alias
      // filesystem effect and BEFORE the spawn. A setup/spawn failure leaves
      // this row visibly not dispatched for the existing abort path.
      reservation = createCrossHomeReservation(clientDir, scratch, fixedPrimary)
      env.DSH_HOME = reservation.home
      const pendingEntryId = `qualification-${mode}-${String(sequence)}-pending-${String(Date.now())}`
      pending = createQualificationClientHandle({
        entryId: pendingEntryId,
        mode,
        label,
        child: undefined,
        scratch,
        clientDir,
        barrierPath,
        expectedBuildId,
        expectedHostId,
        reservation,
        refusal,
      })
      qualificationClients.push(pending.handle)
      clients.push(pending.handle)
      try {
        setupCrossHomeReservation(reservation)
      } catch (error) {
        reservation.dispatch = 'not-dispatched'
        throw error
      }
      assertLifecycleOpen('START_QUALIFICATION_CLIENTS before spawn')
      let child
      try {
        reservation.dispatch = 'dispatching'
        child = spawn(process.execPath, [entry], {
          cwd: scene.installation.base.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
        })
      } catch (error) {
        reservation.dispatch = 'not-dispatched'
        pending.handle.spawnError = error
        throw error
      }
      attachQualificationClientChild(pending.handle, child, pending.settleClose, pending.stderr)
      reservation.dispatch = 'dispatched'
      reservation.producerPid = child.pid
      createInterface({ input: child.stdout }).on('line', line => {
        const trimmed = line.trim()
        if (trimmed === '') return
        try {
          pending.records.push(JSON.parse(trimmed))
        } catch {
          pending.stderr.text += `${trimmed}\n`
        }
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', chunk => {
        if (pending.stderr.text.length < 64_000) pending.stderr.text += chunk
      })
      pending.handle.birth = captureEntryBirth(child, 'qualification Client')
      if (pending.handle.birth === undefined) {
        throw new Error(`START_QUALIFICATION_CLIENTS: ${label} produced no readable kernel identity at spawn`)
      }
      reservation.producerBirth = pending.handle.birth
      const producer = readKernelProcess(child.pid)
      if (producer.kind !== 'alive') {
        throw new Error(`START_QUALIFICATION_CLIENTS: ${label} has no live producer kernel identity at spawn`)
      }
      reservation.producerStart = processStartFacts(producer.identity)
      if (reservation.producerStart === undefined) {
        throw new Error(`START_QUALIFICATION_CLIENTS: ${label} has no comparable producer start identity`)
      }
      appendNote('cross-home-seat-reserved', {
        entryId: pending.handle.entryId,
        scopeId: reservation.scopeId,
        aliasHome: reservation.home,
        aliasScopeDir: reservation.scopeDir,
        aliasSeat: reservation.seat,
        canonicalProfile: reservation.canonicalProfile,
        entry: reservation.entry,
        scratch,
        hostId: expectedHostId,
        reservedAt: reservation.reservedAt,
      })
      writeReceipt({})
      appendNote('qualification-client-spawned', {
        entryId: pending.handle.entryId,
        mode,
        label,
        pid: child.pid ?? null,
        birth: pending.handle.birth,
        scratch,
        hostId: expectedHostId,
        workerPid: receipt.worker?.pid,
        workerPpid: receipt.worker?.ppid,
      })
    } else {
      assertLifecycleOpen('START_QUALIFICATION_CLIENTS before spawn')
      const child = spawn(process.execPath, [entry], {
        cwd: scene.installation.base.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      })
      const entryId = `qualification-${mode}-${String(sequence)}-${String(child.pid)}-${String(Date.now())}`
      const ordinary = createQualificationClientHandle({
        entryId,
        mode,
        label,
        child: undefined,
        scratch,
        clientDir,
        barrierPath,
        expectedBuildId,
        expectedHostId,
        reservation: undefined,
        refusal,
      })
      qualificationClients.push(ordinary.handle)
      clients.push(ordinary.handle)
      attachQualificationClientChild(ordinary.handle, child, ordinary.settleClose, ordinary.stderr)
      createInterface({ input: child.stdout }).on('line', line => {
        const trimmed = line.trim()
        if (trimmed === '') return
        try {
          ordinary.records.push(JSON.parse(trimmed))
        } catch {
          ordinary.stderr.text += `${trimmed}\n`
        }
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', chunk => {
        if (ordinary.stderr.text.length < 64_000) ordinary.stderr.text += chunk
      })
      ordinary.handle.birth = captureEntryBirth(child, 'qualification Client')
      if (ordinary.handle.birth === undefined) {
        throw new Error(`START_QUALIFICATION_CLIENTS: ${label} produced no readable kernel identity at spawn`)
      }
      appendNote('qualification-client-spawned', {
        entryId,
        mode,
        label,
        pid: child.pid ?? null,
        birth: ordinary.handle.birth,
        scratch,
        hostId: expectedHostId,
        workerPid: receipt.worker?.pid,
        workerPpid: receipt.worker?.ppid,
      })
    }
  }
  syncQualificationClientReceipt({ phase: 'QUALIFICATION_CLIENTS_SPAWNED' })
  await processProbeHold('qualification-client-spawned', {
    count,
    clients: clients.map(handle => ({
      entryId: handle.entryId,
      pid: handle.child.pid,
      birth: handle.birth,
      hostId: handle.expectedHostId,
    })),
  })
  return { clients: clients.map(publicEntryFacts) }
}

async function handleQualificationClientControl(message) {
  requireProcessScene('QUALIFICATION_CLIENT_CONTROL')
  const handle = findQualificationClientById(message.entryId, 'QUALIFICATION_CLIENT_CONTROL')
  if (handle.kind !== 'qualification-client') {
    throw new Error('QUALIFICATION_CLIENT_CONTROL: the entry is not a qualification Client')
  }
  if (handle.exited) throw new Error('QUALIFICATION_CLIENT_CONTROL: the qualification Client already exited')
  const control = message.control
  if (control === null || typeof control !== 'object' || Array.isArray(control)) {
    throw new Error('INPUT_UNQUALIFIED: QUALIFICATION_CLIENT_CONTROL requires a control object')
  }
  const op = control.op
  if (op !== 'qualification-host-foundation'
    && op !== 'qualification-drop-websocket'
    && op !== 'qualification-tui-preferences'
    && op !== 'qualification-acp-access'
    && op !== 'qualification-acp-autostart') {
    throw codedInputError('INPUT_QUALIFICATION_CONTROL', `QUALIFICATION_CLIENT_CONTROL: unsupported op ${JSON.stringify(op)}`)
  }
  const requestId = control.requestId
  if (typeof requestId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}$/u.test(requestId)) {
    throw codedInputError('INPUT_QUALIFICATION_CONTROL', 'QUALIFICATION_CLIENT_CONTROL requires a business requestId')
  }
  if (op === 'qualification-tui-preferences') {
    if (handle.mode !== 'peer-preferences') {
      throw codedInputError('INPUT_QUALIFICATION_CONTROL',
        'QUALIFICATION_CLIENT_CONTROL: qualification-tui-preferences requires a peer-preferences Peer')
    }
    const ready = handle.readyRecord ?? (handle.records ?? []).find(record => record?.m4a0 === 'ready')
    if (ready?.phase !== 'peer-ready' || ready.mode !== 'peer') {
      throw new Error('QUALIFICATION_CLIENT_CONTROL: the preferences Peer has no real peer-ready record')
    }
    const host = requireReadyHost('QUALIFICATION_CLIENT_CONTROL')
    if (handle.expectedHostId !== host.hostId
      || ready.hostPid !== host.child.pid
      || ready.hostInstanceId !== host.ready?.localHost?.instanceId) {
      throw new Error('QUALIFICATION_CLIENT_CONTROL: the preferences Peer is not bound to the same stable ready Host')
    }
    const body = { op, requestId }
    if (control.tuiPreferencesField === undefined) {
      if (control.tuiPreferencesValue !== undefined || control.tuiPreferencesRevision !== undefined) {
        throw codedInputError('INPUT_QUALIFICATION_CONTROL',
          'QUALIFICATION_CLIENT_CONTROL: preference read accepts no value or revision')
      }
    } else {
      const field = control.tuiPreferencesField
      const value = control.tuiPreferencesValue
      const revision = control.tuiPreferencesRevision
      const validPair = (field === 'theme' && (value === 'dark' || value === 'light'))
        || (field === 'footer' && (value === 'compact' || value === 'custom'))
      if (!validPair) {
        throw codedInputError('INPUT_QUALIFICATION_CONTROL',
          `QUALIFICATION_CLIENT_CONTROL: unsupported preference pair ${JSON.stringify({ field, value })}`)
      }
      if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
        throw codedInputError('INPUT_QUALIFICATION_CONTROL',
          'QUALIFICATION_CLIENT_CONTROL: tuiPreferencesRevision must be a non-negative safe integer')
      }
      body.tuiPreferencesField = field
      body.tuiPreferencesValue = value
      body.tuiPreferencesRevision = revision
    }
    handle.child.stdin.write(`${JSON.stringify(body)}\n`)
    return { sent: true, op, requestId }
  }
  if (op === 'qualification-acp-access' || op === 'qualification-acp-autostart') {
    if (handle.mode !== 'peer-acp') {
      throw codedInputError('INPUT_QUALIFICATION_CONTROL',
        `QUALIFICATION_CLIENT_CONTROL: ${String(op)} requires a peer-acp Peer`)
    }
    const ready = handle.readyRecord ?? (handle.records ?? []).find(record => record?.m4a0 === 'ready')
    if (ready?.phase !== 'peer-ready' || ready.mode !== 'peer') {
      throw new Error(`QUALIFICATION_CLIENT_CONTROL: the ACP Peer has no real peer-ready record for ${String(op)}`)
    }
    const host = requireReadyHost('QUALIFICATION_CLIENT_CONTROL')
    if (handle.expectedHostId !== host.hostId
      || ready.hostPid !== host.child.pid
      || ready.hostInstanceId !== host.ready?.localHost?.instanceId) {
      throw new Error('QUALIFICATION_CLIENT_CONTROL: the ACP Peer is not bound to the same stable ready Host')
    }
    const body = { op, requestId }
    if (op === 'qualification-acp-access') {
      if (control.acpAutoStart !== undefined) {
        throw codedInputError('INPUT_QUALIFICATION_CONTROL',
          'QUALIFICATION_CLIENT_CONTROL: acp-access accepts no acpAutoStart field')
      }
      if (control.acpEnabled !== undefined && typeof control.acpEnabled !== 'boolean') {
        throw codedInputError('INPUT_QUALIFICATION_CONTROL',
          'QUALIFICATION_CLIENT_CONTROL: acp-access acpEnabled must be a boolean when supplied')
      }
      if (control.acpEnabled !== undefined) body.acpEnabled = control.acpEnabled
    } else {
      if (control.acpEnabled !== undefined) {
        throw codedInputError('INPUT_QUALIFICATION_CONTROL',
          'QUALIFICATION_CLIENT_CONTROL: acp-autostart accepts no acpEnabled field')
      }
      if (control.acpAutoStart !== undefined && typeof control.acpAutoStart !== 'boolean') {
        throw codedInputError('INPUT_QUALIFICATION_CONTROL',
          'QUALIFICATION_CLIENT_CONTROL: acp-autostart acpAutoStart must be a boolean when supplied')
      }
      if (control.acpAutoStart !== undefined) body.acpAutoStart = control.acpAutoStart
    }
    handle.child.stdin.write(`${JSON.stringify(body)}\n`)
    appendNote('qualification-control-sent', { entryId: handle.entryId, requestId, op })
    return { sent: true, op, requestId }
  }
  if (handle.mode === 'peer-preferences') {
    throw codedInputError('INPUT_QUALIFICATION_CONTROL',
      `QUALIFICATION_CLIENT_CONTROL: peer-preferences does not admit ${String(op)}`)
  }
  const body = { op, requestId }
  if (op === 'qualification-drop-websocket') {
    if (control.workspacePath !== undefined || control.workspaceResume !== undefined || control.schedule !== undefined) {
      throw codedInputError('INPUT_QUALIFICATION_CONTROL', 'QUALIFICATION_CLIENT_CONTROL: drop-websocket accepts no extra fields')
    }
  }
  if (control.workspacePath !== undefined) {
    const path = requireSceneBarrier(control.workspacePath, 'workspacePath').path
    let real
    try {
      real = realpathSync(path)
    } catch (error) {
      throw codedInputError('INPUT_QUALIFICATION_CONTROL', `QUALIFICATION_CLIENT_CONTROL: workspacePath does not exist (${boundedError(error)})`)
    }
    if (real !== path || !statSync(real).isDirectory()) {
      throw codedInputError('INPUT_QUALIFICATION_CONTROL', 'QUALIFICATION_CLIENT_CONTROL: workspacePath must be a canonical Scene directory')
    }
    body.workspacePath = real
  }
  if (control.workspaceResume !== undefined) {
    if (control.workspaceResume !== true || control.workspacePath === undefined) {
      throw codedInputError('INPUT_QUALIFICATION_CONTROL', 'QUALIFICATION_CLIENT_CONTROL: workspaceResume requires workspacePath and the boolean true')
    }
    body.workspaceResume = true
  }
  if (control.schedule !== undefined) {
    if (control.schedule !== true) {
      throw codedInputError('INPUT_QUALIFICATION_CONTROL', 'QUALIFICATION_CLIENT_CONTROL: schedule must be the boolean true')
    }
    body.schedule = true
  }
  handle.child.stdin.write(`${JSON.stringify(body)}\n`)
  if (op === 'qualification-host-foundation') appendNote('qualification-control-sent', { entryId: handle.entryId, requestId })
  return { sent: true, op, requestId }
}

async function handleQualificationClientStatus(message) {
  requireProcessScene('QUALIFICATION_CLIENT_STATUS')
  const handle = findQualificationClientById(message.entryId, 'QUALIFICATION_CLIENT_STATUS')
  if (handle.kind !== 'qualification-client') {
    throw new Error('QUALIFICATION_CLIENT_STATUS: the entry is not a qualification Client')
  }
  if (handle.exited) throw new Error('QUALIFICATION_CLIENT_STATUS: the qualification Client already exited')
  const requestId = `qualification-status-${String(++hostStatusSequence)}`
  handle.child.stdin.write(`${JSON.stringify({ op: 'status', requestId })}\n`)
  const record = await waitForEntryRecord(handle,
    { m4a0: 'status', requestId }, 'QUALIFICATION_CLIENT_STATUS', 60_000)
  return record
}

async function handlePeerSendStaleResult(message) {
  requireProcessScene('PEER_SEND_STALE_RESULT')
  assertLifecycleOpen('PEER_SEND_STALE_RESULT')
  const handle = findQualificationClientById(message.entryId, 'PEER_SEND_STALE_RESULT')
  const kind = message.kind
  if (handle.kind !== 'qualification-client' || !PROCESS_PEER_MODES.has(handle.mode)
    || handle.mode !== `peer-stale-${kind}` || (kind !== 'question' && kind !== 'approval')) {
    throw new Error('INPUT_UNQUALIFIED: PEER_SEND_STALE_RESULT requires the matching stale-result Peer mode and kind')
  }
  if (handle.exited || handle.staleResultSent === true) throw new Error('PEER_SEND_STALE_RESULT: the Peer is terminal or already sent its one result')
  if (handle.readyRecord?.phase !== 'peer-ready' || handle.readyRecord.mode !== 'peer') {
    throw new Error('PEER_SEND_STALE_RESULT: the Peer has no real peer-ready record')
  }
  const host = requireReadyHost('PEER_SEND_STALE_RESULT')
  if (handle.expectedHostId !== host.hostId
    || handle.readyRecord.hostPid !== host.child.pid
    || handle.readyRecord.hostInstanceId !== host.ready?.localHost?.instanceId) {
    throw new Error('PEER_SEND_STALE_RESULT: the Peer is not bound to the same stable ready Host')
  }
  const records = handle.records ?? []
  const interactions = records.map((record, index) => ({ record, index }))
    .filter(({ record }) => record?.m4a0 === 'peer-interaction' && record.kind === kind)
  const interaction = interactions.at(-1)
  if (interactions.length !== 1 || interaction === undefined
    || typeof interaction.record.peerKey !== 'string' || interaction.record.peerKey === '') {
    throw new Error('PEER_SEND_STALE_RESULT: no unique real matching Peer interaction exists')
  }
  const event = kind === 'question' ? 'user-questions/request' : 'approval/request'
  const frames = records.filter(record => record?.m4a0 === 'peer-frame' && record.event === event)
  if (frames.length !== 1 || typeof frames[0].eventId !== 'string' || frames[0].eventId === ''
    || typeof frames[0].clientId !== 'string' || frames[0].clientId === '') {
    throw new Error('PEER_SEND_STALE_RESULT: the Peer frame is not one unique correlated event/client identity')
  }
  const eventId = frames[0].eventId
  const clientId = frames[0].clientId
  const value = kind === 'question'
    ? { kind: 'result', value: { answers: [{ id: 'c1-question', selected: ['Cancel'] }] } }
    : { kind: 'result', value: 'allowed-once' }
  const before = records.length
  handle.child.stdin.write(`${JSON.stringify({ op: 'peer-send-stale-result', eventId, clientId, value })}\n`)
  handle.staleResultSent = true
  appendNote('peer-stale-result-sent', { entryId: handle.entryId, kind, eventId, clientId })
  writeReceipt({})
  const started = Date.now()
  let sent
  for (;;) {
    sent = (handle.records ?? []).slice(before).find(record => record?.m4a0 === 'peer-stale-result-sent'
      && record.eventId === eventId && record.clientId === clientId)
    if (sent !== undefined) break
    if (handle.exited) throw new Error('PEER_SEND_STALE_RESULT: the Peer exited before its send receipt')
    if (Date.now() - started >= 60_000) throw new Error('PEER_SEND_STALE_RESULT: timed out waiting for the actual send receipt')
    await sleep(25)
  }
  if (sent.ok !== true) throw new Error(`PEER_SEND_STALE_RESULT: the official stale result RPC was not ok (${String(sent.errorCode ?? 'unknown')})`)
  return sanitizeEntryRecord({ entryId: handle.entryId, kind, eventId, clientId, ok: true, response: sent })
}

async function handleSignalEntry(message) {
  requireProcessScene('SIGNAL_ENTRY')
  assertLifecycleOpen('SIGNAL_ENTRY')
  const handle = findEntryById(message.entryId, 'SIGNAL_ENTRY')
  const signal = message.signal
  // A normal process Host generation may declare one real business crash. It is
  // delivered to the Host PID itself, never to the group, after the same exact
  // kernel-identity/group ownership proof every Host signal uses.
  if (hosts.includes(handle) && handle.kind === undefined && handle.crashSignal !== undefined) {
    if (handle.crashSignal !== signal) {
      throw codedInputError('INPUT_ENTRY_SIGNAL',
        `SIGNAL_ENTRY: this Host declared ${String(handle.crashSignal)}, not ${String(signal)}`)
    }
    if (handle.ready === undefined) throw new Error('SIGNAL_ENTRY: the Host is not ready')
    if (handle.exited || handle.child.exitCode !== null || handle.child.signalCode !== null) {
      throw new Error('SIGNAL_ENTRY: the Host already exited')
    }
    if (handle.signalIntent !== undefined) throw new Error('SIGNAL_ENTRY: the Host already received its declared crash signal')
    await assertCrossHomePreRelease(handle, `SIGNAL_ENTRY ${signal}`)
    // The awaited admission introduced its own boundary. Re-check the same
    // lifecycle and live ownership facts, then run the existing exact signal
    // proof synchronously immediately before the numeric-PID kill.
    assertLifecycleOpen(`SIGNAL_ENTRY ${signal} after pre-release admission`)
    if (handle.ready === undefined) throw new Error('SIGNAL_ENTRY: the Host is no longer ready')
    if (handle.exited || handle.child.exitCode !== null || handle.child.signalCode !== null) {
      throw new Error('SIGNAL_ENTRY: the Host exited while pre-release admission was pending')
    }
    if (handle.signalIntent !== undefined) throw new Error('SIGNAL_ENTRY: the Host already received its declared crash signal')
    assertProcessHostSignalOwnership(handle, `SIGNAL_ENTRY ${signal}`)
    processFallbackScratchBaseline = readdirSync(processScope.dir).filter(name => name.startsWith('host-scratch-'))
    try {
      process.kill(handle.child.pid, signal)
    } catch (error) {
      if (error?.code !== 'ESRCH') {
        throw new Error(`SIGNAL_ENTRY: the owned Host PID ${String(handle.child.pid)} could not be signalled (${String(error?.code ?? 'unknown')})`)
      }
    }
    handle.signalIntent = signal
    appendNote('host-business-crash-signalled', {
      entryId: handle.hostId,
      pid: handle.child.pid,
      birth: handle.birth,
      signal,
      target: 'host-pid',
    })
    writeReceipt({})
    return { entryId: handle.hostId, signal, pid: handle.child.pid, birth: handle.birth, target: 'host-pid' }
  }
  if (!ENTRY_SIGNALS.has(signal)) {
    throw codedInputError('INPUT_ENTRY_SIGNAL', `SIGNAL_ENTRY: unsupported signal ${JSON.stringify(signal)}`)
  }
  if (handle.exited) throw new Error('SIGNAL_ENTRY: the entry already exited')
  if (handle.birth === undefined) throw new Error('SIGNAL_ENTRY: the entry has no captured kernel birth')
  if (handle.declaredSignal !== undefined && handle.declaredSignal !== signal) {
    throw codedInputError('INPUT_ENTRY_SIGNAL',
      `SIGNAL_ENTRY: the Host attempt declared ${String(handle.declaredSignal)}, not ${String(signal)}`)
  }
  if (handle.declaredSignal === undefined && handle.kind === 'host-attempt') {
    throw codedInputError('INPUT_ENTRY_SIGNAL', 'SIGNAL_ENTRY: this Host attempt declared no stop signal')
  }
  const isStalePeer = handle.mode === 'peer-stale-question' || handle.mode === 'peer-stale-approval'
  if (handle.kind === 'qualification-client' && handle.mode !== 'attach' && !isStalePeer) {
    throw codedInputError('INPUT_ENTRY_SIGNAL',
      `SIGNAL_ENTRY: qualification Client mode ${String(handle.mode)} has a declared non-signal terminal`)
  }
  if (isStalePeer && signal !== 'SIGTERM') {
    throw codedInputError('INPUT_ENTRY_SIGNAL', 'SIGNAL_ENTRY: a stale-result Peer admits only SIGTERM')
  }
  if (handle.kind === 'bootstrap-cli' || handle.kind === 'identity-witness') {
    throw codedInputError('INPUT_ENTRY_SIGNAL', `SIGNAL_ENTRY: ${entryKindLabel(handle)} is not a signal target`)
  }
  if (handle.signalIntent !== undefined && handle.signalIntent !== signal) {
    throw new Error(`SIGNAL_ENTRY: the entry already declared ${String(handle.signalIntent)}`)
  }
  assertKernelGroupSignalOwnership(processKernelReaders(), handle.child.pid, handle.birth, `SIGNAL_ENTRY ${signal}`)
  handle.signalIntent = signal
  try {
    process.kill(-handle.child.pid, signal)
  } catch (error) {
    if (error?.code !== 'ESRCH') {
      throw new Error(`SIGNAL_ENTRY: the owned entry group ${String(handle.child.pid)} could not be signalled (${String(error?.code ?? 'unknown')})`)
    }
  }
  appendNote('entry-signalled', {
    entryId: handle.entryId,
    kind: handle.kind,
    mode: handle.mode ?? null,
    pid: handle.child.pid,
    birth: handle.birth,
    signal,
  })
  writeReceipt({})
  return { entryId: handle.entryId, signal, pid: handle.child.pid, birth: handle.birth }
}

async function validateHostAttemptTerminal(handle, exit) {
  const label = `FINISH_ENTRY ${handle.label ?? handle.entryId}`
  const ready = (handle.records ?? []).find(record => record?.m4a0 === 'ready')
  const failure = (handle.records ?? []).find(record => record?.m4a0 === 'failure')
  const conflict = (handle.records ?? []).find(record => record?.m4a0 === 'host-seat-conflict')
  const cleanupCompleted = (handle.records ?? []).filter(record => record?.m4a0 === 'cleanup' && record.status === 'completed')
  const cleanupFailures = (handle.records ?? []).filter(record => record?.m4a0 === 'cleanup-failure')
  const stopRequests = (handle.records ?? []).filter(record => record?.m4a0 === 'stop-requested')
  const repeatIgnored = (handle.records ?? []).filter(record => record?.m4a0 === 'stop-repeat-ignored')
  const mode = handle.mode
  const expect = (condition, message) => {
    if (!condition) throw new Error(`${label}: ${message}; exit=${JSON.stringify(exit)}`)
  }
  if (mode === undefined) {
    if (handle.signalIntent === 'SIGKILL') {
      expect(exit.code === null && exit.signal === 'SIGKILL', 'the exact owned Host group was not killed by SIGKILL')
      return { outcome: 'signal', signal: 'SIGKILL', readyEmitted: ready !== undefined }
    }
    if (handle.signalIntent === 'SIGTERM') {
      expect(exit.code === 0 && exit.signal === null, 'a SIGTERM Host must exit 0 with no signal')
      expect(failure === undefined, 'a SIGTERM Host reported a failure record')
      return { outcome: 'signal', signal: 'SIGTERM', readyEmitted: ready !== undefined }
    }
    expect(exit.code === 0 && exit.signal === null, 'the normal Host did not exit 0 with no signal')
    return { outcome: 'normal-exit', readyEmitted: ready !== undefined }
  }
  if (mode === 'seat-race' || mode === 'seat-conflict') {
    if (handle.readyRecord !== undefined || ready !== undefined) {
      throw new Error(`${label}: a seat contender reached Ready; it must be accepted through ACCEPT_HOST_WINNER`)
    }
    expect(exit.code === 0 && exit.signal === null, 'a seat conflict must exit 0 with no signal')
    expect(conflict !== undefined && conflict.error === 'HOST_ALREADY_OWNED', 'the seat-conflict record is missing or names another refusal')
    expect(failure === undefined, 'a seat conflict must not report a failure record')
    return { outcome: 'seat-conflict', conflictError: conflict.error, readyEmitted: false }
  }
  if (mode === 'scratch-removal-failure') {
    expect(ready !== undefined, 'the faulted attempt never reached Ready, so its shutdown cleanup is not the declared contract')
    expect(exit.code === 1 && exit.signal === null, 'a failed scratch cleanup must exit 1 with no signal')
    const scratchFailure = cleanupFailures.find(record => record.step === 'scratch-remove')
    expect(scratchFailure !== undefined, 'no cleanup-failure record names the scratch-remove step')
    expect(cleanupCompleted.length === 0, 'a failed scratch cleanup must not claim a completed cleanup')
    expect(ready.services?.piTuiHostReady === true, 'the ready attempt did not own the private Host Runtime service')
    return {
      outcome: 'cleanup-failure',
      step: scratchFailure.step,
      cleanupFailureCount: cleanupFailures.length,
      readyEmitted: true,
    }
  }
  if (mode === 'stop-during-publication') {
    const expectedCode = handle.signalIntent === 'SIGINT' ? 130 : 0
    expect(exit.code === expectedCode && exit.signal === null,
      `a ${String(handle.signalIntent)} stop must exit ${String(expectedCode)} with no signal`)
    expect(ready === undefined, 'a stopped qualification Host must never emit Ready')
    expect(failure === undefined, 'a stop-requested Host must not report a failure record')
    expect(stopRequests.length === 1, 'exactly one stop-requested record is required')
    expect(cleanupCompleted.length === 1, 'exactly one completed cleanup record is required')
    expect(repeatIgnored.length === 2, 'the repeated publication/shutdown signals were not both admitted and ignored')
    const phases = repeatIgnored.map(record => record.phase).sort()
    expect(phases[0] === 'publication' && phases[1] === 'shutdown', `the repeated signals did not cover both windows: ${JSON.stringify(phases)}`)
    return {
      outcome: 'signal-stop',
      signal: handle.signalIntent,
      stopRequested: stopRequests.length,
      repeatIgnored: repeatIgnored.length,
      readyEmitted: false,
    }
  }
  if (mode === 'early-exit') {
    expect(exit.code === 1 && exit.signal === null, 'the forced early exit must exit 1 with no signal')
    expect(ready === undefined, 'the forced early exit emitted Ready')
    expect(failure === undefined, 'the synchronous forced exit must not be rewritten as a reported failure')
    return { outcome: 'early-exit', readyEmitted: false }
  }
  if (mode === 'acp-bound') {
    // A pre-Ready SIGTERM stop must prove no publication and one real cleanup;
    // the only accepted bound→ready attempt is normally stopped by STOP_HOST.
    if (handle.acceptedHost === true) {
      expect(exit.code === 0 && exit.signal === null, 'the accepted acp-bound Host did not stop normally')
      return { outcome: 'normal-exit', readyEmitted: ready !== undefined }
    }
    expect(exit.code === 0 && exit.signal === null, 'the pre-Ready acp-bound stop must exit 0 with no signal')
    expect(ready === undefined, 'a pre-Ready acp-bound stop must never emit Ready')
    expect(failure === undefined, 'a pre-Ready acp-bound stop reported a failure record')
    expect(stopRequests.length === 1, 'exactly one stop-requested record is required')
    expect(cleanupCompleted.length === 1, 'exactly one completed cleanup record is required')
    expect(cleanupFailures.length === 0, 'the pre-Ready acp-bound stop reported a cleanup failure')
    return { outcome: 'signal-stop', signal: 'SIGTERM', readyEmitted: false }
  }
  // Every remaining attempt mode is a declared startup refusal.
  expect(exit.code === 1 && exit.signal === null, 'a refused Host startup must exit 1 with no signal')
  expect(ready === undefined, 'a refused Host startup emitted Ready')
  expect(failure !== undefined, 'a refused Host startup reported no official failure record')
  expect(failure.services?.piTuiHostReady !== true, 'a refused Host startup published piTuiHostReady')
  const errorText = String(failure.error ?? '')
  if (mode === 'host-runtime-disabled') {
    expect(/expected exactly one active piTuiHostRuntimeConfig owner row, found 0/u.test(errorText), 'the real product failure did not match its declared startup class')
  } else if (mode === 'tui-row-enabled') {
    expect(/forbidden TUI\/Client-UI rows are (?:active|not disabled): tui-app/u.test(errorText), 'the real product failure did not match its declared startup class')
  } else if (mode === 'connection-disabled') {
    expect(/connection owner row, found 0/u.test(errorText), 'the real product failure did not match its declared startup class')
  } else if (mode === 'session-controller-disabled') {
    expect(/sessionController owner row, found 0/u.test(errorText), 'the real product failure did not match its declared startup class')
  } else if (mode === 'workspace-controller-disabled') {
    expect(/expected exactly one active workspaceController owner row, found 0/u.test(errorText), 'the real product failure did not match its declared startup class')
    expect(failure.services?.workspaceController !== true, 'the refused Host reported a live workspaceController service')
  } else if (mode === 'deepseek-account-disabled') {
    expect(/expected exactly one active deepseekAccount owner row, found 0/u.test(errorText), 'the real product failure did not match its declared startup class')
    expect(failure.services?.deepseekAccount !== true, 'the refused Host reported a live deepseekAccount service')
  } else if (mode === 'host-runtime-absent') {
    expect(failure.phase === 'after-boot', `expected an after-boot failure, got ${String(failure.phase)}`)
    expect(
      /host-runtime-owner\.mjs/u.test(errorText) && /ERR_MODULE_NOT_FOUND|Cannot find module|ENOENT/u.test(errorText),
      `the real product failure did not match missing host-runtime-owner.mjs: ${errorText}`,
    )
    expect(cleanupCompleted.length === 1, 'the missing root runtime owner artifact did not produce one completed cleanup')
    expect(cleanupFailures.length === 0, 'the missing root runtime owner artifact reported an unexpected cleanup failure')
  } else if (mode === 'host-bootstrap-absent') {
    expect(failure.phase === 'after-boot', `expected an after-boot failure, got ${String(failure.phase)}`)
    expect(cleanupCompleted.length === 1, 'the missing bootstrap chunk did not produce one completed cleanup')
    expect(cleanupFailures.length === 0, 'the missing bootstrap chunk reported an unexpected cleanup failure')
  } else {
    throw new Error(`${label}: no terminal contract is implemented for mode ${String(mode)}`)
  }
  return {
    outcome: 'startup-refusal',
    mode,
    errorClass: 'declared-startup-refusal',
    code: failure.code ?? null,
    phase: failure.phase ?? null,
    cleanupCompleted: cleanupCompleted.length,
    stderrMarkers: entryStderrMarkers(handle),
  }
}

const QUALIFICATION_SUCCESS_MODES = new Set([
  'attach',
  'refresh-unresponsive-once',
  'client-bootstrap-drift',
  'discover-after-host-death',
  'peer-stale-question',
  'peer-stale-approval',
  'peer-preferences',
  'peer-acp',
])

async function validateQualificationClientTerminal(handle, exit) {
  const label = `FINISH_ENTRY ${handle.label}`
  const ready = (handle.records ?? []).find(record => record?.m4a0 === 'ready')
  const failure = (handle.records ?? []).find(record => record?.m4a0 === 'failure')
  const cleanupCompleted = (handle.records ?? []).filter(record => record?.m4a0 === 'cleanup' && record.status === 'completed')
  const cleanupFailures = (handle.records ?? []).filter(record => record?.m4a0 === 'cleanup-failure')
  const expect = (condition, message) => {
    if (!condition) throw new Error(`${label}: ${message}; exit=${JSON.stringify(exit)}`)
  }
  const signalIntent = handle.signalIntent
  if (signalIntent === 'SIGKILL') {
    expect(exit.code === null && exit.signal === 'SIGKILL', 'the exact owned Client group was not killed by SIGKILL')
    return { outcome: 'signal', signal: 'SIGKILL', readyEmitted: ready !== undefined }
  }
  if (signalIntent === 'SIGTERM') {
    expect(exit.code === 0 && exit.signal === null, 'a SIGTERM qualification Client must exit 0 with no signal')
    expect(failure === undefined, 'a SIGTERM qualification Client reported a failure record')
    return { outcome: 'signal', signal: 'SIGTERM', readyEmitted: ready !== undefined }
  }
  const mode = handle.mode
  if (mode === CROSS_HOME_MODE) {
    const failures = (handle.records ?? []).filter(record => record?.m4a0 === 'failure')
    expect(exit.code === 1 && exit.signal === null, 'the cross-home discovery refusal must exit 1 with no signal')
    expect(ready === undefined, 'the cross-home discovery refusal emitted Ready')
    expect(failures.length === 1, `the cross-home discovery refusal reported ${String(failures.length)} official failure records`)
    expect(failures[0].code === 'HOST_START_TIMEOUT',
      `the cross-home discovery refusal reported code=${String(failures[0].code ?? 'none')} phase=${String(failures[0].phase ?? 'none')}`)
    expect(cleanupCompleted.length === 1, 'the cross-home discovery refusal reported no completed cleanup')
    expect(cleanupFailures.length === 0, 'the cross-home discovery refusal reported a cleanup failure')
    const facts = handle.crossHome?.facts
    if (facts === undefined) throw new Error(`${label}: the cross-home reservation has no settlement facts`)
    expect(facts.terminal === 'seat-conflict' && facts.conflict !== null,
      'the normal cross-home refusal did not produce the real alias Host seat conflict')
    return {
      outcome: 'startup-refusal',
      mode,
      code: failures[0].code,
      crossHome: facts,
      readyEmitted: false,
      cleanupCompleted: cleanupCompleted.length,
    }
  }
  if (mode === 'seat-race') {
    if (failure !== undefined) {
      expect(exit.code === 1 && exit.signal === null, 'the qualification seat loser must exit 1 with no signal')
      expect(failure.code === 'CLIENT_ALREADY_ACTIVE',
        `the qualification seat loser reported code=${String(failure.code ?? 'none')} phase=${String(failure.phase ?? 'none')}`)
      return { outcome: 'startup-refusal', mode, code: failure.code, readyEmitted: false }
    }
    expect(ready !== undefined, 'the qualification seat winner never reached Ready')
    expect(exit.code === 0 && exit.signal === null, 'the qualification seat winner did not exit 0 with no signal')
    return { outcome: 'normal-exit', readyEmitted: true, generationId: ready.generationId ?? null }
  }
  if (QUALIFICATION_SUCCESS_MODES.has(mode)) {
    const stoppedHost = mode === 'peer-acp'
      ? hosts.find(candidate => candidate.hostId === handle.expectedHostId)
      : undefined
    const hostTerminalOk = stoppedHost?.finished === true
      && stoppedHost.terminal?.exit?.code === 0 && stoppedHost.terminal?.exit?.signal === null
    const launchAbsent = mode === 'peer-acp' && processScope !== undefined
      && !acpPathFacts(join(processScope.dir, 'launch.json')).present
    const exactStoppedPeer = mode === 'peer-acp'
      && stoppedHost !== undefined
      && stoppedHost.signalIntent === 'SIGTERM'
      && hostTerminalOk
      && ready !== undefined && ready.phase === 'peer-ready'
      && ready.hostPid === stoppedHost.child.pid
      && ready.hostInstanceId === stoppedHost.ready?.localHost?.instanceId
      && failure?.code === 'LOCAL_FILE_UNSAFE'
      && failure?.phase === 'after-context'
      && typeof failure?.error === 'string'
      && failure.error.includes('instance.json has no matching launch.json')
      && launchAbsent
    if (exactStoppedPeer && exit.code === 1 && exit.signal === null
      && cleanupCompleted.length === 1 && cleanupFailures.length === 0) {
      // Only the exact stopped generation may consume its actual recorded fatal
      // failure and completed cleanup; normal Peer success remains strict exit0.
      return { outcome: 'failure-after-ready', readyEmitted: true, code: failure.code }
    }
    expect(exit.code === 0 && exit.signal === null, 'the live qualification Client did not exit 0 with no signal')
    expect(failure === undefined, 'the live qualification Client reported a failure record')
    if (mode === 'client-bootstrap-drift' || mode === 'refresh-unresponsive-once'
      || mode === 'attach' || mode === 'discover-after-host-death'
      || PROCESS_PEER_MODES.has(mode)) {
      expect(ready !== undefined, 'the successful qualification Client never reached Ready')
    }
    if (PROCESS_PEER_MODES.has(mode)) {
      expect(ready.phase === 'peer-ready' && ready.mode === 'peer', 'the Peer did not reach real peer-ready')
    }
    return { outcome: 'normal-exit', readyEmitted: ready !== undefined, generationId: ready?.generationId ?? null }
  }
  if (mode === 'identity-changed') {
    expect(ready !== undefined, 'the identity-changed Client never reached its first Ready')
    expect(exit.code === 1 && exit.signal === null, 'a fatal identity change must exit 1 with no signal')
    expect(failure !== undefined && failure.code === 'HOST_IDENTITY_MISMATCH',
      `the identity change was not classified as HOST_IDENTITY_MISMATCH (code=${String(failure?.code ?? 'none')}, phase=${String(failure?.phase ?? 'none')})`)
    expect(cleanupCompleted.length === 1, 'the fatal identity change did not report one completed cleanup')
    expect(cleanupFailures.length === 0, 'the fatal identity change reported an unexpected cleanup failure')
    return { outcome: 'startup-refusal', code: failure.code, readyEmitted: true, cleanupCompleted: 1 }
  }
  if (mode === 'bootstrap-failure') {
    expect(exit.code === 1 && exit.signal === null, 'the after-context bootstrap failure must exit 1 with no signal')
    expect(failure !== undefined && failure.phase === 'after-context',
      `the client-bootstrap failure was not an after-context failure (phase=${String(failure?.phase)})`)
    expect(cleanupCompleted.length === 1, 'the after-context failure did not report one completed cleanup')
    expect(cleanupFailures.length === 0, 'the after-context failure reported an unexpected cleanup failure')
    expect(failure.activeWrappers === 0 && failure.liveSockets === 0,
      `the after-context failure retained transport resources (activeWrappers=${String(failure.activeWrappers)}, liveSockets=${String(failure.liveSockets)})`)
    return { outcome: 'startup-refusal', code: failure.code ?? null, phase: failure.phase, readyEmitted: false }
  }
  // Every remaining mode is a declared official Client refusal.
  expect(ready === undefined, 'a refused qualification Client emitted Ready')
  expect(exit.code === 1 && exit.signal === null, 'a refused qualification Client must exit 1 with no signal')
  expect(failure !== undefined, 'a refused qualification Client reported no official failure record')
  let expectedCode
  if (mode === 'omit-cookie') expectedCode = 'HOST_UNRESPONSIVE'
  else if (mode === 'startup-fatal') expectedCode = 'HOST_IDENTITY_MISMATCH'
  else if (mode === 'discover-with-pre-profile-failure') expectedCode = 'HOST_START_TIMEOUT'
  else if (mode === 'discovery-refusal') expectedCode = DISCOVERY_REFUSALS.get(handle.refusal)
  else throw new Error(`${label}: no terminal contract is implemented for mode ${String(mode)}`)
  expect(failure.code === expectedCode,
    `expected ${String(expectedCode)} but the Client reported code=${String(failure.code ?? 'none')} phase=${String(failure.phase ?? 'none')}`)
  return {
    outcome: 'startup-refusal',
    mode,
    refusal: handle.refusal ?? null,
    code: failure.code,
    phase: failure.phase ?? null,
    cleanupCompleted: cleanupCompleted.length,
    cleanupFailureCount: cleanupFailures.length,
    readyEmitted: false,
  }
}

async function finishHostAttempt(handle) {
  if (handle.signalIntent !== undefined) return await waitForEntryClose(handle, 'FINISH_ENTRY')
  if (handle.mode === 'scratch-removal-failure') {
    // The faulted Host is expected to become Ready and then fail its own
    // shutdown cleanup; drive the official shutdown only after the real Ready
    // record exists.
    await waitForEntryRecord(handle, { m4a0: 'ready' }, 'FINISH_ENTRY scratch-removal-ready', 180_000)
    handle.child.stdin.write(`${JSON.stringify({ op: 'shutdown' })}\n`)
  } else if (handle.mode === 'seat-race' && handle.readyRecord !== undefined) {
    throw new Error('FINISH_ENTRY: a seat winner must be accepted through ACCEPT_HOST_WINNER')
  }
  return await waitForEntryClose(handle, 'FINISH_ENTRY')
}

async function finishQualificationClient(handle) {
  if (handle.signalIntent !== undefined) return await waitForEntryClose(handle, 'FINISH_ENTRY')
  if (handle.mode === 'identity-changed') return await waitForEntryClose(handle, 'FINISH_ENTRY')
  const ready = (handle.records ?? []).some(record => record?.m4a0 === 'ready')
  if (ready && !handle.exited && handle.child.exitCode === null && handle.child.signalCode === null) {
    // The one-shot qualification Client owns the official stdin shutdown op.
    handle.child.stdin.write(`${JSON.stringify({ op: 'shutdown' })}\n`)
  }
  return await waitForEntryClose(handle, 'FINISH_ENTRY')
}

async function handleFinishEntry(message) {
  requireProcessScene('FINISH_ENTRY')
  assertLifecycleOpen('FINISH_ENTRY')
  const handle = findEntryById(message.entryId, 'FINISH_ENTRY')
  if (handle.finished) {
    return handle.terminal ?? { entryId: handle.entryId, outcome: 'already-finished' }
  }
  let exit
  const isHostEntry = hosts.includes(handle)
  if (isHostEntry && handle.kind === undefined && handle.crashSignal !== undefined) {
    if (handle.signalIntent !== handle.crashSignal) {
      throw new Error(`FINISH_ENTRY: the Host did not receive its declared ${String(handle.crashSignal)} crash signal`)
    }
    exit = await finishHostAttempt(handle)
    await assertHostGroupGone(handle, `FINISH_ENTRY ${handle.label ?? handle.hostId}`)
    if (exit.code !== null || exit.signal !== handle.crashSignal) {
      throw new Error(`FINISH_ENTRY: the declared Host crash was not ${JSON.stringify({
        code: null,
        signal: handle.crashSignal,
      })}; actual=${JSON.stringify(exit)}`)
    }
    if (handle.ready === undefined) throw new Error('FINISH_ENTRY: a crashed Host never reached Ready')
    if (activeHost === handle) activeHost = undefined
    const liveOthers = hosts.some(other => other !== handle && !other.exited)
    if (!liveOthers) await assertSceneHostSeatFree(`FINISH_ENTRY ${handle.hostId}`)
    handle.finished = true
    handle.terminal = {
      outcome: 'business-crash',
      signal: handle.crashSignal,
      readyEmitted: true,
      hostPid: handle.child.pid,
      hostBirth: handle.birth ?? null,
      entryId: handle.hostId,
      kind: 'host',
      mode: null,
      exit: { code: exit.code, signal: exit.signal },
      records: entryRecordsOf(handle).records,
      stderrMarkers: entryStderrMarkers(handle),
    }
    syncHostReceipt({ phase: 'ENTRY_FINISHED' })
    return handle.terminal
  }
  if (isHostEntry) exit = await finishHostAttempt(handle)
  else if (handle.kind === 'qualification-client') exit = await finishQualificationClient(handle)
  else throw new Error(`FINISH_ENTRY: ${entryKindLabel(handle)} does not use finishEntry`)
  await assertHostGroupGone(handle, `FINISH_ENTRY ${handle.label ?? handle.hostId ?? handle.entryId}`)
  if (handle.kind === 'qualification-client' && handle.crossHome !== undefined) {
    await settleCrossHomeReservation(handle, `FINISH_ENTRY ${handle.label}`)
  }
  const terminal = isHostEntry
    ? await validateHostAttemptTerminal(handle, exit)
    : await validateQualificationClientTerminal(handle, exit)
  if (handle === activeHost) activeHost = undefined
  if (isHostEntry && handle.readyRecord !== undefined && terminal.outcome === 'startup-refusal') {
    throw new Error('FINISH_ENTRY: a ready attempt cannot be accepted as a refusal')
  }
  if (handle.kind === 'qualification-client') {
    const liveOthers = qualificationClients.some(other => other !== handle && !other.exited)
    if (!liveOthers) await assertClientSeatFree(scene.installation, processScope.scopeId, 'FINISH_ENTRY')
  } else {
    const liveOthers = hosts.some(other => other !== handle && !other.exited)
    if (!liveOthers) await assertSceneHostSeatFree('FINISH_ENTRY')
  }
  handle.finished = true
  handle.terminal = {
    ...terminal,
    entryId: handle.entryId,
    kind: handle.kind,
    mode: handle.mode ?? null,
    exit: { code: exit.code, signal: exit.signal },
    records: entryRecordsOf(handle).records,
    stderrMarkers: entryStderrMarkers(handle),
  }
  if (handle.kind === 'qualification-client') syncQualificationClientReceipt({ phase: 'ENTRY_FINISHED' })
  else syncHostReceipt({ phase: 'ENTRY_FINISHED' })
  return handle.terminal
}

async function handleAcceptHostWinner(message) {
  requireProcessScene('ACCEPT_HOST_WINNER')
  assertLifecycleOpen('ACCEPT_HOST_WINNER')
  const handle = findHostAttemptById(message.entryId, 'ACCEPT_HOST_WINNER')
  if (handle.mode !== 'seat-race' && handle.mode !== 'acp-bound') {
    throw new Error('ACCEPT_HOST_WINNER: only a seat-race or acp-bound contender can be accepted')
  }
  if (activeHost !== undefined) throw new Error('ACCEPT_HOST_WINNER: a Host is already active')
  handle.readyRecord = handle.readyRecord ?? (handle.records ?? []).find(record => record?.m4a0 === 'ready')
  if (handle.readyRecord === undefined) throw new Error('ACCEPT_HOST_WINNER: the contender has no ready record')
  if (handle.exited) throw new Error('ACCEPT_HOST_WINNER: the contender is not live')
  const localHost = handle.readyRecord.localHost
  if (localHost === undefined || localHost === null) throw new Error('ACCEPT_HOST_WINNER: the ready record carries no Host identity')
  if (localHost.buildId !== handle.buildId) {
    throw new Error(`ACCEPT_HOST_WINNER: the ready build ${String(localHost.buildId)} is not the installed ${String(handle.buildId)}`)
  }
  if (localHost.scopeId !== handle.expectedScopeId) {
    throw new Error('ACCEPT_HOST_WINNER: the ready Host published another scope')
  }
  assertHostIdentityMatchesKernel(localHost, handle.child.pid, 'ACCEPT_HOST_WINNER')
  if (!pidAlive(handle.child.pid) || !processGroupAlive(hostPgid(handle))) {
    throw new Error('ACCEPT_HOST_WINNER: the ready contender is not alive')
  }
  const liveOthers = hosts.filter(candidate => candidate !== handle && !candidate.exited)
  if (liveOthers.length > 0) {
    throw new Error('ACCEPT_HOST_WINNER: a non-winner contender is still live')
  }
  if (handle.mode === 'seat-race') {
    const winners = hosts.filter(candidate => candidate.readyRecord !== undefined)
    if (winners.length !== 1 || winners[0] !== handle) {
      throw new Error(`ACCEPT_HOST_WINNER: ${String(winners.length)} contenders reached Ready; exactly one is required`)
    }
    for (const candidate of hosts) {
      if (candidate === handle) continue
      if (candidate.finished !== true) {
        throw new Error(`ACCEPT_HOST_WINNER: contender ${String(candidate.entryId)} has not finished its declared conflict terminal`)
      }
      if (candidate.terminal?.outcome !== 'seat-conflict') {
        throw new Error(`ACCEPT_HOST_WINNER: contender ${String(candidate.entryId)} did not report a seat conflict`)
      }
    }
  } else {
    // The bound attempt is the ONLY live attempt of this generation; earlier
    // generations must already have reached their real terminal. A normal Host
    // generation is stopped through STOP_HOST (not FINISH_ENTRY), so its proof
    // is the clean real exit, while a mode-bearing attempt must be finished.
    for (const candidate of hosts) {
      if (candidate === handle) continue
      if (candidate.mode !== undefined) {
        if (candidate.finished !== true && candidate.acceptedHost !== true) {
          throw new Error(`ACCEPT_HOST_WINNER: previous Host attempt ${String(candidate.entryId)} has not finished`)
        }
      } else if (!candidate.exited || candidate.exitResult?.code !== 0 || candidate.exitResult?.signal !== null) {
        throw new Error(`ACCEPT_HOST_WINNER: previous Host generation ${String(candidate.hostId)} did not stop cleanly`)
      }
    }
  }
  handle.ready = handle.readyRecord
  handle.businessPid = handle.readyRecord.localHost.hostPid ?? null
  handle.acceptedHost = true
  activeHost = handle

  syncHostReceipt({ phase: 'HOST_READY' })
  return {
    hostId: handle.hostId,
    entryId: handle.entryId,
    generation: handle.generation,
    ready: handle.readyRecord,
    workRoot: handle.workRoot,
    source: 'profile',
    buildId: handle.buildId,
    scopeId: handle.expectedScopeId,
    pgid: hostPgid(handle),
    entryRealpath: handle.entryRealpath,
  }
}

async function handleEntryRecords(message) {
  requireProcessScene('ENTRY_RECORDS')
  const handle = findEntryById(message.entryId, 'ENTRY_RECORDS')
  const facts = entryRecordsOf(handle)
  // Re-reading a closed entry is the complete ledger fact; a live entry's
  // records are only a current snapshot and this operation never waits.
  return facts
}

async function handleWaitEntryRecord(message) {
  requireProcessScene('WAIT_ENTRY_RECORD')
  const handle = findEntryById(message.entryId, 'WAIT_ENTRY_RECORD')
  const timeoutMs = message.timeoutMs ?? 180_000
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) {
    throw codedInputError('INPUT_WAIT_BOUND', 'WAIT_ENTRY_RECORD timeoutMs must be 1..600000')
  }
  const record = await waitForEntryRecord(handle, message.match, `WAIT_ENTRY_RECORD ${handle.label ?? handle.entryId}`, timeoutMs)
  syncHostReceipt()
  syncQualificationClientReceipt()
  return record
}

const BOOTSTRAP_CLI_MODES = new Set(['inherited-host-role', 'direct-help', 'daemon-launcher-missing'])
const IDENTITY_WITNESS_KINDS = new Set(['live-non-host', 'linux-zombie'])

/** Mutation admission: no live Client/helper/fallback may consume the target. */
async function assertNoLiveMutationConsumers({ allowStableHost, label }) {
  const stableHost = allowStableHost ? activeHost : undefined
  if (!allowStableHost && activeHost !== undefined) {
    throw new Error(`${label}: a live Host still consumes the installed copy`)
  }
  for (const handle of hosts) {
    if (handle === stableHost) continue
    if (!handle.exited) throw new Error(`${label}: a Host attempt is still live`)
    await assertHostGroupGone(handle, label)
  }
  for (const handle of qualificationClients) {
    if (!handle.exited || handle.finished !== true) {
      throw new Error(`${label}: a qualification Client is not terminal`)
    }
    await assertHostGroupGone(handle, label)
  }
  for (const handle of qualificationHelpers) {
    if (!handle.exited || handle.finished !== true) {
      throw new Error(`${label}: a qualification helper is not terminal`)
    }
    await assertHostGroupGone(handle, label)
  }
  if (processClients.some(client => !client.closed)) {
    throw new Error(`${label}: a process Client is still live`)
  }
  if (processClients.length > 0) await auditProcessClientLedger(label)
  if (fallbackHosts.some(record => record.reclaimed !== true)) {
    throw new Error(`${label}: a discovered Host fallback is still live`)
  }
  // Refuse before returning permission to perform the synchronous side effect.
  assertLifecycleOpen(label)
}

function installedChunk(prefix) {
  const packageRoot = realpathSync(scene.installation.profilePackage)
  const file = readdirSync(join(packageRoot, 'dist')).find(name => name.startsWith(prefix) && name.endsWith('.mjs'))
  if (file === undefined) throw new Error(`the installed package has no ${prefix} chunk`)
  return join(packageRoot, 'dist', file)
}

function registerHelperHandle({ entryId, kind, label, child, dir, extra = {}, projected = false }) {
  const records = []
  const stderr = { text: '' }
  // A credential-bearing projected invocation has exactly one reader: the
  // caller's temporary buffers that feed the safe projector. Its bytes never
  // enter the helper records or the retained diagnostic text.
  if (!projected && child.stdout !== null) {
    createInterface({ input: child.stdout }).on('line', line => {
      const trimmed = line.trim()
      if (trimmed === '') return
      try {
        records.push(JSON.parse(trimmed))
      } catch {
        stderr.text += `${trimmed}\n`
      }
    })
  }
  if (!projected && child.stderr !== null) {
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => {
      if (stderr.text.length < 64_000) stderr.text += chunk
    })
  }
  let settleClose
  const closePromise = new Promise(resolve => { settleClose = resolve })
  const handle = {
    entryId,
    kind,
    label,
    child,
    records,
    get stderrText() { return stderr.text },
    get outputText() { return handle.rawOutput ?? '' },
    dir,
    startedAt: now(),
    starttime: readHostStarttime(child.pid),
    birth: captureEntryBirth(child, label),
    pgid: child.pid ?? null,
    closePromise,
    exited: false,
    exitResult: undefined,
    closedAt: undefined,
    finished: false,
    terminal: undefined,
    ...extra,
  }
  qualificationHelpers.push(handle)
  child.once('error', error => {
    handle.spawnError = error
    writeReceipt({ phase: 'ENTRY_SPAWN_ERROR', errorName: boundedError(error), entryId })
  })
  child.once('close', (code, signalValue) => {
    handle.exited = true
    handle.exitResult = { code, signal: signalValue }
    handle.closedAt = now()
    settleClose({ code, signal: signalValue })
    syncQualificationHelpersReceipt()
  })
  syncQualificationHelpersReceipt()
  return handle
}

/**
 * Spawn one installed CLI as the shared tracked-helper process. The caller can
 * observe the helper's real child while it is alive and only then await its
 * close: `exit` is the helper's own real settlement, never a guessed state.
 */
function spawnTrackedOnce(invocation, args, cwd, env, label, timeoutMs, options = {}) {
  const child = spawn(invocation[0], [...invocation.slice(1), ...args], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
  const entryId = `installed-cli-${String(++qualificationHelperSequence)}-${String(child.pid)}-${String(Date.now())}`
  const projected = options.projectStdout !== undefined || options.captureStreams === true
  const handle = registerHelperHandle({
    entryId,
    kind: options.kind ?? 'bootstrap-cli',
    label,
    child,
    dir: cwd,
    projected,
  })
  const output = { stdout: '', stderr: '', truncated: false }
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    if (projected) {
      if (output.stdout.length + chunk.length > 64_000) { output.truncated = true; return }
      output.stdout += chunk
      return
    }
    if (output.stdout.length < 64_000) output.stdout += chunk
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => {
    if (projected) {
      if (output.stderr.length + chunk.length > 64_000) { output.truncated = true; return }
      output.stderr += chunk
      return
    }
    if (output.stderr.length < 64_000) output.stderr += chunk
  })
  return { handle, output, exit: waitForEntryClose(handle, label, timeoutMs) }
}

/** Finish one spawned tracked helper exactly like the historical one-shot path. */
async function finishTrackedOnce(handle, output, exit, label, options = {}) {
  const projected = options.projectStdout !== undefined || options.captureStreams === true
  // A credential-bearing caller projects both streams BEFORE the merged
  // rawOutput/outputText exists; unrelated callers keep the raw behavior.
  let safeStdout = output.stdout
  let projectionFailure
  if (projected) handle.outputTruncated = output.truncated
  if (options.projectStdout !== undefined) {
    try {
      const projection = await options.projectStdout(output.stdout, exit,
        { stderr: output.stderr, truncated: output.truncated })
      if (projection === null || typeof projection !== 'object' || typeof projection.stdout !== 'string') {
        throw new Error(`${label}: the stdout projector returned no safe projection`)
      }
      safeStdout = projection.stdout
      handle.cliProjection = projection
    } catch (error) {
      projectionFailure = error
    }
  }
  // A credential-bearing projection never lets the raw stderr into rawOutput.
  const stderrForHandle = options.projectStdout !== undefined && projectionFailure === undefined
    ? String(handle.cliProjection?.stderrSummary ?? '')
    : output.stderr
  handle.rawOutput = projectionFailure === undefined ? `${safeStdout}\n${stderrForHandle}` : '<projection-failed>'
  await assertHostGroupGone(handle, label)
  handle.finished = true
  handle.terminal = {
    outcome: 'cli',
    exit: { code: exit.code, signal: exit.signal },
    markers: entryStderrMarkers(handle),
    stdoutBytes: projectionFailure === undefined ? safeStdout.length : 0,
    stderrBytes: projectionFailure === undefined ? stderrForHandle.length : 0,
  }
  syncQualificationHelpersReceipt()
  if (projectionFailure !== undefined) throw projectionFailure
  return handle
}

async function runTrackedOnce(invocation, args, cwd, env, label, timeoutMs, options = {}) {
  const sponsored = spawnTrackedOnce(invocation, args, cwd, env, label, timeoutMs, options)
  const exit = await sponsored.exit
  return await finishTrackedOnce(sponsored.handle, sponsored.output, exit, label, options)
}

function assertNoBootstrapCliPatch(label) {
  if (processBootstrapCliPatch !== undefined) {
    throw codedInputError('INPUT_INSTALLATION_MUTATED', `${label}: an inherited profile patch is still unresolved`)
  }
}

/**
 * The ONE private profile-patch transaction used by the bootstrap-CLI
 * negative controls. Restore happens only after the spawned helper's real
 * close + group audit; otherwise the obligation stays for joined compensation.
 */
async function withBootstrapCliPatch(patchBytes, label, body) {
  const installation = scene.installation
  const profilePatchPath = join(installation.profileDir, 'cordis.patch.yml')
  const helpersBefore = qualificationHelpers.length
  let primaryError
  const previous = existsSync(profilePatchPath)
    ? { bytes: readFileSync(profilePatchPath), mode: statSync(profilePatchPath).mode & 0o777 }
    : undefined
  processBootstrapCliPatch = { path: profilePatchPath, previous }
  try {
    atomicReplaceFile(profilePatchPath, patchBytes, 0o600, label)
    return await body()
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    const spawned = qualificationHelpers.slice(helpersBefore)
      .filter(handle => handle.kind === 'bootstrap-cli' || handle.kind === 'independent-daemon-cli')
    const helper = spawned.at(-1)
    const mayRestore = helper === undefined || helper.finished === true
    if (mayRestore && processBootstrapCliPatch !== undefined) {
      const patch = processBootstrapCliPatch
      try {
        if (patch.previous === undefined) rmSync(patch.path, { force: true })
        else atomicReplaceFile(patch.path, patch.previous.bytes, patch.previous.mode, 'bootstrap CLI patch restore')
        processBootstrapCliPatch = undefined
      } catch (error) {
        if (primaryError !== undefined) {
          throw new AggregateError([primaryError, error], 'the bootstrap CLI failed and its private patch restore also failed')
        }
        throw error
      }
    } else if (!mayRestore) {
      appendNote('bootstrap-cli-patch-restore-deferred', { path: profilePatchPath })
    }
  }
}

async function handleRunBootstrapCli(message) {
  requireProcessScene('RUN_BOOTSTRAP_CLI')
  assertLifecycleOpen('RUN_BOOTSTRAP_CLI')
  const mode = message.mode
  if (!BOOTSTRAP_CLI_MODES.has(mode)) {
    throw codedInputError('INPUT_BOOTSTRAP_CLI_MODE', `RUN_BOOTSTRAP_CLI: unknown mode ${JSON.stringify(mode)}`)
  }
  if (processInstallationMutation !== undefined) {
    throw codedInputError('INPUT_INSTALLATION_MUTATED', 'RUN_BOOTSTRAP_CLI is not allowed under a mutated installation')
  }
  assertNoBootstrapCliPatch('RUN_BOOTSTRAP_CLI')
  const installation = scene.installation
  const profilePatchPath = join(installation.profileDir, 'cordis.patch.yml')
  let response
  if (mode === 'inherited-host-role') {
    if (independentDaemonSceneMode !== undefined) {
      throw codedInputError('INPUT_BOOTSTRAP_CLI_MODE', 'RUN_BOOTSTRAP_CLI inherited-host-role is not available in an independent daemon Scene')
    }
    await assertNoLiveMutationConsumers({ allowStableHost: false, label: 'RUN_BOOTSTRAP_CLI inherited-host-role' })
    response = await withBootstrapCliPatch(Buffer.from('- id: tui-app\n  disabled: true\n'), 'bootstrap CLI patch write', async () => {
      const env = { ...installation.env, DSH_PI_TUI_ROLE: 'host' }
      delete env.DSH_PI_TUI_HOST_ENTRY
      const handle = await runTrackedOnce(installation.dshInvocation, ['--profile', 'pi-tui'],
        installation.profileDir, env, 'installed regular CLI with an inherited Host role', 180_000)
      const markers = entryStderrMarkers(handle)
      if (handle.terminal.exit.code === 0) {
        throw new Error('RUN_BOOTSTRAP_CLI: an inherited DSH_PI_TUI_ROLE=host must not turn a missing TUI into success')
      }
      if (!markers.requiredTuiSurfaceMissing) {
        throw new Error('RUN_BOOTSTRAP_CLI: the real CLI never reported the missing required TUI surface')
      }
      return { mode, entryId: handle.entryId, exit: handle.terminal.exit, markers }
    })
  } else if (mode === 'daemon-launcher-missing') {
    if (independentDaemonSceneMode === undefined) {
      throw codedInputError('INPUT_BOOTSTRAP_CLI_MODE', 'RUN_BOOTSTRAP_CLI daemon-launcher-missing requires an independentDaemon Scene')
    }
    await assertNoLiveMutationConsumers({ allowStableHost: false, label: 'RUN_BOOTSTRAP_CLI daemon-launcher-missing' })
    const stock = (existsSync(profilePatchPath) ? readFileSync(profilePatchPath, 'utf8') : '[]')
      .split('\n')
      .filter(line => line.trim() !== '[]')
      .join('\n')
    const patch = Buffer.from(`${stock.replace(/\s*$/u, '')}\n- id: pi-tui-daemon-launcher\n  disabled: true\n`)
    response = await withBootstrapCliPatch(patch, 'daemon launcher missing patch write', async () => {
      const handle = await runTrackedOnce(installation.dshInvocation, ['--profile', 'pi-tui', 'daemon', 'status'],
        installation.profileDir, installation.env, 'installed daemon status without the launcher row', 120_000)
      const markers = entryStderrMarkers(handle)
      const text = handle.rawOutput ?? ''
      if (handle.terminal.exit.code === 0 || handle.terminal.exit.signal !== null) {
        throw new Error(`RUN_BOOTSTRAP_CLI: a profile without the daemon launcher row must fail status nonzero, saw ${JSON.stringify(handle.terminal.exit)}`)
      }
      if (!/daemon launcher row did not mount/u.test(text)) {
        throw new Error('RUN_BOOTSTRAP_CLI: the launcher-missing failure was not the stable control-not-mounted reason')
      }
      const hosts = livePublicHostPids()
      if (hosts.length > 0) {
        throw new Error(`RUN_BOOTSTRAP_CLI: a launcher-missing management entry started a Host: ${JSON.stringify(hosts)}`)
      }
      return {
        mode,
        entryId: handle.entryId,
        exit: handle.terminal.exit,
        markers: { ...markers, launcherRowMissing: true },
        scope: await independentDaemonScopeFacts(),
      }
    })
  } else {
    if (independentDaemonSceneMode !== undefined) {
      throw codedInputError('INPUT_BOOTSTRAP_CLI_MODE', `RUN_BOOTSTRAP_CLI ${mode} is not available in an independent daemon Scene`)
    }
    const handle = await runTrackedOnce(installation.dshInvocation, ['--profile', 'pi-tui', '--help'],
      installation.profileDir, installation.env, 'installed Direct help', 180_000)
    if (handle.terminal.exit.code !== 0 || handle.terminal.exit.signal !== null) {
      throw new Error(`RUN_BOOTSTRAP_CLI: the Direct --help positive exited ${JSON.stringify(handle.terminal.exit)}`)
    }
    response = { mode, entryId: handle.entryId, exit: handle.terminal.exit, markers: handle.terminal.markers }
  }
  return { ...response, profilePatchRestored: processBootstrapCliPatch === undefined }
}

function assertPristineInstalledCopy(label) {
  const facts = installedPackageFacts(
    scene.installation.profilePackage,
    processCandidate.manifest?.version,
    processCandidate.targetDshVersion,
    label,
  )
  if (facts.payloadHash !== scene.installFacts.payloadHash || facts.buildId !== scene.installFacts.buildId) {
    throw codedInputError('INPUT_CANDIDATE_CHANGED', `${label}: the installed package payload is not pristine`)
  }
  return facts
}

/** Atomic private replacement: never follows or writes through a hardlink. */
function atomicReplaceFile(path, bytes, mode, label) {
  const temp = join(dirname(path), `.split-process-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(16).slice(2)}`)
  try {
    writeFileSync(temp, bytes, { mode, flag: 'wx' })
    renameSync(temp, path)
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      // The primary replacement error is the failure that must surface.
    }
    throw new Error(`${label}: the atomic private replacement failed (${boundedError(error)})`)
  }
}

async function handleSetInstallationFault(message) {
  requireProcessScene('SET_INSTALLATION_FAULT')
  assertLifecycleOpen('SET_INSTALLATION_FAULT')
  assertNoBootstrapCliPatch('SET_INSTALLATION_FAULT')
  if (processInstallationMutation !== undefined) {
    throw new Error('SET_INSTALLATION_FAULT: a scoped installation mutation is already active')
  }
  const fault = message.fault
  if (fault !== 'host-runtime-absent' && fault !== 'host-bootstrap-absent'
    && fault !== 'client-bootstrap-drift' && fault !== 'client-domain-module-absent'
    && fault !== 'acp-stdio-entry-absent') {
    throw codedInputError('INPUT_INSTALLATION_FAULT', `SET_INSTALLATION_FAULT: unknown fault ${JSON.stringify(fault)}`)
  }
  if (processCandidate === undefined || scene.installFacts === undefined) {
    throw new Error('SET_INSTALLATION_FAULT: the process install facts are missing')
  }
  assertPristineInstalledCopy('SET_INSTALLATION_FAULT')
  assertImmutableSplitCandidateUnchanged(processCandidate)
  const installation = scene.installation
  const packageRoot = realpathSync(installation.profilePackage)
  const base = {
    fault,
    candidateSha256: processCandidate.candidateSha256,
    payloadHashBefore: scene.installFacts.payloadHash,
    buildIdBefore: scene.installFacts.buildId,
    startedAt: now(),
  }
  if (fault === 'host-runtime-absent') {
    await assertNoLiveMutationConsumers({ allowStableHost: false, label: 'SET_INSTALLATION_FAULT host-runtime-absent' })
    const artifact = join(packageRoot, 'dist', 'host-runtime-owner.mjs')
    const absent = `${artifact}.artifact-absent`
    const packageScopeBarrier = join(installation.dshHome, 'package.json')
    const barrierBody = '{"name":"dsh-split-process-package-scope-barrier","private":true}\n'
    const profilesManifest = join(dirname(installation.profileDir), 'package.json')
    if (existsSync(profilesManifest)) {
      const manifest = readJson(profilesManifest, 'profiles package.json')
      if (manifest.name === '@xmoon76/dsh-pi-tui') {
        throw new Error('SET_INSTALLATION_FAULT: an enclosing profiles manifest carries the candidate package name')
      }
    }
    if (!existsSync(artifact) || realpathSync(artifact) !== join(packageRoot, 'dist', 'host-runtime-owner.mjs')) {
      throw new Error('SET_INSTALLATION_FAULT: the profile copy does not contain the exact root-owned Host Runtime artifact')
    }
    const ancestorCopies = []
    for (let directory = dirname(installation.profileDir); ; directory = dirname(directory)) {
      const candidateCopy = join(directory, 'node_modules', '@xmoon76', 'dsh-pi-tui')
      if (existsSync(candidateCopy)) ancestorCopies.push(candidateCopy)
      if (dirname(directory) === directory) break
    }
    const harnessCopy = join(installation.harnessDir, 'node_modules', '@xmoon76', 'dsh-pi-tui')
    if (existsSync(harnessCopy)) ancestorCopies.push(harnessCopy)
    if (ancestorCopies.length > 0) {
      throw new Error(`SET_INSTALLATION_FAULT: another installed package copy is reachable: ${ancestorCopies.join(', ')}`)
    }
    const previousBarrier = existsSync(packageScopeBarrier)
      ? { bytes: readFileSync(packageScopeBarrier), mode: statSync(packageScopeBarrier).mode & 0o777 }
      : undefined
    // Register the rollback obligation BEFORE the first side effect. A failure
    // between the rename and the post-check is still owned by this mutation.
    const mutation = {
      ...base,
      target: artifact,
      absentPath: absent,
      barrier: { path: packageScopeBarrier, previous: previousBarrier },
      barrierWritten: false,
      artifactRenamed: false,
      restore: async () => {
        if (mutation.artifactRenamed) {
          renameSync(absent, artifact)
          mutation.artifactRenamed = false
        }
        if (mutation.barrierWritten) {
          if (previousBarrier === undefined) rmSync(packageScopeBarrier, { force: true })
          else atomicReplaceFile(packageScopeBarrier, previousBarrier.bytes, previousBarrier.mode, 'install barrier restore')
          mutation.barrierWritten = false
        }
      },
    }
    processInstallationMutation = mutation
    try {
      mutation.barrierWritten = true
      atomicReplaceFile(packageScopeBarrier, Buffer.from(barrierBody), 0o600, 'install barrier write')
      renameSync(artifact, absent)
      mutation.artifactRenamed = true
      if (existsSync(artifact)) {
        throw new Error('SET_INSTALLATION_FAULT: the renamed root-owned Host Runtime artifact still exists on disk')
      }
      writeReceipt({ installationMutation: { fault, target: artifact, recordedAt: now() } })
      appendNote('installation-mutation-committed', { fault, target: artifact, candidateSha256: processCandidate.candidateSha256 })
      return {
        ...base,
        target: artifact,
        barrierPath: packageScopeBarrier,
        resolverRefused: true,
      }
    } catch (error) {
      try {
        await mutation.restore()
        processInstallationMutation = undefined
      } catch (restoreError) {
        appendNote('installation-mutation-rollback-failed', { fault, reason: boundedError(restoreError) })
      }
      throw error
    }
  }
  if (fault === 'host-bootstrap-absent') {
    await assertNoLiveMutationConsumers({ allowStableHost: false, label: 'SET_INSTALLATION_FAULT host-bootstrap-absent' })
    const chunkPath = installedChunk('host-bootstrap-')
    const absent = `${chunkPath}.absent`
    const mutation = {
      ...base,
      target: chunkPath,
      absentPath: absent,
      renamed: false,
      restore: async () => {
        if (mutation.renamed) {
          renameSync(absent, chunkPath)
          mutation.renamed = false
        }
      },
    }
    processInstallationMutation = mutation
    try {
      renameSync(chunkPath, absent)
      mutation.renamed = true
      if (!existsSync(join(packageRoot, 'dist', 'local-host.mjs'))) {
        throw new Error('SET_INSTALLATION_FAULT: the real Host entry disappeared with the bootstrap chunk')
      }
      writeReceipt({ installationMutation: { fault, target: chunkPath, recordedAt: now() } })
      appendNote('installation-mutation-committed', { fault, target: chunkPath })
      return { ...base, target: chunkPath, hostEntryPresent: true }
    } catch (error) {
      try {
        await mutation.restore()
        processInstallationMutation = undefined
      } catch (restoreError) {
        appendNote('installation-mutation-rollback-failed', { fault, reason: boundedError(restoreError) })
      }
      throw error
    }
  }
  if (fault === 'acp-stdio-entry-absent') {
    requireReadyHost('SET_INSTALLATION_FAULT acp-stdio-entry-absent')
    await assertNoLiveMutationConsumers({ allowStableHost: true, label: 'SET_INSTALLATION_FAULT acp-stdio-entry-absent' })
    const artifact = join(packageRoot, 'dist', 'acp-stdio.mjs')
    const absent = `${artifact}.absent`
    const artifactStat = statSync(artifact)
    if (!artifactStat.isFile() || artifactStat.isSymbolicLink()) {
      throw new Error('SET_INSTALLATION_FAULT: the installed ACP stdio entry is not a regular file')
    }
    const mutation = {
      ...base,
      target: artifact,
      absentPath: absent,
      sha256: createHash('sha256').update(readFileSync(artifact)).digest('hex'),
      mode: artifactStat.mode & 0o777,
      renamed: false,
      restore: async () => {
        if (mutation.renamed) {
          renameSync(absent, artifact)
          mutation.renamed = false
        }
      },
    }
    processInstallationMutation = mutation
    try {
      renameSync(artifact, absent)
      mutation.renamed = true
      if (existsSync(artifact)) throw new Error('SET_INSTALLATION_FAULT: the absent ACP stdio entry still exists')
      writeReceipt({ installationMutation: { fault, target: artifact, recordedAt: now() } })
      appendNote('installation-mutation-committed', { fault, target: artifact, sha256: mutation.sha256 })
      return { ...base, target: artifact, absentPath: absent, sha256: mutation.sha256, mode: mutation.mode, entryPresent: false }
    } catch (error) {
      try {
        await mutation.restore()
        processInstallationMutation = undefined
      } catch (restoreError) {
        appendNote('installation-mutation-rollback-failed', { fault, reason: boundedError(restoreError) })
      }
      throw error
    }
  }
  if (fault === 'client-domain-module-absent') {
    requireReadyHost('SET_INSTALLATION_FAULT client-domain-module-absent')
    await assertNoLiveMutationConsumers({ allowStableHost: true, label: 'SET_INSTALLATION_FAULT client-domain-module-absent' })
    const moduleName = '@deepseek-ai/dsh-api-session-controller/client'
    const profileRequire = createRequire(scene.installation.anchor)
    const resolvedEntry = profileRequire.resolve(moduleName)
    const resolved = realpathSync(resolvedEntry)
    const moduleSuffixAt = resolved.lastIndexOf('@deepseek-ai/dsh-api-session-controller/')
    if (moduleSuffixAt < 0) throw new Error('SET_INSTALLATION_FAULT: the Client Domain module path is not the official package entry')
    const moduleSuffix = resolved.slice(moduleSuffixAt)
    const rel = relative(scene.workDir, resolved)
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`)) {
      throw new Error('SET_INSTALLATION_FAULT: the Client Domain module resolves outside this Scene')
    }
    let current = scene.workDir
    for (const component of rel.split(sep)) {
      current = join(current, component)
      const stat = lstatSync(current)
      if (stat.isSymbolicLink() || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
        throw new Error('SET_INSTALLATION_FAULT: the Client Domain module chain is symlinked or not Scene-owned')
      }
      if (current !== resolved && !stat.isDirectory()) {
        throw new Error('SET_INSTALLATION_FAULT: the Client Domain module parent is not a directory')
      }
    }
    const targetStat = lstatSync(resolved)
    if (!targetStat.isFile()) {
      throw new Error('SET_INSTALLATION_FAULT: the Client Domain module is not a regular file')
    }
    const absent = `${resolved}.absent`
    try {
      lstatSync(absent)
      throw new Error('SET_INSTALLATION_FAULT: the Client Domain rollback backup already exists')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    const original = { bytes: readFileSync(resolved), mode: targetStat.mode & 0o777, uid: targetStat.uid, gid: targetStat.gid }
    const sha256 = createHash('sha256').update(original.bytes).digest('hex')
    const mutation = {
      ...base,
      moduleName,
      resolvedEntry,
      moduleSuffix,
      target: resolved,
      absentPath: absent,
      original,
      sha256,
      renamed: false,
      restore: async () => {
        // `renamed` tracks only the physical rename. Every call must verify the
        // exact restored path, including compensation after a post-rename failure.
        if (mutation.renamed) {
          try {
            lstatSync(resolved)
            throw new Error('RESTORE_INSTALLATION: a foreign replacement occupies the original Client Domain path')
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error
          }
          const backupStat = lstatSync(absent)
          if (!backupStat.isFile()
            || backupStat.uid !== original.uid || backupStat.gid !== original.gid
            || (backupStat.mode & 0o777) !== original.mode
            || !readFileSync(absent).equals(original.bytes)) {
            throw new Error('RESTORE_INSTALLATION: the Client Domain backup does not match the reserved bytes/mode')
          }
          renameSync(absent, resolved)
          mutation.renamed = false
        }
        const restoredStat = lstatSync(resolved)
        const restoredBytes = readFileSync(resolved)
        if (!restoredStat.isFile()
          || restoredStat.uid !== original.uid || restoredStat.gid !== original.gid
          || (restoredStat.mode & 0o777) !== original.mode
          || !restoredBytes.equals(original.bytes)
          || realpathSync(profileRequire.resolve(moduleName)) !== resolved) {
          throw new Error('RESTORE_INSTALLATION: the restored Client Domain module failed bytes/mode/resolve verification')
        }
      },
    }
    processInstallationMutation = mutation
    try {
      renameSync(resolved, absent)
      mutation.renamed = true
      let resolutionError
      try {
        profileRequire.resolve(moduleName)
      } catch (error) {
        resolutionError = error
      }
      if (resolutionError === undefined) {
        throw new Error('SET_INSTALLATION_FAULT: the renamed Client Domain module is still resolvable')
      }
      writeReceipt({ installationMutation: {
        fault, target: resolved, absentPath: absent, moduleName, sha256,
        mode: original.mode, candidateSha256: processCandidate.candidateSha256, recordedAt: now(),
      } })
      appendNote('installation-mutation-committed', {
        fault, target: resolved, absentPath: absent, moduleName, sha256,
        candidateSha256: processCandidate.candidateSha256,
      })
      return { ...base, target: resolved, absentPath: absent, moduleName, sha256, mode: original.mode, resolverRefused: true }
    } catch (error) {
      try {
        await mutation.restore()
        processInstallationMutation = undefined
      } catch (restoreError) {
        appendNote('installation-mutation-rollback-failed', { fault, reason: boundedError(restoreError) })
      }
      throw error
    }
  }
  // client-bootstrap-drift: a stable live Host and no other qualification Client.
  requireReadyHost('SET_INSTALLATION_FAULT client-bootstrap-drift')
  await assertNoLiveMutationConsumers({ allowStableHost: true, label: 'SET_INSTALLATION_FAULT client-bootstrap-drift' })
  const chunkPath = installedChunk('client-bootstrap-')
  const canonicalChunk = realpathSync(chunkPath)
  if (canonicalChunk !== chunkPath) {
    throw new Error('SET_INSTALLATION_FAULT: the installed bootstrap chunk is not a canonical package file')
  }
  const chunkStat = statSync(canonicalChunk)
  if (!chunkStat.isFile() || chunkStat.uid !== process.getuid()) {
    throw new Error('SET_INSTALLATION_FAULT: the installed bootstrap chunk is not an owned regular file')
  }
  const original = { bytes: readFileSync(canonicalChunk), mode: chunkStat.mode & 0o777 }
  const drift = Buffer.concat([original.bytes, Buffer.from('\n// split-process qualification installed-copy drift\n')])
  // The replacement is a private atomic rename, so a pnpm store hardlink can
  // never be mutated in place; the rollback obligation exists before the write.
  const mutation = {
    ...base,
    target: canonicalChunk,
    original,
    restore: async () => {
      atomicReplaceFile(canonicalChunk, original.bytes, original.mode, 'installed-copy restore')
    },
  }
  processInstallationMutation = mutation
  try {
    atomicReplaceFile(canonicalChunk, drift, original.mode, 'installed-copy drift')
    const driftFacts = installedPackageFacts(packageRoot, processCandidate.manifest?.version,
      processCandidate.targetDshVersion, 'SET_INSTALLATION_FAULT drift')
    if (driftFacts.payloadHash === scene.installFacts.payloadHash) {
      throw new Error('SET_INSTALLATION_FAULT: the installed-copy drift did not change the payload hash')
    }
    if (driftFacts.buildId === processScope.buildId || driftFacts.buildId === activeHost.buildId) {
      throw new Error('SET_INSTALLATION_FAULT: the drift did not change the build identity away from the live Host')
    }
    mutation.payloadHashAfter = driftFacts.payloadHash
    mutation.buildIdAfter = driftFacts.buildId
    writeReceipt({
      installationMutation: {
        fault,
        target: chunkPath,
        buildIdBefore: processScope.buildId,
        buildIdAfter: driftFacts.buildId,
        recordedAt: now(),
      },
    })
    appendNote('installation-mutation-committed', {
      fault,
      target: chunkPath,
      buildIdBefore: processScope.buildId,
      buildIdAfter: driftFacts.buildId,
    })
    return {
      ...base,
      target: chunkPath,
      payloadHashAfter: driftFacts.payloadHash,
      buildIdAfter: driftFacts.buildId,
      liveHostBuildId: activeHost.buildId,
    }
  } catch (error) {
    try {
      await mutation.restore()
      processInstallationMutation = undefined
    } catch (restoreError) {
      appendNote('installation-mutation-rollback-failed', { fault, reason: boundedError(restoreError) })
    }
    throw error
  }
}

/** Restore the ONE registered installed-copy mutation. */
async function restoreInstallationMutation({ compensating = false } = {}) {
  const mutation = processInstallationMutation
  if (mutation === undefined) throw new Error('RESTORE_INSTALLATION: no scoped installation mutation is active')
  if (mutation.fault !== 'client-bootstrap-drift' && mutation.fault !== 'client-domain-module-absent'
    && mutation.fault !== 'acp-stdio-entry-absent' && activeHost !== undefined) {
    throw new Error('RESTORE_INSTALLATION: the Host artifact mutation cannot be restored under a live Host')
  }
  if (!compensating) {
    if (hosts.some(handle => handle.mode !== undefined && handle.finished !== true && handle.acceptedHost !== true)) {
      throw new Error('RESTORE_INSTALLATION: a Host attempt is not finished')
    }
    const allowStableHost = mutation.fault === 'client-bootstrap-drift'
      || mutation.fault === 'client-domain-module-absent'
      || mutation.fault === 'acp-stdio-entry-absent'
    await assertNoLiveMutationConsumers({ allowStableHost, label: 'RESTORE_INSTALLATION' })
    await assertClientSeatFree(scene.installation, processScope.scopeId, 'RESTORE_INSTALLATION')
    if (!allowStableHost) await assertSceneHostSeatFree('RESTORE_INSTALLATION')
    // The seat probes are real async operations; re-check admission at the
    // actual commit boundary immediately before the synchronous fs effect.
    assertLifecycleOpen('RESTORE_INSTALLATION')
  }
  // Compensation is the cleanup owner: it already audited every owned group,
  // PTY ledger, fallback and both seats before calling this restore.
  await mutation.restore()
  const restored = installedPackageFacts(scene.installation.profilePackage,
    processCandidate.manifest?.version, processCandidate.targetDshVersion, 'RESTORE_INSTALLATION')
  if (restored.payloadHash !== scene.installFacts.payloadHash || restored.buildId !== scene.installFacts.buildId) {
    throw new Error('RESTORE_INSTALLATION: the restored payload does not match the pristine installed facts')
  }
  assertImmutableSplitCandidateUnchanged(processCandidate)
  const fault = mutation.fault
  processInstallationMutation = undefined
  writeReceipt({ installationMutation: undefined })
  appendNote('installation-mutation-restored', {
    fault, payloadHash: restored.payloadHash, buildId: restored.buildId,
    ...(mutation.moduleName === undefined ? {} : {
      moduleName: mutation.moduleName, target: mutation.target, absentPath: mutation.absentPath,
      sha256: mutation.sha256, mode: mutation.original.mode,
    }),
  })
  return {
    fault,
    payloadHash: restored.payloadHash,
    buildId: restored.buildId,
    candidateSha256: processCandidate.candidateSha256,
  }
}

async function handleRestoreInstallation() {
  requireProcessScene('RESTORE_INSTALLATION')
  assertLifecycleOpen('RESTORE_INSTALLATION')
  return await restoreInstallationMutation()
}

async function handleStartIdentityWitness(message) {
  requireProcessScene('START_IDENTITY_WITNESS')
  assertLifecycleOpen('START_IDENTITY_WITNESS')
  const kind = message.kind
  if (!IDENTITY_WITNESS_KINDS.has(kind)) {
    throw codedInputError('INPUT_IDENTITY_WITNESS', `START_IDENTITY_WITNESS: unknown kind ${JSON.stringify(kind)}`)
  }
  const witnessDir = join(scene.workDir, 'identity-witnesses', `${kind}-${String(++qualificationHelperSequence)}`)
  mkdirSync(witnessDir, { recursive: true, mode: 0o700 })
  if (kind === 'linux-zombie') {
    if (process.platform !== 'linux') {
      throw codedInputError('INPUT_IDENTITY_WITNESS', 'START_IDENTITY_WITNESS: the same-birth zombie is Linux-only')
    }
    // The holder keeps the dead child unreaped: it becomes the holder's zombie
    // child and no code in this repository waits for it.
    const holder = spawn('/bin/sh', ['-c', 'sleep 300 >/dev/null 2>&1 & echo $!; exec sleep 300'], {
      cwd: witnessDir,
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: true,
    })
    const entryId = `identity-witness-zombie-${String(holder.pid)}-${String(Date.now())}`
    // Register the holder synchronously, BEFORE awaiting its first output: a
    // Worker death in this window must reclaim the holder, never leave it
    // outside the ledger while cleanup removes the scene root.
    const handle = registerHelperHandle({
      entryId,
      kind: 'identity-witness',
      label: `linux-zombie-holder-${String(holder.pid)}`,
      child: holder,
      dir: witnessDir,
      extra: { witnessKind: kind, witnessPid: undefined },
    })
    await processProbeHold('identity-witness-spawned', { entryId, holderPid: holder.pid })
    let zombiePid
    try {
      zombiePid = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('START_IDENTITY_WITNESS: the holder never published its zombie child')), 30_000)
        const lines = createInterface({ input: holder.stdout })
        const fence = setInterval(() => {
          if (!lifecycleClosed) return
          clearInterval(fence)
          clearTimeout(timer)
          lines.close()
          reject(new Error('START_IDENTITY_WITNESS: the Supervisor lifecycle closed while the holder registration window was open'))
        }, 50)
        lines.once('line', line => {
          clearTimeout(timer)
          clearInterval(fence)
          lines.close()
          const pid = Number(line.trim())
          if (!Number.isInteger(pid) || pid <= 0) reject(new Error('START_IDENTITY_WITNESS: the holder published no real PID'))
          else resolve(pid)
        })
      })
    } catch (error) {
      // The holder is already registered, so this path reclaims it even when the
      // Worker disappears before the child identity exists.
      await terminateOwnedEntry(handle, 'START_IDENTITY_WITNESS registration failure').catch(() => undefined)
      throw error
    }
    assertLifecycleOpen('START_IDENTITY_WITNESS after holder output')
    const before = readKernelProcess(zombiePid)
    if (before.kind !== 'alive' || before.identity.state === 'Z' || before.identity.state === 'X'
      || before.identity.ppid !== holder.pid || before.identity.pgid !== holder.pid || before.identity.sid !== holder.pid) {
      await terminateOwnedEntry(handle, 'START_IDENTITY_WITNESS child ownership failure').catch(() => undefined)
      throw new Error('START_IDENTITY_WITNESS: the published PID is not a live child in the holder\'s owned group/session')
    }
    const preSignalBirth = serializeKernelIdentity(before.identity)
    assertLifecycleOpen('START_IDENTITY_WITNESS before child signal')
    const recheck = readKernelProcess(zombiePid)
    if (recheck.kind !== 'alive' || serializeKernelIdentity(recheck.identity) !== preSignalBirth
      || recheck.identity.ppid !== holder.pid || recheck.identity.pgid !== holder.pid) {
      await terminateOwnedEntry(handle, 'START_IDENTITY_WITNESS child identity changed before signal').catch(() => undefined)
      throw new Error('START_IDENTITY_WITNESS: the child identity changed before its individual signal')
    }
    // The individual signal is authorized by the exact captured birth and the
    // holder/group/session membership just re-read; a group signal would kill
    // the holder that must keep the zombie unreaped.
    process.kill(zombiePid, 'SIGKILL')
    const started = Date.now()
    let zombieObservation
    for (;;) {
      if (Date.now() - started >= 30_000) {
        await terminateOwnedEntry(handle, 'START_IDENTITY_WITNESS zombie timeout').catch(() => undefined)
        throw new Error('START_IDENTITY_WITNESS: the real child never became a readable zombie with the captured birth')
      }
      try {
        zombieObservation = readKernelProcess(zombiePid)
      } catch {
        zombieObservation = undefined
      }
      if (zombieObservation?.kind === 'alive' && zombieObservation.identity.state === 'Z'
        && serializeKernelIdentity(zombieObservation.identity) === preSignalBirth) break
      await sleep(25)
    }
    handle.witnessPid = zombiePid
    handle.witnessIdentity = zombieObservation.identity
    handle.witnessBirth = preSignalBirth
    handle.witnessStarttime = readHostStarttime(zombiePid)
    syncQualificationHelpersReceipt()
    appendNote('identity-witness-live', {
      entryId,
      kind,
      witnessPid: zombiePid,
      holderPid: holder.pid,
      witnessBirth: handle.witnessBirth,
    })
    return {
      entryId,
      kind,
      pid: zombiePid,
      holderPid: holder.pid,
      birth: handle.witnessBirth,
      starttime: handle.witnessStarttime ?? null,
      kernelIdentity: zombieObservation.identity,
    }
  }
  const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    cwd: witnessDir,
    stdio: 'ignore',
    detached: true,
  })
  const entryId = `identity-witness-live-${String(dummy.pid)}-${String(Date.now())}`
  const handle = registerHelperHandle({
    entryId,
    kind: 'identity-witness',
    label: `live-non-host-${String(dummy.pid)}`,
    child: dummy,
    dir: witnessDir,
    extra: { witnessKind: kind, witnessPid: dummy.pid },
  })
  const started = Date.now()
  let observation
  for (;;) {
    if (Date.now() - started >= 30_000) throw new Error('START_IDENTITY_WITNESS: the live dummy never produced a readable kernel identity')
    try {
      observation = readKernelProcess(dummy.pid)
    } catch {
      observation = undefined
    }
    if (observation?.kind === 'alive') break
    await sleep(25)
  }
  handle.witnessIdentity = observation.identity
  handle.witnessBirth = serializeKernelIdentity(observation.identity)
  handle.witnessStarttime = readHostStarttime(dummy.pid)
  syncQualificationHelpersReceipt()
  appendNote('identity-witness-live', {
    entryId,
    kind,
    witnessPid: dummy.pid,
    witnessBirth: handle.witnessBirth,
  })
  return {
    entryId,
    kind,
    pid: dummy.pid,
    holderPid: null,
    birth: handle.witnessBirth,
    starttime: handle.witnessStarttime ?? null,
    kernelIdentity: observation.identity,
  }
}

async function handleFinishIdentityWitness(message) {
  requireProcessScene('FINISH_IDENTITY_WITNESS')
  assertLifecycleOpen('FINISH_IDENTITY_WITNESS')
  const handle = findEntryById(message.entryId, 'FINISH_IDENTITY_WITNESS')
  if (handle.kind !== 'identity-witness') throw new Error('FINISH_IDENTITY_WITNESS: the entry is not an identity witness')
  if (handle.finished) return handle.terminal ?? { outcome: 'already-finished' }
  if (!handle.exited) {
    assertKernelGroupSignalOwnership(processKernelReaders(), handle.child.pid, handle.birth, 'FINISH_IDENTITY_WITNESS')
    try {
      process.kill(-handle.child.pid, 'SIGKILL')
    } catch (error) {
      if (error?.code !== 'ESRCH') throw new Error(`FINISH_IDENTITY_WITNESS: the owned witness group could not be killed (${String(error?.code ?? 'unknown')})`)
    }
    await waitForEntryClose(handle, 'FINISH_IDENTITY_WITNESS')
  }
  await assertHostGroupGone(handle, 'FINISH_IDENTITY_WITNESS')
  if (handle.witnessKind === 'linux-zombie') {
    const started = Date.now()
    for (;;) {
      const observation = (() => {
        try { return readKernelProcess(handle.witnessPid) } catch { return undefined }
      })()
      if (observation === undefined || observation.kind !== 'alive' || observation.identity.state !== 'Z') break
      if (Date.now() - started >= 10_000) {
        throw new Error('FINISH_IDENTITY_WITNESS: the real zombie identity survived its holder')
      }
      await sleep(25)
    }
  }
  handle.finished = true
  handle.terminal = { outcome: 'witness-finished', kind: handle.witnessKind, pid: handle.witnessPid };
  syncQualificationHelpersReceipt()
  appendNote('identity-witness-finished', { entryId: handle.entryId, witnessPid: handle.witnessPid })
  return handle.terminal
}

async function stopRecoveredProcessHost(record, client) {
  if (record.reclaimed === true) throw new Error('RECLAIM_DISCOVERED_HOST: the recovered Host is already reclaimed')
  const ownership = assertProcessFallbackOwnership(record.pid, record.scratch, record,
    'RECLAIM_DISCOVERED_HOST recovered Host')
  const scopeDir = processScope.dir
  const launchPath = join(scopeDir, 'launch.json')
  const instancePath = join(scopeDir, 'instance.json')
  if (!existsSync(scopeDir) || !statSync(scopeDir).isDirectory()) {
    throw new Error('RECLAIM_DISCOVERED_HOST: the full-scope run directory is missing')
  }
  if (!existsSync(launchPath) || !existsSync(instancePath)) {
    throw new Error('RECLAIM_DISCOVERED_HOST: the live recovered Host did not publish launch/instance material')
  }
  const before = readJson(instancePath, 'recovered Host instance')
  if (before?.hostPid !== record.pid || before?.instanceId !== record.instanceId
    || before?.scopeId !== processScope.scopeId) {
    throw new Error('RECLAIM_DISCOVERED_HOST: the product instance record does not name the recovered Host')
  }
  if (before.schema === 1) {
    if (before.hostStarttime !== readHostStarttime(record.pid)) {
      throw new Error('RECLAIM_DISCOVERED_HOST: the instance starttime is not the live kernel birth')
    }
  } else if (before.schema === 2) {
    if (sameKernelProcess(before.hostKernelIdentity, readKernelProcess(record.pid)) !== 'same') {
      throw new Error('RECLAIM_DISCOVERED_HOST: the instance kernel identity is not live')
    }
  } else {
    throw new Error('RECLAIM_DISCOVERED_HOST: unsupported instance identity schema')
  }
  // Normal business stop: one exact SIGTERM to the Host PID itself. No group
  // signal and no forced escalation in this positive path.
  process.kill(record.pid, 'SIGTERM')
  await waitForProcessIdentityTerminal(ownership.identity, 'RECLAIM_DISCOVERED_HOST Host PID', 30_000)
  const remaining = kernelGroupLiveMemberPids(processKernelReaders(), record.pid, 'RECLAIM_DISCOVERED_HOST Host group')
  if (remaining.length > 0) {
    throw new Error(`RECLAIM_DISCOVERED_HOST: the stopped Host group still has live members: ${JSON.stringify(remaining)}`)
  }
  await assertSceneHostSeatFree('RECLAIM_DISCOVERED_HOST')
  await assertClientSeatFree(scene.installation, processScope.scopeId, 'RECLAIM_DISCOVERED_HOST')
  if (existsSync(launchPath)) throw new Error('RECLAIM_DISCOVERED_HOST: the stopped Host left launch material')
  if (existsSync(instancePath)) {
    const after = readJson(instancePath, 'recovered Host instance after stop')
    if (after?.instanceId === record.instanceId) {
      throw new Error('RECLAIM_DISCOVERED_HOST: the stopped Host left its own instance record')
    }
  }
  const baseline = new Set(record.scratchBaseline ?? [])
  const scratchEntries = readdirSync(scopeDir).filter(name => name.startsWith('host-scratch-'))
  const newScratch = scratchEntries.filter(name => !baseline.has(name))
  if (newScratch.length > 0) {
    throw new Error(`RECLAIM_DISCOVERED_HOST: the stopped Host left its own scratch material: ${JSON.stringify(newScratch)}`)
  }
  record.reclaimed = true
  record.exitObserved = 'sigterm'
  record.normalStop = true
  record.stoppedAt = now()
  record.stoppedByClientId = client.clientId
  syncFallbackHostsReceipt()
  appendNote('discovered-host-stopped', {
    pid: record.pid,
    birth: ownership.birth,
    clientId: client.clientId,
    signal: 'SIGTERM',
  })
  writeReceipt({})
  let registryRemoved = true
  if (existsSync(instancePath)) {
    const after = readJson(instancePath, 'recovered Host registry after normal stop')
    registryRemoved = after?.instanceId !== record.instanceId
  }
  return {
    pid: record.pid,
    birth: ownership.birth,
    reclaimed: true,
    normalStop: true,
    registryRemoved,
    scratchEntries,
  }
}

async function handleReclaimDiscoveredHost(message) {
  requireProcessScene('RECLAIM_DISCOVERED_HOST')
  assertLifecycleOpen('RECLAIM_DISCOVERED_HOST')
  if (message.clientId !== undefined) {
    const client = processClientById(message.clientId, 'RECLAIM_DISCOVERED_HOST')
    if (!client.closed) throw new Error('RECLAIM_DISCOVERED_HOST: the discovery Client is still live')
    if (client.terminalMode !== 'normal') throw new Error('RECLAIM_DISCOVERED_HOST: the discovery Client did not use the normal terminal')
    if (processClients.some(value => !value.closed || value.verifiedTerminal === undefined)) {
      throw new Error('RECLAIM_DISCOVERED_HOST: every related Client must be verified terminal before normal stop')
    }
    await auditProcessClientLedger('RECLAIM_DISCOVERED_HOST admission')
    const record = fallbackHosts.find(entry => entry.clientId === client.clientId)
    if (record === undefined) throw new Error('RECLAIM_DISCOVERED_HOST: this Client registered no recovered Host')
    return await stopRecoveredProcessHost(record, client)
  }
  const client = findQualificationClientById(message.entryId, 'RECLAIM_DISCOVERED_HOST')
  if (client.kind !== 'qualification-client') throw new Error('RECLAIM_DISCOVERED_HOST: the entry is not a qualification Client')
  if (!client.exited) throw new Error('RECLAIM_DISCOVERED_HOST: the attached qualification Client is still live')
  const record = fallbackHosts.find(entry => entry.clientId === client.clientId || entry.scratch === client.scratch)
  if (record === undefined) throw new Error('RECLAIM_DISCOVERED_HOST: this Client registered no discovered Host')
  if (record.reclaimed === true) throw new Error('RECLAIM_DISCOVERED_HOST: the discovered Host is already reclaimed')
  const claimed = await reclaimFallbackHost(record.pid, record.origin, record.scratch,
    'RECLAIM_DISCOVERED_HOST', true)
  const registryPath = join(processScope.dir, 'instance.json')
  if (existsSync(registryPath)) {
    const registry = readJson(registryPath, 'discovered Host registry after reclaim')
    if (registry.hostPid === record.pid) {
      throw new Error('RECLAIM_DISCOVERED_HOST: the product registry still names the reclaimed Host')
    }
  }
  const scratchEntries = readdirSync(processScope.dir).filter(name => name.startsWith('host-scratch-'))
  appendNote('discovered-host-reclaimed', {
    pid: record.pid,
    birth: record.birth ?? record.starttime,
    clientId: client.clientId,
  })
  writeReceipt({})
  return {
    pid: record.pid,
    birth: claimed.birth ?? claimed.starttime ?? null,
    reclaimed: true,
    registryRemoved: !existsSync(registryPath),
    scratchEntries,
  }
}

async function handleAssertEntrySeatsFree() {
  requireProcessScene('ASSERT_ENTRY_SEATS_FREE')
  assertLifecycleOpen('ASSERT_ENTRY_SEATS_FREE')
  for (const handle of hosts) {
    if (!handle.exited) throw new Error(`ASSERT_ENTRY_SEATS_FREE: Host/attempt ${String(handle.entryId)} is still live`)
    await assertHostGroupGone(handle, 'ASSERT_ENTRY_SEATS_FREE')
  }
  for (const handle of qualificationClients) {
    if (!handle.exited) throw new Error(`ASSERT_ENTRY_SEATS_FREE: qualification Client ${handle.label} is still live`)
    await assertHostGroupGone(handle, 'ASSERT_ENTRY_SEATS_FREE')
  }
  for (const handle of qualificationHelpers) {
    if (!handle.exited) throw new Error(`ASSERT_ENTRY_SEATS_FREE: ${entryKindLabel(handle)} ${handle.label} is still live`)
    await assertHostGroupGone(handle, 'ASSERT_ENTRY_SEATS_FREE')
  }
  const unfinishedHost = hosts.find(handle => handle.mode !== undefined
    && handle.finished !== true && handle.acceptedHost !== true)
  if (unfinishedHost !== undefined) {
    throw new Error(`ASSERT_ENTRY_SEATS_FREE: Host/attempt ${String(unfinishedHost.entryId)} was never finished`)
  }
  const unfinishedClient = qualificationClients.find(handle => handle.kind === 'qualification-client' && handle.finished !== true)
  if (unfinishedClient !== undefined) {
    throw new Error(`ASSERT_ENTRY_SEATS_FREE: qualification Client ${unfinishedClient.label} was never finished`)
  }
  for (const handle of qualificationClients) {
    if (handle.crossHome === undefined) continue
    await assertCrossHomeFreshTerminal(handle, 'ASSERT_ENTRY_SEATS_FREE', { requirePrimaryBusy: false })
  }
  const liveFallback = sceneLocalHostCandidates()
  if (liveFallback.length > 0) {
    throw new Error(`ASSERT_ENTRY_SEATS_FREE: unowned local Host process(es) are still live: ${JSON.stringify(liveFallback)}`)
  }
  await assertSceneHostSeatFree('ASSERT_ENTRY_SEATS_FREE')
  await assertClientSeatFree(scene.installation, processScope.scopeId, 'ASSERT_ENTRY_SEATS_FREE')
  return {
    hostSeatFree: true,
    qualificationClientSeatFree: true,
    crossHomeSeatsFree: true,
    entries: hosts.length + qualificationClients.length + qualificationHelpers.length,
  }
}

function readHostStarttimeOrUndefined(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  return readHostStarttime(pid)
}

async function dispatch(message) {
  if (lifecycleClosed) throw new Error('the Supervisor lifecycle is closed; no request may run')
  if (message === null || typeof message !== 'object' || typeof message.type !== 'string') return
  const requestId = typeof message.requestId === 'string' ? message.requestId : undefined
  try {
    switch (message.type) {
      case 'BOOTSTRAP_UPGRADE': {
        const payload = await handleBootstrapUpgrade(message)
        if (payload !== undefined && requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'UPGRADE_INSTALL_SIDE_OLD': {
        const payload = await handleUpgradeInstallSide(message, 'old')
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'UPGRADE_INSTALL_SIDE_NEW': {
        const payload = await handleUpgradeInstallSide(message, 'new')
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'UPGRADE_INSTALL_NEW_PROFILE_FOR_RELOAD': {
        const payload = await handleUpgradeInstallNewProfileForReload()
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'UPGRADE_INSTALL_NEW_PROFILE_WHILE_ACTIVE': {
        const payload = await handleUpgradeInstallNewProfileWhileActive(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'UPGRADE_ACTIVATE_NEW_PROFILE_AFTER_STOP': {
        const payload = await handleUpgradeActivateNewProfileAfterStop()
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'BOOTSTRAP_PROCESS': {
        const payload = await handleBootstrapProcess(message)
        if (payload !== undefined && requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PREPARE_MCP_FIXTURES': {
        const payload = await handlePrepareMcpFixtures(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'STOP_MCP_FIXTURES': {
        const payload = await handleStopMcpFixtures()
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'INSTALL_EXTENSION_FIXTURES': {
        const payload = await handleInstallExtensionFixtures(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'SET_EXTENSION_FIXTURE_BYTES': {
        const payload = await handleSetExtensionFixtureBytes(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'START_HOST': {
        const payload = await handleStartHost(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'START_PROCESS_CLIENT': {
        const payload = await handleStartProcessClient(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'WORKSPACE_CREATE': {
        const payload = await handleWorkspaceCreate(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PROCESS_CLIENT_READ_AUTHORITY': {
        const payload = handleProcessClientReadAuthority(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PROCESS_CLIENT_INPUT': {
        const payload = await handleProcessClientInput(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PROCESS_CLIENT_TEXT': {
        const payload = await handleProcessClientText(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PROCESS_CLIENT_STATE': {
        const payload = await handleProcessClientState(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'CLOSE_PROCESS_CLIENT': {
        const payload = await handleCloseProcessClient(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'OBSERVE_UI_STOPPED_HOST': {
        const payload = await handleObserveUiStoppedHost(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'SIGNAL_PROCESS_CLIENT': {
        const payload = await handleSignalProcessClient(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PROCESS_CLIENT_TERMINAL_LOSS': {
        const payload = await handleProcessClientTerminalLoss(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PUBLIC_AUTHORITY_CONTROL': {
        const payload = await handlePublicAuthorityControl(message)
        return reply(message.requestId, payload)
      }
      case 'START_PUBLIC_DAEMON_COLD_PAIR': {
        const payload = await handleStartPublicDaemonColdPair(message)
        return reply(message.requestId, payload)
      }
      case 'START_PUBLIC_DAEMON': {
        const payload = await handleStartPublicDaemon(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PUBLIC_DAEMON_INPUT': {
        const payload = await handlePublicDaemonInput(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PUBLIC_DAEMON_KERNEL_STATE': {
        const payload = await handlePublicDaemonKernelState(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PUBLIC_DAEMON_TEXT': {
        const payload = await handlePublicDaemonText(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PUBLIC_DAEMON_STATE': {
        const payload = await handlePublicDaemonState(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PUBLIC_DAEMON_CLOSE': {
        const payload = await handlePublicDaemonClose(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PUBLIC_DAEMON_RECLAIM': {
        const payload = await handlePublicDaemonReclaim(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PUBLIC_DAEMON_TERMINATE_CLI': {
        const payload = await handlePublicDaemonTerminateCli(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PUBLIC_SCOPE_STATE': {
        const payload = await handlePublicScopeState()
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PUBLIC_DAEMON_STATUS': {
        const payload = await handlePublicDaemonStatus(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PUBLIC_DAEMON_HEADLESS': {
        const payload = await handlePublicDaemonHeadless(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PUBLIC_DAEMON_STOP': {
        const payload = await handlePublicDaemonStop(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'INDEPENDENT_DAEMON': {
        const payload = await handleIndependentDaemon(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'INDEPENDENT_DAEMON_RACE_START': {
        const payload = await handleIndependentDaemonRaceStart()
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'INDEPENDENT_ADMIN_SEAT_HOLD': {
        const payload = await handleHoldIndependentAdminSeat()
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'INDEPENDENT_ADMIN_SEAT_RELEASE': {
        const payload = await handleReleaseIndependentAdminSeat()
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'HOST_STATUS': {
        const payload = await handleHostStatus(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'ACCOUNT_PLATFORM_OBSERVATION': {
        const payload = await handleAccountPlatformObservation(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'ACCOUNT_BROWSER_ACTION': {
        const payload = await handleAccountBrowserAction(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'WEB_BROWSER_ACTION': {
        const payload = await handleWebBrowserAction(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'WEB_SERVING_FACTS': {
        const payload = await handleWebServingFacts(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'WEB_DECLARED_ROWS': {
        const payload = await handleWebDeclaredRows()
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'WEB_CLI': {
        const payload = await handleWebCli(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'WEB_CONTROL_NEGATIVES': {
        const payload = await handleWebControlNegatives(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'ACP_CONTROL_NEGATIVES': {
        const payload = await handleAcpControlNegatives(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'ACCOUNT_CALLBACK_CONTROL': {
        const payload = await handleAccountCallback(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'HOLD_ACCOUNT_HOST_FOR_CARRIER_GAP': {
        const payload = await handleHoldAccountHost(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'RELEASE_ACCOUNT_HOST_CARRIER_GAP': {
        await handleReleaseAccountHost(message)
        if (requestId !== undefined) reply(requestId, { released: true })
        break
      }
      case 'REARM_ACP_MUTATION_BARRIER': {
        const payload = await handleRearmAcpMutationBarrier(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'RELEASE_ACP_MUTATION_BARRIER': {
        const payload = await handleReleaseAcpMutationBarrier(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'OPEN_ACP_RAW': {
        const payload = await handleOpenAcpCarrierRaw(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'OPEN_ACP_STDIO': {
        const payload = await handleOpenAcpCarrierStdio(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'ACP_ENDPOINT_FACTS': {
        const payload = await handleAcpEndpointFacts(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PREPARE_ACP_OCCUPANT': {
        const payload = await handlePrepareAcpOccupant(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'RELEASE_ACP_OCCUPANT': {
        const payload = await handleReleaseAcpOccupant(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PROBE_ACP_CONNECT': {
        const payload = await handleProbeAcpConnect(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PROBE_ACP_CARRIER_LIVE': {
        const payload = await handleProbeAcpCarrierLive(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PROBE_ACP_BOUND_BEFORE_READY': {
        const payload = await handleProbeAcpBoundBeforeReady(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'RUN_ACP_CLI': {
        const payload = await handleRunAcpCli(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'REPLACE_ACP_PATH': {
        const payload = await handleReplaceAcpPath(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'RESTORE_ACP_PATH': {
        const payload = await handleRestoreAcpPath(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'ACP_CARRIER_FACTS': {
        const payload = handleAcpCarrierFacts(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'ACP_CARRIER_READ': {
        const payload = await handleAcpCarrierRead(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'ACP_CARRIER_WRITE': {
        const payload = await handleAcpCarrierWrite(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'ACP_CARRIER_END': {
        const payload = await handleAcpCarrierEnd(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'ACP_CARRIER_WAIT': {
        const payload = await handleAcpCarrierWait(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'ACP_CARRIER_OUTPUT_BREAK': {
        const payload = await handleAcpCarrierOutputBreak(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'ACP_CARRIER_SIGNAL_PARENT': {
        const payload = await handleAcpCarrierSignalParent(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'ACP_CARRIER_CLOSE': {
        const payload = await handleAcpCarrierClose(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'HOLD_HERDR_HOST_FOR_CARRIER_GAP': {
        const payload = await handleHoldHerdrHost(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'RELEASE_HERDR_HOST_CARRIER_GAP': {
        await handleReleaseHerdrHost(message)
        if (requestId !== undefined) reply(requestId, { released: true })
        break
      }
      case 'START_HOST_ATTEMPTS': {
        const payload = await handleStartHostAttempts(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'START_QUALIFICATION_CLIENTS': {
        const payload = await handleStartQualificationClients(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'ENTRY_RECORDS': {
        const payload = await handleEntryRecords(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'WAIT_ENTRY_RECORD': {
        const payload = await handleWaitEntryRecord(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'QUALIFICATION_CLIENT_STATUS': {
        const payload = await handleQualificationClientStatus(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'QUALIFICATION_CLIENT_CONTROL': {
        const payload = await handleQualificationClientControl(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'PEER_SEND_STALE_RESULT': {
        const payload = await handlePeerSendStaleResult(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'SIGNAL_ENTRY': {
        const payload = await handleSignalEntry(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'FINISH_ENTRY': {
        const payload = await handleFinishEntry(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'ACCEPT_HOST_WINNER': {
        const payload = await handleAcceptHostWinner(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'RUN_BOOTSTRAP_CLI': {
        const payload = await handleRunBootstrapCli(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'SET_INSTALLATION_FAULT': {
        const payload = await handleSetInstallationFault(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'RESTORE_INSTALLATION': {
        const payload = await handleRestoreInstallation()
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'START_IDENTITY_WITNESS': {
        const payload = await handleStartIdentityWitness(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'FINISH_IDENTITY_WITNESS': {
        const payload = await handleFinishIdentityWitness(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'RECLAIM_DISCOVERED_HOST': {
        const payload = await handleReclaimDiscoveredHost(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'ASSERT_ENTRY_SEATS_FREE': {
        const payload = await handleAssertEntrySeatsFree()
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'UPGRADE_RELEASE_HELD_TURN': {
        const payload = await handleUpgradeReleaseHeldTurn(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'UPGRADE_REMOVE_PROFILE_FOR_RELOAD_REFUSAL': {
        const payload = await handleUpgradeRemoveProfileForReloadRefusal(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'UPGRADE_PROBE_SIDE_NEW_CLIENT_HOST_FOUNDATION': {
        const payload = await handleUpgradeProbeSideNewClientHostFoundation(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'NATIVE_RESERVE_MANAGED_SERVICE': {
        const payload = await handleNativeReserveManagedService()
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'NATIVE_VERIFY_MANAGED_SERVICE': {
        const payload = await handleNativeVerifyManagedService()
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'NATIVE_RUN_PROFILE_DAEMON': {
        const payload = await handleNativeRunProfileDaemon(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'NATIVE_INSTALL_MANAGED_PROFILE': {
        const payload = await handleNativeInstallManagedProfile(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'NATIVE_CUSTOMIZE_MANAGED_SERVICE': {
        const payload = await handleNativeCustomizeManagedService(message)
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'NATIVE_CURRENT_PROFILE': {
        const payload = await handleNativeCurrentProfile()
        if (requestId !== undefined) reply(requestId, payload)
        break
      }
      case 'STOP_HOST': {
        if (activeHost === undefined || activeHost.hostId !== message.hostId) throw new Error('STOP_HOST: unknown hostId')
        if (scene?.kind === 'process') {
          const blocking = qualificationClients.some(handle => handle.kind === 'qualification-client'
            && (!handle.exited || handle.finished !== true))
          if (blocking) throw new Error('STOP_HOST: a live or un-finished qualification Client owns the Host')
        }
        const stopped = activeHost
        let result
        if (!accountResourcesPresent()) {
          result = await officialStopHost(stopped)
        } else {
          let releaseHostOperations
          const hostOperations = new Promise(resolve => { releaseHostOperations = resolve })
          const accountSettlement = settleAccountResources('STOP_HOST', { hostOperations })
          await accountBrowserClosedPromise
          let stopError
          try {
            result = await officialStopHost(stopped)
          } catch (error) {
            stopError = error
          } finally {
            releaseHostOperations()
          }
          try {
            await accountSettlement
          } catch (error) {
            stopError = stopError === undefined
              ? error
              : new AggregateError([stopError, error], 'STOP_HOST: Account resource settlement failed')
          }
          if (stopError !== undefined) throw stopError
        }
        if (requestId !== undefined) reply(requestId, { code: result.code, signal: result.signal, generation: stopped.generation })
        break
      }
      case 'FINALIZE': {
        try {
          await handleFinalize(message)
        } catch (error) {
          preserveRoot = true
          // ONE joined owner path: explicit failed FINALIZE uses the same
          // compound cleanup as a disconnect/main signal, but preserves the
          // root for the primary test failure. Compensation success never
          // turns the failed finalization into a success.
          let compensation
          try {
            compensation = await cleanup('FINALIZE', { preserveRoot: true, failure: error })
          } catch (compensationError) {
            appendNote('finalize-compensation-failed', { reason: boundedError(compensationError) })
          }
          const detail = error instanceof Error ? error.message : String(error)
          writeReceipt({
            phase: 'NOT_QUIESCED',
            errorName: boundedError(error),
            errorDetail: redactText(detail).slice(0, 600),
            compensation: compensation?.compensation ?? receipt.compensation ?? {
              attempted: true,
              completed: false,
              failure: boundedError(error),
            },
            cleanup: {
              ...(receipt.cleanup ?? {}),
              reason: 'FINALIZE',
              failedAt: now(),
              hostsExited: hosts.every(handle => handle.exited),
              sceneRootRemoved: false,
            },
          })
          if (requestId !== undefined) fail(requestId, 'SUPERVISOR_FINALIZE_FAILED', error)
          if (process.connected) process.disconnect()
          setTimeout(() => process.exit(1), 10)
          break
        }
        if (requestId !== undefined) {
          send({ type: 'RESPONSE', requestId, ok: true, payload: { cleaned: true } }, () => {
            if (process.connected) process.disconnect()
            setTimeout(() => process.exit(0), 10)
          })
        } else {
          if (process.connected) process.disconnect()
          setTimeout(() => process.exit(0), 10)
        }
        break
      }
      case 'REPORT': {
        await handleReport(message)
        if (requestId !== undefined) reply(requestId, { recorded: true })
        break
      }
      default:
        throw new Error(`unknown supervisor message: ${message.type}`)
    }
  } catch (error) {
    if (requestId !== undefined) fail(requestId, 'SUPERVISOR_OPERATION_FAILED', error)
  }
}
