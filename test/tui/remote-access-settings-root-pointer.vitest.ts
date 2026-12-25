/**
 * The Settings Workspace root's pointer delegation over the REAL
 * RemoteAccessSettingsPage tenant: one Settings lease, the painted bar's Esc
 * target and the complete pointer-only journey
 * (enter → edit → apply → save → copy login link → back).
 *
 * The root owns the physical last row and forwards the child's delegated
 * bar spans; this case drives `onCellPress`/`onCellClick` at the painted grid
 * exactly like the Settings workspace tests do.
 *
 * @module @xmoon76/dsh-pi-tui/remote-access-settings-root-pointer.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { stripTerminalSequences } from '@xmoon76/pi-tui'
import {
  SettingsWorkspacePanel,
  type SettingsWorkspacePanelIntents,
  type SettingsWorkspaceRow,
  type SettingsWorkspaceSnapshot,
} from '../../src/tui/panels/settings-workspace-panel.ts'
import { RemoteAccessSettingsPage } from '../../src/tui/panels/remote-access-settings-page.ts'
import type { RemoteAccessStatus } from '../../src/runtime/remote-access-port.ts'
import type { RemoteNetworkPreferenceUpdate, WebStartupPreferenceState } from '../../src/runtime/config-port.ts'

const COLUMNS = 120
const ROWS = 34

const STATUS: RemoteAccessStatus = {
  bindHost: '192.168.1.5',
  port: 3081,
  listenOrigin: 'http://192.168.1.5:3081',
  publicUrl: '',
  trustedHosts: [],
  advertisedBaseUrl: 'http://192.168.1.5:3081/',
  reachability: 'lan-direct',
  webserverOverridden: false,
}

const ROW: SettingsWorkspaceRow = {
  id: 'remote-access',
  category: 'general',
  label: 'Remote access',
  summary: 'Live network status · next Host start',
  scope: 'DSH Host · running network/reachability state',
  freshness: 'runtime',
  description: 'runtime network status and next-start network policy',
  specialist: 'remote-access',
}

function snapshot(): SettingsWorkspaceSnapshot {
  return { configReadiness: 'ready', capturedAt: 0, rows: [ROW] }
}

async function settle(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve))
  await Promise.resolve()
}

test('the root-owned bar target completes the pointer-only Remote access journey in the ONE Settings lease', async () => {
  const generation = {}
  let preferenceAuthority = {}
  let preference: Omit<WebStartupPreferenceState, 'generation'> = {
    autoStart: false,
    revision: 7,
    userOverridden: false,
    network: {
      bindHost: '192.168.1.5',
      port: 'auto',
      publicUrl: '',
      trustedHosts: [],
      userOverridden: { bindHost: true, port: true, publicUrl: false, trustedHosts: false },
    },
  }
  const commits: RemoteNetworkPreferenceUpdate[] = []
  const copied: string[] = []
  const loginCalls: unknown[] = []
  let doneCalls = 0
  let pendingRender = false
  let page: RemoteAccessSettingsPage | undefined
  const intents: SettingsWorkspacePanelIntents = {
    aboutVersionFacts: { tui: '0.7.0', dsh: undefined },
    rows: () => ROWS,
    columns: () => COLUMNS,
    requestRender: () => { pendingRender = true },
    notice: () => undefined,
    onClose: () => {},
    onCopy: () => {},
    createRemoteAccessPage: (rootDone) => {
      page = new RemoteAccessSettingsPage({
        readStatus: async () => STATUS,
        getLoginUrl: async (expectedGeneration) => {
          loginCalls.push(expectedGeneration)
          return { url: 'http://192.168.1.5:3081/?token=SECRET-ROOT-TOKEN' }
        },
        copyToClipboard: async (text) => { copied.push(text); return true },
        currentGeneration: () => generation,
        subscribeGeneration: () => () => {},
        readPreference: () => ({ ...preference, generation: preferenceAuthority }),
        configReadiness: () => 'ready',
        commitNetwork: async (value, revision, commitGeneration) => {
          commits.push(value)
          if (revision !== preference.revision || !Object.is(commitGeneration, preferenceAuthority)) {
            return { outcome: 'not-saved', reason: 'stale' }
          }
          preference = {
            ...preference,
            revision: revision + 1,
            network: {
              ...value,
              trustedHosts: [...value.trustedHosts],
              userOverridden: preference.network!.userOverridden,
            },
          }
          return { outcome: 'verified' }
        },
        profileName: 'pi-tui',
        runOwned: (_label, task, onError) => {
          void Promise.resolve().then(task).catch(onError)
        },
        diagnose: () => {},
        requestRender: () => { pendingRender = true },
        done: () => {
          doneCalls += 1
          rootDone()
        },
      })
      return page
    },
  }
  const panel = new SettingsWorkspacePanel({ readSnapshot: snapshot }, intents, {
    initialRowId: 'remote-access',
    initialSpecialist: 'remote-access',
  })
  const plain = (): string => panel.render(COLUMNS).map(stripTerminalSequences).join('\n')
  const click = (x: number, y: number): void => {
    panel.onCellPress(x, y)
    panel.onCellClick(x, y)
  }
  const lineAndCol = (frame: string, predicate: (line: string) => boolean): { row: number; col: number } => {
    const lines = frame.split('\n')
    const row = lines.findIndex(predicate)
    assert.ok(row >= 0, `the painted frame must contain the target:\n${frame}`)
    return { row, col: 0 }
  }

  let frame = plain()
  await panel.whenInitialSpecialistSettled()
  assert.match(frame, /Settings · Host · Remote access/u)
  await settle()
  frame = plain()
  assert.match(frame, /Copy login link/u, 'the live page mounted in the same Settings lease')
  assert.match(frame, /Reachability\s+lan-direct/u)

  // 1. Click the Port row's complete Change… affordance.
  let portRow = lineAndCol(frame, line => line.includes('Port') && line.includes('Change…')).row
  click(frame.split('\n')[portRow]!.indexOf('Change…'), portRow)
  frame = plain()
  assert.match(frame, /Edit Port/u, 'the pointer click opened the editor')

  // 2. Type the new value (keyboard text input) and click the painted Apply row.
  for (let i = 0; i < 32; i += 1) {
    // The root forwards only real Esc while the child awaits its repaint; the
    // test repaints after every forwarded key exactly like the live screen.
    panel.handleInput('\x7f')
    plain()
  }
  panel.handleInput('3081')
  frame = plain()
  const applyRow = lineAndCol(frame, line => /^\s*Apply(\s|$)/u.test(line)).row
  click(frame.split('\n')[applyRow]!.indexOf('Apply'), applyRow)
  frame = plain()
  assert.match(frame, /Save changes/u, 'Apply staged the draft only')
  assert.equal(commits.length, 0)

  // 3. Click Save changes, let the checked write settle, then confirm the Saved state.
  const saveRow = lineAndCol(frame, line => line.includes('Save changes')).row
  click(frame.split('\n')[saveRow]!.indexOf('Save changes'), saveRow)
  await settle()
  frame = plain()
  assert.equal(commits.length, 1, 'one setNetwork write')
  assert.match(frame, /Saved/u)

  // 4. Click Copy login link: one explicit link request, no painted URL.
  const linkRow = lineAndCol(frame, line => line.includes('Copy login link')).row
  click(frame.split('\n')[linkRow]!.indexOf('Copy login link'), linkRow)
  await settle()
  frame = plain()
  assert.equal(loginCalls.length, 1)
  assert.equal(loginCalls[0], generation)
  assert.deepEqual(copied, ['http://192.168.1.5:3081/?token=SECRET-ROOT-TOKEN'])
  assert.doesNotMatch(frame, /SECRET-ROOT-TOKEN/u)

  // 5. The ROOT-owned physical last row paints the child's Esc span and
  //    activates it through the same handleInput ladder.
  const lines = frame.split('\n')
  const barRow = lines.length - 1
  assert.match(lines[barRow] ?? '', /Back \[Esc\]/u)
  click(lines[barRow]!.indexOf('Back [Esc]') + 1, barRow)
  frame = plain()
  assert.match(frame, /Settings · Host · Rows/u, 'the root restores the Host Rows level')
  assert.equal(doneCalls, 1, 'the child\'s done ran exactly once')
})
