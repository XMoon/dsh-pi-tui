/**
 * Windows login-only Task Scheduler adapter (DS-08).
 *
 * This module owns exactly ONE Windows login-startup route: one native
 * Scheduled Task in the root `\` folder that starts the existing public
 * `daemon start` CLI at the current user's logon. It is NOT Host supervision:
 * it never observes readiness, never restarts after an abnormal exit, and it
 * never becomes a second Host/Session/Agent/Writer authority. The Host remains
 * the only business owner and the existing Event/held-handle stop path is
 * unchanged.
 *
 * The task definition is the ONLY persistent authority. There is no marker
 * file, receipt, registry or shadow state: the exact task name, description
 * and current-user principal SID are the ownership metadata of the one native
 * task, and a fresh task is created with COM `TASK_CREATE` (create-only, no
 * overwrite). The adapter talks to the same system Task Scheduler service
 * through system Windows PowerShell; no schtasks/cmdlet fallback, no WMI, no
 * admin and no stored password.
 *
 * @module app/remote-process/local-host-windows-login
 */

import { execFile } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, dirname, join, posix, sep } from 'node:path'
import { installedDshManifest, readManifestObject } from '../../runtime/native-process/installed-dsh.ts'
import { win32CurrentTokenSid, win32SystemDirectory } from '../../runtime/native-process/win32.ts'
import { LocalScopeError, type LocalScopeIdentity } from './local-scope.ts'

/** The deterministic task-name prefix; the full scope id is the suffix. */
const WINDOWS_LOGIN_TASK_PREFIX = 'dsh-pi-tui-login-'
/** The exact description metadata; the full scope id is the suffix. */
const WINDOWS_LOGIN_DESCRIPTION_PREFIX = 'dsh-pi-tui login-only scope='
/** Bound on one system-PowerShell invocation. */
const WINDOWS_LOGIN_TIMEOUT_MS = 15_000
/** Hard cap on captured PowerShell output. */
const WINDOWS_LOGIN_MAX_OUTPUT_BYTES = 64 * 1024
/** The fixed COM state values used by the idle-unregister admission. */
const TASK_STATE_DISABLED = 1
const TASK_STATE_READY = 3
/** The exact Task Scheduler COM not-found HRESULT. */
const TASK_NOT_FOUND_HRESULT = '0x80070002'
/** The only supported official DSH CLI entry inside the installed package. */
const OFFICIAL_DSH_BIN = 'lib/bin.js'
/** Safe operator hint for a possibly-committed uninstall. */
const WINDOWS_UNINSTALL_UNCERTAIN = 'the Task Scheduler uninstall may already be committed; inspect the native Task Scheduler task before deciding'

/** The structural Profile facts this adapter consumes (never guessed paths). */
export interface WindowsLoginProfile {
  readonly name: string
  readonly dir: string
  readonly home: string
  readonly installAnchor: string
  readonly packageRoot: string
  readonly dshVersion: string
}

/** One native Task Scheduler identity read back from the system service. */
export interface WindowsLoginTaskIdentity {
  readonly name: string
  readonly path: string
  readonly description: string
  readonly principalUserId: string
  readonly principalSid: string | undefined
  readonly state: number
}

/** One read-only exact-task inspection. */
export type WindowsLoginInspection =
  | { readonly kind: 'absent'; readonly hresult: string }
  | { readonly kind: 'owned'; readonly taskName: string; readonly identity: WindowsLoginTaskIdentity }
  | { readonly kind: 'foreign'; readonly taskName: string; readonly identity: WindowsLoginTaskIdentity }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'os-failure'; readonly reason: string }

/** One explicit login-task install attempt (create-only). */
export type WindowsLoginCreateResult =
  | { readonly kind: 'created'; readonly taskName: string; readonly identity: WindowsLoginTaskIdentity }
  | { readonly kind: 'reused'; readonly taskName: string; readonly identity: WindowsLoginTaskIdentity }
  | { readonly kind: 'foreign'; readonly taskName: string; readonly identity: WindowsLoginTaskIdentity }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'os-failure'; readonly reason: string }
  | { readonly kind: 'uncertain'; readonly reason: string }

