/**
 * The M6-2C daemon management control plane.
 *
 * This is the ONE module that turns a typed `DaemonControlIntent` into a real
 * local OS observation or an explicit supervision transition for ONE official
 * Profile. It owns no Host business object: Host readiness is always the
 * existing authenticated `/connect` Cookie + identity echo + fresh kernel
 * identity handshake (Linux `/proc` starttime, macOS Darwin schema 2), and a
 * Host stop remains the existing `runProfile` shutdown owner reached either
 * through the verified profile unit's manager SIGTERM, a verified user-level
 * launchd job's `bootout`, or a single verified-PID POSIX SIGTERM when the
 * authenticated Host is independent.
 *
 * `status` and `logs` are strictly read-only: they never create the profile run
 * directory, never write a service definition, never start a Host and never
 * touch a Session. The mutating verbs (start, stop, restart, install, uninstall,
 * enable and disable) are serialized by one short-lived profile-scoped admin
 * seat: Linux holds the abstract-socket name, macOS holds the Darwin `O_EXLOCK` `admin` seat
 * file beside the Host singleton seat. The kernel releases it when the command
 * dies, so there is no persistent lock file or second state machine.
 *
 * @module app/remote-process/local-daemon-control
 */

import { execFile } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import {
  readKernelProcess,
  sameKernelProcess,
  type KernelObservation,
  type KernelProcessIdentity,
} from '../../runtime/native-process/identity.ts'
import {
  assertClientHostCompatible,
  assertRecordedHostKernelIdentityCurrent,
  authenticateLocalHost,
  ensureLocalHost,
  inspectHostProcess,
  readLocalRecord,
  sameLocalInstanceRecord,
  type EnsureLocalHostOptions,
  type LocalInstanceRecord,
  type VerifiedLocalHost,
} from './local-discovery.ts'
import {
  bindDarwinKernelSeat,
  bindProcessSeat,
  bindProfileKernelSeat,
  darwinHostProfileSeatDir,
  ensureInstalledProfileScopeDirectory,
  inspectProfileScope,
  LocalScopeError,
  materializeBuild,
  readBundleVersion,
  readLinuxStarttime,
  type LocalScope,
  type LocalScopeIdentity,
  type ProfileScopeIdentity,
} from './local-scope.ts'
import {
  buildUnitName,
  collectLaunchdProfileFacts,
  collectLaunchdUnitFacts,
  inspectOwnedProfileUnit,
  installProfileHostUnit,
  queryOwnedProfileUnit,
  runSystemctl,
  selectRuntimeDir,
  setOwnedProfileUnitEnablement,
  stopOwnedProfileUnit,
  uninstallOwnedProfileUnit,
  verifyDetachedHostEntry,
  type OwnedProfileUnit,
  type OwnedProfileUnitInspection,
  type OwnedProfileUnitState,
  type RequiredNativeTarget,
  type SystemctlRunner,
} from './local-host-manager.ts'
import {
  inspectLaunchdService,
  inspectOwnedLaunchdUnit,
  installLaunchdUnit,
  launchdLogPaths,
  launchdServiceMatches,
  startLaunchdService,
  stopLaunchdService,
  uninstallLaunchdUnit,
  type LaunchdAdapterDeps,
  type LaunchdProfileFacts,
  type LaunchdServiceObservation,
  type LaunchctlRunner,
  type LaunchdStopCapture,
  type LaunchdUnitInspection,
  type OwnedLaunchdUnit,
} from './local-host-launchd.ts'
import {
  createWindowsLoginTask,
  inspectWindowsLoginTask,
  uninstallWindowsLoginTask,
} from './local-host-windows-login.ts'
import { darwinAcpSocketPaths } from './local-acp-listener.ts'
import { acpPipeAddress } from './local-acp-endpoint.ts'
import { observeAuthenticatedLocalAcpStatus } from './local-acp-status.ts'
import {
  closeWin32Handle,
  openWin32Process,
  openWin32StopSignal,
  waitWin32Handle,
  type Win32StopSignal,
} from '../../runtime/native-process/win32.ts'

/** The public management verbs (the fixed M6-2C set). */
export type DaemonControlVerb = 'status' | 'start' | 'stop' | 'restart' | 'logs' | 'install' | 'uninstall' | 'enable' | 'disable'

/** One typed management intent published by the startup row. */
export interface DaemonControlIntent {
  readonly verb: DaemonControlVerb
  /** `logs` only: 1..1000, already validated by the CLI action. */
  readonly lines?: number
  /**
   * `install` only: a single FRESH-definition intent for the platform-specific
   * login-startup mechanism. macOS launchd starts the Host at login and
   * restarts it after a failure; Windows registers one login-only Scheduled
   * Task that starts the Host at logon. It is not a start request and not a
   * persisted preference.
   */
  readonly autostart?: boolean
}

/** The official Profile facts the control plane consumes (never guessed paths). */
export interface DaemonControlProfile {
  readonly name: string
  readonly dir: string
  readonly home: string
  readonly installAnchor: string
  readonly packageRoot: string
  readonly dshVersion: string
}

/** One command result: the process exit code plus the exact stdout/stderr text. */
export interface DaemonControlResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** Stable failure codes with their fixed exit classes. */
export type DaemonControlErrorCode =
  | 'UNSUPPORTED_PLATFORM'
  | 'IDENTITY_OR_OWNERSHIP_REFUSED'
  | 'MANAGER_OR_OS_FAILURE'
  | 'LOG_SOURCE_UNAVAILABLE'
  | 'DAEMON_CONTROL_BUSY'
  | 'TRANSITION_UNCERTAIN'

/** The fixed exit class of every stable code. */
const EXIT_CODE: Readonly<Record<DaemonControlErrorCode, number>> = {
  UNSUPPORTED_PLATFORM: 3,
  IDENTITY_OR_OWNERSHIP_REFUSED: 3,
  MANAGER_OR_OS_FAILURE: 4,
  LOG_SOURCE_UNAVAILABLE: 4,
  DAEMON_CONTROL_BUSY: 5,
  TRANSITION_UNCERTAIN: 5,
}

/** A management failure carrying the stable code and exit class. */
export class DaemonControlError extends Error {
  readonly code: DaemonControlErrorCode
  readonly exitCode: number
  readonly reason: string
  constructor(code: DaemonControlErrorCode, reason: string, cause?: unknown) {
    super(reason, cause === undefined ? undefined : { cause })
    this.name = 'DaemonControlError'
    this.code = code
    this.exitCode = EXIT_CODE[code]
    this.reason = reason
  }
}

/** The fixed one-line error format; never a raw Error message or argv. */
export function formatDaemonControlError(error: DaemonControlError): string {
  return `dsh-pi-tui daemon: ${error.code}: ${sanitizeReason(error.reason)}\n`
}

/** Visible risk reminder printed beside log output. */
const LOG_SANITIZATION_NOTICE = 'dsh-pi-tui daemon: note: log output is best-effort sanitized; review it before sharing\n'

/** The fixed running-work warning every mutating verb prints on success. */
const RUNNING_WORK_NOTICE = 'dsh-pi-tui daemon: note: stopping or restarting the Host may interrupt a running Session, Job or Interaction; unsettled writes are not replayed automatically\n'

/** The fixed note for an existing Windows login task that was preserved. */
const WINDOWS_EXISTING_DEFINITION_NOTE = 'dsh-pi-tui daemon: note: existing definition preserved; --autostart applies only to a new installation\n'

/** The admin seat prefix; the kernel releases the abstract name on process death. */
const ADMIN_SEAT_PREFIX = '\0dsh-pi-tui-admin-'

/** Bound on one journalctl invocation. */
const JOURNALCTL_TIMEOUT_MS = 10_000
/** Hard cap on captured journal output. */
const JOURNAL_MAX_OUTPUT_BYTES = 256 * 1024
/** Bound on one scope host.log tail read (from the end of the file). */
const HOST_LOG_MAX_BYTES = 256 * 1024
/** Bound on one displayed log line. */
const MAX_LOG_LINE_LENGTH = 2_000
/** The fixed journal executable. */
const JOURNALCTL = 'journalctl'
/** Stable truncation marker for bounded log reads. */
export const LOG_TRUNCATION_MARKER = '[dsh-pi-tui daemon: log output truncated]'

/** Host state printed by `status` (never inferred from manager state alone). */
export type DaemonHostState = 'ready' | 'stopped' | 'starting' | 'unresponsive' | 'incompatible' | 'unknown'
/** Supervision attribution printed by `status`. */
export type DaemonManagerKind = 'systemd' | 'launchd' | 'process' | 'unmanaged'
/** Unit state printed by `status`. */
export type DaemonUnitState =
  | 'active'
  | 'inactive'
  | 'not-found'
  | 'unknown'
  /** Actual launchd job states (macOS): never a readiness verdict. */
  | 'running'
  | 'not-running'
  | 'spawn-scheduled'
/** Required local wire/runtime compatibility of the observed Host. */
export type DaemonCompatibility = 'compatible' | 'incompatible' | 'unknown' | 'none'

/** One read-only status observation. Never readiness for `ActiveState=active`. */
export interface DaemonControlStatus {
  readonly profile: string
  readonly manager: DaemonManagerKind
  readonly userManager: 'not-checked' | 'available' | 'error'
  readonly host: DaemonHostState
  readonly unit: string | 'none'
  readonly unitState: DaemonUnitState
  /** The manager's native UnitFileState, projected on Linux only. */
  readonly unitFileState?: string
  readonly compatibility: DaemonCompatibility
  readonly pid?: number
  readonly instance?: string
  /**
   * The live ACP listener state read from the authenticated Host. ABSENT on the
   * six other management verbs (they share this formatter but never consume the
   * ACP observation), so their byte output is unchanged.
   */
  readonly acp?: 'enabled' | 'disabled' | 'unavailable'
  /**
   * The public local endpoint (POSIX UDS logical path or Windows Named Pipe).
   * Present ONLY when {@link acp} is `enabled` and the derived address is one
   * safe `key=value` line.
   */
  readonly acpSocket?: string
}

/** Injectable OS/discovery seams; production omits every one of them. */
export interface DaemonControlDeps {
  readonly platform?: NodeJS.Platform
  readonly uid?: number
  /** Explicit unit directory seam for structural tests; production uses the account home. */
  readonly unitDir?: string
  readonly systemctl?: SystemctlRunner
  readonly readRecord?: (scope: ProfileScopeIdentity) => LocalInstanceRecord | undefined
  readonly inspectProcess?: (record: LocalInstanceRecord) => 'alive' | 'dead'
  readonly authenticate?: (record: LocalInstanceRecord, scope: ProfileScopeIdentity) => Promise<VerifiedLocalHost>
  readonly ensureHost?: (options: EnsureLocalHostOptions) => Promise<VerifiedLocalHost>
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void
  readonly readStarttime?: (pid: number) => string | undefined
  readonly readCmdline?: (pid: number) => string | undefined
  /** Fresh kernel-identity reader; production uses the platform-native one. */
  readonly readKernel?: (pid: number) => KernelObservation
  readonly journal?: (unit: string, lines: number) => Promise<{ readonly stdout: string } | undefined>
  readonly hostLogTail?: (path: string) => Promise<string | undefined>
  readonly sleep?: (ms: number) => Promise<void>
  readonly now?: () => number
  readonly stopTimeoutMs?: number
  /** Explicit OS account home seam for the Darwin admin seat; production uses
   *  the real account home (never `$HOME`/`DSH_HOME`). */
  readonly darwinAccountHome?: string
  /** Supervisor shutdown signal: refuse to COMMIT a new OS transition once set. */
  readonly signal?: AbortSignal
  /** Explicit Darwin launchd command seam for structural tests; production
   *  uses `/bin/launchctl`. */
  readonly launchctl?: LaunchctlRunner
  /**
   * PO-5D: the ONE narrow seam for the authenticated read-only ACP status
   * observation. Consumed ONLY by `status`; every other verb never issues the
   * request.
   */
  readonly observeAcpStatus?: typeof observeAuthenticatedLocalAcpStatus
  /** The one narrow current-UID Linger read; production uses `loginctl`. */
  readonly lingerState?: (uid: number) => Promise<string | undefined>
}

/** Narrow local registry and kernel process facts (no HTTP or version reads). */
interface HostProcessFacts {
  readonly scope: ProfileScopeIdentity
  readonly record: LocalInstanceRecord | undefined
  readonly processAlive: boolean
  readonly discoveryFailure: DaemonControlError | undefined
}

/** Raw native service-definition and manager facts (no Host read/auth). */
interface NativeFacts {
  readonly platform: NodeJS.Platform
  readonly unit: OwnedProfileUnit | undefined
  readonly unitQuery: OwnedProfileUnitState | undefined
  readonly unitInspectionFailure: DaemonControlError | undefined
  readonly unitQueryFailure: DaemonControlError | undefined
  readonly launchdFacts: LaunchdProfileFacts | undefined
  readonly launchdUnit: OwnedLaunchdUnit | undefined
  readonly launchdService: LaunchdServiceObservation | undefined
  readonly launchdInspectionFailure: DaemonControlError | undefined
  readonly launchdQueryFailure: DaemonControlError | undefined
}

/** The shared authenticated Host observation used by status, ACP and start. */
interface HostFacts {
  readonly scope: ProfileScopeIdentity
  readonly record: LocalInstanceRecord | undefined
  readonly processAlive: boolean
  readonly authenticated: VerifiedLocalHost | undefined
  /** Registry read or process-identity inspection error not caused by `/connect`
   *  authentication or protocol compatibility. */
  readonly discoveryFailure: DaemonControlError | undefined
  readonly host: DaemonHostState
  readonly failure: DaemonControlError | undefined
}

