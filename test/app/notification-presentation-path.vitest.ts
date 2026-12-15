/**
 * TS5 §14.3 runtime path: the application notification owner drives the injected
 * terminal presentation end to end. The authoritative `agent/status` feed decides
 * the notification through the moved domain controller, the presentation writes
 * the real terminal bytes, the focus-reporting mode rides the same guarded writer,
 * and a broken writer is contained. The mounted Direct runner additionally
 * proves the upstream DSH event and terminal input routing.
 * @module @xmoon76/dsh-pi-tui/notification-presentation-path.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createNotificationRuntime } from '../../src/app/surface/notification-runtime.ts'
import { runOrdinaryCommit, runForkCommit, runFirstSessionCommit, runResumeCommit } from '../../src/app/session/commit-order.ts'
import { createTerminalNotificationPresentation } from '../../src/tui/notification/runtime.ts'
import { DISABLE_FOCUS_REPORTING, ENABLE_FOCUS_REPORTING } from '../../src/tui/notification/terminal-focus.ts'

/** The real application owner over the real terminal presentation + a recorder. */
function createPath(mode = 'always', method = 'bell') {
  const writes: string[] = []
  const presentation = createTerminalNotificationPresentation({
    writer: { write: (sequence: string) => { writes.push(sequence) } },
  })
  const runtime = createNotificationRuntime({ presentation, notificationMode: mode, notificationMethod: method })
  return { writes, runtime }
}


test('the completion-owner fence is load-bearing', () => {
  // A RETIRED agent observed running -> idle must not notify. The observation
  // order is what makes this discriminating: without the identity fence the
  // retired agent's OWN running -> idle would settle. The live agent still
  // notifies afterwards (positive control).
  const { writes, runtime } = createPath()
  runtime.setCompletionOwner('agent-1')
  runtime.onAgentStatus('agent-1', 'idle')
  runtime.onAgentStatus('retired', 'running')
  runtime.onAgentStatus('retired', 'idle')
  assert.deepEqual(writes, [], 'a retired agent id can never notify')
  runtime.onAgentStatus('agent-1', 'running')
  assert.deepEqual(writes, [], 'running is not completion')
  runtime.setCompletionOwner('agent-2')
  runtime.onAgentStatus('agent-1', 'idle')
  runtime.onAgentStatus('agent-2', 'idle')
  assert.deepEqual(writes, [], 'late and first-observed idle are not completion')
  runtime.onAgentStatus('agent-2', 'running')
  runtime.onAgentStatus('agent-2', 'running')
  runtime.onAgentStatus('agent-2', 'idle')
  runtime.onAgentStatus('agent-2', 'idle')
  assert.deepEqual(writes, ['\x07'], 'the live agent settles once')
  runtime.onAgentStatus('agent-2', 'running')
  runtime.setCompletionOwner(undefined)
  runtime.onAgentStatus('agent-2', 'idle')
  assert.deepEqual(writes, ['\x07'], 'teardown retires outstanding completion')
})

test('each session commit retires the previous completion identity', async () => {
  const { writes, runtime } = createPath()
  const seams = {
    publishOwner: () => 'next',
    setCompletionOwner: (identity: string | undefined) => runtime.setCompletionOwner(identity),
    isSurfaceDisposed: () => false,
    settlePendingQueueRecalls: () => {},
    settleLocalSubmitAck: () => {},
    resetSubmitLatency: () => {},
    bumpGeneration: () => 1,
    quiesceChild: async () => false,
    initChild: async () => {},
  }
  const commits = [
    () => runOrdinaryCommit(seams, undefined),
    () => runForkCommit(seams, undefined),
    () => runFirstSessionCommit(seams, undefined),
    () => runResumeCommit(seams, undefined),
  ]
  for (const [index, commit] of commits.entries()) {
    runtime.setCompletionOwner('previous')
    runtime.onAgentStatus('previous', 'running')
    await commit()
    runtime.onAgentStatus('previous', 'idle')
    runtime.onAgentStatus('next', 'idle')
    assert.equal(writes.length, index)
    runtime.onAgentStatus('next', 'running')
    runtime.onAgentStatus('next', 'idle')
    assert.equal(writes.length, index + 1)
  }
})

test('the mode/method policy flows through the presentation', () => {
  const { writes, runtime } = createPath('always', 'osc9')
  runtime.setCompletionOwner('a')
  runtime.onAgentStatus('a', 'running')
  runtime.onAgentStatus('a', 'idle')
  assert.deepEqual(writes, ['\x1b]9;Turn complete\x07'], 'osc9 writes the body payload')

  runtime.setMode('off')
  runtime.handleTerminalFocus(false)
  runtime.onAgentStatus('a', 'running')
  runtime.onAgentStatus('a', 'idle')
  assert.equal(writes.length, 1, 'mode off never notifies')

  runtime.setMode('unfocused')
  runtime.onAgentStatus('a', 'running')
  runtime.noteUserInput()
  runtime.onAgentStatus('a', 'idle')
  assert.equal(writes.length, 1, 'a focused terminal suppresses the unfocused mode')

  runtime.onAgentStatus('a', 'running')
  runtime.handleTerminalFocus(false)
  runtime.setMethod('osc777')
  runtime.onAgentStatus('a', 'idle')
  assert.deepEqual(writes, ['\x1b]9;Turn complete\x07', '\x1b]777;notify;DSH;Turn complete\x07'], 'the unfocused report and current method govern settlement')
  runtime.onAgentStatus('a', 'running')
  runtime.handleTerminalFocus(true)
  runtime.onAgentStatus('a', 'idle')
  assert.equal(writes.length, 2, 'returning to the terminal suppresses notification')
})

test('focus reporting rides the same writer', () => {
  const { writes, runtime } = createPath()
  runtime.enableFocusReporting()
  assert.deepEqual(writes, [ENABLE_FOCUS_REPORTING])
  runtime.disableFocusReporting()
  assert.deepEqual(writes, [ENABLE_FOCUS_REPORTING, DISABLE_FOCUS_REPORTING])
})

test('a broken terminal writer can never crash the surface', () => {
  const presentation = createTerminalNotificationPresentation({
    writer: { write: () => { throw new Error('EPIPE') } },
  })
  const runtime = createNotificationRuntime({ presentation, notificationMode: 'always', notificationMethod: 'bell' })
  runtime.setCompletionOwner('a')
  runtime.onAgentStatus('a', 'running')
  assert.doesNotThrow(() => runtime.onAgentStatus('a', 'idle'))
  assert.doesNotThrow(() => runtime.enableFocusReporting())
  assert.doesNotThrow(() => runtime.disableFocusReporting())
})
