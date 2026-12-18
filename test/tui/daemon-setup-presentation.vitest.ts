import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  daemonCliCommand,
  daemonSetupActionIntent,
  daemonSetupOutcomeLines,
  projectDaemonSetupView,
  type DaemonSetupAction,
  type DaemonSetupActionOutcome,
  type DaemonSetupStatusOutcome,
} from '../../src/tui/presentation/daemon-setup.ts'

function status(lines: readonly string[], stderr = ''): DaemonSetupStatusOutcome {
  return {
    kind: 'reported',
    result: { code: 0, stdout: `${lines.join('\n')}\n`, stderr },
  }
}

function outcome(
  action: DaemonSetupAction,
  code: number,
  stdout: string,
  stderr = '',
): DaemonSetupActionOutcome {
  return { kind: 'reported', action, result: { code, stdout, stderr } }
}

test('Linux without a service projects not installed with install choices', () => {
  const view = projectDaemonSetupView('linux', 'profile-a', status([
    'profile=profile-a',
    'manager=process',
    'user-manager=available',
    'host=stopped',
    'unit=none',
    'unit-state=not-found',
    'unit-file-state=not-found',
  ]))
  assert.equal(view.kind, 'choosing')
  assert.deepEqual(view.statusLines, ['Service: Not installed', 'Host: Stopped'])
  assert.deepEqual(view.noticeLines, [])
  assert.deepEqual(view.choices.map(choice => choice.id), ['install-autostart', 'install-only', 'keep', 'later'])
  assert.equal(view.choices[0]!.label, 'Install and enable user service (Recommended)')
  assert.equal(view.choices[1]!.label, 'Install user service only')
})

test('Linux installed service active or starting keeps uninstall outside the TUI', () => {
  for (const fields of [
    { manager: 'systemd', host: 'ready', 'unit-state': 'active', 'unit-file-state': 'enabled' },
    { manager: 'process', host: 'starting', 'unit-state': 'inactive', 'unit-file-state': 'disabled' },
    { manager: 'process', host: 'stopped', 'unit-state': 'active', 'unit-file-state': 'disabled' },
  ]) {
    const view = projectDaemonSetupView('linux', 'profile-a', status([
      'unit=example.service',
      'user-manager=available',
      ...Object.entries(fields).map(([key, value]) => `${key}=${value}`),
    ]))
    assert.equal(view.kind, 'choosing')
    assert.deepEqual(view.statusLines, [
      'Service: Installed · active (managing or starting Host)',
      `Autostart: ${fields['unit-file-state'] === 'enabled' ? 'Enabled' : 'Disabled'}`,
    ])
    assert.deepEqual(view.noticeLines, [
      'This service is actively managing or starting the Host. To uninstall, run outside the TUI: dsh --profile profile-a daemon uninstall',
    ])
    const ids = view.choices.map(choice => choice.id)
    assert.ok(!ids.includes('uninstall'), 'an active service is never uninstalled from the TUI')
    assert.equal(ids.includes('disable'), fields['unit-file-state'] === 'enabled')
    assert.equal(ids.includes('enable'), fields['unit-file-state'] !== 'enabled')
  }
})

test('Linux installed service inactive or failed shows standalone Host and allows uninstall', () => {
  const view = projectDaemonSetupView('linux', 'profile-a', status([
    'manager=process',
    'user-manager=available',
    'host=ready',
    'unit=example.service',
    'unit-state=failed',
    'unit-file-state=enabled',
  ]))
  assert.equal(view.kind, 'choosing')
  assert.deepEqual(view.statusLines, [
    'Service: Installed · failed',
    'Autostart: Enabled',
    'Host: Running (standalone)',
  ])
  assert.deepEqual(view.noticeLines, [
    'To switch the running Host under this service, run outside the TUI: dsh --profile profile-a daemon restart',
  ])
  assert.deepEqual(view.choices.map(choice => choice.id), ['disable', 'uninstall', 'keep', 'later'])
  const enabled = projectDaemonSetupView('linux', 'profile-a', status([
    'manager=process', 'user-manager=available', 'host=stopped', 'unit=example.service',
    'unit-state=not-found', 'unit-file-state=disabled',
  ]))
  assert.equal(enabled.statusLines[0], 'Service: Installed · not loaded')
  assert.equal(enabled.statusLines[1], 'Autostart: Disabled')
  assert.deepEqual(enabled.choices.map(choice => choice.id), ['enable', 'uninstall', 'keep', 'later'])
})