/** Projected status block plus the highest-precedence diagnosis failure. */
interface ProjectedStatus {
  readonly status: DaemonControlStatus
  readonly failure: DaemonControlError | undefined
}

/** Replace absolute paths and control characters in a human reason. */
function sanitizeReason(text: string): string {
  const line = text.split(/\r?\n/u).map(part => part.trim()).find(part => part !== '') ?? ''
  return line
    .replace(/\/[^\s"']+/gu, '<path>')
    .replace(/https?:\/\/[^\s"']+/giu, '<url>')
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .slice(0, 200)
}

/** Map a lower-level stable failure onto the management error taxonomy. */
function toDaemonControlError(error: unknown): DaemonControlError {
  if (error instanceof DaemonControlError) return error
  if (error instanceof LocalScopeError) {
    switch (error.code) {
      case 'B1_PLATFORM_UNSUPPORTED':
        return new DaemonControlError('UNSUPPORTED_PLATFORM', 'this daemon command requires Linux, macOS or Windows')
      case 'HOST_MANAGER_UNIT_CONFLICT':
      case 'HOST_IDENTITY_MISMATCH':
      case 'HOST_PROTOCOL_INCOMPATIBLE':
      case 'HOST_BUILD_INCOMPATIBLE':
      case 'HOST_AUTH_FAILED':
      case 'SCOPE_DIRECTORY_UNSAFE':
      case 'LOCAL_FILE_UNSAFE':
      case 'PROCESS_STARTTIME_UNAVAILABLE':
        return new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', error.message, error)
      case 'HOST_STOP_TIMEOUT':
        return new DaemonControlError('TRANSITION_UNCERTAIN', error.message, error)
      case 'HOST_START_TIMEOUT':
        return afterCommittedAction(new DaemonControlError('TRANSITION_UNCERTAIN', error.message, error), 'Host start')
      case 'DAEMON_CONTROL_BUSY':
        return new DaemonControlError('DAEMON_CONTROL_BUSY', 'another daemon control operation is already running for this profile', error)
      case 'HOST_UNRESPONSIVE':
        return new DaemonControlError('MANAGER_OR_OS_FAILURE', error.message, error)
      default:
        return new DaemonControlError('MANAGER_OR_OS_FAILURE', error.message, error)
    }
  }
  return new DaemonControlError('MANAGER_OR_OS_FAILURE', 'an unexpected local management failure occurred', error)
}

const COMMITTED_ACTION_PREFIX = 'may already be committed; final verification failed.'

/** Add recovery context only once to a completed operation's failed confirmation. */
function afterCommittedAction(failure: DaemonControlError, action: string): DaemonControlError {
  if (failure.reason.includes(COMMITTED_ACTION_PREFIX)) return failure
  return new DaemonControlError(
    failure.code,
    `${action} may already be committed; final verification failed. Run daemon status before retrying. ${failure.reason}`,
    failure,
  )
}

/** Throw when the supervisor is shutting down and the operation must settle. */
function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal !== undefined && signal.aborted) {
    throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the management operation was cancelled by supervisor shutdown')
  }
}

/** The effective platform/uid inputs. */
function platformOf(deps: DaemonControlDeps): NodeJS.Platform {
  return deps.platform ?? process.platform
}

function uidOf(deps: DaemonControlDeps): number {
  const uid = deps.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined)
  if (uid === undefined) throw new DaemonControlError('UNSUPPORTED_PLATFORM', 'this daemon command requires a local user identity')
  return uid
}

/** Compute the read-only, metadata-free scope; no directory is created. */
function inspectScope(profile: DaemonControlProfile, deps: DaemonControlDeps): ProfileScopeIdentity {
  const platform = platformOf(deps)
  if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') {
    throw new DaemonControlError('UNSUPPORTED_PLATFORM', 'this daemon command requires Linux, macOS or Windows')
  }
  try {
    return inspectProfileScope({
      dshHome: profile.home,
      profileDir: profile.dir,
    })
  } catch (error) {
    throw toDaemonControlError(error)
  }
}

/** Resolve the fixed runtime dir for the current user. */
function runtimeDirOf(deps: DaemonControlDeps): string | undefined {
  return selectRuntimeDir(uidOf(deps))
}

/** The narrow local-Host-manager seams this command passes through. */
function managerDepsOf(deps: DaemonControlDeps): {
  readonly systemctl?: SystemctlRunner
  readonly unitDir?: (uid: number) => string
} {
  const unitDir = deps.unitDir
  return {
    ...(deps.systemctl === undefined ? {} : { systemctl: deps.systemctl }),
    ...(unitDir === undefined ? {} : { unitDir: () => unitDir }),
  }
}

/** The Darwin launchd adapter inputs; production uses the OS account home and
 *  the real `/bin/launchctl`. */
function launchdDepsOf(deps: DaemonControlDeps): LaunchdAdapterDeps {
  return {
    uid: uidOf(deps),
    ...(deps.darwinAccountHome === undefined ? {} : { accountHome: deps.darwinAccountHome }),
    ...(deps.launchctl === undefined ? {} : { launchctl: deps.launchctl }),
  }
}

/** Collect the profile ownership facts for one installed LaunchAgent. */
function launchdFactsOf(scope: ProfileScopeIdentity, profile: DaemonControlProfile): LaunchdProfileFacts {
  return collectLaunchdProfileFacts(scope, profile.name)
}

/** Map one actual launchd job state onto the stable status vocabulary. */
function launchdUnitState(state: string): DaemonUnitState {
  switch (state) {
    case 'running': return 'running'
    case 'not running': return 'not-running'
    case 'spawn scheduled': return 'spawn-scheduled'
    default: return 'unknown'
  }
}

/** Read local registry and kernel process facts without HTTP or version metadata. */
function readHostProcessFacts(scope: ProfileScopeIdentity, deps: DaemonControlDeps): HostProcessFacts {
  const readRecord = deps.readRecord ?? readLocalRecord
  const inspectProcess = deps.inspectProcess ?? inspectHostProcess
  let discoveryFailure: DaemonControlError | undefined
  let record: LocalInstanceRecord | undefined
  try {
    record = readRecord(scope)
  } catch (error) {
    discoveryFailure = toDaemonControlError(error)
  }
  let processAlive = false
  if (record !== undefined) {
    try {
      processAlive = inspectProcess(record) === 'alive'
    } catch (error) {
      if (discoveryFailure === undefined) {
        discoveryFailure = toDaemonControlError(error)
      }
    }
  }
  return { scope, record, processAlive, discoveryFailure }
}

/** Authenticate an independent Host candidate without requiring business compatibility. */
async function authenticateIndependentHost(
  record: LocalInstanceRecord,
  scope: ProfileScopeIdentity,
  deps: DaemonControlDeps,
): Promise<VerifiedLocalHost> {
  try {
    return await (deps.authenticate ?? authenticateLocalHost)(record, scope)
  } catch (error) {
    throw toDaemonControlError(error)
  }
}

/**
 * Read the authenticated Host facts once. No manager query, service definition,
 * current-package walk or Host mutation belongs to this observation.
 *
 * `business` (the default) reads `dshVersion` only when a live Host exists and
 * never authenticates a Host that fails protocol/DSH compatibility. `identity`
 * additionally proves the identity of an incompatible or runtime-unknown live
 * Host through the same authentication chain; `host` is never `ready` for it.
 */
async function readHostFacts(
  scope: ProfileScopeIdentity,
  deps: DaemonControlDeps,
  purpose: 'business' | 'identity',
  readDshVersion: () => string,
  precomputedProcessFacts?: HostProcessFacts,
): Promise<HostFacts> {
  const processFacts = precomputedProcessFacts ?? readHostProcessFacts(scope, deps)
  const { record, processAlive, discoveryFailure } = processFacts
  let failure: DaemonControlError | undefined = discoveryFailure
  let host: DaemonHostState = 'stopped'
  let authenticated: VerifiedLocalHost | undefined

  if (processAlive && record !== undefined) {
    let compatibilityFailure: DaemonControlError | undefined
    let runtimeUnavailable = false
    try {
      const dshVersion = readDshVersion()
      assertClientHostCompatible(record, { dshVersion })
    } catch (error) {
      const mapped = toDaemonControlError(error)
      compatibilityFailure = mapped
      if (error instanceof LocalScopeError && error.code === 'HOST_PROTOCOL_INCOMPATIBLE') {
        host = 'incompatible'
      } else {
        runtimeUnavailable = true
        host = 'unknown'
      }
      if (failure === undefined) failure = mapped
    }
    if (compatibilityFailure === undefined || purpose === 'identity') {
      try {
        const authenticate = deps.authenticate ?? authenticateLocalHost
        authenticated = await authenticate(record, scope)
        if (compatibilityFailure === undefined) host = 'ready'
      } catch (error) {
        const mapped = toDaemonControlError(error)
        if (compatibilityFailure === undefined) host = 'unresponsive'
        else if (runtimeUnavailable) host = 'unknown'
        // The authentication failure is the actual reason no management
        // identity exists; it replaces the compatibility/runtime diagnosis.
        failure = mapped
      }
    }
  }
  return {
    scope,
    record,
    processAlive,
    authenticated,
    discoveryFailure,
    host,
    failure,
  }
}

/** Empty native facts for platforms or paths without an installed native definition. */
function emptyNativeFacts(platform: NodeJS.Platform): NativeFacts {
  return {
    platform,
    unit: undefined,
    unitQuery: undefined,
    unitInspectionFailure: undefined,
    unitQueryFailure: undefined,
    launchdFacts: undefined,
    launchdUnit: undefined,
    launchdService: undefined,
    launchdInspectionFailure: undefined,
    launchdQueryFailure: undefined,
  }
}

/**
 * Read raw native service-definition and manager facts without Host reads or
 * current-package metadata. With no owned definition, no manager query is run.
 */
async function readNativeFacts(
  profile: DaemonControlProfile,
  deps: DaemonControlDeps,
  scope: ProfileScopeIdentity,
): Promise<NativeFacts> {
  const platform = platformOf(deps)
  let unit: OwnedProfileUnit | undefined
  let unitQuery: OwnedProfileUnitState | undefined
  let unitInspectionFailure: DaemonControlError | undefined
  let unitQueryFailure: DaemonControlError | undefined
  let launchdFacts: LaunchdProfileFacts | undefined
  let launchdUnit: OwnedLaunchdUnit | undefined
  let launchdService: LaunchdServiceObservation | undefined
  let launchdInspectionFailure: DaemonControlError | undefined
  let launchdQueryFailure: DaemonControlError | undefined

  if (platform === 'linux') {
    const systemctl = deps.systemctl ?? runSystemctl
    const runtimeDir = runtimeDirOf(deps)
    try {
      const inspected = inspectOwnedProfileUnit(scope, profile.name, deps.unitDir)
      if (inspected.kind === 'owned') {
        unit = inspected
        try {
          unitQuery = await queryOwnedProfileUnit(inspected, runtimeDir, systemctl)
        } catch (error) {
          unitQueryFailure = toDaemonControlError(error)
        }
      }
    } catch (error) {
      unitInspectionFailure = toDaemonControlError(error)
    }
  } else if (platform === 'darwin') {
    try {
      launchdFacts = launchdFactsOf(scope, profile)
      const launchdDeps = launchdDepsOf(deps)
      const inspected = inspectOwnedLaunchdUnit(launchdFacts, launchdDeps)
      if (inspected.kind === 'owned') {
        launchdUnit = inspected.unit
        try {
          launchdService = await inspectLaunchdService(inspected.unit, launchdDeps)
          if (launchdService.kind === 'loaded') {
            if (!launchdServiceMatches(launchdFacts, inspected.unit, launchdService.service)) {
              launchdQueryFailure = new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the loaded launchd job does not match the installed profile plist')
            }
          } else if (launchdService.kind !== 'not-loaded') {
            launchdQueryFailure = new DaemonControlError('MANAGER_OR_OS_FAILURE', 'the loaded launchd job state is not recognizable')
          }
        } catch (error) {
          launchdQueryFailure = toDaemonControlError(error)
        }
      }
    } catch (error) {
      launchdInspectionFailure = toDaemonControlError(error)
    }
  }

  return {
    platform,
    unit,
    unitQuery,
    unitInspectionFailure,
    unitQueryFailure,
    launchdFacts,
    launchdUnit,
    launchdService,
    launchdInspectionFailure,
    launchdQueryFailure,
  }
}

/**
 * Pure status projection and supervision attribution from authoritative Host
 * and native facts.
 */
