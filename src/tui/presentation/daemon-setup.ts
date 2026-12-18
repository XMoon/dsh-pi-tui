import type { ProfileDaemonAdminIntent } from '../../app/application-runtime.ts'
import { sanitizeDisplayText } from './terminal-text.ts'

export type DaemonSetupPlatform = 'linux' | 'darwin' | 'win32'
export type DaemonSetupAction =
  | 'install-autostart'
  | 'install-only'
  | 'enable'
  | 'disable'
  | 'uninstall'
export type DaemonSetupChoice = DaemonSetupAction | 'retry-status' | 'keep' | 'later'

export interface DaemonSetupCommandResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

export type DaemonSetupCapability =
  | { readonly profile: string; readonly platform: DaemonSetupPlatform }
  | { readonly reason: string; readonly profile?: string }

export type DaemonSetupStatusOutcome =
  | { readonly kind: 'reported'; readonly result: DaemonSetupCommandResult }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'not-attempted'; readonly reason: string }

export type DaemonSetupActionOutcome =
  | { readonly kind: 'reported'; readonly action: DaemonSetupAction; readonly result: DaemonSetupCommandResult }
  | { readonly kind: 'unknown'; readonly action: DaemonSetupAction }
  | { readonly kind: 'not-attempted'; readonly action: DaemonSetupAction; readonly reason: string }

export type DaemonSetupReadStatus = (settle: (outcome: DaemonSetupStatusOutcome) => void) => void
export type DaemonSetupConfirm = (action: DaemonSetupAction, settle: (outcome: DaemonSetupActionOutcome) => void) => void

export interface DaemonSetupChoiceItem {
  readonly id: DaemonSetupChoice
  readonly label: string
}

export interface DaemonSetupView {
  readonly kind: 'choosing' | 'read-error'
  readonly statusLines: readonly string[]
  readonly noticeLines: readonly string[]
  readonly choices: readonly DaemonSetupChoiceItem[]
}

const DAEMON_SETUP_ACTION_INTENTS: Readonly<Record<DaemonSetupAction, ProfileDaemonAdminIntent>> = {
  'install-autostart': { verb: 'install', autostart: true },
  'install-only': { verb: 'install' },
  enable: { verb: 'enable' },
  disable: { verb: 'disable' },
  uninstall: { verb: 'uninstall' },
}

/** The TUI's only action-to-command mapping; never start, stop or restart. */
export function daemonSetupActionIntent(action: DaemonSetupAction): ProfileDaemonAdminIntent {
  return DAEMON_SETUP_ACTION_INTENTS[action]
}

function singleLine(value: string): string {
  return sanitizeDisplayText(value).replace(/\n/g, ' ')
}

export function daemonCliCommand(profile: string | undefined, subcommand: string): string {
  const profilePart = profile === undefined || profile === '' ? '<name>' : singleLine(profile)
  return `dsh --profile ${profilePart} daemon ${singleLine(subcommand)}`
}

const STATUS_KEYS = new Set([
  'host',
  'manager',
  'user-manager',
  'unit',
  'unit-state',
  'unit-file-state',
  'pid',
  'port',
])

const ERROR_HEADLINES: Readonly<Record<string, string>> = {
  IDENTITY_OR_OWNERSHIP_REFUSED: 'Action refused: existing service definition or process is not owned by this profile.',
  SERVICE_NOT_INSTALLED: 'Service is not installed for this profile yet.',
  DAEMON_CONTROL_BUSY: 'Another daemon management command is currently running for this profile. Wait for it to finish and retry.',
  TRANSITION_UNCERTAIN: 'Outcome uncertain: the OS service manager state could not be confirmed.',
  MANAGER_OR_OS_FAILURE: 'OS service manager reported an error.',
  UNSUPPORTED_PLATFORM: 'This action is not supported on this platform.',
  LOG_SOURCE_UNAVAILABLE: 'Service logs are unavailable.',
}

interface ParsedDaemonStatus {
  readonly fields: Readonly<Record<string, string>>
  readonly errorCode?: string
  readonly errorReason?: string
}

