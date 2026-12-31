#!/usr/bin/env node
/**
 * Client-only split-process entry.
 *
 * The Client PID owns a real Cordis root and mounts only the Client-local
 * subtree plus the official Node Client transport. Its one scope is the
 * canonical DSH profile: the frozen `qualification` mode first claims the
 * qualification-only kernel Client seat (the real `surface` and `peer` modes
 * do not), then discovers (or safely ensures) the Host, authenticates it
 * through the official `/connect` cookie, verifies the authenticated
 * identity, and only then installs the official three-layer transport on the
 * same A0 Client Context. The Host Singleton keeps its own separate kernel
 * seat in every mode.
 *
 * Client admission compares the required local wire protocol and the exact
 * DSH runtime version, not the package bundle/build fingerprint. A different
 * installed build of the same protocol may attach; a protocol or DSH mismatch
 * is refused before any Host work is touched and never stops or replaces the
 * live Host.
 *
 * The launcher supplies the DSH installation anchor and profile name through
 * `SPLIT_PROCESS_DSH_ANCHOR` / `SPLIT_PROCESS_PROFILE` so this process can
 * install the same official package-resolution interception the dsh launcher
 * uses. The package's own `dist/` location stays the installation point — no
 * repository source path or tsx loader is involved.
 *
 * @module app/remote-process/local-client-entry
 */

import { spawn } from 'node:child_process'
import { constants, closeSync, existsSync, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync, writeSync } from 'node:fs'
import { win32PrivateDirectorySafe, win32PrivateFileStatus } from '../../runtime/native-process/win32.ts'
import { createRequire } from 'node:module'
import { constants as osConstants, homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { mergeCause } from '../remote/dispose-cause.ts'
import { canonicalFullSessionId } from '../../domain/session/browser.ts'
import { abandonDiagnosticScope, acquireDiagnosticScope, createDiag, diagFromEnv, routeTerminalOutput } from '../../runtime/process/diagnostics.ts'
import { readKernelProcess } from '../../runtime/native-process/identity.ts'
import type { CliSessionLaunchIntent } from '../../startup.ts'
import {
  scrubProgramResumeEnvironment,
  takeProgramResumeHandoff,
} from '../../client/program-resume/handoff.ts'
import {
  clientProgramResumeCapability,
  clientProgramResumeWithdrawal,
  type ProgramResumeCapability,
} from '../../client/program-resume/target.ts'
import type { ProgramResumeReporter } from '../../client/program-resume/reporter.ts'
import type { ProgramResumeClientHandle } from '../application-runtime.ts'
import { programResumeAdmitted } from '../program-resume-admission.ts'
import { applyProgramResumeChildEnvironment } from './program-resume-child.ts'
import { attachEntryControl, createEntryDiag, writeEntryRecord, type EntryControlRequest, type EntryRecordSink } from './entry-control.ts'
import {
  clientDiagnosticLocation,
  clientFatalKind,
  clientModuleSpecifier,
  writeClientFatalDiagnostic,
  type ClientFatalPhase,
} from './client-fatal-diagnostics.ts'
import {
  inspectInstalledProfileScope,
  bindProfileKernelSeat,
  NO_PROCESS_SEAT,
  computeBuildId,
  installedPackageRootFromEntry,
  LocalHostPublicationChangedError,
  LocalHostReplacementObservationError,
  LocalScopeError,
  readInstalledDshVersion,
  readProcessStartDiagnostic,
  scopeFromInstalledProfile,
  type ProcessSeat,
} from './local-scope.ts'
import {
  assertClientHostCompatible,
  authenticateLocalHost,
  ensureLocalHost,
  inspectHostProcess,
  observeReplacementHost,
  readLocalRecord,
  type LocalDiscoveryScope,
  type LocalInstanceRecord,
  type VerifiedLocalHost,
} from './local-discovery.ts'
import type {
  ClientRecoveryCapture,
  ClientRecoveryTarget,
  ClientReloadRefusal,
} from './client-reload-safety.ts'
import type { DaemonControlProfile } from './local-daemon-control.ts'
import { createProfileDaemonAdmin } from './local-profile-daemon-admin.ts'
import {
  classifyLaunchWorkspace,
  type LaunchWorkspaceVerdict,
} from './local-workspace-equivalence.ts'
import type {
  LocalClientComposition,
  LocalClientHandle,
  LocalClientStartupFacts,
  LocalClientStatus,
  MountedLocalClientRunner,
  MountedRemoteClientDomains,
  MountedRemoteClientDomainPrerequisites,
} from './client-bootstrap.ts'
import type { InstalledLocalClientTransport, LocalClientTransport } from './local-transport.ts'
import type { HiddenTtyInput, RemoteAuthSession, RemoteRenewalController } from './remote-auth.ts'
import { createRemoteLeaseOwner, type RemoteLeaseOwner } from '../remote/remote-lease-owner.ts'
import type { PiTuiRemoteClientNamespace } from '../../runtime/remote/pi-tui-remote-client-contract.ts'
import {
  createSplitClientInteractionDelivery,
  type SplitClientInteractionDeliveryOwner,
  type SplitClientInteractionEventsSource,
} from './client-interaction-delivery.ts'
import { createLocalClientSurfaceBridge } from './local-client-surface.ts'
import {
  assertInteractionStartupReady,
  createInteractionStartupGate,
  INTERACTION_STARTUP_GATE,
  type InteractionStartupGate,
} from './interaction-startup-gate.ts'
export {
  assertInteractionStartupReady,
  createInteractionStartupGate,
  INTERACTION_STARTUP_GATE,
  type InteractionStartupGate,
} from './interaction-startup-gate.ts'
import { runDetached } from '../../runtime/process/tasks.ts'
import { nameMainThread } from '../../runtime/process/thread-name.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import type { ClientReloadProcessRefusal, ClientReloadRequestResult, RunnerStartupSettlement } from '../application-runtime.ts'
import {
  decodeCompanionLaunchPayload,
  filterCompanionNodeExecArgv,
  parseCompanionLaunchArgv,
  scrubCompanionEnvironment,
  type CompanionLaunchPayloadV1,
  type CompanionLaunchContext,
} from '../companion/launch-payload.ts'
import {
  COMPANION_TEARDOWN_DEADLINE_MS,
  companionTeardownTimeout,
  isCompanionTeardownTimeout,
} from '../companion/teardown-deadline.ts'

/**
 * The Client process's OWN launch directory, captured ONCE at module start.
 * A later `process.cwd()` change (a shell builtin, a plugin) is not the launch
 * fact, so the automatic Workspace classifier never follows drift.
 */
const CLIENT_LAUNCH_CWD = process.cwd()
/** The DIRECTORY OBJECT the Client started in, captured at the same instant as
 *  `CLIENT_LAUNCH_CWD`. A later rename+recreation of the path must not be
 *  mistaken for the launch directory (external review EXT-P1). An unreadable
 *  capture stays `undefined`; the POSIX classifier then falls back to its own
 *  real `stat('.')` object, while the Windows classifier requires the captured
 *  object and fails closed. */
const CLIENT_LAUNCH_OBJECT = ((): { device: string; inode: string } | undefined => {
  try {
    // Exact bigint device/inode: a 64-bit inode must never be truncated by JS
    // number precision before it becomes part of the proof.
    const stat = statSync('.', { bigint: true })
    return stat.isDirectory() ? { device: stat.dev.toString(), inode: stat.ino.toString() } : undefined
  } catch {
    return undefined
  }
})()

/** Official DSH plugin-compatibility evaluator loaded from `@deepseek-ai/dsh-app-boot`. */
export interface ClientTargetCompatibility {
  readonly evaluatePluginCompatibility: (
    manifest: object,
    exemptions?: Readonly<Record<string, readonly string[]>>,
    runtimeVersion?: string,
  ) => { readonly exempted: boolean } | undefined
  readonly readProfileVersionExemptions?: (profileDir: string) => Readonly<Record<string, readonly string[]>>
}

interface OfficialClientHostModules {
  readonly Context: new () => import('@deepseek-ai/cordis').Context
  readonly PluginPackages: abstract new (...args: never[]) => unknown
  readonly Loader: new (ctx: import('@deepseek-ai/cordis').Context) => import('@deepseek-ai/cordis-plugin-loader').Loader
  readonly loadProfile: (binName: string, name: string, installAnchor: string) => unknown
  readonly loadProfileDirectory: (binName: string, profileDir: string, installAnchor: string) => unknown
  readonly createRuntimeResolution: (options: {
    installAnchor: string
    profile: unknown
  }) => Promise<unknown>
  readonly resolveDshHome: () => string
  readonly resolveProfileDir: (name: string, home?: string) => string
  readonly evaluatePluginCompatibility?: ClientTargetCompatibility['evaluatePluginCompatibility']
  readonly readProfileVersionExemptions?: ClientTargetCompatibility['readProfileVersionExemptions']
}

/** Load the published DSH modules this entry needs, from the installation anchor. */
async function loadOfficialClientHost(anchor: string): Promise<OfficialClientHostModules> {
  const requireFromDsh = createRequire(realpathSync(anchor))
  const importResolved = async (specifier: string): Promise<Record<string, unknown>> =>
    import(pathToFileURL(requireFromDsh.resolve(specifier)).href)
  const appBoot = await importResolved('@deepseek-ai/dsh-app-boot')
  const cordis = await importResolved('@deepseek-ai/cordis')
  const loaderModule = await importResolved('@deepseek-ai/cordis-plugin-loader')
  const homePaths = await importResolved('@deepseek-ai/dsh-home-paths')
  return {
    Context: cordis.Context as OfficialClientHostModules['Context'],
    PluginPackages: appBoot.PluginPackages as OfficialClientHostModules['PluginPackages'],
    Loader: loaderModule.default as OfficialClientHostModules['Loader'],
    loadProfile: appBoot.loadProfile as OfficialClientHostModules['loadProfile'],
    loadProfileDirectory: appBoot.loadProfileDirectory as OfficialClientHostModules['loadProfileDirectory'],
    createRuntimeResolution: appBoot.createRuntimeResolution as OfficialClientHostModules['createRuntimeResolution'],
    resolveDshHome: homePaths.resolveDshHome as OfficialClientHostModules['resolveDshHome'],
    resolveProfileDir: appBoot.resolveProfileDir as OfficialClientHostModules['resolveProfileDir'],
    ...(typeof appBoot.evaluatePluginCompatibility === 'function'
      ? { evaluatePluginCompatibility: appBoot.evaluatePluginCompatibility as ClientTargetCompatibility['evaluatePluginCompatibility'] }
      : {}),
    ...(typeof appBoot.readProfileVersionExemptions === 'function'
      ? { readProfileVersionExemptions: appBoot.readProfileVersionExemptions as ClientTargetCompatibility['readProfileVersionExemptions'] }
      : {}),
  }
}

function clientTargetCompatibilityFromHost(
  hostModules: Pick<OfficialClientHostModules, 'evaluatePluginCompatibility' | 'readProfileVersionExemptions'>,
): ClientTargetCompatibility | undefined {
  if (hostModules.evaluatePluginCompatibility === undefined) return undefined
  return {
    evaluatePluginCompatibility: hostModules.evaluatePluginCompatibility,
    ...(hostModules.readProfileVersionExemptions === undefined
      ? {}
      : { readProfileVersionExemptions: hostModules.readProfileVersionExemptions }),
  }
}

/** The internal Client process mode: frozen B1 qualification, the real
 *  surface, or the qualification-only non-TUI answering Peer. */
export type LocalClientEntryMode = 'qualification' | 'surface' | 'peer'

/** The launcher-supplied facts one Client-only process needs. */
export interface LocalClientEntryOptions {
  /** Absolute path of the installed `@deepseek-ai/dsh/package.json`. */
  readonly dshAnchor: string
  /** Profile whose installed package table supplies the peer-resolution layer. */
  readonly profile: string
  /** Internal mode; the production default is the frozen qualification channel. */
  readonly mode: LocalClientEntryMode
  /** Surface-mode internal `--session` intent (qualified resume); absent = sessionless. */
  readonly sessionId?: string
  /** Surface-mode internal `--preset` intent (fresh-session create). */
  readonly presetId?: string
}

/** Project the authenticated record without the profile path or cookie. The
 *  schema-specific identity is projected explicitly; no field is read from the
 *  other schema's shape. */
function hostRecordForTrace(host: VerifiedLocalHost): Record<string, unknown> {
  const record = host.identity
  const shared = {
    schema: record.schema,
    scopeId: record.scopeId,
    instanceId: record.instanceId,
    hostPid: record.hostPid,
    origin: record.origin,
    protocol: record.protocol,
    bundleVersion: record.bundleVersion,
    dshVersion: record.dshVersion,
    buildId: record.buildId,
  }
  return record.schema === 1
    ? { ...shared, hostStarttime: record.hostStarttime }
    : { ...shared, hostKernelIdentity: record.hostKernelIdentity }
}

/**
 * The surface-mode telemetry sink: an owner-managed `0600` absolute JSONL file
 * under the isolated qualification work root. Terminal bytes never carry JSON
 * in surface mode, and the file never records a Cookie, token or private Host
 * profile path. The parent directory's REAL path and ownership are validated
 * before the file is opened; a symlinked target is refused.
 */
function createSurfaceRecordSink(): { emit: EntryRecordSink; close(): void } | undefined {
  const target = process.env.SPLIT_PROCESS_CLIENT_RECORD_FILE
  // Optional: a real daemon Client is launched with NO record file. The
  // surface sink is initialized only when the qualification channel explicitly
  // injects one; otherwise the caller uses a silent, non-tty observation sink.
  if (target === undefined || target === '') return undefined
  if (!isAbsolute(target)) {
    throw new Error('local client entry: the surface record file path must be absolute')
  }
  const directory = realpathSync(dirname(target))
  const directoryStats = statSync(directory)
  if (!directoryStats.isDirectory()) {
    throw new Error('local client entry: the surface record directory is not a directory')
  }
  if (process.platform === 'win32') {
    // Qualification-only Windows sink: the injected parent must already be an
    // isolated protected owner-only directory (the test harness creates it);
    // this product code never chmods/ACLs a foreign directory. The target is
    // an existing verified private regular file or an exclusively created new
    // one whose inherited ACL is proved BEFORE any record byte is written.
    if (!win32PrivateDirectorySafe(directory)) {
      throw new Error('local client entry: the surface record directory is not a private owner-only directory')
    }
    const existing = win32PrivateFileStatus(target)
    if (existing === 'unsafe') {
      throw new Error('local client entry: the surface record file is not a private regular file')
    }
    let fd: number
    let newlyCreated = false
    try {
      fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND, 0o600)
      newlyCreated = true
    } catch (error) {
      if (existing !== 'private' || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      fd = openSync(target, constants.O_WRONLY | constants.O_APPEND, 0o600)
    }
    try {
      if (!fstatSync(fd).isFile()) {
        throw new Error('local client entry: the surface record file must be a private regular file')
      }
      // An existing target was already proved private above; only a new file
      // needs its inherited private boundary checked before the first record.
      if (newlyCreated && win32PrivateFileStatus(target) !== 'private') {
        throw new Error('local client entry: the surface record file must be a private regular file')
      }
    } catch (error) {
      closeSync(fd)
      throw error
    }
    return {
      emit: record => { writeSync(fd, `${JSON.stringify(record)}\n`) },
      close: () => { closeSync(fd) },
    }
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid !== undefined && directoryStats.uid !== uid) {
    throw new Error('local client entry: the surface record directory is not owned by this process user')
  }
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
    throw new Error('local client entry: the surface record file must not be a symlink')
  }
  const fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600)
  // `openSync` honors the supplied creation mode only for a NEW file; an
  // existing broader mode is narrowed explicitly so the sink is always 0600.
  if ((fstatSync(fd).mode & 0o777) !== 0o600) fchmodSync(fd, 0o600)
  if ((fstatSync(fd).mode & 0o777) !== 0o600) {
    closeSync(fd)
    throw new Error('local client entry: the surface record file must have mode 0600')
  }
  return {
    emit: record => { writeSync(fd, `${JSON.stringify(record)}\n`) },
    close: () => { closeSync(fd) },
  }
}

/** The private v1 public-launch data channel (M6-2A). Carries ONLY the public
 *  `sessionLaunch`/`presetId` intent from the daemon Coordinator; it never
 *  carries a token, Host URL, Profile secret or exact Session id. */
const CLIENT_LAUNCH_ENVELOPE_ENV = 'SPLIT_PROCESS_CLIENT_LAUNCH_V1'
/** A hard ceiling on the decoded envelope size (plan §A4.1: 16 KiB). */
const MAX_CLIENT_LAUNCH_ENVELOPE_BYTES = 16 * 1024

/** The decoded public launch envelope. */
export interface ClientLaunchEnvelope {
  readonly sessionLaunch?: CliSessionLaunchIntent
  readonly presetId?: string
}

/** Decode ONE public launch intent, strictly: exactly the known keys, a browse
 *  with an empty query, or a lookup with a non-empty query, or a continue with
 *  no query. Every other shape fails closed before the Host is ensured. */
function decodeLaunchIntent(value: unknown): CliSessionLaunchIntent {
  if (!isRecord(value)) throw new Error('local client entry: the launch envelope sessionLaunch must be an object')
  const keys = Object.keys(value).sort()
  if (value.kind === 'browse') {
    if (keys.length !== 2 || value.query !== '') {
      throw new Error('local client entry: a browse launch is exactly { kind: "browse", query: "" }')
    }
    return { kind: 'browse', query: '' }
  }
  if (value.kind === 'lookup') {
    if (keys.length !== 2 || typeof value.query !== 'string' || value.query.trim() === '') {
      throw new Error('local client entry: a lookup launch needs exactly a non-empty "query"')
    }
    return { kind: 'lookup', query: value.query.trim() }
  }
  if (value.kind === 'continue') {
    if (keys.length !== 1) throw new Error('local client entry: a continue launch carries no query')
    return { kind: 'continue' }
  }
  throw new Error('local client entry: unknown launch envelope sessionLaunch kind')
}

/** Decode the raw envelope: bounded, valid JSON, exactly the known keys, and a
 *  validated public intent. `version` is frozen at 1. */
export function decodeClientLaunchEnvelope(raw: string): ClientLaunchEnvelope {
  if (Buffer.byteLength(raw, 'utf8') > MAX_CLIENT_LAUNCH_ENVELOPE_BYTES) {
    throw new Error('local client entry: the launch envelope exceeds 16 KiB')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error('local client entry: the launch envelope is not valid JSON', { cause: error })
  }
  if (!isRecord(parsed)) throw new Error('local client entry: the launch envelope must be a JSON object')
  for (const key of Object.keys(parsed)) {
    if (key !== 'version' && key !== 'sessionLaunch' && key !== 'presetId') {
      throw new Error(`local client entry: unexpected launch envelope key ${JSON.stringify(key)}`)
    }
  }
  if (parsed.version !== 1) throw new Error('local client entry: the launch envelope version must be 1')
  const envelope: { sessionLaunch?: CliSessionLaunchIntent; presetId?: string } = {}
  if ('sessionLaunch' in parsed) envelope.sessionLaunch = decodeLaunchIntent(parsed.sessionLaunch)
  if ('presetId' in parsed) {
    if (typeof parsed.presetId !== 'string' || parsed.presetId.trim() === '') {
      throw new Error('local client entry: the launch envelope presetId must be a non-empty string')
    }
    envelope.presetId = parsed.presetId
  }
  return envelope
}

/** Read and decode the envelope when it is present; absent otherwise. */
function readClientLaunchEnvelope(): ClientLaunchEnvelope | undefined {
  const raw = process.env[CLIENT_LAUNCH_ENVELOPE_ENV]
  return raw === undefined ? undefined : decodeClientLaunchEnvelope(raw)
}

/** The surface-mode startup intent: an explicit internal input, never a
 *  control-channel override of published behavior. The public envelope and the
 *  internal exact `SPLIT_PROCESS_CLIENT_SESSION` channel are mutually exclusive;
 *  the exact channel is what reexec and qualification use. */
export function surfaceStartupFacts(
  options: LocalClientEntryOptions,
  envelope: ClientLaunchEnvelope | undefined,
): { sessionId?: string; presetId?: string; sessionLaunch?: CliSessionLaunchIntent; handoffRestore?: 'same-host-transfer' | 'host-replacement' } {
  const sessionId = process.env.SPLIT_PROCESS_CLIENT_SESSION
  const presetId = process.env.SPLIT_PROCESS_CLIENT_PRESET
  const expectedHostInstanceId = process.env.SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID
  const rawHandoffMode = process.env.SPLIT_PROCESS_CLIENT_HANDOFF_MODE
  if (options.mode !== 'surface') {
    if (rawHandoffMode !== undefined && rawHandoffMode !== '') {
      throw new Error('local client entry: SPLIT_PROCESS_CLIENT_HANDOFF_MODE requires surface mode')
    }
    return {}
  }
  if (sessionId !== undefined && sessionId.trim() === '') {
    throw new Error('local client entry: SPLIT_PROCESS_CLIENT_SESSION must be non-empty when set')
  }
  if (presetId !== undefined && presetId.trim() === '') {
    throw new Error('local client entry: SPLIT_PROCESS_CLIENT_PRESET must be non-empty when set')
  }
  if (envelope !== undefined && sessionId !== undefined) {
    throw new Error('local client entry: the public launch envelope is mutually exclusive with the internal exact Session channel')
  }
  const hasExpectedHost = expectedHostInstanceId !== undefined && expectedHostInstanceId !== ''
  if (rawHandoffMode !== undefined && rawHandoffMode !== '') {
    if (rawHandoffMode !== 'host-replacement') {
      throw new Error(`local client entry: invalid SPLIT_PROCESS_CLIENT_HANDOFF_MODE ${JSON.stringify(rawHandoffMode)}; expected "host-replacement"`)
    }
    if (!hasExpectedHost) {
      throw new Error('local client entry: SPLIT_PROCESS_CLIENT_HANDOFF_MODE=host-replacement requires SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID')
    }
  }
  const effectivePreset = envelope?.presetId !== undefined
    ? envelope.presetId
    : presetId === undefined || presetId === ''
      ? undefined
      : presetId
  return {
    ...(sessionId === undefined || sessionId === '' ? {} : { sessionId }),
    ...(effectivePreset === undefined ? {} : { presetId: effectivePreset }),
    ...(envelope?.sessionLaunch === undefined ? {} : { sessionLaunch: envelope.sessionLaunch }),
    // A real reexec child always carries the expected Host instance. The
    // absence of the new internal mode keeps the historical same-Host claim
    // transfer; host-replacement is a fresh open against the successor.
    ...(hasExpectedHost
      ? { handoffRestore: rawHandoffMode === 'host-replacement' ? 'host-replacement' as const : 'same-host-transfer' as const }
      : {}),
  }
}

/** One validated replacement Client package (a real installed/side-by-side root). */
export interface ClientReexecTarget {
  readonly packageRoot: string
  readonly entry: string
  readonly buildId: string
  readonly bundleVersion: string
  /** Whether the replacement artifact consumes the v1 OSC 7577 handoff. */
  readonly programResumeHandoff: boolean
  /** Whether the replacement artifact consumes the v2 managed-overlay handoff. */
  readonly programResumeManagedOverlayHandoff: boolean
  /** Whether the target explicitly implements replacement-Host recovery. */
  readonly hostReplacementHandoff: boolean
}

/** The one-shot facts handed to the replacement Client OS process. */
export interface ClientReexecIntent {
  readonly expectedInstanceId: string
  readonly sessionId?: string
  readonly dshAnchor: string
  readonly profile: string
  readonly dshVersion: string
  readonly targetPackageRoot: string
  readonly targetEntry: string
  readonly targetBuildId: string
  readonly targetBundleVersion: string
  /** Whether the replacement artifact consumes the v1 OSC 7577 handoff. */
  readonly targetProgramResumeHandoff?: boolean
  /** Whether the replacement artifact consumes the v2 managed-overlay handoff. */
  readonly targetProgramResumeManagedOverlayHandoff?: boolean
  /** Internal host-replacement semantics; absent keeps the old same-Host transfer. */
  readonly handoffMode?: 'host-replacement'
}

const CLIENT_PACKAGE_NAME = '@xmoon76/dsh-pi-tui'
/** The DSH runtime package checked in target manifests (`peerDependencies` / legacy `devDependencies`). */
const DSH_PIN_PACKAGE = '@deepseek-ai/dsh-agent'
const INSTANCE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
/** A restored handoff child is an ordinary running Client from this point on. */
let startupHandoffRestoredInProcess = false
/**
 * Environment that belongs to the OLD Client's qualification/fault-injection
 * surface only. A replacement Client must not inherit a second SIGUSR2 probe,
 * a stale hold barrier or a one-shot fault injection: those are not handoff
 * state and would corrupt the new process.
 */
