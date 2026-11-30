/**
 * The private `piTuiHistorySearch` wire contract codec.
 *
 * Pins the strict request/response shapes the Host and Client share: the three
 * exact scopes, cursor round-trip and staleness vocabulary, bounded preview and
 * readText chunking, and the closed enum/field rejection rules (a drifting
 * frame must fail instead of being silently coerced).
 *
 * @module @xmoon76/dsh-pi-tui/pi-tui-history-search-contract.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  HISTORY_SEARCH_CURSOR_MAX_BYTES,
  HISTORY_SEARCH_LIMIT_MAX,
  HISTORY_SEARCH_PREVIEW_MAX_CHARS,
  HISTORY_SEARCH_QUERY_MAX_CHARS,
  HISTORY_SEARCH_READ_TEXT_LIMIT_MAX,
  HISTORY_SESSION_RECALL_LIMIT,
  HISTORY_SESSION_RECALL_MAX_BYTES,
  HISTORY_SESSION_RECALL_MAX_TEXT_CHARS,
  PI_TUI_HISTORY_SEARCH,
  PI_TUI_HISTORY_SEARCH_BLANK_DIRECTORY_RECALL,
  PI_TUI_HISTORY_SEARCH_READ_TEXT,
  PI_TUI_HISTORY_SEARCH_SESSION_RECALL,
  PI_TUI_HISTORY_SEARCH_NAMESPACE,
  decodeHistorySearchCursor,
  encodeHistorySearchCursor,
  historyReadTextChunk,
  historySearchPreview,
  historySearchRequestHash,
  parseHistorySearchRowId,
  parseHistoryBlankDirectoryRecallItem,
  parseHistoryBlankDirectoryRecallRequest,
  parseHistoryBlankDirectoryRecallResponse,
  parseHistoryReadTextRequest,
  parseHistoryReadTextResponse,
  parseHistorySearchRequest,
  parseHistorySearchResponse,
  parseHistorySessionRecallItem,
  parseHistorySessionRecallRequest,
  parseHistorySessionRecallResponse,
  type HistorySearchCursor,
} from '../../../src/runtime/remote/pi-tui-history-search-contract.ts'
import {
  PI_TUI_CLIENT_CONTRIBUTION,
  PI_TUI_HOST_CONTRIBUTION,
} from '../../../src/runtime/remote/pi-tui-remote-contribution.ts'

const CURSOR: HistorySearchCursor = {
  v: 2,
  incarnation: 'inc-1',
  revision: 7,
  requestHash: 'a'.repeat(64),
  afterRowId: '42',
}

test('the contract owns the strict unary history endpoints of the private namespace', () => {
  assert.equal(PI_TUI_HISTORY_SEARCH.id, '@xmoon76/dsh-pi-tui#piTuiHistorySearch/search')
  assert.equal(PI_TUI_HISTORY_SEARCH_READ_TEXT.id, '@xmoon76/dsh-pi-tui#piTuiHistorySearch/readText')
  assert.equal(
    PI_TUI_HISTORY_SEARCH_SESSION_RECALL.id,
    '@xmoon76/dsh-pi-tui#piTuiHistorySearch/readSessionRecall',
  )
  assert.equal(
    PI_TUI_HISTORY_SEARCH_BLANK_DIRECTORY_RECALL.id,
    '@xmoon76/dsh-pi-tui#piTuiHistorySearch/readBlankDirectoryRecall',
  )
  assert.ok(PI_TUI_HOST_CONTRIBUTION.invocations.includes(PI_TUI_HISTORY_SEARCH_BLANK_DIRECTORY_RECALL))
  assert.ok(PI_TUI_CLIENT_CONTRIBUTION.descriptors.includes(PI_TUI_HISTORY_SEARCH_BLANK_DIRECTORY_RECALL))
  assert.equal(PI_TUI_HISTORY_SEARCH.service, PI_TUI_HISTORY_SEARCH_NAMESPACE)
  assert.equal(PI_TUI_HISTORY_SEARCH_READ_TEXT.namespace, PI_TUI_HISTORY_SEARCH_NAMESPACE)
  assert.equal(PI_TUI_HISTORY_SEARCH_SESSION_RECALL.namespace, PI_TUI_HISTORY_SEARCH_NAMESPACE)
  assert.equal(PI_TUI_HISTORY_SEARCH.method, 'search')
  assert.equal(PI_TUI_HISTORY_SEARCH_READ_TEXT.method, 'readText')
  assert.equal(PI_TUI_HISTORY_SEARCH_SESSION_RECALL.method, 'readSessionRecall')
  assert.equal(PI_TUI_HISTORY_SEARCH_BLANK_DIRECTORY_RECALL.method, 'readBlankDirectoryRecall')
  assert.equal(PI_TUI_HISTORY_SEARCH_BLANK_DIRECTORY_RECALL.namespace, PI_TUI_HISTORY_SEARCH_NAMESPACE)
  assert.deepEqual(PI_TUI_HISTORY_SEARCH_BLANK_DIRECTORY_RECALL.parameters.map(parameter => parameter.name), ['request'])
  assert.deepEqual(PI_TUI_HISTORY_SEARCH_BLANK_DIRECTORY_RECALL.cancellation, { parameter: 'signal' })
  assert.deepEqual(PI_TUI_HISTORY_SEARCH.parameters.map(parameter => parameter.name), ['request'])
  assert.deepEqual(PI_TUI_HISTORY_SEARCH_READ_TEXT.parameters.map(parameter => parameter.name), ['request'])
  assert.deepEqual(PI_TUI_HISTORY_SEARCH_SESSION_RECALL.parameters.map(parameter => parameter.name), ['request'])
  assert.deepEqual(PI_TUI_HISTORY_SEARCH.cancellation, { parameter: 'signal' })
  assert.deepEqual(PI_TUI_HISTORY_SEARCH_SESSION_RECALL.cancellation, { parameter: 'signal' })
})

test('every scope accepts exactly its own keys and rejects extra or foreign fields', () => {
  assert.deepEqual(parseHistorySearchRequest({ scope: 'all', query: '', limit: 1 }), { scope: 'all', query: '', limit: 1 })
  assert.deepEqual(parseHistorySearchRequest({ scope: 'session', sessionId: 's1', query: 'q', limit: 25 }),
    { scope: 'session', sessionId: 's1', query: 'q', limit: 25 })
  assert.deepEqual(parseHistorySearchRequest({ scope: 'directory', cwd: '/repo/a', query: 'q', limit: 2, cursor: 'abc' }),
    { scope: 'directory', cwd: '/repo/a', query: 'q', limit: 2, cursor: 'abc' })

  assert.throws(() => parseHistorySearchRequest({ scope: 'all', sessionId: 's1', query: '', limit: 1 }), /unexpected field/u)
  assert.throws(() => parseHistorySearchRequest({ scope: 'session', query: '', limit: 1 }), /sessionId/u)
  assert.throws(() => parseHistorySearchRequest({ scope: 'session', sessionId: 's1', cwd: '/repo/a', query: '', limit: 1 }), /unexpected field/u)
  assert.throws(() => parseHistorySearchRequest({ scope: 'directory', cwd: 'relative/path', query: '', limit: 1 }), /absolute/u)
  assert.throws(() => parseHistorySearchRequest({ scope: 'directory', cwd: '/repo/\0a', query: '', limit: 1 }), /NUL/u)
  assert.throws(() => parseHistorySearchRequest({ scope: 'global', query: '', limit: 1 }), /scope/u)
  assert.throws(() => parseHistorySearchRequest({ scope: 'all', query: 'x'.repeat(HISTORY_SEARCH_QUERY_MAX_CHARS + 1), limit: 1 }), /at most/u)
  assert.throws(() => parseHistorySearchRequest({ scope: 'all', query: '', limit: 0 }), /within/u)
  assert.throws(() => parseHistorySearchRequest({ scope: 'all', query: '', limit: HISTORY_SEARCH_LIMIT_MAX + 1 }), /within/u)
  assert.throws(() => parseHistorySearchRequest({ scope: 'all', query: '', limit: 1.5 }), /safe integer/u)
  assert.throws(() => parseHistorySearchRequest({ scope: 'all', query: '', limit: 1, cursor: '' }), /non-empty/u)
  assert.throws(() => parseHistorySearchRequest({ scope: 'all', query: '', limit: 1, cursor: 'x'.repeat(HISTORY_SEARCH_CURSOR_MAX_BYTES + 1) }), /exceeds/u)
  assert.throws(() => parseHistorySearchRequest(null), /object/u)
  assert.throws(() => parseHistorySearchRequest([]), /object/u)
})

test('the cursor round-trips and strictly rejects a foreign, legacy or extended payload', () => {
  const encoded = encodeHistorySearchCursor(CURSOR)
  assert.deepEqual(decodeHistorySearchCursor(encoded), CURSOR)
  assert.ok(Buffer.byteLength(encoded, 'utf8') < HISTORY_SEARCH_CURSOR_MAX_BYTES)
  assert.throws(() => decodeHistorySearchCursor('not-base64-json'), /base64url JSON/u)
  const extended = Buffer.from(JSON.stringify({ ...CURSOR, extra: true }), 'utf8').toString('base64url')
  assert.throws(() => decodeHistorySearchCursor(extended), /unexpected field/u)
  const missing = Buffer.from(JSON.stringify({ v: 2, incarnation: 'i', revision: 1, requestHash: 'a'.repeat(64) }), 'utf8').toString('base64url')
  assert.throws(() => decodeHistorySearchCursor(missing), /missing field/u)
  const legacy = Buffer.from(JSON.stringify({
    v: 1,
    incarnation: 'i',
    revision: 1,
    scope: 'all',
    query: 'q',
    scopeId: null,
    after: { acceptedAt: 1, sessionId: 's1', firstEventSeq: 0, messageId: 'm1' },
  }), 'utf8').toString('base64url')
  assert.throws(() => decodeHistorySearchCursor(legacy), /unexpected field|version/u)
  const badHash = Buffer.from(JSON.stringify({ ...CURSOR, requestHash: 'A'.repeat(64) }), 'utf8').toString('base64url')
  assert.throws(() => decodeHistorySearchCursor(badHash), /SHA-256/u)
  assert.throws(() => decodeHistorySearchCursor('x'.repeat(HISTORY_SEARCH_CURSOR_MAX_BYTES + 1)), /exceeds/u)
  assert.throws(() => encodeHistorySearchCursor({ ...CURSOR, revision: -1 }), /non-negative/u)
})

test('the row anchor is canonical signed 64-bit and the request hash binds exact context', () => {
  for (const valid of ['0', '1', '-1', '9223372036854775807', '-9223372036854775808']) {
    assert.equal(parseHistorySearchRowId(valid), valid)
  }
  for (const invalid of ['', '+1', '-0', '00', '01', '1.0', '-', '9223372036854775808', '-9223372036854775809']) {
    assert.throws(() => parseHistorySearchRowId(invalid), /signed 64-bit/u, invalid)
  }
  assert.throws(() => encodeHistorySearchCursor({ ...CURSOR, afterRowId: '00' }), /signed 64-bit/u)
  const malformedAnchor = Buffer.from(JSON.stringify({ ...CURSOR, afterRowId: '9223372036854775808' }), 'utf8')
    .toString('base64url')
  assert.throws(() => decodeHistorySearchCursor(malformedAnchor), /signed 64-bit/u,
    'a malformed row anchor never reaches CAST')
  const hash = historySearchRequestHash('directory', 'deploy', '/repo/a')
  assert.match(hash, /^[0-9a-f]{64}$/u)
  assert.notEqual(hash, historySearchRequestHash('directory', 'DEPLOY', '/repo/a'))
  assert.notEqual(hash, historySearchRequestHash('directory', 'deploy', '/repo/b'))
  assert.notEqual(hash, historySearchRequestHash('session', 'deploy', '/repo/a'))
  assert.notEqual(hash, historySearchRequestHash('all', 'deploy', null))
  // A legal maximum-size cursor stays far below the wire bound: the raw
  // IDs/query/directory no longer enter the token.
  assert.ok(Buffer.byteLength(encodeHistorySearchCursor({
    ...CURSOR,
    incarnation: 'f'.repeat(36),
    revision: Number.MAX_SAFE_INTEGER,
    afterRowId: '-9223372036854775808',
  }), 'utf8') < HISTORY_SEARCH_CURSOR_MAX_BYTES)
})

test('a ready search answer needs exact fields and a bounded preview', () => {
  const item = {
    sessionId: 's1',
    messageId: 'm1',
    firstEventSeq: 2,
    acceptedAt: 1000,
    effectiveCwd: '/repo/a',
    preview: 'hello',
    contentLength: 5,
    contentSha256: 'a'.repeat(64),
    hasNonText: false,
  }
  assert.deepEqual(parseHistorySearchResponse({
    kind: 'ready', generation: 'g1', items: [item], nextCursor: null,
  }), {
    kind: 'ready', generation: 'g1', items: [item], nextCursor: null,
  })
  const nullCwd = parseHistorySearchResponse({
    kind: 'ready', generation: 'g1', items: [{ ...item, effectiveCwd: null }], nextCursor: 'c1',
  })
  assert.equal(nullCwd.kind, 'ready')
  if (nullCwd.kind !== 'ready') throw new Error('expected ready')
  assert.equal(nullCwd.items[0]!.effectiveCwd, null)

  assert.throws(() => parseHistorySearchResponse({ kind: 'ready', generation: 'g1', items: [{ ...item, preview: 'x'.repeat(HISTORY_SEARCH_PREVIEW_MAX_CHARS + 1) }], nextCursor: null }), /preview/u)
  assert.throws(() => parseHistorySearchResponse({ kind: 'ready', generation: 'g1', items: [{ ...item, contentSha256: 'A'.repeat(64) }], nextCursor: null }), /SHA-256/u)
  assert.throws(() => parseHistorySearchResponse({ kind: 'ready', generation: 'g1', items: [{ ...item, extra: 1 }], nextCursor: null }), /unexpected field/u)
  assert.throws(() => parseHistorySearchResponse({ kind: 'ready', generation: 'g1', items: [], nextCursor: 3 }), /nextCursor/u)
  assert.throws(() => parseHistorySearchResponse({ kind: 'ok', items: [] }), /unknown kind/u)
})

test('a partial answer is a strict cursor-free arm with bounded progress', () => {
  const item = {
    sessionId: 's1',
    messageId: 'm1',
    firstEventSeq: 2,
    acceptedAt: 1000,
    effectiveCwd: null,
    preview: 'hello',
    contentLength: 5,
    contentSha256: 'a'.repeat(64),
    hasNonText: false,
  }
  assert.deepEqual(parseHistorySearchResponse({
    kind: 'partial', items: [item], progress: { settled: 1, total: 2 },
  }), {
    kind: 'partial', items: [item], progress: { settled: 1, total: 2 },
  })
  // A legal empty first page still states that at least one ID is queryable.
  assert.deepEqual(parseHistorySearchResponse({
    kind: 'partial', items: [], progress: { settled: 2, total: 2 },
  }), { kind: 'partial', items: [], progress: { settled: 2, total: 2 } })
  assert.throws(() => parseHistorySearchResponse({ kind: 'partial', items: [], progress: { settled: 0, total: 2 } }), /progress/u)
  assert.throws(() => parseHistorySearchResponse({ kind: 'partial', items: [], progress: { settled: 3, total: 2 } }), /progress/u)
  assert.throws(() => parseHistorySearchResponse({ kind: 'partial', items: [], progress: { settled: 1, total: 0 } }), /progress/u)
  assert.throws(() => parseHistorySearchResponse({ kind: 'partial', items: [], progress: { settled: 1, total: 2, extra: 1 } }), /unexpected field/u)
  assert.throws(() => parseHistorySearchResponse({ kind: 'partial', items: [], progress: { settled: 1, total: 2 }, cursor: 'c' }), /unexpected field/u)
  assert.throws(() => parseHistorySearchResponse({ kind: 'partial', items: [], progress: { settled: 1, total: 2 }, generation: 'g' }), /unexpected field/u)
  assert.throws(() => parseHistorySearchResponse({ kind: 'partial', items: [{ ...item, extra: 1 }], progress: { settled: 1, total: 2 } }), /unexpected field/u)
  assert.throws(() => parseHistorySearchResponse({
    kind: 'partial', items: [{ ...item, preview: 'x'.repeat(HISTORY_SEARCH_PREVIEW_MAX_CHARS + 1) }], progress: { settled: 1, total: 2 },
  }), /preview/u)
})

test('the non-ready search vocabulary is closed and exact', () => {
  assert.deepEqual(parseHistorySearchResponse({ kind: 'loading' }), { kind: 'loading' })
  assert.deepEqual(parseHistorySearchResponse({ kind: 'incomplete', reason: 'source-uncertain' }),
    { kind: 'incomplete', reason: 'source-uncertain' })
  assert.deepEqual(parseHistorySearchResponse({ kind: 'incomplete', reason: 'reconciling' }),
    { kind: 'incomplete', reason: 'reconciling' })
  assert.deepEqual(parseHistorySearchResponse({ kind: 'incomplete', reason: 'resource-limit' }),
    { kind: 'incomplete', reason: 'resource-limit' })
  assert.deepEqual(parseHistorySearchResponse({ kind: 'incomplete', reason: 'source-read-failed' }),
    { kind: 'incomplete', reason: 'source-read-failed' })
  assert.deepEqual(parseHistorySearchResponse({ kind: 'unavailable', reason: 'index-unavailable' }),
    { kind: 'unavailable', reason: 'index-unavailable' })
  assert.deepEqual(parseHistorySearchResponse({ kind: 'unavailable', reason: 'service-missing' }),
    { kind: 'unavailable', reason: 'service-missing' })
  assert.deepEqual(parseHistorySearchResponse({ kind: 'stale', reason: 'cursor-stale' }),
    { kind: 'stale', reason: 'cursor-stale' })
  assert.throws(() => parseHistorySearchResponse({ kind: 'incomplete', reason: 'nope' }), /unknown incomplete reason/u)
  assert.throws(() => parseHistorySearchResponse({ kind: 'unavailable', reason: 'nope' }), /unknown unavailable reason/u)
  assert.throws(() => parseHistorySearchResponse({ kind: 'stale', reason: 'foreign' }), /unknown stale reason/u)
  assert.throws(() => parseHistorySearchResponse({ kind: 'loading', extra: 1 }), /unexpected field/u)
})

test('the readText request/answer enforce exact identity, offsets and chunk bounds', () => {
  const request = {
    sessionId: 's1',
    messageId: 'm1',
    contentSha256: 'b'.repeat(64),
    offset: 0,
    limit: 16,
  }
  assert.deepEqual(parseHistoryReadTextRequest(request), request)
  assert.throws(() => parseHistoryReadTextRequest({ ...request, limit: 0 }), /within/u)
  assert.throws(() => parseHistoryReadTextRequest({ ...request, limit: HISTORY_SEARCH_READ_TEXT_LIMIT_MAX + 1 }), /within/u)
  assert.throws(() => parseHistoryReadTextRequest({ ...request, offset: -1 }), /non-negative/u)
  assert.throws(() => parseHistoryReadTextRequest({ ...request, contentSha256: 'short' }), /SHA-256/u)
  assert.throws(() => parseHistoryReadTextRequest({ ...request, extra: 1 }), /unexpected field/u)

  assert.deepEqual(parseHistoryReadTextResponse({ kind: 'ready', chunk: 'hello', nextOffset: 5, contentLength: 10 }),
    { kind: 'ready', chunk: 'hello', nextOffset: 5, contentLength: 10 })
  assert.deepEqual(parseHistoryReadTextResponse({ kind: 'ready', chunk: 'end', nextOffset: null, contentLength: 3 }),
    { kind: 'ready', chunk: 'end', nextOffset: null, contentLength: 3 })
  assert.deepEqual(parseHistoryReadTextResponse({ kind: 'unavailable', reason: 'stale-content' }),
    { kind: 'unavailable', reason: 'stale-content' })
  assert.deepEqual(parseHistoryReadTextResponse({ kind: 'unavailable', reason: 'not-found' }),
    { kind: 'unavailable', reason: 'not-found' })
  assert.throws(() => parseHistoryReadTextResponse({ kind: 'ready', chunk: '', nextOffset: -1, contentLength: 0 }), /non-negative/u)
  assert.throws(() => parseHistoryReadTextResponse({ kind: 'unavailable', reason: 'gone' }), /unknown unavailable reason/u)
  assert.throws(() => parseHistoryReadTextResponse({ kind: 'stale', reason: 'cursor-stale' }), /unknown kind/u)
})

test('the session-recall wire is strictly session-addressed, bounded and correlated', () => {
  assert.deepEqual(parseHistorySessionRecallRequest({ sessionId: 's1' }), { sessionId: 's1' })
  assert.throws(() => parseHistorySessionRecallRequest({ sessionId: '' }), /non-empty/u)
  assert.throws(() => parseHistorySessionRecallRequest({ sessionId: 's1', limit: 1 }), /unexpected field/u)
  assert.throws(() => parseHistorySessionRecallRequest({ sessionId: 's1', query: 'x' }), /unexpected field/u)
  assert.throws(() => parseHistorySessionRecallRequest(null), /object/u)

  const item = { messageId: 'm1', firstEventSeq: 2, text: 'recalled prompt' }
  assert.deepEqual(parseHistorySessionRecallItem(item), item)
  assert.deepEqual(parseHistorySessionRecallItem({ ...item, rpcId: 'rpc-1' }), { ...item, rpcId: 'rpc-1' })
  assert.throws(() => parseHistorySessionRecallItem({ ...item, text: '' }), /non-empty/u)
  assert.throws(() => parseHistorySessionRecallItem({
    ...item, text: 'x'.repeat(HISTORY_SESSION_RECALL_MAX_TEXT_CHARS + 1),
  }), /at most/u)
  assert.throws(() => parseHistorySessionRecallItem({ ...item, extra: 1 }), /unexpected field/u)
  assert.throws(() => parseHistorySessionRecallItem({ ...item, firstEventSeq: -1 }), /non-negative/u)

  const answer = { kind: 'ready', sessionId: 's1', items: [item, { ...item, messageId: 'm2', rpcId: 'rpc-2' }] }
  assert.deepEqual(parseHistorySessionRecallResponse(answer), answer)
  assert.deepEqual(parseHistorySessionRecallResponse({ kind: 'ready', sessionId: 's1', items: [] }),
    { kind: 'ready', sessionId: 's1', items: [] })
  assert.deepEqual(parseHistorySessionRecallResponse({ kind: 'loading' }), { kind: 'loading' })
  assert.deepEqual(parseHistorySessionRecallResponse({ kind: 'incomplete', reason: 'source-uncertain' }),
    { kind: 'incomplete', reason: 'source-uncertain' })
  assert.deepEqual(parseHistorySessionRecallResponse({ kind: 'unavailable', reason: 'service-missing' }),
    { kind: 'unavailable', reason: 'service-missing' })
  assert.throws(() => parseHistorySessionRecallResponse({ kind: 'ready', sessionId: '',
    items: [] }), /non-empty/u)
  assert.throws(() => parseHistorySessionRecallResponse({ kind: 'ready', sessionId: 's1',
    items: Array.from({ length: HISTORY_SESSION_RECALL_LIMIT + 1 }, (_value, index) => ({
      messageId: `m${String(index)}`, firstEventSeq: index, text: 'x',
    })),
  }), /at most 100/u)
  // The serialized answer ENVELOPE (not a per-field estimate) owns the budget.
  const tooBig = {
    kind: 'ready',
    sessionId: 's1',
    items: Array.from({ length: 10 }, (_value, index) => ({
      messageId: `m${String(index)}`,
      firstEventSeq: index,
      text: 'x'.repeat(HISTORY_SESSION_RECALL_MAX_TEXT_CHARS),
    })),
  }
  assert.ok(Buffer.byteLength(JSON.stringify(tooBig), 'utf8') > HISTORY_SESSION_RECALL_MAX_BYTES)
  assert.throws(() => parseHistorySessionRecallResponse(tooBig), /exceeds/u)
  assert.throws(() => parseHistorySessionRecallResponse({ kind: 'stale', reason: 'cursor-stale' }), /unknown kind/u)
})

test('blank-directory recall round-trips exact scope and source identity under the shared bounds', () => {
  const request = { sessionId: 'blank-target', cwd: '/repo/d' }
  assert.deepEqual(parseHistoryBlankDirectoryRecallRequest(request), request)
  assert.throws(() => parseHistoryBlankDirectoryRecallRequest({ ...request, cwd: 'relative/path' }), /absolute/u)
  assert.throws(() => parseHistoryBlankDirectoryRecallRequest({ ...request, cwd: '/repo/\0d' }), /NUL/u)
  assert.throws(() => parseHistoryBlankDirectoryRecallRequest({ ...request, limit: 1 }), /unexpected field/u)
  assert.throws(() => parseHistoryBlankDirectoryRecallRequest({ ...request, sessionId: '' }), /non-empty/u)

  const item = { sessionId: 'source-session', messageId: 'm1', firstEventSeq: 2, text: 'borrowed prompt' }
  assert.deepEqual(parseHistoryBlankDirectoryRecallItem(item), item)
  assert.throws(() => parseHistoryBlankDirectoryRecallItem({ ...item, rpcId: 'rpc-1' }), /unexpected field/u)
  assert.throws(() => parseHistoryBlankDirectoryRecallItem({ ...item, text: '' }), /non-empty/u)
  assert.throws(() => parseHistoryBlankDirectoryRecallItem({
    ...item, text: 'x'.repeat(HISTORY_SESSION_RECALL_MAX_TEXT_CHARS + 1),
  }), /at most/u)
  assert.throws(() => parseHistoryBlankDirectoryRecallItem({ ...item, firstEventSeq: -1 }), /non-negative/u)

  const answer = { kind: 'ready', sessionId: 'blank-target', cwd: '/repo/d', items: [item] }
  assert.deepEqual(parseHistoryBlankDirectoryRecallResponse(JSON.parse(JSON.stringify(answer))), answer)
  assert.deepEqual(parseHistoryBlankDirectoryRecallResponse({ kind: 'ready', sessionId: 'blank-target', cwd: '/repo/d', items: [] }),
    { kind: 'ready', sessionId: 'blank-target', cwd: '/repo/d', items: [] })
  assert.deepEqual(parseHistoryBlankDirectoryRecallResponse({ kind: 'not-eligible' }), { kind: 'not-eligible' })
  assert.deepEqual(parseHistoryBlankDirectoryRecallResponse({ kind: 'loading' }), { kind: 'loading' })
  assert.deepEqual(parseHistoryBlankDirectoryRecallResponse({ kind: 'incomplete', reason: 'reconciling' }),
    { kind: 'incomplete', reason: 'reconciling' })
  assert.deepEqual(parseHistoryBlankDirectoryRecallResponse({ kind: 'unavailable', reason: 'service-missing' }),
    { kind: 'unavailable', reason: 'service-missing' })
  assert.throws(() => parseHistoryBlankDirectoryRecallResponse({ kind: 'ready', sessionId: 'blank-target', cwd: 'relative', items: [] }), /absolute/u)
  assert.throws(() => parseHistoryBlankDirectoryRecallResponse({ kind: 'not-eligible', items: [] }), /unexpected field/u)
  assert.throws(() => parseHistoryBlankDirectoryRecallResponse({ kind: 'incomplete', reason: 'foreign' }), /unknown incomplete reason/u)
  assert.throws(() => parseHistoryBlankDirectoryRecallResponse({ kind: 'unavailable', reason: 'foreign' }), /unknown unavailable reason/u)
  assert.throws(() => parseHistoryBlankDirectoryRecallResponse({
    kind: 'ready', sessionId: 'blank-target', cwd: '/repo/d',
    items: Array.from({ length: HISTORY_SESSION_RECALL_LIMIT + 1 }, (_value, index) => ({
      sessionId: `source-${String(index)}`, messageId: `m${String(index)}`, firstEventSeq: index, text: 'x',
    })),
  }), /at most 100/u)
  const tooBig = {
    kind: 'ready', sessionId: 'blank-target', cwd: '/repo/d',
    items: Array.from({ length: 10 }, (_value, index) => ({
      sessionId: `source-${String(index)}`, messageId: `m${String(index)}`, firstEventSeq: index,
      text: 'x'.repeat(HISTORY_SESSION_RECALL_MAX_TEXT_CHARS),
    })),
  }
  assert.ok(Buffer.byteLength(JSON.stringify(tooBig), 'utf8') > HISTORY_SESSION_RECALL_MAX_BYTES)
  assert.throws(() => parseHistoryBlankDirectoryRecallResponse(tooBig), /exceeds/u)
})

test('the preview is a bounded code-point-safe prefix', () => {
  assert.equal(historySearchPreview('short'), 'short')
  const exact = 'a'.repeat(HISTORY_SEARCH_PREVIEW_MAX_CHARS)
  assert.equal(historySearchPreview(exact), exact)
  const longer = 'a'.repeat(HISTORY_SEARCH_PREVIEW_MAX_CHARS) + 'tail'
  assert.equal(historySearchPreview(longer), exact)

  // A surrogate pair straddling the boundary is dropped whole, never split.
  const emojiBoundary = 'a'.repeat(HISTORY_SEARCH_PREVIEW_MAX_CHARS - 1) + '😀'
  const preview = historySearchPreview(emojiBoundary)
  assert.equal(preview.length, HISTORY_SEARCH_PREVIEW_MAX_CHARS - 1)
  assert.equal(preview, 'a'.repeat(HISTORY_SEARCH_PREVIEW_MAX_CHARS - 1))
})

test('readText chunks never split a surrogate pair and end with a null offset', () => {
  const text = 'ab😀cd'
  const first = historyReadTextChunk(text, 0, 2)
  assert.equal(first.chunk, 'ab')
  assert.equal(first.nextOffset, 2)
  const second = historyReadTextChunk(text, 2, 1)
  assert.equal(second.chunk, '😀')
  assert.equal(second.nextOffset, 4)
  const final = historyReadTextChunk(text, 4, 2)
  assert.equal(final.chunk, 'cd')
  assert.equal(final.nextOffset, null)
  // A hostile offset inside the pair is advanced instead of emitting a lone
  // low surrogate.
  const splitOffset = historyReadTextChunk(text, 3, 2)
  assert.equal(splitOffset.chunk, 'cd')
  assert.equal(splitOffset.nextOffset, null)
  assert.throws(() => historyReadTextChunk(text, text.length + 1, 1), /exceeds/u)
  const empty = historyReadTextChunk('', 0, 1)
  assert.deepEqual(empty, { chunk: '', nextOffset: null })
})
test('oversized response cursor and chunk frames fail the strict codec', () => {
  const item = {
    sessionId: 's1',
    messageId: 'm1',
    firstEventSeq: 2,
    acceptedAt: 1000,
    effectiveCwd: '/repo/a',
    preview: 'hello',
    contentLength: 5,
    contentSha256: 'a'.repeat(64),
    hasNonText: false,
  }
  assert.throws(() => parseHistorySearchResponse({
    kind: 'ready',
    generation: 'g1',
    items: [item],
    nextCursor: 'x'.repeat(HISTORY_SEARCH_CURSOR_MAX_BYTES + 1),
  }), /nextCursor exceeds/u)
  // A chunk may exceed the requested limit by exactly ONE UTF-16 unit, and
  // only when that extra unit completes a surrogate pair at the boundary.
  assert.deepEqual(parseHistoryReadTextResponse({
    kind: 'ready', chunk: 'a'.repeat(HISTORY_SEARCH_READ_TEXT_LIMIT_MAX), nextOffset: 1, contentLength: 2,
  }).kind, 'ready')
  assert.deepEqual(parseHistoryReadTextResponse({
    kind: 'ready',
    chunk: `${'a'.repeat(HISTORY_SEARCH_READ_TEXT_LIMIT_MAX - 1)}😀`,
    nextOffset: 1,
    contentLength: 2,
  }).kind, 'ready')
  assert.throws(() => parseHistoryReadTextResponse({
    kind: 'ready', chunk: 'a'.repeat(HISTORY_SEARCH_READ_TEXT_LIMIT_MAX + 1), nextOffset: 1, contentLength: 2,
  }), /complete surrogate pair/u)
  assert.throws(() => parseHistoryReadTextResponse({
    kind: 'ready', chunk: 'a'.repeat(HISTORY_SEARCH_READ_TEXT_LIMIT_MAX + 2), nextOffset: 1, contentLength: 2,
  }), /chunk exceeds/u)
})
