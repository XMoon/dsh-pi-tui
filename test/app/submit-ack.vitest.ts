/**
 * Headless tests for the local submit acknowledgement (plan D): the
 * submit-ack state machine (accept → settle, idempotent settles, elapsed)
 * and the working-row rendering ("Submitting…" / "Queued…" above the
 * editor, before any authoritative DSH event).
 * @module @xmoon76/dsh-pi-tui/submit-ack.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import {
  acceptSubmitAck,
  freshSubmitAckState,
  settleSubmitAck,
} from '../../src/app/submission/ack.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

// ── state machine ───────────────────────────────────────────────────────────

test('newest gesture owns the pending ACK; only its terminal or authoritative settlement clears it', () => {
  const state = freshSubmitAckState()
  assert.equal(settleSubmitAck(state, { now: 100 }), undefined)
  const old = acceptSubmitAck(state, { detail: 'submit', now: 100 })
  const current = acceptSubmitAck(state, { detail: 'queued', now: 200 })
  assert.equal(state.detail, 'queued')
  assert.equal(settleSubmitAck(state, { now: 250, token: old }), undefined)
  assert.equal(state.detail, 'queued')
  assert.equal(settleSubmitAck(state, { now: 350 }), 150)
  assert.equal(state.detail, undefined)
  assert.equal(settleSubmitAck(state, { now: 400, token: current }), undefined)
  const next = acceptSubmitAck(state, { detail: 'submit', now: 500 })
  assert.equal(settleSubmitAck(state, { now: 575, token: next }), 75)
  assert.equal(settleSubmitAck(state, { now: 600, token: next }), undefined)
})

// ── working-row rendering (the immediate feedback surface) ─────────────────

function startApp(): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

async function viewport(vt: VirtualTerminal): Promise<string> {
  await vt.waitForRender()
  return vt.getViewport().join('\n')
}

test('a submit ack renders the Submitting… row immediately and clears', async () => {
  const { vt, app } = startApp()
  app.setSubmitPending('submit')
  const pending = await viewport(vt)
  assert.ok(pending.includes('Submitting…'), `pending row missing:\n${pending}`)
  app.setSubmitPending(undefined)
  const settled = await viewport(vt)
  assert.ok(!settled.includes('Submitting…'), `row survived the settle:\n${settled}`)
})

test('the ack row coexists with the working row: the pending label wins until it settles', async () => {
  const { vt, app } = startApp()
  // A submission accepted while the agent is busy: pending shows Queued…
  app.setWorking(false)
  app.setSubmitPending('queued')
  let view = await viewport(vt)
  assert.ok(view.includes('Queued…'), `queued row missing:\n${view}`)
  assert.ok(!view.includes('Submitting…'))
  // A turn starting does not blank the row: the pending label keeps
  // leading (in production the runner settles the ack at turn/start, so
  // the Working base label takes over through the settle).
  app.setWorking(true)
  view = await viewport(vt)
  assert.ok(view.includes('Queued…'), `the pending row must stay while the turn runs:\n${view}`)
  app.setWorking(false)
  view = await viewport(vt)
  // The pending ack was not settled by the runner yet (defensive): the row
  // returns to the pending label instead of vanishing mid-wait.
  assert.ok(view.includes('Queued…'), `pending row lost after turn end:\n${view}`)
  app.setSubmitPending(undefined)
  view = await viewport(vt)
  assert.ok(!view.includes('Queued…') && !view.includes('Submitting…'), `row survived the clear:\n${view}`)
})
