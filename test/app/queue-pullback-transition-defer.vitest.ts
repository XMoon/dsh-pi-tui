/**
 * Alt+Up pull-back deferred behind a pending session transition: the removal
 * already committed on the Host, so the deferred recall must never lose the
 * user's text without an error-level notice when the owner can no longer
 * accept a draft write.
 *
 * @module @xmoon76/dsh-pi-tui/queue-pullback-transition-defer.test
 */

import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import {
  pullBackQueue,
  type PendingQueueRecall,
  type PullBackQueueDeps,
} from '../../src/app/submission/runtime.ts'

const DIAG = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} }

function harness(text: string, ownerCurrent: () => boolean) {
  const notices: { readonly message: string; readonly kind: 'info' | 'error' }[] = []
  const deferred: PendingQueueRecall[] = []
  let draft = ''
  let released = 0
  const deps: PullBackQueueDeps = {
    isDisposed: () => false,
    isViewing: () => false,
    currentAgent: () => ({ session: { id: 'session-a' } }),
    captureOwnerToken: () => ({}),
    isOwnerTokenCurrent: () => ownerCurrent(),
    requireLiveScope: () => ({ sessionId: 'session-a' } as never),
    readPullableQueue: () => [{ id: 'queued-1', content: [{ type: 'text', text }] }],
    isTransitionPending: () => true,
    withWriter: async (_scope, task) => await task(),
    updateQueue: async () => ({ kind: 'committed', value: undefined }),
    deferQueueRecall: recall => { deferred.push(recall) },
    stageRecalledImage: () => { throw new Error('text-only pull-back never stages an image') },
    discardStagedDraft: () => {},
    pinRecalledDrafts: () => () => { released += 1 },
    readDraft: () => draft,
    writeDraft: next => { draft = next },
    notify: (message, kind) => { notices.push({ message, kind }) },
    refreshPendingInput: () => {},
    diag: DIAG,
    beginClientWrite: () => () => {},
  }
  return { deps, notices, deferred, draft: () => draft, released: () => released }
}

test('a deferred pull-back whose transition commits reports the discarded text instead of dropping it silently', async () => {
  const h = harness('queued text', () => true)
  pullBackQueue(h.deps)
  await vi.waitFor(() => assert.equal(h.deferred.length, 1))
  assert.equal(h.draft(), '', 'the deferred recall writes no draft before the transition settles')

  h.deferred[0]!.commit()
  assert.equal(h.draft(), '', 'the committed new owner never receives the old session text')
  assert.deepEqual(h.notices, [{
    message: 'a session transition completed while pulling messages back — the recalled text was discarded',
    kind: 'error',
  }], 'the lost text is surfaced instead of silently discarded')
  assert.equal(h.released(), 1, 'the pinned recalled drafts are released')
})

test('a deferred pull-back abort whose owner token is stale reports the discarded text', async () => {
  let current = true
  const h = harness('queued text', () => current)
  pullBackQueue(h.deps)
  await vi.waitFor(() => assert.equal(h.deferred.length, 1))

  current = false
  h.deferred[0]!.abort()
  assert.equal(h.draft(), '', 'a stale owner never receives the old session text')
  assert.deepEqual(h.notices, [{
    message: 'the session changed while pulling messages back — the recalled text was discarded',
    kind: 'error',
  }], 'the stale-owner abort surfaces the loss instead of silently discarding it')
  assert.equal(h.released(), 1)
})

test('a deferred pull-back abort with a current owner restores the text without a loss notice', async () => {
  const h = harness('queued text', () => true)
  pullBackQueue(h.deps)
  await vi.waitFor(() => assert.equal(h.deferred.length, 1))

  h.deferred[0]!.abort()
  assert.equal(h.draft(), 'queued text', 'the still-current owner gets the recalled text back')
  assert.deepEqual(h.notices, [])
  assert.equal(h.released(), 1)
})
