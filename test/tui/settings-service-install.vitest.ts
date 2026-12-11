/**
 * The Settings service-install follow-up: the ONE optional service-install follow-up inside the SAME
 * Settings lease.
 *
 * Evidence level: mounted panel behaviour (L2). It proves the verified
 * `direct → daemon` follow-up is presented exactly once, that `Not now`/Esc
 * perform zero admin IO, that a single explicit confirmation drives exactly one
 * install through the command layer, and that a stale or superseded settlement
 * never repaints a newer follow-up.
 * @module @xmoon76/dsh-pi-tui/settings-service-install.test
 */

import assert from 'node:assert/strict'
import { test, afterEach } from 'vitest'
import {
  SettingsWorkspacePanel,
  type SettingsWorkspaceCommitOutcome,
  type SettingsWorkspacePanelIntents,
  type SettingsWorkspaceSnapshot,
} from '../../src/tui/panels/settings-workspace-panel.ts'

const mounted = new Set<SettingsWorkspacePanel>()
afterEach(() => { for (const panel of mounted) panel.dispose(); mounted.clear() })

const stripAnsi = (line: string): string => line.replace(/\x1b\[[0-9;]*m/gu, '').trimEnd()

const backendRow = () => ({
  id: 'startup-backend' as const,
  category: 'general',
  label: 'Backend',
  summary: 'Daemon',
  value: 'Daemon',
  scope: 'DSH Host profile · next cold launch',
  freshness: 'ready' as const,
  description: 'Which backend a new launch runs',
  edit: {
    field: 'startup-backend' as const,
    primary: 'persisted' as const,
    runtime: 'Applies on next launch; current TUI/Host remains unchanged',
    persisted: 'Daemon',
    revision: 3,
    options: [
      { value: 'Direct', label: 'Direct', available: true, current: false },
      { value: 'Daemon', label: 'Daemon', available: true, current: true },
    ],
  },
})

const SNAPSHOT: SettingsWorkspaceSnapshot = {
  configReadiness: 'ready',
  capturedAt: 0,
  rows: [backendRow()],
} as SettingsWorkspaceSnapshot

function setup(options: {
  readonly rows?: number | (() => number)
  readonly installable?: boolean
  readonly onBackendServiceInstall?: (settle: (result: { ok: boolean; detail?: string }) => void) => void
  readonly snapshot?: () => SettingsWorkspaceSnapshot
} = {}): {
  readonly panel: SettingsWorkspacePanel
  readonly settlements: ((outcome: SettingsWorkspaceCommitOutcome) => void)[]
  readonly installCalls: () => number
  readonly renders: () => number
} {
  let renders = 0
  let installCalls = 0
  const settlements: ((outcome: SettingsWorkspaceCommitOutcome) => void)[] = []
  const intents: SettingsWorkspacePanelIntents = {
    aboutVersionFacts: { tui: '0.5.7', dsh: '0.2.2-rc.5' },
    rows: () => typeof options.rows === 'function' ? options.rows() : options.rows ?? 40,
    columns: () => 120,
    requestRender: () => { renders += 1 },
    notice: () => undefined,
    onClose: () => {},
    onCopy: () => {},
    onCommit: (request, settle) => {
      settlements.push(settle)
      void request
    },
    ...(options.onBackendServiceInstall === undefined
      ? {}
      : {
          onBackendServiceInstall: (settle) => {
            installCalls += 1
            options.onBackendServiceInstall!(settle)
          },
        }),
  }
  const panel = new SettingsWorkspacePanel(
    { readSnapshot: options.snapshot ?? (() => SNAPSHOT) },
    intents,
    { initialRowId: 'startup-backend' },
  )
  mounted.add(panel)
  return { panel, settlements, installCalls: () => installCalls, renders: () => renders }
}

const renderText = (panel: SettingsWorkspacePanel): string =>
  panel.render(120).map(stripAnsi).join('\n')

/** Paint a frame (the painted grants need a real render), then deliver one key. */
const press = (panel: SettingsWorkspacePanel, key: string): void => {
  panel.render(120)
  panel.handleInput(key)
}

test('a verified direct→daemon commit offers the follow-up with the frozen copy and both actions', () => {
  const { panel, settlements } = setup()
  // Open the Backend row's Detail and commit Daemon through the real choice.
  press(panel, '\r') // rows → detail (choice opens on the Backend row)
  press(panel, '\x1b[B') // move candidate to Daemon
  press(panel, '\r') // Confirm
  assert.equal(settlements.length, 1)
  settlements[0]!({ outcome: 'verified', followUp: { kind: 'daemon-service-install', installable: true } })
  const text = renderText(panel)
  assert.match(text, /Optional OS supervision/u)
  assert.match(text, /Daemon works without installing a service\./u)
  assert.match(text, /Install creates this Profile's user service only/u)
  assert.match(text, /Not installed by this action/u)
  assert.match(text, /Install service/u)
  assert.match(text, /Not now/u)
})

test('Esc withdraws the follow-up with zero admin IO and keeps the verified save', () => {
  let installCalls = 0
  const { panel, settlements } = setup({
    onBackendServiceInstall: () => { installCalls += 1 },
  })
  press(panel, '\r') // rows → detail (choice opens on the Backend row)
  press(panel, '\x1b[B') // move candidate to Daemon
  press(panel, '\r') // Confirm
  settlements[0]!({ outcome: 'verified', followUp: { kind: 'daemon-service-install', installable: true } })
  press(panel, '\x1b')
  assert.doesNotMatch(renderText(panel), /Optional OS supervision/u)
  assert.equal(installCalls, 0)
})

test('one explicit `Install service` confirmation drives exactly ONE install, then reports the result', () => {
  let settleInstall: ((result: { ok: boolean; detail?: string }) => void) | undefined
  const { panel, settlements, installCalls } = setup({
    onBackendServiceInstall: (settle) => { settleInstall = settle },
  })
  press(panel, '\r') // rows → detail (choice opens on the Backend row)
  press(panel, '\x1b[B') // move candidate to Daemon
  press(panel, '\r') // Confirm
  settlements[0]!({ outcome: 'verified', followUp: { kind: 'daemon-service-install', installable: true } })
  // Tab moves the focus to `Install service`; Enter commits it once.
  press(panel, '\t')
  press(panel, '\r')
  assert.equal(installCalls(), 1)
  // The installing seat locks: a second Enter cannot dispatch a second install.
  press(panel, '\r')
  assert.equal(installCalls(), 1, 'the installing seat accepts no second confirmation')
  assert.match(renderText(panel), /Installing service…/u)
  settleInstall!({ ok: true })
  assert.match(renderText(panel), /Service installed \(or already owned\)/u)
  assert.doesNotMatch(renderText(panel), /Installing service…/u)
})

test('a failed install reports the truthful refusal and keeps the Daemon save', () => {
  let settleInstall: ((result: { ok: boolean; detail?: string }) => void) | undefined
  const { panel, settlements } = setup({
    onBackendServiceInstall: (settle) => { settleInstall = settle },
  })
  press(panel, '\r') // rows → detail (choice opens on the Backend row)
  press(panel, '\x1b[B') // move candidate to Daemon
  press(panel, '\r') // Confirm
  settlements[0]!({ outcome: 'verified', followUp: { kind: 'daemon-service-install', installable: true } })
  press(panel, '\t')
  press(panel, '\r')
  settleInstall!({ ok: false, detail: 'the user manager cannot verify the profile unit' })
  const text = renderText(panel)
  assert.match(text, /Install could not be verified/u)
  assert.doesNotMatch(text, /Service installed/u, 'a refusal never claims a success')
})

test('an installable=false follow-up paints the truthful platform line and no actable install', () => {
  const { panel, settlements } = setup()
  press(panel, '\r') // rows → detail (choice opens on the Backend row)
  press(panel, '\x1b[B') // move candidate to Daemon
  press(panel, '\r') // Confirm
  settlements[0]!({ outcome: 'verified', followUp: { kind: 'daemon-service-install', installable: false } })
  const text = renderText(panel)
  assert.match(text, /Daemon service install is available on/u, 'the truthful platform line is painted')
  assert.doesNotMatch(text, /Install service/u, 'no actable install control exists without the capability')
})

test('a non-verified outcome never offers the follow-up', () => {
  const { panel, settlements } = setup()
  press(panel, '\r') // rows → detail (choice opens on the Backend row)
  press(panel, '\x1b[B') // move candidate to Daemon
  press(panel, '\r') // Confirm
  settlements[0]!({ outcome: 'not-saved', reason: 'the Host settings changed' })
  assert.doesNotMatch(renderText(panel), /Optional OS supervision/u)
})

test('a superseded settlement (a newer request) cannot repaint an older follow-up', () => {
  const { panel, settlements } = setup()
  press(panel, '\r') // rows → detail (choice opens on the Backend row)
  press(panel, '\x1b[B') // move candidate to Daemon
  press(panel, '\r') // Confirm
  const first = settlements[0]!
  first({ outcome: 'verified', followUp: { kind: 'daemon-service-install', installable: true } })
  assert.match(renderText(panel), /Optional OS supervision/u, 'the first verified round earns its follow-up')
  // A newer dispatch bumps the request identity: the old settle is now stale.
  press(panel, '\x1b') // Esc withdraws the follow-up
  press(panel, '\r') // rows → detail (choice opens again)
  press(panel, '\x1b[B')
  press(panel, '\r') // Confirm again → a NEW commit request
  assert.equal(settlements.length, 2)
  // The FIRST (stale) settle must never revive a follow-up for this seat.
  first({ outcome: 'verified', followUp: { kind: 'daemon-service-install', installable: true } })
  assert.doesNotMatch(renderText(panel), /Optional OS supervision/u, 'a stale settlement never repaints')
})

test('the follow-up refuses an unread risk block even at the actions, and grants after reading', () => {
  let rows = 40
  const { panel, settlements, installCalls } = setup({ rows: () => rows, onBackendServiceInstall: () => {} })
  press(panel, '\r')
  press(panel, '\x1b[B')
  press(panel, '\r')
  assert.equal(settlements.length, 1)
  // Shrink before the settlement paints the risk.
  rows = 10
  settlements[0]!({ outcome: 'verified', followUp: { kind: 'daemon-service-install', installable: true } })
  press(panel, '\x1b[F')
  const bottom = renderText(panel)
  assert.match(bottom, /Install service/u)
  assert.doesNotMatch(bottom, /Daemon works without installing/u)
  press(panel, '\t')
  press(panel, '\r')
  assert.equal(installCalls(), 0)
  // Read the entire block and both actions in a current frame.
  rows = 40
  press(panel, '\x1b[H')
  assert.match(renderText(panel), /Daemon works without installing/u)
  press(panel, '\t')
  press(panel, '\r')
  assert.equal(installCalls(), 1)
})