function projectDaemonStatus(
  profileName: string,
  hostFacts: HostFacts,
  nativeFacts: NativeFacts,
): ProjectedStatus {
  const { platform, unit, unitQuery, unitInspectionFailure, unitQueryFailure, launchdUnit, launchdService, launchdInspectionFailure, launchdQueryFailure } = nativeFacts
  let unitState: DaemonUnitState = 'not-found'
  let unitActiveState = ''
  let unitMainPid = 0
  let unitFileState: string | undefined = platform === 'linux' ? 'not-found' : undefined
  let userManager: 'not-checked' | 'available' | 'error' = 'not-checked'

  if (platform === 'linux') {
    if (unitInspectionFailure !== undefined) {
      unitState = 'unknown'
      unitFileState = 'unknown'
    } else if (unit !== undefined) {
      if (unitQueryFailure !== undefined || unitQuery === undefined) {
        userManager = 'error'
        unitState = 'unknown'
        unitFileState = 'unknown'
      } else {
        userManager = 'available'
        unitMainPid = unitQuery.mainPid
        unitFileState = unitQuery.unitFileState === '' ? 'unknown' : unitQuery.unitFileState
        unitActiveState = unitQuery.loadState === 'not-found' ? '' : unitQuery.activeState
        const endedWithZeroPid = (unitQuery.activeState === 'inactive' || unitQuery.activeState === 'failed')
          && unitQuery.mainPid === 0
        unitState = unitQuery.loadState === 'not-found'
          ? 'not-found'
          : unitQuery.activeState === 'active'
            ? 'active'
            : endedWithZeroPid
              ? 'inactive'
              : 'unknown'
      }
    }
  } else if (platform === 'darwin') {
    if (launchdInspectionFailure !== undefined) {
      unitState = 'unknown'
    } else if (launchdUnit !== undefined) {
      if (launchdService === undefined) {
        userManager = 'error'
        unitState = 'unknown'
      } else if (launchdService.kind === 'not-loaded') {
        userManager = 'available'
        unitState = 'not-found'
      } else if (launchdService.kind === 'loaded') {
        userManager = 'available'
        unitActiveState = launchdService.service.state
        unitState = launchdUnitState(launchdService.service.state)
        unitMainPid = launchdService.service.pid ?? 0
      } else {
        userManager = 'error'
        unitState = 'unknown'
      }
    }
  }

  const managerQueryOrInspectionFailure = unitInspectionFailure ?? unitQueryFailure ?? launchdInspectionFailure ?? launchdQueryFailure
  const { record, processAlive, authenticated } = hostFacts
  const liveHost = processAlive && record !== undefined
  let host = hostFacts.host
  let manager: DaemonManagerKind = 'unmanaged'
  let managerAttributionFailure: DaemonControlError | undefined

  if (liveHost) {
    if (platform === 'darwin') {
      if (launchdInspectionFailure !== undefined || launchdQueryFailure !== undefined) {
        manager = 'unmanaged'
      } else if (launchdUnit === undefined || launchdService?.kind === 'not-loaded') {
        manager = authenticated !== undefined ? 'process' : 'unmanaged'
      } else if (launchdService?.kind === 'loaded') {
        const service = launchdService.service
        if (service.state === 'running') {
          if (service.pid === undefined) {
            managerAttributionFailure = new DaemonControlError('TRANSITION_UNCERTAIN', 'the launchd job reports running without a PID')
          } else if (service.pid === record.hostPid) {
            manager = authenticated !== undefined ? 'launchd' : 'unmanaged'
          } else {
            managerAttributionFailure = new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the launchd job PID is not the authenticated Host; use launchctl for this custom service')
          }
        } else if (service.state === 'spawn scheduled') {
          managerAttributionFailure = new DaemonControlError(
            'TRANSITION_UNCERTAIN',
            service.pid !== undefined
              ? 'the launchd job reports spawn scheduled with a PID beside a live Host'
              : 'the launchd job is still starting beside a live Host',
          )
        } else if (service.state === 'not running') {
          if (service.pid !== undefined) {
            managerAttributionFailure = new DaemonControlError('TRANSITION_UNCERTAIN', 'the launchd job reports not running with a PID beside a live Host')
          } else {
            manager = authenticated !== undefined ? 'process' : 'unmanaged'
          }
        } else {
          managerAttributionFailure = new DaemonControlError('TRANSITION_UNCERTAIN', `the launchd job is in an unconfirmed state (${service.state === '' ? 'unknown' : service.state})`)
        }
      }
    } else if (platform === 'linux') {
      const loaded = unit !== undefined && unitState !== 'not-found'
      const running = unitActiveState === 'active' || unitActiveState === 'activating'
      const ended = (unitActiveState === 'inactive' || unitActiveState === 'failed') && unitMainPid === 0
      if (unitInspectionFailure !== undefined || unitQueryFailure !== undefined) {
        manager = 'unmanaged'
      } else if (loaded && running) {
        if (unitMainPid === record.hostPid) {
          manager = authenticated !== undefined ? 'systemd' : 'unmanaged'
        } else {
          managerAttributionFailure = new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the unit MainPID is not the authenticated Host; use systemctl --user for this custom service')
        }
      } else if (loaded && !ended) {
        managerAttributionFailure = new DaemonControlError(
          'TRANSITION_UNCERTAIN',
          (unitActiveState === 'inactive' || unitActiveState === 'failed')
            ? `the profile unit reports ${unitActiveState} with MainPID ${String(unitMainPid)}`
            : `the profile unit is in an unconfirmed state (${unitActiveState === '' ? 'unknown' : unitActiveState})`,
        )
      } else {
        manager = authenticated !== undefined ? 'process' : 'unmanaged'
      }
    } else {
      manager = authenticated !== undefined ? 'process' : 'unmanaged'
    }
  } else {
    if (platform === 'darwin') {
      if (launchdUnit !== undefined && launchdService?.kind === 'loaded') {
        const service = launchdService.service
        if (service.state === 'running') {
          if (service.pid !== undefined) {
            host = 'starting'
          } else {
            host = 'unknown'
            managerAttributionFailure = new DaemonControlError('TRANSITION_UNCERTAIN', 'the launchd job reports running without a PID')
          }
        } else if (service.state === 'spawn scheduled') {
          if (service.pid === undefined) {
            host = 'starting'
          } else {
            host = 'unknown'
            managerAttributionFailure = new DaemonControlError('TRANSITION_UNCERTAIN', 'the launchd job reports spawn scheduled with a PID')
          }
        } else if (service.state === 'not running') {
          if (service.pid !== undefined) {
            host = 'unknown'
            managerAttributionFailure = new DaemonControlError('TRANSITION_UNCERTAIN', 'the launchd job reports not running with a PID without a live Host')
          } else {
            host = 'stopped'
          }
        } else {
          host = 'unknown'
          managerAttributionFailure = new DaemonControlError('TRANSITION_UNCERTAIN', `the launchd job is in an unconfirmed state (${service.state === '' ? 'unknown' : service.state})`)
        }
      }
    } else if (platform === 'linux') {
      const loaded = unit !== undefined && unitState !== 'not-found'
      const ended = (unitActiveState === 'inactive' || unitActiveState === 'failed') && unitMainPid === 0
      if (loaded && (unitActiveState === 'active' || unitActiveState === 'activating')) {
        host = 'starting'
      } else if (loaded && !ended) {
        host = 'unknown'
        managerAttributionFailure = new DaemonControlError(
          'TRANSITION_UNCERTAIN',
          (unitActiveState === 'inactive' || unitActiveState === 'failed')
            ? `the profile unit reports ${unitActiveState} with MainPID ${String(unitMainPid)}`
            : `the profile unit is in an unconfirmed state (${unitActiveState === '' ? 'unknown' : unitActiveState})`,
        )
      }
    }
  }

  // Raw manager inspection, query, and attribution failures always take
  // precedence over Host compatibility or authentication diagnostics.
  const managerFailure = managerQueryOrInspectionFailure ?? managerAttributionFailure
  const failure = managerFailure ?? hostFacts.failure
  if (failure !== undefined && host === 'stopped') host = 'unknown'

  return {
    status: {
      profile: profileName,
      manager,
      userManager,
      host,
      unit: platform === 'darwin'
        ? (launchdUnit === undefined ? 'none' : launchdUnit.label)
        : (unit === undefined ? 'none' : unit.unitName),
      unitState,
      ...(unitFileState === undefined ? {} : { unitFileState }),
      compatibility: host === 'ready'
        ? 'compatible'
        : host === 'incompatible'
          ? 'incompatible'
          : host === 'stopped' || host === 'starting'
            ? 'none'
            : 'unknown',
      ...(processAlive && record !== undefined ? { pid: record.hostPid } : {}),
      ...(processAlive && record !== undefined ? { instance: record.instanceId.slice(0, 8) } : {}),
    },
    failure,
  }
}
/** The stable `key=value` status block (no secret or private path). */
export function formatDaemonStatus(status: DaemonControlStatus): string {
  const profile = status.profile.replace(/[\u0000-\u001f\u007f]/gu, '')
  const lines = [
    `profile=${profile}`,
    `manager=${status.manager}`,
    `user-manager=${status.userManager}`,
    `host=${status.host}`,
    `unit=${status.unit}`,
    `unit-state=${status.unitState}`,
    ...(status.unitFileState === undefined
      ? []
      : [`unit-file-state=${status.unitFileState.replace(/[\u0000-\u001f\u007f]/gu, '')}`]),
    `compatibility=${status.compatibility}`,
  ]
  if (status.pid !== undefined) lines.push(`pid=${String(status.pid)}`)
  if (status.instance !== undefined) lines.push(`instance=${status.instance}`)
  if (status.acp !== undefined) lines.push(`acp=${status.acp}`)
  if (status.acpSocket !== undefined) lines.push(`acp-socket=${status.acpSocket}`)
  return `${lines.join('\n')}\n`
}

/** Format one projected status result using its failure taxonomy for exit/stderr. */
function statusResult(
  projected: ProjectedStatus,
  extras: Partial<DaemonControlStatus> = {},
  extraStderr = '',
): DaemonControlResult {
  const failure = projected.failure
  return {
    code: failure === undefined ? 0 : failure.exitCode,
    stdout: formatDaemonStatus({ ...projected.status, ...extras }),
    stderr: `${failure === undefined ? '' : formatDaemonControlError(failure)}${extraStderr}`,
  }
}

/**
 * Acquire the ONE profile-scoped admin seat for a mutating verb. The seat is
 * held for exactly the lifetime of THIS command's operation: two concurrently
 * running management commands of the same Profile cannot interleave, and the
 * kernel releases the claim when the process exits. Linux keeps its abstract
 * socket name; Darwin claims the existing `admin` `O_EXLOCK` file beside the
 * Host singleton seat. There is no persistent lock file and no in-memory shadow
 * of OS operations — a command that dies with the process releases the seat,
 * and the next command re-reads the real systemd/Host state.
 */
async function withAdminSeat<T>(scope: ProfileScopeIdentity, deps: DaemonControlDeps, operation: () => Promise<T>): Promise<T> {
  let seat
  try {
    // Kernel lock backend must match the host OS running this process even when tests override `deps.platform`.
    if (process.platform === 'linux') {
      seat = await bindProcessSeat(`${ADMIN_SEAT_PREFIX}${scope.scopeId.slice(0, 40)}`, 'DAEMON_CONTROL_BUSY')
    } else if (process.platform === 'win32') {
      seat = await bindProfileKernelSeat(scope, 'admin', 'DAEMON_CONTROL_BUSY')
    } else {
      seat = await bindDarwinKernelSeat(
        darwinHostProfileSeatDir(scope.scopeId, deps.darwinAccountHome),
        scope.scopeId,
        'admin',
        'DAEMON_CONTROL_BUSY',
      )
    }
  } catch (error) {
    throw toDaemonControlError(error)
  }
  try {
    return await operation()
  } finally {
    await seat.close()
  }
}

/** A stable local error for an unknown Host state. */
function refuseHostState(status: { readonly host: DaemonHostState }): DaemonControlError {
  if (status.host === 'incompatible') {
    return new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the live Host uses an incompatible protocol or DSH runtime')
  }
  if (status.host === 'unresponsive') {
    return new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the live Host could not prove its authenticated identity')
  }
  return new DaemonControlError('TRANSITION_UNCERTAIN', `the Host is ${status.host}; refusing to change supervision`)
}

type StopTerminalTarget =
  | { readonly kind: 'record'; readonly record: LocalInstanceRecord }
  | { readonly kind: 'kernel'; readonly identity: KernelProcessIdentity }

function isLinuxZombieState(identity: KernelProcessIdentity): boolean {
  return identity.platform === 'linux'
    && (identity.state === 'Z' || identity.state === 'X' || identity.state === 'x')
}

function liveKernelIdentity(observed: KernelObservation): KernelProcessIdentity | undefined {
  if (observed.kind !== 'alive') return undefined
  return isLinuxZombieState(observed.identity) ? undefined : observed.identity
}

function isObservationGone(observed: KernelObservation): boolean {
  return observed.kind === 'gone' || (observed.kind === 'alive' && isLinuxZombieState(observed.identity))
}

function isKernelObservationTerminalFor(identity: KernelProcessIdentity, observed: KernelObservation): boolean {
  const classification = sameKernelProcess(identity, observed)
  if (classification === 'gone' || classification === 'different') return true
  if (classification === 'same' && observed.kind === 'alive' && isLinuxZombieState(observed.identity)) return true
  return false
}

/**
 * The bounded post-stop wait for the original Host or native-service process's
 * terminal state. Uses the recorded Host classifier for verified records, and
 * `readKernel` + `sameKernelProcess` for native-captured kernel identities.
 * An `unknown` kernel read is uncertainty and never proves a stop.
 */
async function waitForHostStopped(
  target: StopTerminalTarget | undefined,
  deps: DaemonControlDeps,
): Promise<void> {
  if (target === undefined) return
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const deadline = now() + (deps.stopTimeoutMs ?? 20_000)
  if (target.kind === 'kernel') {
    const readKernel = deps.readKernel ?? readKernelProcess
    for (;;) {
      if (isKernelObservationTerminalFor(target.identity, readKernel(target.identity.pid))) return
      if (now() >= deadline) {
        throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the old Host process did not exit within the bounded window')
      }
      await sleep(100)
    }
  }
  const { record } = target
  if (platformOf(deps) === 'darwin') {
    if (record.schema !== 2) {
      throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the Host kernel identity is unavailable for the stop proof')
    }
    const readKernel = deps.readKernel ?? readKernelProcess
    for (;;) {
      const classification = sameKernelProcess(record.hostKernelIdentity, readKernel(record.hostPid))
      if (classification === 'gone' || classification === 'different') return
      if (now() >= deadline) {
        throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the old Host process did not exit within the bounded window')
      }
      await sleep(100)
    }
  }
  const inspectProcess = deps.inspectProcess ?? inspectHostProcess
  for (;;) {
    // The stop request is already committed: await its real bounded settlement
    // instead of turning a shutdown signal into a premature "unknown".
    if (inspectProcess(record) === 'dead') return
    if (now() >= deadline) {
      throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the old Host process did not exit within the bounded window')
    }
    await sleep(100)
  }
}

