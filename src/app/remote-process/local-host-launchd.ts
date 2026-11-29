/**
 * macOS user-level launchd LaunchAgent adapter (M6-D4).
 *
 * This module owns exactly ONE Darwin OS supervision route: a user-level
 * LaunchAgent in the account's `~/Library/LaunchAgents` directory, inside the
 * `gui/<uid>` domain. It never defines a Host/Session/Agent/Writer owner and
 * never starts a second Host launcher: the installed plist runs the existing
 * foreground `dist/local-host.mjs` entry directly.
 *
 * The installed plist file is the ONLY manager-installed identity. A live
 * `launchctl` job is attributed to this profile only when its printed source
 * file and fixed launch facts match the verified profile plist AND a real
 * process PID is present; an active job is never readiness. `bootstrap`,
 * `kickstart` and `bootout` are the only mutating commands and are always
 * invoked with a fixed argument array through `/bin/launchctl` (no shell).
 *
 * The default job does NOT start at login and is NOT restarted automatically:
 * `RunAtLoad=false` and `KeepAlive=false` are deliberate. The product does not
 * rewrite user runtime directives in an existing same-owner plist.
 *
 * @module app/remote-process/local-host-launchd
 */

import { spawn, spawnSync } from 'node:child_process'
import { scrubProgramResumeEnvironment } from '../../client/program-resume/handoff.ts'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { computeBuildId, LocalScopeError, readInstalledDshVersion } from './local-scope.ts'

/** The fixed manager label prefix; the scope id suffix names one profile. */
const LAUNCHD_LABEL_PREFIX = 'com.xmoon.dsh-pi-tui'
/** The plist owner metadata marker shared by the product's launchd adapter. */
const LAUNCHD_OWNER_MARKER = 'local-host-launchd-v1'
/** The launchd executable: a system binary, never resolved through a shell. */
const LAUNCHCTL = '/bin/launchctl'
/** Hard bound on one `launchctl` invocation. */
const LAUNCHCTL_TIMEOUT_MS = 5_000
/** Hard cap on captured stdout/stderr bytes per invocation. */
const LAUNCHCTL_MAX_OUTPUT_BYTES = 64 * 1024
/** The fixed private log file names below the profile scope directory. */
const LAUNCHD_STDOUT_NAME = 'launchd.stdout.log'
const LAUNCHD_STDERR_NAME = 'launchd.stderr.log'
/** Bound on the post-`bootout` job-removal re-query window. */
const LAUNCHD_STOP_TIMEOUT_MS = 5_000
/** Poll interval for the post-`bootout` removal observation. */
const LAUNCHD_STOP_POLL_MS = 100
/** The fixed launchd job umask (0077 octal). */
const LAUNCHD_UMASK = 0o077

/** The validated profile ownership/anchor facts one LaunchAgent can be read with. */
export interface LaunchdProfileFacts {
  readonly dshHome: string
  /** The private profile scope run directory (`<dshHome>/run/dsh-pi-tui/<scopeId>`). */
  readonly scopeDir: string
  readonly profileRealpath: string
  readonly profile: string
  readonly scopeId: string
  /** The canonical-profile identity digest shared with the systemd unit metadata. */
  readonly profileIdentity: string
  readonly dshAnchor: string
}

/** The full validated installed facts one NEW LaunchAgent plist is rendered from. */
export interface LaunchdUnitFacts extends LaunchdProfileFacts {
  readonly buildId: string
  readonly nodePath: string
  readonly hostEntryPath: string
}

/** The one installed plist of a profile scope. */
export interface OwnedLaunchdUnit {
  readonly label: string
  /** The named `<account-home>/Library/LaunchAgents/<label>.plist` path. */
  readonly filePath: string
  /** The canonical target of the named path. */
  readonly resolvedPath: string
  readonly content: string
  /** The install build the plist metadata declares (may differ from the current build). */
  readonly installBuild: string
  /** Canonical target identity captured for TOCTOU re-checks. */
  readonly device: number
  readonly inode: number
  /** Identity of the named plist path itself (a symlink is refused). */
  readonly pathDevice: number
  readonly pathInode: number
}

/** The read-only installed-identity answer. */
export type LaunchdUnitInspection =
  | { readonly kind: 'none' }
  | { readonly kind: 'owned'; readonly unit: OwnedLaunchdUnit }

/** One parsed `launchctl print gui/<uid>/<label>` observation.
 *
 * The presentation/log fields (`workingDirectory`, `stdoutPath`, `stderrPath`)
 * are user-owned runtime directives and may legitimately be absent from a
 * job's printed facts; they are `undefined` then, which is NOT a foreign-source
 * signal. Identity-relevant facts (type, absolute path, state, program,
 * arguments, environment, pid) stay mandatory. */
export interface LaunchdLoadedService {
  readonly type: string
  readonly path: string
  readonly state: string
  readonly program: string
  readonly arguments: readonly string[]
  /** User-owned; absent when launchd reports none. */
  readonly workingDirectory?: string
  /** User-owned; absent when launchd reports none. */
  readonly stdoutPath?: string
  /** User-owned; absent when launchd reports none. */
  readonly stderrPath?: string
  readonly environment: Readonly<Record<string, string>>
  /** The live job PID; absent when the job has no running process. */
  readonly pid?: number
}

/** The read-only live-service answer (never Host readiness). */
export type LaunchdServiceObservation =
  | { readonly kind: 'not-loaded' }
  | { readonly kind: 'loaded'; readonly service: LaunchdLoadedService }
  /** The manager answered, but its state could not be parsed into the fixed facts. */
  | { readonly kind: 'unknown' }

/** One `launchctl` outcome; only `exited` carries a real process exit. */
export type LaunchctlResult =
  | { readonly kind: 'exited'; readonly code: number; readonly stdout: string; readonly stderr: string }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'spawn-error'; readonly error: NodeJS.ErrnoException }
  | { readonly kind: 'output-overflow' }

/** The injectable `launchctl` runner shape (production uses `runLaunchctl`). */
export type LaunchctlRunner = (
  args: readonly string[],
  options?: { readonly discardStdout?: boolean },
) => Promise<LaunchctlResult>

/** Injectable OS/file seams; production omits every one of them. */
export interface LaunchdAdapterDeps {
  /** Explicit account home seam for structural/native tests; production uses
   *  the OS account home (`userInfo().homedir`, never `$HOME`/`DSH_HOME`). */
  readonly accountHome?: string
  readonly uid?: number
  readonly launchctl?: LaunchctlRunner
  readonly stopTimeoutMs?: number
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  /** Test seam for a post-link ownership/decoder failure; production uses the
   *  real native inspection. */
  readonly verifyInstalledUnit?: (facts: LaunchdProfileFacts) => LaunchdUnitInspection
}

/** The result of one explicit LaunchAgent install. */
export interface LaunchdUnitInstall {
  readonly label: string
  readonly filePath: string
  /** True when THIS call created the plist; false when an owned file already existed. */
  readonly created: boolean
}

/** The deterministic job label for one profile scope. */
export function buildLaunchdLabel(scopeId: string): string {
  return `${LAUNCHD_LABEL_PREFIX}.${scopeId.slice(0, 40)}`
}

/** The fixed private launchd stdout/stderr paths below the profile scope. */
export function launchdLogPaths(scopeDir: string): { readonly stdout: string; readonly stderr: string } {
  return {
    stdout: join(scopeDir, LAUNCHD_STDOUT_NAME),
    stderr: join(scopeDir, LAUNCHD_STDERR_NAME),
  }
}

/** The fixed file name of one LaunchAgent. */
export function launchdPlistName(scopeId: string): string {
  return `${buildLaunchdLabel(scopeId)}.plist`
}

/** Reject any value that could corrupt the XML document or add a new key. */
function assertPlistSafe(value: string, label: string): void {
  if (value === '' || value.includes('\0') || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', `launchd: the ${label} is empty or contains a control character`)
  }
}