test('macOS projects not-installed, active and inactive service choices', () => {
  const none = projectDaemonSetupView('darwin', 'profile-a', status([
    'manager=process', 'user-manager=available', 'host=stopped', 'unit=none', 'unit-state=not-found',
  ]))
  assert.equal(none.kind, 'choosing')
  assert.deepEqual(none.statusLines, ['Service: Not installed', 'Host: Stopped'])
  assert.deepEqual(none.choices.map(choice => choice.id), ['install-autostart', 'install-only', 'keep', 'later'])
  assert.equal(none.choices[0]!.label, 'Install with automatic startup (Recommended)')
  assert.equal(none.choices[1]!.label, 'Install user service only')

  const active = projectDaemonSetupView('darwin', 'profile-a', status([
    'manager=launchd', 'user-manager=available', 'host=ready', 'unit=example.plist',
    'unit-state=running', 'unit-file-state=enabled',
  ]))
  assert.equal(active.kind, 'choosing')
  assert.deepEqual(active.statusLines, ['Service: Installed · active (managing or starting Host)'])
  assert.deepEqual(active.noticeLines, [
    'This LaunchAgent is actively managing or starting the Host. To uninstall or recreate it, run outside the TUI: dsh --profile profile-a daemon uninstall',
  ])
  assert.deepEqual(active.choices.map(choice => choice.id), ['keep', 'later'])

  const inactive = projectDaemonSetupView('darwin', 'profile-a', status([
    'manager=process', 'user-manager=available', 'host=ready', 'unit=example.plist', 'unit-state=not-running',
  ]))
  assert.equal(inactive.kind, 'choosing')
  assert.deepEqual(inactive.statusLines, ['Service: Installed · inactive', 'Host: Running (standalone)'])
  assert.deepEqual(inactive.noticeLines, [
    'To switch the running Host under this LaunchAgent, run outside the TUI: dsh --profile profile-a daemon restart',
  ])
  assert.deepEqual(inactive.choices.map(choice => choice.id), ['uninstall', 'keep', 'later'])
})

test('Windows never pretends the login task was queried and offers explicit setup actions', () => {
  const view = projectDaemonSetupView('win32', 'profile-a', status([
    'manager=process', 'user-manager=not-checked', 'host=ready', 'unit=none', 'unit-state=not-found',
  ]))
  assert.equal(view.kind, 'choosing')
  assert.deepEqual(view.statusLines, [
    'Login task: Status is not queried automatically on Windows',
    'Host: Running',
  ])
  assert.doesNotMatch(view.statusLines.join('\n'), /Not installed/u)
  assert.deepEqual(view.noticeLines, [])
  assert.deepEqual(view.choices.map(choice => choice.id), ['install-autostart', 'uninstall', 'keep', 'later'])
  assert.equal(view.choices[0]!.label, 'Start daemon on login (Recommended)')
  assert.equal(view.choices[1]!.label, 'Remove login task')
})

test('status reads with no trustworthy answer enter read-error with retry and outside-TUI guidance', () => {
  const cases: Array<{ readonly payload: DaemonSetupStatusOutcome; readonly reason: string }> = [
    { payload: { kind: 'unknown' }, reason: 'The service status could not be confirmed.' },
    { payload: { kind: 'not-attempted', reason: 'Client is closing.' }, reason: 'Status check was not attempted (Client is closing.).' },
    {
      payload: { kind: 'reported', result: { code: 4, stdout: '', stderr: 'dsh-pi-tui daemon: MANAGER_OR_OS_FAILURE: manager failed\n' } },
      reason: 'OS service manager reported an error.',
    },
    { payload: status(['host=stopped', 'unit=none', 'user-manager=error']), reason: 'The OS service manager could not be queried.' },
    { payload: status(['host=stopped', 'unit=example.service', 'unit-state=unknown']), reason: 'The OS service state could not be confirmed.' },
    { payload: status(['host=stopped', 'unit=example.service', 'unit-state=inactive', 'unit-file-state=unknown']), reason: 'The login autostart state could not be confirmed.' },
    { payload: status(['unit=none', 'unit-state=not-found']), reason: 'The service status response was incomplete.' },
    { payload: status(['host=stopped', 'unit-state=not-found']), reason: 'The service status response was incomplete.' },
  ]
  for (const { payload, reason } of cases) {
    const view = projectDaemonSetupView('linux', 'profile-a', payload)
    assert.equal(view.kind, 'read-error')
    assert.equal(view.statusLines[0], 'Status: Could not read service status')
    assert.ok(view.statusLines.some(line => line.includes(reason)), `expected reason ${reason} in ${view.statusLines.join(' | ')}`)
    assert.deepEqual(view.noticeLines, ['Run outside the TUI to inspect: dsh --profile profile-a daemon status'])
    assert.deepEqual(view.choices.map(choice => choice.id), ['retry-status', 'later'])
    assert.deepEqual(view.choices.map(choice => choice.label), ['Retry status check', 'Later'])
  }
})

