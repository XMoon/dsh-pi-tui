/**
 * The TUI mode's command-line provider: parses the `dsh --profile pi-tui` flag
 * family and provides the parsed values as {@link TUI_STARTUP_SERVICE}.
 * Mirrors the web bundle's startup shape: an ordinary plugin injecting
 * `cmdlineArgs`, providing a service that flag-configured rows inject.
 * @module @xmoon76/dsh-pi-tui/startup
 */

import { Command, Option } from 'commander'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { parseCmdline } from '@deepseek-ai/dsh-cmdline'
import compatMatrix from './dsh-compat-matrix.json' with { type: 'json' }

// ── Inline version helpers (startup must stay a ZERO-DEPENDENCY island) ────
//
// The startup row is the loader's FIRST line and the ONLY place that runs
// before the authorization row is imported. If this module shared any code
// with the rest of the bundle (src/client/launcher/version.ts is used by builtins and
// the runner), the bundler would fold it into the shared chunk that ALSO
// carries src/app/command/authorization.ts — whose `@deepseek-ai/dsh-authorization`
// import cannot resolve below the declared DSH compatibility floor, so the
// startup row would fail at IMPORT time and the friendly gate below would
// never run.
// Keep the gate's own version parsing and semver comparison INLINE here: the
// runner's shared `versionAtLeast` was retired (TS8-F2), so this startup-local
// comparator is the only one and is exercised through the compatibility gate
// (`harnessCompatEntryFor`) by the startup tests.

/** Launcher-provided process role. The M4-A0 host-only entry sets `host`:
 * that process composes the production Host rows gated on `tuiStartup` but
 * deliberately mounts no TUI surface, so this row must not deliver the
 * TUI-surface verdict (which would exit a healthy Host). Any other value
 * (including unset) keeps the production TUI startup contract unchanged. */
const PROCESS_ROLE_ENV = 'DSH_PI_TUI_ROLE'

/** The Host entry's own executable path, written by the entry itself. */
const HOST_ENTRY_ENV = 'DSH_PI_TUI_HOST_ENTRY'

/**
 * True only for the real M4-A0 Host entry, never for a regular CLI that merely
 * inherited the role string. The role alone is not authoritative: the marker
 * must name the running main module, and that module must be the internal
 * `local-host.mjs` artifact. This prevents `DSH_PI_TUI_ROLE=host dsh --profile
 * pi-tui` (or a child CLI spawned by a Host) from bypassing the Direct
 * TUI-surface verdict.
 */
function isHostOnlyRole(): boolean {
  if (process.env[PROCESS_ROLE_ENV] !== 'host') return false
  const declaredEntry = process.env[HOST_ENTRY_ENV]
  const mainEntry = process.argv[1]
  if (declaredEntry === undefined || declaredEntry === '' || mainEntry === undefined) return false
  try {
    const mainReal = realpathSync(mainEntry)
    return basename(mainReal) === 'local-host.mjs' && realpathSync(declaredEntry) === mainReal
  } catch {
    return false
  }
}

/** The installed dsh version, resolved from the launcher's real path. */
function installedDshVersion(): string | undefined {
  const bin = process.argv[1]
  if (bin === undefined) return undefined
  try {
    let dir = dirname(realpathSync(bin))
    for (let depth = 0; depth < 8; depth += 1) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string; version?: string }
        if (pkg.name === '@deepseek-ai/dsh' && typeof pkg.version === 'string') return pkg.version
      } catch {
        // Not a manifest directory; keep walking up.
      }
      const parent = dirname(dir)
      if (parent === dir) return undefined
      dir = parent
    }
  } catch {
    // Unreadable launcher path: the gate cannot prove incompatibility.
  }
  return undefined
}

/** Prerelease-aware `a >= b` (semver ordering). Startup-local by design: the
 * zero-dependency island never shares a chunk with the runner. */
function versionAtLeast(version: string, minimum: string): boolean {
  const parse = (value: string): { nums: number[]; pre: string[] } => {
    const [core, prerelease = ''] = value.split('-')
    return { nums: core.split('.').map(Number), pre: prerelease === '' ? [] : prerelease.split('.') }
  }
  const a = parse(version)
  const b = parse(minimum)
  for (let i = 0; i < 3; i += 1) {
    const pa = a.nums[i] ?? 0
    const pb = b.nums[i] ?? 0
    if (pa !== pb) return pa > pb
  }
  if (a.pre.length === 0) return true
  if (b.pre.length === 0) return false
  const length = Math.max(a.pre.length, b.pre.length)
  for (let i = 0; i < length; i += 1) {
    const pa = a.pre[i]
    const pb = b.pre[i]
    if (pa === undefined) return false
    if (pb === undefined) return true
    if (pa === pb) continue
    const na = Number(pa)
    const nb = Number(pb)
    const naNumeric = !Number.isNaN(na)
    const nbNumeric = !Number.isNaN(nb)
    if (naNumeric && nbNumeric) return na > nb
    if (naNumeric !== nbNumeric) return !naNumeric
    return pa > pb
  }
  return true
}

/** Stable Cordis plugin name. */
export const name = 'tui-startup'

/** Services required before the flags can be resolved. */
export const inject = ['cmdlineArgs']

/** Incompatible dsh harness ranges and the guidance each deserves. Entries
 * are checked in ORDER and the first whose range covers the installed dsh
 * version wins.
 *
 * Range semantics: `min` is inclusive, `max` is EXCLUSIVE. An entry with
 * only `max` covers everything below it (the common "too old" case); an
 * entry with only `min` covers everything at or above it ("too new" —
 * e.g. a harness that removed a seam we still use).
 *
 * `since` names the bundle release line that FIRST imposed the constraint:
 * it is shown as the fallback version label (`>= <since>`) when the
 * bundle's own version cannot be read, so the message stays truthful.
 *
 * The current matrix defines both bounds and the recommended published DSH
 * target. Recovery guidance names that target and allows its native install
 * scripts. Historical compatible TUI lines remain available below the floor.
 */
export interface HarnessCompatEntry {
  /** Inclusive lower bound of the incompatible range; absent = unbounded below. */
  min?: string
  /** Exclusive upper bound of the incompatible range; absent = unbounded above. */
  max?: string
  /** The bundle release line that first required this constraint. */
  since: string
  /** Human-readable requirement, e.g. `DeepSeek Harness 0.1.7-alpha.2 or later`. */
  requires: string
  /** The recommended DSH version to install outside the supported window. */
  upgradeDsh?: string
  /** An exact install command when the target needs install-script flags. */
  upgradeCommand?: string
  /** The compatible TUI line to install when keeping an old DSH runtime. */
  fallbackTui?: string
  /** Special guidance for a range that is not covered by the normal recovery
   * commands, such as an unvalidated future DSH line. */
  guidance?: string
}

/** One row of the shared compatibility matrix (src/dsh-compat-matrix.json):
 * the DSH versions from `dshFrom` up to the next row's `dshFrom`, and the TUI
 * line released for them. `tui` is absent when no released TUI supports the
 * range (the runtime notice then offers the upgrade only). */
interface CompatMatrixRow {
  dshFrom: string
  tui?: string
  /** The published DSH versions the row covers, oldest first. */
  versions: readonly string[]
}

