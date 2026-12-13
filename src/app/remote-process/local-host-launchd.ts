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
 * `RunAtLoad=false` and `KeepAlive=false` are deliberate. A FRESH definition
 * created with the explicit `daemon install --autostart` opt-in instead asks
 * launchd to start the Host at login and to restart it after an abnormal exit;
 * the product never rewrites those keys in an existing same-owner plist.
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
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { LocalScopeError } from './local-scope.ts'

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

/** The validated profile ownership/binding facts one LaunchAgent can be read with. */
export interface LaunchdProfileFacts {
  readonly dshHome: string
  /** The private profile scope run directory (`<dshHome>/run/dsh-pi-tui/<scopeId>`). */
  readonly scopeDir: string
  readonly profileRealpath: string
  readonly profile: string
  readonly scopeId: string
}

/** The validated installed facts one NEW LaunchAgent plist is rendered from. */
export interface LaunchdUnitFacts extends LaunchdProfileFacts {
  readonly nodePath: string
  readonly hostEntryPath: string
  readonly dshAnchor: string
}

/**
 * The creation mode of ONE FRESH LaunchAgent. It never applies to an existing
 * user definition: an owned plist is always reused byte-for-byte.
 */
export interface LaunchdCreateOptions {
  /**
   * Opt this NEW plist in to launchd login startup and failure recovery:
   * `RunAtLoad=true` starts the Host when the job is loaded (login/bootstrap),
   * and `KeepAlive={SuccessfulExit:false}` restarts it after an abnormal exit
   * (launchd also runs it once on load for that key). The product default
   * keeps both off; launchd remains the authority for the actual schedule.
   */
  readonly autostart?: boolean
}