function parseDaemonStatusResult(result: DaemonSetupCommandResult): ParsedDaemonStatus {
  const fields: Record<string, string> = {}
  for (const rawLine of result.stdout.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const separator = line.indexOf('=')
    if (separator <= 0) continue
    const key = line.slice(0, separator)
    if (!STATUS_KEYS.has(key) || Object.hasOwn(fields, key)) continue
    fields[key] = line.slice(separator + 1)
  }
  for (const rawLine of result.stderr.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const match = /^dsh-pi-tui daemon: ([A-Z][A-Z0-9_]*): (.*)$/u.exec(line)
    if (match === null) continue
    return {
      fields,
      errorCode: match[1]!,
      errorReason: match[2]!,
    }
  }
  return { fields }
}

function actionLabel(platform: DaemonSetupPlatform, action: DaemonSetupAction): string {
  switch (action) {
    case 'install-autostart':
      return platform === 'linux' ? 'Install and enable user service'
        : platform === 'darwin' ? 'Install with automatic startup'
          : 'Start daemon on login'
    case 'install-only':
      return 'Install user service only'
    case 'enable':
      return 'Enable login autostart'
    case 'disable':
      return 'Disable login autostart'
    case 'uninstall':
      return platform === 'linux' ? 'Uninstall user service'
        : platform === 'darwin' ? 'Uninstall LaunchAgent'
          : 'Remove login task'
  }
}

function choiceItem(
  platform: DaemonSetupPlatform,
  id: DaemonSetupChoice,
  recommended = false,
): DaemonSetupChoiceItem {
  if (id === 'keep') return { id, label: 'Keep current setup' }
  if (id === 'later') return { id, label: 'Later' }
  if (id === 'retry-status') return { id, label: 'Retry status check' }
  const label = actionLabel(platform, id)
  return { id, label: recommended ? `${label} (Recommended)` : label }
}

function readErrorView(profile: string, reasonLines: readonly string[]): DaemonSetupView {
  return {
    kind: 'read-error',
    statusLines: ['Status: Could not read service status', ...reasonLines],
    noticeLines: [`Run outside the TUI to inspect: ${daemonCliCommand(profile, 'status')}`],
    choices: [
      choiceItem('linux', 'retry-status'),
      choiceItem('linux', 'later'),
    ],
  }
}

function hostSummary(host: string, manager: string | undefined, platform: DaemonSetupPlatform): string {
  switch (host) {
    case 'ready':
      return platform === 'win32' || manager !== 'process' ? 'Running' : 'Running (standalone)'
    case 'stopped':
      return 'Stopped'
    case 'starting':
      return 'Starting'
    case 'unresponsive':
      return 'Unresponsive'
    case 'incompatible':
      return 'Incompatible'
    default:
      return 'Unknown'
  }
}

function autostartSummary(value: string | undefined): string {
  switch (value) {
    case 'enabled':
      return 'Enabled'
    case 'disabled':
      return 'Disabled'
    case 'static':
      return 'Static (no login enablement)'
    case undefined:
      return 'Unknown'
    default:
      return singleLine(value)
  }
}

function linuxInactiveSummary(unitState: string | undefined): string {
  switch (unitState) {
    case 'inactive':
      return 'inactive'
    case 'failed':
      return 'failed'
    case 'not-found':
      return 'not loaded'
    case undefined:
      return 'not loaded'
    default:
      return singleLine(unitState)
  }
}

function darwinInactiveSummary(unitState: string | undefined): string {
  switch (unitState) {
    case 'not-running':
      return 'inactive'
    case 'not-found':
    case undefined:
      return 'not loaded'
    default:
      return singleLine(unitState)
  }
}

function errorHeadline(code: string | undefined): string {
  return code !== undefined && Object.hasOwn(ERROR_HEADLINES, code)
    ? ERROR_HEADLINES[code]!
    : 'Action failed.'
}

