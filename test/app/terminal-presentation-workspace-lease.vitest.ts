/**
 * Terminal presentation across real workspace screen leases: the Settings and
 * Job leases stop the return screen and start a lease screen, so the progress
 * presentation must retire the live record on leave, re-assert the effective
 * state on the lease screen, and re-assert it again on the restored screen.
 * Headless integration over the production `TuiApp` and `VirtualTerminal`.
 * @module @xmoon76/dsh-pi-tui/terminal-presentation-workspace-lease
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { TuiApp } from '../../src/tui-app.ts'
import type { SettingsWorkspaceSource } from '../../src/tui/panels/settings-workspace-panel.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

/** Every TuiApp started here is disposed after each test: the process's
 *  single-live-TUI slot (the vendored keybindings are process-global) is held
 *  only by LIVE surfaces. */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const ABOUT_VERSION_FACTS = { tui: '0.0.0-test', dsh: '0.0.0-test' }

function settingsWorkspaceSource(): SettingsWorkspaceSource {
  return {
    readSnapshot: () => ({
      configReadiness: 'ready',
      capturedAt: 0,
      rows: [],
    }),
  }
}

/** A started real TuiApp whose VirtualTerminal records the ordered physical
 *  progress protocol writes: `9;4:<state>` for the boolean progress sink and
 *  `7501:<state>[:kind]` for every OSC 7501 record written through `write`. */
function mountApp(): { vt: VirtualTerminal; app: TuiApp; timeline: string[] } {
  const vt = new VirtualTerminal(100, 30)
  const timeline: string[] = []
  vt.setProgress = (active: boolean): void => {
    timeline.push(active ? '9;4:active' : '9;4:clear')
  }
  const write = vt.write.bind(vt)
  vt.write = (data: string): void => {
    for (const match of data.matchAll(/\x1b\]7501;state=([^:\x1b]*)(?::kind=([^:\x1b]*))?[^\x1b]*\x1b\\/g)) {
      timeline.push(match[2] === undefined ? `7501:${match[1]}` : `7501:${match[1]}:${match[2]}`)
    }
    write(data)
  }
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  return { vt, app, timeline }
}

test('a Settings workspace lease retires the live record, re-asserts the running state on the lease screen, and restores it on close', async () => {
  const { vt, app, timeline } = mountApp()
  assert.deepEqual(timeline, ['9;4:clear', '7501:idle'], 'precondition: the started surface projects the idle state')
  app.setTerminalProgress(true)
  await vt.waitForRender()
  assert.deepEqual(timeline, ['9;4:clear', '7501:idle', '9;4:active', '7501:working'],
    'precondition: the mounted return surface projects the running state')

  const handle = app.openSettingsWorkspace(settingsWorkspaceSource(), { aboutVersionFacts: ABOUT_VERSION_FACTS })
  await vt.waitForRender()
  assert.deepEqual(timeline.slice(4), ['7501:clear', '9;4:active', '7501:working'],
    'opening the lease retires the live 7501 record before the return screen stops, then the lease screen asserts the running state')

  app.setTerminalProgress(false, 'done')
  await vt.waitForRender()
  assert.deepEqual(timeline.slice(7), ['9;4:clear', '7501:done'],
    'the lease screen owns presentation, so a status change projects onto it')

  handle.close()
  await vt.waitForRender()
  assert.deepEqual(timeline.slice(9), ['9;4:clear', '7501:done'],
    'closing the lease re-asserts the current effective state on the restored screen')

  const beforeRepeat = timeline.length
  app.setTerminalProgress(false, 'done')
  await vt.waitForRender()
  assert.equal(timeline.length, beforeRepeat,
    'the restored surface still owns the terminal, so a repeated state stays physically inert')
})

test('a Job workspace lease re-asserts the running state on the new screen and on the restored screen', async () => {
  const { vt, app, timeline } = mountApp()
  app.setTerminalProgress(true)
  await vt.waitForRender()
  assert.deepEqual(timeline, ['9;4:clear', '7501:idle', '9;4:active', '7501:working'],
    'precondition: the mounted surface projects the running state')

  const handle = app.openJobInspector({
    initial: { opening: { jobId: 'job-a', kind: 'bash', label: 'job a', status: 'running' } },
    canStop: () => false,
    onStop: () => {},
    onClose: () => {},
  })
  await vt.waitForRender()
  assert.deepEqual(timeline.slice(4), ['7501:clear', '9;4:active', '7501:working'],
    'opening the Job lease retires the live 7501 record, then the Job screen asserts the running state')

  handle.close()
  await vt.waitForRender()
  assert.deepEqual(timeline.slice(7), ['9;4:active', '7501:working'],
    'closing the Job lease re-asserts the still-running state on the restored screen')
})