interface CompatMatrix {
  current: {
    since: string
    dshBefore: string
    requires: string
    upgradeDsh: string
    upgradeCommand: string
    guidance: string
  }
  floor: { below: string }
  matrix: readonly CompatMatrixRow[]
}

/** The shared matrix. The bundler inlines this JSON, so the startup island
 * gains neither a runtime file read nor a dependency. */
const COMPAT = compatMatrix as unknown as CompatMatrix

/** The floor this checkout imposes and the recovery guidance every
 * incompatible range shows. */
const CURRENT_DSH_REQUIREMENT: HarnessCompatEntry = {
  since: COMPAT.current.since,
  requires: COMPAT.current.requires,
  upgradeDsh: COMPAT.current.upgradeDsh,
  upgradeCommand: COMPAT.current.upgradeCommand,
  guidance: COMPAT.current.guidance,
}

/** The compatibility table, derived from the shared matrix and ordered from
 * oldest to newest so `harnessCompatEntryFor()` can return the first matching
 * range. The oldest entry is the catch-all floor; each matrix row contributes
 * a range that ends at the NEXT row's lower bound (the last row is the current
 * supported line ends at current.dshBefore).
 *
 * Two boundaries are worth keeping in mind: cross-core prereleases do not
 * satisfy an older TUI package's semver peer range, and the official
 * dsh-v0.1.5-alpha.1/.2 tags predate the setup contract required by the next
 * supported TUI line, so they carry no fallback. */
export const HARNESS_COMPAT: readonly HarnessCompatEntry[] = [
  { ...CURRENT_DSH_REQUIREMENT, max: COMPAT.floor.below },
  ...COMPAT.matrix.slice(0, -1).map((row, index) => ({
    ...CURRENT_DSH_REQUIREMENT,
    min: row.dshFrom,
    max: COMPAT.matrix[index + 1].dshFrom,
    ...(row.tui === undefined ? {} : { fallbackTui: row.tui }),
  })),
  { ...CURRENT_DSH_REQUIREMENT, min: COMPAT.current.dshBefore },
]

/** The compat entry covering the installed dsh version, or undefined when
 * the harness is supported. */
export function harnessCompatEntryFor(installed: string): HarnessCompatEntry | undefined {
  return HARNESS_COMPAT.find(entry =>
    (entry.min === undefined || versionAtLeast(installed, entry.min))
    && (entry.max === undefined || !versionAtLeast(installed, entry.max)))
}

/** The bundle's own version label for the gate message, read from
 * package.json at runtime (never hardcoded). Falls back to the release
 * line that first imposed the requirement when unreadable. */
export function bundleVersionLabel(since: string): string {
  const version = ownPackageVersion()
  return version === undefined ? `>= ${since}` : `v${version}`
}

/** The installed bundle version, read from the package manifest at runtime. */
function ownPackageVersion(): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { readonly version?: unknown }
    return typeof pkg.version === 'string' && pkg.version !== '' ? pkg.version : undefined
  } catch {
    return undefined
  }
}

/** The official Profile identity composed by the DSH Profile Loader for this
 * process. Startup messages must name the Profile the user actually launched;
 * the fixed `pi-tui` help examples are not a runtime identity. */
function runningProfileName(ctx: Context): string {
  const name = (ctx.get('profileContext') as { readonly name?: unknown } | undefined)?.name
  if (typeof name !== 'string' || name === '') {
    throw new Error('dsh-pi-tui startup: ctx.profileContext.name is required')
  }
  return name
}

/** POSIX-safe single-argument quoting for a copy-paste recovery command. This
 * module is a zero-dependency island, so the one small formatter stays here. */
function shellQuoteProfile(profile: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/u.test(profile)) return profile
  return `'${profile.replace(/'/gu, `'\\''`)}'`
}

/** The same profile literal for the TARGET shell: PowerShell doubles an
 *  embedded single quote instead of the POSIX close-reopen sequence. */
function shellQuoteProfileFor(profile: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return shellQuoteProfile(profile)
  if (/^[A-Za-z0-9_@%+=:,./-]+$/u.test(profile)) return profile
  // A PowerShell single-quoted literal: every recognized single-quote class
  // (ASCII and U+2018/2019/201A/201B) is doubled. `$`, backtick and the
  // smart-double-quote classes are literal inside it.
  return `'${profile.replace(/['\u2018\u2019\u201a\u201b]/gu, character => character + character)}'`
}

/** The actionable compatibility notice printed when the installed harness
 * falls in an incompatible range. `entry` MUST be the entry
 * {@link harnessCompatEntryFor} matched for `installed`. The notice is
 * advisory: DSH Loader mounts profile entries concurrently, so this row cannot
 * guarantee that its output precedes another row's import failure. */
export function incompatibleHarnessMessage(installed: string, entry: HarnessCompatEntry, profile: string): string {
  const recovery: string[] = []
  if (entry.upgradeDsh !== undefined) {
    recovery.push(
      entry.max === undefined ? 'Install the recommended DeepSeek Harness version:' : 'Upgrade DeepSeek Harness:',
      `  ${entry.upgradeCommand ?? `npm install -g @deepseek-ai/dsh@${entry.upgradeDsh}`}`,
    )
  }
  if (entry.fallbackTui !== undefined) {
    recovery.push(
      'Or keep your current Harness and use the compatible TUI line:',
      `  dsh plugin --profile ${shellQuoteProfile(profile)} -- add @xmoon76/dsh-pi-tui@${entry.fallbackTui}`,
    )
  }
  if (entry.guidance !== undefined) recovery.push(entry.guidance)
  return [
    `dsh-pi-tui ${bundleVersionLabel(entry.since)} requires ${entry.requires},`,
    `but this installation is running dsh ${installed}.`,
    '',
    ...(recovery.length === 0 ? [] : ['Choose one:', '', ...recovery]),
    `Then re-run: dsh --profile ${shellQuoteProfile(profile)}`,
  ].join('\n')
}

/** Service provided by this plugin and injected by the TUI runner row. */
export const TUI_STARTUP_SERVICE = 'tuiStartup'

/**
 * The ONE immutable Session-launch intent `--session <id-or-query>` /
 * `-c, --continue` parsed. It is resolved against the official Host Session
 * roster by the runner; it never replaces the exact `sessionId` identity field
 * used by the internal split-Client channel.
 */
export type CliSessionLaunchIntent =
  /** Bare `--session`, an explicitly empty value, or a whitespace-only query:
   *  open the Session Browser on Browse All. */
  | { readonly kind: 'browse'; readonly query: string }
  /** Any other non-blank value: resolve it as a full/listed id or a unique
   *  short prefix, otherwise seed the same Browser search with it. */
  | { readonly kind: 'lookup'; readonly query: string }
  /** `-c, --continue`: continue the newest readable main Session in the
   *  CONFIRMED Host Workspace. */
  | { readonly kind: 'continue' }