/** The one installed plist of a profile scope. */
export interface OwnedLaunchdUnit {
  readonly label: string
  /** The named `<account-home>/Library/LaunchAgents/<label>.plist` path. */
  readonly filePath: string
  /** The canonical target of the named path. */
  readonly resolvedPath: string
  readonly content: string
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

/** One parsed `launchctl print gui/<uid>/<label>` observation. */
export interface LaunchdLoadedService {
  readonly type: string
  readonly path: string
  readonly state: string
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
export function renderLaunchdPlist(facts: LaunchdUnitFacts, options: LaunchdCreateOptions = {}): string {
  const autostart = options.autostart === true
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
    ...(autostart ? ['  <true/>'] : ['  <false/>']),
    '  <key>KeepAlive</key>',
    ...(autostart
      ? ['  <dict>', '    <key>SuccessfulExit</key>', '    <false/>', '  </dict>']
      : ['  <false/>']),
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
 * path. The caller uses it ONLY when creating a FRESH plist; existing plists
 * are never rewritten. The path must resolve to the very same physical file
 * the official facts named, and the nearest manifest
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
 * Prove the installed plist's PROFILE BINDING before `bootstrap`.
 *
 * The native plist decoder is the authority for the top-level semantics: XML
 * comments, character references, CDATA and tag whitespace all normalize to the
 * same keys/values. Only the facts that bind the job to THIS profile are
 * checked: `DSH_HOME` and `SPLIT_PROCESS_PROFILE`. `SPLIT_PROCESS_DSH_ANCHOR`
 * and every other runtime directive — `ProgramArguments`, `WorkingDirectory`,
 * log sinks, `RunAtLoad`, `KeepAlive`, triggers, extra environment keys and
 * comments — belong to the user and launchd, and are executed as written; the
 * caller proves the resulting Host through the official authentication.
 */
export function assertLaunchdProfileBinding(facts: LaunchdProfileFacts, content: string): void {
  const reject = (reason: string): never => {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', `launchd: the profile plist has a changed profile launch binding (${reason}); refusing to bootstrap it`)
  }
  const root = decodeLaunchdPlist(content)
  const environment = root.EnvironmentVariables
  if (environment === null || typeof environment !== 'object' || Array.isArray(environment)) reject('EnvironmentVariables')
  const env = environment as Record<string, unknown>
  const expectedEnvironment: Readonly<Record<string, string>> = {
    DSH_HOME: facts.dshHome,
    SPLIT_PROCESS_PROFILE: facts.profile,
  }
  for (const [key, value] of Object.entries(expectedEnvironment)) {
    if (env[key] !== value) reject(`EnvironmentVariables.${key}`)
  }
}

/** Verify the native top-level identity of one owned LaunchAgent. */
function inspectLaunchdIdentity(content: string, facts: LaunchdProfileFacts, label: string): void {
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
  inspectLaunchdIdentity(file.content, facts, label)
  return {
    kind: 'owned',
    unit: { label, filePath, ...file },
  }
}

/** Re-prove one owned plist's captured file identity before a mutation. */
function assertLaunchdFileIdentity(unit: OwnedLaunchdUnit): void {
  const current = readLaunchdFileIdentity(unit.filePath)
  if (current.resolvedPath !== unit.resolvedPath
    || current.pathDevice !== unit.pathDevice
    || current.pathInode !== unit.pathInode
    || current.device !== unit.device
    || current.inode !== unit.inode
    || current.content !== unit.content) {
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
  const environmentLines = readLaunchctlBlock(lines, 'environment')
  if (type === undefined || path === undefined || state === undefined || state === ''
    || environmentLines === undefined) return undefined
  if (type !== 'LaunchAgent' || !path.startsWith('/')) return undefined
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
 * bootstrapped from THIS profile's verified LaunchAgent plist and bound to
 * this same profile?
 *
 * YES requires `service.type === 'LaunchAgent'`, the printed `path` to be the
 * canonical target of the verified plist (a lexical alias is admitted only
 * while it resolves to the same real file), and `DSH_HOME` /
 * `SPLIT_PROCESS_PROFILE` to match this profile. `SPLIT_PROCESS_DSH_ANCHOR`
 * and everything else — program, arguments, working directory, log sinks,
 * `RunAtLoad`/`KeepAlive`, extra environment keys — is startup configuration
 * and is NOT service identity. This is NEVER Host readiness and NEVER a PID
 * authorization: the caller separately proves the real PID against the
 * authenticated Host or kernel identity.
 */
export function launchdServiceMatches(
  facts: LaunchdProfileFacts,
  unit: OwnedLaunchdUnit,
  service: LaunchdLoadedService,
): boolean {
  if (service.type !== 'LaunchAgent') return false
  if (service.path === unit.resolvedPath) return sameLaunchdProfileBinding(facts, service)
  // launchd may print a lexical alias of the same canonical target; admit it
  // only while the alias resolves to the very same real file as the captured
  // plist identity, never to another same-named path.
  try {
    return realpathSync(service.path) === unit.resolvedPath && sameLaunchdProfileBinding(facts, service)
  } catch {
    return false
  }
}

/** The profile routing bindings of one loaded job environment. */
function sameLaunchdProfileBinding(facts: LaunchdProfileFacts, service: LaunchdLoadedService): boolean {
  return service.environment.DSH_HOME === facts.dshHome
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
 * restarts a job and creates no profile runtime scope for a plain install; only
 * a FRESH definition requested with `autostart` prepares the private scope
 * (through the caller's fresh facts supplier) and the default log sinks before
 * the plist is published.
 */
export async function installLaunchdUnit(
  facts: LaunchdProfileFacts,
  deps: LaunchdAdapterDeps = {},
  /** Command-local strict supplier, invoked ONLY for a fresh plist. */
  strictFacts?: () => LaunchdUnitFacts,
  /** The creation mode of a FRESH plist; an existing plist is always reused. */
  options: LaunchdCreateOptions = {},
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
    // An owned same-profile plist is reused byte-for-byte.
    return { label, filePath: existing.unit.filePath, created: false }
  }
  // A FRESH plist uses the STABLE named entry below the official profile
  // directory, so an official profile package upgrade does not orphan the
  // generated path. This is the only place the named entry is resolved for a
  // new file; existing owned plists are never rewritten here.
  const full = 'nodePath' in facts && 'hostEntryPath' in facts && 'dshAnchor' in facts
    ? facts as LaunchdUnitFacts
    : strictFacts?.()
  if (full === undefined) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: a fresh plist requires the current Node and Host entry facts')
  }
  const content = renderLaunchdPlist({ ...full, hostEntryPath: resolveNamedLaunchdEntry(full) }, options)
  if (options.autostart === true) {
    // The fresh facts supplier has already created/proven the private profile
    // scope. The default launchd log sinks are real inputs of the opt-in job,
    // so they are prepared BEFORE the definition is published; a failed
    // preparation publishes no plist and keeps the retained history.
    ensureLaunchdLogFiles(full)
  }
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
 * Does one loaded observation already satisfy a start REQUEST?
 *
 * A real `pid` or launchd's own `spawn scheduled` transition means the manager
 * has already accepted the launch. Neither is Host readiness — the caller's
 * authenticated wait owns that verdict — so this only prevents a second
 * destructive transition.
 */
function launchdStartRequested(service: LaunchdLoadedService): boolean {
  return service.pid !== undefined || service.state === 'spawn scheduled'
}

/**
 * Start the installed job through launchd only: prove the captured file
 * identity and the profile launch anchors, inspect the current service,
 * refuse a foreign loaded definition, reload a verified IDLE loaded job from
 * the current on-disk user plist (launchd's `kickstart` reuses the cached
 * bootstrap definition, which may predate a user edit), `bootstrap` exactly
 * once when the job is not loaded, then `kickstart` exactly once only when the
 * job is still provably idle. A real PID or launchd's own `spawn scheduled`
 * transition is already an accepted start request: the caller waits for the
 * authenticated Host instead of mutating the job again. The USER-OWNED
 * definition is executed as written:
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
  assertLaunchdFileIdentity(unit)
  // Prove only the profile launch binding (`DSH_HOME` and
  // `SPLIT_PROCESS_PROFILE`). Everything else in the plist is the user's
  // launchd configuration and is executed by launchd exactly as written.
  assertLaunchdProfileBinding(facts, unit.content)
  let observed = await inspectLaunchdService(unit, deps)
  if (observed.kind === 'unknown') {
    throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the loaded job state is not recognizable; refusing to start')
  }
  if (observed.kind === 'loaded') {
    if (!launchdServiceMatches(facts, unit, observed.service)) {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the loaded job does not match this profile plist; run daemon uninstall before reinstalling')
    }
    // A launchd-confirmed spawn request is not idle: the caller waits for the
    // real authenticated Host instead of bootout/bootstrap/kickstart again.
    if (launchdStartRequested(observed.service)) return
    // A PID-less loaded job is the IDLE cached definition. `kickstart` would
    // execute that cached definition even when the user edited the on-disk
    // plist; only a transition that is not provably idle is refused.
    if (observed.service.state !== 'not running') {
      throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the loaded job is in an unconfirmed state; refusing to start')
    }
    await stopLaunchdService(facts, unit, deps)
  }
  // Not loaded: prepare the private sinks BEFORE launchd opens them, then
  // bootstrap exactly once from the verified plist path.
  ensureLaunchdLogFiles(facts)
  assertLaunchdFileIdentity(unit)
  const launchctl = deps.launchctl ?? runLaunchctl
  const bootstrap = await launchctl(['bootstrap', `gui/${String(uid)}`, unit.filePath])
  if (bootstrap.kind !== 'exited' || bootstrap.code !== 0) {
    // A concurrent Client may have bootstrapped the same label first. Admit it
    // only when the current service is genuinely this profile's job.
    const raced = await inspectLaunchdService(unit, deps)
    if (raced.kind !== 'loaded' || !launchdServiceMatches(facts, unit, raced.service)) {
      throw launchctlFailure(bootstrap, 'bootstrap')
    }
    if (launchdStartRequested(raced.service)) return
    if (raced.service.state !== 'not running') {
      throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the bootstrapped job is in an unconfirmed state; refusing to start')
    }
    assertLaunchdFileIdentity(unit)
    await kickstartLaunchdJob(unit, deps)
    return
  }
  observed = await inspectLaunchdService(unit, deps)
  if (observed.kind !== 'loaded' || !launchdServiceMatches(facts, unit, observed.service)) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the bootstrapped job is not this profile plist')
  }
  if (launchdStartRequested(observed.service)) return
  if (observed.service.state !== 'not running') {
    throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the bootstrapped job is in an unconfirmed state; refusing to start')
  }
  assertLaunchdFileIdentity(unit)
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

/** Synchronous terminal-proof capture run after final inspection and before `bootout`. */
export type LaunchdStopCapture = (final: LaunchdServiceObservation) => () => Promise<void>

/**
 * Stop the verified profile job through `bootout` only. `bootout` is a shutdown
 * REQUEST, not proof of process exit: when `capture` is supplied (explicit
 * native stop/restart/uninstall), its returned terminal verification closure is
 * awaited after the manager settles. When `capture` is omitted (only the
 * ordinary idle-reload path in `startLaunchdService`), only a provably
 * PID-less `not running` or `not-loaded` job is admitted. A loaded job that
 * does not match the current profile plist is never booted out.
 */
export async function stopLaunchdService(
  facts: LaunchdProfileFacts,
  unit: OwnedLaunchdUnit,
  deps: LaunchdAdapterDeps = {},
  capture?: LaunchdStopCapture,
): Promise<{ readonly stopped: boolean }> {
  const observed = await inspectLaunchdService(unit, deps)
  if (observed.kind === 'unknown') {
    throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the loaded job state is not recognizable; refusing to stop')
  }
  if (observed.kind === 'loaded' && !launchdServiceMatches(facts, unit, observed.service)) {
    throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the loaded job does not match this profile plist; refusing to stop an unknown process')
  }
  const waitTerminal = capture?.(observed)
  if (observed.kind === 'loaded') {
    if (observed.service.pid !== undefined) {
      if (observed.service.state !== 'running') {
        throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the loaded job has a process in an unconfirmed state; refusing to stop')
      }
    } else {
      if (observed.service.state === 'running') {
        throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the loaded job reports running without a PID; refusing to stop')
      }
      if (observed.service.state !== 'spawn scheduled' && observed.service.state !== 'not running') {
        throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', `launchd: the loaded job is in an unconfirmed state (${observed.service.state === '' ? 'unknown' : observed.service.state}); refusing to stop`)
      }
    }
    if (capture === undefined && (observed.service.pid !== undefined || observed.service.state !== 'not running')) {
      throw new LocalScopeError(
        'HOST_MANAGER_UNIT_CONFLICT',
        observed.service.state === 'spawn scheduled'
          ? 'launchd: the loaded job is starting without a verifiable PID; refusing to stop'
          : 'launchd: the loaded job has a process but no explicit stop capture authorizes unloading it; refusing to stop',
      )
    }
  }
  if (observed.kind === 'not-loaded') {
    await waitTerminal?.()
    return { stopped: false }
  }
  const stopped = observed.service.pid !== undefined
  assertLaunchdFileIdentity(unit)
  const uid = effectiveUid(deps)
  const launchctl = deps.launchctl ?? runLaunchctl
  const result = await launchctl(['bootout', `gui/${String(uid)}/${unit.label}`])
  if (result.kind !== 'exited' || (result.code !== 0 && result.code !== 3)) {
    throw launchctlFailure(result, 'bootout')
  }
  try {
    await waitForLaunchdJobRemoved(unit, deps)
  } catch (error) {
    if (error instanceof LocalScopeError) {
      throw new LocalScopeError(error.code, `launchd: bootout may already be committed; final verification failed. Run daemon status before retrying. ${error.message}`, error)
    }
    throw error
  }
  await waitTerminal?.()
  return { stopped }
}

/**
 * Remove ONE verified profile plist and, only when it is loaded from THIS exact
 * file, the verified job after its manager and process terminal proofs succeed.
 * An independent Host, Sessions, Workspace, credentials, `host.log` and the
 * launchd private logs are never removed.
 */
export async function uninstallLaunchdUnit(
  facts: LaunchdProfileFacts,
  unit: OwnedLaunchdUnit,
  deps: LaunchdAdapterDeps = {},
  capture: LaunchdStopCapture,
): Promise<{ readonly stopped: boolean }> {
  const stopResult = await stopLaunchdService(facts, unit, deps, capture)
  assertLaunchdFileIdentity(unit)
  try {
    unlinkSync(unit.filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new LocalScopeError('HOST_MANAGER_UNIT_CONFLICT', 'launchd: the profile plist vanished during uninstall')
    }
    throw new LocalScopeError('HOST_MANAGER_START_FAILED', 'launchd: the profile plist could not be removed', error)
  }
  return stopResult
}
