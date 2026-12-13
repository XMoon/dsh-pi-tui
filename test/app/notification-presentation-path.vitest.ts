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
import { test, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createDirectTspFixture, waitFor } from '../support/direct-tsp-fixture.ts'
import { installVirtualProcessTerminal } from '../support/runner-harness.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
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

test('mounted Direct runner uses real agent settlement and terminal focus/input for completion notifications', { timeout: 60_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const vt = new VirtualTerminal(100, 30)
  life.defer(installVirtualProcessTerminal(vt))
  vi.stubEnv('TERM_PROGRAM', 'ghostty')
  life.defer(() => vi.unstubAllEnvs())
  const writes: string[] = []
  const notification = '\x1b]9;Turn complete\x07'
  const original = process.stdout.write
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((...args: Parameters<typeof original>) => {
    const chunk = args[0]
    if (chunk === notification || chunk === ENABLE_FOCUS_REPORTING || chunk === DISABLE_FOCUS_REPORTING) {
      writes.push(chunk)
      return true
    }
    return Reflect.apply(original, process.stdout, args)
  })
  life.defer(() => spy.mockRestore())
  let release: () => void = () => {}
  const fixture = await createDirectTspFixture(life, {
    renderer: 'pi-tui',
    startup: { sessionId: 'notification-path' },
    persistedBlankSession: { id: 'notification-path' },
    streamHold: () => new Promise<void>(resolve => { release = resolve }),
  })
  try {
    await waitFor('mounted focus reporting', () => writes.includes(ENABLE_FOCUS_REPORTING), 20_000)
    const agents = fixture.ctx.get('agents')
    assert.ok(agents, 'the Direct fixture mounted its real Agent registry')
    const agent = [...agents.list()][0]
    assert.ok(agent)
    const notifications = () => writes.filter(value => value === notification)
    assert.equal(notifications().length, 0, 'resumed idle must be silent')
    for (const [index, regainFocus] of [false, true].entries()) {
      agent.followup(createUserMessage({ content: [{ type: 'text', text: `notification turn ${index}` }], source: { kind: 'user' } }))
      await waitFor('live model request', () => fixture.modelCalls() === index + 1, 20_000)
      vt.sendInput('\x1b[O')
      if (regainFocus) vt.sendInput('x')
      assert.equal(notifications().length, index === 0 ? 0 : 1, 'a running request must not notify')
      release()
      await agent.whenIdle()
      await fixture.ctx.sessions.flush(agent.session)
      assert.equal(notifications().length, 1, 'only the unfocused completion notifies')
    }
    // Observation boundary: settle joins the fixture's actual disposal, not a timed wait.
    await fixture.settle()
    assert.equal(writes.at(-1), DISABLE_FOCUS_REPORTING, 'runner cleanup retires focus reporting')
  } finally {
    release()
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
