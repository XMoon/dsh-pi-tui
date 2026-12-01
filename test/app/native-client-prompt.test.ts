import assert from 'node:assert/strict'
import test from 'node:test'

import { promptResolutionOf, type PromptResolutionEvent } from '../../src/app/remote-process/native-client-prompt.ts'

const requestId = 'request-1'

function event(type: string, seq: number, data: unknown, surfaceOp?: PromptResolutionEvent['surfaceOp']): PromptResolutionEvent {
  return { type, seq, data, ...surfaceOp === undefined ? {} : { surfaceOp } }
}

function userMessage(id: string, rpcId: string | null = requestId, kind = 'user'): Record<string, unknown> {
  return { id, source: { kind, ...rpcId === null ? {} : { rpcId } } }
}

test('an inbox insertion proves acceptance with its exact target and message identity', () => {
  const resolution = promptResolutionOf([
    event('agent/inbox/spliced', 4, { target: 'next-turn', inserted: [userMessage('message-1')] }),
  ], requestId)
  assert.deepEqual(resolution, {
    source: 'inbox-insertion',
    requestId,
    messageId: 'message-1',
    target: 'next-turn',
    seq: 4,
  })
})

test('a durable user message joins the nearest enclosing turn and step', () => {
  const resolution = promptResolutionOf([
    event('turn/start', 1, { turn: 3 }),
    event('step/start', 2, { turn: 3, step: 2 }),
    event('user/message', 3, userMessage('message-1'), 'append'),
  ], requestId)
  assert.deepEqual(resolution, {
    source: 'user-message',
    requestId,
    messageId: 'message-1',
    seq: 3,
    turn: 3,
    step: 2,
  })
})

test('a fork-inherited copy and its later reinsertion are not new acceptance evidence', () => {
  const inherited = userMessage('message-1')
  const resolution = promptResolutionOf([
    event('user/message', 1, inherited, 'append'),
    event('session/end-seed', 2, { inherited: true }),
    event('agent/inbox/spliced', 3, { target: 'next-turn', inserted: [inherited] }),
  ], requestId)
  assert.equal(resolution, undefined)
})

test('a child-owned request after the inherited marker resolves while the parent request does not', () => {
  const events = [
    event('user/message', 1, userMessage('parent-message'), 'append'),
    event('session/end-seed', 2, { inherited: true }),
    event('turn/start', 3, { turn: 1 }),
    event('step/start', 4, { turn: 1, step: 1 }),
    event('user/message', 5, userMessage('child-message', 'child-request'), 'append'),
  ]
  assert.equal(promptResolutionOf(events, requestId), undefined)
  assert.deepEqual(promptResolutionOf(events, 'child-request'), {
    source: 'user-message',
    requestId: 'child-request',
    messageId: 'child-message',
    seq: 5,
    turn: 1,
    step: 1,
  })
})

test('wrong sources, missing rpc ids and replacement-only messages do not prove acceptance', () => {
  const events = [
    event('user/message', 1, userMessage('message-1', 'other-request'), 'append'),
    event('user/message', 2, userMessage('message-2', null), 'append'),
    event('user/message', 3, userMessage('message-3', requestId, 'runtime-context'), 'append'),
    event('user/message', 4, userMessage('message-4'), { op: 'replace', startSeq: 1, endSeq: 4 }),
  ]
  assert.equal(promptResolutionOf(events, requestId), undefined)
})

test('a user message replaces the matching inbox occurrence without duplicating it', () => {
  const resolution = promptResolutionOf([
    event('agent/inbox/spliced', 1, { target: 'next-step', inserted: [userMessage('message-1')] }),
    event('turn/start', 2, { turn: 1 }),
    event('step/start', 3, { turn: 1, step: 1 }),
    event('user/message', 4, userMessage('message-1'), 'append'),
  ], requestId)
  assert.deepEqual(resolution, {
    source: 'user-message',
    requestId,
    messageId: 'message-1',
    seq: 4,
    turn: 1,
    step: 1,
  })
})