const OLD_CLIENT_ENVIRONMENT = [
  'SPLIT_PROCESS_CLIENT_HANDOFF_MODE',
  'SPLIT_PROCESS_CLIENT_REEXEC_PROBE',
  'SPLIT_PROCESS_CLIENT_REEXEC_TARGET_PACKAGE_ROOT',
  'SPLIT_PROCESS_CLIENT_REEXEC_CHILD_FAILURE',
  'SPLIT_PROCESS_CLIENT_HMR_PROBE',
  'SPLIT_PROCESS_CLIENT_PRIVATE_RPC_PROOF',
  'SPLIT_PROCESS_CLIENT_HOLD_ASSEMBLY',
  'SPLIT_PROCESS_CLIENT_HOLD_BEFORE_START',
  'SPLIT_PROCESS_CLIENT_HOLD_STARTUP_GATE',
  'SPLIT_PROCESS_CLIENT_FORCE_FAILURE',
  'SPLIT_PROCESS_CLIENT_FORCE_STARTUP_FATAL',
  'SPLIT_PROCESS_CLIENT_FORCE_REFRESH_UNRESPONSIVE_ONCE',
  'SPLIT_PROCESS_CLIENT_DROP_PROMPT_ACK',
  'SPLIT_PROCESS_CLIENT_OMIT_COOKIE',
] as const

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Observe Error identity without a hostile Proxy `getPrototypeOf` trap escaping. */
function isErrorValue(value: unknown): value is Error {
  try {
    return value instanceof Error
  } catch {
    return false
  }
}

/** Observe LocalScopeError identity through the same safe boundary. */
function isLocalScopeErrorValue(value: unknown): value is LocalScopeError {
  try {
    return value instanceof LocalScopeError
  } catch {
    return false
  }
}

/**
 * Merge the stop coordinator's cleanup errors into the ONE primary error that
 * the incident file records. The terminal classification keeps the original
 * failure; only the artifact needs the cleanup cause chain.
 */
export function clientFatalPrimaryWithCleanup(failure: unknown, cleanupErrors: readonly unknown[]): Error {
  const primary = isErrorValue(failure) ? failure : new Error(safeErrorMessage(failure))
  if (cleanupErrors.length === 0) return primary
  try {
    let merged = primary
    for (const cleanupError of cleanupErrors) merged = mergeCause(merged, cleanupError)
    return merged
  } catch {
    // A frozen/non-extensible primary cannot take a cause without mutating the
    // caller's error. Fall back to a fresh root that still names the original
    // failure and every cleanup failure; the original classification stays on
    // the separately passed `failure`.
    const root = new Error(safeErrorMessage(failure))
    if (isErrorValue(failure)) {
      try {
        root.name = failure.name
        root.stack = failure.stack
        const code = (failure as { code?: unknown }).code
        if (typeof code === 'string') (root as { code?: string }).code = code
      } catch {
        // Best effort: the message plus cleanup causes are the required facts.
      }
    }
    root.cause = new AggregateError([failure, ...cleanupErrors], 'local client entry: fatal failure with cleanup causes')
    return root
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether the installed target manifest implements the v1 Client handoff. */
function clientHandoffCapability(manifest: Record<string, unknown>): boolean {
  const capabilities = manifest.dshPiTuiInternalCapabilities
  return isRecord(capabilities) && capabilities.osc7577ClientHandoff === 1
}

/** Whether the installed target manifest implements the v2 managed-overlay handoff. */
function clientManagedOverlayHandoffCapability(manifest: Record<string, unknown>): boolean {
  const capabilities = manifest.dshPiTuiInternalCapabilities
  return isRecord(capabilities) && capabilities.osc7577ManagedOverlayHandoff === 1
}

/** Whether the installed target explicitly understands host-replacement mode. */
function hostReplacementHandoffCapability(manifest: Record<string, unknown>): boolean {
  const capabilities = manifest.dshPiTuiInternalCapabilities
  return isRecord(capabilities) && capabilities.hostReplacementClientHandoff === 1
}

let defaultClientTargetCompatibility: ClientTargetCompatibility | null | undefined

function loadDefaultClientTargetCompatibility(): ClientTargetCompatibility | undefined {
  if (defaultClientTargetCompatibility !== undefined) {
    return defaultClientTargetCompatibility ?? undefined
  }
  try {
    const appBoot = createRequire(import.meta.url)('@deepseek-ai/dsh-app-boot') as Record<string, unknown>
    if (typeof appBoot.evaluatePluginCompatibility === 'function') {
      defaultClientTargetCompatibility = {
        evaluatePluginCompatibility: appBoot.evaluatePluginCompatibility as ClientTargetCompatibility['evaluatePluginCompatibility'],
        ...(typeof appBoot.readProfileVersionExemptions === 'function'
          ? { readProfileVersionExemptions: appBoot.readProfileVersionExemptions as ClientTargetCompatibility['readProfileVersionExemptions'] }
          : {}),
      }
      return defaultClientTargetCompatibility
    }
  } catch {
    // Fall through and fail closed when no official compatibility evaluator is reachable.
  }
  defaultClientTargetCompatibility = null
  return undefined
}

function manifestDeclaresOfficialDshRequirements(manifest: Record<string, unknown>): boolean {
  if (isRecord(manifest.engines) && Object.hasOwn(manifest.engines, 'dsh')) return true
  if (isRecord(manifest.peerDependencies)) {
    for (const key of Object.keys(manifest.peerDependencies)) {
      if (key === '@deepseek-ai/dsh' || key.startsWith('@deepseek-ai/dsh-')) return true
    }
  }
  return false
}

function targetManifestSupportsDshVersion(
  manifest: Record<string, unknown>,
  dshVersion: string,
  options?: {
    readonly profileDir?: string
    readonly compatibility?: ClientTargetCompatibility
  },
): boolean {
  if (!manifestDeclaresOfficialDshRequirements(manifest)) {
    const devDependencies = manifest.devDependencies
    return isRecord(devDependencies) && devDependencies[DSH_PIN_PACKAGE] === dshVersion
  }
  const compatibility = options?.compatibility ?? loadDefaultClientTargetCompatibility()
  if (compatibility === undefined) return false
  try {
    const exemptions = options?.profileDir !== undefined && compatibility.readProfileVersionExemptions !== undefined
      ? compatibility.readProfileVersionExemptions(options.profileDir)
      : {}
    const issue = compatibility.evaluatePluginCompatibility(manifest, exemptions, dshVersion)
    return issue === undefined || issue.exempted === true
  } catch {
    return false
  }
}

/**
 * Validate one replacement Client package root and derive its production build
 * fingerprint. The same checks apply to the package currently installed in the
 * official profile and to the qualification-only side-by-side root override.
 */
export function inspectClientReexecTarget(
  packageRoot: string,
  dshVersion: string,
  options?: {
    readonly profileDir?: string
    readonly compatibility?: ClientTargetCompatibility
  },
): ClientReexecTarget {
  if (!isAbsolute(packageRoot)) throw new Error('local client reexec: the target package root must be absolute')
  let root: string
  try {
    root = realpathSync(packageRoot)
  } catch (error) {
    throw new Error('local client reexec: the target package root is not readable', { cause: error })
  }
  if (!lstatSync(root).isDirectory()) throw new Error('local client reexec: the target package root is not a directory')
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as unknown
  } catch (error) {
    throw new Error('local client reexec: the target package manifest is not readable JSON', { cause: error })
  }
  if (!isRecord(manifest) || manifest.name !== CLIENT_PACKAGE_NAME) {
    throw new Error(`local client reexec: the target package is not ${CLIENT_PACKAGE_NAME}`)
  }
  if (typeof manifest.version !== 'string' || manifest.version === '') {
    throw new Error('local client reexec: the target package manifest has no version')
  }
  if (!targetManifestSupportsDshVersion(manifest, dshVersion, options)) {
    throw new Error('local client reexec: the target package is pinned to a different DSH runtime')
  }
  // The named entry keeps `<root>/dist/local-client.mjs` as the INVOKED path;
  // the replacement Client locates its package root from that path, so a legal
  // dist/entry symlink still resolves this exact package root.
  const entry = join(root, 'dist', 'local-client.mjs')
  let realEntry: string
  try {
    realEntry = realpathSync(entry)
  } catch (error) {
    throw new Error('local client reexec: the target package has no Client entry', { cause: error })
  }
  if (!lstatSync(realEntry).isFile()) {
    throw new Error('local client reexec: the target Client entry must resolve to a regular file')
  }
  let entryRoot: string
  try {
    entryRoot = installedPackageRootFromEntry(pathToFileURL(entry).href)
  } catch (error) {
    throw new Error('local client reexec: the target Client entry cannot locate its installed package root', { cause: error })
  }
  if (entryRoot !== root) {
    throw new Error('local client reexec: the target Client entry resolves a different installed package root')
  }
  return {
    packageRoot: root,
    entry,
    buildId: computeBuildId(root, dshVersion),
    bundleVersion: manifest.version,
    programResumeHandoff: clientHandoffCapability(manifest),
    programResumeManagedOverlayHandoff: clientManagedOverlayHandoffCapability(manifest),
    hostReplacementHandoff: hostReplacementHandoffCapability(manifest),
  }
}

/** Resolve the replacement package through the ACTIVE official profile. */
export function resolveProfileInstalledClientTarget(
  profileDir: string,
  dshVersion: string,
  compatibility?: ClientTargetCompatibility,
): ClientReexecTarget {
  let manifestPath: string
  try {
    manifestPath = createRequire(join(profileDir, 'package.json')).resolve(`${CLIENT_PACKAGE_NAME}/package.json`)
  } catch (error) {
    throw new Error(`local client reexec: the active profile does not resolve the installed ${CLIENT_PACKAGE_NAME}`, { cause: error })
  }
  return inspectClientReexecTarget(dirname(manifestPath), dshVersion, {
    profileDir,
    ...(compatibility === undefined ? {} : { compatibility }),
  })
}

/** The exact preflight of one reexec request. Pure: no Client resource is released. */
export interface PrepareClientReexecOptions {
  readonly status: LocalClientStatus
  readonly verifiedHostInstanceId: string
  readonly profileDir: string
  readonly dshAnchor: string
  readonly profile: string
  readonly dshVersion: string
  /** The RUNNING Client build fingerprint (`scope.buildId`), compared with the
   *  resolved replacement target so the same installed build is never swapped
   *  for itself. */
  readonly currentBuildId: string
  /** Qualification-only side-by-side root, already a legal installed package. */
  readonly targetPackageRootOverride?: string
  /** Official DSH compatibility evaluator loaded from the running install anchor. */
  readonly compatibility?: ClientTargetCompatibility
  /** Whether the Client root still holds a REAL bound main-surface claim for
   *  the captured Session. A reexec may only promise a claim the child can
   *  prove a transfer from; without it the old Client keeps running. */
  hasMainSurfaceClaim(sessionId: string): boolean
}

/**
 * One typed preflight refusal. The reason is the process-owned vocabulary the
 * command layer maps onto a fixed user notice; the message is the diagnostic
 * detail (never surfaced verbatim by the command).
 */
export class ClientReexecRefusal extends Error {
  readonly reason: ClientReloadProcessRefusal

  constructor(reason: ClientReloadProcessRefusal, message: string) {
    super(message)
    this.name = 'ClientReexecRefusal'
    this.reason = reason
  }
}

export function prepareClientReexec(options: PrepareClientReexecOptions): ClientReexecIntent {
  const { status } = options
  if (status.transport !== 'connected') throw new ClientReexecRefusal('not-ready', 'local client reexec: the Client transport is not connected')
  if (status.surfaceMounted !== true) throw new ClientReexecRefusal('not-ready', 'local client reexec: the Client surface is not mounted')
  const host = status.host
  if (host === undefined) throw new ClientReexecRefusal('not-ready', 'local client reexec: the Client has no authenticated Host identity')
  if (host.instanceId !== options.verifiedHostInstanceId) {
    throw new ClientReexecRefusal('not-ready', 'local client reexec: the live Host is not the authenticated Host instance')
  }
  let sessionId: string | undefined
  if (status.sessionOpen) {
    const open = status.openSessionId
    if (open === undefined || open === '') {
      throw new ClientReexecRefusal('not-ready', 'local client reexec: the open Session has no authoritative id')
    }
    sessionId = open
    if (!options.hasMainSurfaceClaim(sessionId)) {
      throw new ClientReexecRefusal('not-ready', 'local client reexec: the open Session has no current main-surface claim')
    }
  }
  const target = options.targetPackageRootOverride === undefined
    ? resolveProfileInstalledClientTarget(options.profileDir, options.dshVersion, options.compatibility)
    : inspectClientReexecTarget(options.targetPackageRootOverride, options.dshVersion, {
        profileDir: options.profileDir,
        ...(options.compatibility === undefined ? {} : { compatibility: options.compatibility }),
      })
  // The installed package IS this running build: a replacement would change
  // nothing, so this is a truthful refusal instead of a pointless process swap.
  // The comparison uses the SAME production fingerprint the replacement child
  // is verified against — never an npm version guess or an install timestamp.
  if (target.buildId === options.currentBuildId) {
    throw new ClientReexecRefusal('already-current', 'local client reexec: the installed Client already runs this build')
  }
  return {
    expectedInstanceId: host.instanceId,
    ...(sessionId === undefined ? {} : { sessionId }),
    dshAnchor: options.dshAnchor,
    profile: options.profile,
    dshVersion: options.dshVersion,
    targetPackageRoot: target.packageRoot,
    targetEntry: target.entry,
    targetBuildId: target.buildId,
    targetBundleVersion: target.bundleVersion,
    targetProgramResumeHandoff: target.programResumeHandoff,
    targetProgramResumeManagedOverlayHandoff: target.programResumeManagedOverlayHandoff,
  }
}

/**
 * Which entry raised ONE reexec request. The source is part of the request
 * contract because it decides TARGET RESOLUTION: only the internal
 * qualification probe may use the side-by-side package override; the user's
 * manual `/reload-client` always resolves the ACTIVE PROFILE installation,
 * even when both entries live in the same process.
 */
export type ClientReexecRequestSource = 'manual' | 'qualification'

/** The one-shot request latch and its decision order (status -> preflight -> stop). */
export interface ClientReexecRequestOptions {
  /** The CURRENT Client status; `undefined` before the handle is ready. */
  status(): LocalClientStatus | undefined
  /** Prepare the ONE intent for THIS source; only `qualification` may use the
   *  side-by-side target override. */
  prepare(status: LocalClientStatus, source: ClientReexecRequestSource): ClientReexecIntent
  requestStop(code: number): void
  emit(record: Record<string, unknown>): void
  onAccepted?(intent: ClientReexecIntent): void
  /** False once the ONE stop coordinator already owns shutdown. */
  canRequest?(): boolean
}

export interface ClientReexecRequestHandler {
  /**
   * The ONE synchronous request entry. `source` is the calling entry's own
   * identity and is forwarded to the preflight unchanged. It reports the
   * process preflight's decision so a command handler can publish a fixed user
   * notice; the qualification SIGUSR2 probe ignores the result.
   */
  request(source: ClientReexecRequestSource): ClientReloadRequestResult
  readonly intent: ClientReexecIntent | undefined
}

/**
 * The ONLY reexec request path. The first accepted request latches one intent
 * and asks the existing stop coordinator for a normal exit; later requests are
 * observable no-ops. A rejected preflight leaves the Client running and
 * unlatched, so a later explicit request may retry a different target. The ONE
 * latch is shared by both sources; only the target resolution differs.
 */
export function createClientReexecRequestHandler(options: ClientReexecRequestOptions): ClientReexecRequestHandler {
  let intent: ClientReexecIntent | undefined
  return {
    request(source: ClientReexecRequestSource): ClientReloadRequestResult {
      if (intent !== undefined) {
        options.emit({ m4r: 'handoff-request-ignored', processRole: 'client', pid: process.pid, reason: 'already-requested' })
        return { kind: 'refused', reason: 'stopping' }
      }
      if (options.canRequest?.() === false) {
        options.emit({ m4r: 'handoff-request-ignored', processRole: 'client', pid: process.pid, reason: 'stopping' })
        return { kind: 'refused', reason: 'stopping' }
      }
      const status = options.status()
      if (status === undefined) {
        options.emit({ m4r: 'handoff-request-ignored', processRole: 'client', pid: process.pid, reason: 'not-ready' })
        return { kind: 'refused', reason: 'not-ready' }
      }
      let prepared: ClientReexecIntent
      try {
        prepared = options.prepare(status, source)
      } catch (error) {
        options.emit({
          m4r: 'handoff-request-rejected',
          processRole: 'client',
          pid: process.pid,
          error: failureMessage(error),
        })
        return {
          kind: 'refused',
          reason: error instanceof ClientReexecRefusal ? error.reason : 'target-invalid',
        }
      }
      intent = prepared
      try {
        options.onAccepted?.(prepared)
      } catch (error) {
        // The accepted hook failed before the stop request: release the latch
        // so a later request can retry instead of being refused as stopping.
        intent = undefined
        throw error
      }
      options.emit({
        m4r: 'handoff-requested',
        processRole: 'client',
        pid: process.pid,
        source,
        expectedHostInstanceId: prepared.expectedInstanceId,
        ...(prepared.sessionId === undefined ? {} : { sessionId: prepared.sessionId }),
        targetBuildId: prepared.targetBuildId,
        targetBundleVersion: prepared.targetBundleVersion,
      })
      options.requestStop(0)
      return { kind: 'accepted' }
    },
    get intent(): ClientReexecIntent | undefined {
      return intent
    },
  }
}

/** Build the environment of the ONE replacement Client child. */
export function targetSupportsProgramResume(
  intent: ClientReexecIntent,
  capability: ProgramResumeCapability,
): boolean {
  return capability.facts.version === 2
    ? intent.targetProgramResumeManagedOverlayHandoff === true
    : intent.targetProgramResumeHandoff === true
}

/** Retire the old supervisor record when an accepted reload target cannot
 *  consume the current handoff version; never downgrade v2 to v1. */
export function applyAcceptedReloadProgramResume(
  accepted: ClientReexecIntent,
  programResumeHandle: Pick<ProgramResumeClientHandle, 'forReexec' | 'unsupportedReloadAccepted'> | undefined,
): void {
  const currentProgramResume = programResumeHandle?.forReexec()
  const supported = currentProgramResume !== undefined
    ? targetSupportsProgramResume(accepted, currentProgramResume)
    : accepted.targetProgramResumeHandoff === true
  if (!supported) programResumeHandle?.unsupportedReloadAccepted()
}

/** The dependencies of the synchronous accepted-reload hook. */
export interface ClientReexecAcceptedContext {
  readonly captureRecoveryOnce: () => ClientRecoveryCapture | undefined
  readonly holdSessionForHandoff: (sessionId: string) => boolean
  readonly accept: (intent: ClientReexecIntent, recovery: ClientFatalReportContext) => void
  readonly programResumeHandle?: Pick<ProgramResumeClientHandle, 'forReexec' | 'unsupportedReloadAccepted'>
}

/** Build the ONE accepted-reload hook: commit recovery facts, prove the main
 *  Surface claim, and retire an incompatible program-resume record. */
export function createClientReexecAcceptedHandler(
  context: ClientReexecAcceptedContext,
): (accepted: ClientReexecIntent) => void {
  return (accepted: ClientReexecIntent): void => {
    const captured = context.captureRecoveryOnce()
    const target: ClientRecoveryTarget = accepted.sessionId === undefined
      ? captured?.target.kind === 'sessionless' ? captured.target : { kind: 'sessionless' }
      : !canonicalFullSessionId(accepted.sessionId)
        ? { kind: 'unknown' }
        : {
            kind: 'committed',
            sessionId: accepted.sessionId,
            ...(captured?.target.kind === 'committed'
              && captured.target.sessionId === accepted.sessionId
              && captured.target.title !== undefined
              ? { title: captured.target.title }
              : {}),
          }
    // The synchronous accepted hook runs BEFORE the stop request: hold the
    // exact main-view claims across the parent teardown so the child can prove
    // the handoff transfer. The preflight read the same bound claim in the same
    // synchronous call stack, so a failure here is an invariant break.
    if (accepted.sessionId !== undefined && !context.holdSessionForHandoff(accepted.sessionId)) {
      throw new Error('local client reexec: the open Session claim disappeared between preflight and acceptance')
    }
    context.accept(accepted, { target })
    // A replacement that cannot consume the current handoff must not leave the
    // old supervisor record pointing at a Session the old build can no longer
    // report. This runs at ACCEPTANCE while the old surface still owns the TTY;
    // refused/already-current reloads never clear.
    applyAcceptedReloadProgramResume(accepted, context.programResumeHandle)
  }
}

export function createClientReexecChildEnvironment(
  intent: ClientReexecIntent,
  source: NodeJS.ProcessEnv = process.env,
  programResume?: ProgramResumeCapability,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source }
  const injectedFailure = source.SPLIT_PROCESS_CLIENT_REEXEC_CHILD_FAILURE
  for (const name of OLD_CLIENT_ENVIRONMENT) delete env[name]
  // The capability is process-private state, never inherited by a replacement
  // that cannot consume it. It is re-injected explicitly below only after the
  // target manifest and the accepted reload both proved the matching contract.
  scrubProgramResumeEnvironment(env)
  // A handoff never creates a fresh Session through a preset.
  delete env.SPLIT_PROCESS_CLIENT_PRESET
  // The public launch envelope is consumed by the ORIGINAL Client only; a
  // replacement Client resumes the confirmed exact Session instead, so the
  // envelope must never ride the handoff (it would re-run lookup/-c).
  delete env.SPLIT_PROCESS_CLIENT_LAUNCH_V1
  env.SPLIT_PROCESS_CLIENT_MODE = 'surface'
  env.SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID = intent.expectedInstanceId
  if (intent.handoffMode === 'host-replacement') {
    env.SPLIT_PROCESS_CLIENT_HANDOFF_MODE = 'host-replacement'
  }
  env.SPLIT_PROCESS_DSH_ANCHOR = intent.dshAnchor
  env.SPLIT_PROCESS_PROFILE = intent.profile
  if (intent.sessionId === undefined) delete env.SPLIT_PROCESS_CLIENT_SESSION
  else env.SPLIT_PROCESS_CLIENT_SESSION = intent.sessionId
  if (programResume !== undefined && targetSupportsProgramResume(intent, programResume)) {
    applyProgramResumeChildEnvironment(env, programResume)
  }
  // Test-only child fault injection: only the replacement child receives the
  // existing injection variable, never the old Client and never a later child.
  if (injectedFailure !== undefined && injectedFailure !== '') env.SPLIT_PROCESS_CLIENT_FORCE_FAILURE = injectedFailure
  return env
}

/** The real-exit result of the ONE replacement Client child. */
export interface ClientReexecChildExit {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}

/** Spawn the replacement Client on the SAME inherited terminal and await its exit. */
async function spawnClientReexecChild(
  entry: string,
  env: NodeJS.ProcessEnv,
  onSpawned: (child: ReexecChildHandle) => void,
): Promise<ClientReexecChildExit> {
  const child = spawn(process.execPath, [entry], {
    cwd: process.cwd(),
    env,
    stdio: 'inherit',
    detached: false,
  })
  onSpawned({ kill: signal => child.kill(signal) })
  return await new Promise<ClientReexecChildExit>((resolve, reject) => {
    let settled = false
    child.once('error', error => {
      if (settled) return
      settled = true
      reject(error)
    })
    child.once('exit', (code, signal) => {
      if (settled) return
      settled = true
      resolve({ code, signal })
    })
  })
}

function clientReexecExitCode(exit: ClientReexecChildExit): number {
  if (exit.code !== null) return exit.code
  if (exit.signal === null) return 1
  const number = (osConstants.signals as Record<string, number | undefined>)[exit.signal]
  return number === undefined ? 1 : 128 + number
}

/** The one replacement child as seen by the waiting parent. */
export interface ReexecChildHandle {
  kill(signal: NodeJS.Signals): boolean
}

/**
 * Route one termination signal while a handoff is pending or already waiting.
 * With no handoff, return false so the existing stop coordinator keeps owning
 * the normal exit. A running replacement child receives the SAME signal; a
 * handoff accepted but not yet spawned is cancelled instead of silently
 * ignoring the signal. The old Client never starts a second stop.
 */
export function routeReexecTermination(
  handoffAccepted: boolean,
  child: ReexecChildHandle | undefined,
  signal: NodeJS.Signals,
  cancelPending: () => void,
): boolean {
  if (!handoffAccepted) return false
  if (child !== undefined) {
    child.kill(signal)
    return true
  }
  cancelPending()
  return true
}

/** The one Client shutdown tail: the mode-held seat close and the complete stop precede any child spawn. */
export interface ClientAutomaticRecoveryRequest {
  readonly scope: LocalDiscoveryScope
  readonly profileDir: string
  readonly dshAnchor: string
  readonly profile: string
  readonly oldHost: LocalInstanceRecord
  readonly target: ClientRecoveryTarget
  readonly failure: unknown
}