/** Reject an obviously non-Host command before signalling the authenticated PID. */
function assertProcessHostOwnership(record: LocalInstanceRecord, deps: DaemonControlDeps): void {
  const readCmdline = deps.readCmdline ?? ((pid: number) => {
    try { return readFileString(`/proc/${String(pid)}/cmdline`) } catch { return undefined }
  })
  const cmdline = readCmdline(record.hostPid)
  if (cmdline === undefined || cmdline === '') {
    throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the Host process command line is unavailable')
  }
  const argv = cmdline.split('\0').filter(part => part !== '')
  const entry = argv[1]
  if (entry === undefined || !entry.endsWith('/dist/local-host.mjs')) {
    throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the live process is not the product Host entry')
  }
}

/** Bounded read-to-EOF for procfs text files: `/proc` entries report
 *  `st_size = 0` even when the content is readable, so the length must come
 *  from reading until EOF under an explicit byte cap, never from `fstat.size`. */
function readFileString(path: string): string {
  const fd = openSync(path, constants.O_RDONLY)
  try {
    const chunks: Buffer[] = []
    let total = 0
    for (;;) {
      const chunk = Buffer.alloc(4096)
      const read = readSync(fd, chunk, 0, chunk.length, null)
      if (read <= 0) break
      total += read
      if (total > 64 * 1024) throw new Error('unexpected process command line size')
      chunks.push(read === chunk.length ? chunk : chunk.subarray(0, read))
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/** Stop one live independent authenticated Host through exactly one verified
 *  POSIX SIGTERM (Linux procfs identity or Darwin schema-2 kernel identity). */
async function stopIndependentHost(
  scope: ProfileScopeIdentity,
  record: LocalInstanceRecord,
  deps: DaemonControlDeps,
): Promise<void> {
  const authenticate = deps.authenticate ?? authenticateLocalHost
  try {
    await authenticate(record, scope)
  } catch (error) {
    throw toDaemonControlError(error)
  }
  // The fresh authentication awaited; the scope must still name this exact instance.
  let current: LocalInstanceRecord | undefined
  try {
    current = (deps.readRecord ?? readLocalRecord)(scope)
  } catch (error) {
    throw toDaemonControlError(error)
  }
  if (current === undefined || !sameLocalInstanceRecord(current, record)) {
    throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the Host registry changed before the stop dispatch')
  }
  if (platformOf(deps) === 'darwin') {
    try {
      assertRecordedHostKernelIdentityCurrent(record, deps.readKernel ?? readKernelProcess, 'darwin')
    } catch (error) {
      throw toDaemonControlError(error)
    }
  } else {
    assertProcessHostOwnership(record, deps)
    const readStarttime = deps.readStarttime ?? ((pid: number) => {
      try { return readLinuxStarttime(pid) } catch { return undefined }
    })
    if (record.schema !== 1 || readStarttime(record.hostPid) !== record.hostStarttime) {
      throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the Host process start identity changed before the signal')
    }
  }
  assertNotAborted(deps.signal)
  const kill = deps.kill ?? process.kill
  try {
    kill(record.hostPid, 'SIGTERM')
  } catch (error) {
    throw new DaemonControlError('MANAGER_OR_OS_FAILURE', 'the verified Host process could not be signalled', error)
  }
  try {
    await waitForHostStopped({ kind: 'record', record }, deps)
  } catch (error) {
    throw afterCommittedAction(toDaemonControlError(error), 'Host stop')
  }
}

interface NativeFinalObservation {
  readonly pid: number | undefined
  readonly ended: boolean
}

/**
 * Capture the exact kernel identity (or verified Host record) across the
 * boundary between the pre-flight snapshot, the native adapter's own final
 * query before commit, and post-settle terminal verification.
 */
function createNativeStopCapture(options: {
  readonly platform: NodeJS.Platform
  readonly liveRecord: LocalInstanceRecord | undefined
  readonly initialPid: number | undefined
  readonly allowRunningWithoutRecord: boolean
  readonly deps: DaemonControlDeps
}): (final: NativeFinalObservation) => () => Promise<void> {
  const { platform, liveRecord, initialPid, allowRunningWithoutRecord, deps } = options
  const readKernel = deps.readKernel ?? readKernelProcess
  const initialObservation = liveRecord === undefined && initialPid !== undefined
    ? readKernel(initialPid)
    : undefined
  const initialIdentity = initialObservation !== undefined
    ? liveKernelIdentity(initialObservation)
    : undefined
  const initialGone = initialObservation !== undefined && isObservationGone(initialObservation)

  return (final: NativeFinalObservation) => {
    assertNotAborted(deps.signal)
    if (liveRecord !== undefined) {
      if (!final.ended) {
        if (final.pid !== liveRecord.hostPid) {
          throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the native service PID changed from the live Host; refusing to change supervision')
        }
        try {
          if (platform === 'darwin') {
            assertRecordedHostKernelIdentityCurrent(liveRecord, readKernel, 'darwin')
          } else if ((deps.inspectProcess ?? inspectHostProcess)(liveRecord) !== 'alive') {
            throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the live Host process identity changed before stop; refusing to change supervision')
          }
        } catch (error) {
          throw toDaemonControlError(error)
        }
      }
      return async () => {
        try {
          await waitForHostStopped({ kind: 'record', record: liveRecord }, deps)
        } catch (error) {
          const mapped = toDaemonControlError(error)
          throw !final.ended ? afterCommittedAction(mapped, 'Host stop') : mapped
        }
      }
    }

    if (!allowRunningWithoutRecord && (!final.ended || final.pid !== undefined)) {
      throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the native definition became active beside an existing Host record; refusing to change supervision')
    }
    if (initialPid !== undefined && final.pid !== undefined && final.pid !== initialPid) {
      throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the native service PID changed before stop; refusing to stop another process')
    }

    const finalObservation = final.pid !== undefined ? readKernel(final.pid) : undefined
    const finalIdentity = finalObservation !== undefined ? liveKernelIdentity(finalObservation) : undefined
    const finalGone = finalObservation !== undefined && isObservationGone(finalObservation)

    let proofTarget: StopTerminalTarget | undefined
    let uncertainPid: number | undefined

    if (initialIdentity !== undefined) {
      if (finalObservation === undefined) {
        proofTarget = { kind: 'kernel', identity: initialIdentity }
      } else if (!finalGone) {
        const classification = sameKernelProcess(initialIdentity, finalObservation)
        if (classification === 'different') {
          throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the native service PID changed kernel identity before stop; refusing to stop another process')
        }
        if (classification === 'unknown') {
          throw new DaemonControlError('TRANSITION_UNCERTAIN', 'cannot verify the native service kernel identity before stop; refusing to change supervision')
        }
        proofTarget = { kind: 'kernel', identity: finalIdentity ?? initialIdentity }
      } else {
        proofTarget = undefined
      }
    } else if (initialGone) {
      if (finalIdentity !== undefined) {
        throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the native service PID was reused after the initial observation; refusing to stop another process')
      }
      if (finalObservation?.kind === 'unknown') {
        throw new DaemonControlError('TRANSITION_UNCERTAIN', 'cannot verify whether the native service PID was reused before stop')
      }
      proofTarget = undefined
    } else if (finalIdentity !== undefined) {
      proofTarget = { kind: 'kernel', identity: finalIdentity }
    } else if (final.pid !== undefined) {
      if (finalObservation?.kind === 'unknown' || initialObservation?.kind === 'unknown') {
        uncertainPid = final.pid
      }
    } else if (initialObservation?.kind === 'unknown') {
      uncertainPid = initialPid
    }

    return async () => {
      if (uncertainPid !== undefined) {
        const uncertainty = new DaemonControlError(
          'TRANSITION_UNCERTAIN',
          'the native service process kernel identity is unavailable to confirm terminal state',
        )
        throw !final.ended ? afterCommittedAction(uncertainty, 'Host stop') : uncertainty
      }
      try {
        await waitForHostStopped(proofTarget, deps)
      } catch (error) {
        const mapped = toDaemonControlError(error)
        throw !final.ended ? afterCommittedAction(mapped, 'Host stop') : mapped
      }
    }
  }
}

type StopPurpose = 'stop' | 'restart' | 'uninstall'

type SelectedStopTarget =
  | {
      readonly kind: 'none'
      readonly requiredNativeTarget?: RequiredNativeTarget
    }
  | {
      readonly kind: 'independent'
      readonly record: LocalInstanceRecord
      readonly authenticated: VerifiedLocalHost
      readonly requiredNativeTarget?: RequiredNativeTarget
    }
  | {
      readonly kind: 'win32'
      readonly record: LocalInstanceRecord
      readonly authenticated: VerifiedLocalHost
      readonly requiredNativeTarget?: undefined
    }
  | {
      readonly kind: 'systemd'
      readonly unit: OwnedProfileUnit
      readonly initialPid: number | undefined
      readonly liveRecord: LocalInstanceRecord | undefined
      readonly allowRunningWithoutRecord: boolean
      readonly requiredNativeTarget: RequiredNativeTarget
    }
  | {
      readonly kind: 'launchd'
      readonly unit: OwnedLaunchdUnit
      readonly facts: LaunchdProfileFacts
      readonly initialPid: number | undefined
      readonly liveRecord: LocalInstanceRecord | undefined
      readonly allowRunningWithoutRecord: boolean
      readonly requiredNativeTarget: RequiredNativeTarget
    }

/**
 * Resolve the authoritative stop/uninstall/restart target once from narrow
 * process and native facts. Verified same-Profile systemd/launchd definitions
 * remain explicitly manageable without protocol/DSH version reads, while
 * independent/Windows targets prove HTTP identity without requiring runtime
 * `dshVersion` compatibility.
 */
async function selectStopTarget(
  scope: ProfileScopeIdentity,
  purpose: StopPurpose,
  nativeFacts: NativeFacts,
  processFacts: HostProcessFacts,
  deps: DaemonControlDeps,
): Promise<SelectedStopTarget> {
  const platform = platformOf(deps)
  const { record, processAlive, discoveryFailure } = processFacts
  const liveHost = processAlive && record !== undefined
  const knownUnverifiedRecord = record !== undefined && discoveryFailure !== undefined

  if (platform === 'win32') {
    if (discoveryFailure !== undefined) throw discoveryFailure
    if (liveHost) {
      const authenticated = await authenticateIndependentHost(record, scope, deps)
      return { kind: 'win32', record, authenticated }
    }
    return { kind: 'none' }
  }

  if (platform === 'linux') {
    const { unit, unitQuery, unitInspectionFailure, unitQueryFailure } = nativeFacts
    if (unitInspectionFailure !== undefined) throw unitInspectionFailure
    if (unitQueryFailure !== undefined) throw unitQueryFailure
    if (unit === undefined) {
      if (purpose === 'uninstall') return { kind: 'none' }
      if (liveHost) {
        const authenticated = await authenticateIndependentHost(record, scope, deps)
        return { kind: 'independent', record, authenticated }
      }
      if (discoveryFailure !== undefined) throw discoveryFailure
      return { kind: 'none' }
    }
    if (unitQuery === undefined) {
      throw new DaemonControlError('MANAGER_OR_OS_FAILURE', 'the user manager cannot verify the profile unit')
    }
    const requiredNativeTarget: RequiredNativeTarget = { kind: 'systemd', unit }
    const loaded = unitQuery.loadState !== 'not-found'
    const unitActiveState = loaded ? unitQuery.activeState : ''
    const unitMainPid = unitQuery.mainPid
    const active = loaded && (
      unitActiveState === 'active'
      || unitActiveState === 'activating'
      || unitActiveState === 'deactivating'
      || unitActiveState === 'reloading'
    )
    const ended = !loaded || ((unitActiveState === 'inactive' || unitActiveState === 'failed') && unitMainPid === 0)

    if (active) {
      if (knownUnverifiedRecord) throw discoveryFailure
      if (liveHost && unitMainPid !== record.hostPid) {
        throw new DaemonControlError(
          'IDENTITY_OR_OWNERSHIP_REFUSED',
          purpose === 'uninstall'
            ? 'the profile unit MainPID is not the live Host; refusing to uninstall'
            : 'the unit MainPID is not the authenticated Host; refusing to signal an unknown process',
        )
      }
      return {
        kind: 'systemd',
        unit,
        initialPid: unitMainPid > 0 ? unitMainPid : undefined,
        liveRecord: liveHost ? record : undefined,
        allowRunningWithoutRecord: !liveHost,
        requiredNativeTarget,
      }
    }
    if (!ended) {
      throw new DaemonControlError(
        'TRANSITION_UNCERTAIN',
        (unitActiveState === 'inactive' || unitActiveState === 'failed')
          ? `the profile unit reports ${unitActiveState} with MainPID ${String(unitMainPid)}`
          : `the profile unit is in an unconfirmed state (${unitActiveState === '' ? 'unknown' : unitActiveState})`,
      )
    }
    if (purpose === 'uninstall') {
      return {
        kind: 'systemd',
        unit,
        initialPid: undefined,
        liveRecord: undefined,
        allowRunningWithoutRecord: !liveHost && !knownUnverifiedRecord,
        requiredNativeTarget,
      }
    }
    if (liveHost) {
      const authenticated = await authenticateIndependentHost(record, scope, deps)
      return { kind: 'independent', record, authenticated, requiredNativeTarget }
    }
    if (knownUnverifiedRecord) throw discoveryFailure
    if (loaded) {
      return {
        kind: 'systemd',
        unit,
        initialPid: undefined,
        liveRecord: undefined,
        allowRunningWithoutRecord: true,
        requiredNativeTarget,
      }
    }
    if (discoveryFailure !== undefined) throw discoveryFailure
    return { kind: 'none', requiredNativeTarget }
  }

  // Darwin
  const { launchdInspectionFailure, launchdQueryFailure, launchdUnit, launchdService, launchdFacts } = nativeFacts
  if (launchdInspectionFailure !== undefined) throw launchdInspectionFailure
  if (launchdUnit === undefined) {
    if (purpose === 'uninstall') return { kind: 'none' }
    if (liveHost) {
      const authenticated = await authenticateIndependentHost(record, scope, deps)
      return { kind: 'independent', record, authenticated }
    }
    if (discoveryFailure !== undefined) throw discoveryFailure
    return { kind: 'none' }
  }
  if (launchdQueryFailure !== undefined) throw launchdQueryFailure
  if (launchdService?.kind === 'unknown') {
    throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the launchd job state is not recognizable; refusing to change supervision')
  }
  if (launchdFacts === undefined) {
    throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the launchd job facts are unavailable; refusing to change supervision')
  }
  const requiredNativeTarget: RequiredNativeTarget = { kind: 'launchd', unit: launchdUnit, facts: launchdFacts }
  const loaded = launchdService?.kind === 'loaded' ? launchdService.service : undefined
  if (loaded !== undefined) {
    if (loaded.state === 'running' && loaded.pid === undefined) {
      throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the launchd job reports running without a PID; refusing to change supervision')
    }
    if (loaded.state === 'spawn scheduled' && loaded.pid !== undefined) {
      throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the launchd job reports spawn scheduled with a PID; refusing to change supervision')
    }
    if (loaded.state === 'not running' && loaded.pid !== undefined) {
      throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the launchd job reports not running with a PID; refusing to change supervision')
    }
    if (loaded.state !== 'running' && loaded.state !== 'spawn scheduled' && loaded.state !== 'not running') {
      throw new DaemonControlError('TRANSITION_UNCERTAIN', `the launchd job is in an unconfirmed state (${loaded.state === '' ? 'unknown' : loaded.state}); refusing to change supervision`)
    }
    if (loaded.state === 'running' || loaded.state === 'spawn scheduled') {
      if (knownUnverifiedRecord) throw discoveryFailure
      if (liveHost) {
        if (loaded.state === 'spawn scheduled') {
          throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the launchd job is still starting beside the live Host; refusing to change supervision')
        }
        if (loaded.pid !== record.hostPid) {
          throw new DaemonControlError(
            'IDENTITY_OR_OWNERSHIP_REFUSED',
            purpose === 'uninstall'
              ? 'the launchd job PID is not the live Host; refusing to uninstall'
              : 'the launchd job PID is not the live Host; refusing to signal an unknown process',
          )
        }
        return {
          kind: 'launchd',
          unit: launchdUnit,
          facts: launchdFacts,
          initialPid: loaded.pid,
          liveRecord: record,
          allowRunningWithoutRecord: false,
          requiredNativeTarget,
        }
      }
      return {
        kind: 'launchd',
        unit: launchdUnit,
        facts: launchdFacts,
        initialPid: loaded.pid,
        liveRecord: undefined,
        allowRunningWithoutRecord: true,
        requiredNativeTarget,
      }
    }
  }
  if (purpose === 'uninstall') {
    return {
      kind: 'launchd',
      unit: launchdUnit,
      facts: launchdFacts,
      initialPid: undefined,
      liveRecord: undefined,
      allowRunningWithoutRecord: !liveHost && !knownUnverifiedRecord,
      requiredNativeTarget,
    }
  }
  if (liveHost) {
    const authenticated = await authenticateIndependentHost(record, scope, deps)
    return { kind: 'independent', record, authenticated, requiredNativeTarget }
  }
  if (knownUnverifiedRecord) throw discoveryFailure
  if (loaded !== undefined) {
    return {
      kind: 'launchd',
      unit: launchdUnit,
      facts: launchdFacts,
      initialPid: undefined,
      liveRecord: undefined,
      allowRunningWithoutRecord: true,
      requiredNativeTarget,
    }
  }
  if (discoveryFailure !== undefined) throw discoveryFailure
  return { kind: 'none', requiredNativeTarget }
}

function captureSystemdWith(
  capture: (final: NativeFinalObservation) => () => Promise<void>,
): (final: OwnedProfileUnitState) => () => Promise<void> {
  return state => {
    if (state.loadState === 'not-found') {
      return capture({ pid: undefined, ended: true })
    }
    const active = state.activeState === 'active'
      || state.activeState === 'activating'
      || state.activeState === 'deactivating'
      || state.activeState === 'reloading'
    if (active) {
      return capture({ pid: state.mainPid > 0 ? state.mainPid : undefined, ended: false })
    }
    if ((state.activeState === 'inactive' || state.activeState === 'failed') && state.mainPid === 0) {
      return capture({ pid: undefined, ended: true })
    }
    const reason = (state.activeState === 'inactive' || state.activeState === 'failed')
      ? `the profile unit reports ${state.activeState} with MainPID ${String(state.mainPid)}`
      : `the profile unit is in an unconfirmed state (${state.activeState === '' ? 'unknown' : state.activeState})`
    throw new DaemonControlError('TRANSITION_UNCERTAIN', reason)
  }
}

function captureLaunchdWith(
  capture: (final: NativeFinalObservation) => () => Promise<void>,
): LaunchdStopCapture {
  return obs => {
    if (obs.kind === 'not-loaded') {
      return capture({ pid: undefined, ended: true })
    }
    if (obs.kind === 'unknown') {
      throw new DaemonControlError('MANAGER_OR_OS_FAILURE', 'the launchd job state is not recognizable')
    }
    const service = obs.service
    if (service.state === 'running') {
      if (service.pid === undefined) {
        throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the launchd job reports running without a PID; refusing to change supervision')
      }
      return capture({ pid: service.pid, ended: false })
    }
    if (service.state === 'spawn scheduled') {
      if (service.pid !== undefined) {
        throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the launchd job reports spawn scheduled with a PID; refusing to change supervision')
      }
      return capture({ pid: undefined, ended: false })
    }
    if (service.state === 'not running') {
      if (service.pid !== undefined) {
        throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the launchd job reports not running with a PID; refusing to change supervision')
      }
      return capture({ pid: undefined, ended: true })
    }
    throw new DaemonControlError(
      'TRANSITION_UNCERTAIN',
      `the launchd job is in an unconfirmed state (${service.state === '' ? 'unknown' : service.state}); refusing to change supervision`,
    )
  }
}

async function executeStopTarget(
  target: SelectedStopTarget,
  scope: ProfileScopeIdentity,
  deps: DaemonControlDeps,
): Promise<void> {
  if (target.kind === 'none') return
  if (target.kind === 'win32') {
    await stopWin32Host(scope, target.record, target.authenticated, deps)
    return
  }
  if (target.kind === 'independent') {
    await stopIndependentHost(scope, target.record, deps)
    return
  }
  assertNotAborted(deps.signal)
  if (target.kind === 'systemd') {
    const capture = createNativeStopCapture({
      platform: 'linux',
      liveRecord: target.liveRecord,
      initialPid: target.initialPid,
      allowRunningWithoutRecord: target.allowRunningWithoutRecord,
      deps,
    })
    await stopOwnedProfileUnit(
      target.unit,
      runtimeDirOf(deps),
      deps.systemctl ?? runSystemctl,
      deps.stopTimeoutMs,
      captureSystemdWith(capture),
    )
    return
  }
  const capture = createNativeStopCapture({
    platform: 'darwin',
    liveRecord: target.liveRecord,
    initialPid: target.initialPid,
    allowRunningWithoutRecord: target.allowRunningWithoutRecord,
    deps,
  })
  await stopLaunchdService(target.facts, target.unit, launchdDepsOf(deps), captureLaunchdWith(capture))
}

/**
 * The Windows stop route: one exact held process handle and one exact
 * per-instance Event. The original handle is the terminal authority; the
 * Event only delivers the existing stop(0) request to the Host entry.
 */
async function stopWin32Host(
  scope: ProfileScopeIdentity,
  record: LocalInstanceRecord,
  authenticated: VerifiedLocalHost,
  deps: DaemonControlDeps,
): Promise<void> {
  if (record.schema !== 3) {
    throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the Host registry is not a Windows kernel identity')
  }
  if (authenticated.identity.instanceId !== record.instanceId
    || authenticated.identity.hostPid !== record.hostPid) {
    throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the authenticated Host is not the recorded instance')
  }
  const opened = openWin32Process(record.hostPid)
  if (opened.kind === 'gone') {
    throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the recorded Host process is no longer alive')
  }
  if (opened.kind === 'unknown') {
    throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the recorded Host process identity cannot be verified')
  }
  const capture = opened.capture
  try {
    if (capture.identity.ownerSid !== record.hostKernelIdentity.ownerSid
      || capture.identity.creationFiletime !== record.hostKernelIdentity.creationFiletime) {
      throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the opened process is not the recorded Host instance')
    }
    // Re-read the registry and the held handle immediately before dispatch.
    const currentRecord = (deps.readRecord ?? readLocalRecord)(scope)
    if (currentRecord === undefined || !sameLocalInstanceRecord(currentRecord, record)) {
      throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the Host registry changed before the stop dispatch')
    }
    const live = await waitWin32Handle(capture.handle, 0)
    if (live.kind !== 'timeout') {
      throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the recorded Host process is not alive for the stop dispatch')
    }
    assertNotAborted(deps.signal)
    let event: Win32StopSignal
    try {
      event = openWin32StopSignal(scope.scopeId, record.instanceId)
    } catch (error) {
      throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the per-instance stop event is unavailable', error)
    }
    try {
      event.setOnce()
    } finally {
      event.close()
    }
    const terminal = await waitWin32Handle(capture.handle, deps.stopTimeoutMs ?? 20_000)
    if (terminal.kind !== 'terminal') {
      throw afterCommittedAction(new DaemonControlError('TRANSITION_UNCERTAIN', 'the old Host process did not reach its original handle terminal within the bounded window'), 'Host stop')
    }
    try {
      const postRecord = (deps.readRecord ?? readLocalRecord)(scope)
      if (postRecord !== undefined && (deps.inspectProcess ?? inspectHostProcess)(postRecord) === 'alive') {
        throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the Host registry still reports a live process after stop')
      }
    } catch (error) {
      if (error instanceof DaemonControlError) throw afterCommittedAction(error, 'Host stop')
      throw afterCommittedAction(toDaemonControlError(error), 'Host stop')
    }
  } finally {
    closeWin32Handle(capture.handle)
  }
}

// (Darwin stop handling is unified into selectStopTarget + executeStopTarget above.)

/** The truthful ACP facts appended by `status`. */
interface ObservedAcpFacts {
  readonly acp: 'enabled' | 'disabled' | 'unavailable'
  readonly acpSocket?: string
}

/** The read-only ACP stdio launch target derived from the authenticated Host. */
export type AcpStdioTarget =
  | { readonly kind: 'ready'; readonly socketPath: string; readonly instanceId: string }
  | { readonly kind: 'host-unavailable' | 'acp-disabled' | 'acp-unavailable' }

/**
 * The public local endpoint of this profile scope: the POSIX UDS logical path or
 * the Windows Named Pipe (never the macOS private bind name). The value is a
 * single safe `key=value` line or it is omitted: a malformed path is never
 * sanitized into a fake connectable address.
 */
function acpSocketPathOf(scope: ProfileScopeIdentity, deps: DaemonControlDeps): string | undefined {
  const platform = platformOf(deps)
  if (platform === 'win32') return acpPipeAddress(scope.scopeId)
  const path = platform === 'darwin'
    ? darwinAcpSocketPaths(scope, uidOf(deps)).publicPath
    : join(scope.dir, 'acp.sock')
  if (!path.startsWith('/') || /[\u0000-\u001f\u007f]/u.test(path)) return undefined
  return path
}

/**
 * Derive the `acp` field from the ONE authenticated read-only observation. Only
 * an authenticated `host=ready` projection is read at all; every unprovable
 * outcome is `unavailable` and NEVER a guessed `disabled`. The ACP facts never
 * change the original exit code, stderr or manager/Host classification.
 */
async function observeAcpFacts(
  host: { readonly host: DaemonHostState; readonly authenticated: VerifiedLocalHost | undefined },
  scope: ProfileScopeIdentity,
  deps: DaemonControlDeps,
): Promise<ObservedAcpFacts> {
  if (host.authenticated === undefined || host.host !== 'ready') {
    return { acp: 'unavailable' }
  }
  const observe = deps.observeAcpStatus ?? observeAuthenticatedLocalAcpStatus
  const status = await observe(host.authenticated)
  if (status === undefined) return { acp: 'unavailable' }
  switch (status.state) {
    case 'enabled': {
      const socket = acpSocketPathOf(scope, deps)
      return socket === undefined ? { acp: 'enabled' } : { acp: 'enabled', acpSocket: socket }
    }
    case 'disabled':
      return { acp: 'disabled' }
    case 'changing':
    case 'unavailable':
      return { acp: 'unavailable' }
  }
}

/**
 * The ONE read-only target seam for the trusted-profile ACP stdio bridge. It
 * runs the same scope inspection, authenticated Host observation and ACP
 * listener observation as `daemon status` without querying the service manager,
 * then returns either the public local endpoint
 * (POSIX UDS path or Windows Named Pipe) plus the exact authenticated Host
 * instance identity, or one fixed rejection category. It never starts a Host, changes listener state or
 * persists a target.
 */
export async function readAcpStdioTarget(
  profile: DaemonControlProfile,
  signal?: AbortSignal,
  deps: DaemonControlDeps = {},
): Promise<AcpStdioTarget> {
  signal?.throwIfAborted()
  const effectiveDeps: DaemonControlDeps = signal === undefined ? deps : { ...deps, signal }
  const scope = inspectScope(profile, effectiveDeps)
  signal?.throwIfAborted()
  const host = await readHostFacts(scope, effectiveDeps, 'business', () => profile.dshVersion)
  signal?.throwIfAborted()
  if (host.host !== 'ready' || host.authenticated === undefined) {
    return { kind: 'host-unavailable' }
  }
  const acp = await observeAcpFacts(host, scope, effectiveDeps)
  signal?.throwIfAborted()
  if (acp.acp === 'disabled') return { kind: 'acp-disabled' }
  if (acp.acp !== 'enabled' || acp.acpSocket === undefined) return { kind: 'acp-unavailable' }
  return { kind: 'ready', socketPath: acp.acpSocket, instanceId: host.authenticated.identity.instanceId }
}

/**
 * Validate and materialize the detached Host entry and build identity BEFORE
 * creating any runtime scope directory or stopping a running predecessor.
 */
function preflightDetachedBuild(
  scope: ProfileScopeIdentity,
  profile: DaemonControlProfile,
  dshVersion: string,
): { readonly scope: LocalScope; readonly hostEntryPath: string } {
  try {
    const hostEntryPath = join(profile.packageRoot, 'dist', 'local-host.mjs')
    const verifiedRoot = verifyDetachedHostEntry(hostEntryPath)
    const bundleVersion = readBundleVersion(verifiedRoot)
    const localScope: LocalScopeIdentity = Object.freeze({
      ...scope,
      bundleVersion,
      dshVersion,
    })
    return {
      scope: materializeBuild(localScope, verifiedRoot),
      hostEntryPath,
    }
  } catch (error) {
    throw toDaemonControlError(error)
  }
}

/**
 * Verify post-ensure readiness, live kernel identity, native supervision, and
 * instance replacement without issuing a second `/connect` HTTP roundtrip.
 */
async function verifyPostEnsureOutcome(
  options: {
    readonly scope: ProfileScopeIdentity
    readonly profile: DaemonControlProfile
    readonly verified: VerifiedLocalHost
    readonly requiredNativeTarget: RequiredNativeTarget | undefined
    readonly action: 'Host start' | 'Host restart'
    readonly oldInstance?: string
  },
  deps: DaemonControlDeps,
): Promise<ProjectedStatus> {
  try {
    const postNative = options.requiredNativeTarget !== undefined
      ? await readNativeFacts(options.profile, deps, options.scope)
      : emptyNativeFacts(platformOf(deps))
    const current = (deps.readRecord ?? readLocalRecord)(options.scope)
    if (current === undefined || !sameLocalInstanceRecord(current, options.verified.record)) {
      throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the Host registry no longer matches the ensured Host instance')
    }
    if ((deps.inspectProcess ?? inspectHostProcess)(current) !== 'alive') {
      throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the ensured Host process is no longer alive')
    }
    const postHostFacts: HostFacts = {
      scope: options.scope,
      record: current,
      processAlive: true,
      authenticated: options.verified,
      discoveryFailure: undefined,
      host: 'ready',
      failure: undefined,
    }
    const projected = projectDaemonStatus(options.profile.name, postHostFacts, postNative)
    if (projected.failure !== undefined) throw projected.failure
    if (projected.status.host !== 'ready') throw refuseHostState(projected.status)
    if (options.requiredNativeTarget !== undefined) {
      const expectedManager = options.requiredNativeTarget.kind
      if (projected.status.manager !== expectedManager) {
        throw new DaemonControlError(
          'TRANSITION_UNCERTAIN',
          options.action === 'Host restart'
            ? (expectedManager === 'systemd'
                ? 'the restarted Host is not supervised by the verified profile unit'
                : 'the restarted Host is not supervised by the verified profile LaunchAgent')
            : (expectedManager === 'systemd'
                ? 'the started Host is not supervised by the verified profile unit'
                : 'the started Host is not supervised by the verified profile LaunchAgent'),
        )
      }
    }
    if (options.oldInstance !== undefined && current.instanceId === options.oldInstance) {
      throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the restart did not produce a new Host instance')
    }
    return projected
  } catch (error) {
    throw afterCommittedAction(toDaemonControlError(error), options.action)
  }
}

/** Honest status block emitted after POSIX `uninstall` confirms no service definition remains. */
function uninstallSuccessResult(
  profileName: string,
  platform: NodeJS.Platform,
  stopped: boolean,
): DaemonControlResult {
  return {
    code: 0,
    stdout: formatDaemonStatus({
      profile: profileName,
      manager: 'unmanaged',
      userManager: 'not-checked',
      host: 'unknown',
      unit: 'none',
      unitState: 'not-found',
      ...(platform === 'linux' ? { unitFileState: 'not-found' } : {}),
      compatibility: 'unknown',
    }),
    stderr: stopped ? RUNNING_WORK_NOTICE : '',
  }
}

/** The `status` handler. */
async function runStatus(profile: DaemonControlProfile, deps: DaemonControlDeps): Promise<DaemonControlResult> {
  const scope = inspectScope(profile, deps)
  const [hostFacts, nativeFacts] = await Promise.all([
    readHostFacts(scope, deps, 'identity', () => profile.dshVersion),
    readNativeFacts(profile, deps, scope),
  ])
  const projected = projectDaemonStatus(profile.name, hostFacts, nativeFacts)
  const acp = await observeAcpFacts(
    { host: projected.status.host, authenticated: hostFacts.authenticated },
    scope,
    deps,
  )
  return statusResult(projected, acp)
}

/** The `start` handler. */
async function runStart(profile: DaemonControlProfile, deps: DaemonControlDeps): Promise<DaemonControlResult> {
  const inspected = inspectScope(profile, deps)
  return await withAdminSeat(inspected, deps, async () => {
    const processFacts = readHostProcessFacts(inspected, deps)
    if (processFacts.processAlive && processFacts.record !== undefined) {
      const hostFacts = await readHostFacts(inspected, deps, 'business', () => profile.dshVersion, processFacts)
      if (hostFacts.failure !== undefined) throw hostFacts.failure
      if (hostFacts.host === 'ready' && hostFacts.authenticated !== undefined) {
        const profileName = profile.name.replace(/[\u0000-\u001f\u007f]/gu, '')
        return {
          code: 0,
          stdout: `profile=${profileName}\nhost=ready\ncompatibility=compatible\npid=${String(hostFacts.authenticated.record.hostPid)}\ninstance=${hostFacts.authenticated.identity.instanceId.slice(0, 8)}\n`,
          stderr: '',
        }
      }
      throw refuseHostState(hostFacts)
    }
    if (processFacts.discoveryFailure !== undefined) throw processFacts.discoveryFailure
    const preNative = await readNativeFacts(profile, deps, inspected)
    const preProjected = projectDaemonStatus(
      profile.name,
      {
        scope: inspected,
        record: processFacts.record,
        processAlive: false,
        authenticated: undefined,
        discoveryFailure: undefined,
        host: 'stopped',
        failure: undefined,
      },
      preNative,
    )
    if (preProjected.failure !== undefined) throw preProjected.failure
    const requiredNativeTarget: RequiredNativeTarget | undefined =
      preNative.unit !== undefined
        ? { kind: 'systemd', unit: preNative.unit }
        : preNative.launchdUnit !== undefined && preNative.launchdFacts !== undefined
          ? { kind: 'launchd', unit: preNative.launchdUnit, facts: preNative.launchdFacts }
          : undefined
    const dshVersion = profile.dshVersion
    assertNotAborted(deps.signal)
    const ensureOptions: EnsureLocalHostOptions = requiredNativeTarget !== undefined
      ? {
          scope: ensureInstalledProfileScopeDirectory(Object.freeze({ ...inspected, dshVersion })),
          profile: profile.name,
          hostStartPolicy: 'public',
          requiredNativeTarget,
        }
      : (() => {
          const preflight = preflightDetachedBuild(inspected, profile, dshVersion)
          return {
            scope: ensureInstalledProfileScopeDirectory(preflight.scope),
            hostEntryPath: preflight.hostEntryPath,
            dshAnchor: profile.installAnchor,
            profile: profile.name,
            hostStartPolicy: 'public',
          }
        })()
    assertNotAborted(deps.signal)
    const ensureHost = deps.ensureHost ?? ensureLocalHost
    let verified: VerifiedLocalHost
    try {
      // One committed OS transition: once the request is issued its real result
      // is awaited as-is; a later abort does not invent a rollback.
      verified = await ensureHost(ensureOptions)
    } catch (error) {
      throw toDaemonControlError(error)
    }
    const projected = await verifyPostEnsureOutcome({
      scope: ensureOptions.scope,
      profile,
      verified,
      requiredNativeTarget,
      action: 'Host start',
    }, deps)
    return statusResult(projected)
  })
}

/** The `stop` handler. */
async function runStop(profile: DaemonControlProfile, deps: DaemonControlDeps): Promise<DaemonControlResult> {
  const inspected = inspectScope(profile, deps)
  return await withAdminSeat(inspected, deps, async () => {
    const [processFacts, nativeFacts] = await Promise.all([
      Promise.resolve(readHostProcessFacts(inspected, deps)),
      readNativeFacts(profile, deps, inspected),
    ])
    const target = await selectStopTarget(inspected, 'stop', nativeFacts, processFacts, deps)
    assertNotAborted(deps.signal)
    await executeStopTarget(target, inspected, deps)
    try {
      const [postProcess, postNative] = await Promise.all([
        Promise.resolve(readHostProcessFacts(inspected, deps)),
        target.kind === 'systemd' || target.kind === 'launchd' || target.requiredNativeTarget !== undefined
          ? readNativeFacts(profile, deps, inspected)
          : Promise.resolve(emptyNativeFacts(platformOf(deps))),
      ])
      if (postProcess.discoveryFailure !== undefined) throw postProcess.discoveryFailure
      if (postProcess.processAlive && postProcess.record !== undefined) {
        throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the Host process is still alive after stop')
      }
      const projected = projectDaemonStatus(
        profile.name,
        {
          scope: inspected,
          record: postProcess.record,
          processAlive: false,
          authenticated: undefined,
          discoveryFailure: undefined,
          host: 'stopped',
          failure: undefined,
        },
        postNative,
      )
      if (projected.failure !== undefined) throw projected.failure
      if (projected.status.host !== 'stopped') throw refuseHostState(projected.status)
      return statusResult(projected, {}, RUNNING_WORK_NOTICE)
    } catch (error) {
      throw afterCommittedAction(toDaemonControlError(error), 'Host stop')
    }
  })
}

/** The `restart` handler: stop -> confirmed exit -> start. */
async function runRestart(profile: DaemonControlProfile, deps: DaemonControlDeps): Promise<DaemonControlResult> {
  const inspected = inspectScope(profile, deps)
  return await withAdminSeat(inspected, deps, async () => {
    const [processFacts, nativeFacts] = await Promise.all([
      Promise.resolve(readHostProcessFacts(inspected, deps)),
      readNativeFacts(profile, deps, inspected),
    ])
    const target = await selectStopTarget(inspected, 'restart', nativeFacts, processFacts, deps)
    const oldInstance = processFacts.record?.instanceId
    const dshVersion = profile.dshVersion
    const preflight = target.requiredNativeTarget === undefined
      ? preflightDetachedBuild(inspected, profile, dshVersion)
      : undefined
    assertNotAborted(deps.signal)
    await executeStopTarget(target, inspected, deps)
    try {
      assertNotAborted(deps.signal)
      if (target.kind !== 'none') {
        // An old target stopped: confirm no live or unknown successor appeared
        // in the scope before starting the replacement. Genuine cold restarts
        // keep their existing ensure/singleton reuse when a Host appears.
        const successor = (deps.readRecord ?? readLocalRecord)(inspected)
        if (successor !== undefined && (deps.inspectProcess ?? inspectHostProcess)(successor) !== 'dead') {
          throw new DaemonControlError('TRANSITION_UNCERTAIN', 'another Host is live in this scope after the old instance stopped')
        }
      }
      const ensureOptions: EnsureLocalHostOptions = preflight === undefined
        ? {
            scope: ensureInstalledProfileScopeDirectory(Object.freeze({ ...inspected, dshVersion })),
            profile: profile.name,
            hostStartPolicy: 'public',
            requiredNativeTarget: target.requiredNativeTarget!,
          }
        : {
            scope: ensureInstalledProfileScopeDirectory(preflight.scope),
            hostEntryPath: preflight.hostEntryPath,
            dshAnchor: profile.installAnchor,
            profile: profile.name,
            hostStartPolicy: 'public',
          }
      const ensureHost = deps.ensureHost ?? ensureLocalHost
      const verified = await ensureHost(ensureOptions)
      const projected = await verifyPostEnsureOutcome({
        scope: ensureOptions.scope,
        profile,
        verified,
        requiredNativeTarget: target.requiredNativeTarget,
        action: 'Host restart',
        oldInstance,
      }, deps)
      return {
        code: 0,
        stdout: `previous=${oldInstance === undefined ? 'none' : oldInstance.slice(0, 8)}\n${formatDaemonStatus(projected.status)}`,
        stderr: RUNNING_WORK_NOTICE,
      }
    } catch (error) {
      throw afterCommittedAction(toDaemonControlError(error), 'Host restart')
    }
  })
}

/** The `install` handler: explicit unit installation only, never host control. */
async function runInstall(
  profile: DaemonControlProfile,
  intent: DaemonControlIntent,
  deps: DaemonControlDeps,
): Promise<DaemonControlResult> {
  const autostart = intent.autostart === true
  if (platformOf(deps) === 'win32') return await runWindowsInstall(profile, deps)
  if (platformOf(deps) === 'darwin') return await runDarwinInstall(profile, deps, autostart)
  const inspected = inspectScope(profile, deps)
  return await withAdminSeat(inspected, deps, async () => {
    assertNotAborted(deps.signal)
    const installed = await installProfileHostUnit(
      {
        scope: inspected,
        profile: profile.name,
      },
      () => ({
        hostEntryPath: join(profile.packageRoot, 'dist', 'local-host.mjs'),
        dshAnchor: profile.installAnchor,
        dshVersion: profile.dshVersion,
      }),
      managerDepsOf(deps),
    )
    const profileName = profile.name.replace(/[\u0000-\u001f\u007f]/gu, '')
    return { code: 0, stdout: `profile=${profileName}\nunit=${installed.unitName}\n`, stderr: '' }
  })
}


/** The Windows `install --autostart` handler: register the login-only task only. */
async function runWindowsInstall(profile: DaemonControlProfile, deps: DaemonControlDeps): Promise<DaemonControlResult> {
  const inspected = inspectScope(profile, deps)
  return await withAdminSeat(inspected, deps, async () => {
    const profileName = profile.name.replace(/[\u0000-\u001f\u007f]/gu, '')
    const existing = await inspectWindowsLoginTask(inspected)
    switch (existing.kind) {
      case 'owned':
        return { code: 0, stdout: `profile=${profileName}\ntask=${existing.taskName}\n`, stderr: WINDOWS_EXISTING_DEFINITION_NOTE }
      case 'foreign':
        throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the existing Windows login task is not owned by this profile')
      case 'refused':
        throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the Windows login task cannot be managed in this user context')
      case 'os-failure':
        throw new DaemonControlError('MANAGER_OR_OS_FAILURE', existing.reason)
      case 'absent':
        break
    }
    assertNotAborted(deps.signal)
    const created = await createWindowsLoginTask(inspected, {
      name: profile.name,
      installAnchor: profile.installAnchor,
      dshVersion: profile.dshVersion,
    })
    switch (created.kind) {
      case 'created':
        return { code: 0, stdout: `profile=${profileName}\ntask=${created.taskName}\n`, stderr: '' }
      case 'reused':
        return { code: 0, stdout: `profile=${profileName}\ntask=${created.taskName}\n`, stderr: WINDOWS_EXISTING_DEFINITION_NOTE }
      case 'foreign':
        throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'a foreign Windows login task already exists')
      case 'refused':
        throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the Windows login task cannot be created in this user context')
      case 'uncertain':
        throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the Windows login task creation may already have been committed; check the native Task Scheduler for the exact task')
      case 'os-failure':
        throw new DaemonControlError('MANAGER_OR_OS_FAILURE', created.reason)
    }
  })
}

/** The Windows `uninstall` handler: remove only the login task; never the Host. */
async function runWindowsUninstall(profile: DaemonControlProfile, deps: DaemonControlDeps): Promise<DaemonControlResult> {
  const inspected = inspectScope(profile, deps)
  return await withAdminSeat(inspected, deps, async () => {
    assertNotAborted(deps.signal)
    const result = await uninstallWindowsLoginTask(inspected)
    const profileName = profile.name.replace(/[\u0000-\u001f\u007f]/gu, '')
    switch (result.kind) {
      case 'absent':
      case 'deleted':
        return { code: 0, stdout: `profile=${profileName}\ntask=none\n`, stderr: '' }
      case 'refused':
        throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the Windows login task is not owned by this profile')
      case 'busy':
      case 'uncertain':
        throw new DaemonControlError('TRANSITION_UNCERTAIN', result.reason)
      case 'os-failure':
        throw new DaemonControlError('MANAGER_OR_OS_FAILURE', result.reason)
    }
  })
}

/** The current user's real Linger setting, or undefined when it cannot be confirmed. */
function queryLingerState(uid: number): Promise<string | undefined> {
  return new Promise(resolve => {
    execFile('loginctl', ['show-user', String(uid), '-p', 'Linger', '--value'], {
      timeout: 3_000,
      maxBuffer: 4_096,
      encoding: 'utf8',
    }, (error, stdout) => {
      if (error !== null) {
        resolve(undefined)
        return
      }
      const value = stdout.trim()
      resolve(value === 'yes' || value === 'no' ? value : undefined)
    })
  })
}

/**
 * The Linux-only `enable`/`disable` handler. It acts on this Profile's already
 * installed and manager-verified unit through ONE native request; enablement
 * never starts, stops or rewrites the Host or its definition.
 */
async function runUnitEnablement(
  profile: DaemonControlProfile,
  verb: 'enable' | 'disable',
  deps: DaemonControlDeps,
): Promise<DaemonControlResult> {
  if (platformOf(deps) !== 'linux') {
    throw new DaemonControlError('UNSUPPORTED_PLATFORM', `daemon ${verb} requires Linux systemd`)
  }
  const inspected = inspectScope(profile, deps)
  return await withAdminSeat(inspected, deps, async () => {
    assertNotAborted(deps.signal)
    const systemctl = deps.systemctl ?? runSystemctl
    const runtimeDir = runtimeDirOf(deps)
    let unit
    try {
      unit = inspectOwnedProfileUnit(inspected, profile.name, deps.unitDir)
    } catch (error) {
      throw toDaemonControlError(error)
    }
    if (unit.kind === 'none') {
      throw new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'no owned unit for this profile; run daemon install first')
    }
    let before
    try {
      before = await queryOwnedProfileUnit(unit, runtimeDir, systemctl)
    } catch (error) {
      throw toDaemonControlError(error)
    }
    if (before.loadState === 'not-found') {
      throw new DaemonControlError('MANAGER_OR_OS_FAILURE', 'the installed unit is not loaded by the user manager; reload or reinstall it first')
    }
    assertNotAborted(deps.signal)
    try {
      await setOwnedProfileUnitEnablement(unit, verb, runtimeDir, systemctl)
    } catch (error) {
      const failure = toDaemonControlError(error)
      if (failure.code === 'IDENTITY_OR_OWNERSHIP_REFUSED') throw failure
      throw afterCommittedAction(failure, `native ${verb}`)
    }
    let state = 'not-found'
    let remaining
    try {
      remaining = inspectOwnedProfileUnit(inspected, profile.name, deps.unitDir)
    } catch (error) {
      throw afterCommittedAction(
        new DaemonControlError('TRANSITION_UNCERTAIN', toDaemonControlError(error).reason),
        `native ${verb}`,
      )
    }
    if (remaining.kind === 'owned') {
      try {
        state = (await queryOwnedProfileUnit(remaining, runtimeDir, systemctl)).unitFileState
      } catch (error) {
        throw afterCommittedAction(
          new DaemonControlError('TRANSITION_UNCERTAIN', toDaemonControlError(error).reason),
          `native ${verb}`,
        )
      }
      if (state === '') {
        throw afterCommittedAction(
          new DaemonControlError('TRANSITION_UNCERTAIN', 'the user manager reported no unit-file-state after the native request'),
          `native ${verb}`,
        )
      }
    }
    const profileName = profile.name.replace(/[\u0000-\u001f\u007f]/gu, '')
    let stderr = ''
    if (verb === 'enable') {
      const uid = uidOf(deps)
      const linger = deps.lingerState === undefined ? await queryLingerState(uid) : await deps.lingerState(uid)
      if (linger === 'no') {
        stderr = 'dsh-pi-tui daemon: note: Linger is disabled for the current user. To start at system boot and keep the user manager running after logout, run: loginctl enable-linger\n'
      } else if (linger === undefined) {
        stderr = 'dsh-pi-tui daemon: note: Linger could not be confirmed; query loginctl show-user <uid> -p Linger --value manually\n'
      }
    }
    if (verb === 'enable' && state === 'static') {
      stderr += 'dsh-pi-tui daemon: note: the native unit-file-state is static; no login enablement was established. If desired, adjust the definition (for example add [Install] with WantedBy=default.target and reload), then run daemon enable again\n'
    }
    return {
      code: 0,
      stdout: `profile=${profileName}\nunit=${unit.unitName}\nunit-file-state=${state}\n`,
      stderr,
    }
  })
}

/** The `uninstall` handler: remove this Profile's service definition only. */
async function runUninstall(profile: DaemonControlProfile, deps: DaemonControlDeps): Promise<DaemonControlResult> {
  if (platformOf(deps) === 'win32') return await runWindowsUninstall(profile, deps)
  if (platformOf(deps) === 'darwin') return await runDarwinUninstall(profile, deps)
  const inspected = inspectScope(profile, deps)
  return await withAdminSeat(inspected, deps, async () => {
    let inspectedUnit: OwnedProfileUnitInspection
    try {
      inspectedUnit = inspectOwnedProfileUnit(inspected, profile.name, deps.unitDir)
    } catch (error) {
      throw toDaemonControlError(error)
    }
    if (inspectedUnit.kind === 'none') {
      return uninstallSuccessResult(profile.name, 'linux', false)
    }
    const systemctl = deps.systemctl ?? runSystemctl
    const runtimeDir = runtimeDirOf(deps)
    let unitQuery: OwnedProfileUnitState | undefined
    let unitQueryFailure: DaemonControlError | undefined
    try {
      unitQuery = await queryOwnedProfileUnit(inspectedUnit, runtimeDir, systemctl)
    } catch (error) {
      unitQueryFailure = toDaemonControlError(error)
    }
    const nativeFacts: NativeFacts = {
      ...emptyNativeFacts('linux'),
      unit: inspectedUnit,
      unitQuery,
      unitQueryFailure,
    }
    const processFacts = readHostProcessFacts(inspected, deps)
    const target = await selectStopTarget(inspected, 'uninstall', nativeFacts, processFacts, deps)
    if (target.kind !== 'systemd') {
      throw new DaemonControlError('MANAGER_OR_OS_FAILURE', 'unexpected target while uninstalling profile unit')
    }
    assertNotAborted(deps.signal)
    const capture = createNativeStopCapture({
      platform: 'linux',
      liveRecord: target.liveRecord,
      initialPid: target.initialPid,
      allowRunningWithoutRecord: target.allowRunningWithoutRecord,
      deps,
    })
    const stopResult = await stopOwnedProfileUnit(
      target.unit,
      runtimeDir,
      systemctl,
      deps.stopTimeoutMs,
      captureSystemdWith(capture),
    )
    assertNotAborted(deps.signal)
    try {
      await setOwnedProfileUnitEnablement(target.unit, 'disable', runtimeDir, systemctl)
    } catch (error) {
      const failure = toDaemonControlError(error)
      if (failure.code === 'IDENTITY_OR_OWNERSHIP_REFUSED') throw failure
      throw afterCommittedAction(failure, 'native disable for uninstall')
    }
    // Native disable owns its install links and reload. Only when an owned
    // definition still exists do we repeat the original unlink and reload.
    let removalNeeded = true
    try {
      removalNeeded = inspectOwnedProfileUnit(inspected, profile.name, deps.unitDir).kind === 'owned'
    } catch (error) {
      throw afterCommittedAction(
        new DaemonControlError('TRANSITION_UNCERTAIN', toDaemonControlError(error).reason),
        'native disable for uninstall',
      )
    }
    if (removalNeeded) {
      assertNotAborted(deps.signal)
      uninstallOwnedProfileUnit(target.unit)
    }
    try {
      if (removalNeeded) {
        const reload = await systemctl(['--user', '--no-pager', '--no-ask-password', 'daemon-reload'], runtimeDir)
        if (reload.kind !== 'exited' || reload.code !== 0) {
          throw new DaemonControlError('MANAGER_OR_OS_FAILURE', 'daemon-reload failed after removing the profile unit')
        }
      }
      const remaining = inspectOwnedProfileUnit(inspected, profile.name, deps.unitDir)
      if (remaining.kind !== 'none') {
        throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the profile unit could not be confirmed removed')
      }
      return uninstallSuccessResult(profile.name, 'linux', stopResult.stopped)
    } catch (error) {
      throw afterCommittedAction(toDaemonControlError(error), 'profile unit removal')
    }
  })
}

/** The Darwin `install` handler: explicit LaunchAgent plist only, never host control. */
async function runDarwinInstall(
  profile: DaemonControlProfile,
  deps: DaemonControlDeps,
  autostart: boolean,
): Promise<DaemonControlResult> {
  const inspected = inspectScope(profile, deps)
  return await withAdminSeat(inspected, deps, async () => {
    assertNotAborted(deps.signal)
    const installed = await installLaunchdUnit(
      launchdFactsOf(inspected, profile),
      launchdDepsOf(deps),
      () => {
        const dshVersion = profile.dshVersion
        const runtimeScope = autostart
          ? ensureInstalledProfileScopeDirectory(Object.freeze({ ...inspected, dshVersion }))
          : Object.freeze({ ...inspected, dshVersion })
        return collectLaunchdUnitFacts({
          // A fresh login-startup definition needs its private runtime scope
          // before the adapter prepares the default launchd log sinks; a plain
          // install and every existing-definition reuse create no scope.
          scope: runtimeScope,
          hostEntryPath: join(profile.packageRoot, 'dist', 'local-host.mjs'),
          dshAnchor: profile.installAnchor,
          profile: profile.name,
        })
      },
      { autostart },
    )
    const profileName = profile.name.replace(/[\u0000-\u001f\u007f]/gu, '')
    const preserved = autostart && !installed.created
      ? 'dsh-pi-tui daemon: note: existing definition preserved; --autostart applies only to a new installation\n'
      : ''
    return { code: 0, stdout: `profile=${profileName}\nunit=${installed.label}\n`, stderr: preserved }
  })
}

/** The Darwin `uninstall` handler: remove this Profile's LaunchAgent only. */
async function runDarwinUninstall(profile: DaemonControlProfile, deps: DaemonControlDeps): Promise<DaemonControlResult> {
  const inspected = inspectScope(profile, deps)
  return await withAdminSeat(inspected, deps, async () => {
    const launchdDeps = launchdDepsOf(deps)
    let launchdFacts: LaunchdProfileFacts
    let inspectedUnit: LaunchdUnitInspection
    try {
      launchdFacts = launchdFactsOf(inspected, profile)
      inspectedUnit = inspectOwnedLaunchdUnit(launchdFacts, launchdDeps)
    } catch (error) {
      throw toDaemonControlError(error)
    }
    if (inspectedUnit.kind === 'none') {
      return uninstallSuccessResult(profile.name, 'darwin', false)
    }
    let launchdService: LaunchdServiceObservation | undefined
    let launchdQueryFailure: DaemonControlError | undefined
    try {
      launchdService = await inspectLaunchdService(inspectedUnit.unit, launchdDeps)
      if (launchdService.kind === 'loaded') {
        if (!launchdServiceMatches(launchdFacts, inspectedUnit.unit, launchdService.service)) {
          launchdQueryFailure = new DaemonControlError('IDENTITY_OR_OWNERSHIP_REFUSED', 'the loaded launchd job does not match the installed profile plist')
        }
      } else if (launchdService.kind !== 'not-loaded') {
        launchdQueryFailure = new DaemonControlError('MANAGER_OR_OS_FAILURE', 'the loaded launchd job state is not recognizable')
      }
    } catch (error) {
      launchdQueryFailure = toDaemonControlError(error)
    }
    const nativeFacts: NativeFacts = {
      ...emptyNativeFacts('darwin'),
      launchdFacts,
      launchdUnit: inspectedUnit.unit,
      launchdService,
      launchdQueryFailure,
    }
    const processFacts = readHostProcessFacts(inspected, deps)
    const target = await selectStopTarget(inspected, 'uninstall', nativeFacts, processFacts, deps)
    if (target.kind !== 'launchd') {
      throw new DaemonControlError('MANAGER_OR_OS_FAILURE', 'unexpected target while uninstalling launchd job')
    }
    assertNotAborted(deps.signal)
    const capture = createNativeStopCapture({
      platform: 'darwin',
      liveRecord: target.liveRecord,
      initialPid: target.initialPid,
      allowRunningWithoutRecord: target.allowRunningWithoutRecord,
      deps,
    })
    const stopResult = await uninstallLaunchdUnit(target.facts, target.unit, launchdDeps, captureLaunchdWith(capture))
    try {
      const remaining = inspectOwnedLaunchdUnit(launchdFacts, launchdDeps)
      if (remaining.kind !== 'none') {
        throw new DaemonControlError('TRANSITION_UNCERTAIN', 'the profile LaunchAgent could not be confirmed removed')
      }
      return uninstallSuccessResult(profile.name, 'darwin', stopResult.stopped)
    } catch (error) {
      throw afterCommittedAction(toDaemonControlError(error), 'launchd plist removal')
    }
  })
}

/**
 * Run one fixed `journalctl --user-unit <name>` invocation. `--unit` filters the
 * SYSTEM unit field, while `--user-unit` selects `_SYSTEMD_USER_UNIT`. The `-n`
 * value selects recent journal records; display-line limiting happens only
 * after the captured bytes are sanitized.
 */
export function journalctlArgs(unit: string, lines: number): string[] {
  return ['--user-unit', unit, '--no-pager', '-o', 'cat', '-n', String(lines)]
}

function runJournalctl(unit: string, lines: number): Promise<{ readonly stdout: string } | undefined> {
  return new Promise((resolve, reject) => {
    execFile(JOURNALCTL, journalctlArgs(unit, lines), {
      encoding: 'buffer',
      timeout: JOURNALCTL_TIMEOUT_MS,
      maxBuffer: JOURNAL_MAX_OUTPUT_BYTES,
      killSignal: 'SIGKILL',
    }, (error, stdout) => {
      if (error === null) {
        resolve({ stdout: stdout.toString('utf8') })
        return
      }
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        resolve(undefined)
        return
      }
      if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && error.message === 'stdout maxBuffer length exceeded') {
        resolve({ stdout: `${stdout.toString('utf8')}\n${LOG_TRUNCATION_MARKER}\n` })
        return
      }
      reject(new DaemonControlError('LOG_SOURCE_UNAVAILABLE', 'the Host journal could not be read'))
    })
  })
}