/** What the runner row reads from {@link TUI_STARTUP_SERVICE}. */
export interface TuiStartupValues {
  /** The EXACT Session identity of the internal split-Client channel. The
   *  public `--session` grammar never fills this field: production CLI
   *  launches carry {@link sessionLaunch} instead. */
  sessionId?: string
  /** `--preset`, the agent preset a fresh session starts on. */
  presetId?: string
  /** The public CLI Session launch intent, absent on a plain cold start. It is
   *  mutually exclusive with the exact fields above. */
  sessionLaunch?: CliSessionLaunchIntent
  /** The narrow handoff mode for a real Client reexec child restoring the
   *  confirmed exact Session: same-Host claim transfer or replacement-Host
   *  ordinary fresh open. */
  handoffRestore?: 'same-host-transfer' | 'host-replacement'
}

/**
 * Service provided for the local daemon interactive TUI and management CLI.
 * The daemon-launcher row injects it, spawns the foreground Client OS process
 * (or runs the requested headless management verb), and waits for its exit.
 */
export const TUI_DAEMON_STARTUP_SERVICE = 'tuiDaemonStartup'

/** Legacy backend selector environment variable: only `"daemon"` is still
 *  accepted for legacy resume-command compatibility; `"direct"` and any other
 *  value fail closed before starting a Host or Client. */
const BACKEND_ENV = 'DSH_PI_TUI_BACKEND'

/** The public daemon management verbs (M6-2C). */
type DaemonOperationVerb = 'status' | 'start' | 'stop' | 'restart' | 'logs' | 'install' | 'uninstall' | 'enable' | 'disable'
export type DaemonControlVerb = DaemonOperationVerb | 'port'

/** One immutable daemon management intent parsed by the nested CLI grammar. */
interface DaemonOperationControlIntent {
  readonly verb: DaemonOperationVerb
  /** `logs` only: a validated integer in 1..1000. */
  readonly lines?: number
  /**
   * `install` only: opt a FRESH platform-specific login-startup definition in.
   * macOS launchd starts the Host at login and restarts it after a failure;
   * Windows registers one login-only Scheduled Task. It is a single
   * installation intent, never a start request or a persisted preference, and
   * it never changes an existing user definition.
   */
  readonly autostart?: boolean
}

/** The next-cold-start port policy intent; `port` absent is a read-only query. */
export interface DaemonPortControlIntent {
  readonly verb: 'port'
  readonly port?: 'auto' | number
}

/** One immutable daemon control intent parsed by the nested CLI grammar. */
export type DaemonControlIntent = DaemonOperationControlIntent | DaemonPortControlIntent

/** The client-launch arm of {@link TuiDaemonStartupValues}. */
export interface TuiDaemonClientStartup {
  readonly kind: 'client'
  /** The public CLI Session launch intent, resolved Client-locally against the
   *  official Host roster (never an exact-id field). */
  readonly sessionLaunch?: CliSessionLaunchIntent
  /** `--preset`, the agent preset a fresh session starts on. */
  readonly presetId?: string
  /**
   * Mark the daemon Coordinator (the launcher row) as mounted. The readiness
   * handshake the daemon branch registers exits nonzero when readiness commits
   * without it — i.e. the launcher row is missing, failed or pending on
   * `tuiDaemonStartup`. Optional so structural test providers may omit it.
   */
  markCoordinatorMounted?(): void
}

/** The management arm: no TUI, no Client, exactly one operation. */
export interface TuiDaemonControlStartup {
  readonly kind: 'control'
  readonly control: DaemonControlIntent
  /** Same one-shot cold-ready handshake as the client arm. */
  markCoordinatorMounted?(): void
}

/** The public headless Web CLI verbs (M6 Web CLI). */
export type WebControlVerb = 'status' | 'enable' | 'disable' | 'url' | 'open'

/** One immutable headless Web control intent parsed by the nested CLI grammar. */
export interface WebControlIntent {
  readonly verb: WebControlVerb
}

/** The headless Web CLI arm: no TUI, no Client, no Host start. */
export interface TuiWebControlStartup {
  readonly kind: 'web-control'
  readonly control: WebControlIntent
  /** Same one-shot cold-ready handshake as the client arm. */
  markCoordinatorMounted?(): void
}

/** The public headless ACP control CLI verbs (PR-C ACP headless CLI). */
export type AcpControlVerb = 'status' | 'enable' | 'disable'

/** One immutable headless ACP control intent parsed by the nested CLI grammar. */
export interface AcpControlIntent {
  readonly verb: AcpControlVerb
}

/** The headless ACP control CLI arm: no TUI, no Client, no Host start. */
export interface TuiAcpControlStartup {
  readonly kind: 'acp-control'
  readonly control: AcpControlIntent
  /** Same one-shot cold-ready handshake as the client arm. */
  markCoordinatorMounted?(): void
}

/** The trusted-profile ACP stdio arm: one internal stdio Adapter child, no TUI. */
export interface TuiAcpStdioStartup {
  readonly kind: 'acp-stdio'
  /** Same one-shot cold-ready handshake as the client arm. */
  markCoordinatorMounted?(): void
}

/** The remote TUI Client arm: no local Host discovery or local persistence. */
export interface TuiRemoteClientStartup {
  readonly kind: 'remote-client'
  /** Canonical trailing-slash remote Host base URL. */
  readonly baseUrl: string
  /** Force the interactive credential exchange even when a cached cookie exists. */
  readonly relogin?: true
  /** The public CLI Session launch intent resolved against the remote Host. */
  readonly sessionLaunch?: CliSessionLaunchIntent
  /** `--preset`, the agent preset a fresh remote session starts on. */
  readonly presetId?: string
  /** Same one-shot cold-ready handshake as the client arm. */
  markCoordinatorMounted?(): void
}

/** The headless remote logout arm: removes one cached credential, starts no Host. */
export interface TuiRemoteLogoutStartup {
  readonly kind: 'remote-logout'
  /** Canonical trailing-slash remote Host base URL. */
  readonly baseUrl: string
  /** Same one-shot cold-ready handshake as the client arm. */
  markCoordinatorMounted?(): void
}

/** The headless remote Host CLI verbs (PR-3B). */
export type RemoteControlVerb = 'status' | 'link'

/** One immutable headless remote control intent parsed by the nested CLI grammar. */
export interface RemoteControlIntent {
  readonly verb: RemoteControlVerb
}

/** The headless remote Host CLI arm: no TUI, no Client, no Host start. */
export interface TuiRemoteControlStartup {
  readonly kind: 'remote-control'
  readonly control: RemoteControlIntent
  /** Same one-shot cold-ready handshake as the client arm. */
  markCoordinatorMounted?(): void
}

/** What the daemon-launcher row reads from {@link TUI_DAEMON_STARTUP_SERVICE}. */
export type TuiDaemonStartupValues =
  | TuiDaemonClientStartup
  | TuiDaemonControlStartup
  | TuiWebControlStartup
  | TuiAcpControlStartup
  | TuiAcpStdioStartup
  | TuiRemoteClientStartup
  | TuiRemoteLogoutStartup
  | TuiRemoteControlStartup

/** A fail-closed startup decision error: a stable code plus an actionable line.
 *  It is delivered on stderr and exits nonzero before any startup side effect. */
interface StartupDecisionError {
  readonly kind: 'error'
  readonly code: string
  readonly message: string
}

/** Resolve the daemon platform/tty prerequisite, or undefined when satisfiable.
 *  Daemon is a local Linux/macOS/Windows foreground process that owns a real
 *  interactive TTY; any other OS or a non-interactive launch must fail closed
 *  with a reason. The Host process itself is not launched here; the supported
 *  Windows filesystem/account domain is enforced by the existing scope. */
