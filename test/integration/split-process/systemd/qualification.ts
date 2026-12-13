/**
 * Platform IO of the real Linux systemd Process project.
 *
 * These helpers are deliberately narrow: platform admission, the fixed
 * `systemctl --user` channel for THIS run's own unit, Linux kernel identity
 * reads and the fixed `[Service]` environment rendering. The platform-neutral
 * prompt/tool-result/authentication primitives live in
 * `test/support/split-native-process-qualification.ts`; neither module owns a
 * Scene, a Host, a unit reservation or cleanup.
 *
 * Evidence level: real current-user systemd manager, real installed packed CLI
 * and Host processes, real kernel identities and durable Session logs.
 */

import { spawnSync } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { readKernelProcess } from '../../../../src/runtime/native-process/identity.ts'
import { parseStatusFields } from '../../../support/split-native-process-qualification.ts'

export const NATIVE_MANAGED_HOST_FLAG = 'SPLIT_PROCESS_MANAGED_HOST_ISOLATED'

export interface SystemdEnvironment {
  accountHome: string
  runtimeDir: string
  uid: number
}

export function failEnvironment(message: string): never {
  const error = new TypeError(`NATIVE_SYSTEMD_USER_ENV_UNAVAILABLE: ${message}`)
  Object.assign(error, { code: 'NATIVE_SYSTEMD_USER_ENV_UNAVAILABLE' })
  throw error
}

function failInput(message: string): never {
  const error = new TypeError(`INPUT_UNQUALIFIED: ${message}`)
  Object.assign(error, { code: 'INPUT_UNQUALIFIED' })
  throw error
}

/**
 * The real current-user manager admission: Linux, a real non-root uid, the
 * explicit scoped opt-in, the user runtime directory/bus and a real
 * `systemctl --user` answer BEFORE any Scene resource exists.
 */
export function requireSystemdEnvironment(): SystemdEnvironment {
  if (process.platform !== 'linux') failEnvironment(`platform ${process.platform} is not Linux`)
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (typeof uid !== 'number' || !Number.isInteger(uid) || uid <= 0) {
    failEnvironment('a real non-root uid is required')
  }
  if (process.env[NATIVE_MANAGED_HOST_FLAG] !== '1') {
    failEnvironment(`${NATIVE_MANAGED_HOST_FLAG} must be 1`)
  }
  let accountHome: string
  try {
    accountHome = realpathSync(userInfo().homedir)
  } catch (error) {
    failEnvironment(`the real account home cannot be resolved (${(error as NodeJS.ErrnoException).code ?? 'UNKNOWN'})`)
  }
  const runtimeDir = `/run/user/${String(uid)}`
  let runtimeInfo
  try {
    runtimeInfo = lstatSync(runtimeDir)
  } catch (error) {
    failEnvironment(`the real systemd user runtime directory is unavailable (${(error as NodeJS.ErrnoException).code ?? 'UNKNOWN'})`)
  }
  if (!runtimeInfo.isDirectory() || runtimeInfo.isSymbolicLink() || runtimeInfo.uid !== uid) {
    failEnvironment('the real systemd user runtime directory is unavailable')
  }
  const environment = { accountHome, runtimeDir, uid }
  const probe = spawnSync('/usr/bin/systemctl', [
    '--user', '--no-pager', '--no-ask-password', 'show-environment',
  ], { encoding: 'utf8', timeout: 15_000, env: systemdEnv(environment) })
  if (probe.error !== undefined || probe.status !== 0) {
    failEnvironment('systemctl --user show-environment did not succeed')
  }
  return environment
}

export function systemdEnv(environment: SystemdEnvironment): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_RUNTIME_DIR: environment.runtimeDir }
  const busPath = join(environment.runtimeDir, 'bus')
  let busInfo
  try {
    busInfo = lstatSync(busPath)
  } catch {
    busInfo = undefined
  }
  if (busInfo !== undefined && !busInfo.isSymbolicLink() && busInfo.isSocket() && busInfo.uid === environment.uid) {
    env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${busPath}`
  } else {
    delete env.DBUS_SESSION_BUS_ADDRESS
  }
  return env
}

/** ONE real `systemctl --user` invocation of THIS run's own unit. */
export function systemctlUser(args: string[], environment: SystemdEnvironment): { stdout: string; stderr: string; status: number | null } {
  const result = spawnSync('/usr/bin/systemctl', [
    '--user', '--no-pager', '--no-ask-password', ...args,
  ], { encoding: 'utf8', timeout: 15_000, env: systemdEnv(environment) })
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', status: result.status }
}

/** The run-owned unit file path under the real account home. */
export function unitFilePath(environment: SystemdEnvironment, unitName: string): string {
  return join(environment.accountHome, '.config', 'systemd', 'user', unitName)
}

export interface UnitStateFacts {
  loadState: string
  activeState: string
  mainPid: number
  unitFileState: string
}

/** One real manager observation of THIS run's unit. */
export function observeUnitState(environment: SystemdEnvironment, unitName: string, label: string): UnitStateFacts {
  const result = systemctlUser([
    'show', unitName, '-p', 'LoadState', '-p', 'ActiveState', '-p', 'MainPID', '-p', 'UnitFileState',
  ], environment)
  if (result.status !== 0) throw new Error(`${label}: systemctl --user show failed: ${result.stderr.slice(-800)}`)
  const fields = parseStatusFields(result.stdout)
  return {
    loadState: String(fields.LoadState ?? ''),
    activeState: String(fields.ActiveState ?? ''),
    mainPid: Number(fields.MainPID ?? '0'),
    unitFileState: String(fields.UnitFileState ?? ''),
  }
}

/** Wait for the real manager to report one expected transition. */
export async function waitForUnitState(
  environment: SystemdEnvironment,
  unitName: string,
  predicate: (facts: UnitStateFacts) => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<UnitStateFacts> {
  const started = Date.now()
  for (;;) {
    const facts = observeUnitState(environment, unitName, label)
    if (predicate(facts)) return facts
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the manager state did not settle within ${String(timeoutMs)}ms: ${JSON.stringify(facts)}`)
    }
    await sleep(100)
  }
}

/** The Linux kernel birth (serialized exactly like the receipts) of one live PID. */
export function kernelBirth(pid: number): string {
  const observation = readKernelProcess(pid)
  if (observation.kind !== 'alive') throw new Error(`PID ${String(pid)} is not a live kernel process`)
  const identity = observation.identity
  if (identity.platform !== 'linux') throw new Error(`PID ${String(pid)} is not a Linux kernel identity`)
  return `linux:${identity.startTicks}`
}

/** Whether the exact captured kernel process is still alive. */
export function kernelState(pid: number, birth: string): 'alive' | 'gone' | 'different' | 'unknown' {
  const observation = readKernelProcess(pid)
  if (observation.kind === 'gone') return 'gone'
  if (observation.kind !== 'alive') return 'unknown'
  const identity = observation.identity
  if (identity.platform !== 'linux') return 'unknown'
  if (`linux:${identity.startTicks}` !== birth) return 'different'
  return identity.state === 'Z' || identity.state === 'X' || identity.state === 'x' ? 'gone' : 'alive'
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

/** The fixed `[Service]` drop-in body for the run-owned test environment. */
export function renderSystemdEnvironment(environment: Record<string, string>): string {
  const lines = ['[Service]']
  for (const [key, value] of Object.entries(environment)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
      failInput(`environment key ${key} is not a systemd-safe name`)
    }
    lines.push(`Environment="${key}=${value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')}"`)
  }
  return `${lines.join('\n')}\n`
}
