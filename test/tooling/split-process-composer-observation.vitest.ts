import assert from 'node:assert/strict'
import { test } from 'vitest'

import { composerDraft, matchesKnownDraft, observeComposer, splitComposerRegion } from '../support/split-process-fixture.ts'

const RULE = '─'.repeat(40)

function frame(prompt: string): string {
  return [RULE, `❯ ${prompt}`, RULE].join('\n')
}

test('returns real draft text raw, including presentation-hint and stderr lookalikes', () => {
  assert.deepEqual(observeComposer(frame('')), { kind: 'empty' })
  assert.deepEqual(observeComposer('❯ incomplete seat'), { kind: 'ambiguous' })
  assert.equal(composerDraft('❯ incomplete seat'), undefined)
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

test('reads the whole painted draft, including two adjacent spaces', () => {
  const draft = '[file #1 (70.0 KiB)]  acp-output-tui-123'
  assert.equal(composerDraft(frame(draft)), draft)
})

test('matches a complete known draft across its display-only cursor marker', () => {
  assert.equal(matchesKnownDraft('A seed', 'A seed'), true)
  assert.equal(matchesKnownDraft('A seed…', 'A seed'), true)
  assert.equal(matchesKnownDraft('A see', 'A seed'), false)
  assert.equal(matchesKnownDraft(undefined, 'A seed'), false)
})

test('matches a bare command with its own command-menu filter, never with arguments', () => {
  assert.equal(matchesKnownDraft('login', '/login'), true)
  assert.equal(matchesKnownDraft('login…', '/login'), true)
  assert.equal(matchesKnownDraft('/login', '/login'), true)
  assert.equal(matchesKnownDraft('logi', '/login'), false)
  assert.equal(matchesKnownDraft('/login key', '/login key'), true)
  assert.equal(matchesKnownDraft('login key', '/login key'), false)
})

test('accepts the embedded working status in the editor top border', () => {
  const busyRule = `── 🐋 Working... ${'─'.repeat(30)}`
  assert.deepEqual(observeComposer([busyRule, '❯ draft', RULE].join('\n')), { kind: 'draft', text: 'draft' })
  assert.deepEqual(observeComposer([busyRule, '❯', RULE].join('\n')), { kind: 'empty' })
})

test('reads shell-mode composer regions between plain or busy borders', () => {
  const busyRule = `── 🐋 Working... ${'─'.repeat(30)}`
  assert.equal(splitComposerRegion([RULE, '!', RULE].join('\n'))?.composer, '!')
  assert.equal(splitComposerRegion([busyRule, '!!', RULE].join('\n'))?.composer, '!!')
  assert.equal(splitComposerRegion([busyRule, '! ls', RULE, 'footer'].join('\n'))?.below, 'footer')
})