function daemonPrerequisiteError(): StartupDecisionError | undefined {
  if (process.platform !== 'linux' && process.platform !== 'darwin' && process.platform !== 'win32') {
    return {
      kind: 'error',
      code: 'unsupported-platform',
      message: `dsh-pi-tui is only supported on Linux, macOS and Windows (this is ${process.platform})`,
    }
  }
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    return {
      kind: 'error',
      code: 'no-interactive-tty',
      message: 'dsh-pi-tui requires an interactive terminal: both stdin and stdout must be a TTY (input and output terminal capabilities are checked separately)',
    }
  }
  return undefined
}

/**
 * Validate the interactive launch prerequisites and the retired
 * `DSH_PI_TUI_BACKEND` environment variable.
 *
 * - unset or `"daemon"`: proceed on the sole Daemon path (after platform/TTY checks).
 * - `"direct"`: fail closed — Direct has been retired.
 * - empty or any other value: fail closed — remove the obsolete env var.
 */
function resolveDaemonStartupDecision(): { kind: 'ok' } | StartupDecisionError {
  const envRaw = process.env[BACKEND_ENV]
  if (envRaw !== undefined) {
    if (envRaw === 'direct') {
      return {
        kind: 'error',
        code: 'retired-backend',
        message: `${BACKEND_ENV}=direct is no longer supported because the Direct backend has been retired; unset ${BACKEND_ENV} to run dsh-pi-tui`,
      }
    }
    if (envRaw !== 'daemon') {
      return {
        kind: 'error',
        code: 'invalid-backend',
        message: `${BACKEND_ENV} is deprecated and only accepts "daemon" for legacy compatibility (got ${JSON.stringify(envRaw)}); unset ${BACKEND_ENV}`,
      }
    }
  }
  const error = daemonPrerequisiteError()
  if (error !== undefined) return error
  return { kind: 'ok' }
}

/** The actionable error for a committed daemon startup whose Coordinator never
 *  mounted. The launcher row is missing, failed or still pending on
 *  `tuiDaemonStartup`; DSH treats that as an optional plugin failure, so the
 *  explicitly requested launch owns the verdict. */
function coordinatorNotMountedMessage(profile: string, managedFast: boolean): string {
  const lines = [
    `dsh-pi-tui ${bundleVersionLabel(CURRENT_DSH_REQUIREMENT.since)} could not start because the daemon launcher row did not mount.`,
    'The pi-tui-daemon-launcher row failed to import/apply or stayed pending on tuiDaemonStartup (see the loader warnings above); DSH app-boot treats that as an optional plugin failure.',
    `This installation cannot start the terminal UI; reinstall the profile or fix its composition, then re-run: dsh --profile ${shellQuoteProfileFor(profile, process.platform)}`,
  ]
  if (managedFast) {
    lines.push('If this launch used fast startup, retry with: dsh-pi-ctl --no-fast (keeping your original arguments).')
  }
  return lines.join('\n')
}

/**
 * Inline read-only check for the managed fast-startup overlay. It stays inside
 * the zero-dependency startup island and runs only on the missing-launcher
 * diagnostic path, never on a normal startup.
 */
function hasVerifiedManagedFastOverlay(ctx: Context): boolean {
  try {
    const profileContext = ctx.get('profileContext') as { readonly overlayPaths?: unknown } | undefined
    const overlayPaths = profileContext?.overlayPaths
    if (!Array.isArray(overlayPaths) || overlayPaths.length === 0) return false
    const filePath = overlayPaths[0]
    if (typeof filePath !== 'string') return false
    if (!isAbsolute(filePath) || /[\u0000-\u001F\u007F-\u009F]/u.test(filePath)) return false
    const v1Dir = dirname(filePath)
    const overlaysDir = dirname(v1Dir)
    const ctlDir = dirname(overlaysDir)
    if (basename(v1Dir) !== 'v1' || basename(overlaysDir) !== 'startup-overlays' || basename(ctlDir) !== 'dsh-pi-ctl') {
      return false
    }
    const versionSegment = '[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?'
    const match = new RegExp(`^v1-dsh-(${versionSegment})-pitui-(${versionSegment})-([0-9a-f]{64})\\.json$`, 'u')
      .exec(basename(filePath))
    if (match === null) return false
    const dshVersion = match[1]
    const pituiVersion = match[2]
    const expectedSha = match[3]
    if (dshVersion === undefined || pituiVersion === undefined || expectedSha === undefined) return false
    if (dshVersion.length > 64 || pituiVersion.length > 64) return false
    if (installedDshVersion() !== dshVersion || ownPackageVersion() !== pituiVersion) return false
    const fileStat = lstatSync(filePath)
    const v1DirStat = lstatSync(v1Dir)
    const overlaysDirStat = lstatSync(overlaysDir)
    const ctlDirStat = lstatSync(ctlDir)
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) return false
    if (!v1DirStat.isDirectory() || v1DirStat.isSymbolicLink()) return false
    if (!overlaysDirStat.isDirectory() || overlaysDirStat.isSymbolicLink()) return false
    if (!ctlDirStat.isDirectory() || ctlDirStat.isSymbolicLink()) return false
    if (realpathSync(filePath) !== filePath) return false
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    const privateStat = (stat: { readonly uid: number; readonly mode: number }): boolean => {
      if (process.platform === 'win32' || uid === undefined) return true
      return stat.uid === uid && (stat.mode & 0o077) === 0
    }
    if (!privateStat(fileStat) || !privateStat(v1DirStat)
      || !privateStat(overlaysDirStat) || !privateStat(ctlDirStat)) {
      return false
    }
    if (fileStat.size <= 0 || fileStat.size > 512 * 1024) return false
    let fd: number | undefined
    let rawBytes: Buffer
    try {
      fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const opened = fstatSync(fd)
      if (!opened.isFile() || !privateStat(opened) || opened.size > 512 * 1024) return false
      rawBytes = readFileSync(fd)
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
    if (rawBytes.length > 512 * 1024) return false
    const digest = createHash('sha256').update(rawBytes).digest('hex')
    if (digest !== expectedSha) return false
    const rawText = rawBytes.toString('utf8')
    const parsed: unknown = JSON.parse(rawText)
    if (!Array.isArray(parsed) || parsed.length === 0) return false
    const normalized: Array<{ id: string; name: string; disabled: true }> = []
    let previousId: string | undefined
    for (const item of parsed) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return false
      const record = item as Record<string, unknown>
      if (Object.keys(record).length !== 3
        || !Object.hasOwn(record, 'id') || !Object.hasOwn(record, 'name') || !Object.hasOwn(record, 'disabled')) {
        return false
      }
      const { id, name, disabled } = record
      if (typeof id !== 'string' || id === '' || typeof name !== 'string' || name === '') return false
      if (disabled !== true) return false
      if (previousId !== undefined && !(previousId < id)) return false
      previousId = id
      normalized.push({ id, name, disabled: true })
    }
    return rawText === `${JSON.stringify(normalized)}\n`
  } catch {
    return false
  }
}