/**
 * Read a bounded tail of a fixed log. POSIX never follows a final symlink and
 * opens non-blocking; Windows rejects an identifiable final symlink/non-file
 * before an ordinary read. Both paths admit only the opened regular file.
 */
async function tailHostLog(path: string): Promise<string | undefined> {
  let fd: number
  if (process.platform === 'win32') {
    try {
      const info = lstatSync(path)
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new DaemonControlError('LOG_SOURCE_UNAVAILABLE', 'the Host log is not a regular file')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      if (error instanceof DaemonControlError) throw error
      throw new DaemonControlError('LOG_SOURCE_UNAVAILABLE', 'the Host log could not be inspected')
    }
    try {
      fd = openSync(path, constants.O_RDONLY)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw new DaemonControlError('LOG_SOURCE_UNAVAILABLE', 'the Host log could not be opened')
    }
  } else {
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return undefined
      throw new DaemonControlError('LOG_SOURCE_UNAVAILABLE', 'the Host log could not be opened')
    }
  }
  let readFailure: DaemonControlError | undefined
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) {
      throw new DaemonControlError('LOG_SOURCE_UNAVAILABLE', 'the Host log is not a regular file')
    }
    const length = Math.min(info.size, HOST_LOG_MAX_BYTES)
    const start = info.size - length
    const buffer = Buffer.alloc(length)
    let offset = 0
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, start + offset)
      if (read <= 0) break
      offset += read
    }
    const text = buffer.toString('utf8', 0, offset)
    return `${start > 0 ? `${LOG_TRUNCATION_MARKER}\n` : ''}${text}`
  } catch (error) {
    readFailure = error instanceof DaemonControlError
      ? error
      : new DaemonControlError('LOG_SOURCE_UNAVAILABLE', 'the Host log could not be read')
    throw readFailure
  } finally {
    try {
      closeSync(fd)
    } catch {
      if (readFailure === undefined) {
        throw new DaemonControlError('LOG_SOURCE_UNAVAILABLE', 'the Host log could not be closed')
      }
    }
  }
}

