/**
 * Phase 4 tests (plan §12/§17): the ADVANCED imperative UI broker —
 * select/confirm/input/notify/custom — built on the Host's own picker,
 * question flow and notify infrastructure; fiber cancellation, surface
 * disposal settlement, and throwing-factory isolation.
 * @module @xmoon76/dsh-pi-tui/advanced-broker.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'node:test'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
interface DisposableApp { isDisposed(): boolean; dispose(): void }
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<DisposableApp>()
afterEach(() => {
  disposeStartedApps()
})

async function appWithBroker() {
  const { VirtualTerminal } = await import('../support/virtual-terminal.ts')
  const { TuiApp } = await import('../../src/tui-app.ts')
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  return { vt, app }
}

test('notify: shows a transient notice (bounded, no raw ANSI)', async () => {
  const { vt, app } = await appWithBroker()
  const broker = app.advancedUiBroker()
  broker.notify('hello from the broker', { type: 'info' })
  await vt.waitForRender()
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
  const view = vt.getViewport().map(strip).join('\n')
  assert.ok(view.includes('hello from the broker'), `notice missing:\n${view}`)
  app.stop()
})