export function projectDaemonSetupView(
  platform: DaemonSetupPlatform,
  profile: string,
  outcome: DaemonSetupStatusOutcome,
): DaemonSetupView {
  if (outcome.kind === 'unknown') {
    return readErrorView(profile, ['Reason: The service status could not be confirmed.'])
  }
  if (outcome.kind === 'not-attempted') {
    return readErrorView(profile, [`Reason: Status check was not attempted (${singleLine(outcome.reason)}).`])
  }
  const result = outcome.result
  const parsed = parseDaemonStatusResult(result)
  if (result.code !== 0) {
    const headline = errorHeadline(parsed.errorCode)
    const detail = parsed.errorReason === undefined || parsed.errorReason === ''
      ? []
      : [singleLine(parsed.errorReason)]
    return readErrorView(profile, [`Reason: ${headline}`, ...detail])
  }
  const fields = parsed.fields
  const host = fields.host
  const unit = fields.unit
  if (host === undefined || host === '' || unit === undefined || unit === '') {
    return readErrorView(profile, ['Reason: The service status response was incomplete.'])
  }
  const manager = fields.manager
  const userManager = fields['user-manager']
  const unitState = fields['unit-state']
  const unitFileState = fields['unit-file-state']
  if (userManager === 'error') {
    return readErrorView(profile, ['Reason: The OS service manager could not be queried.'])
  }
  if (unitState === 'unknown') {
    return readErrorView(profile, ['Reason: The OS service state could not be confirmed.'])
  }
  if (platform === 'linux' && unitFileState === 'unknown') {
    return readErrorView(profile, ['Reason: The login autostart state could not be confirmed.'])
  }

  if (platform === 'win32') {
    return {
      kind: 'choosing',
      statusLines: [
        'Login task: Status is not queried automatically on Windows',
        `Host: ${hostSummary(host, manager, platform)}`,
      ],
      noticeLines: [],
      choices: [
        choiceItem(platform, 'install-autostart', true),
        choiceItem(platform, 'uninstall'),
        choiceItem(platform, 'keep'),
        choiceItem(platform, 'later'),
      ],
    }
  }

  if (unit === 'none') {
    return {
      kind: 'choosing',
      statusLines: [
        'Service: Not installed',
        `Host: ${hostSummary(host, manager, platform)}`,
      ],
      noticeLines: [],
      choices: [
        choiceItem(platform, 'install-autostart', true),
        choiceItem(platform, 'install-only'),
        choiceItem(platform, 'keep'),
        choiceItem(platform, 'later'),
      ],
    }
  }

  if (platform === 'linux') {
    const active = manager === 'systemd' || unitState === 'active' || host === 'starting'
    if (active) {
      return {
        kind: 'choosing',
        statusLines: [
          'Service: Installed · active (managing or starting Host)',
          `Autostart: ${autostartSummary(unitFileState)}`,
        ],
        noticeLines: [
          `This service is actively managing or starting the Host. To uninstall, run outside the TUI: ${daemonCliCommand(profile, 'uninstall')}`,
        ],
        choices: [
          ...(unitFileState === 'enabled'
            ? [choiceItem(platform, 'disable')]
            : [choiceItem(platform, 'enable')]),
          choiceItem(platform, 'keep'),
          choiceItem(platform, 'later'),
        ],
      }
    }
    const noticeLines = host === 'ready' && manager === 'process'
      ? [`To switch the running Host under this service, run outside the TUI: ${daemonCliCommand(profile, 'restart')}`]
      : []
    return {
      kind: 'choosing',
      statusLines: [
        `Service: Installed · ${linuxInactiveSummary(unitState)}`,
        `Autostart: ${autostartSummary(unitFileState)}`,
        `Host: ${hostSummary(host, manager, platform)}`,
      ],
      noticeLines,
      choices: [
        ...(unitFileState === 'enabled'
          ? [choiceItem(platform, 'disable')]
          : [choiceItem(platform, 'enable')]),
        choiceItem(platform, 'uninstall'),
        choiceItem(platform, 'keep'),
        choiceItem(platform, 'later'),
      ],
    }
  }

  const active = manager === 'launchd' || unitState === 'active' || host === 'starting'
  if (active) {
    return {
      kind: 'choosing',
      statusLines: ['Service: Installed · active (managing or starting Host)'],
      noticeLines: [
        `This LaunchAgent is actively managing or starting the Host. To uninstall or recreate it, run outside the TUI: ${daemonCliCommand(profile, 'uninstall')}`,
      ],
      choices: [
        choiceItem(platform, 'keep'),
        choiceItem(platform, 'later'),
      ],
    }
  }
  const noticeLines = host === 'ready' && manager === 'process'
    ? [`To switch the running Host under this LaunchAgent, run outside the TUI: ${daemonCliCommand(profile, 'restart')}`]
    : []
  return {
    kind: 'choosing',
    statusLines: [
      `Service: Installed · ${darwinInactiveSummary(unitState)}`,
      `Host: ${hostSummary(host, manager, platform)}`,
    ],
    noticeLines,
    choices: [
      choiceItem(platform, 'uninstall'),
      choiceItem(platform, 'keep'),
      choiceItem(platform, 'later'),
    ],
  }
}