/** Force every Commander usage rejection below `command` onto the fixed
 *  `CLI_USAGE` exit code (2) without changing its printed text. `parseCmdline`
 *  maps a thrown `CommanderError` to `ctx.appExit(error.exitCode)`. */
function withUsageExitCode(command: Command): Command {
  const original = command.error.bind(command)
  command.error = ((message: string, options?: { readonly exitCode?: number; readonly code?: string }) =>
    original(message, { ...options, exitCode: 2 })) as Command['error']
  return command
}

/** Reject the public Session launch flags on a management invocation.
 *  Commander parses root options before the subcommand, so a flag placed before
 *  the verb reaches this action instead of being an unknown subcommand option. */
function rejectSessionFlags(program: Command, command: Command, family: 'daemon' | 'web' | 'acp'): void {
  const options = program.opts<{ session?: string | boolean; continue?: boolean; preset?: string; relogin?: boolean }>()
  if (options.continue === true || options.session !== undefined || options.preset !== undefined || options.relogin === true) {
    command.error(`error: --session, --continue, --preset and --relogin are only valid for a normal TUI or remote launch, not with ${family} commands`)
  }
}

/** Reject the Session launch flags on a headless remote management verb. */
function rejectRemoteManagementFlags(program: Command, remote: Command, command: Command, verb: string): void {
  const rootOptions = program.opts<{ session?: string | boolean; continue?: boolean; preset?: string; relogin?: boolean }>()
  const parentOptions = remote.opts<{ session?: string | boolean; continue?: boolean; preset?: string; relogin?: boolean }>()
  const ownOptions = command.optsWithGlobals<{
    session?: string | boolean
    continue?: boolean
    preset?: string
    relogin?: boolean
  }>()
  if (rootOptions.continue === true || parentOptions.continue === true || ownOptions.continue === true
    || rootOptions.session !== undefined || parentOptions.session !== undefined || ownOptions.session !== undefined
    || rootOptions.preset !== undefined || parentOptions.preset !== undefined || ownOptions.preset !== undefined
    || rootOptions.relogin === true || parentOptions.relogin === true || ownOptions.relogin === true) {
    command.error(`error: --session, --continue, --preset and --relogin are not valid with remote ${verb}`)
  }
}

