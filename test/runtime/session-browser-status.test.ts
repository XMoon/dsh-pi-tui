/**
 * SB-2 B2: the Client-root status view. It must catch a real running→idle while
 * no Browser is open, keep the resulting bit across HMR/false revocations, and
 * clear it only on a real commit, new running or authoritative removal.
 * @module @xmoon76/dsh-pi-tui/session-browser-status.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SessionBrowserStatusView,
  provenDirectChildIds,
  provenRunningChildCount,
  type SessionBrowserStatusCurrentBinding,
  type SessionBrowserStatusIdentity,
  type SessionBrowserStatusListSnapshot,
  type SessionBrowserStatusSource,
} from '../../src/runtime/session-browser-status.ts'

interface Harness {
  readonly view: SessionBrowserStatusView
  readonly emitStatus: (id: string, running: boolean, identity?: SessionBrowserStatusIdentity) => void
  readonly emitAdded: (identity: SessionBrowserStatusIdentity, running?: boolean) => void
  readonly emitRemoved: (id: string) => void
  readonly emitRevoked: (id: string) => void
  readonly setList: (snapshot: SessionBrowserStatusListSnapshot) => void
  readonly replaceGeneration: (generation: unknown) => void
  readonly bindCurrent: (binding: SessionBrowserStatusCurrentBinding) => { detach(): void }
  readonly notifyCurrent: () => void
  readonly publicationCount: () => number
  readonly off: () => void
}

function harness(initialGeneration: unknown = { id: 'g1' }, omitInitialGeneration = false, omitGeneration = false): Harness {
  let statusListener: ((id: string, running: boolean, identity?: SessionBrowserStatusIdentity) => void) | undefined
  let addedListener: ((identity: SessionBrowserStatusIdentity, running?: boolean) => void) | undefined
  let removedListener: ((id: string) => void) | undefined
  let revokedListener: ((id: string) => void) | undefined
  let listListener: (() => void) | undefined
  let generationListener: (() => void) | undefined
  let currentListener: (() => void) | undefined
  let generation = initialGeneration
  let list: SessionBrowserStatusListSnapshot = {
    ready: false,
    ids: [],
    isMain: () => true,
    runningOf: () => undefined,
  }
  const source: SessionBrowserStatusSource = {
    generation: omitGeneration ? undefined : {
      getSnapshot: () => generation,
      subscribe: listener => { generationListener = listener; return () => { generationListener = undefined } },
    },
    initialGeneration: omitInitialGeneration ? undefined : initialGeneration,
    list: {
      getSnapshot: () => list,
      subscribe: listener => { listListener = listener; return () => { listListener = undefined } },
    },
    events: {
      onStatus: listener => { statusListener = listener; return () => { statusListener = undefined } },
      onAdded: listener => { addedListener = listener; return () => { addedListener = undefined } },
      onRemoved: listener => { removedListener = listener; return () => { removedListener = undefined } },
      onRevoked: listener => { revokedListener = listener; return () => { revokedListener = undefined } },
    },
  }
  const view = new SessionBrowserStatusView(source)
  // Subscribe BEFORE the baseline: the root replaces per-open handles.
  let published = 0
  const off = view.subscribe(() => { published += 1 })
  view.initialize()
  return {
    view,
    emitStatus: (id, running, identity) => statusListener?.(id, running, identity),
    emitAdded: (identity, running) => addedListener?.(identity, running),
    emitRemoved: id => removedListener?.(id),
    emitRevoked: id => revokedListener?.(id),
    setList: snapshot => { list = snapshot; listListener?.() },
    replaceGeneration: next => { generation = next; generationListener?.() },
    bindCurrent: binding => view.bindCurrent({
      getSessionId: binding.getSessionId,
      subscribe: listener => {
        currentListener = listener
        const off = binding.subscribe(listener)
        return () => { off(); if (currentListener === listener) currentListener = undefined }
      },
    }),
    notifyCurrent: () => { currentListener?.() },
    publicationCount: () => published,
    off,
  }
}

function main(id: string): SessionBrowserStatusIdentity {
  return { sessionId: id, main: true }
}

test('only direct local children of a proven catalog count as running positives', () => {
  const children = provenDirectChildIds([
    { id: 'a', mode: 'one-shot' },
    { id: 'b', mode: 'continuable' },
    { id: 'external', mode: 'external' },
    { id: 'a', mode: 'one-shot' },
  ])
  assert.deepEqual(children, ['a', 'b'])
  const running = new Map([['a', true], ['b', false]])
  assert.equal(provenRunningChildCount(children, id => running.get(id)), 1)
  assert.equal(provenRunningChildCount(['b'], id => running.get(id)), 0)
  assert.equal(provenRunningChildCount(['b', 'unknown'], () => undefined), undefined)
  assert.equal(provenDirectChildIds(undefined), undefined)
})

test('running→idle of a non-current Session creates unread while no Browser is open', () => {
  const h = harness()
  h.emitStatus('s1', true, main('s1'))
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, false)
  h.emitStatus('s1', false, main('s1'))
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, true)
  h.emitStatus('s1', false, main('s1'))
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, true)
})

test('new running of a non-current Session clears its earned unread without a commit', () => {
  const h = harness()
  let current: string | undefined
  const lease = h.bindCurrent({ getSessionId: () => current, subscribe: () => () => {} })
  current = 'other'
  h.emitStatus('s1', true, main('s1'))
  h.emitStatus('s1', false, main('s1'))
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, true)
  h.emitStatus('s1', true, main('s1'))
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, false)
  lease.detach()
})

test('current commit and a new running clear unread; selection does not', () => {
  const h = harness()
  let current: string | undefined
  const lease = h.bindCurrent({ getSessionId: () => current, subscribe: () => () => {} })
  h.emitStatus('s1', true, main('s1'))
  h.emitStatus('s1', false, main('s1'))
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, true)
  current = 'other'
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, true)
  current = 's1'
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, false)
  h.emitStatus('s1', true, main('s1'))
  h.emitStatus('s1', false, main('s1'))
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, false)
  lease.detach()
})

test('generation replacement revokes old positives but preserves proved unread', () => {
  const h = harness()
  h.emitStatus('s1', true, main('s1'))
  h.emitStatus('s1', false, main('s1'))
  h.emitStatus('child', true, { sessionId: 'child', main: false })
  h.replaceGeneration({ id: 'g2' })
  const snapshot = h.view.getSnapshot()
  assert.equal(snapshot.rows.get('child')?.running, undefined)
  assert.equal(snapshot.rows.get('s1')?.completionUnread, true)
  // An old callback under the new generation cannot re-create a positive.
  h.emitStatus('child', false, { sessionId: 'child', main: false })
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, true)
})

test('authoritative removal clears unread and teardown clears the root', () => {
  const h = harness()
  h.emitStatus('s1', true, main('s1'))
  h.emitStatus('s1', false, main('s1'))
  h.emitRemoved('s1')
  assert.equal(h.view.getSnapshot().rows.has('s1'), false)
  h.emitStatus('s2', true, main('s2'))
  h.emitStatus('s2', false, main('s2'))
  assert.equal(h.view.getSnapshot().rows.get('s2')?.completionUnread, true)
  h.view.dispose()
  h.emitStatus('s3', true, main('s3'))
  assert.equal(h.view.getSnapshot().rows.size, 0, 'a disposed root cannot re-admit a later official event')
})

test('live Agent disposal revokes running proof without clearing proved unread', () => {
  const h = harness()
  h.emitStatus('s1', true, main('s1'))
  h.emitStatus('s1', false, main('s1'))
  h.emitStatus('child', true, { sessionId: 'child', main: false })
  h.emitRevoked('child')
  assert.equal(h.view.getSnapshot().rows.has('child'), false, 'a disposed child is not retained')
  h.emitStatus('quiet', true, main('quiet'))
  h.emitRevoked('quiet')
  assert.equal(h.view.getSnapshot().rows.has('quiet'), false, 'a disposed main without unread is not retained')
  h.emitRevoked('s1')
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, true)
})

test('disposal synchronizes the committed current before deciding whether a row is retained', () => {
  const h = harness()
  let current: string | undefined
  const lease = h.bindCurrent({ getSessionId: () => current, subscribe: () => () => {} })
  h.emitStatus('s1', true, main('s1'))
  h.emitStatus('s1', false, main('s1'))
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, true)
  // The owner commits current synchronously; its coalesced callback has not run.
  current = 's1'
  h.emitRevoked('s1')
  assert.equal(h.view.getSnapshot().rows.has('s1'), false)
  lease.detach()
})

test('an unchanged status still publishes a silent committed-current unread clear', () => {
  const h = harness()
  let current: string | undefined
  const lease = h.bindCurrent({ getSessionId: () => current, subscribe: () => () => {} })
  h.emitStatus('s1', true, main('s1'))
  h.emitStatus('s1', false, main('s1'))
  const before = h.publicationCount()
  current = 's1'
  h.emitStatus('s1', false, main('s1'))
  assert.ok(h.publicationCount() > before, 'the current-derived change is published even when running is unchanged')
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, false)
  lease.detach()
})

test('a disconnected Remote generation cannot re-authorize list, added or status facts', () => {
  const h = harness()
  h.emitStatus('s1', true, main('s1'))
  h.emitStatus('s1', false, main('s1'))
  h.replaceGeneration(undefined)
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, true)
  h.setList({ ready: true, ids: ['s2'], isMain: () => true, runningOf: () => true })
  h.emitAdded(main('s3'), true)
  h.emitStatus('s4', true, main('s4'))
  const snapshot = h.view.getSnapshot()
  assert.equal(snapshot.rows.has('s2'), false)
  assert.equal(snapshot.rows.has('s3'), false)
  assert.equal(snapshot.rows.has('s4'), false)
  assert.equal(snapshot.rows.get('s1')?.completionUnread, true, 'disconnection preserves proved unread')
})

test('an added live Session clears its retained unread even when status is unchanged', () => {
  const h = harness()
  h.emitStatus('s1', true, main('s1'))
  h.emitStatus('s1', false, main('s1'))
  h.emitAdded(main('s1'), true)
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, false)
})

test('an accepted Direct roster prunes unread for an officially removed Session', () => {
  const h = harness(undefined, false, true)
  h.emitStatus('s1', true, main('s1'))
  h.emitStatus('s1', false, main('s1'))
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, true)
  h.view.acceptRoster([])
  assert.equal(h.view.getSnapshot().rows.has('s1'), false)
})

test('an HMR rebind preserves the committed current through the tentative startup gap', () => {
  const h = harness()
  let current: string | undefined
  const first = h.bindCurrent({ getSessionId: () => current, subscribe: () => () => {} })
  current = 'old'
  h.notifyCurrent()
  h.emitStatus('s1', true, main('s1'))
  h.emitStatus('s1', false, main('s1'))
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, true)

  // The old lease detaches BEFORE the replacement runner has committed; the
  // replacement getter is still tentative/undefined.
  first.detach()
  let replacementCurrent: string | undefined
  const second = h.bindCurrent({ getSessionId: () => replacementCurrent, subscribe: () => () => {} })
  assert.equal(h.view.getSnapshot().currentSessionId, 'old', 'the last committed id survives the gap')
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, true, 'no tentative undefined commit clears unread')
  first.detach()
  assert.equal(h.view.getSnapshot().currentSessionId, 'old', 'a stale detach cannot revoke the newer lease')

  // The real commit then clears the unread exactly once.
  replacementCurrent = 's1'
  h.notifyCurrent()
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, false)
  second.detach()
})

test('a status event cannot authorize an id outside current official membership', () => {
  const h = harness()
  h.emitRemoved('s1')
  h.emitStatus('s1', true)
  assert.equal(h.view.getSnapshot().rows.has('s1'), false)
  h.emitStatus('s1', true, main('s1'))
  assert.equal(h.view.getSnapshot().rows.get('s1')?.running, true)
})

test('without a proved initial generation a ready list cannot claim a running baseline', () => {
  const h = harness({ id: 'g1' }, true)
  h.setList({ ready: true, ids: ['s1'], isMain: () => true, runningOf: () => true })
  assert.equal(h.view.getSnapshot().rows.get('s1')?.running, undefined)
})

test('a first trusted list baseline subscribes before its snapshot and never manufactures a completion edge', () => {
  const h = harness()
  const before = h.publicationCount()
  h.setList({
    ready: true,
    ids: ['s1'],
    isMain: () => true,
    runningOf: id => id === 's1',
  })
  assert.ok(h.publicationCount() > before, 'the baseline publication reaches the root subscriber')
  assert.equal(h.view.getSnapshot().rows.get('s1')?.running, true)
  h.setList({
    ready: true,
    ids: ['s1'],
    isMain: () => true,
    runningOf: () => false,
  })
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, false)
})

test('child status never becomes a main-Session unread bit', () => {
  const h = harness()
  h.emitStatus('child', true, { sessionId: 'child', main: false })
  h.emitStatus('child', false, { sessionId: 'child', main: false })
  assert.equal(h.view.getSnapshot().rows.get('child')?.completionUnread, false)
})

test('same-root current rebind does not clear stored unread', () => {
  const h = harness()
  h.emitStatus('s1', true, main('s1'))
  h.emitStatus('s1', false, main('s1'))
  const first = h.bindCurrent({ getSessionId: () => undefined, subscribe: () => () => {} })
  const second = h.bindCurrent({ getSessionId: () => undefined, subscribe: () => () => {} })
  first.detach()
  assert.equal(h.view.getSnapshot().rows.get('s1')?.completionUnread, true)
  second.detach()
})