function successHeadline(
  platform: DaemonSetupPlatform,
  action: DaemonSetupAction,
  fields: Readonly<Record<string, string>>,
  stderr: string,
): string {
  switch (action) {
    case 'install-autostart':
      if (platform === 'linux') {
        return fields['unit-file-state'] === 'static'
          ? 'User service installed, but login autostart is not active (static unit).'
          : 'User service installed and enabled for login startup.'
      }
      if (platform === 'darwin') {
        return stderr.includes('existing definition preserved')
          ? 'Existing LaunchAgent preserved (automatic startup applies only to a new installation).'
          : 'LaunchAgent installed with automatic startup.'
      }
      return stderr.includes('existing definition preserved')
        ? 'Existing Windows login task preserved.'
        : 'Windows login task registered.'
    case 'install-only':
      return platform === 'linux'
        ? 'User service installed (login autostart not enabled).'
        : 'LaunchAgent installed (manual startup).'
    case 'enable':
      return fields['unit-file-state'] === 'static'
        ? 'Login autostart could not be established (unit is static).'
        : 'Login autostart enabled.'
    case 'disable':
      return 'Login autostart disabled.'
    case 'uninstall':
      return platform === 'linux'
        ? 'User service removed.'
        : platform === 'darwin'
          ? 'LaunchAgent removed.'
          : 'Windows login task removed.'
  }
}

export function daemonSetupOutcomeLines(
  platform: DaemonSetupPlatform,
  profile: string,
  outcome: DaemonSetupActionOutcome,
): string[] {
  const label = actionLabel(platform, outcome.action)
  if (outcome.kind === 'unknown') {
    return [`${label}: outcome could not be confirmed. Verify with: ${daemonCliCommand(profile, 'status')}`]
  }
  if (outcome.kind === 'not-attempted') {
    return [`${label}: not attempted (${singleLine(outcome.reason)}). The current Host is unchanged.`]
  }
  const result = outcome.result
  const parsed = parseDaemonStatusResult(result)
  if (result.code !== 0) {
    const lines = [errorHeadline(parsed.errorCode)]
    if (parsed.errorReason !== undefined && parsed.errorReason !== '') lines.push(singleLine(parsed.errorReason))
    if (result.stderr.includes('the profile unit is installed; retry with "daemon enable"')) {
      lines.push(`The user service was installed, but enabling login autostart failed. Retry after resolving the error: ${daemonCliCommand(profile, 'enable')}`)
    }
    if (parsed.errorCode === 'TRANSITION_UNCERTAIN') {
      lines.push(`Verify the current state with: ${daemonCliCommand(profile, 'status')}`)
    } else {
      lines.push('The current Host is unchanged.')
    }
    return lines
  }
  const lines = [successHeadline(platform, outcome.action, parsed.fields, result.stderr)]
  if (outcome.action === 'install-autostart' && platform === 'darwin'
    && result.stderr.includes('existing definition preserved')) {
    lines.push(`To recreate with automatic startup, run outside the TUI: ${daemonCliCommand(profile, 'uninstall')}, then ${daemonCliCommand(profile, 'install --autostart')}.`)
  }
  if (result.stderr.includes('Linger is disabled')) {
    lines.push('Linger is disabled for this user. To start before login or keep running after logout, run: loginctl enable-linger')
  } else if (result.stderr.includes('Linger could not be confirmed')) {
    lines.push('Linger status could not be confirmed; check with loginctl show-user <uid> -p Linger --value.')
  }
  if (result.stderr.includes('the native unit-file-state is static')) {
    lines.push(`Add an [Install] section with WantedBy=default.target, reload systemd, then run: ${daemonCliCommand(profile, 'enable')}`)
  }
  lines.push('The current Host is unchanged.')
  return lines
}