/** Inline remote URL validation for the zero-dependency startup island. */
function canonicalRemoteHostUrl(value: string): string | undefined {
  if (/[\u0000-\u0020\u007f]/u.test(value)) return undefined
  if (!/^https?:\/\//iu.test(value)) return undefined
  if (value.includes('?') || value.includes('#') || value.includes('@')) return undefined
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.hostname === '') return undefined
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

function remoteSessionLaunch(options: {
  readonly session?: string | boolean
  readonly continue?: boolean
}): CliSessionLaunchIntent | undefined {
  if (options.continue === true) return { kind: 'continue' }
  if (options.session === undefined) return undefined
  return typeof options.session === 'string' && options.session.trim() !== ''
    ? { kind: 'lookup', query: options.session.trim() }
    : { kind: 'browse', query: '' }
}

/** This app's command: its flags, its description, and its help text. */
function tuiCommand(ctx: Context): Command {
  const program = new Command()
    .name('dsh --profile pi-tui')
    .description('Run the DeepSeek Harness terminal UI.')
    .helpOption('-h, --help', 'show this help')
    .option('--session [id-or-query]', 'open the session browser; a full session id or a listed unique prefix resumes it')
    .option('-c, --continue', 'continue the most recent session in the confirmed workspace')
    .option('--preset <id>', 'agent preset for a fresh session (falls back to $DSH_PI_TUI_PRESET, then the saved default)')
    .addOption(new Option('--relogin', 'with remote: ignore the cached credential and sign in again').hideHelp())

  // The daemon management grammar is nested under the ONE existing command; it
  // never changes backend selection and never opens the TUI/Client.
  const daemon = withUsageExitCode(program.command('daemon').description('Manage the local daemon Host for this profile.'))
  daemon.action(() => {
    daemon.error('error: a daemon command is required (status, start, stop, restart, logs, port, install, uninstall, enable or disable)')
  })
  const addControlVerb = (
    name: DaemonOperationVerb,
    description: string,
    configure?: (command: Command) => void,
  ): Command => {
    const command = withUsageExitCode(daemon.command(name).description(description))
    configure?.(command)
    command.action((options: { readonly lines?: string; readonly autostart?: boolean } = {}) => {
      rejectSessionFlags(program, command, 'daemon')
      // A Host-only process must never acquire the public management route: it
      // already owns the Host business and would recurse into a second
      // supervisor. Reject before publishing any service.
      if (isHostOnlyRole()) command.error('error: daemon management commands are not available in a Host-only process')
      let lines: number | undefined
      if (options.lines !== undefined) {
        if (!/^[0-9]+$/u.test(options.lines)) command.error('error: --lines must be an integer between 1 and 1000')
        const parsed = Number(options.lines)
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1000) {
          command.error('error: --lines must be an integer between 1 and 1000')
        }
        lines = parsed
      }
      publishDaemonControl(ctx, {
        verb: name,
        ...(lines === undefined ? {} : { lines }),
        ...(options.autostart === true ? { autostart: true } : {}),
      })
    })
    return command
  }
  addControlVerb('status', 'show the manager, unit, Host readiness and compatibility of this profile')
  addControlVerb('start', 'start the profile Host and wait until it is authenticated')
  addControlVerb('stop', 'stop this profile Host through its verified supervision owner')
  addControlVerb('restart', 'stop the profile Host, confirm its exit, then start a new instance')
  addControlVerb('logs', 'show available source-labelled Host logs without requiring a running Host', command => {
    command.option('--lines <count>', 'number of log lines per source (1-1000, default 100)')
  })
  addControlVerb('install', 'install this profile service definition (systemd unit, launchd plist or Windows login task) without starting it', command => {
    command.option('--autostart', 'start the profile Host at login (Linux: install + enable; macOS fresh installs: login + crash recovery; Windows fresh installs: login-only)')
  })
  addControlVerb('uninstall', 'remove only this profile managed service definition or Windows login task')
  addControlVerb('enable', 'enable this profile systemd unit at login (Linux only); does not start or stop the Host')
  addControlVerb('disable', 'disable this profile systemd unit at login (Linux only); does not start or stop the Host')
  const port = withUsageExitCode(
    daemon.command('port')
      .description('show or save the next-cold-start Host HTTP port policy')
      .argument('[value]', 'auto, 0 (OS-assigned), or an integer from 1 to 65535'),
  )
  port.action((value?: string) => {
    rejectSessionFlags(program, port, 'daemon')
    if (isHostOnlyRole()) port.error('error: daemon management commands are not available in a Host-only process')
    if (value === undefined) {
      publishDaemonControl(ctx, { verb: 'port' })
      return
    }
    let policy: 'auto' | number
    if (value === 'auto') {
      policy = 'auto'
    } else if (/^[0-9]+$/u.test(value)) {
      const parsed = Number(value)
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
        port.error('error: port must be "auto" or an integer from 0 to 65535')
        return
      }
      policy = parsed
    } else {
      port.error('error: port must be "auto" or an integer from 0 to 65535')
      return
    }
    publishDaemonControl(ctx, { verb: 'port', port: policy })
  })
  daemon.addHelpText('after', `
Examples:
  Common:
    dsh --profile pi-tui daemon status
    dsh --profile pi-tui daemon start
    dsh --profile pi-tui daemon stop
    dsh --profile pi-tui daemon restart
    dsh --profile pi-tui daemon logs --lines 200
    dsh --profile pi-tui daemon port
    dsh --profile pi-tui daemon port 8080
    dsh --profile pi-tui daemon port auto
    dsh --profile pi-tui daemon uninstall

  Linux (systemd user service):
    dsh --profile pi-tui daemon install
    dsh --profile pi-tui daemon install --autostart
    dsh --profile pi-tui daemon enable
    dsh --profile pi-tui daemon disable

  macOS (launchd LaunchAgent):
    dsh --profile pi-tui daemon install
    dsh --profile pi-tui daemon install --autostart

  Windows (Task Scheduler login-only):
    dsh --profile pi-tui daemon install --autostart
`)

  // The headless Web CLI is nested under the same ONE command. It never selects
  // the Direct/daemon backend and never opens a TUI/Client/Host: each verb
  // publishes one immutable web-control intent for the manager row.
  const web = withUsageExitCode(program.command('web').description('Inspect or control the running Host\'s official Web frontend.'))
  web.action(() => {
    web.error('error: a web command is required (status, enable, disable, url or open)')
  })
  const addWebVerb = (name: WebControlVerb, description: string): Command => {
    const command = withUsageExitCode(web.command(name).description(description))
    command.action(() => {
      rejectSessionFlags(program, command, 'web')
      // A Host-only process already owns the Host business and must never
      // acquire the public management route.
      if (isHostOnlyRole()) command.error('error: web commands are not available in a Host-only process')
      publishDaemonService(ctx, { kind: 'web-control', control: { verb: name } })
    })
    return command
  }
  addWebVerb('status', 'show the running Host\'s Web frontend state')
  addWebVerb('enable', 'enable the running Host\'s Web frontend')
  addWebVerb('disable', 'disable the running Host\'s Web frontend')
  addWebVerb('url', 'print the authenticated Web URL of the running Host')
  addWebVerb('open', 'request the local browser opener for the authenticated Web URL')
  web.addHelpText('after', `
Examples:
  dsh --profile pi-tui web status
  dsh --profile pi-tui web enable
  dsh --profile pi-tui web disable
  dsh --profile pi-tui web url
  dsh --profile pi-tui web open
`)

  // The trusted-profile ACP stdio bridge is nested under the same ONE command.
  // It publishes one typed intent for the existing launcher row; it never
  // selects the Direct/daemon backend and never opens a TUI/Client/Host.
  const acp = withUsageExitCode(program.command('acp').description('Run the local ACP front door.'))
  acp.action(() => {
    acp.error('error: an acp command is required (stdio, status, enable or disable)')
  })
  const acpStdio = withUsageExitCode(acp.command('stdio').description('bridge ACP v1 bytes over stdio to the running Host listener'))
  acpStdio.action(() => {
    rejectSessionFlags(program, acpStdio, 'acp')
    // A Host-only process already owns the Host business and must never acquire
    // the public ACP stdio route.
    if (isHostOnlyRole()) acpStdio.error('error: acp commands are not available in a Host-only process')
    publishDaemonService(ctx, { kind: 'acp-stdio' })
  })
  // The headless ACP management verbs sit beside the byte bridge. Each verb
  // publishes one immutable acp-control intent for the manager row; none of
  // them selects a backend, opens a TUI/Client or starts a Host.
  const addAcpControlVerb = (name: AcpControlVerb, description: string): Command => {
    const command = withUsageExitCode(acp.command(name).description(description))
    command.action(() => {
      rejectSessionFlags(program, command, 'acp')
      if (isHostOnlyRole()) command.error('error: acp commands are not available in a Host-only process')
      publishDaemonService(ctx, { kind: 'acp-control', control: { verb: name } })
    })
    return command
  }
  addAcpControlVerb('status', 'show the running Host\'s local ACP listener state')
  addAcpControlVerb('enable', 'enable the running Host\'s local ACP listener')
  addAcpControlVerb('disable', 'disable the running Host\'s local ACP listener')
  acp.addHelpText('after', `
Examples:
  dsh --profile pi-tui acp stdio
  dsh --profile pi-tui acp status
  dsh --profile pi-tui acp enable
  dsh --profile pi-tui acp disable
`)

  // The remote TUI Client CLI: connect to another machine's Host over HTTP(S),
  // or remove one cached credential. It never accepts credentials in argv.
  const remote = withUsageExitCode(
    program.command('remote')
      .description('Connect to a remote Host TUI, or manage cached remote credentials.')
      .enablePositionalOptions()
      .argument('[host-url]', 'remote Host base URL (http:// or https://, without query, fragment or credentials)')
      .option('--relogin', 'ignore the cached credential and sign in interactively again')
      .option('--session [id-or-query]', 'open the session browser; a full session id or a listed unique prefix resumes it')
      .option('--preset <id>', 'agent preset for a fresh session')
      .option('-c, --continue', 'not supported in remote mode (no local workspace mapping)'),
  )
  const remoteUsage = 'Usage: dsh --profile pi-tui remote <host-url> [--relogin] [--session [id-or-query]] [--preset <id>]\n'
    + '       dsh --profile pi-tui remote logout <host-url>\n'
    + '       dsh --profile pi-tui remote status\n'
    + '       dsh --profile pi-tui remote link\n'
    + 'Subcommands: logout, status, link'
  remote.action((hostUrl?: string) => {
    const options = remote.optsWithGlobals<{
      session?: string | boolean
      continue?: boolean
      preset?: string
      relogin?: boolean
    }>()
    if (options.continue === true) {
      remote.error('error: -c/--continue is not supported with remote mode: remote TUI clients have no local workspace mapping')
      return
    }
    if (hostUrl === undefined || hostUrl === '') {
      remote.error(`error: a remote command or <host-url> is required\n${remoteUsage}`)
      return
    }
    if (!/^https?:\/\//iu.test(hostUrl)) {
      remote.error(`error: unknown remote subcommand or invalid <host-url>; expected an http(s) URL or "logout"\n${remoteUsage}`)
      return
    }
    const baseUrl = canonicalRemoteHostUrl(hostUrl)
    if (baseUrl === undefined) {
      remote.error('error: <host-url> must be an http(s) URL without query, fragment or credentials; never pass a login token on the command line')
      return
    }
    if (isHostOnlyRole()) {
      remote.error('error: remote commands are not available in a Host-only process')
      return
    }
    const decision = resolveDaemonStartupDecision()
    if (decision.kind === 'error') {
      process.stderr.write(`\ndsh-pi-tui: cannot start (${decision.code}): ${decision.message}\n\n`)
      ctx.get('appExit')?.(1)
      return
    }
    const sessionLaunch = remoteSessionLaunch(options)
    publishDaemonService(ctx, {
      kind: 'remote-client',
      baseUrl,
      ...(options.relogin === true ? { relogin: true as const } : {}),
      ...(sessionLaunch === undefined ? {} : { sessionLaunch }),
      ...(typeof options.preset === 'string' ? { presetId: options.preset } : {}),
    })
  })
  const remoteLogout = withUsageExitCode(
    remote.command('logout')
      .description('remove one cached remote credential from this machine without contacting the Host.')
      .argument('<host-url>', 'remote Host base URL whose cached credential should be removed'),
  )
  remoteLogout.action((hostUrl: string, _options: unknown, command: Command) => {
    rejectRemoteManagementFlags(program, remote, command, 'logout')
    const baseUrl = canonicalRemoteHostUrl(hostUrl)
    if (baseUrl === undefined) {
      remoteLogout.error('error: <host-url> must be an http(s) URL without query, fragment or credentials; never pass a login token on the command line')
      return
    }
    if (isHostOnlyRole()) {
      remoteLogout.error('error: remote commands are not available in a Host-only process')
      return
    }
    publishDaemonService(ctx, { kind: 'remote-logout', baseUrl })
  })
  // The headless remote Host CLI: one short-lived management call against the
  // already-running Host. Like the other headless verbs it skips the
  // interactive TTY prerequisite, never starts a Host and reports fixed exit
  // classes for a missing/dead/unverifiable Host.
  const addRemoteControlVerb = (name: RemoteControlVerb, description: string): Command => {
    const command = withUsageExitCode(remote.command(name).description(description))
    command.action((_options: unknown, command: Command) => {
      rejectRemoteManagementFlags(program, remote, command, name)
      if (isHostOnlyRole()) command.error('error: remote commands are not available in a Host-only process')
      publishDaemonService(ctx, { kind: 'remote-control', control: { verb: name } })
    })
    return command
  }
  addRemoteControlVerb('status', 'show the running Host\'s remote access diagnostics (no token)')
  addRemoteControlVerb('link', 'print the authenticated remote login URL of the running Host')
  remote.addHelpText('after', `
Examples:
  dsh --profile pi-tui remote http://192.168.1.20:3081
  dsh --profile pi-tui remote https://proxy.example/ui/ --session mysql
  dsh --profile pi-tui remote logout http://192.168.1.20:3081
  dsh --profile pi-tui remote status
  dsh --profile pi-tui remote link
`)

  program.addHelpText('after', `
Examples:
  dsh --profile pi-tui                       start the terminal UI
  dsh --profile pi-tui --session             browse all sessions
  dsh --profile pi-tui --session mysql       search sessions for "mysql"
  dsh --profile pi-tui --session <id>        resume a listed or full session id
  dsh --profile pi-tui --continue            continue the last session in this workspace
  dsh --profile pi-tui --session <id> --preset minimal
  dsh --profile pi-tui daemon status         inspect the local daemon Host
  dsh --profile pi-tui web status            inspect the Host's Web frontend
  dsh --profile pi-tui web url               print the authenticated Web URL
  dsh --profile pi-tui acp stdio             bridge an external ACP v1 client to the local Host
  dsh --profile pi-tui acp status            inspect the Host's local ACP listener
  dsh --profile pi-tui remote <host-url>     connect to another machine's Host
  dsh --profile pi-tui remote status         inspect the running Host's remote access
  dsh --profile pi-tui remote link           print the authenticated remote login URL
`)
  return program
}

