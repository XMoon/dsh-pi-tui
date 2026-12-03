/**
 * Split-process business anchor: the standard ACP Question Form.
 *
 * One real packed Host runs the official timed `ask_user_question` preset and
 * serves the one Agent-scoped user-questions waterfall. Four independent
 * Sessions exercise the blocking Form, the real timed/continued obligation, a
 * declined Form and a load-continued takeover; each Session reaches its own
 * real terminal before the next starts.
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import * as acp from '@agentclientprotocol/sdk'
import { expect, test } from 'vitest'

import { makeProjectRoot } from '../../../support/split-process-skills-ui.ts'
import {
  createSplitProcessScene,
  type AcpCarrier,
  type QualificationClientHandle,
  type SplitProcessHostHandle,
  type SplitProcessScene,
  type SessionEvent,
} from '../../../support/split-process-fixture.ts'
import {
  SplitAcpViewClient,
  type AcpViewFormRequest,
} from '../../../support/split-acp-view-client.ts'

function userMessages(scene: SplitProcessScene, sessionId: string): SessionEvent[] {
  return (scene.sessionEvents(sessionId) ?? []).filter(event => event.type === 'user/message')
}

function questionReplies(scene: SplitProcessScene, sessionId: string): SessionEvent[] {
  return userMessages(scene, sessionId)
    .filter(event => event.data?.source?.kind === 'user-question-reply')
}

function repliesForCall(scene: SplitProcessScene, sessionId: string, callId: string): SessionEvent[] {
  return questionReplies(scene, sessionId)
    .filter(event => event.data?.source?.callId === callId && event.data?.source?.outcome === 'answered')
}

function toolResultObject(event: SessionEvent | undefined): Record<string, any> | undefined {
  const text = (event?.data?.message?.content ?? [])
    .map((block: Record<string, any>) => block?.type === 'text' && typeof block.text === 'string' ? block.text : '')
    .join('')
  return text === '' ? undefined : JSON.parse(text) as Record<string, any>
}

async function disposeScene(scene: SplitProcessScene, primary: unknown, label: string): Promise<void> {
  try {
    await scene.dispose()
  } catch (cleanupError) {
    if (primary !== undefined) {
      throw new AggregateError([primary, cleanupError], `${label}: test failure and Scene cleanup failure`)
    }
    throw cleanupError
  }
}

async function enableAcp(scene: SplitProcessScene): Promise<QualificationClientHandle> {
  const peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
  expect(await scene.acpAccess(peer, true), 'the runtime ACP listener is enabled').toMatchObject({
    ok: true,
    status: 'enabled',
  })
  return peer
}

const FORM_CAPABILITY = { elicitation: { form: {} } }

async function openView(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  name: string,
): Promise<{ carrier: AcpCarrier; view: SplitAcpViewClient }> {
  const carrier = await scene.openAcpRaw(host)
  const view = new SplitAcpViewClient(carrier, { name })
  await view.initialize(FORM_CAPABILITY)
  return { carrier, view }
}

async function createSession(
  scene: SplitProcessScene,
  view: SplitAcpViewClient,
  label: string,
): Promise<{ sessionId: string; cwd: string }> {
  const cwd = makeProjectRoot(join(scene.workDir, 'questions', label))
  const created = await view.request(acp.methods.agent.session.new, { cwd, mcpServers: [] })
  expect(created.sessionId, `${label}: session/new Session id`).toBeTypeOf('string')
  await scene.waitForHostSessionHeader(String(created.sessionId), `${label}: durable header`)
  return { sessionId: String(created.sessionId), cwd }
}

function expectStandardForm(form: AcpViewFormRequest, sessionId: string, callId: string, label: string): void {
  expect(form.sessionId, `${label}: the Form belongs to the prompted Session`).toBe(sessionId)
  expect(form.message.length, `${label}: the Form carries a message`).toBeGreaterThan(0)
  expect(form.toolCallId, `${label}: the Form is keyed by the official tool call id`).toBe(callId)
  expect(form.requestedSchema.type, `${label}: the Form schema is an object`).toBe('object')
  expect(form.requestedSchema.required, `${label}: the Form schema requires no field`).toEqual([])
  const q0 = form.requestedSchema.properties?.q0
  expect(q0?.type, `${label}: q0 is a string question`).toBe('string')
  expect(q0?.title, `${label}: q0 carries a title`).toBeTypeOf('string')
  expect(q0?.description, `${label}: q0 carries a description`).toBeTypeOf('string')
  expect((q0?.oneOf ?? []).map((option: Record<string, any>) => option.const),
    `${label}: the official option labels become the Form choices`).toEqual(['Proceed', 'Cancel'])
}

async function waitForTurnEnd(
  scene: SplitProcessScene,
  sessionId: string,
  afterIndex: number,
  turn: number | undefined,
  label: string,
): Promise<SessionEvent> {
  return await scene.waitForSessionEvent(sessionId, afterIndex,
    event => event.type === 'turn/end' && (turn === undefined || event.data?.turn === turn), label)
}

test('the native Question Form lifecycle keeps blocking, timed, decline and load ownership distinct', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  let peer: QualificationClientHandle | undefined
  const carriers: AcpCarrier[] = []
  const views: SplitAcpViewClient[] = []
  try {
    const host = await scene.startHost({ scenario: 'acp-question' })
    peer = await enableAcp(scene)
    const first = await openView(scene, host, 'acp-question-first')
    carriers.push(first.carrier)
    views.push(first.view)

    // ── Blocking: one real Form, no terminal until the Form answer. ─────────
    const blocking = await createSession(scene, first.view, 'blocking')
    const blockingBoundary = scene.sessionEvents(blocking.sessionId)?.length ?? 0
    const blockingPrompt = first.view.request(acp.methods.agent.session.prompt, {
      sessionId: blocking.sessionId,
      prompt: [{ type: 'text', text: 'acp-question-blocking ask' }],
    }).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    )
    const blockingCall = await scene.waitForSessionEvent(blocking.sessionId, blockingBoundary,
      event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
      'blocking Question tool/call')
    const blockingCallId = String(blockingCall.data?.callId)
    const blockingForm = await first.view.waitForForm(blocking.sessionId,
      form => form.toolCallId === blockingCallId, 'blocking Question Form')
    expectStandardForm(blockingForm, blocking.sessionId, blockingCallId, 'blocking Question')
    expect((scene.sessionEvents(blocking.sessionId) ?? []).slice(blockingBoundary).some(event =>
      event.type === 'tool/result'), 'the blocking Question settled before its Form answer').toBe(false)
    expect((scene.sessionEvents(blocking.sessionId) ?? []).slice(blockingBoundary).some(event =>
      event.type === 'turn/end'), 'the blocking Question Turn ended before its Form answer').toBe(false)
    blockingForm.settle({ action: 'accept', content: { q0: 'Proceed' } })
    const blockingSettled = await blockingPrompt
    expect(blockingSettled.ok && blockingSettled.value.stopReason, 'the blocking prompt reaches end_turn').toBe('end_turn')
    const blockingResult = await scene.waitForSessionEvent(blocking.sessionId, blockingBoundary,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === blockingCallId,
      'blocking Question tool/result')
    expect(Boolean(blockingResult.data?.message?.isError), 'the accepted Question reported an error').not.toBe(true)
    expect(toolResultObject(blockingResult), 'the official answer projection').toEqual({
      answers: [{ id: 'c1-question', selected: ['Proceed'] }],
    })
    await waitForTurnEnd(scene, blocking.sessionId, blockingBoundary, undefined, 'blocking Question Turn end')
    expect(questionReplies(scene, blocking.sessionId), 'a blocking answer became a continued reply').toHaveLength(0)
    expect((scene.sessionEvents(blocking.sessionId) ?? []).filter(event => event.type === 'tool/call'
      && event.data?.name === 'ask_user_question'), 'the blocking Session asked more than once').toHaveLength(1)

    // ── Timed: the foreground settles pending; the Form remains the continued
    //    obligation and its late answer gets its own real Turn. ─────────────
    const timed = await createSession(scene, first.view, 'timed')
    const timedBoundary = scene.sessionEvents(timed.sessionId)?.length ?? 0
    const timedPrompt = first.view.request(acp.methods.agent.session.prompt, {
      sessionId: timed.sessionId,
      prompt: [{ type: 'text', text: 'acp-question-timed ask' }],
    }).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    )
    const timedCall = await scene.waitForSessionEvent(timed.sessionId, timedBoundary,
      event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
      'timed Question tool/call')
    const timedCallId = String(timedCall.data?.callId)
    const timedForm = await first.view.waitForForm(timed.sessionId,
      form => form.toolCallId === timedCallId, 'timed Question Form')
    const timedSettled = await timedPrompt
    expect(timedSettled.ok && timedSettled.value.stopReason, 'the timed foreground prompt reaches end_turn').toBe('end_turn')
    const pendingResult = await scene.waitForSessionEvent(timed.sessionId, timedBoundary,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === timedCallId,
      'timed foreground pending result')
    expect(Boolean(pendingResult.data?.message?.isError), 'the timed foreground result is an error').not.toBe(true)
    expect(toolResultObject(pendingResult)?.pending, 'the foreground result reports pending').toBe(true)
    expect(toolResultObject(pendingResult)?.callId, 'the pending result names the call').toBe(timedCallId)
    const foregroundEnd = await waitForTurnEnd(scene, timed.sessionId, timedBoundary, undefined,
      'timed foreground Turn end')
    expect(foregroundEnd.data?.reason?.kind, 'the foreground Turn completed').toBe('completed')
    expect(questionReplies(scene, timed.sessionId), 'the timed foreground already committed a continued reply').toHaveLength(0)
    timedForm.settle({ action: 'accept', content: { q0: 'Cancel' } })
    const reply = await scene.waitForSessionEvent(timed.sessionId, timedBoundary,
      event => event.type === 'user/message' && event.data?.source?.kind === 'user-question-reply'
        && event.data?.source?.callId === timedCallId && event.data?.source?.outcome === 'answered',
      'the continued official reply for the exact call')
    const timedEvents = scene.sessionEvents(timed.sessionId) ?? []
    const replyIndex = timedEvents.findIndex(candidate => candidate.seq === reply.seq)
    expect(replyIndex, 'the continued reply is absent from the durable cut').toBeGreaterThanOrEqual(0)
    const replyEnd = await waitForTurnEnd(scene, timed.sessionId, replyIndex + 1, undefined,
      'the continued reply Turn end')
    expect(replyEnd.data?.turn, 'the continued reply reused the foreground Turn').not.toBe(foregroundEnd.data?.turn)
    expect(replyEnd.data?.reason?.kind, 'the continued reply Turn completed').toBe('completed')
    expect(repliesForCall(scene, timed.sessionId, timedCallId), 'the timed reply was not committed exactly once')
      .toHaveLength(1)
    expect((scene.sessionEvents(timed.sessionId) ?? []).filter(event => event.type === 'tool/call'
      && event.data?.name === 'ask_user_question'), 'the timed Session asked a second original Question')
      .toHaveLength(1)

    // ── Decline: the real tool error, no fabricated reply, real terminal. ───
    const declined = await createSession(scene, first.view, 'declined')
    const declineBoundary = scene.sessionEvents(declined.sessionId)?.length ?? 0
    const declinePrompt = first.view.request(acp.methods.agent.session.prompt, {
      sessionId: declined.sessionId,
      prompt: [{ type: 'text', text: 'acp-question-decline ask' }],
    })
    const declineCall = await scene.waitForSessionEvent(declined.sessionId, declineBoundary,
      event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
      'declined Question tool/call')
    const declineForm = await first.view.waitForForm(declined.sessionId,
      form => form.toolCallId === String(declineCall.data?.callId), 'declined Question Form')
    declineForm.settle({ action: 'decline' })
    const declineSettled = await declinePrompt
    expect(declineSettled.stopReason, 'the declined prompt reaches its real terminal').toBe('end_turn')
    const declineResult = await scene.waitForSessionEvent(declined.sessionId, declineBoundary,
      event => event.type === 'tool/result'
        && String(event.data?.message?.toolCallId) === String(declineCall.data?.callId),
      'declined Question tool/result')
    expect(Boolean(declineResult.data?.message?.isError), 'decline is a real tool error').toBe(true)
    expect(questionReplies(scene, declined.sessionId), 'decline fabricated a continued reply').toHaveLength(0)
    await waitForTurnEnd(scene, declined.sessionId, declineBoundary, undefined, 'declined Turn end')

    // ── Load continued: a fresh connection loads D and takes over the exact
    //    continued Form; the detached old resolver cannot grant anything. ───
    const continued = await createSession(scene, first.view, 'load-continued')
    const continuedBoundary = scene.sessionEvents(continued.sessionId)?.length ?? 0
    const continuedPrompt = first.view.request(acp.methods.agent.session.prompt, {
      sessionId: continued.sessionId,
      prompt: [{ type: 'text', text: 'acp-question-timed load-continued' }],
    })
    const continuedCall = await scene.waitForSessionEvent(continued.sessionId, continuedBoundary,
      event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
      'load-continued Question tool/call')
    const continuedCallId = String(continuedCall.data?.callId)
    await first.view.waitForForm(continued.sessionId,
      form => form.toolCallId === continuedCallId, 'load-continued original Form')
    const continuedSettled = await continuedPrompt
    expect(continuedSettled.stopReason, 'the load-continued foreground Turn reaches end_turn').toBe('end_turn')
    const continuedPending = await scene.waitForSessionEvent(continued.sessionId, continuedBoundary,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === continuedCallId,
      'load-continued foreground pending result')
    expect(toolResultObject(continuedPending)?.pending, 'the load-continued foreground result reports pending').toBe(true)
    expect(toolResultObject(continuedPending)?.callId, 'the load-continued pending result names the call')
      .toBe(continuedCallId)
    expect(questionReplies(scene, continued.sessionId), 'the load-continued foreground already committed a reply')
      .toHaveLength(0)
    expect(await first.view.request(acp.methods.agent.session.close, { sessionId: continued.sessionId }),
      'the original View closes the continued Session').toEqual({})
    const originalCarrier = carriers.pop()!
    await originalCarrier.close()
    const originalTerminal = await originalCarrier.waitTerminal(120_000)
    expect(originalTerminal.kind, 'the original carrier reached its real socket terminal').toBe('socket-close')

    const second = await openView(scene, host, 'acp-question-load')
    carriers.push(second.carrier)
    views.push(second.view)
    const loaded = await second.view.request(acp.methods.agent.session.load, {
      sessionId: continued.sessionId,
      cwd: continued.cwd,
      mcpServers: [],
    })
    expect(loaded, 'session/load returned a legal object').not.toBeNull()
    expect(Array.isArray(loaded), 'session/load returned an array').toBe(false)
    await second.view.waitForUpdate(continued.sessionId,
      update => update.update?.sessionUpdate === 'tool_call'
        && String(update.update?.toolCallId ?? update.update?.toolCall?.toolCallId ?? '') === continuedCallId,
      'the canonical history replays the original Question call')
    const newForm = await second.view.waitForForm(continued.sessionId,
      form => form.toolCallId === continuedCallId, 'load-continued takeover Form')
    expectStandardForm(newForm, continued.sessionId, continuedCallId, 'load-continued Form')
    // The original View's carrier already reached its real socket terminal;
    // the persisted late-write fence is owned by the existing QU-05 Headless
    // test. The takeover only claims the current Form answer.
    newForm.settle({ action: 'accept', content: { q0: 'Cancel' } })
    const continuedReply = await scene.waitForSessionEvent(continued.sessionId, 0,
      event => event.type === 'user/message' && event.data?.source?.kind === 'user-question-reply'
        && event.data?.source?.callId === continuedCallId && event.data?.source?.outcome === 'answered',
      'the loaded continued reply for the exact call')
    const loadedEvents = scene.sessionEvents(continued.sessionId) ?? []
    const loadedReplyIndex = loadedEvents.findIndex(candidate => candidate.seq === continuedReply.seq)
    expect(loadedReplyIndex, 'the loaded reply is absent from the durable cut').toBeGreaterThanOrEqual(0)
    const loadedEnd = await waitForTurnEnd(scene, continued.sessionId, loadedReplyIndex + 1, undefined,
      'the loaded reply Turn end')
    expect(loadedEnd.data?.reason?.kind, 'the loaded reply Turn completed').toBe('completed')
    expect(repliesForCall(scene, continued.sessionId, continuedCallId), 'the loaded reply was not committed exactly once')
      .toHaveLength(1)
    expect((scene.sessionEvents(continued.sessionId) ?? []).filter(event => event.type === 'tool/call'
      && event.data?.name === 'ask_user_question'), 'the loaded View asked a second original Question')
      .toHaveLength(1)
    await scene.waitForHostSessionHeader(continued.sessionId, 'load-continued final durable header')
  } catch (error) {
    primary = error
    throw error
  } finally {
    for (const view of views.splice(0)) await view.close().catch(() => undefined)
    for (const carrier of carriers.splice(0)) await carrier.close().catch(() => undefined)
    if (peer !== undefined) {
      try { await scene.finishEntry(peer) } catch { /* the Scene backstop owns the refuse path */ }
    }
    await disposeScene(scene, primary, 'ACP native Question')
  }
})