/** One explicit login-task uninstall attempt. */
export type WindowsLoginUninstallResult =
  | { readonly kind: 'absent' }
  | { readonly kind: 'deleted' }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'busy'; readonly state: number; readonly reason: string }
  | { readonly kind: 'os-failure'; readonly reason: string }
  | { readonly kind: 'uncertain'; readonly reason: string }

/** One system-PowerShell process outcome; only `exited` carries a real exit. */
export type WindowsPowerShellResult =
  | { readonly kind: 'exited'; readonly code: number; readonly stdout: string; readonly stderr: string }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'spawn-error'; readonly error: NodeJS.ErrnoException }
  | { readonly kind: 'runner-error'; readonly error: NodeJS.ErrnoException }
  | { readonly kind: 'output-overflow' }

/** The narrow injectable system-PowerShell runner (production uses execFile). */
export type WindowsPowerShellRunner = (
  executable: string,
  args: readonly string[],
) => Promise<WindowsPowerShellResult>

/** Injectable test seams; production omits every one of them. */
export interface WindowsLoginAdapterDeps {
  readonly runPowerShell?: WindowsPowerShellRunner
  /** Test seam: the current user's resolved SID. Production uses the native
   *  installed-DSH Koffi bridge. */
  readonly currentSid?: string
  /** Test seam: the Node executable embedded in the fresh action. */
  readonly nodePath?: string
  /** Test seam: the absolute system Windows PowerShell executable. */
  readonly systemPowerShell?: string
}

/** The deterministic task name for one canonical profile scope. */
export function buildWindowsLoginTaskName(scopeId: string): string {
  return `${WINDOWS_LOGIN_TASK_PREFIX}${scopeId}`
}

/** The deterministic native description for one canonical profile scope. */
export function buildWindowsLoginDescription(scopeId: string): string {
  return `${WINDOWS_LOGIN_DESCRIPTION_PREFIX}${scopeId}`
}

/** The fixed action data carried as base64 UTF-8 JSON, never executable text. */
export interface WindowsLoginActionData {
  readonly node: string
  readonly cli: string
  readonly home: string
  readonly profile: string
}

/** Build the inner action script data (UTF-16LE command payload). */
export function buildWindowsLoginActionArgument(data: WindowsLoginActionData): string {
  const payload = Buffer.from(JSON.stringify(data), 'utf8').toString('base64')
  const script = [
    "$ErrorActionPreference = 'Continue'",
    `$f = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json`,
    '$env:DSH_HOME = [string]$f.home',
    '$LASTEXITCODE = $null',
    '& ([string]$f.node) ([string]$f.cli) --profile ([string]$f.profile) daemon start',
    '$code = $LASTEXITCODE',
    'if ($null -eq $code) { exit 1 }',
    'exit $code',
  ].join('\n')
  return `-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`
}