/**
 * Parse and provide the TUI invocation as an ordinary Cordis service. The
 * command's action publishes the flags this invocation named; on `--help`
 * nothing is provided, so no TUI row mounts.
 * @param ctx - plugin context carrying the command line.
 */
export function apply(ctx: Context): void {
  // OSC 7577 capability: the inherited/`.env` value has already been captured
  // by the official launch snapshot. Remove the protocol token and BOTH
  // private supervisor handoffs from the ambient environment as the FIRST
  // synchronous step, before any parse, publish or PiTUI child spawn. This is
  // the one early withdrawal that keeps Helpers (`$EDITOR`, footer, clipboard,
  // compgen, Herdr, URL opener, ...) from inheriting the capability. The
  // snapshot is immutable and remains the daemon launcher's trusted
  // provenance source.
  delete process.env.OSC7577_TOKEN
  delete process.env.SPLIT_PROCESS_OSC7577_V1
  delete process.env.SPLIT_PROCESS_OSC7577_V2
  const program = tuiCommand(ctx)
  program.action(() => {
    // The CLI grammar is read and validated FIRST: a conflicting Session
    // launch must fail before the compatibility notice, the readiness
    // handshake, the startup service publication or any Host Session/Workspace
    // side effect.
    const options = program.opts<{ session?: string | boolean; continue?: boolean; preset?: string; relogin?: boolean }>()
    if (options.relogin === true) {
      program.error('error: --relogin is only valid with the remote command')
    }
    if (options.continue === true && options.session !== undefined) {
      program.error('error: --session and --continue are mutually exclusive')
    }
    // The public CLI never fills the exact `sessionId` identity field: a bare
    // (or explicitly blank) value browses, any non-blank value is a lookup the
    // runner resolves against the official roster, and `-c` continues. The
    // internal split-Client channel keeps publishing an exact `sessionId`
    // directly (it does not run this action).
    const sessionLaunch: CliSessionLaunchIntent | undefined = options.continue === true
      ? { kind: 'continue' }
      : options.session === undefined
        ? undefined
        : typeof options.session === 'string' && options.session.trim() !== ''
          ? { kind: 'lookup', query: options.session.trim() }
          : { kind: 'browse', query: '' }
    // The real Host-only process keeps its `tuiStartup` Host overlay admission
    // path unchanged: it never spawns a Client or enforces interactive TTY.
    if (!isHostOnlyRole()) {
      const decision = resolveDaemonStartupDecision()
      if (decision.kind === 'error') {
        process.stderr.write(`\ndsh-pi-tui: cannot start (${decision.code}): ${decision.message}\n\n`)
        ctx.get('appExit')?.(1)
        return
      }
      publishDaemonStartup(ctx, sessionLaunch, options.preset)
      return
    }
    const installed = installedDshVersion()
    if (installed !== undefined) {
      const entry = harnessCompatEntryFor(installed)
      if (entry !== undefined) {
        const message = incompatibleHarnessMessage(installed, entry, runningProfileName(ctx))
        process.stderr.write(`\n${message}\n\n`)
      }
    }
    ctx.provide(TUI_STARTUP_SERVICE, {
      ...(sessionLaunch !== undefined ? { sessionLaunch } : {}),
      ...(options.preset !== undefined ? { presetId: options.preset } : {}),
    } satisfies TuiStartupValues)
  })
  parseCmdline(ctx, program)
}

/** The actionable error for a committed management startup whose launcher row
 *  never mounted. A missing/failed supervisor row must not look like a
 *  successful management command. */
function controlNotMountedMessage(): string {
  return [
    `dsh-pi-tui ${bundleVersionLabel(CURRENT_DSH_REQUIREMENT.since)} was invoked for a daemon management command, but the daemon launcher row did not mount.`,
    'The pi-tui-daemon-launcher row failed to import/apply or stayed pending on tuiDaemonStartup (see the loader warnings above); DSH app-boot treats that as an optional plugin failure.',
    'This installation cannot run daemon management commands; reinstall the profile or fix its composition, then re-run the command.',
  ].join('\n')
}

/** The actionable error for a committed Web CLI startup whose launcher row
 *  never mounted. A missing/failed supervisor must not look like a successful
 *  web command, and the text must not claim the daemon TUI was requested. */
