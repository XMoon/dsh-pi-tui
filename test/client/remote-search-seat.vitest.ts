/**
 * The shared Client-local Remote History seat: page/More, stale recovery,
 * exact-body readiness and the one captured-scope retirement. The real Host
 * read is covered by the Host suite and the packed lane; these are the Client
 * state-machine cases both renderers consume.
 *
 * @module @xmoon76/dsh-pi-tui/remote-search-seat.vitest
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, test, vi } from 'vitest'
import {
  createRemoteHistorySeat,
  type RemoteHistorySeat,
} from '../../src/runtime/history-search-seat.ts'
import type { RemoteHistoryOpenScope } from '../../src/client/history/remote-scope.ts'
import type { HistorySearchReadPort } from '../../src/runtime/history-search-read-port.ts'
import type {
  HistoryReadTextRequest,
  HistoryReadTextResponse,
  HistorySearchItem,
  HistorySearchRequest,
  HistorySearchResponse,
  HistorySessionRecallRequest,
  HistorySessionRecallResponse,
} from '../../src/runtime/remote/pi-tui-history-search-contract.ts'
import {
  RemoteHistorySearchDeniedError,
  RemoteHistorySearchFailedError,
} from '../../src/runtime/remote/history-search-remote.ts'

const DIAG = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} }

function sha(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function item(index: number, text: string): HistorySearchItem {
  return {
    sessionId: 'session-a',
    messageId: `message-${String(index)}`,
    firstEventSeq: index,
    acceptedAt: 1_000 + index,
    effectiveCwd: '/repo/host',
    preview: text.slice(0, 12),
    contentLength: text.length,
    contentSha256: sha(text),
    hasNonText: false,
  }
}

type Response = HistorySearchResponse | (() => Promise<HistorySearchResponse>)

class FakeRead implements HistorySearchReadPort {
  readonly calls: HistorySearchRequest[] = []
  readonly readCalls: HistoryReadTextRequest[] = []
  readonly signals: AbortSignal[] = []
  readonly pending = new Set<(response: HistorySearchResponse) => void>()
  readonly responses: Response[] = []
  body: (request: HistoryReadTextRequest) => HistoryReadTextResponse = () => ({ kind: 'unavailable', reason: 'not-found' })

  async search(request: HistorySearchRequest, signal: AbortSignal): Promise<HistorySearchResponse> {
    this.calls.push(request)
    this.signals.push(signal)
    const next = this.responses.shift()
    if (next === undefined) throw new Error('unexpected search')
    return typeof next === 'function' ? await next() : next
  }

  hold(): () => Promise<HistorySearchResponse> {
    return () => new Promise<HistorySearchResponse>(resolve => {
      const release = (answer: HistorySearchResponse) => { this.pending.delete(release); resolve(answer) }
      this.pending.add(release)
    })
  }

  release(response: HistorySearchResponse): void {
    const release = this.pending.values().next().value
    assert.ok(release, 'a real request is pending')
    release(response)
  }

  async readText(request: HistoryReadTextRequest): Promise<HistoryReadTextResponse> {
    this.readCalls.push(request)
    return this.body(request)
  }

  async readSessionRecall(request: HistorySessionRecallRequest): Promise<HistorySessionRecallResponse> {
    return { kind: 'ready', sessionId: request.sessionId, items: [] }
  }
}

interface FakeScope {
  readonly scope: RemoteHistoryOpenScope
  setCurrent(current: boolean): void
  setDirectory(next: { available: boolean; cwd?: string; reason?: string }): void
  setBlank(next: { sessionId: string; cwd: string } | undefined): void
  notify(): void
  readonly disposeCalls: () => number
}

function makeScope(initialScope: 'session' | 'all', directory: { available: boolean; cwd?: string; reason?: string }): FakeScope {
  let current = true
  let dir = directory
  let blank: { sessionId: string; cwd: string } | undefined
  let disposes = 0
  const listeners = new Set<() => void>()
  return {
    scope: {
      initialScope,
      directory: () => dir,
      blankDirectory: () => blank,
      isCurrent: () => current,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      dispose: () => { disposes += 1 },
    },
    setCurrent(next) { current = next },
    setDirectory(next) { dir = next },
    setBlank(next) { blank = next },
    notify() { for (const listener of [...listeners]) listener() },
    disposeCalls: () => disposes,
  }
}

const owned: Array<{ seat: RemoteHistorySeat; read: FakeRead }> = []
beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
afterEach(async () => {
  try {
    for (const { seat, read } of owned) {
      seat.close()
      for (const release of [...read.pending]) release({ kind: 'ready', generation: 'cleanup', items: [], nextCursor: null })
    }
    await vi.advanceTimersByTimeAsync(0)
  } finally {
    owned.length = 0
    vi.useRealTimers()
  }
})

function seatOf(read: FakeRead, scope: FakeScope, overrides: {
  sessionId?: string | undefined
  onRetire?: () => void
  debounceMs?: number
  refreshMs?: number
} = {}): RemoteHistorySeat {
  const seat = createRemoteHistorySeat({
    read,
    diag: DIAG,
    sessionId: 'sessionId' in overrides ? overrides.sessionId : 'session-a',
    scope: scope.scope,
    onRetire: overrides.onRetire ?? (() => {}),
    debounceMs: overrides.debounceMs ?? 1,
    refreshMs: overrides.refreshMs ?? 50,
  })
  owned.push({ seat, read })
  return seat
}

async function observe(predicate: () => boolean, label: string): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
  assert.ok(predicate(), label)
}

const refresh = () => vi.advanceTimersByTimeAsync(50)

test('an overlong query revokes an operable body and an unavailable Directory never dispatches', async () => {
  const read = new FakeRead()
  const text = 'visible history'
  read.body = () => ({ kind: 'ready', chunk: text, nextOffset: null, contentLength: text.length })
  read.responses.push({ kind: 'ready', generation: 'g1', items: [item(1, text)], nextCursor: 'c1' })
  const scope = makeScope('session', { available: false, reason: 'workspace-not-confirmed' })
  const seat = seatOf(read, scope)
  seat.open('session', 'x'.repeat(256))
  await observe(() => seat.view().body.kind === 'ready', 'max-length query obtains a verified body')
  assert.deepEqual(read.calls[0], { scope: 'session', sessionId: 'session-a', query: 'x'.repeat(256), limit: 25 })

  seat.setQuery('x'.repeat(257))
  assert.equal(seat.view().status, 'too-long')
  assert.equal(seat.view().rows.length, 0)
  assert.equal(seat.view().selectedId, undefined)
  assert.equal(seat.view().body.kind, 'none')
  assert.equal(seat.view().hasMore, false)
  await vi.advanceTimersByTimeAsync(1)
  assert.equal(read.calls.length, 1)
  assert.equal(read.readCalls.length, 1)
  seat.setQuery('short')
  seat.setScope('current')
  await observe(() => seat.view().status === 'unavailable', 'unavailable directory')
  assert.equal(read.calls.length, 1)
  read.responses.push({ kind: 'ready', generation: 'g2', items: [item(2, text)], nextCursor: null })
  seat.setScope('all')
  await observe(() => seat.view().body.kind === 'ready', 'the corrected query recovers')
  assert.deepEqual(read.calls[1], { scope: 'all', query: 'short', limit: 25 })
})

test('the selected body is read in bounded chunks and becomes exact only after the hash matches', async () => {
  const read = new FakeRead()
  const text = 'the exact accepted body'
  read.responses.push({ kind: 'ready', generation: 'g1', items: [item(7, text)], nextCursor: null })
  read.body = (request) => {
    if (request.offset === 0) {
      return { kind: 'ready', chunk: text.slice(0, 5), nextOffset: 5, contentLength: text.length }
    }
    return { kind: 'ready', chunk: text.slice(5), nextOffset: null, contentLength: text.length }
  }
  const scope = makeScope('session', { available: true, cwd: '/repo/host' })
  const seat = seatOf(read, scope)
  seat.open('session', 'exact')
  await observe(() => seat.view().body.kind === 'ready', 'body ready')
  const body = seat.view().body
  assert.equal(body.kind, 'ready')
  if (body.kind !== 'ready') throw new Error('expected ready')
  assert.equal(body.text, text)
  assert.deepEqual(read.readCalls.map(call => call.offset), [0, 5])
  assert.ok(read.readCalls.every(call => call.contentSha256 === sha(text)))
  seat.close()
})

for (const problem of ['hash', 'length', 'offset'] as const) {
  test('an inconsistent body ' + problem + ' refuses exact text', async () => {
    const read = new FakeRead()
    const text = 'the exact accepted body'
    read.responses.push({ kind: 'ready', generation: 'g1', items: [item(8, text)], nextCursor: null })
    read.body = () => {
      if (problem === 'hash') return { kind: 'ready', chunk: 'x'.repeat(text.length), nextOffset: null, contentLength: text.length }
      if (problem === 'length') return { kind: 'ready', chunk: text.slice(0, -1), nextOffset: null, contentLength: text.length }
      return { kind: 'ready', chunk: text.slice(0, 5), nextOffset: 6, contentLength: text.length }
    }
    const seat = seatOf(read, makeScope('session', { available: true, cwd: '/repo/host' }))
    seat.open('session', 'exact')
    await observe(() => seat.view().body.kind === 'failed', 'body failure')
    const body = seat.view().body
    assert.equal(body.kind, 'failed')
    assert.match(body.message, new RegExp(problem))
    assert.equal(body.preview, text.slice(0, 12))
    assert.equal(seat.view().status, 'ready')
    assert.equal(read.readCalls.length, 1)
  })
}

test('a stale More auto-refreshes the first page at most once, then surfaces Retry', async () => {
  const read = new FakeRead()
  read.responses.push({ kind: 'ready', generation: 'g1', items: [item(1, 'first')], nextCursor: 'cursor-1' })
  read.responses.push({ kind: 'stale', reason: 'cursor-stale' })
  read.responses.push({ kind: 'stale', reason: 'cursor-stale' })
  const scope = makeScope('session', { available: true, cwd: '/repo/host' })
  const seat = seatOf(read, scope)
  seat.open('session', 'q')
  await observe(() => seat.view().status === 'ready', 'first')
  seat.more()
  await observe(() => read.calls.length === 3 && seat.view().status === 'stale', 'stale after one auto refresh')
  assert.equal(seat.view().hasMore, false)
  assert.equal(seat.view().message, 'History changed — Retry')

  read.responses.push({ kind: 'ready', generation: 'g2', items: [item(2, 'fresh')], nextCursor: null })
  seat.retry()
  await observe(() => seat.view().status === 'ready' && seat.view().rows[0]?.messageId === 'message-2', 'retry fresh')
  seat.close()
})

test('a captured-scope loss retires the seat and no late answer commits', async () => {
  const read = new FakeRead()
  read.responses.push(read.hold())
  const scope = makeScope('session', { available: true, cwd: '/repo/host' })
  let retired = 0
  const seat = seatOf(read, scope, { onRetire: () => { retired += 1 } })
  seat.open('session', 'q')
  await observe(() => seat.view().status === 'searching', 'searching')
  scope.setCurrent(false)
  scope.notify()
  assert.equal(retired, 1)
  assert.equal(scope.disposeCalls(), 1)
  assert.equal(read.signals[0]?.aborted, true)
  read.release({ kind: 'ready', generation: 'g1', items: [item(1, 'late')], nextCursor: null })
  await vi.advanceTimersByTimeAsync(0)
  scope.notify()
  assert.equal(retired, 1)
  assert.equal(scope.disposeCalls(), 1)
  assert.equal(seat.view().rows.length, 0, 'the late page never enters the retired seat')
})

test('denied and transport failures stay distinct and never become an empty result', async () => {
  const deniedRead = new FakeRead()
  deniedRead.responses.push(() => Promise.reject(new RemoteHistorySearchDeniedError('no')))
  const deniedScope = makeScope('session', { available: true, cwd: '/repo/host' })
  const denied = seatOf(deniedRead, deniedScope)
  denied.open('session', 'q')
  await observe(() => denied.view().status === 'denied', 'denied')
  assert.equal(denied.view().message, 'History search is not permitted')
  assert.equal(denied.view().rows.length, 0)
  denied.close()

  const failedRead = new FakeRead()
  failedRead.responses.push(() => Promise.reject(new RemoteHistorySearchFailedError('gateway/internal', 'boom')))
  const failedScope = makeScope('session', { available: true, cwd: '/repo/host' })
  const failed = seatOf(failedRead, failedScope)
  failed.open('session', 'q')
  await observe(() => failed.view().status === 'failed', 'failed')
  assert.match(failed.view().message, /gateway\/internal/u)
  assert.equal(failed.view().rows.length, 0)
  failed.close()
})

test('a sessionless open starts on All and adopts the first confirmed Directory baseline once', async () => {
  const read = new FakeRead()
  read.responses.push({ kind: 'ready', generation: 'g1', items: [item(1, 'all row')], nextCursor: null })
  read.responses.push({ kind: 'ready', generation: 'g1', items: [item(2, 'directory row')], nextCursor: null })
  const scope = makeScope('all', { available: false, reason: 'workspace-not-confirmed' })
  const seat = seatOf(read, scope, { sessionId: undefined })
  seat.open('all', 'row')
  await observe(() => seat.view().status === 'ready', 'all first')
  assert.equal(read.calls[0]?.scope, 'all')

  scope.setDirectory({ available: true, cwd: '/repo/host' })
  scope.notify()
  await observe(() => read.calls.length === 2 && seat.view().scope === 'current', 'directory adoption')
  assert.equal(read.calls[1]?.scope, 'directory')
  assert.equal(read.calls[1]?.cwd, '/repo/host')
  seat.close()
})

test('a user selection before the baseline refuses the sessionless Directory adoption', async () => {
  const read = new FakeRead()
  read.responses.push({ kind: 'ready', generation: 'g1', items: [item(1, 'all row'), item(2, 'second row')], nextCursor: null })
  const scope = makeScope('all', { available: false, reason: 'workspace-not-confirmed' })
  const seat = seatOf(read, scope, { sessionId: undefined })
  seat.open('all', 'row')
  await observe(() => seat.view().status === 'ready', 'all first')
  const id = seat.view().rows[1]?.id
  assert.ok(id)
  seat.select(id)
  await observe(() => read.readCalls.at(-1)?.messageId === 'message-2', 'the user-selected body read')
  scope.setDirectory({ available: true, cwd: '/repo/host' })
  scope.notify()
  assert.equal(seat.view().scope, 'all', 'the selection is a user change: no Directory adoption')
  assert.equal(seat.view().selectedId, id, 'the selected row survives the baseline')
  assert.equal(read.calls.length, 1, 'the baseline did not start a fresh all-page')
  seat.close()
})

test('a non-ready append clears the prior page/selection/continuation', async () => {
  const read = new FakeRead()
  read.responses.push({ kind: 'ready', generation: 'g1', items: [item(1, 'one')], nextCursor: 'c1' })
  read.responses.push({ kind: 'loading' })
  const scope = makeScope('session', { available: true, cwd: '/repo/host' })
  const seat = seatOf(read, scope, { sessionId: 'session-a' })
  seat.open('session', '')
  await observe(() => seat.view().status === 'ready', 'first page')
  seat.more()
  await observe(() => seat.view().status === 'loading-host', 'non-ready append')
  assert.equal(seat.view().rows.length, 0, 'no old row survives a non-ready append')
  assert.equal(seat.view().selectedId, undefined)
  assert.equal(seat.view().hasMore, false, 'the old continuation was dropped')
  assert.equal(seat.view().body.kind, 'none')
  seat.close()
})

test('a query replacement clears the prior rows, selection and continuation', async () => {
  const read = new FakeRead()
  read.responses.push({ kind: 'ready', generation: 'g1', items: [item(1, 'one'), item(2, 'two')], nextCursor: 'c1' })
  read.responses.push({ kind: 'ready', generation: 'g1', items: [item(3, 'three')], nextCursor: null })
  const scope = makeScope('session', { available: true, cwd: '/repo/host' })
  const seat = seatOf(read, scope, { sessionId: 'session-a' })
  seat.open('session', '')
  await observe(() => seat.view().status === 'ready', 'first page')
  assert.ok(seat.view().selectedId !== undefined)
  seat.setQuery('new')
  assert.equal(seat.view().query, 'new')
  assert.equal(seat.view().status, 'searching')
  assert.equal(seat.view().rows.length, 0)
  assert.equal(seat.view().selectedId, undefined)
  assert.equal(seat.view().hasMore, false)
  assert.equal(seat.view().body.kind, 'none')
  await vi.advanceTimersByTimeAsync(1)
  await observe(() => seat.view().status === 'ready' && seat.view().rows[0]?.messageId === 'message-3', 'new page')
  seat.close()
})

test('a row selection is refused while More is in flight', async () => {
  const read = new FakeRead()
  read.responses.push({ kind: 'ready', generation: 'g1', items: [item(1, 'one'), item(2, 'two')], nextCursor: 'c1' })
  read.responses.push(read.hold())
  const scope = makeScope('session', { available: true, cwd: '/repo/host' })
  const seat = seatOf(read, scope, { sessionId: 'session-a' })
  seat.open('session', '')
  await observe(() => seat.view().status === 'ready', 'first page')
  const first = seat.view().selectedId
  seat.more()
  await observe(() => seat.view().moreLoading, 'More in flight')
  const second = seat.view().rows[1]?.id
  assert.ok(first !== undefined && second !== undefined)
  seat.select(second)
  assert.equal(seat.view().selectedId, first, 'More pending keeps the current selection')
  assert.equal(read.pending.size, 1)
  read.release({ kind: 'ready', generation: 'g1', items: [item(3, 'three')], nextCursor: null })
  await observe(() => seat.view().rows.length === 3, 'the held page really appended')
  seat.select(second)
  assert.equal(seat.view().selectedId, second)
})

test('loading→partial→ready keeps the selected exact body and stops on ready', async () => {
  const read = new FakeRead()
  const texts = new Map<string, string>()
  const rows = (order: readonly number[]) => order.map((index) => {
    const text = `text-${String(index)}`
    texts.set(`ses_a?message-${String(index)}`, text)
    return item(index, text)
  })
  read.body = (request) => {
    const text = texts.get(`ses_a?${request.messageId}`) ?? ''
    return { kind: 'ready', chunk: text, nextOffset: null, contentLength: text.length }
  }
  const first = rows([1, 2])
  const reordered = [first[1]!, first[0]!]
  const ready = [first[1]!, first[0]!, item(3, 'text-3')]
  read.responses.push({ kind: 'loading' })
  read.responses.push({ kind: 'partial', items: first, progress: { settled: 1, total: 3 } })
  read.responses.push({ kind: 'partial', items: reordered, progress: { settled: 2, total: 3 } })
  read.responses.push({ kind: 'ready', generation: 'g1', items: ready, nextCursor: null })
  const scope = makeScope('session', { available: true, cwd: '/repo/host' })
  const seat = seatOf(read, scope)
  seat.open('session', 'text')
  await observe(() => seat.view().status === 'loading-host', 'initial loading')
  await refresh()
  await observe(() => seat.view().status === 'partial' && seat.view().body.kind === 'ready', 'first partial body')
  const selected = seat.view().selectedId
  assert.equal(selected, first[0]!.sessionId + '\u0000' + first[0]!.messageId)
  assert.deepEqual(seat.view().progress, { settled: 1, total: 3 })
  assert.equal(seat.view().hasMore, false, 'a partial page never advertises More')
  assert.equal(read.calls.length, 2, 'the first page was followed by exactly one auto refresh')
  const bodyReads = read.readCalls.length
  const pageBefore = seat.view().pageRevision

  await refresh()
  await observe(() => seat.view().progress?.settled === 2, 'expanded partial')
  assert.deepEqual(seat.view().rows.map(row => row.id), reordered.map(row => row.sessionId + '\u0000' + row.messageId))
  assert.equal(seat.view().selectedId, selected, 'the same complete row identity keeps the selection')
  assert.equal(seat.view().body.kind, 'ready', 'a progress-only refresh keeps the verified body')
  assert.equal(read.readCalls.length, bodyReads, 'a progress-only refresh never re-reads the body')
  assert.ok(seat.view().pageRevision > pageBefore, 'a material reorder advances the action identity')

  await refresh()
  await observe(() => seat.view().status === 'ready', 'ready')
  assert.equal(seat.view().selectedId, selected, 'ready keeps the same row identity')
  assert.equal(seat.view().body.kind, 'ready')
  assert.equal(seat.view().progress, undefined)
  const callsAtReady = read.calls.length
  await refresh()
  assert.equal(read.calls.length, callsAtReady, 'ready stops the warmup refresh')
  seat.close()
})

test('a partial refresh failure or denial withdraws stale rows and stops refreshing', async () => {
  const read = new FakeRead()
  const a = item(1, 'alpha')
  read.responses.push({ kind: 'partial', items: [a], progress: { settled: 1, total: 2 } })
  read.responses.push(() => Promise.reject(new RemoteHistorySearchFailedError('gateway/internal', 'boom')))
  const scope = makeScope('session', { available: true, cwd: '/repo/host' })
  const seat = seatOf(read, scope)
  seat.open('session', 'alpha')
  await observe(() => seat.view().status === 'partial', 'partial')
  await refresh()
  await observe(() => seat.view().status === 'failed', 'refresh failure')
  assert.equal(seat.view().rows.length, 0, 'a non-partial refresh withdraws the old rows')
  assert.equal(seat.view().selectedId, undefined)
  const callsAtFailure = read.calls.length
  await refresh()
  assert.equal(read.calls.length, callsAtFailure, 'a failure stops the warmup refresh')
  seat.close()

  const deniedRead = new FakeRead()
  deniedRead.responses.push({ kind: 'partial', items: [item(2, 'beta')], progress: { settled: 1, total: 2 } })
  deniedRead.responses.push(() => Promise.reject(new RemoteHistorySearchDeniedError('no')))
  const deniedScope = makeScope('session', { available: true, cwd: '/repo/host' })
  const denied = seatOf(deniedRead, deniedScope)
  denied.open('session', 'beta')
  await observe(() => denied.view().status === 'partial', 'denied partial')
  await refresh()
  await observe(() => denied.view().status === 'denied', 'denied refresh')
  const deniedCalls = deniedRead.calls.length
  await refresh()
  assert.equal(deniedRead.calls.length, deniedCalls, 'denied stops the warmup refresh')
  denied.close()
})

test('a stale partial answer cannot commit after a query change', async () => {
  const read = new FakeRead()
  const a1 = item(1, 'alpha')
  const a2 = { ...a1, preview: 'alpha changed', contentSha256: sha('alpha changed'), contentLength: 'alpha changed'.length }
  const b = item(2, 'beta')
  const texts = new Map<string, string>([
    [`ses_a?message-1`, 'alpha'],
    [`ses_a?message-2`, 'beta'],
  ])
  read.body = (request) => {
    const text = texts.get(`ses_a?${request.messageId}`) ?? ''
    return { kind: 'ready', chunk: text, nextOffset: null, contentLength: text.length }
  }
  read.responses.push({ kind: 'partial', items: [a1], progress: { settled: 1, total: 2 } })
  // The auto-refresh response is held so the user query can supersede it.
  read.responses.push(read.hold())
  read.responses.push({ kind: 'ready', generation: 'g2', items: [b], nextCursor: null })
  const scope = makeScope('session', { available: true, cwd: '/repo/host' })
  const seat = seatOf(read, scope)
  seat.open('session', 'gamma')
  await observe(() => seat.view().status === 'partial', 'initial partial')
  await refresh()
  await observe(() => read.calls.length === 2 && read.pending.size === 1, 'held refresh dispatched')
  seat.setQuery('new')
  assert.equal(read.signals[1]?.aborted, true)
  await vi.advanceTimersByTimeAsync(1)
  await observe(() => seat.view().status === 'ready' && seat.view().query === 'new', 'the newer query')
  read.release({ kind: 'partial', items: [a2], progress: { settled: 2, total: 2 } })
  await vi.advanceTimersByTimeAsync(0)
  assert.equal(seat.view().rows[0]?.id, b.sessionId + '\u0000' + b.messageId, 'the stale partial never commits')
  assert.equal(read.calls.at(-1)?.query, 'new')
  seat.close()
})


test('a same-id changed row identity restarts its body and a removed selection clears it', async () => {
  const read = new FakeRead()
  const a1 = item(1, 'alpha')
  const b = item(2, 'beta')
  const a2 = { ...a1, preview: 'alpha changed', contentSha256: sha('alpha changed'), contentLength: 'alpha changed'.length }
  const texts = new Map<string, string>([
    ['ses_a?message-1', 'alpha'],
    ['ses_a?message-2', 'beta'],
  ])
  read.body = (request) => {
    const text = texts.get(`ses_a?${request.messageId}`) ?? ''
    return { kind: 'ready', chunk: text, nextOffset: null, contentLength: text.length }
  }
  read.responses.push({ kind: 'partial', items: [a1, b], progress: { settled: 1, total: 3 } })
  read.responses.push({ kind: 'partial', items: [a2], progress: { settled: 2, total: 3 } })
  read.responses.push({ kind: 'partial', items: [], progress: { settled: 2, total: 3 } })
  const scope = makeScope('session', { available: true, cwd: '/repo/host' })
  const seat = seatOf(read, scope)
  seat.open('session', 'alpha')
  await observe(() => seat.view().status === 'partial' && seat.view().body.kind === 'ready', 'first body')
  const selected = seat.view().selectedId
  const readsBefore = read.readCalls.length
  texts.set('ses_a?message-1', 'alpha changed')
  await refresh()
  await observe(() => seat.view().rows.length === 1 && seat.view().progress?.settled === 2, 'changed identity')
  assert.equal(seat.view().selectedId, selected, 'the id survived')
  assert.equal(seat.view().body.kind, 'ready')
  const changedBody = seat.view().body
  assert.equal(changedBody.kind === 'ready' ? changedBody.text : '', 'alpha changed',
    'the changed hash body was re-read instead of reusing stale text')
  assert.equal(read.readCalls.length, readsBefore + 1, 'the changed identity issued one new exact read')
  await refresh()
  await observe(() => seat.view().rows.length === 0 && seat.view().selectedId === undefined, 'removed selection')
  assert.equal(seat.view().body.kind, 'none')
  assert.equal(seat.view().hasMore, false)
  seat.close()
})

test('a proven blank Directory is the initial scope and late proof adopts an untouched Session open once', async () => {
  const read = new FakeRead()
  read.responses.push({ kind: 'ready', generation: 'g1', items: [item(1, 'directory row')], nextCursor: null })
  const scope = makeScope('session', { available: true, cwd: '/repo/host' })
  scope.setBlank({ sessionId: 'session-a', cwd: '/repo/host' })
  const seat = seatOf(read, scope)
  seat.open('session', '')
  await observe(() => seat.view().status === 'ready', 'known blank directory')
  assert.equal(seat.view().scope, 'current')
  assert.deepEqual(read.calls[0], { scope: 'directory', cwd: '/repo/host', query: '', limit: 25 })
  seat.close()

  const lateRead = new FakeRead()
  lateRead.responses.push({ kind: 'ready', generation: 'g1', items: [], nextCursor: null })
  lateRead.responses.push({ kind: 'ready', generation: 'g1', items: [item(2, 'late directory')], nextCursor: null })
  const lateScope = makeScope('session', { available: false, reason: 'directory-checking' })
  const late = seatOf(lateRead, lateScope)
  late.open('session', '')
  await observe(() => lateRead.calls.length === 1 && late.view().status === 'ready', 'initial Session read')
  lateScope.setDirectory({ available: true, cwd: '/repo/host' })
  lateScope.setBlank({ sessionId: 'session-a', cwd: '/repo/host' })
  lateScope.notify()
  await observe(() => late.view().scope === 'current' && late.view().status === 'ready', 'late adoption')
  assert.equal(lateRead.calls.length, 2, 'adoption dispatches the real Directory scope once')
  lateScope.notify()
  assert.equal(lateRead.calls.length, 2, 'an already-current Directory is not searched again')
  late.close()
})

test('query, explicit scope, selection and Retry intent suppress late blank adoption', async () => {
  for (const action of ['query', 'scope', 'select', 'retry'] as const) {
    const read = new FakeRead()
    read.responses.push({ kind: 'ready', generation: 'g1', items: [item(1, 'session row')], nextCursor: null })
    const scope = makeScope('session', { available: false, reason: 'directory-checking' })
    const seat = seatOf(read, scope)
    seat.open('session', '')
    await observe(() => seat.view().status === 'ready', 'initial Session result')
    if (action === 'query') seat.setQuery('session')
    if (action === 'scope') seat.setScope('session')
    if (action === 'select') seat.select(seat.view().selectedId!)
    if (action === 'retry') {
      read.responses.push({ kind: 'ready', generation: 'g1', items: [], nextCursor: null })
      seat.retry()
    }
    scope.setDirectory({ available: true, cwd: '/repo/host' })
    scope.setBlank({ sessionId: 'session-a', cwd: '/repo/host' })
    scope.notify()
    assert.equal(seat.view().scope, 'session', `${action} preserves the user's Session choice`)
    seat.close()
  }
})
