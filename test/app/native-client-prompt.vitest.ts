import assert from 'node:assert/strict'
import { test } from 'vitest'

import { promptResolutionOf, type PromptResolutionEvent } from '../../src/app/remote-process/native-client-prompt.ts'

const requestId = 'request-1'

function event(type: string, seq: number, data: unknown, surfaceOp?: PromptResolutionEvent['surfaceOp']): PromptResolutionEvent {
  return { type, seq, data, ...surfaceOp === undefined ? {} : { surfaceOp } }
}

function userMessage(id: string, rpcId: string | null = requestId, kind = 'user'): Record<string, unknown> {
  return { id, source: { kind, ...rpcId === null ? {} : { rpcId } } }
}

test('an exact queued occurrence resolves, then its durable user row supplies the actual enclosing turn and step', () => {
  const inserted = event('agent/inbox/spliced', 4, { target: 'next-turn', inserted: [userMessage('message-1')] })
  assert.deepEqual(promptResolutionOf([inserted], requestId), {
    source: 'inbox-insertion', requestId, messageId: 'message-1', target: 'next-turn', seq: 4,
  })
  const events = [
    inserted,
    event('turn/start', 5, { turn: 3 }),
    event('step/start', 6, { turn: 3, step: 2 }),
    event('user/message', 7, userMessage('message-1'), 'append'),
  ]
  assert.deepEqual(promptResolutionOf(events, requestId), {
    source: 'user-message', requestId, messageId: 'message-1', seq: 7, turn: 3, step: 2,
  })
})

test('the fork seed and its reinserted parent occurrence are excluded but a new child-owned request resolves', () => {
  const inherited = userMessage('parent-message')
  const events = [
    event('user/message', 1, inherited, 'append'),
    event('session/end-seed', 2, { inherited: true }),
    event('agent/inbox/spliced', 3, { target: 'next-turn', inserted: [inherited] }),
    event('turn/start', 4, { turn: 1 }),
    event('step/start', 5, { turn: 1, step: 1 }),
    event('user/message', 6, userMessage('child-message', 'child-request'), 'append'),
  ]
  assert.equal(promptResolutionOf(events, requestId), undefined)
  assert.deepEqual(promptResolutionOf(events, 'child-request'), {
    source: 'user-message', requestId: 'child-request', messageId: 'child-message', seq: 6, turn: 1, step: 1,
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

test('a next-step retry resolves through the same exact request identity', () => {
  const inserted = event('agent/inbox/spliced', 1, { target: 'next-step', inserted: [userMessage('message-1', requestId, 'retry')] })
  assert.deepEqual(promptResolutionOf([inserted], requestId), { source: 'inbox-insertion', requestId, messageId: 'message-1', target: 'next-step', seq: 1 })
  const resolution = promptResolutionOf([
    inserted,
    event('turn/start', 2, { turn: 1 }),
    event('step/start', 3, { turn: 1, step: 1 }),
    event('user/message', 4, userMessage('message-1', requestId, 'retry'), 'append'),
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