test('status error detail is kept human-readable and control-safe', () => {
  const view = projectDaemonSetupView('linux', 'profile-a', {
    kind: 'reported',
    result: {
      code: 4,
      stdout: '',
      stderr: 'dsh-pi-tui daemon: MANAGER_OR_OS_FAILURE: bad \u001b[31mmanager\u001b[0m\u0007 line\n',
    },
  })
  assert.equal(view.kind, 'read-error')
  const text = [...view.statusLines, ...view.noticeLines].join('\n')
  assert.ok(text.includes('bad manager line'))
  assert.doesNotMatch(text, /[\u0007\u001b]/u)
})

test('daemon CLI commands sanitize untrusted profile and subcommand values', () => {
  assert.equal(daemonCliCommand(undefined, '--help'), 'dsh --profile <name> daemon --help')
  const command = daemonCliCommand('pro\u001b[31mfile\nbad', 'status\u001b]0;title\u0007')
  assert.match(command, /^dsh --profile .+ daemon status$/u)
  assert.doesNotMatch(command, /[\u0000-\u001f\u007f\u001b]/u)
})

test('only optional service actions map to management intents; stop/start/restart never appear', () => {
  assert.deepEqual(daemonSetupActionIntent('install-autostart'), { verb: 'install', autostart: true })
  assert.deepEqual(daemonSetupActionIntent('install-only'), { verb: 'install' })
  assert.deepEqual(daemonSetupActionIntent('enable'), { verb: 'enable' })
  assert.deepEqual(daemonSetupActionIntent('disable'), { verb: 'disable' })
  assert.deepEqual(daemonSetupActionIntent('uninstall'), { verb: 'uninstall' })
  const verbs: readonly string[] = (['install-autostart', 'install-only', 'enable', 'disable', 'uninstall'] as const)
    .map(action => daemonSetupActionIntent(action).verb)
  assert.deepEqual(new Set(verbs), new Set(['install', 'enable', 'disable', 'uninstall']))
  assert.ok(!verbs.includes('stop') && !verbs.includes('start') && !verbs.includes('restart'))
})

test('success outcomes explain platform-specific installation results and keep actionable notes', () => {
  const linuxStatic = daemonSetupOutcomeLines('linux', 'profile-a', outcome(
    'install-autostart', 0,
    'profile=profile-a\nunit=example.service\nunit-file-state=static\n',
    'dsh-pi-tui daemon: note: Linger is disabled for the current user. To start at system boot and keep the user manager running after logout, run: loginctl enable-linger\n'
      + 'dsh-pi-tui daemon: note: the native unit-file-state is static; no login enablement was established. If desired, adjust the definition (for example add [Install] with WantedBy=default.target and reload), then run daemon enable again\n',
  ))
  assert.equal(linuxStatic[0], 'User service installed, but login autostart is not active (static unit).')
  assert.ok(linuxStatic.includes('Linger is disabled for this user. To start before login or keep running after logout, run: loginctl enable-linger'))
  assert.ok(linuxStatic.includes('Add an [Install] section with WantedBy=default.target, reload systemd, then run: dsh --profile profile-a daemon enable'))
  assert.equal(linuxStatic.at(-1), 'The current Host is unchanged.')
  assert.doesNotMatch(linuxStatic.join('\n'), /unit-file-state=|Linger is disabled for the current user/u)

  const linuxUnknownLinger = daemonSetupOutcomeLines('linux', 'profile-a', outcome(
    'enable', 0, 'unit-file-state=enabled\n',
    'dsh-pi-tui daemon: note: Linger could not be confirmed; query loginctl show-user <uid> -p Linger --value manually\n',
  ))
  assert.equal(linuxUnknownLinger[0], 'Login autostart enabled.')
  assert.ok(linuxUnknownLinger.includes('Linger status could not be confirmed; check with loginctl show-user <uid> -p Linger --value.'))

  const macPreserved = daemonSetupOutcomeLines('darwin', 'profile-a', outcome(
    'install-autostart', 0, 'profile=profile-a\nunit=example.plist\n',
    'dsh-pi-tui daemon: note: existing definition preserved; --autostart applies only to a new installation; run "daemon uninstall" then "daemon install --autostart" to recreate it\n',
  ))
  assert.equal(macPreserved[0], 'Existing LaunchAgent preserved (automatic startup applies only to a new installation).')
  assert.ok(macPreserved.includes('To recreate with automatic startup, run outside the TUI: dsh --profile profile-a daemon uninstall, then dsh --profile profile-a daemon install --autostart.'))
  assert.equal(macPreserved.at(-1), 'The current Host is unchanged.')

  assert.equal(daemonSetupOutcomeLines('darwin', 'profile-a', outcome('install-only', 0, ''))[0],
    'LaunchAgent installed (manual startup).')
  assert.equal(daemonSetupOutcomeLines('linux', 'profile-a', outcome('install-only', 0, ''))[0],
    'User service installed (login autostart not enabled).')
  assert.equal(daemonSetupOutcomeLines('linux', 'profile-a', outcome('enable', 0, 'unit-file-state=static\n'))[0],
    'Login autostart could not be established (unit is static).')
  assert.equal(daemonSetupOutcomeLines('linux', 'profile-a', outcome('disable', 0, ''))[0], 'Login autostart disabled.')
  assert.equal(daemonSetupOutcomeLines('linux', 'profile-a', outcome('uninstall', 0, ''))[0], 'User service removed.')
  assert.equal(daemonSetupOutcomeLines('darwin', 'profile-a', outcome('uninstall', 0, ''))[0], 'LaunchAgent removed.')
  assert.equal(daemonSetupOutcomeLines('win32', 'profile-a', outcome('uninstall', 0, ''))[0], 'Windows login task removed.')
  assert.equal(daemonSetupOutcomeLines('win32', 'profile-a', outcome(
    'install-autostart', 0, '',
    'dsh-pi-tui daemon: note: existing definition preserved; --autostart applies only to a new installation\n',
  ))[0], 'Existing Windows login task preserved.')
  assert.equal(daemonSetupOutcomeLines('win32', 'profile-a', outcome('install-autostart', 0, ''))[0],
    'Windows login task registered.')
})