/** One fatal-report request emitted by the shutdown tail. */
export interface ClientShutdownFatalReport {
  readonly failure: unknown
  readonly isHandoff: boolean
  readonly recovery: ClientFatalReportContext
  readonly causes?: readonly unknown[]
}

export interface ClientEntryShutdownOptions {
  readonly seat: ProcessSeat
  readonly reexec?: {
    readonly intent?: ClientReexecIntent
    readonly automatic?: ClientAutomaticRecoveryRequest
    readonly teardownSucceeded: boolean
    /** The admitted old-Client capability, forwarded only to a v1 target. */
    readonly programResume?: ProgramResumeCapability
    /**
     * Live pre-spawn cancellation latch. It is read AFTER the seat close (a
     * no-op for `surface`), so a termination signal arriving while that close
     * is pending is observed.
     */
    readonly cancelled?: () => boolean
    readonly recovery?: ClientFatalReportContext
  }
  readonly profileDir?: string
  /** Official DSH compatibility evaluator loaded from the running install anchor. */
  readonly compatibility?: ClientTargetCompatibility
  readonly emit: EntryRecordSink
  readonly stderr: (line: string) => void
  /** Production fatal reporter; direct tail tests may keep the concise fallback. */
  readonly reportFatal?: (report: ClientShutdownFatalReport) => string
  /** Optional discovery seam for deterministic tail tests. */
  readonly observeReplacementHost?: typeof observeReplacementHost
  /** Observe the spawned child so a waiting parent can forward signals. */
  readonly onChildSpawned?: (child: ReexecChildHandle) => void
  /** Narrow test seam; production spawns the real replacement process. */
  readonly spawnChild?: (
    entry: string,
    env: NodeJS.ProcessEnv,
    onSpawned: (child: ReexecChildHandle) => void,
  ) => Promise<ClientReexecChildExit>
}

/**
 * Finish the ONE Client process: release the process seat this mode actually
 * holds (qualification) or close the no-op seat, and only after a fully
 * successful teardown re-validate the replacement package and run the child.
 * A failed teardown, seat close, target re-check or spawn never starts C1 and
 * never touches the Host. Returns the replacement exit code when a handoff was
 * requested, otherwise `undefined`.
 */
export async function finishClientEntryShutdown(options: ClientEntryShutdownOptions): Promise<number | undefined> {
  let seatClosed = false
  let seatCloseError: unknown
  try {
    await options.seat.close()
    seatClosed = true
  } catch (error) {
    seatCloseError = error
    options.emit({
      m4a0: 'cleanup-failure',
      processRole: 'client',
      phase: 'shutdown',
      pid: process.pid,
      step: 'client-seat',
      error: failureMessage(error),
    })
  }
  const reexec = options.reexec
  if (reexec === undefined) return seatClosed ? undefined : 1
  const manual = reexec.intent
  const automatic = reexec.automatic
  if ((manual === undefined) === (automatic === undefined)) {
    throw new Error('local client entry: a handoff tail requires exactly one request source')
  }
  const cancelled = (): boolean => reexec.cancelled?.() === true
  const cancellationError = (): Error =>
    new Error('local client entry: the Client handoff was cancelled by a termination signal')
  const emitFailure = (phase: string, error: unknown, expectedHostInstanceId?: string): void => {
    options.emit({
      m4r: 'handoff-failed',
      processRole: 'client',
      pid: process.pid,
      phase,
      ...(expectedHostInstanceId === undefined ? {} : { expectedHostInstanceId }),
      error: failureMessage(error),
    })
  }
  const manualRecovery: ClientFatalReportContext = reexec.recovery ?? (manual === undefined
    ? { target: automatic!.target }
    : manual.sessionId === undefined
      ? { target: { kind: 'sessionless' } }
      : canonicalFullSessionId(manual.sessionId)
        ? { target: { kind: 'committed', sessionId: manual.sessionId } }
        : { target: { kind: 'unknown' } })
  const reportManualFailure = (failure: unknown, phase: string): void => {
    emitFailure(phase, failure, manual!.expectedInstanceId)
    const line = options.reportFatal?.({ failure, isHandoff: true, recovery: manualRecovery })
      ?? handoffStartupFailureLine(failure)
    options.stderr(line)
  }
  const reportAutomaticFailure = (
    detail: string,
    phase: string,
    tailFailure: unknown,
    extras: { readonly hostDiagnostics?: boolean; readonly oldHostConfirmedStopped?: boolean } = {},
  ): void => {
    emitFailure(phase, tailFailure, automatic!.oldHost.instanceId)
    const recovery: ClientFatalReportContext = {
      target: automatic!.target,
      automatic: { kind: 'failed', detail },
      hostRestartHint: false,
      ...(extras.hostDiagnostics === true ? { hostDiagnostics: true } : { hostDiagnostics: false }),
      ...(extras.oldHostConfirmedStopped === undefined
        ? {}
        : { oldHostConfirmedStopped: extras.oldHostConfirmedStopped }),
    }
    const line = options.reportFatal?.({
      failure: automatic!.failure,
      isHandoff: false,
      recovery,
      causes: [tailFailure],
    }) ?? handoffStartupFailureLine(tailFailure)
    options.stderr(line)
  }
  if (cancelled()) {
    const reason = cancellationError()
    if (manual !== undefined) reportManualFailure(reason, 'cancelled')
    else reportAutomaticFailure('the handoff was cancelled by a termination signal', 'cancelled', reason)
    return 1
  }
  if (!seatClosed) {
    const reason = new Error('local client entry: the previous Client seat did not close')
    if (manual !== undefined) reportManualFailure(reason, 'teardown')
    else reportAutomaticFailure('the previous Client seat did not close', 'teardown', seatCloseError ?? reason)
    return 1
  }
  if (!reexec.teardownSucceeded) {
    const reason = new Error('local client entry: the previous Client teardown did not complete')
    if (manual !== undefined) reportManualFailure(reason, 'teardown')
    else reportAutomaticFailure('the previous Client teardown did not complete', 'teardown', reason)
    return 1
  }
  let effectiveIntent: ClientReexecIntent
  if (automatic !== undefined) {
    options.stderr('Host publication changed; waiting for a replacement in this Profile (up to 60s).')
    const discover = options.observeReplacementHost ?? observeReplacementHost
    let candidate: LocalInstanceRecord
    try {
      candidate = await discover({
        scope: automatic.scope,
        previous: automatic.oldHost,
        cancelled,
      })
    } catch (error) {
      if (cancelled()) {
        const reason = cancellationError()
        reportAutomaticFailure('the handoff was cancelled by a termination signal', 'cancelled', reason)
      } else {
        let detail = 'the replacement Host could not be verified'
        const hostDiagnostics = isLocalScopeErrorValue(error)
        let oldHostConfirmedStopped: boolean | undefined
        if (error instanceof LocalHostReplacementObservationError) {
          oldHostConfirmedStopped = error.observation === 'no-successor'
          detail = error.observation === 'old-host-alive'
            ? 'the previous Host was still running; Host replacement was not confirmed within 60s'
            : 'no successor Host became available within 60s'
        } else if (isLocalScopeErrorValue(error)) {
          if (error.code === 'HOST_PROTOCOL_INCOMPATIBLE') {
            detail = 'the replacement Host uses a different local protocol or DSH runtime'
          } else if (error.code === 'PROCESS_STARTTIME_UNAVAILABLE') {
            detail = 'the Host process identity could not be verified'
          } else if (error.code === 'LOCAL_FILE_UNSAFE' || error.code === 'HOST_IDENTITY_MISMATCH') {
            detail = 'the Host publication could not be read safely'
          }
        }
        reportAutomaticFailure(detail, 'waiting', error, { hostDiagnostics, oldHostConfirmedStopped })
      }
      return 1
    }
    if (cancelled()) {
      reportAutomaticFailure('the handoff was cancelled by a termination signal', 'cancelled', cancellationError())
      return 1
    }
    let target: ClientReexecTarget
    try {
      target = resolveProfileInstalledClientTarget(automatic.profileDir, automatic.scope.dshVersion, options.compatibility)
    } catch (error) {
      reportAutomaticFailure(
        'the installed Client target is invalid or could not be read',
        'target',
        error,
        { hostDiagnostics: false },
      )
      return 1
    }
    if (target.hostReplacementHandoff !== true) {
      reportAutomaticFailure(
        'the installed Client does not support automatic Host replacement',
        'target',
        new Error('local client reexec: the installed Client does not advertise hostReplacementClientHandoff'),
        { hostDiagnostics: false },
      )
      return 1
    }
    if (cancelled()) {
      reportAutomaticFailure('the handoff was cancelled by a termination signal', 'cancelled', cancellationError())
      return 1
    }
    effectiveIntent = {
      expectedInstanceId: candidate.instanceId,
      ...(automatic.target.kind === 'committed' ? { sessionId: automatic.target.sessionId } : {}),
      dshAnchor: automatic.dshAnchor,
      profile: automatic.profile,
      dshVersion: automatic.scope.dshVersion,
      targetPackageRoot: target.packageRoot,
      targetEntry: target.entry,
      targetBuildId: target.buildId,
      targetBundleVersion: target.bundleVersion,
      targetProgramResumeHandoff: target.programResumeHandoff,
      targetProgramResumeManagedOverlayHandoff: target.programResumeManagedOverlayHandoff,
      handoffMode: 'host-replacement',
    }
  } else {
    let target: ClientReexecTarget
    try {
      target = inspectClientReexecTarget(manual!.targetPackageRoot, manual!.dshVersion, {
        ...(options.profileDir === undefined ? {} : { profileDir: options.profileDir }),
        ...(options.compatibility === undefined ? {} : { compatibility: options.compatibility }),
      })
    } catch (error) {
      reportManualFailure(error, 'target')
      return 1
    }
    if (target.buildId !== manual!.targetBuildId
      || target.entry !== manual!.targetEntry
      || target.programResumeHandoff !== (manual!.targetProgramResumeHandoff === true)
      || target.programResumeManagedOverlayHandoff !== (manual!.targetProgramResumeManagedOverlayHandoff === true)) {
      const changed = new Error('local client reexec: the replacement Client package changed between the preflight and the spawn')
      reportManualFailure(changed, 'target')
      return 1
    }
    effectiveIntent = manual!
  }
  if (cancelled()) {
    const reason = cancellationError()
    if (manual !== undefined) reportManualFailure(reason, 'cancelled')
    else reportAutomaticFailure('the handoff was cancelled by a termination signal', 'cancelled', reason)
    return 1
  }
  const spawnChild = options.spawnChild ?? spawnClientReexecChild
  let exit: ClientReexecChildExit
  try {
    exit = await spawnChild(
      effectiveIntent.targetEntry,
      createClientReexecChildEnvironment(
        effectiveIntent,
        process.env,
        reexec.programResume,
      ),
      child => options.onChildSpawned?.(child),
    )
  } catch (error) {
    if (manual !== undefined) reportManualFailure(error, 'spawn')
    else reportAutomaticFailure(
      'the replacement Client could not be started',
      'spawn',
      error,
      { hostDiagnostics: false },
    )
    return 1
  }
  options.emit({
    m4r: 'handoff-parent-exit',
    processRole: 'client',
    pid: process.pid,
    code: exit.code,
    signal: exit.signal,
  })
  return clientReexecExitCode(exit)
}

/**
 * The FINAL gate before a replacement Client publishes `handoff-restored`.
 * It reads the LIVE status after the Session-open proof and refuses a Client
 * whose official transport fatal, expected Host instance, connection or
 * physical surface is no longer current. `status.host` is the composition's
 * authenticated record (a static fact), so the meaningful currentness checks
 * are the transport state/generation (the proof rejects a generation rollover)
 * and this terminal-fatal gate.
 */
export function assertHandoffRestored(
  status: LocalClientStatus,
  expectedInstanceId: string,
  terminalError?: unknown,
): { readonly hostInstanceId: string } {
  if (terminalError !== undefined) {
    throw terminalError instanceof Error ? terminalError : new Error(String(terminalError))
  }
  const hostInstanceId = status.host?.instanceId
  if (hostInstanceId !== expectedInstanceId) {
    throw new LocalScopeError(
      'HOST_IDENTITY_MISMATCH',
      'local client entry: the handoff Client is no longer authenticated to the expected Host instance',
    )
  }
  if (status.transport !== 'connected') {
    throw new Error('local client entry: the handoff Client has no connected official transport')
  }
  if (status.surfaceMounted !== true) {
    throw new Error('local client entry: the handoff Client surface is not mounted')
  }
  return { hostInstanceId }
}

/** Read the one-shot handoff expectation; absent outside a replacement Client. */
export function expectedHostInstanceFromEnvironment(mode: LocalClientEntryMode): string | undefined {
  const raw = process.env.SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID
  if (raw === undefined || raw === '') return undefined
  if (mode !== 'surface') {
    throw new Error('local client entry: SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID requires surface mode')
  }
  if (!INSTANCE_ID_PATTERN.test(raw)) {
    throw new Error('local client entry: SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID must be a Host instance UUID')
  }
  return raw
}

/**
 * The internal reexec probe is one SIGUSR2 consumer; it may never share the
 * process with the HMR or private-RPC qualification SIGUSR2 handlers, and
 * a replacement Client may not also be a probe Client.
 */
export function assertHandoffSignalExclusivity(mode: LocalClientEntryMode, expectedInstanceId: string | undefined): void {
  const reexecProbe = process.env.SPLIT_PROCESS_CLIENT_REEXEC_PROBE === '1'
  const otherSignalMode = process.env.SPLIT_PROCESS_CLIENT_HMR_PROBE === '1'
    || process.env.SPLIT_PROCESS_CLIENT_PRIVATE_RPC_PROOF === '1'
  if (!reexecProbe) {
    if (expectedInstanceId !== undefined && otherSignalMode) {
      throw new Error('local client entry: a handoff Client may not inherit another SIGUSR2 qualification mode')
    }
    return
  }
  if (mode !== 'surface') throw new Error('local client entry: the reexec probe requires surface mode')
  if (otherSignalMode) {
    throw new Error('local client entry: the reexec qualification signal is mutually exclusive with the HMR/private-RPC SIGUSR2 modes')
  }
  if (expectedInstanceId !== undefined) {
    throw new Error('local client entry: the reexec probe and the handoff expectation are mutually exclusive')
  }
}

/** The official Remote service subset the qualification Peer observes. */
interface PeerRemoteService {
  readonly userQuestions?: {
    answer(sessionId: string, callId: string, answer: unknown): Promise<{ readonly ok: boolean; readonly value?: boolean; readonly error?: { readonly code?: string } }>
  }
  /** The package's private official-Web-frontend toggle (`piTuiWebAccess`). */
  readonly piTuiWebAccess?: {
    getStatus(): Promise<PeerRemoteResult>
    setEnabled(enabled: boolean): Promise<PeerRemoteResult>
    getAuthenticatedUrl(): Promise<PeerRemoteResult>
  }
  /** The package's private local ACP listener control (`piTuiAcpAccess`, PO-1B). */
  readonly piTuiAcpAccess?: {
    getStatus(): Promise<PeerRemoteResult>
    setEnabled(enabled: boolean): Promise<PeerRemoteResult>
  }
  /**
   * The official generated settings namespace. The qualification Peer uses it
   * to read/write the profile-owned Web startup preference through the SAME
   * revision-checked wire the Remote ConfigPort uses — never a local file edit.
   */
  readonly settings?: {
    describe(): Promise<PeerRemoteResult>
    mutate(
      ns: string,
      ops: readonly { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }[],
      expectedRevision?: number,
    ): Promise<PeerRemoteResult>
  }
  /**
   * The official generated Workspace namespace. The qualification Peer adopts
   * ONE existing absolute directory as a Workspace through the SAME wire the
   * Web/UI domains use; it creates no Host route and writes no profile file.
   */
  readonly workspace?: {
    create(input: { readonly path: string }): Promise<PeerRemoteResult>
  }
}

/** One RemoteResult as the Client face resolves it (structural, non-secret). */
interface PeerRemoteResult {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: { readonly code?: string; readonly message?: string }
}

/** One pending forwarded interaction held by the non-TUI answering Peer. */
interface PeerInteractionSeat {
  answer(kind: 'question' | 'approval', callId: string, value: unknown): boolean
  dispose(): void
}

const PEER_ABORTED = Symbol('peer-request-aborted')

/**
 * The qualification-only non-TUI answering Peer: it registers the two official
 * `$on` listeners and holds each forwarded request until the smoke sends the
 * exact `peer-answer` control record. It never renders, never takes the TUI
 * seat and never invents a Host decision.
 */
function createPeerInteractionSeat(
  remote: import('./client-interaction-delivery.ts').SplitClientInteractionEventsSource,
  sessions: { scopeOf(owner: unknown): string | undefined },
  emit: EntryRecordSink,
): PeerInteractionSeat {
  const pending = new Map<string, (value: unknown) => void>()
  const owned: Array<() => void> = []
  let sequence = 0
  const KEY = (kind: 'question' | 'approval', key: string): string => `${kind}:${key}`
  const waitForAnswer = async (
    kind: 'question' | 'approval',
    callId: string,
    signal: AbortSignal | undefined,
  ): Promise<unknown> => {
    return await new Promise<unknown>(resolve => {
      let settled = false
      const settle = (value: unknown): void => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        pending.delete(KEY(kind, callId))
        resolve(value)
      }
      const onAbort = (): void => { settle(PEER_ABORTED) }
      pending.set(KEY(kind, callId), settle)
      if (signal?.aborted === true) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
  owned.push(remote.$on('user-questions/request', async function (this: unknown, request, next) {
    const sessionId = sessions.scopeOf(this)
    if (sessionId === undefined) return next()
    const callId = request.wait?.callId
    const peerKey = typeof callId === 'string' ? callId : `question-${++sequence}`
    emit({
      m4a0: 'peer-interaction',
      kind: 'question',
      peerKey,
      callId: typeof callId === 'string' ? callId : undefined,
      sessionId,
    })
    const value = await waitForAnswer('question', peerKey, request.signal)
    if (value === PEER_ABORTED) throw new Error('local client entry: peer question request aborted')
    return value as never
  }))
  owned.push(remote.$on('approval/request', async function (this: unknown, request, next) {
    const sessionId = sessions.scopeOf(this)
    if (sessionId === undefined) return (next as () => unknown)()
    const callId = request.callId
    const peerKey = typeof callId === 'string' ? callId : `approval-${++sequence}`
    emit({
      m4a0: 'peer-interaction',
      kind: 'approval',
      peerKey,
      callId: typeof callId === 'string' ? callId : undefined,
      sessionId,
    })
    const value = await waitForAnswer('approval', peerKey, request.signal)
    if (value === PEER_ABORTED) throw new Error('local client entry: peer approval request aborted')
    return value
  }))
  return {
    answer(kind, callId, value): boolean {
      const settle = pending.get(KEY(kind, callId))
      if (settle === undefined) return false
      settle(value)
      return true
    },
    dispose(): void {
      for (const off of owned.splice(0)) off()
      for (const settle of [...pending.values()]) settle(PEER_ABORTED)
    },
  }
}

/** Qualification-only read-only observer of the official transport frames.
 *  It records the Gateway `$events` clientId/eventId without changing any
 *  Gateway method or frame. */
function observeQualificationSocket(
  socket: import('./local-transport.ts').ConnectionWebSocketLike,
  emit: EntryRecordSink,
): void {
  let clientId: string | undefined
  socket.addEventListener('message', event => {
    const data: unknown = event.data
    const text = typeof data === 'string'
      ? data
      : Buffer.isBuffer(data)
        ? data.toString('utf8')
        : data instanceof ArrayBuffer
          ? Buffer.from(data).toString('utf8')
          : ArrayBuffer.isView(data)
            ? Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
            : ''
    if (text === '') return
    const client = /"clientId":"([^"]+)"/u.exec(text)
    if (client !== null) clientId = client[1]
    const eventId = /"eventId":"([^"]+)"/u.exec(text)
    if (eventId === null) return
    const eventName = /"event":"([^"]+)"/u.exec(text)
    emit({
      m4a0: 'peer-frame',
      event: eventName?.[1] ?? 'unknown',
      eventId: eventId[1],
      ...(clientId === undefined ? {} : { clientId }),
    })
  })
}

/**
 * Run one Client-only process until its launcher requests shutdown. Exported
 * for the qualification harness; `import.meta.main` is the only production
 * caller.
 */
export async function runLocalClientEntry(options: LocalClientEntryOptions): Promise<void> {
  startupHandoffRestoredInProcess = false
  // OSC 7577: capture and unconditionally delete both private fields in this
  // FIRST synchronous stage, before the scope/Host ensure or ANY spawn. A
  // malformed or untrusted pair only disables the sender; it never affects the
  // existing business startup. The Host fallback receives its own scrubbed
  // environment below.
  const programResumeCapture = takeProgramResumeHandoff(process.env)
  // A real public surface Client owns the physical terminal from before the
  // first pre-context await until the complete teardown (including the reexec
  // parent's wait for its successor) has finished. Only the real `surface`
  // mode claims it: the qualification/peer channels are not interactive and
  // must keep their frozen output behavior.
  const releaseRootScope = options.mode === 'surface' ? acquireDiagnosticScope('client', process.env) : undefined
  try {
    await runLocalClientEntryBody(options, programResumeCapture)
  } finally {
    // Normal teardown: the scope's LAST real owner flushes necessary pending
    // reports to the original descriptors. An unproven terminal release has
    // already abandoned the scope (see forceExitAfterCleanupFailure), so no
    // buffered byte is replayed into a terminal another owner still holds.
    releaseRootScope?.()
  }
}