/** Encode one value for an XML text node. */
function encodePlistValue(value: string, label: string): string {
  assertPlistSafe(value, label)
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&apos;')
}

/** Decode the five predefined XML entities (values are product-owned ASCII). */
function decodePlistValue(value: string): string {
  return value
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, '&')
}

/** Render the complete, fixed LaunchAgent plist for one installed Host. */
export function renderLaunchdPlist(facts: LaunchdUnitFacts): string {
  const label = buildLaunchdLabel(facts.scopeId)
  const logs = launchdLogPaths(facts.scopeDir)
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${encodePlistValue(label, 'Label')}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${encodePlistValue(facts.nodePath, 'node path')}</string>`,
    `    <string>${encodePlistValue(facts.hostEntryPath, 'Host entry path')}</string>`,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${encodePlistValue(facts.profileRealpath, 'WorkingDirectory')}</string>`,
    '  <key>RunAtLoad</key>',
    '  <false/>',
    '  <key>KeepAlive</key>',
    '  <false/>',
    '  <key>StandardOutPath</key>',
    `  <string>${encodePlistValue(logs.stdout, 'StandardOutPath')}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${encodePlistValue(logs.stderr, 'StandardErrorPath')}</string>`,
    '  <key>Umask</key>',
    `  <integer>${String(LAUNCHD_UMASK)}</integer>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>DSH_HOME</key>',
    `    <string>${encodePlistValue(facts.dshHome, 'DSH_HOME')}</string>`,
    '    <key>SPLIT_PROCESS_DSH_ANCHOR</key>',
    `    <string>${encodePlistValue(facts.dshAnchor, 'SPLIT_PROCESS_DSH_ANCHOR')}</string>`,
    '    <key>SPLIT_PROCESS_PROFILE</key>',
    `    <string>${encodePlistValue(facts.profile, 'SPLIT_PROCESS_PROFILE')}</string>`,
    '  </dict>',
    '  <key>X-DshPiTuiOwner</key>',
    `  <string>${encodePlistValue(LAUNCHD_OWNER_MARKER, 'owner marker')}</string>`,
    '  <key>X-DshPiTuiScopeId</key>',
    `  <string>${encodePlistValue(facts.scopeId, 'scope id')}</string>`,
    '  <key>X-DshPiTuiProfileIdentity</key>',
    `  <string>${encodePlistValue(facts.profileIdentity, 'profile identity')}</string>`,
    '  <key>X-DshPiTuiInstallBuild</key>',
    `  <string>${encodePlistValue(facts.buildId, 'install build')}</string>`,
    '</dict>',
    '</plist>',
    '',
  ]
  return lines.join('\n')
}

/** Decode one plist with the native parser; structural/unsupported input fails closed. */
function decodeLaunchdPlist(content: string): Record<string, unknown> {
  const decoded = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', '-'], {
    input: content,
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 64 * 1024,
  })
  if (decoded.error !== undefined || decoded.status !== 0 || typeof decoded.stdout !== 'string' || decoded.stdout.trim() === '') {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the native plist decoder rejected the plist')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(decoded.stdout)
  } catch {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the native plist decoder did not produce JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the plist root is not a dictionary')
  }
  return parsed as Record<string, unknown>
}

function requirePlistString(root: Record<string, unknown>, key: string): string {
  const value = root[key]
  if (typeof value !== 'string') {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', `launchd: the plist has no single top-level ${key} value`)
  }
  return value
}

/**
 * Resolve the STABLE named entry below the official profile directory:
 * `<profileRealpath>/node_modules/@xmoon76/dsh-pi-tui/dist/local-host.mjs`.
 *
 * The named path survives an official profile package upgrade (pnpm keeps the
 * lexical path while the physical payload changes), unlike a versioned store
 * path. The caller uses it ONLY when creating a FRESH plist or migrating a
 * proven old generated entry; every other command keeps validating the real
 * installed entry through `collectUnitFacts()`. The path must resolve to the
 * very same physical file the official facts named, and the nearest manifest
 * above the named entry must be this installed product package — otherwise the
 * profile layout does not provide a stable entry and the operation fails closed.
 */
export function resolveNamedLaunchdEntry(facts: LaunchdUnitFacts): string {
  const namedEntry = join(facts.profileRealpath, 'node_modules', '@xmoon76', 'dsh-pi-tui', 'dist', 'local-host.mjs')
  let namedReal: string
  let entryReal: string
  try {
    namedReal = realpathSync(namedEntry)
    entryReal = realpathSync(facts.hostEntryPath)
  } catch (error) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile stable named entry is not readable', error)
  }
  if (namedReal !== entryReal) {
    throw new LocalScopeError(
      'HOST_MANAGER_UNIT_CONFLICT',
      'launchd: the profile stable named entry does not resolve to the installed Host entry',
    )
  }
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(join(dirname(dirname(namedReal)), 'package.json'), 'utf8'))
  } catch (error) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile stable named entry has no readable package identity', error)
  }
  if (manifest === null || typeof manifest !== 'object' || (manifest as { readonly name?: unknown }).name !== '@xmoon76/dsh-pi-tui') {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile stable named entry is not @xmoon76/dsh-pi-tui')
  }
  return namedEntry
}

/**
 * Prove the installed plist's PROFILE LAUNCH ANCHORS before `bootstrap`.
 *
 * The native plist decoder is the authority for the top-level semantics: XML
 * comments, character references, CDATA and tag whitespace all normalize to the
 * same keys/values. Only the facts that bind the job to THIS profile are
 * checked: the exact `Label` and the three official environment anchors
 * (`DSH_HOME`, `SPLIT_PROCESS_DSH_ANCHOR`, `SPLIT_PROCESS_PROFILE`). Every
 * other runtime directive — `ProgramArguments`, `WorkingDirectory`, log
 * sinks, `RunAtLoad`, `KeepAlive`, triggers, extra environment keys and
 * comments — belongs to the user and launchd, and is executed as written; the
 * caller proves the resulting Host through the official authentication.
 */
export function assertLaunchdProfileAnchors(facts: LaunchdProfileFacts, content: string): void {
  const reject = (reason: string): never => {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', `launchd: the profile plist has a changed profile launch anchor (${reason}); refusing to bootstrap it`)
  }
  const root = decodeLaunchdPlist(content)
  const text = (key: string): string => {
    const value = root[key]
    if (typeof value !== 'string') return reject(key)
    return value
  }
  if (text('Label') !== buildLaunchdLabel(facts.scopeId)) reject('Label')
  const environment = root.EnvironmentVariables
  if (environment === null || typeof environment !== 'object' || Array.isArray(environment)) reject('EnvironmentVariables')
  const env = environment as Record<string, unknown>
  const expectedEnvironment: Readonly<Record<string, string>> = {
    DSH_HOME: facts.dshHome,
    SPLIT_PROCESS_DSH_ANCHOR: facts.dshAnchor,
    SPLIT_PROCESS_PROFILE: facts.profile,
  }
  for (const [key, value] of Object.entries(expectedEnvironment)) {
    if (env[key] !== value) reject(`EnvironmentVariables.${key}`)
  }
}

/** The installed plist metadata of one owned unit (native top-level values). */
function inspectLaunchdIdentity(content: string, facts: LaunchdProfileFacts, label: string): string {
  const root = decodeLaunchdPlist(content)
  if (requirePlistString(root, 'Label') !== label) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the plist Label is not this profile scope')
  }
  if (requirePlistString(root, 'X-DshPiTuiOwner') !== LAUNCHD_OWNER_MARKER) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the plist is not owned by this product')
  }
  if (requirePlistString(root, 'X-DshPiTuiScopeId') !== facts.scopeId) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the plist belongs to another profile scope')
  }
  if (requirePlistString(root, 'X-DshPiTuiProfileIdentity') !== facts.profileIdentity) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the plist belongs to another canonical profile')
  }
  const installBuild = requirePlistString(root, 'X-DshPiTuiInstallBuild')
  if (!/^[0-9a-f]{64}$/u.test(installBuild)) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the plist has no valid install build identity')
  }
  return installBuild
}

/** Resolve and prove the OS account home without trusting `$HOME`/`DSH_HOME`. */
function resolveAccountHome(deps: LaunchdAdapterDeps): string {
  const uid = effectiveUid(deps)
  let home: string
  if (deps.accountHome !== undefined) {
    try {
      home = realpathSync(deps.accountHome)
    } catch (error) {
      throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'launchd: the account home is not readable', error)
    }
  } else {
    let info: ReturnType<typeof userInfo>
    try {
      info = userInfo()
    } catch (error) {
      throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'launchd: the OS account home is unavailable', error)
    }
    if (info.uid !== uid) {
      throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'launchd: the OS account uid does not match this process uid')
    }
    try {
      home = realpathSync(info.homedir)
    } catch (error) {
      throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'launchd: the OS account home is not readable', error)
    }
  }
  let info: Stats
  try {
    info = lstatSync(home)
  } catch (error) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'launchd: the account home is not accessible', error)
  }
  // Match the existing Darwin scope owner rule: the OS account home is the
  // user's own layout and is not judged by mode; only a real uid-owned directory
  // is required. The plist itself is created 0600 and never follows a symlink.
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid) {
    throw new LocalScopeError(
      'SCOPE_DIRECTORY_UNSAFE',
      'launchd: the account home must be a real uid-owned directory',
    )
  }
  return home
}

function effectiveUid(deps: LaunchdAdapterDeps): number {
  const uid = deps.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined)
  if (uid === undefined) {
    throw new LocalScopeError('B1_PLATFORM_UNSUPPORTED', 'launchd: this operation requires a local user identity')
  }
  return uid
}

/** The `<account-home>/Library/LaunchAgents` path WITHOUT creating it. */
function launchAgentsDir(accountHome: string): string {
  return join(accountHome, 'Library', 'LaunchAgents')
}

/**
 * Walk the LaunchAgents directory chain, creating only missing components 0700.
 * An existing real directory or resolvable directory symlink is accepted as the
 * user's own layout and is never chmodded; only an inaccessible path or a
 * non-directory is refused.
 */
function ensureLaunchAgentsDir(accountHome: string): string {
  let current = accountHome
  for (const component of ['Library', 'LaunchAgents'] as const) {
    const next = join(current, component)
    let real: string
    try {
      real = realpathSync(next)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', `launchd: the ${component} directory is not accessible`, error)
      }
      try {
        mkdirSync(next, { mode: 0o700 })
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', `launchd: the ${component} directory could not be created`, mkdirError)
        }
      }
      try {
        real = realpathSync(next)
      } catch (realpathError) {
        throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', `launchd: the ${component} directory is not accessible`, realpathError)
      }
    }
    if (!statSync(real).isDirectory()) {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', `launchd: the ${component} directory is not a directory`)
    }
    current = next
  }
  return current
}

/** The exact named plist path without touching the filesystem. */
function plistPathOf(accountHome: string, scopeId: string): string {
  return join(launchAgentsDir(accountHome), launchdPlistName(scopeId))
}

/** Read the named plist and its regular canonical target without mutation. */
function readLaunchdFileIdentity(filePath: string): {
  readonly content: string
  readonly resolvedPath: string
  readonly pathDevice: number
  readonly pathInode: number
  readonly device: number
  readonly inode: number
} {
  let pathInfo: Stats
  try {
    pathInfo = lstatSync(filePath)
  } catch (error) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile plist is not accessible', error)
  }
  if (pathInfo.isSymbolicLink()) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile plist must not be a symlink')
  }
  if (!pathInfo.isFile()) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile plist must be a regular file')
  }
  let resolvedPath: string
  let target: Stats
  try {
    resolvedPath = realpathSync(filePath)
    target = lstatSync(resolvedPath)
  } catch (error) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile plist target is not readable', error)
  }
  if (!target.isFile()) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile plist target must be a regular file')
  }
  let content: string
  try {
    content = readFileSync(resolvedPath, 'utf8')
  } catch (error) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile plist is not readable', error)
  }
  return {
    content,
    resolvedPath,
    pathDevice: pathInfo.dev,
    pathInode: pathInfo.ino,
    device: target.dev,
    inode: target.ino,
  }
}

/**
 * Inspect the exact profile plist path. A missing `LaunchAgents` directory or
 * plist is `none`; an existing file that is not this product/profile scope is a
 * hard ownership refusal. No directory is created and `launchctl` is not invoked.
 */
export function inspectOwnedLaunchdUnit(
  facts: LaunchdProfileFacts,
  deps: LaunchdAdapterDeps = {},
): LaunchdUnitInspection {
  const accountHome = resolveAccountHome(deps)
  const label = buildLaunchdLabel(facts.scopeId)
  const filePath = plistPathOf(accountHome, facts.scopeId)
  let exists = true
  try {
    lstatSync(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') exists = false
    else throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile plist path is not accessible', error)
  }
  if (!exists) return { kind: 'none' }
  const file = readLaunchdFileIdentity(filePath)
  const installBuild = inspectLaunchdIdentity(file.content, facts, label)
  return {
    kind: 'owned',
    unit: { label, filePath, installBuild, ...file },
  }
}

/** Re-prove one owned plist's captured file identity before a mutation. */
function assertLaunchdFileIdentity(unit: OwnedLaunchdUnit, facts: LaunchdProfileFacts, deps: LaunchdAdapterDeps): void {
  const inspected = inspectOwnedLaunchdUnit(facts, deps)
  if (inspected.kind !== 'owned'
    || inspected.unit.filePath !== unit.filePath
    || inspected.unit.resolvedPath !== unit.resolvedPath
    || inspected.unit.pathDevice !== unit.pathDevice
    || inspected.unit.pathInode !== unit.pathInode
    || inspected.unit.device !== unit.device
    || inspected.unit.inode !== unit.inode
    || inspected.unit.content !== unit.content) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile plist changed during the transition')
  }
}

/**
 * Run exactly one fixed `launchctl` invocation: `shell: false`, an absolute
 * binary path, a hard timeout, bounded output and a fully reaped child.
 */
export function runLaunchctl(
  args: readonly string[],
  options: { readonly discardStdout?: boolean } = {},
): Promise<LaunchctlResult> {
  return new Promise<LaunchctlResult>(resolve => {
    let settled = false
    let stdout = ''
    let stderr = ''
    let overflow = false
    const settle = (result: LaunchctlResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    let child
    try {
      const env: NodeJS.ProcessEnv = { ...process.env }
      // launchctl is a manager helper, never an OSC 7577 reporter.
      scrubProgramResumeEnvironment(env)
      child = spawn(LAUNCHCTL, [...args], {
        shell: false,
        stdio: options.discardStdout === true ? ['ignore', 'ignore', 'pipe'] : ['ignore', 'pipe', 'pipe'],
        env,
      })
    } catch (error) {
      settle({ kind: 'spawn-error', error: error as NodeJS.ErrnoException })
      return
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      settle({ kind: 'timeout' })
    }, LAUNCHCTL_TIMEOUT_MS)
    const collect = (current: string, chunk: Buffer): string => {
      if (overflow) return current
      const next = current + chunk.toString('utf8')
      if (Buffer.byteLength(next, 'utf8') > LAUNCHCTL_MAX_OUTPUT_BYTES) {
        overflow = true
        child.kill('SIGKILL')
        return current
      }
      return next
    }
    child.stdout?.on('data', (chunk: Buffer) => { stdout = collect(stdout, chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { stderr = collect(stderr, chunk) })
    child.once('error', (error: NodeJS.ErrnoException) => {
      settle({ kind: 'spawn-error', error })
    })
    child.once('close', (code: number | null) => {
      if (overflow) {
        settle({ kind: 'output-overflow' })
        return
      }
      settle({ kind: 'exited', code: code ?? 1, stdout, stderr })
    })
  })
}

/** One scalar `key = value` line of `launchctl print` (first occurrence wins). */
function readLaunchctlScalar(lines: readonly string[], key: string): string | undefined {
  const prefix = `${key} = `
  for (const line of lines) {
    if (line.startsWith(prefix)) return line.slice(prefix.length)
  }
  return undefined
}

/** One `name = { ... }` block of `launchctl print`, preserving raw entry lines. */
function readLaunchctlBlock(lines: readonly string[], key: string): readonly string[] | undefined {
  const head = `${key} = {`
  const start = lines.indexOf(head)
  if (start < 0) return undefined
  const entries: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line === '}') return entries
    if (!line.startsWith('\t')) return undefined
    entries.push(line.slice(1))
  }
  return undefined
}

/**
 * Parse the ONE narrow set of real facts this product consumes from
 * `launchctl print gui/<uid>/<label>`. The manager's whole output is never
 * cached or treated as a second state machine; an incomplete or ambiguous
 * answer is `undefined` (the caller must fail closed).
 */
export function parseLaunchctlPrint(stdout: string): LaunchdLoadedService | undefined {
  // `launchctl print` indents every field with exactly one tab; strip it so
  // block entries are the raw values and scalar keys match exactly.
  const lines = stdout.replace(/\r\n/gu, '\n').split('\n').map(line => (line.startsWith('\t') ? line.slice(1) : line))
  const type = readLaunchctlScalar(lines, 'type')
  const path = readLaunchctlScalar(lines, 'path')
  const state = readLaunchctlScalar(lines, 'state')
  const program = readLaunchctlScalar(lines, 'program')
  const workingDirectory = readLaunchctlScalar(lines, 'working directory')
  const stdoutPath = readLaunchctlScalar(lines, 'stdout path')
  const stderrPath = readLaunchctlScalar(lines, 'stderr path')
  const argumentLines = readLaunchctlBlock(lines, 'arguments')
  const environmentLines = readLaunchctlBlock(lines, 'environment')
  if (type === undefined || path === undefined || state === undefined || program === undefined
    || argumentLines === undefined || environmentLines === undefined) return undefined
  if (type !== 'LaunchAgent' || !path.startsWith('/') || !program.startsWith('/')) return undefined
  // The presentation/log fields are user-owned and OPTIONAL: an absent value is
  // not a foreign-source signal. When launchd reports one it must still be an
  // absolute path, or the print answer is ambiguous and fails closed.
  for (const optional of [workingDirectory, stdoutPath, stderrPath]) {
    if (optional !== undefined && !optional.startsWith('/')) return undefined
  }
  const argumentsList: string[] = []
  for (const line of argumentLines) {
    if (line === '') return undefined
    argumentsList.push(line)
  }
  if (argumentsList.length === 0) return undefined
  const environment: Record<string, string> = {}
  for (const line of environmentLines) {
    const separator = line.indexOf(' => ')
    if (separator <= 0) return undefined
    const key = line.slice(0, separator)
    if (Object.hasOwn(environment, key)) return undefined
    environment[key] = line.slice(separator + 4)
  }
  const pidText = readLaunchctlScalar(lines, 'pid')
  let pid: number | undefined
  if (pidText !== undefined) {
    if (!/^[0-9]+$/u.test(pidText)) return undefined
    const parsed = Number(pidText)
    if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined
    pid = parsed
  }
  return {
    type,
    path,
    state,
    program,
    arguments: argumentsList,
    ...(workingDirectory === undefined ? {} : { workingDirectory }),
    ...(stdoutPath === undefined ? {} : { stdoutPath }),
    ...(stderrPath === undefined ? {} : { stderrPath }),
    environment,
    ...(pid === undefined ? {} : { pid }),
  }
}

/** Map one launchctl answer into the narrow read-only service observation. */
function launchctlFailure(result: LaunchctlResult, action: string): LocalScopeError {
  switch (result.kind) {
    case 'timeout':
      return new LocalScopeError('HOST_MANAGER_ERROR', `launchd: launchctl ${action} timed out`)
    case 'spawn-error':
      return new LocalScopeError('HOST_MANAGER_ERROR', `launchd: launchctl ${action} could not be spawned`, result.error)
    case 'output-overflow':
      return new LocalScopeError('HOST_MANAGER_ERROR', `launchd: launchctl ${action} produced too much output`)
    case 'exited':
      return new LocalScopeError('HOST_MANAGER_ERROR', `launchd: launchctl ${action} failed (exit ${String(result.code)})`)
  }
}

/** Query the current service of one fixed job label. */
async function inspectLaunchdServiceByLabel(label: string, deps: LaunchdAdapterDeps): Promise<LaunchdServiceObservation> {
  const uid = effectiveUid(deps)
  const launchctl = deps.launchctl ?? runLaunchctl
  const result = await launchctl(['print', `gui/${String(uid)}/${label}`])
  if (result.kind !== 'exited') throw launchctlFailure(result, 'print')
  if (result.code === 113) return { kind: 'not-loaded' }
  if (result.code === 112) {
    throw new LocalScopeError('HOST_MANAGER_ERROR', 'launchd: the user GUI domain is not available')
  }
  if (result.code !== 0) throw launchctlFailure(result, 'print')
  const service = parseLaunchctlPrint(result.stdout)
  if (service === undefined) return { kind: 'unknown' }
  return { kind: 'loaded', service }
}

/** Read-only inspection of one owned plist's live launchd service. */
export async function inspectLaunchdService(
  unit: OwnedLaunchdUnit,
  deps: LaunchdAdapterDeps = {},
): Promise<LaunchdServiceObservation> {
  return await inspectLaunchdServiceByLabel(unit.label, deps)
}

/**
 * Answer ONE question: is the currently loaded `gui/<uid>/<label>` job
 * bootstrapped from THIS profile's verified LaunchAgent plist and carrying the
 * same target profile's runtime anchors?
 *
 * YES requires `service.type === 'LaunchAgent'`, the printed `path` to be the
 * canonical target of the verified plist (a lexical alias is admitted only
 * while it resolves to the same real file), and the three official profile
 * environment anchors to match the current installed facts. Everything else —
 * program, arguments, working directory, log sinks, `RunAtLoad`/`KeepAlive`,
 * extra environment keys — is the user's own launchd configuration and is NOT
 * identity. This is NEVER Host readiness and NEVER a PID authorization: the
 * caller separately proves the real PID against the authenticated Host.
 */
export function launchdServiceMatches(
  facts: LaunchdProfileFacts,
  unit: OwnedLaunchdUnit,
  service: LaunchdLoadedService,
): boolean {
  if (service.type !== 'LaunchAgent') return false
  if (service.path === unit.resolvedPath) return sameLaunchdProfileAnchors(facts, service)
  // launchd may print a lexical alias of the same canonical target; admit it
  // only while the alias resolves to the very same real file as the captured
  // plist identity, never to another same-named path.
  try {
    return realpathSync(service.path) === unit.resolvedPath && sameLaunchdProfileAnchors(facts, service)
  } catch {
    return false
  }
}

/** The three official profile anchors of one loaded job environment. */
function sameLaunchdProfileAnchors(facts: LaunchdProfileFacts, service: LaunchdLoadedService): boolean {
  return service.environment.DSH_HOME === facts.dshHome
    && service.environment.SPLIT_PROCESS_DSH_ANCHOR === facts.dshAnchor
    && service.environment.SPLIT_PROCESS_PROFILE === facts.profile
}

/** Prove the user GUI domain is queryable before an install writes anything. */
async function assertLaunchdDomain(deps: LaunchdAdapterDeps): Promise<void> {
  const uid = effectiveUid(deps)
  const launchctl = deps.launchctl ?? runLaunchctl
  const result = await launchctl(['print', `gui/${String(uid)}`], { discardStdout: true })
  if (result.kind !== 'exited' || result.code !== 0) {
    if (result.kind === 'exited' && result.code === 112) {
      throw new LocalScopeError('HOST_MANAGER_ERROR', 'launchd: the user GUI domain is not available')
    }
    throw launchctlFailure(result, 'domain check')
  }
}

/** Create a NEW private log file without truncating an existing one. The
 *  creation mode is 0600; an existing user file is opened append-only and its
 *  mode is never changed. A non-regular entry (FIFO, socket, device,
 *  directory) is refused before a blocking write-only FIFO open; O_NONBLOCK
 *  and the post-open fstat close the preflight/open race. */
export function ensureLaunchdLogFile(path: string): void {
  let before: Stats | undefined
  try {
    before = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the private log path is not accessible', error)
    }
  }
  if (before !== undefined && !before.isFile()) {
    throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the private log path is not a regular file')
  }
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    if (!fstatSync(fd).isFile()) {
      throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the private log path is not a regular file')
    }
    closeSync(fd)
    fd = undefined
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    if (error instanceof LocalScopeError) throw error
    throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the private log file could not be prepared', error)
  }
}

/**
 * Prepare the two independent private launchd log sinks 0600 before a job
 * starts. An existing file is opened append-only and never chmodded/truncated;
 * a final symlink is refused (O_NOFOLLOW) and never followed.
 */
function ensureLaunchdLogFiles(facts: LaunchdProfileFacts): void {
  const logs = launchdLogPaths(facts.scopeDir)
  ensureLaunchdLogFile(logs.stdout)
  ensureLaunchdLogFile(logs.stderr)
}

interface CreatedLaunchdFile {
  readonly created: boolean
  readonly filePath: string
  readonly identity?: { readonly dev: number; readonly ino: number; readonly content: string }
}

/** Write one NEW plist atomically; an existing file is preserved untouched. */
function installLaunchdFile(options: {
  readonly dir: string
  readonly label: string
  readonly content: string
}): CreatedLaunchdFile {
  const finalPath = join(options.dir, `${options.label}.plist`)
  const tempPath = join(options.dir, `.${options.label}.${String(process.pid)}.${randomUUID()}.tmp`)
  let fd: number | undefined
  try {
    fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    fchmodSync(fd, 0o600)
    const buffer = Buffer.from(options.content, 'utf8')
    let offset = 0
    while (offset < buffer.length) offset += writeSync(fd, buffer, offset, buffer.length - offset)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    try { unlinkSync(tempPath) } catch { /* the temp file may not exist */ }
    if (error instanceof LocalScopeError) throw error
    throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the plist temp file could not be written', error)
  }
  let created = false
  try {
    linkSync(tempPath, finalPath)
    created = true
  } catch (linkError) {
    if ((linkError as NodeJS.ErrnoException).code !== 'EEXIST') {
      try { unlinkSync(tempPath) } catch { /* the temp file may not exist */ }
      throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the plist could not be installed atomically', linkError)
    }
    // A user file already at the target is preserved; the caller re-inspects it.
  } finally {
    try { unlinkSync(tempPath) } catch { /* the temp file may already be gone */ }
  }
  if (!created) return { created: false, filePath: finalPath }
  // Capture THIS call's published identity before any verification. A later
  // verifier failure may remove the file only while all three still match.
  const stat = statSync(finalPath)
  const published = readFileSync(finalPath, 'utf8')
  if (!stat.isFile() || published !== options.content) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the newly created plist changed before verification; preserving it')
  }
  return { created: true, filePath: finalPath, identity: { dev: stat.dev, ino: stat.ino, content: published } }
}

/** Remove ONLY this call's newly published plist after a failed post-link
 *  verification. A changed/foreign replacement is preserved; an unreadable or
 *  unremovable file reports the combined failure instead of hiding it. */
function rollbackNewLaunchdFile(installed: CreatedLaunchdFile, error: unknown): never {
  if (!installed.created || installed.identity === undefined) throw error
  let stat: Stats
  try {
    stat = lstatSync(installed.filePath)
  } catch (inspectError) {
    if ((inspectError as NodeJS.ErrnoException).code === 'ENOENT') throw error
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: post-install verification failed and the new plist could not be re-inspected; preserving it', inspectError)
  }
  if (!stat.isFile() || stat.dev !== installed.identity.dev || stat.ino !== installed.identity.ino) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: post-install verification failed but the new plist was replaced; preserving the replacement', error)
  }
  let current: string
  try {
    current = readFileSync(installed.filePath, 'utf8')
  } catch (readError) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: post-install verification failed and the new plist could not be read; preserving it', readError)
  }
  if (current !== installed.identity.content) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: post-install verification failed but the new plist content changed; preserving it', error)
  }
  try {
    unlinkSync(installed.filePath)
  } catch (unlinkError) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: post-install verification failed and the new plist could not be removed; preserving it', unlinkError)
  }
  throw error
}

/**
 * Install the ONE explicit user-level LaunchAgent for this profile. This path
 * verifies the GUI domain, the current owned file (if any) and the same-label
 * job source, then writes the plist atomically. A job loaded from our target
 * path with no owned file is an unprovable source and is refused rather than
 * conflated with a new file. It never bootstraps, kickstarts, enables, stops or
 * restarts a job and never creates the profile runtime scope.
 */
export async function installLaunchdUnit(
  facts: LaunchdProfileFacts,
  deps: LaunchdAdapterDeps = {},
  /** Command-local strict supplier, invoked ONLY for a fresh plist. */
  strictFacts?: () => LaunchdUnitFacts,
): Promise<LaunchdUnitInstall> {
  const accountHome = resolveAccountHome(deps)
  const label = buildLaunchdLabel(facts.scopeId)
  await assertLaunchdDomain(deps)
  const dir = ensureLaunchAgentsDir(accountHome)
  const filePath = join(dir, `${label}.plist`)
  const canonicalTarget = join(realpathSync(dir), `${label}.plist`)
  // Inspect the CURRENT file BEFORE the loaded-job source check. A loaded job
  // from our target path is reusable only when the exact owned plist still
  // exists: with no file there is no proven relationship between the loaded
  // job and any new file, so install must fail closed instead of conflating
  // them.
  const existing = inspectOwnedLaunchdUnit(facts, deps)
  const observed = await inspectLaunchdServiceByLabel(label, deps)
  if (observed.kind === 'unknown') {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the loaded job state of this label is unknown; refusing to install')
  }
  if (observed.kind === 'loaded') {
    const sameCanonicalSource = (() => {
      if (observed.service.path === filePath || observed.service.path === canonicalTarget) return true
      try {
        return realpathSync(observed.service.path) === canonicalTarget
      } catch {
        return false
      }
    })()
    if (!sameCanonicalSource) {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: this label is already loaded from another source; refusing to install')
    }
    if (existing.kind === 'none') {
      throw new LocalScopeError(
        'HOST_MANAGER_UNIT_CONFLICT',
        'launchd: this label is loaded from the profile plist path but no owned plist exists; the loaded source cannot be proven, refusing to install',
      )
    }
  }
  if (existing.kind === 'owned') {
    // An owned same-profile plist of an OLDER installed build is reused
    // byte-for-byte: the install-build metadata is a recorded fact, never the
    // plist owner (the label + owner markers + canonical profile identity
    // above already proved ownership).
    return { label, filePath: existing.unit.filePath, created: false }
  }
  // A FRESH plist uses the STABLE named entry below the official profile
  // directory, so an official profile package upgrade does not orphan the
  // generated path. This is the only place the named entry is resolved for a
  // new file; existing owned plists are never rewritten here.
  const full = 'buildId' in facts && 'nodePath' in facts && 'hostEntryPath' in facts
    ? facts as LaunchdUnitFacts
    : strictFacts?.()
  if (full === undefined) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: a fresh plist requires the current installed build facts')
  }
  const content = renderLaunchdPlist({ ...full, hostEntryPath: resolveNamedLaunchdEntry(full) })
  const installed = installLaunchdFile({ dir, label, content })
  try {
    const verify = deps.verifyInstalledUnit ?? ((current: LaunchdProfileFacts) => inspectOwnedLaunchdUnit(current, deps))
    const verified = verify(facts)
    if (verified.kind !== 'owned') {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the installed profile plist could not be confirmed')
    }
    return { label, filePath: verified.unit.filePath, created: installed.created }
  } catch (error) {
    if (installed.created) rollbackNewLaunchdFile(installed, error)
    throw error
  }
}

/** Issue one kickstart for a verified job. */
async function kickstartLaunchdJob(unit: OwnedLaunchdUnit, deps: LaunchdAdapterDeps): Promise<void> {
  const uid = effectiveUid(deps)
  const launchctl = deps.launchctl ?? runLaunchctl
  const result = await launchctl(['kickstart', `gui/${String(uid)}/${unit.label}`])
  if (result.kind !== 'exited' || result.code !== 0) throw launchctlFailure(result, 'kickstart')
}

/**
 * Start the installed job through launchd only: prove the captured file
 * identity and the profile launch anchors, inspect the current service,
 * refuse a foreign loaded definition, reload a verified IDLE loaded job from
 * the current on-disk user plist (launchd's `kickstart` reuses the cached
 * bootstrap definition, which may predate a user edit), `bootstrap` exactly
 * once when the job is not loaded, then `kickstart` exactly once when no
 * process is running. The USER-OWNED definition is executed as written:
 * `RunAtLoad`, `KeepAlive`, custom arguments, working directory, triggers and
 * extra environment keys are legal launchd configuration and are not judged
 * here; the caller proves the resulting Host through the official
 * authentication (a custom command that never becomes a real Host fails there,
 * with no detached fallback). The manager request is never readiness.
 */
export async function startLaunchdService(
  facts: LaunchdProfileFacts,
  unit: OwnedLaunchdUnit,
  deps: LaunchdAdapterDeps = {},
): Promise<void> {
  const uid = effectiveUid(deps)
  // The caller inspected the file before the read-only observation above; a
  // user/launchctl actor can still replace it between that observation and this
  // mutation. Re-prove the captured file identity at the adapter boundary and
  // again immediately before each mutating request.
  assertLaunchdFileIdentity(unit, facts, deps)
  // Prove only the profile launch anchors (Label + the three official env
  // values). Everything else in the plist is the user's launchd
  // configuration and is executed by launchd exactly as written.
  assertLaunchdProfileAnchors(facts, unit.content)
  let observed = await inspectLaunchdService(unit, deps)
  if (observed.kind === 'unknown') {
    throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the loaded job state is not recognizable; refusing to start')
  }
  if (observed.kind === 'loaded') {
    if (!launchdServiceMatches(facts, unit, observed.service)) {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the loaded job does not match this profile plist; run daemon uninstall before reinstalling')
    }
    if (observed.service.pid !== undefined) return
    // A PID-less loaded job is the IDLE cached definition. `kickstart` would
    // execute that cached definition even when the user edited the on-disk
    // plist; only a transition that is not provably idle is refused.
    if (observed.service.state !== 'not running') {
      throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the loaded job is in an unconfirmed state; refusing to start')
    }
    await stopLaunchdService(facts, unit, deps)
    const afterBootout = await inspectLaunchdService(unit, deps)
    if (afterBootout.kind !== 'not-loaded') {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the idle job could not be confirmed unloaded before the reload')
    }
  }
  // Not loaded: prepare the private sinks BEFORE launchd opens them, then
  // bootstrap exactly once from the verified plist path.
  ensureLaunchdLogFiles(facts)
  assertLaunchdFileIdentity(unit, facts, deps)
  const launchctl = deps.launchctl ?? runLaunchctl
  const bootstrap = await launchctl(['bootstrap', `gui/${String(uid)}`, unit.filePath])
  if (bootstrap.kind !== 'exited' || bootstrap.code !== 0) {
    // A concurrent Client may have bootstrapped the same label first. Admit it
    // only when the current service is genuinely this profile's job.
    const raced = await inspectLaunchdService(unit, deps)
    if (raced.kind !== 'loaded' || !launchdServiceMatches(facts, unit, raced.service)) {
      throw launchctlFailure(bootstrap, 'bootstrap')
    }
    if (raced.service.pid !== undefined) return
    assertLaunchdFileIdentity(unit, facts, deps)
    await kickstartLaunchdJob(unit, deps)
    return
  }
  observed = await inspectLaunchdService(unit, deps)
  if (observed.kind !== 'loaded' || !launchdServiceMatches(facts, unit, observed.service)) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the bootstrapped job is not this profile plist')
  }
  if (observed.service.pid !== undefined) return
  assertLaunchdFileIdentity(unit, facts, deps)
  await kickstartLaunchdJob(unit, deps)
}

/** Bounded wait until a verified label is genuinely no longer loaded. */
async function waitForLaunchdJobRemoved(unit: OwnedLaunchdUnit, deps: LaunchdAdapterDeps): Promise<void> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const deadline = now() + (deps.stopTimeoutMs ?? LAUNCHD_STOP_TIMEOUT_MS)
  for (;;) {
    const observed = await inspectLaunchdService(unit, deps)
    if (observed.kind === 'not-loaded') return
    if (now() >= deadline) {
      throw new LocalScopeError('HOST_STOP_TIMEOUT', 'launchd: the profile job did not leave the manager within the bounded window')
    }
    await sleep(LAUNCHD_STOP_POLL_MS)
  }
}

/**
 * Stop the verified profile job through `bootout` only. `bootout` is a shutdown
 * REQUEST, not proof of process exit: the caller still waits for the recorded
 * Darwin kernel identity to become gone/different. A loaded job that does not
 * match the current profile plist is never booted out.
 */
export async function stopLaunchdService(
  facts: LaunchdProfileFacts,
  unit: OwnedLaunchdUnit,
  deps: LaunchdAdapterDeps = {},
  /** The authenticated live Host PID the caller verified, when one exists.
   *  A loaded job that now runs a DIFFERENT real PID is never booted out. */
  expectedPid?: number,
): Promise<{ readonly stopped: boolean }> {
  assertLaunchdFileIdentity(unit, facts, deps)
  const observed = await inspectLaunchdService(unit, deps)
  if (observed.kind === 'not-loaded') return { stopped: false }
  if (observed.kind === 'unknown') {
    throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the loaded job state is not recognizable; refusing to stop')
  }
  if (!launchdServiceMatches(facts, unit, observed.service)) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the loaded job does not match this profile plist; refusing to stop an unknown process')
  }
  if (observed.service.pid !== undefined) {
    if (observed.service.state !== 'running') {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the loaded job has a process in an unconfirmed state; refusing to stop')
    }
    if (expectedPid === undefined) {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the loaded job has a process but no authenticated Host record proves its identity; refusing to stop')
    }
    if (observed.service.pid !== expectedPid) {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the loaded job PID changed before the stop; refusing to bootout an unverified process')
    }
  } else {
    if (observed.service.state === 'running' || observed.service.state === 'spawn scheduled') {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the loaded job is starting without a verifiable PID; refusing to stop')
    }
    if (observed.service.state !== 'not running') {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', `launchd: the loaded job is in an unconfirmed state (${observed.service.state === '' ? 'unknown' : observed.service.state}); refusing to stop`)
    }
    // A genuinely not-running, PID-less job has no process to signal; bootout
    // is the safe way to remove the loaded definition.
  }
  const stopped = observed.service.pid !== undefined
  assertLaunchdFileIdentity(unit, facts, deps)
  const uid = effectiveUid(deps)
  const launchctl = deps.launchctl ?? runLaunchctl
  const result = await launchctl(['bootout', `gui/${String(uid)}/${unit.label}`])
  if (result.kind !== 'exited' || (result.code !== 0 && result.code !== 3)) {
    throw launchctlFailure(result, 'bootout')
  }
  await waitForLaunchdJobRemoved(unit, deps)
  return { stopped }
}

/**
 * Remove ONE verified profile plist and, only when it is loaded from THIS exact
 * file, the verified job. An independent Host, Sessions, Workspace,
 * credentials, `host.log` and the launchd private logs are never removed.
 */
export async function uninstallLaunchdUnit(
  facts: LaunchdProfileFacts,
  unit: OwnedLaunchdUnit,
  deps: LaunchdAdapterDeps = {},
  /** The authenticated live Host PID the caller verified, when one exists. */
  expectedPid?: number,
): Promise<void> {
  // Prove the captured file identity BEFORE any bootout: a changed plist must
  // never stop a job and only then discover the change.
  assertLaunchdFileIdentity(unit, facts, deps)
  const observed = await inspectLaunchdService(unit, deps)
  if (observed.kind === 'unknown') {
    throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the loaded job state is not recognizable; refusing to uninstall')
  }
  if (observed.kind === 'loaded') {
    if (!launchdServiceMatches(facts, unit, observed.service)) {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the loaded job does not match this profile plist; refusing to remove the job')
    }
    await stopLaunchdService(facts, unit, deps, expectedPid)
  }
  assertLaunchdFileIdentity(unit, facts, deps)
  try {
    unlinkSync(unit.filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile plist vanished during uninstall')
    }
    throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the profile plist could not be removed', error)
  }
  const remaining = inspectOwnedLaunchdUnit(facts, deps)
  if (remaining.kind !== 'none') {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile plist could not be confirmed removed')
  }
}

// ── the ONE bounded generated-field migration (explicit CLI verbs only) ──────

/** The exact `ProgramArguments` block this product's renderer has always written. */
const GENERATED_PROGRAM_ARGUMENTS_SPAN = {
  head: '  <key>ProgramArguments</key>\n  <array>\n    <string>',
  tail: '</string>\n  </array>\n',
} as const
/** The exact `X-DshPiTuiInstallBuild` block this product's renderer writes. */
const GENERATED_INSTALL_BUILD_SPAN = {
  head: '  <key>X-DshPiTuiInstallBuild</key>\n  <string>',
  tail: '</string>\n',
} as const

/** The read-only outcome of one `inspect`/`apply` migration decision. */
export type LaunchdMigrationPlan =
  | {
    readonly kind: 'no-op'
    /** `user-managed`: the argv is not the product's exact generated pair, so
     *  the plist is executed as the user wrote it. `current`: the generated
     *  entry already equals the current stable named entry. */
    readonly reason: 'user-managed' | 'current'
  }
  | {
    readonly kind: 'migrate'
    /** The stable named entry the old generated `ProgramArguments[1]` must adopt. */
    readonly namedEntry: string
  }

/** The result of one `prepareOwnedLaunchdForCurrentInstall` call. */
export interface LaunchdMigrationResult {
  readonly plan: LaunchdMigrationPlan
  /** `apply` only: the re-read owned unit after the atomic replacement. */
  readonly unit?: OwnedLaunchdUnit
}

/** The stable product entry suffix shared by every legal package layout. */
const PRODUCT_ENTRY_SUFFIX = '/node_modules/@xmoon76/dsh-pi-tui/dist/local-host.mjs'

/**
 * Prove one old `ProgramArguments[1]` was generated by THIS Profile's install.
 *
 * A matching package name or a pnpm directory spelling only proves a layout,
 * not generation provenance. Provenance requires the old package to live under
 * THIS Profile's own `node_modules` layout (the real DSH install layout), to be
 * readable, to be this product, and to have a computed build identity equal to
 * the plist's recorded `X-DshPiTuiInstallBuild`. A pruned old package or any
 * user pin outside this Profile (external store, another Profile, global
 * install) cannot prove provenance and is preserved as user-managed.
 */
function proveGeneratedEntryForProfile(entryValue: string, facts: LaunchdUnitFacts, recordedBuild: string): boolean {
  // The real DSH profile layout installs this package under the Profile's own
  // `node_modules` (hoisted package or `node_modules/.pnpm/<pkg>@<ver>_<hash>/...`).
  // Any readable package OUTSIDE this Profile's node_modules — a user-pinned
  // external store, another Profile, a global install — is not this Profile's
  // generated argv and must stay user-managed even when its content matches.
  if (!entryValue.startsWith(`${facts.profileRealpath}/node_modules/`)) return false
  let packageRoot: string
  let manifest: unknown
  try {
    packageRoot = realpathSync(dirname(dirname(entryValue)))
    manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
  } catch {
    return false
  }
  if (manifest === null || typeof manifest !== 'object' || (manifest as { readonly name?: unknown }).name !== '@xmoon76/dsh-pi-tui') return false
  try {
    return computeBuildId(packageRoot, readInstalledDshVersion(facts.dshAnchor)) === recordedBuild
  } catch {
    return false
  }
}

/**
 * Locate the product's EXACT generated `ProgramArguments` block: precisely two
 * `<string>` children whose first value is the renderer's node executable form
 * and whose second value is an accepted product Host entry path. The lexical
 * span must equal the renderer's exact bytes; any reordering, binary plist,
 * wrapper, extra argument or another program is not our generated block and
 * returns `undefined`.
 */
function locateGeneratedProgramArguments(content: string, facts: LaunchdUnitFacts): { readonly oldEntry: string; readonly recordedBuild: string; readonly start: number; readonly end: number } | undefined {
  const decoded = decodeLaunchdPlist(content)
  const argv = decoded.ProgramArguments
  if (!Array.isArray(argv) || argv.length !== 2 || argv.some(value => typeof value !== 'string')) return undefined
  const [nodeValue, entryValue] = argv as [string, string]
  // The generated block always named the SAME node executable shape the
  // renderer used. Compare against the decoded semantic values, not bytes, so
  // legal XML entity encoding in the old file still matches.
  if (nodeValue !== facts.nodePath) return undefined
  if (!entryValue.endsWith(PRODUCT_ENTRY_SUFFIX)) return undefined
  const recordedBuild = decoded['X-DshPiTuiInstallBuild']
  if (typeof recordedBuild !== 'string' || !/^[0-9a-f]{64}$/u.test(recordedBuild)) return undefined
  // The lexical span must be the renderer's EXACT structure so the patch below
  // replaces only bytes this product wrote.
  const entryStart = content.indexOf(GENERATED_PROGRAM_ARGUMENTS_SPAN.head)
  if (entryStart < 0) return undefined
  const valueStart = entryStart + GENERATED_PROGRAM_ARGUMENTS_SPAN.head.length
  const midTail = '</string>\n    <string>'
  const firstTail = content.indexOf(midTail, valueStart)
  if (firstTail < 0) return undefined
  const secondStart = firstTail + midTail.length
  const tailStart = content.indexOf(GENERATED_PROGRAM_ARGUMENTS_SPAN.tail, secondStart)
  if (tailStart < 0) return undefined
  const end = tailStart + GENERATED_PROGRAM_ARGUMENTS_SPAN.tail.length
  const head = content.slice(entryStart, end)
  // Byte-exact structural proof: the span re-parsed by the native decoder must
  // return exactly the same two values with no other keys.
  if (head !== `  <key>ProgramArguments</key>\n  <array>\n    <string>${nodeValue}</string>\n    <string>${entryValue}</string>\n  </array>\n`) return undefined
  // No second ProgramArguments key may exist anywhere else (comments aside, a
  // duplicate would decode differently and was already refused above; the
  // lexical single-occurrence check keeps the patch span unambiguous).
  if (content.indexOf('  <key>ProgramArguments</key>', entryStart + 1) >= 0) return undefined
  return { oldEntry: entryValue, recordedBuild, start: entryStart, end }
}

/** Locate the product's exact generated `X-DshPiTuiInstallBuild` block. */
function locateGeneratedInstallBuild(content: string): { readonly start: number; readonly end: number } | undefined {
  const start = content.indexOf(GENERATED_INSTALL_BUILD_SPAN.head)
  if (start < 0) return undefined
  const valueStart = start + GENERATED_INSTALL_BUILD_SPAN.head.length
  const tailStart = content.indexOf(GENERATED_INSTALL_BUILD_SPAN.tail, valueStart)
  if (tailStart < 0) return undefined
  const end = tailStart + GENERATED_INSTALL_BUILD_SPAN.tail.length
  const block = content.slice(start, end)
  const value = block.slice(GENERATED_INSTALL_BUILD_SPAN.head.length, block.length - GENERATED_INSTALL_BUILD_SPAN.tail.length)
  if (!/^[0-9a-f]{64}$/u.test(value)) return undefined
  if (content.indexOf(GENERATED_INSTALL_BUILD_SPAN.head, start + 1) >= 0) return undefined
  return { start, end }
}

/**
 * The ONE bounded migration of an old PRODUCT-GENERATED plist fragment to the
 * current install. `inspect` is read-only and may run before a stop; `apply`
 * performs the atomic in-place replacement and is legal ONLY after the old
 * Host kernel identity is proven gone and the loaded job is proven booted out.
 *
 * The ONLY bytes ever modified are a PROVEN generated `ProgramArguments[1]`
 * (old installed entry -> the current stable named entry) and, when the
 * arguments actually migrate, the adjacent generated `X-DshPiTuiInstallBuild`
 * value. Provenance requires the old package to live under THIS Profile's own
 * `node_modules` layout and the recorded install-build identity to equal its
 * computed build identity. A user-customized argv, an external pin to another
 * Profile/store/build, a pruned old package,
 * a restructured XML, a binary plist or any other unrecognized shape is
 * preserved byte-for-byte and reported `user-managed`: the plist is then
 * executed exactly as the user wrote it and the resulting Host is authenticated
 * (or its real authentication/compatibility failure is reported).
 */
export function prepareOwnedLaunchdForCurrentInstall(
  facts: LaunchdUnitFacts,
  unit: OwnedLaunchdUnit,
  deps: LaunchdAdapterDeps,
  mode: 'inspect' | 'apply',
): LaunchdMigrationResult {
  // Both modes re-prove the captured identity first: apply must never patch a
  // file that changed since the caller captured it, and inspect must never
  // describe a stale snapshot as the current one.
  assertLaunchdFileIdentity(unit, facts, deps)
  // Prove the profile anchors (Label + three official env values). A plist of
  // another profile/scope is an identity refusal, not a migration decision.
  assertLaunchdProfileAnchors(facts, unit.content)
  const generated = locateGeneratedProgramArguments(unit.content, facts)
  if (generated === undefined) return { plan: { kind: 'no-op', reason: 'user-managed' } }
  // Only a PROVEN generated block needs the stable target; a user-customized
  // argv is never blocked by a profile layout that has no stable named entry.
  const namedEntry = resolveNamedLaunchdEntry(facts)
  if (generated.oldEntry === namedEntry) return { plan: { kind: 'no-op', reason: 'current' } }
  // Readable old package + recorded build identity is the ONLY provenance
  // authority; a pruned path or a user pin to another Profile/build stays
  // byte-for-byte user-managed.
  if (!proveGeneratedEntryForProfile(generated.oldEntry, facts, generated.recordedBuild)) {
    return { plan: { kind: 'no-op', reason: 'user-managed' } }
  }
  const plan: LaunchdMigrationPlan = { kind: 'migrate', namedEntry }
  if (mode === 'inspect') return { plan }
  // apply: re-read the named plist and re-prove nothing changed under us.
  const current = inspectOwnedLaunchdUnit(facts, deps)
  if (current.kind !== 'owned'
    || current.unit.filePath !== unit.filePath
    || current.unit.content !== unit.content
    || current.unit.device !== unit.device
    || current.unit.inode !== unit.inode) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile plist changed before the migration was applied')
  }
  const reGenerated = locateGeneratedProgramArguments(current.unit.content, facts)
  if (reGenerated === undefined || reGenerated.oldEntry !== generated.oldEntry) {
    return { plan: { kind: 'no-op', reason: 'user-managed' } }
  }
  let next = spliceString(current.unit.content, generated.start, generated.end, [
    '  <key>ProgramArguments</key>\n  <array>\n    <string>',
    encodePlistValue(facts.nodePath, 'node path'),
    '</string>\n    <string>',
    encodePlistValue(namedEntry, 'Host entry path'),
    '</string>\n  </array>\n',
  ].join(''))
  // The install-build metadata moves WITH the migrated entry; a build bump
  // without the path migration is worthless and is never written alone.
  const buildSpan = locateGeneratedInstallBuild(next)
  if (buildSpan !== undefined) {
    next = spliceString(next, buildSpan.start, buildSpan.end, [
      '  <key>X-DshPiTuiInstallBuild</key>\n  <string>',
      encodePlistValue(facts.buildId, 'install build'),
      '</string>\n',
    ].join(''))
  }
  // Native decode + `plutil -lint` double verification BEFORE any write: a
  // patched document that no native decoder accepts is never published.
  decodeLaunchdPlist(next)
  const written = replacePlistAtomic(current.unit.filePath, next)
  // Re-verify the file we just wrote and return the fresh unit so the caller's
  // later identity checks use the new (dev,ino,content).
  const verified = inspectOwnedLaunchdUnit(facts, deps)
  if (verified.kind !== 'owned' || verified.unit.content !== written) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the migrated plist could not be confirmed after the replacement')
  }
  const decoded = decodeLaunchdPlist(verified.unit.content)
  const argv = decoded.ProgramArguments
  if (!Array.isArray(argv) || argv.length !== 2 || argv[1] !== namedEntry) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the migrated plist does not decode to the stable named entry')
  }
  return { plan, unit: verified.unit }
}

/** Replace an exact byte span of one string. */
function spliceString(content: string, start: number, end: number, replacement: string): string {
  return content.slice(0, start) + replacement + content.slice(end)
}

/**
 * Atomically replace one owned plist file in its own directory with the
 * original file mode, through a same-directory temp file, native `plutil`
 * validation, `fsync` and `rename`. The target must still be a regular
 * non-symlink file; a replaced or vanished target is a hard refusal (never a
 * blind overwrite).
 */
function replacePlistAtomic(filePath: string, content: string): string {
  let originalMode: number
  try {
    const info = lstatSync(filePath)
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile plist is not a regular file for an in-place migration')
    }
    originalMode = info.mode & 0o777
  } catch (error) {
    if (error instanceof LocalScopeError) throw error
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile plist could not be re-read before the migration', error)
  }
  const tempPath = join(dirname(filePath), `.${basename(filePath)}.${String(process.pid)}.${randomUUID()}.tmp`)
  let fd: number | undefined
  try {
    fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, originalMode)
    fchmodSync(fd, originalMode)
    const buffer = Buffer.from(content, 'utf8')
    let offset = 0
    while (offset < buffer.length) offset += writeSync(fd, buffer, offset, buffer.length - offset)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    const lint = spawnSync('/usr/bin/plutil', ['-lint', '-s', '--', tempPath], { timeout: 5_000 })
    if (lint.error !== undefined || lint.status !== 0) {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the migrated plist failed the native lint before publication')
    }
    renameSync(tempPath, filePath)
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    try { unlinkSync(tempPath) } catch { /* the temp file may not exist */ }
    if (error instanceof LocalScopeError) throw error
    throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the migrated plist could not be installed atomically', error)
  }
  return content
}
