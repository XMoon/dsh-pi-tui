import assert from 'node:assert/strict'
import test from 'node:test'

import { observeComposer } from '../support/split-process-fixture.ts'

const RULE = '─'.repeat(40)

function frame(prompt: string): string {
  return [RULE, `❯ ${prompt}`, RULE].join('\n')
}

test('returns real draft text raw, including presentation-hint and stderr lookalikes', () => {
  assert.deepEqual(observeComposer(frame('')), { kind: 'empty' })
  assert.deepEqual(observeComposer(frame('……')), { kind: 'draft', text: '……' })
  assert.deepEqual(observeComposer(frame('Plan mode · describe the task')), {
    kind: 'draft',
    text: 'Plan mode · describe the task',
  })
  assert.deepEqual(observeComposer(frame('[tui] 2026-12-06T00:00:00Z WARN Skills invalidation stream closed')), {
    kind: 'draft',
    text: '[tui] 2026-12-06T00:00:00Z WARN Skills invalidation stream closed',
  })
})

test('treats only a rule-line stderr notice as chrome over an empty seat', () => {
  const noticedRule = `${RULE} [connection] connection lost, retry #1`
  assert.deepEqual(observeComposer([noticedRule, '❯', RULE].join('\n')), { kind: 'empty' })
})