test.each([
  ['IDENTITY_OR_OWNERSHIP_REFUSED', 3, 'Action refused: existing service definition or process is not owned by this profile.'],
  ['SERVICE_NOT_INSTALLED', 3, 'Service is not installed for this profile yet.'],
  ['DAEMON_CONTROL_BUSY', 5, 'Another daemon management command is currently running for this profile. Wait for it to finish and retry.'],
  ['MANAGER_OR_OS_FAILURE', 4, 'OS service manager reported an error.'],
  ['UNSUPPORTED_PLATFORM', 3, 'This action is not supported on this platform.'],
  ['LOG_SOURCE_UNAVAILABLE', 4, 'Service logs are unavailable.'],
] as const)('%s failures are translated without exposing internal codes', (code, exit, headline) => {
  const lines = daemonSetupOutcomeLines('linux', 'profile-a', outcome(
    'install-autostart', exit, '',
    `dsh-pi-tui daemon: ${code}: foreign unit\n`,
  ))
  assert.equal(lines[0], headline)
  assert.equal(lines[1], 'foreign unit')
  assert.equal(lines.at(-1), 'The current Host is unchanged.')
  assert.doesNotMatch(lines.join('\n'), new RegExp(code, 'u'))
})

test('transition uncertainty replaces the unchanged reassurance with a verification command', () => {
  const lines = daemonSetupOutcomeLines('linux', 'profile-a', outcome(
    'install-autostart', 5, '',
    'dsh-pi-tui daemon: TRANSITION_UNCERTAIN: manager state unavailable\n',
  ))
  assert.equal(lines[0], 'Outcome uncertain: the OS service manager state could not be confirmed.')
  assert.equal(lines.at(-1), 'Verify the current state with: dsh --profile profile-a daemon status')
  assert.ok(!lines.includes('The current Host is unchanged.'))
})

test('an install that succeeded before enable failed names the retry command', () => {
  const lines = daemonSetupOutcomeLines('linux', 'profile-a', outcome(
    'install-autostart', 4, '',
    'dsh-pi-tui daemon: MANAGER_OR_OS_FAILURE: enable failed\n'
      + 'dsh-pi-tui daemon: note: the profile unit is installed; retry with "daemon enable" after resolving the error\n',
  ))
  assert.equal(lines[0], 'OS service manager reported an error.')
  assert.ok(lines.includes('The user service was installed, but enabling login autostart failed. Retry after resolving the error: dsh --profile profile-a daemon enable'))
  assert.equal(lines.at(-1), 'The current Host is unchanged.')
})

test('unknown and not-attempted outcomes use the action label and sanitize the reason', () => {
  assert.deepEqual(
    daemonSetupOutcomeLines('linux', 'profile-a', { kind: 'unknown', action: 'install-autostart' }),
    ['Install and enable user service: outcome could not be confirmed. Verify with: dsh --profile profile-a daemon status'],
  )
  const notAttempted = daemonSetupOutcomeLines('darwin', 'profile-a', {
    kind: 'not-attempted',
    action: 'uninstall',
    reason: 'Client is closing.\u001b[31m',
  })
  assert.deepEqual(notAttempted, [
    'Uninstall LaunchAgent: not attempted (Client is closing.). The current Host is unchanged.',
  ])
})