async function runLocalClientEntryBody(
  options: LocalClientEntryOptions,
  programResumeCapture: ReturnType<typeof takeProgramResumeHandoff>,
): Promise<void> {
  // Handoff mode is validated before ANY process seat or Context exists: a
  // contradictory environment is refused without touching a seat.
  const expectedHostInstanceId = expectedHostInstanceFromEnvironment(options.mode)
  assertHandoffSignalExclusivity(options.mode, expectedHostInstanceId)
  // Decode the public launch envelope BEFORE any Host/seat/Context work: a
  // malformed, oversized or contradictory envelope fails closed with no Host
  // interaction. Surface mode only; the qualification/peer channels never read it.
  const launchEnvelope = options.mode === 'surface' ? readClientLaunchEnvelope() : undefined
  // Mutually-exclusive channels are checked HERE, before ensureHost / seat /
  // Context: a contradictory public envelope + internal exact Session input must
  // have ZERO Host side effects. The later surfaceStartupFacts check stays as a
  // second fence but this is the zero-side-effect gate.
  if (launchEnvelope !== undefined && process.env.SPLIT_PROCESS_CLIENT_SESSION !== undefined) {
    throw new Error('local client entry: the public launch envelope is mutually exclusive with the internal exact Session channel')
  }
  const surfaceFacts = surfaceStartupFacts(options, launchEnvelope)
  const strictHandoffSessionId = expectedHostInstanceId !== undefined
    && surfaceFacts.sessionId !== undefined
    && canonicalFullSessionId(surfaceFacts.sessionId)
    ? surfaceFacts.sessionId
    : undefined
  let handoffStartupPending = expectedHostInstanceId !== undefined
  startupHandoffRestoredInProcess = false
  const hostModules = await loadOfficialClientHost(options.dshAnchor)
  const clientTargetCompatibility = clientTargetCompatibilityFromHost(hostModules)
  const dshHome = hostModules.resolveDshHome()
  const invokedEntry = process.argv[1]
  const packageRoot = installedPackageRootFromEntry(invokedEntry === undefined ? import.meta.url : pathToFileURL(invokedEntry).href)
  const profileDir = hostModules.resolveProfileDir(options.profile, dshHome)
  // The private handoff is trusted only for a real public Client launch (the
  // decoded envelope) or the existing expected-instance reexec. A
  // qualification/peer/manual surface never gets a reporter.
  const programResumeHandle: ProgramResumeClientHandle | undefined =
    options.mode === 'surface' && programResumeAdmitted(process.env) && (launchEnvelope !== undefined || expectedHostInstanceId !== undefined)
      ? (() => {
          const input = {
            token: programResumeCapture.token,
            handoff: programResumeCapture.handoff,
            handoffVersion: programResumeCapture.handoffVersion,
            expectedHome: dshHome,
            expectedProfile: options.profile,
            isReexec: expectedHostInstanceId !== undefined,
            parentPid: process.ppid,
            env: process.env,
            execArgv: process.execArgv,
            stdinIsTTY: process.stdin.isTTY === true,
            stdoutIsTTY: process.stdout.isTTY === true,
            platform: process.platform,
          }
          let reporter: ProgramResumeReporter | undefined
          const attach = (next: ProgramResumeReporter): void => { reporter = next }
          const unsupportedReloadAccepted = (): void => { reporter?.unsupportedReloadAccepted() }
          const capability = clientProgramResumeCapability(input)
          if (capability !== undefined) {
            return { capability, attach, unsupportedReloadAccepted, forReexec: () => capability }
          }
          // Only an accepted reexec with a valid inherited daemon handoff may
          // withdraw the old supervisor record for an unrepresentable preset.
          const withdrawal = clientProgramResumeWithdrawal(input)
          return withdrawal === undefined
            ? undefined
            : { withdrawal, attach, unsupportedReloadAccepted, forReexec: () => undefined }
        })()
      : undefined
  const installedDshVersion = readInstalledDshVersion(options.dshAnchor)
  const scope = scopeFromInstalledProfile({
    dshHome,
    profileDir,
    packageRoot,
    dshVersion: installedDshVersion,
  })
  // M6 UX PR2: the ONE Client-local daemon administration capability. The
  // Profile identity is the SAME officially verified start-up fact set the
  // scope above was built from — never an argv/cwd guess and never anything
  // routed through the Host wire. Constructing the port performs no IO: the
  // existing control plane is only reached when the user explicitly chooses
  // `Install service` or `Stop daemon Host and exit`.
  const daemonAdminProfile: DaemonControlProfile = {
    name: options.profile,
    dir: profileDir,
    home: dshHome,
    installAnchor: options.dshAnchor,
    packageRoot,
    dshVersion: installedDshVersion,
  }
  const profileDaemonAdmin = createProfileDaemonAdmin(daemonAdminProfile)
  const processStartIdentity = readProcessStartDiagnostic()
  // Surface mode separates the terminal (owned by PiTui) from the structured
  // telemetry channel (a private 0600 JSONL file). Qualification keeps the
  // frozen JSONL control channel on stdin/stdout.
  const recordSink = options.mode === 'surface' ? createSurfaceRecordSink() : undefined
  // Surface mode never writes JSON to the terminal. With no explicitly injected
  // record file the sink is a silent, non-tty observation sink (never a
  // writeEntryRecord fallback that would corrupt the TUI).
  const emit: EntryRecordSink = recordSink?.emit ?? (options.mode === 'surface' ? () => {} : writeEntryRecord)
  // Publish the business PID before any seat/assembly work: a signal-stop test
  // must be able to address THIS process while it is still assembling and no
  // ready record exists yet. No secret/path is carried.
  emit({ m4a0: 'client-started', processRole: 'client', pid: process.pid, phase: 'startup' })
  // Admission: the Host Singleton keeps its own kernel seat in every mode. The
  // Client kernel seat is qualification-only — the frozen qualification harness
  // must still fail CLIENT_ALREADY_ACTIVE on a second process, while every real
  // `surface` (and the answering `peer`) is an independent Client that reaches
  // the same authenticated Host without a profile-global seat.
  const seat: ProcessSeat = options.mode === 'qualification'
    ? await bindProfileKernelSeat(scope, 'qualification-client', 'CLIENT_ALREADY_ACTIVE')
    : NO_PROCESS_SEAT
  let context: import('@deepseek-ai/cordis').Context | undefined
  let loaderFiber: Fiber | undefined
  /** The SAME official Loader installed below (surface/peer modes only). */
  let clientLoader: import('@deepseek-ai/cordis-plugin-loader').Loader | undefined
  /** The SAME official `PluginPackages` service this Client process resolved. */
  let clientPluginPackages: import('../client-extensions/discovery.ts').CurrentClientPackageLookup | undefined
  let startupGate: InteractionStartupGate | undefined
  let installedTransport: InstalledLocalClientTransport | undefined
  let transport: LocalClientTransport | undefined
  let domainPrerequisites: MountedRemoteClientDomainPrerequisites | undefined
  let mountedDomains: MountedRemoteClientDomains | undefined
  let interactionDelivery: SplitClientInteractionDeliveryOwner | undefined
  let peerSeat: PeerInteractionSeat | undefined
  let handle: LocalClientHandle | undefined
  /** The ONE accepted one-shot handoff intent (never a second Client owner). */
  let reexecIntent: ClientReexecIntent | undefined
  /** The ONE admitted automatic Host-replacement request on the same stop owner. */
  let automaticRecovery: ClientAutomaticRecoveryRequest | undefined
  let handoffRecoveryContext: ClientFatalReportContext | undefined
  let automaticUnavailable: ClientAutomaticRecoveryUnavailable | undefined
  let recoveryCaptured = false
  let recoveryCaptureValue: ClientRecoveryCapture | undefined
  let stopCleanupErrors: unknown[] = []
  let stopFatalPhase: ClientFatalPhase | undefined
  /** The reexec request latch of the qualification-only SIGUSR2 probe. */
  let reexecHandler: ClientReexecRequestHandler | undefined
  /** Set only when the ORIGINAL stop chain released every Client resource. */
  let reexecTeardownSucceeded = false
  /** The ONE replacement child while the old PID waits as its parent. */
  let reexecChild: ReexecChildHandle | undefined
  /** A termination signal arrived after the handoff was accepted, before spawn. */
  let reexecCancelled = false
  /** The CURRENT revision's surface bridge behind the ONE root `appExit`. */
  let activeBridge: import('./local-client-surface.ts').LocalClientSurfaceBridge | undefined
  /** The ONE serial revision task slot shared by HMR and stop. */
  let revisionTask: Promise<void> = Promise.resolve()
  const enqueueRevisionTask = (task: () => Promise<void>): Promise<void> => {
    const run = revisionTask.then(task, task)
    revisionTask = run.then(() => {}, () => {})
    return run
  }
  /** Capture the borrowed getter exactly once, before admission/any cleanup. */
  const captureRecoveryOnce = (): ClientRecoveryCapture | undefined => {
    if (recoveryCaptured) return recoveryCaptureValue
    recoveryCaptured = true
    recoveryCaptureValue = activeBridge?.captureRecoveryFacts()
    return recoveryCaptureValue
  }
  /** Decide why this publication-change fatal cannot enter automatic recovery. */
  const automaticUnavailableFor = (error: unknown): ClientAutomaticRecoveryUnavailable | undefined => {
    if (!(error instanceof LocalHostPublicationChangedError)) return undefined
    if (options.mode !== 'surface' || (process.platform !== 'linux' && process.platform !== 'darwin')) {
      return { kind: 'unavailable', reason: 'automatic Client recovery is only supported on Linux and macOS' }
    }
    if (!compositionDone || handle === undefined || handle.status.surfaceMounted !== true) {
      return { kind: 'unavailable', reason: 'automatic Client recovery requires a completed, mounted PiTui surface' }
    }
    const capture = recoveryCaptureValue
    if (capture === undefined || capture.target.kind === 'unknown') {
      return { kind: 'unavailable', reason: 'the committed Session identity was not confirmed' }
    }
    if (capture.reloadRefusal !== undefined) {
      return { kind: 'blocked', refusal: capture.reloadRefusal }
    }
    if (capture.tspRendererActive) {
      return { kind: 'unavailable', reason: 'the TSP native renderer does not support automatic Client recovery' }
    }
    return undefined
  }
  const diag = createEntryDiag('client', recordSink?.emit ?? (options.mode === 'surface' ? () => {} : undefined))
  if (import.meta.main) nameMainThread('xmdsh-client', options.dshAnchor, diag)
  /** Monotonic process-relative stamp for the shutdown qualification records.
   *  Surface mode writes these ONLY to its private 0600 JSONL sink; the real
   *  terminal never carries timing JSON. */
  const processStartedAt = performance.now()
  const elapsedMs = (): number => Math.round((performance.now() - processStartedAt) * 10) / 10
  const CLIENT_DISPOSE_DEADLINE_MS = 10_000
  const disposeWithinDeadline = async (dispose: () => Promise<void>, errors: unknown[]): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(true), CLIENT_DISPOSE_DEADLINE_MS)
    })
    const done = dispose().then(() => false, error => { errors.push(error); return false })
    const timedOut = await Promise.race([done, deadline])
    if (timer !== undefined) clearTimeout(timer)
    if (timedOut) errors.push(new Error('local client entry: client disposal deadline exceeded'))
    return timedOut
  }
  const forceExitAfterCleanupFailure = (): void => {
    // The teardown deadline expired or the transport cleanup failed: the
    // physical terminal is NOT proven released, so keep the process scope (and
    // every pending diagnostic) owned until the process dies rather than
    // replaying bytes into a terminal another owner may still hold.
    abandonDiagnosticScope()
    process.stdin.pause()
    // One immediate turn lets the small structured records reach the pipe; the
    // official fiber that failed to settle must not keep the process parked.
    setImmediate(() => { process.exit(1) })
  }
  let stopping: Promise<void> | undefined
  /** Resolves when the ONE startup chain has been entered/finished. A stop
   *  that lands before `startupPromise` exists waits here instead of disposing
   *  the root underneath a late `startLocalClient` call. */
  let startupReadyResolve: (() => void) | undefined
  const startupReady = new Promise<void>(resolve => { startupReadyResolve = resolve })
  /** The ONE startup cancellation owner: a stop aborts every in-flight mount
   *  and readiness wait before any teardown starts. */
  const startupAbort = new AbortController()
  /** The in-flight ONE startup chain; `stop` awaits it before disposing. */
  let startupPromise: Promise<LocalClientHandle> | undefined
  /** Whether the transport/root release already happened (single-root latch). */
  let rootReleased = false
  let resolveStopped: (() => void) | undefined
  const stopped = new Promise<void>(resolve => { resolveStopped = resolve })
  let terminalError: unknown
  let compositionDone = false
  let dropGenerationObservation: { dispose: () => void } | undefined

  const stop = (code: number, failure?: unknown): Promise<void> => {
    if (stopping !== undefined) return stopping
    captureRecoveryOnce()
    if (failure instanceof LocalHostPublicationChangedError
      && automaticRecovery === undefined
      && automaticUnavailable === undefined) {
      automaticUnavailable = automaticUnavailableFor(failure)
    }
    // A signal/exit request while the assembly is still running aborts the
    // Domain readiness, assembly holds and runner readiness FIRST; the startup
    // chain then unwinds exactly the graph it created, and this coordinator
    // performs the ONE transport/root release after it settles.
    startupAbort.abort(failure ?? new Error('local client entry: stop requested during startup'))
    emit({ m4a0: 'shutdown-stage', processRole: 'client', phase: 'requested', pid: process.pid, atMs: elapsedMs() })
    stopping = (async () => {
      if (failure !== undefined) {
        const primary = failure instanceof Error ? failure : new Error(String(failure))
        emit({
          m4a0: 'failure',
          processRole: 'client',
          phase: context === undefined ? 'startup' : 'after-context',
          pid: process.pid,
          ...(failure instanceof LocalScopeError ? { code: failure.code } : {}),
          error: primary.message,
          ...(primary.stack === undefined ? {} : { stack: primary.stack }),
        })
      }
      const errors: unknown[] = []
      const timedOut = await disposeWithinDeadline(async () => {
        if (rootReleased) return
        // A stop can land during the dynamic client-bootstrap import or before
        // `startupPromise` is assigned. Wait for the startup gate so the root
        // is never disposed underneath a late `startLocalClient` call.
        // A stop before the Client Context exists has no startup graph to
        // wait for. Once the Context exists, the in-flight staged startup owns
        // the partial graph; wait for its single startup gate so the root is
        // never disposed underneath a late `startLocalClient` call.
        if (startupPromise === undefined && context !== undefined && !compositionDone) await startupReady
        // Wait for the in-flight assembly to settle: a success publishes the
        // ONE handle, a failure has already unwound the graph it created.
        if (startupPromise !== undefined && handle === undefined) {
          try {
            handle = await startupPromise
          } catch {
            // The startup's failure unwind owns the graph. The borrowed
            // transport/root still belong to this coordinator.
          }
        }
        if (handle !== undefined) {
          // A same-process surface revision in flight owns the Context until it
          // settles. Stop aborted its signal first; now wait for the ONE serial
          // revision slot before releasing the root.
          const revisionAt = performance.now()
          await revisionTask
          emit({ m4a0: 'shutdown-stage', processRole: 'client', phase: 'revision-drained', pid: process.pid, durationMs: Math.round((performance.now() - revisionAt) * 10) / 10, atMs: elapsedMs() })
          const disposeAt = performance.now()
          try { await handle.dispose() } catch (error) { errors.push(error) }
          emit({ m4a0: 'shutdown-stage', processRole: 'client', phase: 'handle-disposed', pid: process.pid, durationMs: Math.round((performance.now() - disposeAt) * 10) / 10, atMs: elapsedMs() })
          rootReleased = true
          return
        }
        try { interactionDelivery?.dispose() } catch (error) { errors.push(error) }
        try { peerSeat?.dispose() } catch (error) { errors.push(error) }
        // Stop the official Gateway/Connection before the Session Client goes
        // away; its generation signal is what releases every pending delivery.
        try { await transport?.dispose() } catch (error) { errors.push(error) }
        try { await domainPrerequisites?.dispose() } catch (error) { errors.push(error) }
        try { await mountedDomains?.dispose() } catch (error) { errors.push(error) }
        // Only after the official Gateway/Connection is disposed may the gate
        // settle: the upstream Loader await cannot call a live connection.start
        // after cancellation.
        startupGate?.cancel(failure ?? new Error('local client entry: stop requested during startup'))
        try { await loaderFiber?.dispose() } catch (error) { errors.push(error) }
        try { await context?.fiber.dispose() } catch (error) { errors.push(error) }
        rootReleased = true
      }, errors)
      emit({ m4a0: 'shutdown-stage', processRole: 'client', phase: 'dispose-settled', pid: process.pid, timedOut, atMs: elapsedMs() })
      if (options.mode === 'surface' && handle !== undefined) {
        // The final owner inventory the qualification reads after the process
        // left: every Client-owned service row and `tuiMainView` reference is
        // released (0), while the Host is untouched. Emitted BEFORE the record
        // sink closes and before the process exits.
        emit({ m4b2s: 'client-closed', ...traceStatus(handle.status), atMs: elapsedMs() })
      }
      const transportCleanupFailed = errors.some(error => error instanceof Error && (error as { cleanupFailed?: boolean }).cleanupFailed === true)
      const cleanupSucceeded = errors.length === 0
        && !timedOut
        && !transportCleanupFailed
        && rootReleased
      stopCleanupErrors = errors
      if (errors.length > 0 || timedOut) {
        const primary = errors[0] instanceof Error ? errors[0] : new Error(String(errors[0] ?? 'client disposal failed'))
        emit({
          m4a0: 'cleanup-failure',
          processRole: 'client',
          phase: 'shutdown',
          pid: process.pid,
          error: primary.message,
        })
        process.exitCode = 1
      } else if (failure !== undefined) {
        emit({ m4a0: 'cleanup', processRole: 'client', phase: 'after-context', pid: process.pid, status: 'completed' })
        process.exitCode = 1
      } else {
        process.exitCode = code
      }
      // The handoff tail may start only after THIS coordinator released the
      // root, official transport, the seat this mode actually held and every
      // owned object. A fatal exit code does not make a proven disposal unsafe.
      if (cleanupSucceeded && (reexecIntent !== undefined || automaticRecovery !== undefined)) {
        reexecTeardownSucceeded = true
      }
      // Pause the qualification control channel so its resumed stdin pipe no
      // longer keeps the process alive after disposal. The dispatcher's own
      // stop hook does the same for a control-channel shutdown.
      // Surface mode owns the tty: an async terminal/channel failure that
      // drives this stop path also gets ONE sanitized human line (a clean
      // /exit or signal carries no failure and prints nothing).
      if (options.mode === 'surface' && failure !== undefined && automaticRecovery === undefined) {
        const phase: ClientFatalPhase = handle !== undefined
          ? 'client-runtime'
          : context === undefined ? 'pre-context' : 'client-assembly'
        stopFatalPhase = phase
        // The incident file records the real primary with every cleanup cause
        // collected by this ONE coordinator; the terminal classification stays
        // on the original failure so a typed scope code is never lost.
        const reportContext = startupHandoffReportContext({
          pending: handoffStartupPending,
          strictSessionId: strictHandoffSessionId,
          handoffMode: surfaceFacts.handoffRestore,
          capturedTarget: recoveryCaptureValue?.target,
          automatic: automaticUnavailable,
        })
        routeTerminalOutput(
          2,
          `${reportStopClientFatal(failure, options.profile, phase, reportContext.isHandoff, process.env, errors, reportContext.recovery)}\n`,
          text => { process.stderr.write(text) },
        )
      }
      process.stdin.pause()
      resolveStopped?.()
      emit({ m4a0: 'shutdown-stage', processRole: 'client', phase: 'cleanup-complete', pid: process.pid, atMs: elapsedMs(), failure: failure !== undefined, errors: errors.length })
      if (timedOut || transportCleanupFailed) forceExitAfterCleanupFailure()
    })()
    return stopping
  }

  // Install the process-lifetime shutdown handlers BEFORE the first staged
  // startup resource exists. The Loader gate, transport fibers and Domain
  // prerequisites are all created below; a SIGTERM/SIGINT during any of those
  // stages must enter the ONE stop coordinator instead of the default action.
  process.on('SIGTERM', () => {
    emit({ m4a0: 'signal', processRole: 'client', pid: process.pid, signal: 'SIGTERM' })
    if (routeReexecTermination(reexecIntent !== undefined || automaticRecovery !== undefined, reexecChild, 'SIGTERM', () => { reexecCancelled = true })) return
    runDetached('local client: SIGTERM shutdown', () => stop(0), { diag })
  })
  process.on('SIGINT', () => {
    emit({ m4a0: 'signal', processRole: 'client', pid: process.pid, signal: 'SIGINT' })
    if (routeReexecTermination(reexecIntent !== undefined || automaticRecovery !== undefined, reexecChild, 'SIGINT', () => { reexecCancelled = true })) return
    runDetached('local client: SIGINT shutdown', () => stop(130), { diag })
  })

  /**
   * The structured status of the transport for a record. Surface mode strips
   * the private Host home path; the qualification channel keeps its frozen
   * shape. Cookie/token values never enter a record on either path.
   */
  const traceTransportStatus = (): Record<string, unknown> => {
    if (transport === undefined) return {}
    const observed = transport.status()
    if (options.mode !== 'surface') return observed as unknown as Record<string, unknown>
    const { hostHome: _hostHome, ...safe } = observed
    return safe
  }
  /**
   * The same projection for the handle status (surface mode strips the Host
   * home path; the qualification status shape is unchanged).
   */
  const traceStatus = (status: LocalClientHandle['status']): Record<string, unknown> => {
    if (options.mode !== 'surface') return status as unknown as Record<string, unknown>
    const { hostHome: _hostHome, ...safe } = status
    return safe
  }

  try {
    const host = await ensureLocalHost({
      scope,
      signal: startupAbort.signal,
      hostEntryPath: join(packageRoot, 'dist', 'local-host.mjs'),
      dshAnchor: options.dshAnchor,
      profile: options.profile,
      ...(expectedHostInstanceId === undefined ? {} : { expectedInstanceId: expectedHostInstanceId }),
      // ONLY the real public surface launch (a strictly-decoded M6-2A envelope,
      // no internal exact-id handoff) asks for a managed Host start. Legacy
      // qualification/peer/manual surface and the reexec expectation keep the
      // historical process path and never install a user unit.
      ...(options.mode === 'surface' && launchEnvelope !== undefined && expectedHostInstanceId === undefined
        ? { hostStartPolicy: 'public' as const }
        : {}),
    })
    startupAbort.signal.throwIfAborted()
    emit({
      m4a0: 'host-authenticated',
      processRole: 'client',
      pid: process.pid,
      phase: 'host-authenticated',
      host: hostRecordForTrace(host),
    })

    const loadedProfile = hostModules.loadProfile('split-process-client', options.profile, options.dshAnchor)
    const resolution = await hostModules.createRuntimeResolution({
      installAnchor: options.dshAnchor,
      profile: loadedProfile,
    })
    context = new hostModules.Context()
    const packageFiber = context.plugin(hostModules.PluginPackages as never, { resolution } as never)
    await packageFiber
    clientPluginPackages = context.get('pluginPackages') as unknown as
      import('../client-extensions/discovery.ts').CurrentClientPackageLookup | undefined
    emit({ m4a0: 'context-ready', processRole: 'client', pid: process.pid, phase: 'context-ready' })

    // The official resolution interception is live before these dynamic
    // imports; the chunks' bare @deepseek-ai imports therefore resolve exactly
    // like a Loader-mounted plugin's would.
    const transportModule = await import('./local-transport.ts')
    const { mountSurfaceClientDomainPrerequisites, startLocalClient } = await import('./client-bootstrap.ts')
    const onTransportFatal = (error: unknown): void => {
      const failure = terminalError ??= error
      // Before the composition is ready, the sequential startup path owns the
      // single stop; a concurrent stop while the UI subtree is mounting could
      // tear down the context twice and race the readiness publication.
      if (!compositionDone || stopping !== undefined) return
      captureRecoveryOnce()
      const unavailable = automaticUnavailableFor(failure)
      if (failure instanceof LocalHostPublicationChangedError && unavailable === undefined) {
        const capture = recoveryCaptureValue
        if (capture === undefined || capture.target.kind === 'unknown') {
          throw new Error('local client entry: automatic recovery was admitted without a recovery target')
        }
        automaticRecovery = {
          scope,
          profileDir,
          dshAnchor: options.dshAnchor,
          profile: options.profile,
          oldHost: host.identity,
          target: capture.target,
          failure,
        }
        handoffRecoveryContext = { target: capture.target }
        automaticUnavailable = undefined
        emit({
          m4r: 'handoff-requested',
          processRole: 'client',
          pid: process.pid,
          source: 'automatic',
          oldHostInstanceId: host.identity.instanceId,
          publicationChange: failure.publicationChange,
          ...(capture.target.kind === 'committed' ? { sessionId: capture.target.sessionId } : {}),
        })
      } else {
        automaticUnavailable = unavailable
      }
      runDetached('local client: terminal transport identity failure', () => stop(1, failure), { diag })
    }
    if (options.mode === 'surface' || options.mode === 'peer') {
      const clientContext = context
      if (clientContext === undefined) throw new Error('local client entry: the Client root Context is missing')
      // 1. The REAL Cordis Loader is installed first and owns the official
      // Gateway's startup gate. Its one internal builtin entry stays pending
      // until the Session resolver and the root interaction listeners exist;
      // the upstream `ClientRemoteService` sees that pending entry in
      // `loader.await()` and therefore does not start `connection.start()`.
      loaderFiber = clientContext.plugin(hostModules.Loader as never, {
        // The official Loader resolves bare plugin specifiers from this base.
        // A Split Client Context is created bare, so without the profile anchor
        // a dynamically created `<pkg>/tui` entry could not import. This is
        // the ONE existing Loader — never a second resolver or Context.
        baseUrl: pathToFileURL(join(profileDir, 'package.json')).href,
      } as never)
      await loaderFiber
      const loader = clientContext.get('loader') as import('@deepseek-ai/cordis-plugin-loader').Loader | undefined
      if (loader === undefined) throw new Error('local client entry: the official Cordis Loader did not install')
      clientLoader = loader
      startupGate = createInteractionStartupGate()
      loader.builtins[INTERACTION_STARTUP_GATE] = startupGate.plugin as never
      await loader.create({ name: `cordis:${INTERACTION_STARTUP_GATE}` })
      startupAbort.signal.throwIfAborted()
      if (!startupGate.pending) throw new Error('local client entry: the interaction startup gate failed before the transport install')
      const gateHold = process.env.SPLIT_PROCESS_CLIENT_HOLD_STARTUP_GATE
      if (gateHold !== undefined && gateHold !== '') {
        emit({ m4b2s: 'qualification', op: 'startup-gate-hold', stage: 'loader-gate', barrier: gateHold })
        await waitForStartupHold(gateHold, startupAbort.signal)
      }
      // 2. Install typert/connection/gateway. Gateway applies its service but
      // its event pump waits for the Loader gate above.
      installedTransport = await transportModule.installLocalTransport(clientContext, {
        dshAnchor: options.dshAnchor,
        host,
        scope,
        diag,
        signal: startupAbort.signal,
        onFatal: onTransportFatal,
        // Qualification-only: when the smoke's prompt-ACK-drop fault is armed,
        // record the one real hit in this Client's own 0600 JSONL sink. The
        // record carries no user text, Session id, Cookie, Host URL or path;
        // a surface Client without a record sink, and every production Client,
        // emit nothing because the fault env is never set.
        ...(options.mode === 'surface' && process.env.SPLIT_PROCESS_CLIENT_DROP_PROMPT_ACK === '1'
          ? {
              qualificationPromptAckDropped: (): void => {
                emit({ m4b2s: 'qualification', op: 'prompt-ack-dropped' })
              },
            }
          : {}),
        ...(options.mode === 'peer'
          ? { qualificationWebSocketObserver: (_url, socket) => observeQualificationSocket(socket, emit) }
          : {}),
      })
      transport = installedTransport
      startupAbort.signal.throwIfAborted()
      // 3. Mount the official Session Client (Agent resolver) and the other
      // Domain prerequisites while the event pump is still gated.
      domainPrerequisites = await mountSurfaceClientDomainPrerequisites(clientContext, {
        dshAnchor: options.dshAnchor,
        profileDir,
      })
      const remote = clientContext.get('remote') as unknown as import('./client-interaction-delivery.ts').SplitClientInteractionEventsSource | undefined
      if (remote === undefined) throw new Error('local client entry: the official Client Remote service did not install')
      const remoteService = clientContext.get('remote') as unknown as PeerRemoteService | undefined
      // 4. Register the TWO official listeners EXACTLY ONCE for this Client
      // root, then release the gate. Only now may the Gateway start. The
      // surface mode borrows the root delivery owner; the qualification-only
      // answering Peer registers its own held-answer listeners.
      if (options.mode === 'surface') {
        interactionDelivery = createSplitClientInteractionDelivery({
          remote,
          sessions: domainPrerequisites.sessions,
          generation: installedTransport.connection.generation,
        })
      } else {
        peerSeat = createPeerInteractionSeat(remote, domainPrerequisites.sessions, emit)
      }
      const typert = clientContext.get('typert') as unknown as {
        contexts: { getClient(name: string): unknown }
      } | undefined
      const agentResolver = typert?.contexts.getClient('agent')
      assertInteractionStartupReady(startupGate, agentResolver)
      emit({
        m4b2s: 'qualification',
        op: 'interaction-startup-gate',
        phase: 'listeners-ready',
        agentResolver: agentResolver !== undefined,
        questionListeners: 1,
        approvalListeners: 1,
        loaderTasks: loader.getTasks().length,
      })
      startupGate.release()
      // 5. First real generation + authenticated identity audit. `transport`
      // is the same installed handle once ready.
      transport = await transportModule.awaitLocalTransportReady(installedTransport, { signal: startupAbort.signal })
      if (terminalError !== undefined) {
        await stop(1, terminalError)
        return
      }
      emit({
        m4a0: 'transport-ready',
        processRole: 'client',
        pid: process.pid,
        phase: 'transport-ready',
        ...traceTransportStatus(),
      })
      // 6. Complete the root Domain graph: Jobs Client + official initial
      // readiness. Every surface revision below borrows this ONE graph.
      mountedDomains = await domainPrerequisites.complete({ signal: startupAbort.signal })
      domainPrerequisites = undefined
      startupAbort.signal.throwIfAborted()
      emit({ m4b2s: 'qualification', op: 'startup-stage', stage: 'domains-ready', pid: process.pid })
      if (options.mode === 'peer') {
        emit({
          m4a0: 'ready',
          processRole: 'client',
          pid: process.pid,
          phase: 'peer-ready',
          mode: 'peer',
          hostPid: host.identity.hostPid,
          hostInstanceId: host.identity.instanceId,
          ...traceTransportStatus(),
        })
        compositionDone = true
        attachEntryControl(async request => {
          if (request.op === 'status') {
            emit({ m4a0: 'status', pid: process.pid, ...traceTransportStatus() })
            return false
          }
          if (request.op === 'peer-answer') {
            const kind = request.kind
            const callId = request.callId
            const value = request.value
            if ((kind !== 'question' && kind !== 'approval') || typeof callId !== 'string') {
              emit({ m4a0: 'control-error', error: 'peer-answer requires kind/callId/value' })
              return false
            }
            const delivered = peerSeat?.answer(kind, callId, value) === true
            emit({ m4a0: 'peer-answer-sent', kind, callId, delivered })
            return false
          }
          if (request.op === 'peer-send-stale-result') {
            const eventId = request.eventId
            const clientId = request.clientId
            const outcome = request.value
            if (typeof eventId !== 'string' || typeof clientId !== 'string' || outcome === undefined) {
              emit({ m4a0: 'control-error', error: 'peer-send-stale-result requires eventId/clientId/value' })
              return false
            }
            const connection = clientContext.get('connection') as unknown as {
              rpc: { call(channel: string, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<{ readonly ok: boolean; readonly error?: { readonly code?: string; readonly message?: string } }> }
            } | undefined
            if (connection === undefined) throw new Error('local client entry: the qualification Peer has no Connection RPC')
            const response = await connection.rpc.call('/api', '$events/result', {
              args: { clientId, eventId, outcome },
            })
            emit({
              m4a0: 'peer-stale-result-sent',
              eventId,
              clientId,
              ok: response.ok === true,
              ...(response.error?.code === undefined ? {} : { errorCode: response.error.code }),
            })
            return false
          }
          if (request.op === 'peer-question-answer') {
            const sessionId = request.sessionId
            const callId = request.callId
            const value = request.value
            if (typeof sessionId !== 'string' || typeof callId !== 'string' || value === undefined) {
              emit({ m4a0: 'control-error', error: 'peer-question-answer requires sessionId/callId/value' })
              return false
            }
            if (remoteService?.userQuestions === undefined) throw new Error('local client entry: the qualification Peer has no userQuestions namespace')
            const result = await remoteService.userQuestions.answer(sessionId, callId, value)
            emit({
              m4a0: 'peer-question-answer',
              sessionId,
              callId,
              ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
              ok: result.ok === true,
              ...(result.ok ? { value: result.value === true } : { errorCode: result.error?.code, error: result.error }),
            })
            return false
          }
          if (request.op === 'qualification-web-access') {
            // Qualification-only: the SAME authenticated non-TUI Peer drives
            // the Host's private official-Web-frontend toggle through the real
            // v2 Gateway. It is a control op of this internal entry: it never
            // appears on a published CLI, a Surface stream or an HTTP bypass,
            // and the response carries only the status vocabulary.
            const enabled = request.webAccessEnabled
            const webAccess = remoteService?.piTuiWebAccess
            if (webAccess === undefined) {
              throw new Error('local client entry: the qualification Peer has no piTuiWebAccess namespace')
            }
            // A supplied value is NOT validated here: the v2 Remote contract's
            // argument codec is the one authority, so a malformed value is
            // refused by the Gateway exactly like any other Remote caller.
            const result = enabled === undefined
              ? await webAccess.getStatus()
              : await webAccess.setEnabled(enabled as boolean)
            emit({
              m4a0: 'qualification',
              op: 'web-access',
              processRole: 'client',
              pid: process.pid,
              action: enabled === undefined ? 'getStatus' : 'setEnabled',
              ...(enabled === undefined ? {} : { enabled }),
              ok: result.ok === true,
              ...(result.ok
                ? { status: result.value }
                : {
                    errorCode: result.error?.code,
                    ...(result.error?.message === undefined ? {} : { error: result.error.message.slice(0, 300) }),
                  }),
              ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
            })
            return false
          }
          if (request.op === 'qualification-workspace-create') {
            // Qualification-only: adopt ONE existing absolute directory as a
            // Workspace through the official generated `workspace` Remote. The
            // real Browser then starts the Session in that Workspace through its
            // own UI; no Host route, profile file or second authority is added.
            const workspace = remoteService?.workspace
            if (workspace === undefined) {
              throw new Error('local client entry: the qualification Peer has no workspace namespace')
            }
            const path = request.workspacePath
            if (typeof path !== 'string' || path === '') {
              throw new Error('local client entry: qualification-workspace-create requires an absolute workspacePath')
            }
            const result = await workspace.create({ path })
            const value = result.ok
              ? result.value as { readonly created?: unknown; readonly workspace?: { readonly workspaceId?: unknown } } | undefined
              : undefined
            emit({
              m4a0: 'qualification',
              op: 'workspace-create',
              processRole: 'client',
              pid: process.pid,
              ok: result.ok === true,
              ...(value === undefined
                ? { errorCode: result.error?.code }
                : {
                    created: value.created === true,
                    ...(typeof value.workspace?.workspaceId === 'string' ? { workspaceId: value.workspace.workspaceId } : {}),
                  }),
              ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
            })
            return false
          }
          if (request.op === 'qualification-web-autostart') {
            // Qualification-only: read/write the profile-owned Web startup
            // preference through the SAME official generated `settings` wire the
            // Remote ConfigPort consumes. It never edits a profile file and never
            // touches the current Host's Web rows.
            const settings = remoteService?.settings
            if (settings === undefined) throw new Error('local client entry: the qualification Peer has no settings namespace')
            const preferenceOf = (value: unknown): { autoStart: boolean; revision: number; userOverridden: boolean } | undefined => {
              const namespaces = (value as { readonly namespaces?: readonly {
                readonly ns?: unknown
                readonly value?: unknown
                readonly user?: unknown
                readonly revision?: unknown
              }[] } | undefined)?.namespaces
              const entry = namespaces?.find(candidate => candidate.ns === 'pi-tui-web-preferences')
              if (entry === undefined) return undefined
              const projected = entry.value as { readonly autoStart?: unknown } | undefined
              if (typeof projected?.autoStart !== 'boolean' || typeof entry.revision !== 'number') return undefined
              const user = entry.user as { readonly autoStart?: unknown } | undefined
              return {
                autoStart: projected.autoStart,
                revision: entry.revision,
                userOverridden: user?.autoStart !== undefined,
              }
            }
            const before = await settings.describe()
            const current = before.ok ? preferenceOf(before.value) : undefined
            if (current === undefined) {
              emit({
                m4a0: 'qualification',
                op: 'web-autostart',
                processRole: 'client',
                pid: process.pid,
                ok: false,
                errorCode: 'preference/unavailable',
                ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
              })
              return false
            }
            const requested = request.webAutoStart
            if (requested === undefined) {
              emit({
                m4a0: 'qualification',
                op: 'web-autostart',
                processRole: 'client',
                pid: process.pid,
                action: 'read',
                ...current,
                ok: true,
                ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
              })
              return false
            }
            if (typeof requested !== 'boolean') throw new Error('local client entry: qualification-web-autostart requires a boolean webAutoStart')
            const write = await settings.mutate(
              'pi-tui-web-preferences',
              [{ op: 'set', path: ['autoStart'], value: requested }],
              current.revision,
            )
            const after = await settings.describe()
            const settled = after.ok ? preferenceOf(after.value) : undefined
            emit({
              m4a0: 'qualification',
              op: 'web-autostart',
              processRole: 'client',
              pid: process.pid,
              action: 'write',
              requested,
              ok: write.ok && settled !== undefined,
              ...(settled === undefined ? {} : settled),
              readBack: settled?.autoStart === requested,
              ...(write.ok
                ? {}
                : {
                    errorCode: write.error?.code,
                    ...(write.error?.message === undefined ? {} : { error: write.error.message.slice(0, 300) }),
                  }),
              ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
            })
            return false
          }
          if (request.op === 'qualification-tui-preferences') {
            // Qualification-only: read/write the canonical TUI preference row
            // through the SAME official generated `settings` wire the Remote
            // ConfigPort consumes. It never edits a profile file directly and
            // never touches a legacy namespace.
            const settings = remoteService?.settings
            if (settings === undefined) throw new Error('local client entry: the qualification Peer has no settings namespace')
            const preferenceOf = (value: unknown): {
              readonly revision: number
              readonly value: Record<string, unknown>
              readonly user: Record<string, unknown>
            } | undefined => {
              const namespaces = (value as { readonly namespaces?: readonly {
                readonly ns?: unknown
                readonly value?: unknown
                readonly user?: unknown
                readonly revision?: unknown
              }[] } | undefined)?.namespaces
              const entry = namespaces?.find(candidate => candidate.ns === 'pi-tui-preferences')
              if (entry === undefined || typeof entry.revision !== 'number') return undefined
              const plain = (input: unknown): Record<string, unknown> =>
                input !== null && typeof input === 'object' && !Array.isArray(input)
                  ? input as Record<string, unknown>
                  : {}
              return { revision: entry.revision, value: plain(entry.value), user: plain(entry.user) }
            }
            const before = await settings.describe()
            const current = before.ok ? preferenceOf(before.value) : undefined
            if (current === undefined) {
              emit({
                m4a0: 'qualification',
                op: 'tui-preferences',
                processRole: 'client',
                pid: process.pid,
                ok: false,
                errorCode: 'preferences/unavailable',
                ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
              })
              return false
            }
            if (request.tuiPreferencesField === undefined) {
              emit({
                m4a0: 'qualification',
                op: 'tui-preferences',
                processRole: 'client',
                pid: process.pid,
                action: 'read',
                ok: true,
                ns: 'pi-tui-preferences',
                revision: current.revision,
                valueText: JSON.stringify(current.value),
                userText: JSON.stringify(current.user),
                ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
              })
              return false
            }
            if (typeof request.tuiPreferencesField !== 'string' || typeof request.tuiPreferencesValue !== 'string') {
              throw new Error('local client entry: qualification-tui-preferences requires a string field/value')
            }
            const write = await settings.mutate(
              'pi-tui-preferences',
              [{ op: 'set', path: [request.tuiPreferencesField], value: request.tuiPreferencesValue }],
              request.tuiPreferencesRevision as number | undefined,
            )
            const after = await settings.describe()
            const settled = after.ok ? preferenceOf(after.value) : undefined
            emit({
              m4a0: 'qualification',
              op: 'tui-preferences',
              processRole: 'client',
              pid: process.pid,
              action: 'write',
              field: request.tuiPreferencesField,
              requested: request.tuiPreferencesValue,
              ok: write.ok === true && settled !== undefined,
              ...(settled === undefined
                ? {}
                : {
                    revision: settled.revision,
                    valueText: JSON.stringify(settled.value),
                    userText: JSON.stringify(settled.user),
                    readBack: settled.value[request.tuiPreferencesField] === request.tuiPreferencesValue,
                  }),
              ...(write.ok
                ? {}
                : {
                    errorCode: write.error?.code,
                    ...(write.error?.message === undefined ? {} : { error: write.error.message.slice(0, 300) }),
                  }),
              ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
            })
            return false
          }
          if (request.op === 'qualification-acp-access') {
            // PO-1B qualification-only: the SAME authenticated non-TUI Peer drives
            // the Host's private local ACP listener control through the real v2
            // Gateway. Internal control op only — never a published CLI/HTTP
            // surface; the response carries only the status vocabulary.
            const enabled = request.acpEnabled
            const acpAccess = remoteService?.piTuiAcpAccess
            if (acpAccess === undefined) {
              throw new Error('local client entry: the qualification Peer has no piTuiAcpAccess namespace')
            }
            // A supplied value is passed UNVALIDATED: the v2 Remote contract's
            // argument codec is the one authority.
            const result = enabled === undefined
              ? await acpAccess.getStatus()
              : await acpAccess.setEnabled(enabled as boolean)
            emit({
              m4a0: 'qualification',
              op: 'acp-access',
              processRole: 'client',
              pid: process.pid,
              action: enabled === undefined ? 'getStatus' : 'setEnabled',
              ...(enabled === undefined ? {} : { enabled }),
              ok: result.ok === true,
              ...(result.ok
                ? { status: result.value }
                : {
                    errorCode: result.error?.code,
                    ...(result.error?.message === undefined ? {} : { error: result.error.message.slice(0, 300) }),
                  }),
              ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
            })
            return false
          }
          if (request.op === 'qualification-acp-autostart') {
            // PO-1B qualification-only: read/write the profile-owned ACP startup
            // preference through the SAME official generated `settings` wire the
            // Remote ConfigPort consumes. It never edits a profile file and never
            // touches the current Host's ACP listener.
            const settings = remoteService?.settings
            if (settings === undefined) throw new Error('local client entry: the qualification Peer has no settings namespace')
            const preferenceOf = (value: unknown): { autoStart: boolean; revision: number; userOverridden: boolean } | undefined => {
              const namespaces = (value as { readonly namespaces?: readonly {
                readonly ns?: unknown
                readonly value?: unknown
                readonly user?: unknown
                readonly revision?: unknown
              }[] } | undefined)?.namespaces
              const entry = namespaces?.find(candidate => candidate.ns === 'pi-tui-acp-preferences')
              if (entry === undefined) return undefined
              const projected = entry.value as { readonly autoStart?: unknown } | undefined
              if (typeof projected?.autoStart !== 'boolean' || typeof entry.revision !== 'number') return undefined
              const user = entry.user as { readonly autoStart?: unknown } | undefined
              return {
                autoStart: projected.autoStart,
                revision: entry.revision,
                userOverridden: user?.autoStart !== undefined,
              }
            }
            const before = await settings.describe()
            const current = before.ok ? preferenceOf(before.value) : undefined
            if (current === undefined) {
              emit({
                m4a0: 'qualification',
                op: 'acp-autostart',
                processRole: 'client',
                pid: process.pid,
                ok: false,
                errorCode: 'preference/unavailable',
                ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
              })
              return false
            }
            const requested = request.acpAutoStart
            if (requested === undefined) {
              emit({
                m4a0: 'qualification',
                op: 'acp-autostart',
                processRole: 'client',
                pid: process.pid,
                action: 'read',
                ...current,
                ok: true,
                ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
              })
              return false
            }
            if (typeof requested !== 'boolean') throw new Error('local client entry: qualification-acp-autostart requires a boolean acpAutoStart')
            const write = await settings.mutate(
              'pi-tui-acp-preferences',
              [{ op: 'set', path: ['autoStart'], value: requested }],
              current.revision,
            )
            const after = await settings.describe()
            const settled = after.ok ? preferenceOf(after.value) : undefined
            emit({
              m4a0: 'qualification',
              op: 'acp-autostart',
              processRole: 'client',
              pid: process.pid,
              action: 'write',
              requested,
              ok: write.ok && settled !== undefined,
              ...(settled === undefined ? {} : settled),
              readBack: settled?.autoStart === requested,
              ...(write.ok
                ? {}
                : {
                    errorCode: write.error?.code,
                    ...(write.error?.message === undefined ? {} : { error: write.error.message.slice(0, 300) }),
                  }),
              ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
            })
            return false
          }
          if (request.op === 'qualification-web-access-url') {
            // Qualification-only: obtain the official authenticated launch URL and
            // prove it can really be exchanged for a page. The URL and its launch
            // token are NEVER emitted: only the protocol, the parameter SHAPE,
            // the exchange status and the follow-up page status are recorded.
            const webAccess = remoteService?.piTuiWebAccess
            if (webAccess === undefined) throw new Error('local client entry: the qualification Peer has no piTuiWebAccess namespace')
            const result = await webAccess.getAuthenticatedUrl()
            if (!result.ok) {
              emit({
                m4a0: 'qualification',
                op: 'web-access-url',
                processRole: 'client',
                pid: process.pid,
                ok: false,
                ...(result.error?.code === undefined ? {} : { errorCode: result.error.code }),
                ...(result.error?.message === undefined ? {} : { error: result.error.message.slice(0, 300) }),
                ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
              })
              return false
            }
            const url = new URL((result.value as { readonly url: string }).url)
            const exchange = await fetch(url, { redirect: 'manual' })
            await exchange.body?.cancel()
            const cookies = exchange.headers.getSetCookie()
              .map(header => header.split(';')[0] ?? '')
              .filter(pair => pair !== '')
            const cookieHeader = cookies.join('; ')
            let pageStatus: number | undefined
            let pageBytes = 0
            if (cookieHeader !== '') {
              const page = await fetch(`${url.origin}/`, {
                redirect: 'manual',
                headers: { cookie: cookieHeader },
              })
              const body = await page.text()
              pageStatus = page.status
              pageBytes = body.length
            }
            emit({
              m4a0: 'qualification',
              op: 'web-access-url',
              processRole: 'client',
              pid: process.pid,
              ok: true,
              loopback: url.hostname === '127.0.0.1',
              protocol: url.protocol,
              pathname: url.pathname,
              tokenParams: url.searchParams.getAll('token').length,
              paramNames: [...url.searchParams.keys()],
              exchangeStatus: exchange.status,
              cookieNames: cookies.map(pair => pair.split('=')[0]),
              ...(pageStatus === undefined ? {} : { pageStatus, pageBytes }),
              ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
            })
            return false
          }
          if (request.op === 'shutdown') {
            await stop(0)
            return true
          }
          emit({ m4a0: 'control-error', error: `local client entry: unknown op ${JSON.stringify(request.op)}` })
          return false
        })
        await stopped
        return
      }
    } else {
      transport = await transportModule.startLocalTransport(context, {
        dshAnchor: options.dshAnchor,
        host,
        scope,
        diag,
        onFatal: onTransportFatal,
      })
      if (terminalError !== undefined) {
        await stop(1, terminalError)
        return
      }
      emit({
        m4a0: 'transport-ready',
        processRole: 'client',
        pid: process.pid,
        phase: 'transport-ready',
        ...traceTransportStatus(),
      })
    }

    // Qualification-only startup-failure control. The internal entry is not a
    // public surface; this flag lets the process lane exercise the after-
    // context reverse cleanup without perturbing the installed-build
    // fingerprint that a renamed chunk would change.
    if (process.env.SPLIT_PROCESS_CLIENT_FORCE_FAILURE === 'client-bootstrap') {
      throw new Error('local client entry: qualification forced client bootstrap failure')
    }
    const clientContext = context
    if (clientContext === undefined) throw new Error('local client entry: the Client root Context is missing')
    /**
     * The ONE allowed process-composition edge into `app/bootstrap.ts`
     * (architecture gate: exact lazy dynamic import, this entry only). It runs
     * only AFTER `PluginPackages` installed the official runtime resolution and
     * the Client bootstrap mounted the official Domain/UI/application graph; it
     * mounts the runner as its own Cordis fiber on the SAME Client Context.
     */
    const mountRunner: NonNullable<LocalClientComposition['mountRunner']> = async input => {
      const bridge = createLocalClientSurfaceBridge(code => {
        runDetached('local client: surface exit', () => stop(code), { diag })
      })
      // The root `appExit` bridge (provided ONCE below) reads the CURRENT
      // revision's bridge. It must never point at a disposed revision's
      // callback after a same-process surface replacement.
      activeBridge = bridge
      const { applyRunnerWithRuntime } = await loadBootstrapModule()
      // M6-1/F5-B: the ONE automatic Workspace eligibility check. It runs after
      // the official Host authentication and before this surface revision's
      // runner exists; the verdict only permits an AUTO host-path proposal (the
      // Host still signs the WorkspaceId). Every unreadable/uncertain fact is
      // `unverified`, so the surface stays unselected until the user picks a
      // Host Workspace through the existing Browser.
      const launchWorkspace: LaunchWorkspaceVerdict = await classifyLaunchWorkspace(host.identity, CLIENT_LAUNCH_CWD, {
        ...(CLIENT_LAUNCH_OBJECT === undefined ? {} : { launchObject: CLIENT_LAUNCH_OBJECT }),
        scope,
        signal: startupAbort.signal,
        ...(transport === undefined ? {} : { transport }),
      })
      // The Workspace observation is a new network await. A stop/HMR that
      // aborted the startup while it ran must not mount this revision's runner.
      startupAbort.signal.throwIfAborted()
      const distLocalClientEntry = join(packageRoot, 'dist', 'local-client.mjs')
      const companionLaunch: CompanionLaunchContext = {
        dshAnchor: options.dshAnchor,
        dshHome,
        profile: options.profile,
        hostInstanceId: host.identity.instanceId,
        nodeExecPath: process.execPath,
        // A companion pane is an independent Client process: inherited
        // inspector / profiler flags would contend on the same debug port.
        nodeExecArgv: filterCompanionNodeExecArgv(process.execArgv),
        clientEntryPath: existsSync(distLocalClientEntry)
          ? distLocalClientEntry
          : resolve(invokedEntry ?? distLocalClientEntry),
      }
      let runnerFiber: Fiber | undefined
      try {
        runnerFiber = clientContext.plugin(pluginContext => {
          applyRunnerWithRuntime(pluginContext, input.config, input.override, {
            surfaceReady: () => bridge.markMounted(),
            surfaceFailed: error => bridge.fail(error),
            registerRecoveryFacts: read => bridge.registerRecoveryFacts(read),
            // M6 compatible-cross-build UX: the two authenticated build
            // identities of THIS Client process and the Host it connected to.
            // `scope.buildId` is the RUNNING Client's fingerprint; the Host
            // value comes from the completed `ensureLocalHost` authentication
            // chain — never from the installed Profile or `instance.json`.
            authenticatedBuilds: {
              clientBuildId: scope.buildId,
              hostBuildId: host.identity.buildId,
              initialSurface: input.mountKind === 'initial',
            },
            // M6 PR-C C3: the presence revision scope is the Client
            // CONNECTION root — it survives the qualification-only Surface
            // replacement (a fresh plugin fiber per revision would reset the
            // per-Peer revision counter into a `stale-revision` refusal).
            presencePeerScope: clientContext,
            ...(programResumeHandle === undefined ? {} : { programResume: programResumeHandle }),
            // M4 PR4: the ONE process-owned manual reload capability of this
            // real surface mount. The command handler has already made the
            // Client-local safety decision in the SAME synchronous stack; this
            // callback only drives the existing PR3 request latch/preflight.
            ...(reexecHandler === undefined
              ? {}
              : { requestClientReload: () => reexecHandler!.request('manual') }),
            normalPublicLaunch: launchEnvelope !== undefined
              && expectedHostInstanceId === undefined
              && input.mountKind === 'initial',
            companionLaunch,
          }, launchWorkspace)
        })
        await runnerFiber
      } catch (error) {
        bridge.fail(error)
        throw error
      }
      const fiber = runnerFiber
      return {
        ready: bridge.ready,
        stopped: bridge.stopped,
        dispose: async (): Promise<void> => { await fiber.dispose() },
        ...(fiber.uid == null ? {} : { fiberUid: fiber.uid }),
      }
    }
    if (options.mode === 'surface') {
      // The ONE root `appExit` service. It delegates to the CURRENT revision's
      // bridge; a replacement swaps `activeBridge` before the new runner mounts.
      clientContext.provide('appExit', (code: number) => { activeBridge?.requestStop(code) })
      // Qualification-only same-process surface HMR (M4-C1): SIGUSR2 retires
      // and remounts the Client surface on the SAME PID/Context/transport. It
      // is mutually exclusive with the private-RPC and reexec SIGUSR2 modes.
      if (process.env.SPLIT_PROCESS_CLIENT_HMR_PROBE === '1') {
        // Windows has no catchable POSIX SIGUSR2; a fake signal registration
        // would never fire, and `/reload-client` is unavailable on Windows.
        if (process.platform === 'win32') {
          throw new Error('local client entry: the SIGUSR2 surface HMR qualification is unavailable on Windows')
        }
        if (process.env.SPLIT_PROCESS_CLIENT_PRIVATE_RPC_PROOF === '1'
          || process.env.SPLIT_PROCESS_CLIENT_REEXEC_PROBE === '1') {
          throw new Error('local client entry: the HMR qualification signal is mutually exclusive with the private-RPC/reexec SIGUSR2 modes')
        }
        process.on('SIGUSR2', () => {
          if (handle === undefined) return
          runDetached('local client: surface HMR', () => {
            const run = enqueueRevisionTask(async () => {
              await handle!.replaceSurfaceForQualification()
            })
            // Failure is observed OUTSIDE the serial task: `stop()` waits for
            // the same slot, so awaiting stop from inside it would deadlock.
            return run.catch(error => stop(1, error))
          }, { diag })
        })
      }
      // The ONE Client reexec request handler of this surface process (M4
      // PR3/PR4). It is created for EVERY real surface Client, because the
      // public manual `/reload-client` command and the qualification SIGUSR2
      // probe share this SAME latch, preflight and stop path. The
      // side-by-side target override belongs to the qualification flag ONLY:
      // the production command always resolves the replacement through the
      // active official profile.
      const reexecProbe = process.env.SPLIT_PROCESS_CLIENT_REEXEC_PROBE === '1'
      const targetOverride = reexecProbe ? process.env.SPLIT_PROCESS_CLIENT_REEXEC_TARGET_PACKAGE_ROOT : undefined
      if (targetOverride !== undefined && targetOverride !== '' && !isAbsolute(targetOverride)) {
        throw new Error('local client entry: SPLIT_PROCESS_CLIENT_REEXEC_TARGET_PACKAGE_ROOT must be an absolute path')
      }
      reexecHandler = createClientReexecRequestHandler({
        status: () => handle?.status,
        // TARGET-SOURCE ISOLATION: the manual command always resolves the
        // ACTIVE PROFILE installation. Only the internal qualification request
        // (with its own probe flag) may use the side-by-side package override,
        // even while both entries share this process and this ONE latch.
        prepare: (status, source) => prepareClientReexec({
          status,
          verifiedHostInstanceId: host.identity.instanceId,
          profileDir,
          dshAnchor: options.dshAnchor,
          profile: options.profile,
          dshVersion: scope.dshVersion,
          currentBuildId: scope.buildId,
          ...(clientTargetCompatibility === undefined ? {} : { compatibility: clientTargetCompatibility }),
          hasMainSurfaceClaim: sessionId => handle?.hasMainSurfaceClaim(sessionId) === true,
          ...(source === 'qualification' && reexecProbe && targetOverride !== undefined && targetOverride !== ''
            ? { targetPackageRootOverride: targetOverride }
            : {}),
        }),
        requestStop: () => {
          runDetached('local client: reexec handoff', () => stop(0), { diag })
        },
        emit,
        canRequest: () => stopping === undefined,
        onAccepted: createClientReexecAcceptedHandler({
          captureRecoveryOnce,
          holdSessionForHandoff: sessionId => handle?.holdSessionForHandoff(sessionId) === true,
          accept: (intent, recovery) => {
            handoffRecoveryContext = recovery
            reexecIntent = intent
          },
          programResumeHandle,
        }),
      })
      // The qualification reexec trigger is POSIX-only; Windows never registers
      // a signal that cannot fire. `/reload-client` is intentionally unavailable
      // on Windows (reload deferral).
      if (reexecProbe && process.platform !== 'win32') {
        process.on('SIGUSR2', () => { reexecHandler?.request('qualification') })
      }
      // A closed terminal (PTY HUP) is a normal Client exit: the physical
      // surface can no longer render or accept input. It joins the SAME
      // idempotent stop path as Esc / `/exit` / SIGINT / SIGTERM.
      const onTerminalEnd = (): void => {
        runDetached('local client: terminal EOF shutdown', () => stop(0), { diag })
      }
      process.stdin.on('end', onTerminalEnd)
      process.stdin.on('close', onTerminalEnd)
      // Qualification-only transport-rollover trigger (the B1 control channel
      // has no tty in surface mode): SIGUSR1 drops the physical mux socket
      // exactly like `qualification-drop-websocket`, never a production path.
      // Qualification-only transport rollover is a POSIX signal trigger; it is
      // never registered on Windows, where the qualification lane has no fake
      // signal to send.
      if (process.platform !== 'win32') {
        process.on('SIGUSR1', () => {
          transport?.dropWebSocketsForQualification()
          emit({ m4b2s: 'qualification', op: 'drop-websocket', processRole: 'client', pid: process.pid })
        })
      }
    }
    const composition: LocalClientComposition = options.mode === 'surface'
      ? {
          mode: 'surface',
          signal: startupAbort.signal,
          transport,
          host: { kind: 'local', record: host.identity },
          dshAnchor: options.dshAnchor,
          authenticatedFetch: transport.authenticatedFetch,
          domains: mountedDomains,
          interactionDelivery,
          mountRunner,
          profileDaemonAdmin,
          diag,
          ...(clientLoader === undefined || clientPluginPackages === undefined
            ? {}
            : {
                clientExtensions: {
                  loader: clientLoader,
                  pluginPackages: clientPluginPackages,
                  // This module lives inside the installed Client package, so
                  // Node resolves the profile package table from its real path.
                  parentURL: import.meta.url,
                },
              }),
          onStatus: status => {
            emit({ m4b2s: 'surface-status', ...traceStatus(status) })
          },
          onQualification: record => {
            emit({ m4b2s: 'qualification', ...record })
          },
        }
      : { mode: 'qualification', transport, host: { kind: 'local', record: host.identity } }
    try {
      // Qualification-only hold in the pre-assignment window (the dynamic
      // import and the composition are already resolved, but `startupPromise`
      // is not assigned yet): a SIGTERM here must wait for this ONE gate.
      const holdBeforeStart = process.env.SPLIT_PROCESS_CLIENT_HOLD_BEFORE_START
      if (holdBeforeStart !== undefined && holdBeforeStart !== '') {
        emit({ m4a0: 'qualification', op: 'before-start-hold', processRole: 'client', pid: process.pid })
        await waitForStartupHold(holdBeforeStart, startupAbort.signal)
      }
      startupPromise = startLocalClient(clientContext, surfaceFacts, processStartIdentity, composition)
      handle = await startupPromise
    } finally {
      startupReadyResolve?.()
      startupReadyResolve = undefined
    }
    if (stopping !== undefined) {
      // The signal/exit coordinator already owns the teardown; never publish a
      // ready surface after a stop was requested.
      await stopping
      return
    }
    if (terminalError !== undefined) {
      // A terminal transport failure may have arrived while the UI subtree was
      // mounting; never emit a ready state after stop was requested.
      await stop(1, terminalError)
      return
    }
    if (expectedHostInstanceId !== undefined) {
      // A replacement Client may only claim success against the expected Host
      // and the OFFICIAL current Session history open. `ready`/`sessionOpen`
      // alone are not restore evidence.
      const restoredHost = handle.status.host
      if (restoredHost === undefined || restoredHost.instanceId !== expectedHostInstanceId) {
        throw new LocalScopeError(
          'HOST_IDENTITY_MISMATCH',
          'local client entry: the handoff Client authenticated a different Host instance',
        )
      }
      if (handle.status.transport !== 'connected') {
        throw new Error('local client entry: the handoff Client has no connected official transport')
      }
      const proof = await handle.awaitHandoffOpen(surfaceFacts.sessionId, startupAbort.signal)
      // A stop/signal or an official transport fatal may have landed during the
      // open proof; never publish `handoff-restored` after either.
      if (stopping !== undefined) {
        await stopping
        return
      }
      const restored = handle.status
      const restoredFacts = assertHandoffRestored(restored, expectedHostInstanceId, terminalError)
      // Final synchronous currentness fence over the generation/Session the
      // proof settled on, immediately before the success claim.
      proof.verify()
      emit({
        m4r: 'handoff-restored',
        processRole: 'client',
        pid: process.pid,
        expectedHostInstanceId,
        hostInstanceId: restoredFacts.hostInstanceId,
        handoffMode: surfaceFacts.handoffRestore ?? 'same-host-transfer',
        ...(surfaceFacts.sessionId === undefined ? {} : { sessionId: surfaceFacts.sessionId }),
        clientBuildId: scope.buildId,
        transport: restored.transport,
        sessionOpen: restored.sessionOpen,
        sessionHistoryOpen: surfaceFacts.sessionId !== undefined,
        surfaceMounted: restored.surfaceMounted,
      })
      handoffStartupPending = false
      startupHandoffRestoredInProcess = true
    }
    emit({ m4a0: 'ready', ...traceStatus(handle.status) })
    compositionDone = true

    if (options.mode === 'surface') {
      // Surface mode owns the tty: the B1 JSONL control channel must never
      // touch stdin/stdout. The process is driven by the real terminal.
      await stopped
      return
    }
    attachEntryControl(async request => {
      if (request.op === 'status') {
        emit({
          m4a0: 'status',
          ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
          ...handle!.status,
        })
        return false
      }
      if (request.op === 'shutdown') {
        await stop(0)
        return true
      }
      if (request.op === 'qualification-drop-websocket') {
        // Qualification-only. Arm one exact official-generation observation
        // BEFORE the physical drop; the dispatch ACK remains the separate
        // dispatch receipt. A source-backed clear record is the intermediate
        // retirement proof, not a transient status projection.
        dropGenerationObservation?.dispose()
        dropGenerationObservation = undefined
        const connection = transport?.connection
        const previous = connection?.generation.getSnapshot()
        let ackEmitted = false
        let clearObserved = false
        let published = false
        let disposed = false
        let dispatchStarted = false
        const cleanups: Array<() => void> = []
        const dispose = (): void => {
          if (disposed) return
          disposed = true
          for (const cleanup of cleanups.splice(0)) cleanup()
          if (dropGenerationObservation?.dispose === dispose) dropGenerationObservation = undefined
        }
        const publish = (): void => {
          if (disposed || published || !ackEmitted || !clearObserved) return
          published = true
          emit({
            m4a0: 'qualification',
            op: 'drop-generation-cleared',
            processRole: 'client',
            pid: process.pid,
            ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
            previousGenerationId: previous!.id,
          })
          dispose()
        }
        if (connection !== undefined && previous !== undefined && Number.isInteger(previous.id)) {
          const unsubscribe = connection.generation.subscribe(() => {
            if (!dispatchStarted || disposed) return
            const current = connection.generation.getSnapshot()
            if (current === undefined) {
              clearObserved = true
              publish()
            } else if (current.id !== previous.id) {
              // A replacement before the clear is missing expected evidence;
              // do not reuse a later unrelated clear for this request.
              dispose()
            }
          })
          cleanups.push(unsubscribe)
          const current = connection.generation.getSnapshot()
          if (current?.id !== previous.id) {
            dispose()
          } else {
            const timer = setTimeout(() => dispose(), 30_000)
            cleanups.push(() => clearTimeout(timer))
            const onAbort = (): void => dispose()
            startupAbort.signal.addEventListener('abort', onAbort, { once: true })
            cleanups.push(() => startupAbort.signal.removeEventListener('abort', onAbort))
            if (startupAbort.signal.aborted) dispose()
            else dropGenerationObservation = { dispose }
          }
        }
        try {
          dispatchStarted = true
          transport?.dropWebSocketsForQualification()
        } catch (error) {
          dispose()
          throw error
        }
        emit({
          m4a0: 'qualification',
          op: 'drop-websocket',
          processRole: 'client',
          pid: process.pid,
          ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
        })
        ackEmitted = true
        publish()
        return false
      }
      if (request.op === 'qualification-host-foundation') {
        // Qualification-only: mount the Remote contributions on THIS live
        // Client Context, prove the official/private RPC and (when requested)
        // the official `workspace` namespace, then unmount them. The module is
        // loaded dynamically so it never joins the normal startup path or the
        // Client entry's static dependency graph.
        if (context === undefined) throw new Error('local client entry: the qualification probe has no Client Context')
        // `workspacePath` is the harness-created directory the Host must
        // canonicalize and register. It is a qualification control input only:
        // the surface runtime and the package API never receive it. Absent = the
        // caller does not request the Workspace proof (the M4 cross-build lane
        // runs a new Client against a Host that predates the namespace); a
        // supplied value must be a real path string.
        const qualificationRequest = request as EntryControlRequest & {
          readonly workspacePath?: unknown
          readonly workspaceResume?: unknown
          readonly schedule?: unknown
        }
        const workspacePath = qualificationRequest.workspacePath
        if (workspacePath !== undefined && (typeof workspacePath !== 'string' || workspacePath === '')) {
          throw new Error('local client entry: a supplied workspacePath must be a non-empty string')
        }
        // `workspaceResume` asks for the generation-currentness proof: the probe
        // holds the live Workspace stream open while THIS entry drops the
        // Client's physical carrier, so the stream can only continue by
        // resuming on the replacement generation. Qualification-only; the
        // surface runtime never receives it.
        const workspaceResume = qualificationRequest.workspaceResume
        if (workspaceResume !== undefined && workspaceResume !== true) {
          throw new Error('local client entry: workspaceResume must be the boolean true when supplied')
        }
        if (workspaceResume === true && workspacePath === undefined) {
          throw new Error('local client entry: the generation-resume control requires a workspacePath')
        }
        // `schedule` asks for the official Schedule Remote namespace proof. It
        // is a qualification control input only and must never leak into the
        // surface runtime or the package API.
        const schedule = qualificationRequest.schedule
        if (schedule !== undefined && schedule !== true) {
          throw new Error('local client entry: schedule must be the boolean true when supplied')
        }
        const { runHostFoundationProbe } = await import('./host-foundation-probe.ts')
        const proof = await runHostFoundationProbe(context, {
          dshAnchor: options.dshAnchor,
          host,
          ...(workspacePath === undefined ? {} : { workspacePath }),
          ...(schedule === true ? { schedule: true } : {}),
          ...(workspaceResume !== true
            ? {}
            : {
                // The entry's own transport projection is the generation
                // authority the smoke already reads; the probe never resolves
                // the Client Context's `connection` service itself.
                readGeneration: () => transport?.status().generationId,
                dropCarrier: () => {
                  transport?.dropWebSocketsForQualification()
                  emit({
                    m4a0: 'qualification',
                    op: 'drop-websocket',
                    label: 'workspace-hold',
                    processRole: 'client',
                    pid: process.pid,
                  })
                },
              }),
          ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
        })
        emit({
          ...proof,
          processRole: 'client',
          ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
        })
        return false
      }
      emit({ m4a0: 'control-error', error: `local client entry: unknown op ${JSON.stringify(request.op)}` })
      return false
    })
    await stopped
  } catch (error) {
    // A signal/exit coordinator may already own the teardown (the startup was
    // aborted by `stop`). Wait for that ONE coordinator and do not report a
    // second cleanup or a duplicate failure for the expected cancellation.
    if (stopping !== undefined) {
      // Release a stop that is waiting for the one startup gate; this path is
      // the startup chain's own failure exit, so no `startLocalClient` call
      // can still arrive.
      startupReadyResolve?.()
      await stopping
      return
    }
    const failure = terminalError ?? error
    const primary = isErrorValue(failure) ? failure : new Error(safeErrorMessage(failure))
    const cleanupErrors: unknown[] = []
    const timedOut = await disposeWithinDeadline(async () => {
      if (rootReleased) return
      if (handle !== undefined) {
        try { await handle.dispose() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
        rootReleased = true
        return
      }
      try { interactionDelivery?.dispose() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
      try { peerSeat?.dispose() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
      try { await transport?.dispose() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
      try { await domainPrerequisites?.dispose() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
      try { await mountedDomains?.dispose() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
      startupGate?.cancel(primary)
      try { await loaderFiber?.dispose() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
      try { await context?.fiber.dispose() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
      rootReleased = true
    }, cleanupErrors)
    const filePrimary = clientFatalPrimaryWithCleanup(primary, cleanupErrors)
    const transportCleanupFailed = (isErrorValue(error) && (error as { cleanupFailed?: boolean }).cleanupFailed === true)
      || cleanupErrors.some(cleanupError => isErrorValue(cleanupError) && (cleanupError as { cleanupFailed?: boolean }).cleanupFailed === true)
    emit({
      m4a0: 'failure',
      processRole: 'client',
      phase: context === undefined ? 'startup' : 'after-context',
      pid: process.pid,
      ...traceTransportStatus(),
      ...(isLocalScopeErrorValue(failure) ? { code: failure.code } : {}),
      error: filePrimary.message,
      ...(filePrimary.stack === undefined ? {} : { stack: filePrimary.stack }),
      ...(filePrimary.cause === undefined ? {} : { cause: isErrorValue(filePrimary.cause) ? filePrimary.cause.message : safeErrorMessage(filePrimary.cause) }),
    })
    // Surface mode owns the tty: EVERY startup failure gets ONE concise,
    // actionable human line on stderr (a handoff Client gets its own restore
    // line; every other failure, including ordinary Host init / Loader /
    // assembly failures, gets the sanitized surface line). Never a bare exit 1.
    if (options.mode === 'surface') {
      // The file keeps the primary with its cleanup cause; the terminal
      // classification stays on the ORIGINAL failure so a typed scope code is
      // never lost behind an aggregate wrapper.
      const phase: ClientFatalPhase = handle === undefined
        ? context === undefined ? 'pre-context' : 'client-assembly'
        : 'client-runtime'
      const captured = captureRecoveryOnce()
      const automaticContext: ClientAutomaticRecoveryUnavailable | undefined =
        handoffStartupPending && expectedHostInstanceId !== undefined
          ? { kind: 'failed', detail: 'the replacement Client did not start; it is not retried automatically' }
          : failure instanceof LocalHostPublicationChangedError
            ? automaticUnavailableFor(failure) ?? { kind: 'unavailable', reason: 'automatic Client recovery could not be started' }
            : undefined
      const reportContext = startupHandoffReportContext({
        pending: handoffStartupPending,
        strictSessionId: strictHandoffSessionId,
        handoffMode: surfaceFacts.handoffRestore,
        capturedTarget: captured?.target,
        automatic: automaticContext,
        hostDiagnostics: isLocalScopeErrorValue(failure),
        hostRestartHint: false,
      })
      routeTerminalOutput(
        2,
        `${reportSurfaceClientFatal(failure, options.profile, phase, reportContext.isHandoff, process.env, filePrimary, reportContext.recovery)}\n`,
        text => { process.stderr.write(text) },
      )
    }
    process.stdin.pause()
    if (cleanupErrors.length === 0 && !timedOut && !transportCleanupFailed) {
      emit({ m4a0: 'cleanup', processRole: 'client', phase: 'after-context', pid: process.pid, status: 'completed' })
    } else {
      const cleanup = cleanupErrors[0] instanceof Error ? cleanupErrors[0] : new Error(String(cleanupErrors[0]))
      emit({
        m4a0: 'cleanup-failure',
        processRole: 'client',
        phase: 'after-context',
        pid: process.pid,
        error: cleanup.message,
      })
    }
    process.exitCode = 1
    if (timedOut || transportCleanupFailed) forceExitAfterCleanupFailure()
  } finally {
    process.stdin.pause()
    // The ONE shutdown tail: release the seat this mode actually holds (the
    // qualification Client seat; `surface`/`peer` hold none) BEFORE any
    // replacement Client can spawn. A reexec starts only for a fully successful
    // teardown; its child inherits this process's terminal only after the old
    // surface/root are gone.
    const programResumeForReexec = programResumeHandle?.forReexec()
    const handoffRequested = reexecIntent !== undefined || automaticRecovery !== undefined
    const reexecExitCode = await finishClientEntryShutdown({
      seat,
      profileDir,
      ...(clientTargetCompatibility === undefined ? {} : { compatibility: clientTargetCompatibility }),
      ...(!handoffRequested
        ? {}
        : {
            reexec: {
              ...(reexecIntent === undefined
                ? { automatic: automaticRecovery! }
                : { intent: reexecIntent }),
              teardownSucceeded: reexecTeardownSucceeded,
              cancelled: () => reexecCancelled,
              ...(handoffRecoveryContext === undefined ? {} : { recovery: handoffRecoveryContext }),
              ...(programResumeForReexec === undefined ? {} : { programResume: programResumeForReexec }),
            },
          }),
      emit,
      stderr: line => { routeTerminalOutput(2, `${line}\n`, text => { process.stderr.write(text) }) },
      reportFatal: report => {
        const phase = stopFatalPhase ?? (handle !== undefined
          ? 'client-runtime'
          : context === undefined ? 'pre-context' : 'client-assembly')
        const causes = [...stopCleanupErrors, ...(report.causes ?? [])]
        return reportStopClientFatal(
          report.failure,
          options.profile,
          phase,
          report.isHandoff,
          process.env,
          causes,
          report.recovery,
        )
      },
      onChildSpawned: child => { reexecChild = child },
    })
    if (reexecExitCode !== undefined) process.exitCode = reexecExitCode
    try {
      recordSink?.close()
    } catch (error) {
      process.exitCode = 1
      routeTerminalOutput(2, `local client entry: closing the surface record sink failed: ${error instanceof Error ? error.message : String(error)}\n`, text => { process.stderr.write(text) })
    }
  }
}

/**
 * Dispose the Client-owned root and classify a rejecting disposer as a real
 * cleanup failure. The requested success code becomes 1; an interrupt/signal
 * code keeps its nonzero identity. Never returns the success code after a
 * failed dispose, and a second stop call is prevented by the caller's latch.
 */
export async function stopLocalClient(
  handle: { dispose(): Promise<void> },
  requestedCode: number,
  emit: (record: Record<string, unknown>) => void = writeEntryRecord,
): Promise<number> {
  try {
    await handle.dispose()
    return requestedCode
  } catch (error) {
    emit({
      m4a0: 'cleanup-failure',
      processRole: 'client',
      phase: 'shutdown',
      pid: process.pid,
      error: error instanceof Error ? error.message : String(error),
      ...(error instanceof Error && error.stack !== undefined ? { stack: error.stack } : {}),
    })
    return requestedCode === 0 ? 1 : requestedCode
  }
}

/** Qualification-only hold in the pre-startup assignment window. */
async function waitForStartupHold(path: string, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + 60_000
  while (!existsSync(path)) {
    signal.throwIfAborted()
    if (Date.now() > deadline) {
      throw new Error(`local client entry: the pre-startup barrier was not released: ${path}`)
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  signal.throwIfAborted()
}

/** Why automatic recovery was not available for one surface fatal. */
export type ClientAutomaticRecoveryUnavailable =
  | { readonly kind: 'blocked'; readonly refusal: ClientReloadRefusal }
  | { readonly kind: 'unavailable'; readonly reason: string }
  | { readonly kind: 'failed'; readonly detail: string }

/** The disposable recovery facts carried into the ONE fatal report. */
export interface ClientFatalReportContext {
  readonly target: ClientRecoveryTarget
  /** A strict expected-instance child target that has not committed yet. */
  readonly strictTarget?: boolean
  /** The internal handoff semantics of a strict child failure. */
  readonly handoffMode?: 'same-host-transfer' | 'host-replacement'
  readonly automatic?: ClientAutomaticRecoveryUnavailable
  readonly hostDiagnostics?: boolean
  readonly hostRestartHint?: boolean
  readonly oldHostConfirmedStopped?: boolean
}

export interface StartupHandoffReportState {
  readonly pending: boolean
  readonly strictSessionId?: string
  readonly handoffMode?: 'same-host-transfer' | 'host-replacement'
  readonly capturedTarget?: ClientRecoveryTarget
  readonly automatic?: ClientAutomaticRecoveryUnavailable
  readonly hostDiagnostics?: boolean
  readonly hostRestartHint?: boolean
}

/**
 * Derive the ONE surface-fatal report context. Pre-commit handoff provenance
 * applies only while the child is still restoring; after handoff-restored the
 * same process reports an ordinary runtime fatal with its current Session.
 */
export function startupHandoffReportContext(
  state: StartupHandoffReportState,
): { readonly isHandoff: boolean; readonly recovery: ClientFatalReportContext } {
  const strictSessionId = state.pending
    && state.strictSessionId !== undefined
    && canonicalFullSessionId(state.strictSessionId)
    ? state.strictSessionId
    : undefined
  const target: ClientRecoveryTarget = strictSessionId !== undefined
    ? { kind: 'committed', sessionId: strictSessionId }
    : state.capturedTarget ?? { kind: 'unknown' }
  return {
    isHandoff: state.pending,
    recovery: {
      target,
      ...(strictSessionId === undefined ? {} : { strictTarget: true }),
      ...(state.pending && state.handoffMode !== undefined ? { handoffMode: state.handoffMode } : {}),
      ...(state.automatic === undefined ? {} : { automatic: state.automatic }),
      ...(state.hostDiagnostics === undefined ? {} : { hostDiagnostics: state.hostDiagnostics }),
      ...(state.hostRestartHint === undefined ? {} : { hostRestartHint: state.hostRestartHint }),
    },
  }
}

/** Quote an official Profile name for a copy-pasteable shell command. */
function shellProfileArg(profile: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (profile === '' || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(profile)) return undefined
  if (/^[A-Za-z0-9_.-]+$/u.test(profile)) return profile
  return platform === 'win32'
    ? `'${profile.replace(/['\u2018\u2019\u201a\u201b]/gu, character => character + character)}'`
    : `'${profile.replace(/'/gu, "'\\''")}'`
}

function usesNonDefaultDshHome(env: NodeJS.ProcessEnv): boolean {
  const configured = env.DSH_HOME
  return configured !== undefined && configured !== '' && configured !== join(homedir(), '.dsh')
}

function automaticRecoveryDetail(automatic: ClientAutomaticRecoveryUnavailable): string {
  if (automatic.kind === 'unavailable') return automatic.reason
  if (automatic.kind === 'failed') return automatic.detail
  switch (automatic.refusal) {
    case 'draft-text': return 'unsent draft text is present'
    case 'attachments': return 'staged attachments are present'
    case 'submission': return 'an accepted local write has not settled'
    case 'interaction': return 'a Question or Approval is still in progress'
    case 'transition': return 'a Session transition or fork is still in progress'
    case 'unsupported-platform': return 'this platform does not support automatic Client recovery'
    case 'unavailable': return 'Client recovery is unavailable in this process'
    case 'not-ready': return 'the Client was not ready to hand off'
  }
}

function localSafetyRefusal(automatic: ClientAutomaticRecoveryUnavailable): boolean {
  if (automatic.kind !== 'blocked') return false
  return automatic.refusal === 'draft-text'
    || automatic.refusal === 'attachments'
    || automatic.refusal === 'submission'
    || automatic.refusal === 'interaction'
    || automatic.refusal === 'transition'
}

/**
 * The human-facing surface line for one startup failure. Host Typed
 * protocol/auth/scope refusals keep their dedicated actionable line: the code,
 * the untouched Host and the public daemon management commands for THIS
 * official Profile. A Client-local failure is classified on the Client side
 * and never pretends `daemon logs` contains its detail. It never includes the
 * registry PID, the launch URL/token or a private profile path.
 */
export function surfaceStartupFailureLine(error: unknown, profile: string, phase: ClientFatalPhase = 'client-assembly'): string {
  if (isLocalScopeErrorValue(error)) {
    if (phase === 'client-runtime') {
      return `split client surface: local Host connection ended (${error.code}).`
    }
    if (error.code === 'B1_PLATFORM_UNSUPPORTED' || error.code === 'SCOPE_DIRECTORY_UNSAFE') {
      return `split client surface: cannot establish the local Host (${error.code}); the Host was not stopped.`
    }
    if (error.code === 'HOST_PROTOCOL_INCOMPATIBLE') {
      return 'HOST_PROTOCOL_INCOMPATIBLE: Another live local Host for this profile uses a different local protocol or DSH runtime. The Host has not been stopped or replaced.'
    }
    // Every other typed scope failure is a controlled code; never echo the raw
    // message (it can carry a private profile path / Host origin).
    return `split client surface: cannot establish the local Host (${error.code}); the Host was not stopped.`
  }
  return `split client surface: ${controlledSurfaceReason(error, phase)}`
}

/**
 * The ONE pure Client-local terminal summary. A missing Client module names
 * only the safely extracted specifier and points at reinstalling the TUI
 * plugin; every other failure stays a fixed controlled reason and never
 * suggests a Host restart, because the Host is not the failing component.
 */
function controlledSurfaceReason(error: unknown, phase: ClientFatalPhase): string {
  if (clientFatalKind(error, phase) === 'CLIENT_MODULE_MISSING') {
    const moduleName = clientModuleSpecifier(error) ?? 'unknown'
    return `CLIENT_MODULE_MISSING: required Client module ${moduleName} was not found; reinstall the TUI plugin with the supported DSH version. The Host was not stopped.`
  }
  if (phase === 'client-runtime') {
    return 'CLIENT_RUNTIME_FAILED: the Client terminated unexpectedly. The Host was not stopped.'
  }
  const entryPrefix = 'local client entry: '
  let raw: string
  try {
    raw = isErrorValue(error) ? error.message : String(error)
  } catch {
    raw = ''
  }
  if (raw.startsWith(entryPrefix)) {
    return `CLIENT_STARTUP_FAILED: ${sanitizeSurfaceText(raw.slice(entryPrefix.length))}. The Host was not stopped.`
  }
  return 'CLIENT_STARTUP_FAILED: startup failed before the TUI mounted. The Host was not stopped.'
}

/**
 * The ONE surface fatal reporter: build the pure terminal summary, append the
 * terminal-safe private-file locator, and write exactly one Client artifact.
 * Used only at the three real fatal entry points (outer catch, body catch and
 * the stop coordinator), never from an ordinary pure-function test path.
 */
export function reportSurfaceClientFatal(
  failure: unknown,
  profile: string,
  phase: ClientFatalPhase,
  isHandoff: boolean,
  env: NodeJS.ProcessEnv,
  primary: unknown = failure,
  recovery?: ClientFatalReportContext,
): string {
  const context = recovery ?? { target: { kind: 'unknown' as const } }
  const summary = isHandoff
    ? handoffStartupFailureLine(failure, context.handoffMode)
    : surfaceStartupFailureLine(failure, profile, phase)
  const target = context.target.kind === 'committed' && !canonicalFullSessionId(context.target.sessionId)
    ? { kind: 'unknown' as const }
    : context.target
  const profileArg = shellProfileArg(profile)
  const baseCommand = profileArg === undefined ? undefined : `dsh --profile ${profileArg}`
  const lines = [summary, `Profile: ${sanitizeSurfaceText(profile)}`]
  if (usesNonDefaultDshHome(env)) {
    lines.push('Use the same DSH_HOME when running these commands.')
  }
  const title = target.kind === 'committed' && target.title?.trim()
    ? sanitizeSurfaceText(target.title)
    : undefined
  const strictId = context.strictTarget === true && target.kind === 'committed' && canonicalFullSessionId(target.sessionId)
    ? target.sessionId
    : undefined
  if (strictId !== undefined) {
    lines.push(`Recovery target: ${strictId}`)
    if (title !== undefined) lines.push(`Session title: ${title}`)
    if (baseCommand === undefined) {
      lines.push('The replacement Client did not finish restoring this Session. Resume manually in the same DSH_HOME with this Session ID; the Profile name cannot be shown safely as a shell command.')
    } else {
      lines.push(
        'The replacement Client did not finish restoring this Session.',
        'Resume the session manually:',
        `  ${baseCommand} --session ${strictId}`,
      )
    }
  } else if (target.kind === 'committed' && canonicalFullSessionId(target.sessionId)) {
    lines.push(`Session: ${target.sessionId}`)
    if (title !== undefined) lines.push(`Session title: ${title}`)
    if (baseCommand === undefined) {
      lines.push('Resume the Session manually in the same DSH_HOME with this Session ID; the Profile name cannot be shown safely as a shell command.')
    } else {
      lines.push(
        context.oldHostConfirmedStopped === true
          ? 'Resume the session manually (this public command can start a Host):'
          : 'Resume the session manually:',
        `  ${baseCommand} --session ${target.sessionId}`,
      )
    }
  } else if (target.kind === 'sessionless') {
    lines.push('Session: none')
    if (baseCommand === undefined) {
      lines.push('Start a sessionless Client manually in the same DSH_HOME; the Profile name cannot be shown safely as a shell command.')
    } else {
      lines.push(
        context.oldHostConfirmedStopped === true
          ? 'Start a sessionless Client (this public command can start a Host):'
          : 'Start a sessionless Client:',
        `  ${baseCommand}`,
      )
    }
  } else {
    lines.push('Session: unknown')
    if (baseCommand === undefined) {
      lines.push('Open a Client manually in the same DSH_HOME and choose a Session from its session picker (/sessions); the Profile name cannot be shown safely as a shell command.')
    } else {
      lines.push(
        'Open a Client in this Profile and choose a Session from its session picker (/sessions):',
        `  ${baseCommand}`,
      )
    }
  }
  if (context.automatic !== undefined) {
    lines.push(`Automatic recovery: unavailable — ${automaticRecoveryDetail(context.automatic)}.`)
    if (localSafetyRefusal(context.automatic)) {
      lines.push('Local unsent content is not restored by exiting.')
    }
  }
  if (context.oldHostConfirmedStopped === true) {
    lines.push('The previous Host process has stopped.')
  }
  const defaultHostScoped = isLocalScopeErrorValue(failure)
  const hostDiagnostics = context.hostDiagnostics ?? defaultHostScoped
  const hostRestartHint = context.hostRestartHint
    ?? (defaultHostScoped && phase !== 'client-runtime' && !isHandoff && context.automatic === undefined)
  if (hostDiagnostics) {
    if (baseCommand === undefined) {
      lines.push('Inspect the Host with daemon status and daemon logs using the same Profile and DSH_HOME; the Profile name cannot be shown safely as a shell command.')
    } else {
      lines.push(
        'Inspect the Host:',
        `  ${baseCommand} daemon status`,
        `  ${baseCommand} daemon logs`,
      )
    }
  }
  if (hostRestartHint) {
    if (baseCommand !== undefined) {
      lines.push(
        'If you choose to recover the Host, run:',
        `  ${baseCommand} daemon restart`,
        'Recovery is not guaranteed; in-memory work is not restored.',
      )
    }
  }
  const result = writeClientFatalDiagnostic(primary, phase, env)
  lines.push(clientDiagnosticLocation(result))
  return lines.join('\n')
}

/**
 * The stop-coordinator report entry: merge its collected cleanup causes into
 * the ONE artifact primary while the terminal classification stays on the
 * original failure.
 */
export function reportStopClientFatal(
  failure: unknown,
  profile: string,
  phase: ClientFatalPhase,
  isHandoff: boolean,
  env: NodeJS.ProcessEnv,
  cleanupErrors: readonly unknown[],
  recovery?: ClientFatalReportContext,
): string {
  return reportSurfaceClientFatal(
    failure,
    profile,
    phase,
    isHandoff,
    env,
    clientFatalPrimaryWithCleanup(failure, cleanupErrors),
    recovery,
  )
}

/** Strip control characters, known credential carriers, URLs and absolute paths; bound the length. */
export function sanitizeSurfaceText(text: string): string {
  let out = text
    .replace(/\b(Authorization|Cookie|Set-Cookie)\s*:\s*[^\r\n]*/giu, '$1: <redacted>')
    .replace(/([?&](?:token|access_token|cookie)=)[^&#\s]+/giu, '$1<redacted>')
    // Quoted values must consume the whole literal, including JSON-escaped
    // quotes; otherwise the closing quote/space leaves the secret visible.
    .replace(/\b(token|access_token|password)\s*=\s*(?:\\?"(?:\\.|[^"\\])*\\?"|\\?'(?:\\.|[^'\\])*\\?'|[^\s&;,]+)/giu, '$1=<redacted>')
  out = out.replace(/[\u0000-\u001f\u007f]/gu, ' ')
  out = out.replace(/[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s'"]+/gu, '<url>')
  out = out.replace(/(?:\/[\w.@+-]+){2,}\/?/gu, '<path>')
  out = out.replace(/\s+/gu, ' ').trim().slice(0, 200)
  return out === '' ? 'startup failed' : out
}

/**
 * The human-facing line for ONE replacement-Client handoff failure. It names
 * the classified reason (expected Host absent/replaced/protocol, invalid
 * replacement package, or Session history open) and says how to recover
 * manually. Only fixed entry-owned messages are surfaced: an arbitrary
 * startup/spawn error may carry a private path or PID and is replaced with a
 * generic reason. No Cookie/token/launch URL ever enters this line. This is
 * intentionally NOT the daemon-restart guidance: a handoff failure is about a
 * replaced expected Client instance, not a Host that should be restarted.
 */
export function handoffStartupFailureLine(
  error: unknown,
  mode: 'same-host-transfer' | 'host-replacement' = 'same-host-transfer',
): string {
  let reason: string
  if (isLocalScopeErrorValue(error)) {
    if (error.code === 'HOST_HANDOFF_UNAVAILABLE') reason = 'the expected Host is no longer available'
    else if (error.code === 'HOST_IDENTITY_MISMATCH') reason = 'the live local Host is not the expected instance'
    else if (error.code === 'HOST_PROTOCOL_INCOMPATIBLE') reason = 'the expected Host uses a different local protocol or DSH runtime'
    else reason = 'the expected Host could not be authenticated'
  } else if (isErrorValue(error)
    && (error.message.startsWith('local client entry: ') || error.message.startsWith('local client reexec: '))) {
    // A self-authored message can embed an externally supplied Envelope key;
    // keep only the existing bounded/sanitized reason vocabulary.
    reason = sanitizeSurfaceText(error.message.slice(error.message.indexOf(': ') + 2))
  } else {
    reason = 'the replacement Client could not restore the expected Host and Session'
  }
  return mode === 'host-replacement'
    ? `Client handoff failed: ${reason}. The replacement Host was not proven usable. No further automatic recovery was attempted.`
    : `Client handoff failed: ${reason}. The Host was not stopped or replaced. Start a compatible Client manually to continue.`
}

/**
 * Read the internal Client mode. Absent/empty keeps the frozen B1
 * `qualification` contract; `surface` is the internal real-terminal mode. Any
 * other value fails closed (never a silent default).
 */
function clientModeFromEnvironment(): LocalClientEntryMode {
  const raw = process.env.SPLIT_PROCESS_CLIENT_MODE
  if (raw === undefined || raw === '') return 'qualification'
  if (raw === 'qualification' || raw === 'surface' || raw === 'peer') return raw
  throw new Error(`local client entry: invalid SPLIT_PROCESS_CLIENT_MODE ${JSON.stringify(raw)}; expected "qualification", "surface" or "peer"`)
}

/** Read the launcher environment; a missing anchor is a hard startup failure. */
function optionsFromEnvironment(): LocalClientEntryOptions {
  const dshAnchor = process.env.SPLIT_PROCESS_DSH_ANCHOR
  if (dshAnchor === undefined || dshAnchor === '') {
    throw new Error('local client entry: SPLIT_PROCESS_DSH_ANCHOR must name the installed @deepseek-ai/dsh/package.json')
  }
  return {
    dshAnchor,
    profile: process.env.SPLIT_PROCESS_PROFILE ?? 'pi-tui',
    mode: clientModeFromEnvironment(),
  }
}

/**
 * The ONE allowed lazy composition edge into `app/bootstrap.ts`. It appears
 * after the official `PluginPackages` resolution mount in source order and is
 * only called after `await packageFiber` in both the surface and companion
 * paths.
 */
const loadBootstrapModule = () => import('../bootstrap.ts')

async function disposeCompanionContextWithinDeadline(
  context: Context,
  diag: ReturnType<typeof createDiag>,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<'timeout'>(resolveTimeout => {
      timer = setTimeout(() => resolveTimeout('timeout'), COMPANION_TEARDOWN_DEADLINE_MS)
    })
    const outcome = await Promise.race([
      context.fiber.dispose().then(() => 'disposed' as const),
      timeout,
    ])
    if (outcome === 'timeout') {
      diag.warn('companion client: teardown deadline exceeded', {
        deadlineMs: COMPANION_TEARDOWN_DEADLINE_MS,
      })
      throw companionTeardownTimeout()
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** The private one-shot remote launch channel set by the daemon launcher. */
const REMOTE_LAUNCH_ENVELOPE_ENV = 'SPLIT_PROCESS_REMOTE_LAUNCH_V1'

/** The strictly decoded zero-credential remote launch facts. */
export interface RemoteLaunchPayload {
  readonly baseUrl: string
  readonly relogin?: boolean
  readonly sessionLaunch?: CliSessionLaunchIntent
  readonly presetId?: string
}

/** Decode the dedicated remote launch envelope fail-closed. */
export function decodeRemoteLaunchEnvelope(raw: string): RemoteLaunchPayload {
  if (Buffer.byteLength(raw, 'utf8') > MAX_CLIENT_LAUNCH_ENVELOPE_BYTES) {
    throw new Error('remote client entry: the remote launch envelope exceeds 16 KiB')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    throw new Error('remote client entry: the remote launch envelope is not valid JSON')
  }
  if (!isRecord(parsed)) throw new Error('remote client entry: the remote launch envelope must be a JSON object')
  for (const key of Object.keys(parsed)) {
    if (key !== 'version' && key !== 'baseUrl' && key !== 'relogin' && key !== 'sessionLaunch' && key !== 'presetId') {
      throw new Error('remote client entry: unexpected remote launch envelope key')
    }
  }
  if (parsed.version !== 1) throw new Error('remote client entry: the remote launch envelope version must be 1')
  if (typeof parsed.baseUrl !== 'string' || parsed.baseUrl === '') {
    throw new Error('remote client entry: the remote launch envelope baseUrl must be a non-empty string')
  }
  const rawUrl = parsed.baseUrl
  if (/[\u0000-\u0020\u007f]/u.test(rawUrl) || rawUrl.includes('?') || rawUrl.includes('#') || rawUrl.includes('@')
    || !/^https?:\/\//iu.test(rawUrl)) {
    throw new Error('remote client entry: the remote launch envelope baseUrl is invalid')
  }
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error('remote client entry: the remote launch envelope baseUrl is malformed')
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.hostname === ''
    || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new Error('remote client entry: the remote launch envelope baseUrl is not canonical')
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  const payload: {
    baseUrl: string
    relogin?: boolean
    sessionLaunch?: CliSessionLaunchIntent
    presetId?: string
  } = { baseUrl: url.href }
  if ('relogin' in parsed) {
    if (typeof parsed.relogin !== 'boolean') throw new Error('remote client entry: the remote launch relogin must be boolean')
    if (parsed.relogin) payload.relogin = true
  }
  if ('sessionLaunch' in parsed) {
    let launch: CliSessionLaunchIntent
    try {
      launch = decodeLaunchIntent(parsed.sessionLaunch)
    } catch {
      throw new Error('remote client entry: the remote launch envelope sessionLaunch is invalid')
    }
    if (launch.kind === 'continue') {
      throw new Error('remote client entry: remote mode has no local workspace mapping for --continue')
    }
    payload.sessionLaunch = launch
  }
  if ('presetId' in parsed) {
    if (typeof parsed.presetId !== 'string' || parsed.presetId.trim() === '') {
      throw new Error('remote client entry: the remote launch presetId must be a non-empty string')
    }
    payload.presetId = parsed.presetId
  }
  return payload
}

/** The launcher-supplied facts one remote TUI Client process needs. */
export interface RemoteLocalClientEntryOptions extends RemoteLaunchPayload {
  readonly dshAnchor: string
  readonly profile: string
}

/** Injectable composition seams for the remote Client entry tests. */
export interface RemoteLocalClientEntryDeps {
  readonly env?: NodeJS.ProcessEnv
  readonly hostModules?: Pick<
    OfficialClientHostModules,
    'Context' | 'PluginPackages' | 'Loader' | 'loadProfile' | 'createRuntimeResolution' | 'resolveDshHome' | 'resolveProfileDir'
  >
  readonly dshHome?: string
  readonly stdin?: HiddenTtyInput
  readonly stderr?: { write(text: string): unknown }
  readonly fetch?: typeof fetch
  readonly store?: import('./remote-credential-store.ts').RemoteCredentialStore
  readonly diag?: import('../../runtime/process/diagnostics.ts').Diag
  /** Test-only module seams for the process composition boundaries. */
  readonly modules?: RemoteLocalClientEntryModuleOverrides
}

/** Injectable process-composition modules for deterministic entry tests. */
export interface RemoteLocalClientEntryModuleOverrides {
  readonly authenticateRemoteClient?: typeof import('./remote-auth.ts').authenticateRemoteClient
  readonly installLocalTransport?: typeof import('./local-transport.ts').installLocalTransport
  readonly awaitLocalTransportReady?: typeof import('./local-transport.ts').awaitLocalTransportReady
  readonly mountSurfaceClientDomainPrerequisites?: typeof import('./client-bootstrap.ts').mountSurfaceClientDomainPrerequisites
  readonly startLocalClient?: typeof import('./client-bootstrap.ts').startLocalClient
  readonly createRemoteLeaseOwner?: typeof import('../remote/remote-lease-owner.ts').createRemoteLeaseOwner
}

/** The remote surface runner settlement: no local-only implicit capability. */
export function remoteRunnerStartupSettlement(input: {
  readonly surfaceReady: () => void
  readonly surfaceFailed: (error: unknown) => void
  readonly presencePeerScope: object
}): RunnerStartupSettlement {
  return {
    surfaceReady: input.surfaceReady,
    surfaceFailed: input.surfaceFailed,
    presencePeerScope: input.presencePeerScope,
  }
}

/** A remote Client cwd is never a verified Host workspace proof. */
export const REMOTE_CLIENT_LAUNCH_WORKSPACE: LaunchWorkspaceVerdict = Object.freeze({
  kind: 'unverified',
  reason: 'Remote TUI client cwd is not on the Host machine',
})

function sanitizeRemoteEntryText(text: string): string {
  return text
    .replace(/\b(Authorization|Cookie|Set-Cookie)\s*:\s*[^\r\n]*/giu, '$1: <redacted>')
    .replace(/https?:\/\/[^\s'"]+/giu, '<url>')
    .replace(/([?&](?:token|cookie|access_token)=)[^&#\s]+/giu, '$1<redacted>')
    .replace(/[\r\n]+/gu, ' ')
    .trim()
    .slice(0, 512)
}

function isRemoteLoginCancellation(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'RemoteLoginCancelledError' || (error as Error & { code?: unknown }).code === 'REMOTE_LOGIN_CANCELLED'
}

function remoteEntryFailureLine(error: unknown): string {
  if (isRemoteLoginCancellation(error)) return 'dsh-pi-tui remote: sign-in cancelled'
  if (error instanceof Error && (error.name === 'RemoteAuthFailureError' || (error as Error & { code?: unknown }).code === 'HOST_AUTH_FAILED')) {
    const message = error.message
    const line = sanitizeRemoteEntryText(message)
    return `dsh-pi-tui remote: ${line.includes('--relogin') ? line : `${line} (retry with --relogin)`}`
  }
  const message = error instanceof Error ? error.message : String(error)
  const sanitized = sanitizeRemoteEntryText(message)
  return `dsh-pi-tui remote: ${sanitized === '' ? 'startup failed' : sanitized}`
}

function remoteEntryExitCode(error: unknown): number {
  return isRemoteLoginCancellation(error) ? 130 : 1
}

/**
 * The remote TUI Client process body: authenticate to the remote Host with
 * the local 0600 cache, assemble the SAME official Client Domain/UI/runtime
 * graph as the local surface, await the first exact remote Lease before any
 * surface mount, and dispose strictly in the trap-1 order. It never calls
 * `ensureLocalHost`, never creates local discovery/singleton files and never
 * supplies local-only resume/admin/reload/companion capabilities.
 */
export async function runRemoteLocalClientEntry(
  options: RemoteLocalClientEntryOptions,
  deps: RemoteLocalClientEntryDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env
  const ownsDiag = deps.diag === undefined
  const releaseDiagnosticScope = acquireDiagnosticScope('client', env)
  const diag = deps.diag ?? diagFromEnv(env, 'client')
  const stderr = deps.stderr ?? process.stderr
  const startupAbort = new AbortController()
  let stopping: Promise<number> | undefined
  let startupPromise: Promise<void> | undefined
  let resolveStopped: ((code: number) => void) | undefined
  const stopped = new Promise<number>(resolve => { resolveStopped = resolve })
  let terminalError: unknown
  let compositionDone = false
  let handle: LocalClientHandle | undefined
  let context: import('@deepseek-ai/cordis').Context | undefined
  let loaderFiber: Fiber | undefined
  let clientLoader: import('@deepseek-ai/cordis-plugin-loader').Loader | undefined
  let startupGate: InteractionStartupGate | undefined
  let installedTransport: InstalledLocalClientTransport | undefined
  let transport: LocalClientTransport | undefined
  let domainPrerequisites: MountedRemoteClientDomainPrerequisites | undefined
  let mountedDomains: MountedRemoteClientDomains | undefined
  let interactionDelivery: SplitClientInteractionDeliveryOwner | undefined
  let leaseOwner: RemoteLeaseOwner | undefined
  let authSession: RemoteAuthSession | undefined
  let renewal: RemoteRenewalController | undefined
  let clientPluginPackages: import('../client-extensions/discovery.ts').CurrentClientPackageLookup | undefined
  let activeBridge: import('./local-client-surface.ts').LocalClientSurfaceBridge | undefined
  const fatalReported = { done: false }

  const reportFatalOnce = (error: unknown): void => {
    if (fatalReported.done) return
    fatalReported.done = true
    routeTerminalOutput(2, `${remoteEntryFailureLine(error)}\n`, text => {
      try { stderr.write(text) } catch { /* best effort */ }
    })
  }

  const disposePartial = async (errors: unknown[]): Promise<void> => {
    const attempt = async (dispose: (() => void | Promise<void>) | undefined): Promise<void> => {
      if (dispose === undefined) return
      try { await dispose() } catch (error) { errors.push(error) }
    }
    try { interactionDelivery?.dispose() } catch (error) { errors.push(error) }
    interactionDelivery = undefined
    if (leaseOwner !== undefined) {
      try { leaseOwner.dispose() } catch (error) { errors.push(error) }
      leaseOwner = undefined
    }
    if (renewal !== undefined) {
      const current = renewal
      renewal = undefined
      await attempt(() => current.dispose())
    }
    if (authSession !== undefined) {
      const current = authSession
      authSession = undefined
      await attempt(() => current.dispose())
    }
    if (transport !== undefined) {
      const current = transport
      transport = undefined
      installedTransport = undefined
      await attempt(() => current.dispose())
    }
    if (domainPrerequisites !== undefined) {
      const current = domainPrerequisites
      domainPrerequisites = undefined
      await attempt(() => current.dispose())
    }
    if (mountedDomains !== undefined) {
      const current = mountedDomains
      mountedDomains = undefined
      await attempt(() => current.dispose())
    }
    try { startupGate?.cancel(terminalError ?? new Error('remote client entry: stop requested during startup')) } catch (error) { errors.push(error) }
    if (loaderFiber !== undefined) {
      const current = loaderFiber
      loaderFiber = undefined
      await attempt(() => current.dispose())
    }
    if (context !== undefined) {
      const current = context
      context = undefined
      await attempt(() => current.fiber.dispose())
    }
  }

  const stop = (requestedCode: number, failure?: unknown): Promise<number> => {
    if (stopping !== undefined) return stopping
    if (failure !== undefined) terminalError ??= failure
    startupAbort.abort(failure ?? new Error('remote client entry: stop requested'))
    stopping = (async (): Promise<number> => {
      if (startupPromise !== undefined) {
        try { await startupPromise } catch { /* startup owns no uncaught rejection */ }
      }
      const errors: unknown[] = []
      if (handle !== undefined) {
        const current = handle
        handle = undefined
        try { await current.dispose() } catch (error) { errors.push(error) }
      } else {
        await disposePartial(errors)
      }
      const fatal = failure ?? terminalError
      if (fatal !== undefined) reportFatalOnce(fatal)
      for (const error of errors) {
        try { diag.warn('remote client entry cleanup failed', { error: sanitizeRemoteEntryText(error instanceof Error ? error.message : String(error)) }) } catch { /* diagnostics never throw */ }
      }
      let code = requestedCode
      if (errors.length > 0 && code === 0) code = 1
      try { process.stdin.pause() } catch { /* best effort */ }
      resolveStopped?.(code)
      resolveStopped = undefined
      return code
    })()
    return stopping
  }

  const onRemoteSigTerm = (): void => {
    runDetached('remote client: SIGTERM shutdown', () => stop(0), { diag })
  }
  const onRemoteSigInt = (): void => {
    runDetached('remote client: SIGINT shutdown', () => stop(130), { diag })
  }
  const onRemoteTerminalEnd = (): void => {
    runDetached('remote client: terminal EOF shutdown', () => stop(0), { diag })
  }
  process.on('SIGTERM', onRemoteSigTerm)
  process.on('SIGINT', onRemoteSigInt)
  const inputStream = (deps.stdin ?? process.stdin) as unknown as {
    on(event: string, listener: (...args: any[]) => void): unknown
    removeListener(event: string, listener: (...args: any[]) => void): unknown
  }
  inputStream.on('end', onRemoteTerminalEnd)
  inputStream.on('close', onRemoteTerminalEnd)

  let transportModule: typeof import('./local-transport.ts') | undefined
  const onTransportFatal = (error: unknown): void => {
    terminalError ??= error
    if (stopping !== undefined) return
    if (!compositionDone) {
      // A current 401/403 or identity fatal during Domain completion must abort
      // the pending readiness wait instead of stranding startup.
      startupAbort.abort(terminalError)
      return
    }
    runDetached('remote client: terminal transport failure', () => stop(1, terminalError), { diag })
  }

  const start = async (): Promise<void> => {
    const hostModules = deps.hostModules ?? await loadOfficialClientHost(options.dshAnchor)
    const dshHome = deps.dshHome ?? hostModules.resolveDshHome()
    const profileDir = hostModules.resolveProfileDir(options.profile, dshHome)
    const installedDshVersion = readInstalledDshVersion(options.dshAnchor)
    const authenticateRemoteClient = deps.modules?.authenticateRemoteClient
      ?? (await import('./remote-auth.ts')).authenticateRemoteClient
    transportModule = await import('./local-transport.ts')
    const auth = await authenticateRemoteClient({
      dshAnchor: options.dshAnchor,
      dshVersion: installedDshVersion,
      dshHome,
      baseUrl: options.baseUrl,
      policy: 'tui',
      ...(options.relogin === true ? { relogin: true } : {}),
      ...(deps.store === undefined ? {} : { store: deps.store }),
      ...(deps.stdin === undefined ? {} : { stdin: deps.stdin }),
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      stderr,
      diag,
      signal: startupAbort.signal,
    })
    authSession = auth
    startupAbort.signal.throwIfAborted()
    const loadedProfile = hostModules.loadProfile('split-process-client', options.profile, options.dshAnchor)
    const resolution = await hostModules.createRuntimeResolution({
      installAnchor: options.dshAnchor,
      profile: loadedProfile,
    })
    context = new hostModules.Context()
    const clientContext = context
    const packageFiber = clientContext.plugin(hostModules.PluginPackages as never, { resolution } as never)
    await packageFiber
    clientPluginPackages = clientContext.get('pluginPackages') as unknown as
      import('../client-extensions/discovery.ts').CurrentClientPackageLookup | undefined
    startupAbort.signal.throwIfAborted()
    loaderFiber = clientContext.plugin(hostModules.Loader as never, {
      baseUrl: pathToFileURL(join(profileDir, 'package.json')).href,
    } as never)
    await loaderFiber
    const loader = clientContext.get('loader') as import('@deepseek-ai/cordis-plugin-loader').Loader | undefined
    if (loader === undefined) throw new Error('remote client entry: the official Cordis Loader did not install')
    clientLoader = loader
    startupGate = createInteractionStartupGate()
    loader.builtins[INTERACTION_STARTUP_GATE] = startupGate.plugin as never
    await loader.create({ name: `cordis:${INTERACTION_STARTUP_GATE}` })
    startupAbort.signal.throwIfAborted()
    if (!startupGate.pending) throw new Error('remote client entry: the interaction startup gate failed before the transport install')
    const transportApi = transportModule
    const installLocalTransport = deps.modules?.installLocalTransport ?? transportApi.installLocalTransport
    installedTransport = await installLocalTransport(clientContext, {
      mode: 'remote',
      baseUrl: options.baseUrl,
      cookieSource: auth.cookieSource,
      dshVersion: installedDshVersion,
      expectedIdentity: auth.identity,
      dshAnchor: options.dshAnchor,
      diag,
      signal: startupAbort.signal,
      onFatal: onTransportFatal,
    })
    transport = installedTransport
    startupAbort.signal.throwIfAborted()
    const bootstrap = await import('./client-bootstrap.ts')
    const mountDomainPrerequisites = deps.modules?.mountSurfaceClientDomainPrerequisites
      ?? bootstrap.mountSurfaceClientDomainPrerequisites
    domainPrerequisites = await mountDomainPrerequisites(clientContext, {
      dshAnchor: options.dshAnchor,
      profileDir,
    })
    const remote = clientContext.get('remote') as unknown as SplitClientInteractionEventsSource | undefined
    if (remote === undefined) throw new Error('remote client entry: the official Client Remote service did not install')
    interactionDelivery = createSplitClientInteractionDelivery({
      remote,
      sessions: domainPrerequisites.sessions,
      generation: installedTransport.connection.generation,
    })
    const typert = clientContext.get('typert') as unknown as {
      contexts: { getClient(name: string): unknown }
    } | undefined
    const agentResolver = typert?.contexts.getClient('agent')
    assertInteractionStartupReady(startupGate, agentResolver)
    startupGate.release()
    const awaitLocalTransportReady = deps.modules?.awaitLocalTransportReady ?? transportApi.awaitLocalTransportReady
    transport = await awaitLocalTransportReady(installedTransport, { signal: startupAbort.signal })
    startupAbort.signal.throwIfAborted()
    if (terminalError !== undefined) throw terminalError
    mountedDomains = await domainPrerequisites.complete({ signal: startupAbort.signal })
    domainPrerequisites = undefined
    startupAbort.signal.throwIfAborted()
    if (terminalError !== undefined) throw terminalError
    const mounted = mountedDomains
    const remoteClientNamespace = (mounted.remote as unknown as {
      readonly piTuiRemoteClient?: PiTuiRemoteClientNamespace
    }).piTuiRemoteClient
    if (remoteClientNamespace === undefined) {
      throw new Error('remote client entry: the Host does not provide the required piTuiRemoteClient namespace')
    }
    const makeRemoteLeaseOwner = deps.modules?.createRemoteLeaseOwner ?? createRemoteLeaseOwner
    leaseOwner = makeRemoteLeaseOwner({
      capability: remoteClientNamespace,
      generation: transport.connection.generation,
      diag,
    })
    await leaseOwner.ensureLease(startupAbort.signal)
    startupAbort.signal.throwIfAborted()
    const remoteAccess = (mounted.remote as unknown as {
      readonly piTuiRemoteAccess?: {
        getLoginUrl(request?: { readonly baseUrl?: string }): Promise<import('../../runtime/remote/session-writer-remote.ts').RemoteResultLike<{ readonly url: string }>>
      }
    }).piTuiRemoteAccess
    renewal = auth.startRenewal({
      getLoginUrl: remoteAccess === undefined
        ? async () => { throw new Error('the Host does not provide the piTuiRemoteAccess namespace') }
        : request => remoteAccess.getLoginUrl(request),
      generation: transport.connection.generation,
      onAuthFailure: error => {
        terminalError ??= error
        if (stopping !== undefined) return
        if (!compositionDone) {
          startupAbort.abort(terminalError)
          return
        }
        runDetached('remote client: renewal authentication failure', () => stop(1, error), { diag })
      },
      diag,
      signal: startupAbort.signal,
    })
    startupAbort.signal.throwIfAborted()
    const clientContextForRunner = clientContext
    const mountRunner: NonNullable<LocalClientComposition['mountRunner']> = async input => {
      const bridge = createLocalClientSurfaceBridge(code => {
        runDetached('remote client: surface exit', () => stop(code), { diag })
      })
      activeBridge = bridge
      const { applyRunnerWithRuntime } = await loadBootstrapModule()
      let runnerFiber: Fiber | undefined
      try {
        runnerFiber = clientContextForRunner.plugin(pluginContext => {
          applyRunnerWithRuntime(pluginContext, input.config, input.override, remoteRunnerStartupSettlement({
            surfaceReady: () => bridge.markMounted(),
            surfaceFailed: error => bridge.fail(error),
            presencePeerScope: clientContextForRunner,
          }), REMOTE_CLIENT_LAUNCH_WORKSPACE)
        })
        await runnerFiber
      } catch (error) {
        bridge.fail(error)
        throw error
      }
      const fiber = runnerFiber
      return {
        ready: bridge.ready,
        stopped: bridge.stopped,
        dispose: async (): Promise<void> => { await fiber.dispose() },
        ...(fiber.uid == null ? {} : { fiberUid: fiber.uid }),
      }
    }
    clientContextForRunner.provide('appExit', (code: number) => { activeBridge?.requestStop(code) })
    const startupFacts: LocalClientStartupFacts = {
      ...(options.sessionLaunch === undefined ? {} : { sessionLaunch: options.sessionLaunch }),
      ...(options.presetId === undefined ? {} : { presetId: options.presetId }),
    }
    const composition: LocalClientComposition = {
      mode: 'surface',
      signal: startupAbort.signal,
      transport,
      host: { kind: 'remote', identity: auth.identity, baseUrl: auth.baseUrl },
      dshAnchor: options.dshAnchor,
      authenticatedFetch: transport.authenticatedFetch,
      domains: mounted,
      interactionDelivery,
      mountRunner,
      diag,
      leaseSource: leaseOwner,
      disposeLeaseSource: async (): Promise<void> => {
        leaseOwner?.dispose()
        leaseOwner = undefined
        if (renewal !== undefined) {
          const current = renewal
          renewal = undefined
          await current.dispose()
        }
      },
      ...(clientLoader === undefined || clientPluginPackages === undefined
        ? {}
        : {
            clientExtensions: {
              loader: clientLoader,
              pluginPackages: clientPluginPackages,
              parentURL: import.meta.url,
            },
          }),
    }
    const startLocalClientSurface = deps.modules?.startLocalClient ?? bootstrap.startLocalClient
    const started = await startLocalClientSurface(clientContextForRunner, startupFacts, undefined, composition)
    handle = started
    startupAbort.signal.throwIfAborted()
  }

  try {
    startupPromise = start()
    try {
      await startupPromise
    } catch (error) {
      if (stopping !== undefined) return await stopping
      const failure = terminalError ?? error
      return await stop(isRemoteLoginCancellation(failure) ? 130 : 1, failure)
    }
    if (stopping !== undefined) return await stopping
    if (terminalError !== undefined) return await stop(1, terminalError)
    compositionDone = true
    const code = await stopped
    return code
  } finally {
    process.removeListener('SIGTERM', onRemoteSigTerm)
    process.removeListener('SIGINT', onRemoteSigInt)
    inputStream.removeListener('end', onRemoteTerminalEnd)
    inputStream.removeListener('close', onRemoteTerminalEnd)
    try { if (ownsDiag) diag.dispose() } catch { /* diagnostics never throw */ }
    releaseDiagnosticScope()
  }
}

export interface CompanionLocalClientEntryDeps {
  readonly env?: NodeJS.ProcessEnv
  readonly hostModules?: Pick<
    OfficialClientHostModules,
    'Context' | 'PluginPackages' | 'Loader' | 'loadProfileDirectory' | 'createRuntimeResolution' | 'resolveProfileDir'
  >
  readonly packageRoot?: string
  /** Test/composition seam over the lazy session runner; production omits it. */
  readonly runCompanionSession?: (
    options: import('./companion-client-entry.ts').RunCompanionClientSessionOptions,
  ) => Promise<number>
}

/**
 * The companion Client entry body: read-only discovery/authentication FIRST,
 * then read-only Profile load + `Context`/`PluginPackages`, then the dynamic
 * `./companion-client-entry.ts` import (after `await packageFiber`). Only after
 * transport and the target domain mount does the session lazily load the
 * composition-zone host runners.
 */
export async function runCompanionLocalClientEntry(
  payload: CompanionLaunchPayloadV1,
  deps: CompanionLocalClientEntryDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env
  const hostModules = deps.hostModules ?? await loadOfficialClientHost(payload.dshAnchor)
  const profileDir = hostModules.resolveProfileDir(payload.profile, payload.dshHome)
  const invokedEntry = process.argv[1]
  const packageRoot = deps.packageRoot ?? installedPackageRootFromEntry(
    invokedEntry === undefined ? import.meta.url : pathToFileURL(invokedEntry).href,
  )
  const scope = inspectInstalledProfileScope({
    dshHome: payload.dshHome,
    profileDir,
    packageRoot,
    dshVersion: readInstalledDshVersion(payload.dshAnchor),
  }, payload.dshAnchor)
  const record = readLocalRecord(scope, payload.dshAnchor)
  if (record === undefined) {
    throw new Error('companion client: no local Host record exists for this profile scope')
  }
  if (record.instanceId !== payload.hostInstanceId) {
    throw new Error('companion client: the local Host instance does not match the launch payload')
  }
  const readKernel = (pid: number) => readKernelProcess(pid, payload.dshAnchor)
  if (inspectHostProcess(record, undefined, readKernel) !== 'alive') {
    throw new Error('companion client: the recorded Host process is not alive')
  }
  assertClientHostCompatible(record, scope)
  const startupAbort = new AbortController()
  const host = await authenticateLocalHost(record, scope, startupAbort.signal, payload.dshAnchor)
  if (host.identity.instanceId !== payload.hostInstanceId) {
    throw new Error('companion client: the authenticated Host instance does not match the launch payload')
  }

  const loadedProfile = hostModules.loadProfileDirectory('companion-client', profileDir, payload.dshAnchor)
  const resolution = await hostModules.createRuntimeResolution({
    installAnchor: payload.dshAnchor,
    profile: loadedProfile,
  })
  const context = new hostModules.Context()
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  const releaseScope = acquireDiagnosticScope('client', env)
  let sessionFailure: unknown
  let cleanupFailure: unknown
  let exitCode = 1
  try {
    try {
      await context.plugin(hostModules.PluginPackages as never, { resolution } as never)
      const runCompanionClientSession = deps.runCompanionSession
        ?? (await import('./companion-client-entry.ts')).runCompanionClientSession
      exitCode = await runCompanionClientSession({
        payload,
        host,
        scope,
        context,
        diag,
        startupAbort,
        loadBootstrapModule,
        profileDir,
        Loader: hostModules.Loader,
      })
    } catch (error) {
      sessionFailure = error
    }
  } finally {
    try {
      if (!isCompanionTeardownTimeout(sessionFailure)) {
        try {
          await disposeCompanionContextWithinDeadline(context, diag)
        } catch (error) {
          cleanupFailure = error
        }
      }
    } finally {
      diag.dispose()
      releaseScope()
    }
  }
  if (sessionFailure !== undefined && cleanupFailure !== undefined) {
    const failure = sessionFailure instanceof Error ? sessionFailure : new Error(String(sessionFailure))
    const merged = mergeCause(failure, cleanupFailure)
    if (isCompanionTeardownTimeout(sessionFailure) || isCompanionTeardownTimeout(cleanupFailure)) {
      throw Object.assign(merged, { companionTeardownTimedOut: true as const })
    }
    throw merged
  }
  if (sessionFailure !== undefined) throw sessionFailure
  if (cleanupFailure !== undefined) throw cleanupFailure
  return exitCode
}

function singleLineCompanionError(error: unknown): string {
  return safeErrorMessage(error).replace(/[\r\n]+/gu, ' ').trim()
}

/**
 * Decode, environment-sanitize and run one `--companion-v1` launch. All
 * failures leave through the independent human-readable stderr line; this
 * branch never enters the surface JSON failure path.
 */
export async function runCompanionClientLaunch(
  encoded: string,
  options: {
    readonly stderr?: { write(text: string): unknown }
    readonly env?: NodeJS.ProcessEnv
    readonly deps?: CompanionLocalClientEntryDeps
    readonly onTeardownTimeout?: () => void
  } = {},
): Promise<number> {
  const stderr = options.stderr ?? process.stderr
  try {
    const payload = decodeCompanionLaunchPayload(encoded)
    scrubCompanionEnvironment(options.env ?? process.env, payload.dshHome)
    return await runCompanionLocalClientEntry(payload, {
      ...(options.deps ?? {}),
      ...(options.env === undefined ? {} : { env: options.env }),
    })
  } catch (error) {
    stderr.write(`companion client failed: ${singleLineCompanionError(error)}\n`)
    if (isCompanionTeardownTimeout(error)) options.onTeardownTimeout?.()
    return 1
  }
}

if (import.meta.main) {
  const remoteEncoded = process.env[REMOTE_LAUNCH_ENVELOPE_ENV]
  if (remoteEncoded !== undefined && remoteEncoded !== '') {
    try {
      const payload = decodeRemoteLaunchEnvelope(remoteEncoded)
      const { dshAnchor, profile } = optionsFromEnvironment()
      process.exitCode = await runRemoteLocalClientEntry({ dshAnchor, profile, ...payload })
    } catch (error) {
      routeTerminalOutput(2, `${remoteEntryFailureLine(error)}\n`, text => {
        try { process.stderr.write(text) } catch { /* best effort */ }
      })
      process.exitCode = remoteEntryExitCode(error)
    }
  } else {
    let companionEncoded: string | undefined
    let companionArgvError: unknown
    try {
      companionEncoded = parseCompanionLaunchArgv(process.argv)
    } catch (error) {
      companionArgvError = error
    }
    if (companionArgvError !== undefined) {
      process.stderr.write(`companion client failed: ${singleLineCompanionError(companionArgvError)}\n`)
      process.exitCode = 1
    } else if (companionEncoded !== undefined) {
      process.exitCode = await runCompanionClientLaunch(companionEncoded, {
        onTeardownTimeout: () => {
          abandonDiagnosticScope()
          process.stdin.pause()
          setImmediate(() => { process.exit(1) })
        },
      })
    } else {
      try {
        await runLocalClientEntry(optionsFromEnvironment())
      } catch (error) {
        const record = {
          m4a0: 'failure',
          processRole: 'client',
          phase: 'startup',
          pid: process.pid,
          ...(error instanceof LocalScopeError ? { code: error.code } : {}),
          error: error instanceof Error ? error.message : String(error),
          ...(error instanceof Error && error.stack !== undefined ? { stack: error.stack } : {}),
        }
        if (process.env.SPLIT_PROCESS_CLIENT_MODE === 'surface') {
          // Surface mode owns the tty: a launcher/startup failure is a human line
          // on stderr plus ONE private Client artifact, never a JSON record on the
          // terminal. This outer catch covers failures before the body try
          // (environment/anchor/early assembly), so it owns the `pre-entry` phase
          // even when no Client Context or record sink exists.
          const handoff = process.env.SPLIT_PROCESS_CLIENT_EXPECTED_INSTANCE_ID
          const rawHandoffMode = process.env.SPLIT_PROCESS_CLIENT_HANDOFF_MODE
          const handoffActive = handoff !== undefined && handoff !== '' && !startupHandoffRestoredInProcess
          const confirmedHandoff = handoffActive && INSTANCE_ID_PATTERN.test(handoff)
            && (rawHandoffMode === undefined || rawHandoffMode === '' || rawHandoffMode === 'host-replacement')
          const exact = confirmedHandoff
            && process.env.SPLIT_PROCESS_CLIENT_SESSION !== undefined
            && canonicalFullSessionId(process.env.SPLIT_PROCESS_CLIENT_SESSION)
            ? process.env.SPLIT_PROCESS_CLIENT_SESSION
            : undefined
          const line = reportSurfaceClientFatal(
            error,
            process.env.SPLIT_PROCESS_PROFILE ?? 'pi-tui',
            'pre-entry',
            handoffActive,
            process.env,
            error,
            {
              target: exact === undefined ? { kind: 'unknown' } : { kind: 'committed', sessionId: exact },
              ...(exact === undefined ? {} : { strictTarget: true }),
              ...(confirmedHandoff && rawHandoffMode === 'host-replacement'
                ? { handoffMode: 'host-replacement' as const }
                : {}),
              ...(!handoffActive
                ? {}
                : { automatic: { kind: 'failed' as const, detail: 'the replacement Client did not start; it is not retried automatically' } }),
              hostDiagnostics: isLocalScopeErrorValue(error),
              hostRestartHint: false,
            },
          )
          routeTerminalOutput(2, `${line}\n`, text => { process.stderr.write(text) })
        } else {
          writeEntryRecord(record)
        }
        process.exit(1)
      }
    }
  }
}
