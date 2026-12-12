/**
 * The TUI mode's command-line provider: parses the `dsh --profile pi-tui` flag
 * family and provides the parsed values as {@link TUI_STARTUP_SERVICE}.
 * Mirrors the web bundle's startup shape: an ordinary plugin injecting
 * `cmdlineArgs`, providing a service that flag-configured rows inject.
 * @module @xmoon76/dsh-pi-tui/startup
 */

import { Command } from 'commander'
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { parseCmdline } from '@deepseek-ai/dsh-cmdline'
import z from '@deepseek-ai/schemastery'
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
 * The current line has a minimum of the published npm release
 * dsh-v0.2.1-rc.2 and a recommended upgrade target of the newer
 * dsh-v0.2.1-rc.5. The recovery guidance names the recommended published
 * upgrade target — which may be NEWER than the floor — and allows its native
 * install scripts. The already-published 0.5.0 line keeps its own
 * rc.1-era contract and remains the compatible fallback for a
 * dsh-v0.2.0-rc.1 runtime.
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
  /** The target DSH version to install when the current runtime is too old. */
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
 * supported line and produces no incompatible entry).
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
  try {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version?: string }
    return pkg.version === undefined || pkg.version === '' ? `>= ${since}` : `v${pkg.version}`
  } catch {
    return `>= ${since}`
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

/** The one re-run hint for a failed daemon launch: Windows gets the
 *  PowerShell-equivalent environment form; POSIX keeps the assignment form.
 *  `startup.ts` stays dependency-free, so this tiny hint is local rather than
 *  imported from the launcher module. */
function backendRerunHint(profile: string, backend: PublicBackend): string {
  const profileArg = shellQuoteProfileFor(profile, process.platform)
  return process.platform === 'win32'
    ? `$env:DSH_PI_TUI_BACKEND='${backend}'; dsh --profile ${profileArg}`
    : `DSH_PI_TUI_BACKEND=${backend} dsh --profile ${profileArg}`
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
      'Upgrade DeepSeek Harness:',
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
  backendSource?: 'env' | 'profile'
  /** The EXACT Session identity of the internal split-Client channel. The
   *  public `--session` grammar never fills this field: production CLI
   *  launches carry {@link sessionLaunch} instead. */
  sessionId?: string
  /** `--preset`, the agent preset a fresh session starts on. */
  presetId?: string
  /** The public CLI Session launch intent, absent on a plain cold start. It is
   *  mutually exclusive with the exact fields above. */
  sessionLaunch?: CliSessionLaunchIntent
  /** True ONLY for a real Client reexec child restoring the confirmed exact
   *  Session through the private handoff transfer. */
  handoffRestore?: true
  /**
   * Mark the TUI required surface as mounted. `src/index.ts` calls this once
   * its synchronous initialization succeeded and its async startup root is
   * established. The readiness handshake registered by this row exits nonzero
   * when the launcher commits readiness without it: 0.1.6 app-boot treats a
   * failed `tui-app` row as an OPTIONAL plugin failure, so without this the
   * explicitly requested TUI could report a successful startup that never
   * mounted. Optional so structural test providers can omit it.
   */
  markSurfaceMounted?(): void | Promise<boolean>
}

/**
 * Service provided when the invocation selects the local daemon backend
 * (M6-2A). The daemon-launcher row injects it, launches exactly one foreground
 * Client OS process, and waits for its real exit.
 */
export const TUI_DAEMON_STARTUP_SERVICE = 'tuiDaemonStartup'

/**
 * The ONE public backend selector (M6-2A). `direct` keeps the in-process TUI
 * of earlier releases; `daemon` launches one foreground Client against a local
 * Host. The value is chosen per cold launch from the environment override or
 * the persisted Profile Config — never a CLI flag and never a hot switch.
 */
export type PublicBackend = 'direct' | 'daemon'

/** The environment variable that overrides the persisted Profile backend for
 *  one cold launch. It is never written back to the Profile. */
const BACKEND_ENV = 'DSH_PI_TUI_BACKEND'

/** The public daemon management verbs (M6-2C). */
export type DaemonControlVerb = 'status' | 'start' | 'stop' | 'restart' | 'logs' | 'install' | 'uninstall' | 'enable' | 'disable'

/** One immutable daemon management intent parsed by the nested CLI grammar. */
export interface DaemonControlIntent {
  readonly verb: DaemonControlVerb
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

/** The client-launch arm of {@link TuiDaemonStartupValues}. */
export interface TuiDaemonClientStartup {
  readonly kind: 'client'
  /** The public CLI Session launch intent, resolved Client-locally against the
   *  official Host roster (never an exact-id field). */
  readonly sessionLaunch?: CliSessionLaunchIntent
  /** `--preset`, the agent preset a fresh session starts on. */
  readonly presetId?: string
  /**
   * The read-only public-backend choice for THIS launch: its value and whether
   * the environment overrode the Profile. Carried to the Client so its Settings
   * row can show the real "environment override" source WITHOUT depending on the
   * deliberately-cleared `DSH_PI_TUI_BACKEND` (and never persisted).
   */
  readonly backendSource?: { readonly value: PublicBackend; readonly source: 'env' | 'profile' }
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

/** What the daemon-launcher row reads from {@link TUI_DAEMON_STARTUP_SERVICE}. */
export type TuiDaemonStartupValues =
  | TuiDaemonClientStartup
  | TuiDaemonControlStartup
  | TuiWebControlStartup
  | TuiAcpControlStartup
  | TuiAcpStdioStartup

/**
 * The row's Profile Config: the persisted backend selector. `.volatile()`
 * projects the field into the official Settings form and keeps it live-editable
 * (M6-2A writes it through the official revision-checked settings mutation); the
 * selector reads it back via `config.backend.get()` at cold launch. The value is
 * a plain string on purpose: an out-of-band illegal value then fails closed in
 * THIS row with an explicit reason, instead of a Loader schema rejection that
 * would also block an explicit environment override.
 */
export interface Config {
  readonly backend: { readonly get: () => string }
}
function defaultBackend(): PublicBackend {
  return process.platform === 'linux' || process.platform === 'darwin' || process.platform === 'win32'
    ? 'daemon' : 'direct'
}
export const Config: z<Config> = z.object({
  backend: z.string().default(defaultBackend()).volatile(),
  onboarding: z.string().default('pending').volatile(),
}) as unknown as z<Config>

/** A fail-closed backend-decision error: a stable code plus an actionable line.
 *  It is delivered on stderr and exits nonzero before any startup side effect. */
interface BackendDecisionError {
  readonly kind: 'error'
  readonly code: string
  readonly message: string
}

/** Resolve the daemon platform/tty prerequisite, or undefined when satisfiable.
 *  Daemon is a local Linux/macOS/Windows foreground process that owns a real
 *  interactive TTY; any other OS or a non-interactive launch must fail closed
 *  with a reason. The Host process itself is not launched here; the supported
 *  Windows filesystem/account domain is enforced by the existing scope. */
function daemonPrerequisiteError(): BackendDecisionError | undefined {
  if (process.platform !== 'linux' && process.platform !== 'darwin' && process.platform !== 'win32') {
    return {
      kind: 'error',
      code: 'unsupported-platform',
      message: `the daemon backend is only supported on Linux, macOS and Windows (this is ${process.platform})`,
    }
  }
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    return {
      kind: 'error',
      code: 'no-interactive-tty',
      message: 'the daemon backend requires an interactive terminal: both stdin and stdout must be a TTY (input and output terminal capabilities are checked separately)',
    }
  }
  return undefined
}

/** Read the persisted Profile backend. An absent config (a structural test
 *  provider mounting the row without the Loader schema) resolves to the schema
 *  platform default. */
function profileBackendOf(config: Config | undefined): string {
  const ref = config?.backend
  if (ref === undefined || typeof ref.get !== 'function') return defaultBackend()
  return ref.get()
}

/**
 * The ONE frozen public-backend decision for a cold launch.
 *
 * Precedence is fixed (plan §5): `DSH_PI_TUI_BACKEND` > Profile backend >
 * platform default. An empty or unknown environment value is an illegal input, never
 * "unset" and never a Direct fallback. An illegal Profile value fails closed
 * unless an explicit valid environment value overrides it for this launch.
 */
function resolveBackendDecision(config: Config | undefined): { kind: 'ok'; backend: PublicBackend; source: 'env' | 'profile' } | BackendDecisionError {
  const envRaw = process.env[BACKEND_ENV]
  if (envRaw !== undefined) {
    if (envRaw === 'direct' || envRaw === 'daemon') {
      if (envRaw === 'daemon') {
        const error = daemonPrerequisiteError()
        if (error !== undefined) return error
      }
      return { kind: 'ok', backend: envRaw, source: 'env' }
    }
    // Empty string or any other value is an illegal input, not "unset".
    return {
      kind: 'error',
      code: 'invalid-backend',
      message: `${BACKEND_ENV} must be "direct" or "daemon" (got ${JSON.stringify(envRaw)})`,
    }
  }
  const profileRaw = profileBackendOf(config)
  if (profileRaw === 'direct' || profileRaw === 'daemon') {
    if (profileRaw === 'daemon') {
      const error = daemonPrerequisiteError()
      if (error !== undefined) return error
    }
    return { kind: 'ok', backend: profileRaw, source: 'profile' }
  }
  return {
    kind: 'error',
    code: 'invalid-backend',
    message: `the tui-startup Profile backend must be "direct" or "daemon" (got ${JSON.stringify(profileRaw)})`,
  }
}

/** The actionable error for a committed daemon startup whose Coordinator never
 *  mounted. The launcher row is missing, failed or still pending on
 *  `tuiDaemonStartup`; DSH treats that as an optional plugin failure, so the
 *  explicitly requested launch owns the verdict. */
function coordinatorNotMountedMessage(profile: string): string {
  return [
    `dsh-pi-tui ${bundleVersionLabel(CURRENT_DSH_REQUIREMENT.since)} was invoked for the daemon backend, but the daemon launcher row did not mount.`,
    'The pi-tui-daemon-launcher row failed to import/apply or stayed pending on tuiDaemonStartup (see the loader warnings above); DSH app-boot treats that as an optional plugin failure.',
    `This installation cannot start the daemon TUI; reinstall the profile or fix its composition, then re-run: ${backendRerunHint(profile, 'daemon')}`,
  ].join('\n')
}

/**
 * The actionable error for a committed startup whose TUI surface never
 * mounted. The launcher proved the tree booted, but this Profile asked for
 * this surface, so the outcome is an error rather than an optional plugin
 * warning.
 */
function surfaceNotMountedMessage(profile: string): string {
  return [
    `dsh-pi-tui ${bundleVersionLabel(CURRENT_DSH_REQUIREMENT.since)} was invoked with --profile ${shellQuoteProfile(profile)}, but the required TUI surface did not mount.`,
    'The tui-app row failed to import/apply or stayed pending on a dependency (see the loader warnings above); DSH app-boot treats that as an optional plugin failure.',
    `This installation cannot run the terminal UI; reinstall the profile or fix its composition, then re-run: dsh --profile ${shellQuoteProfile(profile)}`,
  ].join('\n')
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
  const options = program.opts<{ session?: string | boolean; continue?: boolean; preset?: string }>()
  if (options.continue === true || options.session !== undefined || options.preset !== undefined) {
    command.error(`error: --session, --continue and --preset are only valid for a normal TUI launch, not with ${family} commands`)
  }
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

  // The daemon management grammar is nested under the ONE existing command; it
  // never changes backend selection and never opens the TUI/Client.
  const daemon = withUsageExitCode(program.command('daemon').description('Manage the local daemon Host for this profile.'))
  daemon.action(() => {
    daemon.error('error: a daemon command is required (status, start, stop, restart, logs, install, uninstall, enable or disable)')
  })
  const addControlVerb = (
    name: DaemonControlVerb,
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
    command.option('--autostart', 'start the profile Host at login (macOS fresh installs: also restart after a failure; Windows fresh installs: login-only; Linux: use install + enable)')
  })
  addControlVerb('uninstall', 'remove only this profile managed service definition or Windows login task')
  addControlVerb('enable', 'enable this profile systemd unit at login (Linux only); does not start or stop the Host')
  addControlVerb('disable', 'disable this profile systemd unit at login (Linux only); does not start or stop the Host')
  daemon.addHelpText('after', `
Examples:
  dsh --profile pi-tui daemon status
  dsh --profile pi-tui daemon start
  dsh --profile pi-tui daemon stop
  dsh --profile pi-tui daemon restart
  dsh --profile pi-tui daemon logs --lines 200
  dsh --profile pi-tui daemon install
  dsh --profile pi-tui daemon install --autostart
  dsh --profile pi-tui daemon uninstall
  dsh --profile pi-tui daemon enable
  dsh --profile pi-tui daemon disable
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
`)
  return program
}

// ── TEMPORARY: official DSH model-listing console output ────────────────
//
// TEMPORARY DSH UPSTREAM WORKAROUND (dsh-v0.2.2-rc.1).
// The official llm-deepseek-account and llm-deepseek-api-key model-listing
// providers send routine catalog diagnostics through console.error/console.warn,
// which corrupts the interactive TUI. The INTERACTIVE Direct runner no longer
// installs this hook: its runtime diagnostic scope captures every
// console.warn/error into the direct role log. This exact two-argument tag
// special case therefore survives ONLY for a non-TTY fd 2 (a legitimate
// redirect), where no interactive scope protects the terminal. Route only these
// tagged messages to a file.
// REMOVE this interception after the upstream DSH release routes model-listing
// diagnostics through a non-terminal log sink; verify both providers first.
// Source: packages/llm/llm-deepseek/src/host.ts:createModelListingCache.

/** The two official provider tags whose model-listing diagnostics leave the
 * terminal. The tag is the provider plugin name in brackets, exactly as
 * `createModelListingCache` builds it from its `owner` argument. */
const MODEL_LISTING_TAGS: readonly string[] = [
  '[llm-deepseek-account]',
  '[llm-deepseek-api-key]',
]

/** One live model-listing log sink. `active` turns false when its last owner
 * unloads, so a wrapper still held by another owner's later wrapper passes
 * through instead of reopening a log this workaround no longer owns. */
interface ModelListingLog {
  /** Resolved once, when the first owner installs the interception. */
  logPath: string
  fileHandle?: number
  fileDisabled: boolean
  active: boolean
}

/**
 * The process-wide interception. The workaround is a process-global resource:
 * a row can be RE-APPLIED before its previous fiber unloads (HMR), so
 * overlapping installs share ONE console chain and ONE log file instead of
 * nesting wrappers. The log path is resolved once because it is process-scoped
 * (`<pid>` plus `$DSH_HOME`).
 */
let modelListingLog: ModelListingLog | undefined
let modelListingLogOwners = 0
let restoreModelListingConsole: (() => void) | undefined

/** Append one diagnostic line to the workaround's log, reporting whether the
 * write succeeded. A failure disables the file sink for the rest of the
 * process and lets the caller fall back to the original console. */
function appendModelListingLine(log: ModelListingLog, tag: string, message: string): boolean {
  if (log.fileDisabled) return false
  if (log.fileHandle === undefined) {
    try {
      mkdirSync(dirname(log.logPath), { recursive: true })
      log.fileHandle = openSync(log.logPath, 'a', 0o600)
    } catch {
      log.fileDisabled = true
      return false
    }
  }
  try {
    writeSync(log.fileHandle, `${new Date().toISOString()} ${tag} ${message}\n`)
    return true
  } catch {
    log.fileDisabled = true
    return false
  }
}

/** Replace `console.error`/`console.warn` with the diverting wrappers for one
 * log sink and return the disposer that restores them. Only the verified
 * `(tag, message)` shape of the two official provider tags is diverted; every
 * other call is handed back to the method captured here. */
function interceptModelListingConsole(log: ModelListingLog): () => void {
  const intercept = (original: (...args: unknown[]) => void): (...args: unknown[]) => void => {
    return (...args: unknown[]): void => {
      const [tag, message] = args
      if (log.active && args.length === 2 && typeof tag === 'string' && MODEL_LISTING_TAGS.includes(tag) && typeof message === 'string') {
        if (appendModelListingLine(log, tag, message)) return
      }
      original.apply(console, args)
    }
  }

  const originalError = console.error as (...args: unknown[]) => void
  const originalWarn = console.warn as (...args: unknown[]) => void
  const errorWrapper = intercept(originalError)
  const warnWrapper = intercept(originalWarn)
  console.error = errorWrapper
  console.warn = warnWrapper

  return () => {
    // Restore only the methods this handler still owns: a later wrapper
    // installed by another owner must survive this row's unload.
    if (console.error === errorWrapper) console.error = originalError
    if (console.warn === warnWrapper) console.warn = originalWarn
    if (log.fileHandle !== undefined) {
      try {
        closeSync(log.fileHandle)
      } catch {
        // A closed descriptor is not a failure.
      }
      log.fileHandle = undefined
    }
  }
}

/**
 * Route the two official providers' model-listing diagnostics to a file
 * instead of the interactive terminal.
 *
 * The interception is deliberately narrow: only a `console.error`/`console.warn`
 * call with exactly two arguments — one of the two provider tags and a string
 * message — is diverted. Every other call is handed back to the original
 * method untouched.
 *
 * The log file is opened lazily (only when the first matching line arrives),
 * so a plain `--help` run or a session that never lists models leaves no
 * empty file behind. A write failure falls back to the original console
 * output: a broken diagnostics directory must never keep the TUI from
 * starting, and the diagnostic must never disappear silently.
 *
 * @returns the disposer that releases this owner; the console methods are
 * restored when the LAST owner unloads.
 */
function installModelListingLogInterceptor(): () => void {
  if (modelListingLogOwners === 0) {
    const log: ModelListingLog = {
      logPath: join(
        process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
          ? process.env.DSH_HOME
          : join(homedir(), '.dsh'),
        'logs',
        'pi-tui-runtime',
        'direct',
        `dsh-model-listing-${process.pid}.log`,
      ),
      fileDisabled: false,
      active: true,
    }
    modelListingLog = log
    restoreModelListingConsole = interceptModelListingConsole(log)
  }
  modelListingLogOwners += 1
  let released = false
  return () => {
    if (released) return
    released = true
    modelListingLogOwners -= 1
    if (modelListingLogOwners > 0) return
    const log = modelListingLog
    modelListingLog = undefined
    if (log !== undefined) log.active = false
    const restore = restoreModelListingConsole
    restoreModelListingConsole = undefined
    restore?.()
  }
}

/**
 * Parse and provide the TUI invocation as an ordinary Cordis service. The
 * command's action publishes the flags this invocation named; on `--help`
 * nothing is provided, so no TUI row mounts.
 * @param ctx - plugin context carrying the command line.
 */
export function apply(ctx: Context, config?: Config): void {
  // OSC 7577 capability: the inherited/`.env` value has already been captured
  // by the official launch snapshot. Remove BOTH the protocol token and the
  // private supervisor handoff from the ambient environment as the FIRST
  // synchronous step, before any parse, publish or PiTUI child spawn. This is
  // the one early withdrawal that keeps Helpers (`$EDITOR`, footer, clipboard,
  // compgen, Herdr, URL opener, ...) from inheriting the capability. The
  // snapshot is immutable and remains the Direct/daemon launcher's trusted
  // provenance source.
  delete process.env.OSC7577_TOKEN
  delete process.env.SPLIT_PROCESS_OSC7577_V1
  const program = tuiCommand(ctx)
  program.action(() => {
    // The CLI grammar is read and validated FIRST: a conflicting Session
    // launch must fail before the model-listing interception, the
    // compatibility notice, the readiness handshake, the startup service
    // publication or any Host Session/Workspace side effect.
    const options = program.opts<{ session?: string | boolean; continue?: boolean; preset?: string }>()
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
    // The real M4-A0 Host-only process keeps the historical `tuiStartup` Host
    // overlay path unchanged: it never consumes the public backend selector.
    let backendSource: TuiStartupValues['backendSource']
    if (!isHostOnlyRole()) {
      // Resolve the ONE frozen public-backend decision BEFORE any side effect
      // (no model-listing interception, no readiness handshake, no service
      // publication, no Host Session/Workspace action). A fail-closed decision
      // writes only a stable code plus an actionable line and exits nonzero.
      const decision = resolveBackendDecision(config)
      if (decision.kind === 'error') {
        process.stderr.write(`\ndsh-pi-tui: cannot start (${decision.code}): ${decision.message}\n\n`)
        if (decision.code === 'unsupported-platform' || decision.code === 'no-interactive-tty') {
          process.stderr.write(`To start Direct explicitly: ${backendRerunHint(runningProfileName(ctx), 'direct')}\n`)
        }
        ctx.get('appExit')?.(1)
        return
      }
      backendSource = decision.source
      if (decision.backend === 'daemon') {
        publishDaemonStartup(ctx, sessionLaunch, options.preset, { value: decision.backend, source: decision.source })
        return
      }
    }
    // The model-listing interception is installed as early as the action
    // allows: the provider's listing diagnostics arrive while the session
    // connects, so the interception must be in place before this row
    // publishes the startup service. `--help` never reaches the action, so
    // the help path installs nothing. A Host-only process keeps its own
    // standalone log behavior — the TUI must not change it.
    //
    // An INTERACTIVE Direct run (fd 2 is a real TTY) deliberately installs no
    // hook: the real runner's diagnostic scope captures both providers and
    // every other console.warn/error into the direct role log from the moment
    // the runner starts. The narrow tag special case remains for a legitimate
    // non-TTY redirect, where the runtime scope cannot protect a terminal.
    if (!isHostOnlyRole() && process.stderr.isTTY !== true) {
      ctx.effect(() => installModelListingLogInterceptor(), 'tui-startup model-listing log interception')
    }
    // Startup compatibility notice: an incompatible harness (see
    // HARNESS_COMPAT) is outside this bundle's peer window, but this row must
    // not make the loader's concurrent mount ordering part of the contract.
    // Print the actionable upgrade/rollback guidance when we can prove the
    // installed version, then let the normal incompatible import boundary (or
    // the package peer contract) determine the actual nonzero outcome.
    // `--help` never reaches the action; an unresolvable launcher version is
    // let through because the notice cannot prove incompatibility.
    const installed = installedDshVersion()
    if (installed !== undefined) {
      const entry = harnessCompatEntryFor(installed)
      if (entry !== undefined) {
        const message = incompatibleHarnessMessage(installed, entry, runningProfileName(ctx))
        process.stderr.write(`\n${message}\n\n`)
      }
    }
    // TUI-owned startup strictness. 0.1.6 app-boot fails fast only for the
    // launcher's OWN required entry ids; every other inactive or failed entry
    // is an OPTIONAL warning and healthy siblings continue. The user
    // explicitly invoked `--profile pi-tui`, so the TUI owns the strictness
    // for its OWN required surface: when readiness commits without the runner
    // having mounted, print the actionable error and exit nonzero. `--help`
    // never reaches this action, and a fatal launcher boot never calls
    // `onReady`, so this cannot mask a real boot failure.
    //
    // The handshake judges ONE startup — the one this row registered it for.
    // The launcher's readiness contract runs a listener registered AFTER
    // readiness was committed SYNCHRONOUSLY, inside `onReady` itself, and a
    // listener registered BEFORE the commit runs later, at commit time. That
    // difference is the only signal this row has about whether it witnessed a
    // startup at all.
    //
    // It matters at runtime: HMR's recomposition replaces this row when the
    // linked bundle's files changed, and the replacement is applied long after
    // the launcher committed readiness. The re-applied row therefore observed
    // NO startup — it cannot judge the one that already happened — but the
    // synchronous callback used to look exactly like a committed startup
    // without a TUI, so it exited the running application. The re-applied row
    // therefore delivers NO verdict: its readiness callback has already run
    // by the time the row can act, and nothing re-arms it.
    //
    // The consequence is deliberate and bounded: a runtime replacement that
    // never restores the TUI is NOT reported by this handshake. The launcher
    // owns that outcome (DSH's HMR reports the failed replacement itself and
    // the profile's own diagnostics carry it); this row only owns the verdict
    // for a startup it witnessed, which is the cold start.
    let surfaceMounted = false
    const coldReady = Promise.withResolvers<boolean>()
    const ready = ctx.get('appReady')
    if (!isHostOnlyRole() && ready !== undefined) {
      // The launcher's readiness contract, observed from inside this row:
      // a listener registered BEFORE the commit runs LATER, so `onReady`
      // returns before the callback fires; a listener registered AFTER the
      // commit runs INSIDE `onReady`, so the callback has already fired by
      // the time it returns. `registrationReturned` is therefore true exactly
      // when the callback was DEFERRED — the only case in which this row
      // witnessed a startup and may deliver a verdict about it.
      let registrationReturned = false
      const cancel = ready.onReady(() => {
        // A callback that ran INSIDE `onReady` means the launcher committed
        // readiness before this row existed. This row witnessed no startup
        // and owns no startup verdict: the running application keeps running.
        coldReady.resolve(registrationReturned && surfaceMounted)
        if (!registrationReturned || surfaceMounted) return
        process.stderr.write(`\n${surfaceNotMountedMessage(runningProfileName(ctx))}\n\n`)
        ctx.get('appExit')?.(1)
      })
      registrationReturned = true
      // The listener is owned by this row. The launcher clears its listener
      // set when it commits readiness, so a listener that already ran cannot
      // outlive the commit; this binding therefore covers the OTHER path —
      // the row is unloaded BEFORE the commit, so the registration must be
      // cancelled instead of judging a startup the row never witnessed.
      ctx.effect(() => () => { cancel(); coldReady.resolve(false) }, 'tui-startup readiness handshake')
    } else coldReady.resolve(false)
    ctx.provide(TUI_STARTUP_SERVICE, {
      ...(sessionLaunch !== undefined ? { sessionLaunch } : {}),
      ...(options.preset !== undefined ? { presetId: options.preset } : {}),
      ...(backendSource !== undefined ? { backendSource } : {}),
      markSurfaceMounted: () => {
        if (surfaceMounted) return
        surfaceMounted = true
        return coldReady.promise
      },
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
              : coordinatorNotMountedMessage(runningProfileName(ctx))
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
  backendSource: { value: PublicBackend; source: 'env' | 'profile' } | undefined,
): void {
  publishDaemonService(ctx, {
    kind: 'client',
    ...(sessionLaunch !== undefined ? { sessionLaunch } : {}),
    ...(presetId !== undefined ? { presetId } : {}),
    ...(backendSource !== undefined ? { backendSource } : {}),
  })
}

/** Publish the ONE management intent; the launcher row runs it once after the
 *  real cold-ready commit and never opens the TUI/Client. */
function publishDaemonControl(ctx: Context, control: DaemonControlIntent): void {
  publishDaemonService(ctx, { kind: 'control', control })
}