/** Remove terminal control sequences and best-effort secret material. */
export function sanitizeLogText(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\r\n/gu, '\n')
    .replace(/\r/gu, ' ')
    .replace(/\t/gu, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, '')
    .split('\n')
    .map(line => line
      // Header-style credentials carry a scheme and a token separated by a
      // space, so the WHOLE remaining value must be removed (not just the
      // scheme). This also covers multi-word secret assignments.
      .replace(/\b((?:proxy-)?authorization|x-api-key|x-auth-token|cookie|set-cookie|secret|password)\s*[:=]\s*.*$/gimu, '$1=[redacted]')
      .replace(/\b(token|access_token|refresh_token|api[_-]?key)\s*[:=]\s*[^\s&]+/gimu, '$1=[redacted]')
      .replace(/([?&](?:token|key|secret|password)=)[^&\s]+/gimu, '$1[redacted]')
      .replace(/https?:\/\/[^\s"']*(?:token=|key=|secret=|password=)[^\s"']*/giu, '[redacted-url]')
      .replace(/\bconnectUrl\b[^\s]*/giu, 'connectUrl=[redacted]')
      .slice(0, MAX_LOG_LINE_LENGTH))
    .join('\n')
}

/**
 * Read the Profile's fixed historical diagnostic sources without asserting
 * which Host instance produced them. A source failure is a safe warning, never
 * a reason to discard another source's real content.
 */
async function runLogs(profile: DaemonControlProfile, intent: DaemonControlIntent, deps: DaemonControlDeps): Promise<DaemonControlResult> {
  const scope = inspectScope(profile, deps)
  const platform = platformOf(deps)
  const lines = intent.lines ?? 100
  const sections: string[] = []
  const warnings: string[] = []
  const tail = deps.hostLogTail ?? tailHostLog
  const warn = (source: string, reason: string): void => {
    warnings.push(`dsh-pi-tui daemon: warning: ${source} unavailable (${reason})\n`)
  }
  const append = (label: string, raw: string): boolean => {
    const rawRecords = raw.split('\n')
    while (rawRecords.length > 0 && rawRecords[rawRecords.length - 1] === '') rawRecords.pop()
    let truncated = false
    if (rawRecords[0] === LOG_TRUNCATION_MARKER) {
      truncated = true
      rawRecords.shift()
    }
    if (rawRecords[rawRecords.length - 1] === LOG_TRUNCATION_MARKER) {
      truncated = true
      rawRecords.pop()
    }
    const records = sanitizeLogText(rawRecords.join('\n')).split('\n')
    while (records.length > 0 && records[records.length - 1] === '') records.pop()
    if (records.length > lines) {
      records.splice(0, records.length - lines)
      truncated = true
    }
    const body = records.join('\n')
    if (body.trim() === '') return false
    sections.push(`[dsh-pi-tui daemon: ${label}]\n${body}\n${truncated ? `${LOG_TRUNCATION_MARKER}\n` : ''}`)
    return true
  }
  const readFile = async (label: string, source: string, path: string): Promise<void> => {
    let value: string | undefined
    try {
      value = await tail(path)
    } catch (error) {
      if (!(error instanceof DaemonControlError) || error.code !== 'LOG_SOURCE_UNAVAILABLE') throw error
      warn(source, 'file could not be read')
      return
    }
    if (value !== undefined) append(label, value)
  }

  await readFile('host.log', 'host.log', join(scope.dir, 'host.log'))

  if (platform === 'darwin') {
    const fixed = launchdLogPaths(scope.dir)
    await readFile('launchd stdout', 'launchd stdout', fixed.stdout)
    await readFile('launchd stderr', 'launchd stderr', fixed.stderr)
  } else if (platform === 'linux') {
    try {
      const journal = deps.journal ?? runJournalctl
      const result = await journal(buildUnitName(profile.name, scope.scopeId), lines)
      if (result !== undefined && !append('systemd user-unit journal', result.stdout)
        && result.stdout.includes(LOG_TRUNCATION_MARKER)) {
        warn('systemd user-unit journal', 'journal produced no readable content')
      }
    } catch (error) {
      if (!(error instanceof DaemonControlError) || error.code !== 'LOG_SOURCE_UNAVAILABLE') throw error
      warn('systemd user-unit journal', 'journal could not be read')
    }
  }

  if (sections.length === 0) {
    const failure = new DaemonControlError('LOG_SOURCE_UNAVAILABLE', 'no Host log content is available for this profile')
    return { code: 4, stdout: '', stderr: `${warnings.join('')}${formatDaemonControlError(failure)}` }
  }
  return { code: 0, stdout: sections.join('\n'), stderr: `${warnings.join('')}${LOG_SANITIZATION_NOTICE}` }
}

/**
 * Run ONE daemon management command for ONE official Profile. Every failure is
 * mapped to the fixed stable code/exit taxonomy; no raw Error message, command
 * argv, Host URL, Cookie or private path reaches stdout/stderr.
 */
export async function runDaemonControl(
  intent: DaemonControlIntent,
  profile: DaemonControlProfile,
  deps: DaemonControlDeps = {},
): Promise<DaemonControlResult> {
  try {
    const platform = platformOf(deps)
    // `--autostart` is a fresh macOS launchd or Windows login-task install
    // intent. Linux and every other platform keep their existing early
    // refusal before any scope, admin seat or manager IO exists. A plain
    // Windows install remains unsupported because Windows has no service
    // manager; the explicit login-only opt-in is the only install surface.
    if (intent.verb === 'install' && intent.autostart === true && platform !== 'darwin' && platform !== 'win32') {
      throw new DaemonControlError(
        'UNSUPPORTED_PLATFORM',
        'daemon install --autostart is supported on macOS and Windows only; use daemon install (and daemon enable on Linux)',
      )
    }
    if (platform === 'win32' && intent.verb === 'install' && intent.autostart !== true) {
      throw new DaemonControlError('UNSUPPORTED_PLATFORM', 'Windows has no service manager; use daemon install --autostart to register the login-only task')
    }
    switch (intent.verb) {
      case 'status':
        return await runStatus(profile, deps)
      case 'start':
        return await runStart(profile, deps)
      case 'stop':
        return await runStop(profile, deps)
      case 'restart':
        return await runRestart(profile, deps)
      case 'logs':
        return await runLogs(profile, intent, deps)
      case 'install':
        return await runInstall(profile, intent, deps)
      case 'uninstall':
        return await runUninstall(profile, deps)
      case 'enable':
        return await runUnitEnablement(profile, 'enable', deps)
      case 'disable':
        return await runUnitEnablement(profile, 'disable', deps)
    }
  } catch (error) {
    const failure = toDaemonControlError(error)
    const notice = intent.verb === 'stop' || intent.verb === 'restart'
      ? RUNNING_WORK_NOTICE
      : ''
    return { code: failure.exitCode, stdout: '', stderr: `${formatDaemonControlError(failure)}${notice}` }
  }
}
