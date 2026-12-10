/**
 * Local shell card rendering and settlement.
 * @module @xmoon76/dsh-pi-tui/input-experience.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'node:test'
import { TuiApp, type TuiAppEventsBase } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

/** Re-vendor lifecycle follow-up P3: every TuiApp started in this file is
 * stopped after each test — the process's single-live-TUI slot (the
 * vendored keybindings are process-global) is held only by LIVE surfaces,
 * so a test that starts an app must not leak the slot into the next test
 * (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})


function startApp(overrides: Partial<TuiAppEventsBase> = {}): { vt: VirtualTerminal; app: TuiApp; submitted: string[] } {
  const vt = new VirtualTerminal(80, 24)
  const submitted: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: (text) => submitted.push(text),
    onExit: () => {},
    ...overrides,
  })
  app.start()
  startedApps.add(app)
  return { vt, app, submitted }
}

async function viewport(vt: VirtualTerminal): Promise<string> {
  await vt.waitForRender()
  return vt.getViewport().join('\n')
}

test('local shell cards render, settle in place, and clear', async () => {
  const { vt, app } = startApp()
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: 'ls -la', result: '', status: 'running',
  })
  let view = await viewport(vt)
  assert.ok(view.includes('Shell ls -la [running]'), `running card missing:\n${view}`)
  assert.ok(view.includes('ls -la'), `args missing:\n${view}`)
  app.updateLastLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: 'ls -la', result: 'total 8\n[exit 0]', status: 'ok',
  })
  view = await viewport(vt)
  assert.ok(view.includes('exit 0'), `result missing:\n${view}`)
  app.clearLocalMessages()
  view = await viewport(vt)
  assert.ok(!view.includes('Shell'), `card not cleared:\n${view}`)
})

test('a settled card updates by identity, never the newest card', async () => {
  const { vt, app } = startApp()
  // `!cmd1` running; its settle callback holds this reference.
  const first = app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: 'cmd1', result: '', status: 'running',
  })
  // `!cmd2` starts before cmd1 settles (cmd1 was aborted/killed).
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: 'cmd2', result: '', status: 'running',
  })
  // cmd1's close event arrives late: it must touch only ITS card.
  app.updateLocalMessage(first, {
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: 'cmd1', result: 'aborted', status: 'error',
  })
  await viewport(vt)
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('aborted'), `cmd1 settlement missing:\n${view}`)
  assert.ok(!view.includes('abortedcmd2') && view.includes('cmd2'), `cmd2 card corrupted:\n${view}`)
  assert.ok(
    !view.includes('cmd1') || view.includes('aborted'),
    `cmd1 card must show its own settlement:\n${view}`,
  )
})

test('clearSettledLocalMessages drops settled cards and keeps running ones', async () => {
  const { vt, app } = startApp()
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: 'done1', result: '[exit 0]', status: 'ok',
  })
  const running = app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: 'live2', result: '', status: 'running',
  })
  app.pushLocalMessage({
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: 'failed3', result: 'failed: boom', status: 'error',
  })
  app.clearSettledLocalMessages()
  let view = await viewport(vt)
  assert.ok(!view.includes('done1'), `settled ok card must clear:\n${view}`)
  assert.ok(!view.includes('failed3'), `settled error card must clear:\n${view}`)
  assert.ok(view.includes('live2'), `running card must survive:\n${view}`)
  // The running card later settles; the next dismissal takes it too.
  app.updateLocalMessage(running, {
    kind: 'tool', turn: Number.POSITIVE_INFINITY, name: 'shell',
    args: 'live2', result: '[exit 0]', status: 'ok',
  })
  app.clearSettledLocalMessages()
  view = await viewport(vt)
  assert.ok(!view.includes('live2'), `newly settled card must clear on the next dismissal:\n${view}`)
})