function webControlNotMountedMessage(profile: string): string {
  return [
    `dsh-pi-tui ${bundleVersionLabel(CURRENT_DSH_REQUIREMENT.since)} was invoked for a web CLI command, but the daemon launcher row did not mount.`,
    'The pi-tui-daemon-launcher row failed to import/apply or stayed pending on tuiDaemonStartup (see the loader warnings above); DSH app-boot treats that as an optional plugin failure.',
    `This installation cannot run the web CLI; reinstall the profile or fix its composition, then re-run: dsh --profile ${shellQuoteProfile(profile)} web status`,
  ].join('\n')
}

/** A committed ACP stdio startup whose launcher row never mounted must print
 *  one stable code instead of silently looking like a successful command. */
function acpStdioNotMountedMessage(): string {
  return 'dsh-pi-tui acp stdio: ACP_STDIO_LAUNCHER_UNAVAILABLE'
}

/** The actionable error for a committed ACP management startup whose launcher
 *  row never mounted. It must never carry the stdio bridge's code, because the
 *  requested command is not the byte relay. */
function acpControlNotMountedMessage(profile: string): string {
  return [
    `dsh-pi-tui ${bundleVersionLabel(CURRENT_DSH_REQUIREMENT.since)} was invoked for an acp CLI command, but the daemon launcher row did not mount.`,
    'The pi-tui-daemon-launcher row failed to import/apply or stayed pending on tuiDaemonStartup (see the loader warnings above); DSH app-boot treats that as an optional plugin failure.',
    `This installation cannot run the acp CLI; reinstall the profile or fix its composition, then re-run: dsh --profile ${shellQuoteProfileFor(profile, process.platform)} acp status`,
  ].join('\n')
}

/** The actionable error for a committed remote TUI Client startup whose
 *  launcher row never mounted. */
function remoteClientNotMountedMessage(profile: string): string {
  return [
    `dsh-pi-tui ${bundleVersionLabel(CURRENT_DSH_REQUIREMENT.since)} was invoked for a remote TUI client, but the daemon launcher row did not mount.`,
    'The pi-tui-daemon-launcher row failed to import/apply or stayed pending on tuiDaemonStartup (see the loader warnings above); DSH app-boot treats that as an optional plugin failure.',
    `This installation cannot start the remote TUI client; reinstall the profile or fix its composition, then re-run: dsh --profile ${shellQuoteProfileFor(profile, process.platform)} remote <host-url>`,
  ].join('\n')
}

/** The actionable error for a committed headless remote logout whose launcher
 *  row never mounted. */
function remoteLogoutNotMountedMessage(profile: string): string {
  return [
    `dsh-pi-tui ${bundleVersionLabel(CURRENT_DSH_REQUIREMENT.since)} was invoked for remote logout, but the daemon launcher row did not mount.`,
    'The pi-tui-daemon-launcher row failed to import/apply or stayed pending on tuiDaemonStartup (see the loader warnings above); DSH app-boot treats that as an optional plugin failure.',
    `This installation cannot run remote logout; reinstall the profile or fix its composition, then re-run: dsh --profile ${shellQuoteProfileFor(profile, process.platform)} remote logout <host-url>`,
  ].join('\n')
}

/** The actionable error for a committed headless remote CLI verb whose
 *  launcher row never mounted. */
function remoteControlNotMountedMessage(profile: string, verb: RemoteControlVerb): string {
  return [
    `dsh-pi-tui ${bundleVersionLabel(CURRENT_DSH_REQUIREMENT.since)} was invoked for a remote ${verb} CLI command, but the daemon launcher row did not mount.`,
    'The pi-tui-daemon-launcher row failed to import/apply or stayed pending on tuiDaemonStartup (see the loader warnings above); DSH app-boot treats that as an optional plugin failure.',
    `This installation cannot run remote ${verb}; reinstall the profile or fix its composition, then re-run: dsh --profile ${shellQuoteProfileFor(profile, process.platform)} remote ${verb}`,
  ].join('\n')
}

/**
 * Publish the daemon startup service. The daemon-launcher row injects it,
 * spawns exactly ONE foreground Client OS process and waits for its real exit.
 *
 * The daemon supervisor paints no TUI, so it installs no console interception
 * and never arms the Direct surface handshake. It owns the compatibility notice
 * and one `coordinatorMounted` cold-ready handshake: readiness that commits
 * without the launcher row having mounted (missing/failed/pending) is an error,
 * not a silent optional failure.
 */
function publishDaemonService(ctx: Context, values: TuiDaemonStartupValues): void {
  const installed = installedDshVersion()
  if (installed !== undefined) {
    const entry = harnessCompatEntryFor(installed)
    if (entry !== undefined) process.stderr.write(`\n${incompatibleHarnessMessage(installed, entry, runningProfileName(ctx))}\n\n`)
  }
  let coordinatorMounted = false
  const ready = ctx.get('appReady')
  if (ready !== undefined) {
    let registrationReturned = false
    const cancel = ready.onReady(() => {
      // A callback that ran INSIDE `onReady` means readiness was committed
      // before this row existed (an HMR re-apply); this row witnessed no
      // startup and delivers no verdict.
      if (!registrationReturned) return
      if (coordinatorMounted) return
      const message = values.kind === 'control'
        ? controlNotMountedMessage()
        : values.kind === 'web-control'
          ? webControlNotMountedMessage(runningProfileName(ctx))
          : values.kind === 'acp-control'
            ? acpControlNotMountedMessage(runningProfileName(ctx))
            : values.kind === 'acp-stdio'
              ? acpStdioNotMountedMessage()
              : values.kind === 'remote-client'
                ? remoteClientNotMountedMessage(runningProfileName(ctx))
                : values.kind === 'remote-logout'
                  ? remoteLogoutNotMountedMessage(runningProfileName(ctx))
                  : values.kind === 'remote-control'
                    ? remoteControlNotMountedMessage(runningProfileName(ctx), values.control.verb)
                    : coordinatorNotMountedMessage(runningProfileName(ctx), hasVerifiedManagedFastOverlay(ctx))
      process.stderr.write(`\n${message}\n\n`)
      ctx.get('appExit')?.(1)
    })
    registrationReturned = true
    ctx.effect(() => () => { cancel() }, 'tui-daemon-startup readiness handshake')
  }
  ctx.provide(TUI_DAEMON_STARTUP_SERVICE, {
    ...values,
    markCoordinatorMounted: () => { coordinatorMounted = true },
  } satisfies TuiDaemonStartupValues)
}

function publishDaemonStartup(
  ctx: Context,
  sessionLaunch: CliSessionLaunchIntent | undefined,
  presetId: string | undefined,
): void {
  publishDaemonService(ctx, {
    kind: 'client',
    ...(sessionLaunch !== undefined ? { sessionLaunch } : {}),
    ...(presetId !== undefined ? { presetId } : {}),
  })
}

/** Publish the ONE management intent; the launcher row runs it once after the
 *  real cold-ready commit and never opens the TUI/Client. */
function publishDaemonControl(ctx: Context, control: DaemonControlIntent): void {
  publishDaemonService(ctx, { kind: 'control', control })
}
