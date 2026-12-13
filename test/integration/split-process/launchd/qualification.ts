/**
 * Platform IO of the real current-user macOS launchd Process project.
 *
 * These helpers are deliberately narrow: the fixed `gui/<uid>` launchctl
 * channel for THIS run's own label, native plist decoding/editing through the
 * system `plutil`, real Darwin kernel identity reads and the bounded manager
 * state waits. The platform-neutral prompt/tool-result/authentication
 * primitives live in `test/support/split-native-process-qualification.ts`;
 * neither module owns a Scene, a Host, a reservation or cleanup.
 *
 * Evidence level: real current-user launchd GUI domain, real installed packed
 * CLI and Host processes, real Darwin kernel identities, real LaunchAgent
 * plists and real launchctl state.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { buildLaunchdLabel, launchdLogPaths, parseLaunchctlPrint } from '../../../../src/app/remote-process/local-host-launchd.ts'
import type { LaunchdLoadedService } from '../../../../src/app/remote-process/local-host-launchd.ts'
import { readKernelProcess } from '../../../../src/runtime/native-process/identity.ts'
// @ts-expect-error -- the repository's plain-JavaScript upgrade contract has no declaration file
import { serializeKernelIdentity } from '../../../support/split-upgrade-native-contract.mjs'

const LAUNCHCTL = '/bin/launchctl'
const PLUTIL = '/usr/bin/plutil'
const LAUNCHCTL_TIMEOUT_MS = 10_000
const PLUTIL_TIMEOUT_MS = 10_000
const OUTPUT_LIMIT_BYTES = 1024 * 1024

export interface LaunchdEnvironment {
  uid: number
  accountHome: string
}

export interface LaunchdCommandResult {
  status: number | null
  stdout: string
  stderr: string
}

/** The fixed label/path of one real installed profile LaunchAgent. */
export function launchdServiceTarget(environment: LaunchdEnvironment, scopeId: string): { label: string; plistPath: string } {
  const label = buildLaunchdLabel(scopeId)
  return { label, plistPath: join(environment.accountHome, 'Library', 'LaunchAgents', `${label}.plist`) }
}

/** The two fixed private launchd log sinks of one scope. */
export function launchdPrivateLogs(scopeDir: string): { stdout: string; stderr: string } {
  return launchdLogPaths(scopeDir)
}