/** The fixed outer native-script prefix; the operation payload is data only. */
const NATIVE_SCRIPT_PREFIX = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
function Hex([int32]$value) { return ('0x{0:X8}' -f ([BitConverter]::ToUInt32([BitConverter]::GetBytes($value), 0))) }
function ActualHResult($exception) {
  $outer = $null
  if ($exception.HResult) { $outer = Hex $exception.HResult }
  $inner = $exception.InnerException
  $innerHr = $null
  if ($inner -and $inner.HResult) { $innerHr = Hex $inner.HResult }
  if ($innerHr) { return [ordered]@{ hresult = $innerHr; outerHresult = $outer; innerHresult = $innerHr } }
  return [ordered]@{ hresult = $outer; outerHresult = $outer; innerHresult = $null }
}
function Exact([string]$left, [string]$right) { return [string]::Equals($left, $right, [StringComparison]::Ordinal) }
function Emit($value) { [Console]::Out.Write(($value | ConvertTo-Json -Compress -Depth 8)) }
function Get-ExactTask([string]$name) {
  try {
    $task = $folder.GetTask($name)
    return [ordered]@{ present = $true; task = $task; hresult = $null }
  } catch {
    $hr = ActualHResult $_.Exception
    return [ordered]@{ present = $false; task = $null; hresult = $hr.hresult; outerHresult = $hr.outerHresult; innerHresult = $hr.innerHresult }
  }
}
function Get-Identity($task) {
  $principalUserId = [string]$task.Definition.Principal.UserId
  $principalSid = $null
  try { $principalSid = ([Security.Principal.NTAccount]::new($principalUserId)).Translate([Security.Principal.SecurityIdentifier]).Value } catch { $principalSid = $null }
  return [ordered]@{
    name = [string]$task.Name
    path = [string]$task.Path
    description = [string]$task.Definition.RegistrationInfo.Description
    principalUserId = $principalUserId
    principalSid = $principalSid
    state = [int]$task.State
  }
}
$committed = $false
$payload = $null
try {
  $payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__PAYLOAD__')) | ConvertFrom-Json
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $account = $identity.Name
  $sid = $identity.User.Value
  $elevated = (New-Object Security.Principal.WindowsPrincipal($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if ($elevated) { Emit ([ordered]@{ kind = 'refused'; reason = 'elevated' }); exit 0 }
  $service = New-Object -ComObject 'Schedule.Service'
  $service.Connect()
  $folder = $service.GetFolder('\')
  switch ([string]$payload.op) {
    'inspect' {
      $observed = Get-ExactTask ([string]$payload.taskName)
      if (-not $observed.present) {
        if ($observed.hresult -eq '0x80070002') { Emit ([ordered]@{ kind = 'absent'; hresult = $observed.hresult; outerHresult = $observed.outerHresult; innerHresult = $observed.innerHresult }) }
        else { Emit ([ordered]@{ kind = 'error'; phase = 'get-task'; hresult = $observed.hresult }) }
      } else {
        Emit ([ordered]@{ kind = 'existing'; identity = (Get-Identity $observed.task) })
      }
    }
    'install' {
      $observed = Get-ExactTask ([string]$payload.taskName)
      if (-not $observed.present -and $observed.hresult -ne '0x80070002') {
        Emit ([ordered]@{ kind = 'error'; phase = 'get-task'; hresult = $observed.hresult })
        exit 0
      }
      if ($observed.present) {
        Emit ([ordered]@{ kind = 'exists'; identity = (Get-Identity $observed.task) })
        exit 0
      }
      $definition = $service.NewTask(0)
      $definition.RegistrationInfo.Description = [string]$payload.description
      $definition.Principal.UserId = $account
      $definition.Principal.LogonType = 3
      $definition.Principal.RunLevel = 0
      $trigger = $definition.Triggers.Create(9)
      $trigger.UserId = $account
      $trigger.Enabled = $true
      $action = $definition.Actions.Create(0)
      $action.Path = [string]$payload.action.path
      $action.Arguments = [string]$payload.action.arguments
      $action.WorkingDirectory = [string]$payload.action.workingDirectory
      $definition.Settings.Enabled = $true
      $definition.Settings.MultipleInstances = 2
      $definition.Settings.ExecutionTimeLimit = 'PT5M'
      $definition.Settings.DisallowStartIfOnBatteries = $false
      $definition.Settings.StopIfGoingOnBatteries = $false
      $definition.Settings.RunOnlyIfIdle = $false
      $definition.Settings.RunOnlyIfNetworkAvailable = $false
      $definition.Settings.AllowDemandStart = $true
      $definition.Settings.RestartCount = 0
      $definition.Settings.StartWhenAvailable = $false
      $committed = $true
      try {
        $registered = $folder.RegisterTaskDefinition([string]$payload.taskName, $definition, 2, $account, $null, 3, $null)
      } catch {
        $hr = ActualHResult $_.Exception
        $hresult = $hr.hresult
        $afterRegister = Get-ExactTask ([string]$payload.taskName)
        if ($afterRegister.present) {
          Emit ([ordered]@{ kind = 'collision'; hresult = $hresult; identity = (Get-Identity $afterRegister.task) })
        } elseif ($afterRegister.hresult -eq '0x80070002') {
          Emit ([ordered]@{ kind = 'error'; phase = 'register'; hresult = $hresult })
        } else {
          Emit ([ordered]@{ kind = 'uncertain'; phase = 'register-readback'; hresult = $afterRegister.hresult })
        }
        exit 0
      }
      Emit ([ordered]@{ kind = 'created'; identity = (Get-Identity $registered) })
    }
    'uninstall' {
      $observed = Get-ExactTask ([string]$payload.taskName)
      if (-not $observed.present) {
        if ($observed.hresult -eq '0x80070002') { Emit ([ordered]@{ kind = 'absent'; hresult = $observed.hresult; outerHresult = $observed.outerHresult; innerHresult = $observed.innerHresult }) }
        else { Emit ([ordered]@{ kind = 'error'; phase = 'get-task'; hresult = $observed.hresult }) }
        exit 0
      }
      $before = Get-Identity $observed.task
      $owned = (Exact $before.name ([string]$payload.taskName)) -and (Exact $before.path ('\' + [string]$payload.taskName)) -and (Exact $before.description ([string]$payload.description)) -and (Exact $before.principalSid $sid)
      if (-not $owned) { Emit ([ordered]@{ kind = 'refused'; identity = $before }); exit 0 }
      if ($before.state -ne 1 -and $before.state -ne 3) { Emit ([ordered]@{ kind = 'busy'; identity = $before }); exit 0 }
      $recheck = Get-ExactTask ([string]$payload.taskName)
      if (-not $recheck.present) {
        if ($recheck.hresult -eq '0x80070002') { Emit ([ordered]@{ kind = 'absent'; hresult = $recheck.hresult; outerHresult = $recheck.outerHresult; innerHresult = $recheck.innerHresult }) }
        else { Emit ([ordered]@{ kind = 'error'; phase = 'recheck'; hresult = $recheck.hresult }) }
        exit 0
      }
      $current = Get-Identity $recheck.task
      $same = (Exact $current.name $before.name) -and (Exact $current.path $before.path) -and (Exact $current.description $before.description) -and (Exact $current.principalSid $before.principalSid) -and ($current.state -eq $before.state)
      if (-not $same) { Emit ([ordered]@{ kind = 'uncertain'; reason = 'changed' }); exit 0 }
      $committed = $true
      try {
        $folder.DeleteTask([string]$payload.taskName, 0)
      } catch {
        $hr = ActualHResult $_.Exception
        $hresult = $hr.hresult
        $afterDelete = Get-ExactTask ([string]$payload.taskName)
        Emit ([ordered]@{ kind = 'delete-error'; hresult = $hresult; after = [ordered]@{ present = $afterDelete.present; hresult = $afterDelete.hresult; identity = $(if ($afterDelete.present) { Get-Identity $afterDelete.task } else { $null }) } })
        exit 0
      }
      $after = Get-ExactTask ([string]$payload.taskName)
      if (-not $after.present -and $after.hresult -eq '0x80070002') {
        Emit ([ordered]@{ kind = 'deleted'; identity = $before })
      } else {
        Emit ([ordered]@{ kind = 'uncertain'; phase = 'post-delete'; hresult = $after.hresult })
      }
    }
    default {
      Emit ([ordered]@{ kind = 'error'; phase = 'payload'; hresult = $null })
    }
  }
} catch {
  $hr = ActualHResult $_.Exception
  $hresult = $hr.hresult
  if ($committed) { Emit ([ordered]@{ kind = 'uncertain'; phase = 'exception'; hresult = $hresult; outerHresult = $hr.outerHresult; innerHresult = $hr.innerHresult }) }
  else { Emit ([ordered]@{ kind = 'error'; phase = 'exception'; hresult = $hresult }) }
}
exit 0`

/** Build one outer native script; the payload is base64 UTF-8 JSON data. */
function buildNativeScript(payload: Record<string, unknown>): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
  return NATIVE_SCRIPT_PREFIX.replace('__PAYLOAD__', encoded)
}

/** The production system Windows PowerShell path from kernel32, never the environment. */
function defaultSystemPowerShell(): string {
  const systemDirectory = win32SystemDirectory()
  if (systemDirectory === undefined) {
    throw new LocalScopeError('HOST_MANAGER_ERROR', 'windows login: the Windows system directory is unavailable')
  }
  return join(systemDirectory, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** The production system-PowerShell runner, with a bounded process. */
export const runWindowsPowerShell: WindowsPowerShellRunner = async (executable, args) => {
  try {
    if (!lstatSync(executable).isFile()) {
      return { kind: 'spawn-error', error: Object.assign(new Error('system Windows PowerShell is not a regular file'), { code: 'ENOENT' }) }
    }
  } catch (error) {
    return { kind: 'spawn-error', error: error as NodeJS.ErrnoException }
  }
  return await new Promise<WindowsPowerShellResult>(resolve => {
    let child: ReturnType<typeof execFile> | undefined
    child = execFile(executable, [...args], {
      timeout: WINDOWS_LOGIN_TIMEOUT_MS,
      maxBuffer: WINDOWS_LOGIN_MAX_OUTPUT_BYTES,
      encoding: 'utf8',
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error !== null && error !== undefined) {
        const failure = error as NodeJS.ErrnoException & { readonly killed?: boolean; readonly signal?: string | null; readonly code?: number | string }
        if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          resolve({ kind: 'output-overflow' })
          return
        }
        if (failure.killed === true || failure.signal === 'SIGTERM') {
          resolve({ kind: 'timeout' })
          return
        }
        if (typeof failure.code === 'number') {
          resolve({ kind: 'exited', code: failure.code, stdout: String(stdout), stderr: String(stderr) })
          return
        }
        if (child?.pid === undefined) {
          resolve({ kind: 'spawn-error', error: failure })
          return
        }
        resolve({ kind: 'runner-error', error: failure })
        return
      }
      resolve({ kind: 'exited', code: 0, stdout: String(stdout), stderr: String(stderr) })
    })
  })
}

/** Prove one absolute regular file, returning its canonical target. */
function absoluteRegularFile(pathValue: string, label: string): string {
  if (!isAbsolute(pathValue)) {
    throw new LocalScopeError('HOST_MANAGER_ERROR', `windows login: the ${label} must be an absolute path`)
  }
  try {
    const real = realpathSync.native(pathValue)
    if (!lstatSync(real).isFile()) {
      throw new LocalScopeError('HOST_MANAGER_ERROR', `windows login: the ${label} must be a regular file`)
    }
    return real
  } catch (error) {
    if (error instanceof LocalScopeError) throw error
    throw new LocalScopeError('HOST_MANAGER_ERROR', `windows login: the ${label} is not readable`, error)
  }
}

/** The fixed fresh-action facts; every input is already resolved by the CLI. */
interface WindowsLoginFreshFacts {
  readonly action: {
    readonly path: string
    readonly arguments: string
    readonly workingDirectory: string
  }
  readonly systemPowerShell: string
}

/** Validate the current installed Node/official-CLI/Profile facts for a FRESH task. */
function freshFacts(profile: WindowsLoginProfile, scope: LocalScopeIdentity, deps: WindowsLoginAdapterDeps): WindowsLoginFreshFacts {
  const node = absoluteRegularFile(deps.nodePath ?? process.execPath, 'Node executable')
  const anchor = installedDshManifest(profile.installAnchor)
  if (anchor === undefined) {
    throw new LocalScopeError('HOST_MANAGER_ERROR', 'windows login: the installed DSH anchor is not an @deepseek-ai/dsh manifest')
  }
  const manifest = readManifestObject(anchor)
  if (manifest === undefined || manifest.version !== profile.dshVersion) {
    throw new LocalScopeError('HOST_MANAGER_ERROR', 'windows login: the installed DSH version does not match the profile')
  }
  const binField = manifest.bin
  const declaredBin = typeof binField === 'string'
    ? binField
    : (binField !== null && typeof binField === 'object' && !Array.isArray(binField)
        && typeof (binField as Record<string, unknown>).dsh === 'string'
      ? (binField as Record<string, string>).dsh
      : undefined)
  if (declaredBin === undefined || posix.normalize(declaredBin) !== OFFICIAL_DSH_BIN) {
    throw new LocalScopeError('HOST_MANAGER_ERROR', 'windows login: the installed DSH manifest does not declare the supported official dsh bin')
  }
  let packageDir: string
  try {
    packageDir = realpathSync.native(dirname(anchor))
  } catch (error) {
    throw new LocalScopeError('HOST_MANAGER_ERROR', 'windows login: the installed DSH package directory is unavailable', error)
  }
  const cli = absoluteRegularFile(join(packageDir, OFFICIAL_DSH_BIN), 'official dsh bin')
  if (!cli.startsWith(`${packageDir}${sep}`)) {
    throw new LocalScopeError('HOST_MANAGER_ERROR', 'windows login: the official dsh bin escapes its package')
  }
  const systemPowerShell = absoluteRegularFile(deps.systemPowerShell ?? defaultSystemPowerShell(), 'system Windows PowerShell')
  const action = {
    path: systemPowerShell,
    arguments: buildWindowsLoginActionArgument({
      node,
      cli,
      home: scope.dshHome,
      profile: profile.name,
    }),
    workingDirectory: scope.profileRealpath,
  }
  return { action, systemPowerShell }
}

/** Resolve the current token SID or fail closed. */
function currentSidOf(deps: WindowsLoginAdapterDeps): string {
  const sid = deps.currentSid ?? win32CurrentTokenSid()
  if (sid === undefined || sid === '') {
    throw new LocalScopeError('HOST_MANAGER_ERROR', 'windows login: the current token SID is unavailable')
  }
  return sid
}

/** Run one native script with the injected/production runner. */
async function invokeNative(
  deps: WindowsLoginAdapterDeps,
  script: string,
  executable: string,
): Promise<WindowsPowerShellResult> {
  const runner = deps.runPowerShell ?? runWindowsPowerShell
  return await runner(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')])
}

/** Strictly parse one native JSON result; any extra/malformed output is undefined. */
function parseNativeOutput(result: WindowsPowerShellResult): Record<string, unknown> | undefined {
  if (result.kind !== 'exited' || result.code !== 0) return undefined
  return parseJsonRecord(result.stdout)
}

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  const trimmed = text.replace(/^\uFEFF/u, '').trim()
  if (trimmed === '') return undefined
  try {
    const value: unknown = JSON.parse(trimmed)
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/** Parse one identity object; a missing SID is a foreign/unresolved fact. */
function parseIdentity(value: unknown): WindowsLoginTaskIdentity | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const name = typeof record.name === 'string' ? record.name : undefined
  const path = typeof record.path === 'string' ? record.path : undefined
  const description = typeof record.description === 'string' ? record.description : undefined
  const principalUserId = typeof record.principalUserId === 'string' ? record.principalUserId : undefined
  const principalSid = typeof record.principalSid === 'string' ? record.principalSid : undefined
  const state = typeof record.state === 'number' && Number.isInteger(record.state) ? record.state : undefined
  if (name === undefined || path === undefined || description === undefined || principalUserId === undefined || state === undefined) return undefined
  return { name, path, description, principalUserId, principalSid, state }
}

/** The identity predicate: exact task path/name/description/current-user SID. */
function isOwnedIdentity(
  identity: WindowsLoginTaskIdentity,
  taskName: string,
  description: string,
  currentSid: string,
): boolean {
  return identity.name === taskName
    && identity.path === `\\${taskName}`
    && identity.description === description
    && identity.principalSid === currentSid
}

/** The safe reason for an elevated/unknown native refusal. */
function safeReason(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^[a-z0-9-]{1,64}$/u.test(value) ? value : fallback
}

/** Inspect the exact login task for one profile. */
export async function inspectWindowsLoginTask(
  scope: LocalScopeIdentity,
  deps: WindowsLoginAdapterDeps = {},
): Promise<WindowsLoginInspection> {
  const taskName = buildWindowsLoginTaskName(scope.scopeId)
  const description = buildWindowsLoginDescription(scope.scopeId)
  const sid = currentSidOf(deps)
  let executable: string
  try {
    executable = absoluteRegularFile(deps.systemPowerShell ?? defaultSystemPowerShell(), 'system Windows PowerShell')
  } catch {
    return { kind: 'os-failure', reason: 'the system Windows PowerShell is unavailable' }
  }
  try {
    const result = await invokeNative(deps, buildNativeScript({ op: 'inspect', taskName }), executable)
    const output = parseNativeOutput(result)
    if (output === undefined) return { kind: 'os-failure', reason: 'the Task Scheduler inspection did not return a valid result' }
    switch (output.kind) {
      case 'absent': {
        if (output.hresult !== TASK_NOT_FOUND_HRESULT) return { kind: 'os-failure', reason: 'the Task Scheduler inspection returned an unconfirmed missing task' }
        return { kind: 'absent', hresult: TASK_NOT_FOUND_HRESULT }
      }
      case 'existing': {
        const identity = parseIdentity(output.identity)
        if (identity === undefined) return { kind: 'os-failure', reason: 'the existing Task Scheduler identity is malformed' }
        return isOwnedIdentity(identity, taskName, description, sid)
          ? { kind: 'owned', taskName, identity }
          : { kind: 'foreign', taskName, identity }
      }
      case 'refused':
        return { kind: 'refused', reason: safeReason(output.reason, 'the Task Scheduler refused the operation') }
      default:
        return { kind: 'os-failure', reason: 'the Task Scheduler inspection failed' }
    }
  } catch (error) {
    if (error instanceof LocalScopeError) return { kind: 'os-failure', reason: error.message }
    return { kind: 'os-failure', reason: 'the Task Scheduler inspection could not be completed' }
  }
}

/** Create one FRESH login task with COM TASK_CREATE (never overwrite). */
export async function createWindowsLoginTask(
  scope: LocalScopeIdentity,
  profile: WindowsLoginProfile,
  deps: WindowsLoginAdapterDeps = {},
): Promise<WindowsLoginCreateResult> {
  const taskName = buildWindowsLoginTaskName(scope.scopeId)
  const description = buildWindowsLoginDescription(scope.scopeId)
  const sid = currentSidOf(deps)
  let facts: WindowsLoginFreshFacts
  try {
    facts = freshFacts(profile, scope, deps)
  } catch (error) {
    if (error instanceof LocalScopeError) return { kind: 'os-failure', reason: error.message }
    return { kind: 'os-failure', reason: 'the current installed Node/DSH facts are unavailable' }
  }
  let result: WindowsPowerShellResult
  try {
    result = await invokeNative(deps, buildNativeScript({
      op: 'install',
      taskName,
      description,
      action: facts.action,
    }), facts.systemPowerShell)
  } catch {
    return { kind: 'uncertain', reason: 'the Task Scheduler create request could not be confirmed' }
  }
  if (result.kind === 'spawn-error') return { kind: 'os-failure', reason: 'the Task Scheduler create PowerShell could not be started' }
  const output = parseNativeOutput(result)
  if (output === undefined) return { kind: 'uncertain', reason: 'the Task Scheduler create request could not be confirmed' }
  switch (output.kind) {
    case 'created': {
      const identity = parseIdentity(output.identity)
      if (identity === undefined || !isOwnedIdentity(identity, taskName, description, sid)) {
        return { kind: 'uncertain', reason: 'the created Task Scheduler identity could not be confirmed' }
      }
      return { kind: 'created', taskName, identity }
    }
    case 'exists':
    case 'collision': {
      const identity = parseIdentity(output.identity)
      if (identity === undefined) return { kind: 'uncertain', reason: 'the competing Task Scheduler identity is malformed' }
      return isOwnedIdentity(identity, taskName, description, sid)
        ? { kind: 'reused', taskName, identity }
        : { kind: 'foreign', taskName, identity }
    }
    case 'refused':
      return { kind: 'refused', reason: safeReason(output.reason, 'the Task Scheduler refused the operation') }
    case 'uncertain':
      return { kind: 'uncertain', reason: 'the Task Scheduler create request may already be committed' }
    default:
      return { kind: 'os-failure', reason: 'the Task Scheduler create request failed' }
  }
}

/** Uninstall the exact login task; missing is an idempotent absence. */
export async function uninstallWindowsLoginTask(
  scope: LocalScopeIdentity,
  profile: WindowsLoginProfile,
  deps: WindowsLoginAdapterDeps = {},
): Promise<WindowsLoginUninstallResult> {
  const taskName = buildWindowsLoginTaskName(scope.scopeId)
  const description = buildWindowsLoginDescription(scope.scopeId)
  const sid = currentSidOf(deps)
  let executable: string
  try {
    executable = absoluteRegularFile(deps.systemPowerShell ?? defaultSystemPowerShell(), 'system Windows PowerShell')
  } catch {
    return { kind: 'os-failure', reason: 'the system Windows PowerShell is unavailable' }
  }
  let result: WindowsPowerShellResult
  try {
    result = await invokeNative(deps, buildNativeScript({
      op: 'uninstall',
      taskName,
      description,
    }), executable)
  } catch {
    return { kind: 'uncertain', reason: WINDOWS_UNINSTALL_UNCERTAIN }
  }
  if (result.kind === 'spawn-error') return { kind: 'os-failure', reason: 'the Task Scheduler uninstall PowerShell could not be started' }
  const output = parseNativeOutput(result)
  if (output === undefined) return { kind: 'uncertain', reason: WINDOWS_UNINSTALL_UNCERTAIN }
  switch (output.kind) {
    case 'absent':
      if (output.hresult !== TASK_NOT_FOUND_HRESULT) {
        return { kind: 'os-failure', reason: 'the Task Scheduler uninstall absence was not confirmed' }
      }
      return { kind: 'absent' }
    case 'deleted': {
      const identity = parseIdentity(output.identity)
      if (identity === undefined || !isOwnedIdentity(identity, taskName, description, sid)) {
        return { kind: 'uncertain', reason: WINDOWS_UNINSTALL_UNCERTAIN }
      }
      return { kind: 'deleted' }
    }
    case 'refused':
      return { kind: 'refused', reason: safeReason(output.reason, 'the Task Scheduler refused the operation') }
    case 'busy': {
      const identity = parseIdentity(output.identity)
      const state = identity?.state
      if (state === undefined) return { kind: 'uncertain', reason: WINDOWS_UNINSTALL_UNCERTAIN }
      return { kind: 'busy', state, reason: 'the login task is running or queued; wait for the short action to settle and retry' }
    }
    case 'delete-error': {
      const after = output.after !== null && typeof output.after === 'object' && !Array.isArray(output.after)
        ? output.after as Record<string, unknown>
        : undefined
      if (after !== undefined && after.present === true) {
        const identity = parseIdentity(after.identity)
        if (identity !== undefined && isOwnedIdentity(identity, taskName, description, sid)
          && (identity.state === TASK_STATE_READY || identity.state === TASK_STATE_DISABLED)) {
          return { kind: 'os-failure', reason: 'the Task Scheduler delete failed and the owned task remains' }
        }
        return { kind: 'uncertain', reason: WINDOWS_UNINSTALL_UNCERTAIN }
      }
      if (after !== undefined && after.present === false && after.hresult === TASK_NOT_FOUND_HRESULT) {
        return { kind: 'deleted' }
      }
      return { kind: 'uncertain', reason: WINDOWS_UNINSTALL_UNCERTAIN }
    }
    case 'error':
      return { kind: 'os-failure', reason: 'the Task Scheduler uninstall failed' }
    default:
      return { kind: 'uncertain', reason: WINDOWS_UNINSTALL_UNCERTAIN }
  }
}