/** ONE real `launchctl` invocation of THIS run's own label/domain. */
export function launchctl(args: string[]): LaunchdCommandResult {
  const result = spawnSync(LAUNCHCTL, args, {
    encoding: 'utf8',
    timeout: LAUNCHCTL_TIMEOUT_MS,
    maxBuffer: OUTPUT_LIMIT_BYTES,
  })
  if (result.error !== undefined) throw result.error
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/**
 * Query one exact label through the same native parser the product uses.
 * Exit 113 is the confirmed not-loaded answer; any other failure is NOT an
 * absence and is reported as unknown.
 */
export function launchdJob(environment: LaunchdEnvironment, label: string): LaunchdLoadedService | 'not-loaded' | 'unknown' {
  const result = launchctl(['print', `gui/${String(environment.uid)}/${label}`])
  if (result.status === 113) return 'not-loaded'
  if (result.status !== 0) return 'unknown'
  const service = parseLaunchctlPrint(result.stdout)
  return service === undefined ? 'unknown' : service
}

/** One real launchctl bootstrap of a run-owned plist. */
export function bootstrapLaunchdJob(environment: LaunchdEnvironment, plistPath: string): LaunchdCommandResult {
  return launchctl(['bootstrap', `gui/${String(environment.uid)}`, plistPath])
}

/** One real launchctl bootout of an exact verified job. */
export function bootoutLaunchdJob(environment: LaunchdEnvironment, label: string): LaunchdCommandResult {
  return launchctl(['bootout', `gui/${String(environment.uid)}/${label}`])
}

/** Bounded wait for one exact manager state. */
export async function waitForLaunchdJob(
  environment: LaunchdEnvironment,
  label: string,
  predicate: (service: LaunchdLoadedService | 'not-loaded') => boolean,
  waitLabel: string,
  timeoutMs = 60_000,
): Promise<LaunchdLoadedService | 'not-loaded'> {
  const started = Date.now()
  for (;;) {
    const state = launchdJob(environment, label)
    if (state !== 'unknown' && predicate(state)) return state
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${waitLabel}: the launchd job did not settle within ${String(timeoutMs)}ms (${state === 'unknown' ? 'unknown' : state})`)
    }
    await sleep(100)
  }
}

/** The native plist decoding through `plutil`; structural input fails closed. */
export function decodePlist(plistPath: string): Record<string, any> {
  const result = spawnSync(PLUTIL, ['-convert', 'json', '-o', '-', '--', plistPath], {
    encoding: 'utf8',
    timeout: PLUTIL_TIMEOUT_MS,
    maxBuffer: OUTPUT_LIMIT_BYTES,
  })
  if (result.error !== undefined || result.status !== 0 || typeof result.stdout !== 'string' || result.stdout.trim() === '') {
    throw new Error(`the native plist decoder rejected ${plistPath}`)
  }
  const parsed = JSON.parse(result.stdout) as unknown
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`the plist root is not a dictionary: ${plistPath}`)
  }
  return parsed as Record<string, any>
}

/** One exact owned-plist byte/mode/identity snapshot. */
export interface PlistSnapshot {
  readonly path: string
  readonly text: string
  readonly bytes: Buffer
  readonly mode: number
  readonly device: string
  readonly inode: string
  readonly uid: number
  readonly sha256: string
}

/**
 * Snapshot one real LaunchAgent plist: regular, non-symlink, current-user.
 * The identity fields are the ones the accepted §3.4 edit boundary re-proves
 * immediately before every direct test mutation.
 */
export function plistSnapshot(plistPath: string): PlistSnapshot {
  const info = lstatSync(plistPath)
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`${plistPath}: the run-owned plist is not a regular non-symlink file`)
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (typeof uid === 'number' && info.uid !== uid) {
    throw new Error(`${plistPath}: the run-owned plist is not owned by the current uid`)
  }
  const bytes = readFileSync(plistPath)
  return {
    path: plistPath,
    text: bytes.toString('utf8'),
    bytes,
    mode: info.mode & 0o7777,
    device: String(info.dev),
    inode: String(info.ino),
    uid: info.uid,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

/**
 * Re-prove the exact owned file captured by `snapshot` immediately before a
 * synchronous edit/restore batch. A replaced, rewritten, retagged or chmodded
 * file is refused instead of being mutated.
 */
export function assertOwnedPlistCurrent(snapshot: PlistSnapshot): void {
  const current = plistSnapshot(snapshot.path)
  if (current.device !== snapshot.device
    || current.inode !== snapshot.inode
    || current.sha256 !== snapshot.sha256
    || current.mode !== snapshot.mode) {
    throw new Error(`${snapshot.path}: the run-owned plist changed before the mutation`)
  }
}

/** A real absence proof: ENOENT only; any other entry is a failure. */
export function assertPathAbsent(path: string): void {
  try {
    lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  throw new Error(`${path}: expected the path to be absent`)
}

/** Write run-owned plist content with the product's fixed 0600 mode. */
export function writePlist(plistPath: string, content: string, mode = 0o600): void {
  writeFileSync(plistPath, content, { mode })
  chmodSync(plistPath, mode)
}

/** Whether a path is a regular, non-symlink file with the fixed mode. */
export function regularFileMode(path: string): number | undefined {
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.isSymbolicLink()) return undefined
    return info.mode & 0o7777
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** One native `plutil -insert`/`-replace` mutation, failing on any rejection. */
export function plutil(path: string, args: string[]): void {
  const result = spawnSync(PLUTIL, [...args, '--', path], {
    encoding: 'utf8',
    timeout: PLUTIL_TIMEOUT_MS,
    maxBuffer: OUTPUT_LIMIT_BYTES,
  })
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`plutil ${args.join(' ')} failed (${String(result.status)}): ${(result.stderr ?? '').slice(-800)}`)
  }
}

/** The native plist syntax lint of one run-owned file. */
export function lintPlist(plistPath: string): void {
  const result = spawnSync(PLUTIL, ['-lint', '-s', '--', plistPath], {
    encoding: 'utf8',
    timeout: PLUTIL_TIMEOUT_MS,
    maxBuffer: OUTPUT_LIMIT_BYTES,
  })
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`the native plist lint rejected ${plistPath}: ${(result.stderr ?? '').slice(-800)}`)
  }
}

/** Append one XML comment without rewriting any key/value (user-edit stimulus). */
export function appendPlistComment(plistPath: string, comment: string): void {
  const text = readFileSync(plistPath, 'utf8')
  const at = text.lastIndexOf('</plist>')
  if (at < 0) throw new Error(`${plistPath}: the plist has no closing element`)
  writePlist(plistPath, `${text.slice(0, at)}<!-- ${comment} -->\n${text.slice(at)}`)
}

/** The current exact Darwin kernel identity and real uid of one live PID. */
export function currentDarwinKernelIdentity(pid: number): { birth: string; uid: number } {
  const observation = readKernelProcess(pid)
  if (observation.kind !== 'alive') throw new Error(`PID ${String(pid)} is not a live kernel process`)
  if (observation.identity.platform !== 'darwin') throw new Error(`PID ${String(pid)} is not a Darwin kernel identity`)
  return { birth: serializeKernelIdentity(observation.identity), uid: observation.identity.uid }
}

/** The Darwin kernel birth (serialized exactly like the native receipts). */
export function kernelBirth(pid: number): string {
  return currentDarwinKernelIdentity(pid).birth
}

/** Whether the exact captured kernel process is still alive. */
export function kernelState(pid: number, birth: string): 'alive' | 'gone' | 'different' | 'unknown' {
  const observation = readKernelProcess(pid)
  if (observation.kind === 'gone') return 'gone'
  if (observation.kind !== 'alive') return 'unknown'
  return serializeKernelIdentity(observation.identity) === birth ? 'alive' : 'different'
}

/** Wait until one exact kernel process is proven gone or replaced. */
export async function waitForKernelTerminal(
  pid: number,
  birth: string,
  label: string,
  timeoutMs = 60_000,
): Promise<'gone' | 'different'> {
  const started = Date.now()
  for (;;) {
    const state = kernelState(pid, birth)
    if (state === 'gone' || state === 'different') return state
    if (state === 'unknown') throw new Error(`${label}: the kernel identity of PID ${String(pid)} is unverifiable`)
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: PID ${String(pid)} is still the captured kernel process`)
    await sleep(50)
  }
}

/** One bounded section of the real `daemon logs` output. */
export function launchdLogSection(stdout: string, section: 'launchd stdout' | 'launchd stderr'): string | undefined {
  const header = `[dsh-pi-tui daemon: ${section}]\n`
  const start = stdout.indexOf(header)
  if (start < 0) return undefined
  const bodyStart = start + header.length
  const next = stdout.indexOf('\n[dsh-pi-tui daemon: ', bodyStart)
  return stdout.slice(bodyStart, next === -1 ? undefined : next)
}

/** The decoded EnvironmentVariables dictionary of one run-owned plist. */
export function plistEnvironment(plistPath: string): Record<string, string> {
  const decoded = decodePlist(plistPath)
  const environment = decoded.EnvironmentVariables
  if (environment === null || typeof environment !== 'object' || Array.isArray(environment)) {
    throw new Error(`${plistPath}: the plist carries no EnvironmentVariables dictionary`)
  }
  return environment as Record<string, string>
}
