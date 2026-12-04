/**
 * Adapter contract tests for the Direct session reader
 * (runtime/direct/session-direct.ts, migration M1.3). The port is the
 * semantic boundary: the consumer depends on SessionReader and the Direct
 * adapter owns Host service access.
 *
 * Projection tests pin the master-safe ladder: live snapshots, zero-I/O
 * header-only cache hints for cold rows, and unknown fields on cold cache
 * misses. A picker must never activate a historical Session just to fill
 * labels.
 * @module @xmoon76/dsh-pi-tui/session-reader-port.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { SessionId } from '@deepseek-ai/dsh-session'
import { DirectSessionReader, type DurableModelSelectionReader, type HostContextLike, type SessionQueryLike } from '../../src/runtime/direct/session-direct.ts'
import { DirectModelSelectionOwner } from '../../src/runtime/direct/model-selection-direct.ts'

function header(id: string, createdAt: number, extra: Partial<{
  cwd: string
  agentPreset: string
  parentSession: string
  origin: 'subagent'
  isSeeded: boolean
}> = {}) {
  // A current Session Format V4 header. `isSeeded` is lifecycle identity the
  // alpha.2 projection cache matches by itself — the listing read carries no
  // inherited cut.
  const { parentSession, ...rest } = extra
  return {
    id: SessionId(id),
    createdAt,
    version: 4 as const,
    isSeeded: false,
    cwd: '/workspace',
    ...rest,
    ...(parentSession === undefined ? {} : { parentSession: SessionId(parentSession) }),
  }
}

function query(
  records: Array<{
    header: ReturnType<typeof header>
    live: boolean
    formatStatus?: 'current' | 'migration-required'
  }>,
  searchSessions?: NonNullable<SessionQueryLike['searchSessions']>,
): SessionQueryLike {
  return {
    listSessions: async () => records,
    ...(searchSessions === undefined ? {} : { searchSessions }),
    // The explicit observation seam is intentionally absent from picker
    // fixtures. It remains optional for the child viewer's resume path.
  }
}

/** One provider search hit (structural subset of the official shape). */
function hit(id: string, extra: Partial<{ type: string; surface: string; snippet: string; sessionId: string }> = {}) {
  return {
    header: { id: SessionId(id) },
    bestMatch: {
      sessionId: SessionId(id),
      type: 'user/message',
      surface: 'current',
      snippet: `needle in ${id}`,
      ...extra,
    },
  }
}

function host(services: Record<string, unknown>): HostContextLike {
  return { get: (name) => services[name] }
}

/** The reader's Direct-only durable model-selection read is REQUIRED by the
 *  constructor. The listing/projection/search/blank tests below never exercise
 *  the compat path, so they declare an explicit empty fact (both official wire
 *  slots `null`) instead of a silently missing dependency. */
const NO_DURABLE_MODEL_SELECTION: DurableModelSelectionReader = {
  durableProjectionForSession: () => ({ lastUsed: null, next: null }),
}

function row(id: string, createdAt: number, live = false) {
  return { id, updatedAt: createdAt, createdAt, live }
}

test('list prefers the semantic query engine and sorts newest-first', async () => {
  const liveHeader = header('session-new', 300)
  const liveSession = { header: liveHeader }
  const reader = new DirectSessionReader(host({
    sessionQuery: query([
      { header: header('session-old', 100), live: false },
      { header: liveHeader, live: false },
    ]),
  }), {
    sessionOf: id => String(id) === 'session-new' ? liveSession : undefined,
    agentOf: () => undefined,
  }, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list('session-new')
  assert.ok(rows !== undefined)
  assert.deepEqual(rows.map(r => r.id), ['session-new', 'session-old'])
  assert.deepEqual(rows.map(r => r.updatedAt), [300, 100])
  assert.deepEqual(rows.map(r => r.createdAt), [300, 100])
  assert.equal(rows[0].live, true)
})

test('list carries the live turn-boundary blank bit and keeps cold rows unknown', async () => {
  const blankHeader = header('live-blank', 300)
  const startedHeader = header('live-started', 200)
  const blankSession = { id: 'live-blank' }
  const startedSession = { id: 'live-started' }
  const reader = new DirectSessionReader(host({
    sessionQuery: query([
      { header: blankHeader, live: true },
      { header: startedHeader, live: true },
      { header: header('cold-session', 100), live: false },
    ]),
    sessionProjections: {
      cachedSnapshot: (session: { id: string }) => ({
        values: { sessionListMetadata: { blank: session.id === 'live-blank', lastPromptAt: 300 } },
      }),
    },
  }), {
    sessionOf: (id) => String(id) === 'live-blank' ? blankSession : String(id) === 'live-started' ? startedSession : undefined,
    agentOf: (id) => String(id) === 'live-blank' ? { session: blankSession } : String(id) === 'live-started' ? { session: startedSession } : undefined,
  }, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  assert.ok(rows !== undefined)
  const byId = new Map(rows.map(entry => [entry.id, entry]))
  assert.equal(byId.get('live-blank')?.blank, true, 'a live blank Session carries the official true bit')
  assert.equal(byId.get('live-started')?.blank, false, 'a live started Session carries the proven false bit')
  assert.equal(byId.get('cold-session')?.blank, undefined, 'a cold row remains unknown, not guessed false')
})

test('list passes the official session-query formatStatus through and never invents one', async () => {
  const reader = new DirectSessionReader(host({
    sessionQuery: query([
      { header: header('session-current', 300), live: false, formatStatus: 'current' },
      { header: header('session-migrating', 200), live: false, formatStatus: 'migration-required' },
      // The official read reported no format state for this row: the adapter
      // must not guess one from the header version or a missing cwd.
      { header: header('session-absent', 100), live: false },
    ]),
  }), {
    sessionOf: () => undefined,
    agentOf: () => undefined,
  }, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  assert.ok(rows !== undefined)
  assert.deepEqual(rows.map(r => r.formatStatus), ['current', 'migration-required', undefined])
  assert.equal(Object.hasOwn(rows[2], 'formatStatus'), false,
    'an absent official fact must not become a client-side value')
})

test('list matches master visibility: cold cwd-less rows are omitted but live rows remain visible', async () => {
  const cacheReads: string[] = []
  const liveHeader = header('live-no-cwd', 300, { cwd: undefined })
  const liveSession = { header: liveHeader }
  const reader = new DirectSessionReader(host({
    sessionQuery: query([
      { header: header('cold-hidden', 400, { cwd: undefined }), live: false },
      { header: liveHeader, live: false },
      { header: header('cold-visible', 200, { cwd: '/workspace' }), live: false },
    ]),
    sessionProjectionCache: {
      cachedSnapshot: (meta: { id: string }) => {
        cacheReads.push(meta.id)
        return undefined
      },
    },
  }), {
    sessionOf: id => String(id) === 'live-no-cwd' ? liveSession : undefined,
    agentOf: () => undefined,
  }, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  assert.deepEqual(rows?.map(row => row.id), ['live-no-cwd', 'cold-visible'])
  const projections = await reader.projectionBatch([
    ...rows!,
    row('cold-hidden', 400),
  ])
  assert.equal(projections.has('cold-hidden'), false)
  assert.equal(cacheReads.includes('cold-hidden'), false)
})

test('list uses sessionListMetadata activity through the header-only cache face', async () => {
  const old = header('session-old', 100)
  const newer = header('session-new', 300)
  const calls: Array<{ meta: unknown; keys: unknown; arity: number }> = []
  const reader = new DirectSessionReader(host({
    sessionQuery: query([
      { header: old, live: false },
      { header: newer, live: false },
    ]),
    sessionProjectionCache: {
      cachedSnapshot: function (meta: unknown, keys?: readonly string[]) {
        calls.push({ meta, keys, arity: arguments.length })
        return meta === old
          ? { values: { sessionListMetadata: { blank: false, lastPromptAt: 900 } } }
          : undefined
      },
    },
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  assert.ok(rows !== undefined)
  assert.deepEqual(rows.map(r => r.id), ['session-old', 'session-new'])
  assert.deepEqual(rows.map(r => r.updatedAt), [900, 300])
  assert.deepEqual(rows.map(r => r.createdAt), [100, 300])
  assert.deepEqual(calls.map(call => call.keys), [['sessionListMetadata'], ['sessionListMetadata']])
  assert.ok(calls.every(call => call.arity === 2), 'the cold activity read passes no inherited-cut argument')
  assert.ok(calls.every(call => call.meta === old || call.meta === newer), 'each read uses the exact listed header')
})

test('list falls back to createdAt when activity projection is unavailable', async () => {
  const reader = new DirectSessionReader(host({
    sessionQuery: query([
      { header: header('session-old', 100), live: false },
      { header: header('session-new', 300), live: false },
    ]),
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  assert.ok(rows !== undefined)
  assert.deepEqual(rows.map(r => r.id), ['session-new', 'session-old'])
})

test('list uses a lifecycle-matched seeded cold cache row for activity', async () => {
  const seeded = header('session-seeded', 100, { isSeeded: true })
  let cacheReads = 0
  const reader = new DirectSessionReader(host({
    sessionQuery: query([{ header: seeded, live: false }]),
    sessionProjectionCache: {
      cachedSnapshot: (meta: { id: string }) => {
        cacheReads += 1
        assert.equal(meta.id, 'session-seeded')
        return { values: { sessionListMetadata: { blank: false, lastPromptAt: 900 } } }
      },
    },
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  assert.deepEqual(rows?.map(r => r.id), ['session-seeded'])
  assert.deepEqual(rows?.map(r => r.updatedAt), [900])
  assert.equal(cacheReads, 1, 'a seeded cold header must reach the cache; the cache owns lifecycle matching')
})

test('list without the session-query engine is explicitly unavailable', async () => {
  const reader = new DirectSessionReader(host({}), undefined, NO_DURABLE_MODEL_SELECTION)
  assert.equal(await reader.list('session-b'), undefined)
})

test('projectionBatch uses live projection and composed preset without cold reads', async () => {
  const liveHeader = header('session-live', 400)
  const session = { header: liveHeader }
  const liveAgent = { session, ctx: {} }
  const reader = new DirectSessionReader(host({
    sessionQuery: query([{ header: liveHeader, live: true }]),
    sessionProjections: {
      cachedSnapshot: (target: unknown) => target === session
        // The materialized preset cell deliberately CONFLICTS with the
        // composition: composedPreset() must win for a live row (T9 order).
        ? { values: { title: 'live title', agentPreset: 'cordis' } }
        : undefined,
    },
    agentPresets: {
      composedPreset: () => 'minimal',
      list: async () => [{ id: 'minimal' }],
      resolve: async (id?: string) => ({ id: id ?? 'minimal' }),
    },
  }), {
    sessionOf: id => String(id) === 'session-live' ? session : undefined,
    agentOf: id => String(id) === 'session-live' ? liveAgent : undefined,
  }, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  assert.equal((await reader.projectionBatch(rows!)).get('session-live')?.title, 'live title')
  assert.equal((await reader.projectionBatch(rows!)).get('session-live')?.preset, 'minimal')
})

test('live preset falls back to the materialized agentPreset cell only when composition is absent', async () => {
  const liveHeader = header('session-live-fallback', 400)
  const session = { header: liveHeader }
  const liveAgent = { session, ctx: {} }
  const reader = new DirectSessionReader(host({
    sessionQuery: query([{ header: liveHeader, live: true }]),
    sessionProjections: {
      cachedSnapshot: (target: unknown) => target === session
        ? { values: { title: 'live title', agentPreset: 'cordis' } }
        : undefined,
    },
    agentPresets: { composedPreset: () => undefined },
  }), {
    sessionOf: id => String(id) === 'session-live-fallback' ? session : undefined,
    agentOf: id => String(id) === 'session-live-fallback' ? liveAgent : undefined,
  }, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  assert.deepEqual((await reader.projectionBatch(rows!)).get('session-live-fallback'), { title: 'live title', preset: 'cordis', titleKnown: true })
})

test('live projection uses cached cells and never falls back to cold metadata', async () => {
  const liveHeader = header('session-live-miss', 400)
  const session = { header: liveHeader }
  const liveAgent = { session, ctx: {} }
  let materializingSnapshots = 0
  let materializingStateReads = 0
  let coldCacheReads = 0
  const reader = new DirectSessionReader(host({
    sessionQuery: query([{ header: liveHeader, live: true }]),
    sessionProjections: {
      snapshot: () => {
        materializingSnapshots += 1
        throw new Error('live listing must not materialize projections')
      },
      stateOf: () => {
        materializingStateReads += 1
        throw new Error('live listing must not fold projection state')
      },
      cachedSnapshot: () => undefined,
    },
    sessionProjectionCache: {
      cachedSnapshot: () => {
        coldCacheReads += 1
        throw new Error('live rows must not read cold cache')
      },
    },
    agentPresets: {
      composedPreset: () => undefined,
      list: async () => [{ id: 'minimal' }],
      resolve: async (id?: string) => ({ id: id ?? 'minimal' }),
    },
  }), {
    sessionOf: id => String(id) === 'session-live-miss' ? session : undefined,
    agentOf: id => String(id) === 'session-live-miss' ? liveAgent : undefined,
  }, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  assert.deepEqual(await reader.projectionBatch(rows!), new Map())
  assert.equal(materializingSnapshots, 0)
  assert.equal(materializingStateReads, 0, 'stateOf() is also a materializing read (plan §2.2)')
  assert.equal(coldCacheReads, 0)
})

test('a live row stays cache-free when its Agent mapping races teardown', async () => {
  const liveHeader = header('session-live-race', 500)
  const session = { header: liveHeader }
  let coldCacheReads = 0
  let rosterReads = 0
  const reader = new DirectSessionReader(host({
    sessionQuery: query([{ header: liveHeader, live: true }]),
    sessionProjectionCache: {
      cachedSnapshot: () => {
        coldCacheReads += 1
        throw new Error('live row must not use the cold cache')
      },
    },
    agentPresets: {
      list: async () => {
        rosterReads += 1
        throw new Error('live row must not read the cold roster')
      },
    },
  }), {
    sessionOf: id => String(id) === 'session-live-race' ? session : undefined,
    agentOf: () => undefined,
  }, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  assert.deepEqual(rows?.map(row => row.id), ['session-live-race'])
  assert.deepEqual(await reader.projectionBatch(rows!), new Map())
  assert.equal(coldCacheReads, 0)
  assert.equal(rosterReads, 0)
})

test('list captures the attached Session header and live activity after query listing', async () => {
  const queryHeader = header('session-live-header', 100, { cwd: '/query' })
  const liveHeader = header('session-live-header', 900, { cwd: '/attached' })
  const liveSession = { header: liveHeader }
  const reader = new DirectSessionReader(host({
    sessionQuery: query([{ header: queryHeader, live: false }]),
    sessionProjections: {
      cachedSnapshot: (target: unknown, keys?: readonly string[]) => {
        assert.equal(target, liveSession)
        assert.deepEqual(keys, ['sessionListMetadata'])
        return { values: { sessionListMetadata: { blank: false, lastPromptAt: 1_200 } } }
      },
    },
  }), {
    sessionOf: id => String(id) === 'session-live-header' ? liveSession : undefined,
    agentOf: () => undefined,
  }, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  assert.deepEqual(rows, [{ id: 'session-live-header', updatedAt: 1_200, createdAt: 900, cwd: '/attached', parentSession: undefined, origin: undefined, blank: false, live: true }])
})

test('projectionBatch classifies live rows from the attached Session without cold fallback', async () => {
  const liveHeader = header('session-toctou', 500)
  const session = { header: liveHeader }
  const agent = { session, ctx: {} }
  let attached = true
  let coldReads = 0
  const reader = new DirectSessionReader(host({
    sessionQuery: query([{ header: liveHeader, live: false }]),
    sessionProjections: {
      cachedSnapshot: (target: unknown) => target === session ? { values: { title: 'attached title' } } : undefined,
    },
    sessionProjectionCache: {
      cachedSnapshot: () => {
        coldReads += 1
        throw new Error('a previously live row must not fall through to cold cache')
      },
    },
    agentPresets: { composedPreset: () => 'attached' },
  }), {
    sessionOf: id => attached && String(id) === 'session-toctou' ? session : undefined,
    agentOf: id => attached && String(id) === 'session-toctou' ? agent : undefined,
  }, NO_DURABLE_MODEL_SELECTION)
  const liveNow = await reader.projectionBatch([{ id: 'session-toctou', updatedAt: 500, createdAt: 500, live: false }])
  assert.deepEqual(liveNow.get('session-toctou'), { title: 'attached title', preset: 'attached', titleKnown: true })
  attached = false
  const staleRows = await reader.projectionBatch([{ id: 'session-toctou', updatedAt: 500, createdAt: 500, live: true }])
  assert.deepEqual(staleRows, new Map())
  assert.equal(coldReads, 0)
})

test('projectionBatch treats a row that became live after listing as live', async () => {
  const headerValue = header('session-late-live', 600)
  const session = { header: headerValue }
  const agent = { session, ctx: {} }
  let attached = false
  let coldReads = 0
  const reader = new DirectSessionReader(host({
    sessionQuery: query([{ header: headerValue, live: false }]),
    sessionProjections: { cachedSnapshot: () => ({ values: { title: 'late live title' } }) },
    sessionProjectionCache: { cachedSnapshot: () => { coldReads += 1; return { values: { title: 'wrong cold title' } } } },
    agentPresets: { composedPreset: () => 'late-live' },
  }), {
    sessionOf: id => attached && String(id) === 'session-late-live' ? session : undefined,
    agentOf: id => attached && String(id) === 'session-late-live' ? agent : undefined,
  }, NO_DURABLE_MODEL_SELECTION)
  attached = true
  const projections = await reader.projectionBatch([{ id: 'session-late-live', updatedAt: 600, createdAt: 600, live: false }])
  assert.equal(projections.get('session-late-live')?.title, 'late live title')
  assert.equal(coldReads, 0)
})

test('projectionBatch reads a fully cached row through the header-only face', async () => {
  const persisted = header('session-cached', 100)
  const calls: Array<{ meta: unknown; keys: unknown; arity: number }> = []
  const reader = new DirectSessionReader(host({
    sessionQuery: query([{ header: persisted, live: false }]),
    sessionProjectionCache: {
      cachedSnapshot: function (meta: unknown, keys?: readonly string[]) {
        calls.push({ meta, keys, arity: arguments.length })
        return keys?.includes('title')
          ? { values: { title: 'cached title', agentPreset: 'ptc' } }
          : undefined
      },
    },
    agentPresets: {
      list: async () => [{ id: 'ptc' }],
      resolve: async (id?: string) => ({ id: id ?? 'ptc' }),
    },
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  const projections = await reader.projectionBatch(rows!)
  assert.deepEqual(calls.map(call => call.keys), [['sessionListMetadata'], ['title', 'agentPreset']])
  assert.ok(calls.every(call => call.arity === 2), 'no listing read may carry an inherited-cut argument')
  assert.ok(calls.every(call => call.meta === persisted), 'every cache read uses the exact listed header')
  assert.deepEqual(projections.get('session-cached'), { title: 'cached title', preset: 'ptc', titleKnown: true })
})

test('projectionBatch uses the predecessor title hint without a cold observation', async () => {
  const persisted = header('session-predecessor', 100)
  let observed = 0
  const hintCalls: Array<{ meta: unknown; arity: number }> = []
  const reader = new DirectSessionReader(host({
    sessionQuery: {
      ...query([{ header: persisted, live: false }]),
      observeSession: async () => {
        observed += 1
        throw new Error('picker projection must not observe')
      },
    },
    sessionProjectionCache: {
      cachedSnapshot: () => undefined,
      cachedPredecessorTitle: function (meta: unknown) {
        hintCalls.push({ meta, arity: arguments.length })
        return { values: { title: 'predecessor title' } }
      },
    },
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  const projections = await reader.projectionBatch(rows!)
  assert.equal(projections.get('session-predecessor')?.title, 'predecessor title')
  assert.equal(projections.get('session-predecessor')?.titleKnown, undefined,
    'a predecessor title is a display hint, not edit admission proof')
  assert.equal(observed, 0)
  assert.deepEqual(hintCalls, [{ meta: persisted, arity: 1 }], 'the hint is a header-only read: the exact header, no cut')
})

test('projectionBatch keeps partial cache values and leaves misses unknown', async () => {
  const partial = header('session-partial', 200)
  const miss = header('session-miss', 100)
  let observed = 0
  const hintReads: string[] = []
  const reader = new DirectSessionReader(host({
    sessionQuery: {
      ...query([{ header: partial, live: false }, { header: miss, live: false }]),
      observeSession: async () => {
        observed += 1
        throw new Error('cache miss must not activate a Session')
      },
    },
    sessionProjectionCache: {
      cachedSnapshot: (meta: { id: string }) => meta.id === 'session-partial'
        ? { values: { title: 'partial title', agentPreset: null } }
        : undefined,
      cachedPredecessorTitle: (meta: { id: string }) => {
        hintReads.push(meta.id)
        return undefined
      },
    },
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  const projections = await reader.projectionBatch(rows!)
  assert.deepEqual(projections.get('session-partial'), { title: 'partial title', titleKnown: true })
  assert.equal(projections.has('session-miss'), false)
  assert.equal(observed, 0)
  // A partial current block must not consult the predecessor hint to fill
  // missing current keys; only a total miss falls back to it.
  assert.deepEqual(hintReads, ['session-miss'])
})

test('projectionBatch surfaces a lifecycle-matched seeded cache row', async () => {
  const seeded = header('session-seeded', 100, { isSeeded: true })
  let cacheReads = 0
  let observed = 0
  const reader = new DirectSessionReader(host({
    sessionQuery: {
      ...query([{ header: seeded, live: false }]),
      observeSession: async () => {
        observed += 1
        throw new Error('a seeded cache hit must not activate the Session')
      },
    },
    sessionProjectionCache: {
      cachedSnapshot: (meta: { id: string }) => {
        cacheReads += 1
        assert.equal(meta.id, 'session-seeded')
        return { values: { title: 'seeded title', agentPreset: 'ptc' } }
      },
    },
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  const projections = await reader.projectionBatch(rows!)
  assert.deepEqual(projections.get('session-seeded'), { title: 'seeded title', preset: 'ptc', titleKnown: true })
  assert.equal(cacheReads, 2, 'the activity pass and the batch pass both read the cache')
  assert.equal(observed, 0)
})

test('projectionBatch preserves a native cached code projection', async () => {
  const persisted = header('session-code', 100)
  const reader = new DirectSessionReader(host({
    sessionQuery: query([{ header: persisted, live: false }]),
    sessionProjectionCache: {
      cachedSnapshot: () => ({ values: { title: 'kept title', agentPreset: 'code' } }),
    },
    agentPresets: {
      list: async () => [{ id: 'ptc' }],
      resolve: async (id?: string) => ({ id: id ?? 'ptc' }),
    },
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  assert.deepEqual((await reader.projectionBatch(rows!)).get('session-code'), { title: 'kept title', preset: 'code', titleKnown: true })
})

test('projectionBatch keeps cached preset values without a roster resolver', async () => {
  const healthy = header('session-healthy', 110)
  const nativeCode = header('session-native-code', 100)
  const reader = new DirectSessionReader(host({
    sessionQuery: query([{ header: healthy, live: false }, { header: nativeCode, live: false }]),
    sessionProjectionCache: {
      cachedSnapshot: (meta: { id: string }) => meta.id === 'session-healthy'
        ? { values: { title: 'healthy title', agentPreset: 'ptc' } }
        : { values: { title: 'kept title', agentPreset: 'code' } },
    },
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  const projections = await reader.projectionBatch(rows!)
  assert.deepEqual(projections.get('session-healthy'), { title: 'healthy title', preset: 'ptc', titleKnown: true })
  assert.deepEqual(projections.get('session-native-code'), { title: 'kept title', preset: 'code', titleKnown: true })
})

test('projectionBatch rejects an already-aborted signal before reading', async () => {
  const controller = new AbortController()
  controller.abort()
  const reader = new DirectSessionReader(host({
    sessionQuery: query([{ header: header('session-a', 100), live: false }]),
    sessionProjectionCache: { cachedSnapshot: () => { throw new Error('must not read') } },
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  await assert.rejects(reader.projectionBatch([row('session-a', 100)], controller.signal), /abort/i)
})

test('search calls searchSessions with the official filters and returns the page', async () => {
  const records = [
    { header: header('session-live', 300), live: true },
    { header: header('session-hit', 200, { cwd: '/workspace' }), live: false },
  ]
  const controller = new AbortController()
  const calls: Array<{ query: string; eventFilters: unknown; limit: number; signal?: AbortSignal }> = []
  const reader = new DirectSessionReader(host({
    sessionQuery: query(records, async (request, exec) => {
      calls.push({ query: request.query, eventFilters: request.eventFilters, limit: request.limit, signal: exec?.signal })
      return { items: [hit('session-hit')] }
    }),
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  const page = await reader.search('needle', controller.signal)
  assert.deepEqual(page, { items: [{ sessionId: 'session-hit', snippet: 'needle in session-hit' }], hasMore: false })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.query, 'needle')
  assert.deepEqual(calls[0]!.eventFilters, [
    { kind: 'type', values: ['user/message', 'assistant/message'] },
    { kind: 'surface', values: ['current'] },
  ])
  assert.equal(calls[0]!.limit, 20)
  assert.equal(calls[0]!.signal, controller.signal, 'the caller signal must reach the provider')
})

test('search excludes cold cwd-less sessions from the visible corpus', async () => {
  const reader = new DirectSessionReader(host({
    sessionQuery: query([
      { header: header('hidden-match', 300, { cwd: undefined }), live: false },
      { header: header('visible-match', 200, { cwd: '/workspace' }), live: false },
    ], async () => ({ items: [hit('hidden-match'), hit('visible-match')] })),
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  const page = await reader.search('needle')
  assert.deepEqual(page, { items: [{ sessionId: 'visible-match', snippet: 'needle in visible-match' }], hasMore: false })
})

test('search finds a match beyond the old newest-100 cutoff', async () => {
  // The regression guard for the retired private rule: the ONLY match is
  // the oldest session (position 101+ by createdAt). The official
  // searchSessions provider finds it — the TUI must not re-impose a
  // newest-100 window over the provider result.
  const older = Array.from({ length: 101 }, (_, index) => ({
    header: header(`older-${index}`, 10_000 - index, { cwd: '/workspace' }),
    live: false,
  }))
  const oldest = { header: header('oldest-match', 1, { cwd: '/workspace' }), live: false }
  const reader = new DirectSessionReader(host({
    sessionQuery: query([...older, oldest], async () => ({ items: [hit('oldest-match')] })),
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  const page = await reader.search('needle')
  assert.deepEqual(page, { items: [{ sessionId: 'oldest-match', snippet: 'needle in oldest-match' }], hasMore: false })
})

test('search without the searchSessions capability is explicitly unavailable', async () => {
  const reader = new DirectSessionReader(host({ sessionQuery: query([{ header: header('session-hit', 200), live: false }]) }), undefined, NO_DURABLE_MODEL_SELECTION)
  assert.equal(await reader.search('needle'), undefined)
})

test('search without the session-query engine is explicitly unavailable', async () => {
  const reader = new DirectSessionReader(host({}), undefined, NO_DURABLE_MODEL_SELECTION)
  assert.equal(await reader.search('needle'), undefined)
})

test('search validates the query before capability detection', async () => {
  // Plan §6.3 / master parity: query validation comes FIRST — an invalid
  // query is a caller error and rejects even when the capability is
  // missing (it must not degrade to the unavailable `undefined`).
  const reader = new DirectSessionReader(host({}), undefined, NO_DURABLE_MODEL_SELECTION)
  await assert.rejects(reader.search('   '), /must not be empty/)
  await assert.rejects(reader.search('x'.repeat(501)), /at most 500/)
  await assert.rejects(reader.search('a\0b'), /must not contain NUL/)
})

test('search calls searchSessions as a method of the query service (receiver preserved)', async () => {
  // The real engine's `searchSessions` is a class method that reads `this`
  // (search enablement, serialized execution, generation state). The
  // adapter must never extract it as a bare function.
  const records = [{ header: header('session-hit', 200, { cwd: '/workspace' }), live: false }]
  const service = {
    marker: 'receiver-ok',
    listSessions: async () => records,
    searchSessions: async function (this: unknown, request: { query: string }) {
      if ((this as { marker?: string }).marker !== 'receiver-ok') {
        throw new Error('searchSessions lost its receiver')
      }
      return { items: [hit('session-hit')] }
    },
  }
  const reader = new DirectSessionReader(host({ sessionQuery: service }), undefined, NO_DURABLE_MODEL_SELECTION)
  const page = await reader.search('needle')
  assert.deepEqual(page, { items: [{ sessionId: 'session-hit', snippet: 'needle in session-hit' }], hasMore: false })
})

test('search maps a list-side provider abort to a cancellation', async () => {
  // The listing runs inside the same error mapping as the search provider:
  // a `SESSION_QUERY_ABORTED` from `listSessions` must surface as an
  // abort-shaped rejection, never as a raw provider error.
  const reader = new DirectSessionReader(host({
    sessionQuery: {
      listSessions: async () => {
        throw Object.assign(new Error('list aborted'), { code: 'SESSION_QUERY_ABORTED' })
      },
      searchSessions: async () => { throw new Error('search provider must not be reached') },
    },
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  await assert.rejects(reader.search('needle'), error => {
    assert.equal((error as Error).name, 'AbortError', 'a list-side abort must map to an abort-shaped error')
    return true
  })
})

test('search rejects an aborted signal even when the capability is missing', async () => {
  // Cancellation preflight comes before capability detection: an aborted
  // signal must reject with an abort-shaped error, never degrade to the
  // "capability unavailable" `undefined` (port contract).
  const controller = new AbortController()
  controller.abort()
  const reader = new DirectSessionReader(host({}), undefined, NO_DURABLE_MODEL_SELECTION)
  await assert.rejects(reader.search('needle', controller.signal), /abort/i)
})

test('search returns undefined when semantic search is explicitly disabled', async () => {
  const reader = new DirectSessionReader(host({
    sessionQuery: query([{ header: header('session-hit', 200, { cwd: '/workspace' }), live: false }], async () => {
      throw Object.assign(new Error('search disabled'), { code: 'SESSION_QUERY_SEARCH_DISABLED' })
    }),
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  assert.equal(await reader.search('needle'), undefined)
})

test('search rejects a real provider failure', async () => {
  const refusal = Object.assign(new Error('unknown durable event'), { name: 'SessionFormatUnsupportedError' })
  const reader = new DirectSessionReader(host({
    sessionQuery: query([{ header: header('session-unknown', 100, { cwd: '/workspace' }), live: false }], async () => { throw refusal }),
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  await assert.rejects(reader.search('needle'), error => error === refusal)
})

test('search caps the page at 20 hits and reports hasMore', async () => {
  const headers = Array.from({ length: 30 }, (_, i) => header(`session-${i}`, 1000 - i, { cwd: '/workspace' }))
  const first = headers.slice(0, 20)
  const reader = new DirectSessionReader(host({
    sessionQuery: query(headers.map(item => ({ header: item, live: false })), async (request) => {
      if (request.cursor === undefined) {
        return { items: first.map(item => hit(String(item.id))), nextCursor: 'c1' }
      }
      return { items: headers.slice(20).map(item => hit(String(item.id))) }
    }),
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  const page = await reader.search('needle')
  assert.ok(page !== undefined)
  assert.equal(page.items.length, 20)
  assert.equal(page.hasMore, true)
})

test('search returns an empty page when no cwd-bearing session exists', async () => {
  let providerCalls = 0
  const reader = new DirectSessionReader(host({
    sessionQuery: query([
      { header: header('live-no-cwd', 300, { cwd: undefined }), live: true },
    ], async () => {
      providerCalls += 1
      return { items: [] }
    }),
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  assert.deepEqual(await reader.search('needle'), { items: [], hasMore: false })
  assert.equal(providerCalls, 0, 'an empty visible corpus must not call the provider')
})

test('search honors cancellation through list and provider', async () => {
  const controller = new AbortController()
  controller.abort()
  const reader = new DirectSessionReader(host({
    sessionQuery: query([{ header: header('session-hit', 200, { cwd: '/workspace' }), live: false }], async () => {
      throw new Error('provider must not be reached')
    }),
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  await assert.rejects(reader.search('needle', controller.signal), /abort/i)
})

test('blank reads the Host turn-boundary authority for the live Session', () => {
  const liveHeader = header('session-blank', 400)
  const session = { header: liveHeader }
  const liveAgent = { session, ctx: {} }
  let boundary: unknown = { openTurnStartSeq: null, lastTurn: 0 }
  const reader = new DirectSessionReader(host({
    sessionProjections: {
      stateOf: (target: unknown, key: string) => target === session && key === 'turnBoundary' ? boundary : undefined,
    },
  }), {
    sessionOf: id => String(id) === 'session-blank' ? session : undefined,
    agentOf: id => String(id) === 'session-blank' ? liveAgent : undefined,
  }, NO_DURABLE_MODEL_SELECTION)
  assert.equal(reader.blank('session-blank'), true, 'a turn boundary with no turn is blank')
  boundary = { openTurnStartSeq: null, lastTurn: 2 }
  assert.equal(reader.blank('session-blank'), false, 'a started turn makes the Session non-blank')
  assert.equal(reader.blank('session-missing'), undefined, 'an unknown Session is unknown, never inferred')
})

test('blank is undefined (never a crash) when the projection read throws', () => {
  const liveHeader = header('session-blank-throw', 400)
  const session = { header: liveHeader }
  const liveAgent = { session, ctx: {} }
  const reader = new DirectSessionReader(host({
    sessionProjections: {
      stateOf: () => { throw new Error('projection teardown') },
    },
  }), {
    sessionOf: id => String(id) === 'session-blank-throw' ? session : undefined,
    agentOf: id => String(id) === 'session-blank-throw' ? liveAgent : undefined,
  }, NO_DURABLE_MODEL_SELECTION)
  assert.equal(reader.blank('session-blank-throw'), undefined)
})

/* ── the Direct-only durable model-selection compat read (T3/T4/T5) ──────────
 *
 * The `dsh-base` + TUI profile does not compose the row that registers the
 * official `modelSelection` projection unit, so the registry omits the key and
 * the child subject bar rendered `model ?` although the Session had recorded
 * its route. The reader now answers from the exact Session's own durable facts —
 * and ONLY while that key is absent.
 */

/** A real child Session fixture: its OWN log plus the latest `request/header`
 *  config, exactly what the Direct compat read consumes. */
function childSession(id: string, cwd: string, events: readonly Record<string, unknown>[] = []) {
  const last = events.findLast(entry => entry.type === 'request/header')
  return {
    header: { id: SessionId(id), cwd, createdAt: 1, version: 4, isSeeded: false },
    seq: events.length,
    snapshotEvents: () => events,
    requestHeader: () => (last as { data?: { header?: unknown } } | undefined)?.data?.header,
  }
}

/** The official `sessionProjections.snapshot` face over an explicit wire-value
 *  table: a key the table does not OWN is ABSENT, exactly like a projection unit
 *  that is not registered in the process. */
function projectionsFace(valuesBySession: Record<string, Record<string, unknown>>) {
  return {
    snapshot: (session: { header: { id: string } }, keys?: readonly string[]) => {
      const all = valuesBySession[String(session.header.id)] ?? {}
      if (keys === undefined) return { values: { ...all } }
      const values: Record<string, unknown> = {}
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(all, key)) values[key] = all[key]
      }
      return { values }
    },
  }
}

function requestHeaderEvent(provider: string, model: string, reasoningEffort?: string) {
  return {
    type: 'request/header',
    data: { header: { config: { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) } } },
  }
}

/** The ONE real Direct owner. Selection reads now come from each Agent's own
 *  upstream `AgentModel`; this fixture only needs the durable request-header
 *  reader, so a leftover global default is proven in the assertions instead. */
function modelOwner(_defaultSelection?: { provider: string; model: string }) {
  return new DirectModelSelectionOwner()
}

test('an ABSENT modelSelection key reads THIS child Session’s own request header, other facts intact', () => {
  const child = childSession('child-a', '/child-ws', [requestHeaderEvent('deepseek', 'child-model', 'high')])
  const services = {
    sessionProjections: projectionsFace({
      'child-a': {
        title: 'child title',
        permissions: { currentValue: 'workspace-write' },
        contextPressure: { pressureTokens: 300, contextWindow: 4000 },
        tokenUsage: { uncachedInputTokens: 21, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0 },
        todos: [{ content: 'CHILD-TODO', status: 'pending' }],
      },
    }),
  }
  const resolvers = {
    sessionOf: (id: string) => String(id) === 'child-a' ? child : undefined,
    agentOf: () => undefined,
  }
  const reader = new DirectSessionReader(host(services), resolvers, modelOwner({ provider: 'parent', model: 'parent-model' }))
  const status = reader.sessionStatus('child-a')
  assert.ok(status, 'the attached child Session must answer')
  assert.deepEqual(status.model, { provider: 'deepseek', model: 'child-model', reasoningEffort: 'high' },
    'the compat read must surface the child Session’s own used route')
  assert.equal(status.title, 'child title', 'the other official projection facts stay intact')
  assert.equal(status.cwd, '/child-ws')
  assert.equal(status.permission, 'workspace-write')
  assert.deepEqual(status.todos, [{ content: 'CHILD-TODO', status: 'pending' }])
  assert.deepEqual(status.usage, { uncachedInputTokens: 21, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0 })
  assert.notEqual(status.model?.provider, 'parent', 'the parent/default model must never ride the child')

  // CONTROL: the exact same Session through a reader with the empty compat read
  // reports the DEFECT this fix removes (`model ?`: no model at all).
  const control = new DirectSessionReader(host(services), resolvers, NO_DURABLE_MODEL_SELECTION)
  assert.equal(control.sessionStatus('child-a')?.model, undefined,
    'CONTROL: without the compat read the same attached Session reads no model')
  assert.equal(control.sessionStatus('child-a')?.title, 'child title')
})

test('the compat read consumes the Session’s incremental request-header cache and never scans the log', () => {
  const child = childSession('child-a', '/child-ws', [requestHeaderEvent('deepseek', 'child-model', 'high')])
  // A Session whose LOG ACCESS IS OFF: any full-log read inside the status path
  // would throw and the reader's catch would answer `undefined` for the WHOLE
  // status. The model must still be present — the approved compat scope restores
  // the latest USED route with no log scan (and therefore no new deprecated
  // history-reader call site).
  const logFree = {
    header: child.header,
    requestHeader: child.requestHeader,
    snapshotEvents: (): readonly Record<string, unknown>[] => {
      throw new Error('the Direct model compat read must not scan the Session log')
    },
  }
  const reader = new DirectSessionReader(host({ sessionProjections: projectionsFace({}) }), {
    sessionOf: () => logFree,
    agentOf: () => undefined,
  }, modelOwner({ provider: 'parent', model: 'parent-model' }))
  const status = reader.sessionStatus('child-a')
  assert.ok(status, 'the log-free Session must still answer')
  assert.deepEqual(status.model, { provider: 'deepseek', model: 'child-model', reasoningEffort: 'high' },
    'the route comes from the Session’s own request-header cache, never from a log scan')
  assert.notEqual(status.model?.provider, 'parent', 'and never from the default')
})

test('a PRESENT official modelSelection key always wins, even with both official slots null', () => {
  const child = childSession('child-present', '/child-ws', [requestHeaderEvent('local', 'local-model')])
  const resolvers = {
    sessionOf: (id: string) => String(id) === 'child-present' ? child : undefined,
    agentOf: () => undefined,
  }
  const none = new DirectSessionReader(host({
    sessionProjections: projectionsFace({ 'child-present': { modelSelection: { next: null, lastUsed: null } } }),
  }), resolvers, modelOwner({ provider: 'parent', model: 'parent-model' }))
  assert.equal(none.sessionStatus('child-present')?.model, undefined,
    'the registered unit’s legal `{ next: null, lastUsed: null }` must NOT fall back to the Session log')

  const official = new DirectSessionReader(host({
    sessionProjections: projectionsFace({
      'child-present': { modelSelection: { next: null, lastUsed: { provider: 'official', model: 'official-model' } } },
    }),
  }), resolvers, modelOwner({ provider: 'parent', model: 'parent-model' }))
  assert.deepEqual(official.sessionStatus('child-present')?.model, { provider: 'official', model: 'official-model' },
    'the official projection value is never overridden by the local header')
})

test('no durable child fact reads UNKNOWN (never parent/default); A→B→A follows the Session identity', () => {
  const childA = childSession('child-a', '/a', [requestHeaderEvent('deepseek', 'model-a')])
  const childB = childSession('child-b', '/b', [requestHeaderEvent('deepseek', 'model-b')])
  const bare = childSession('child-bare', '/bare')
  const sessions: Record<string, unknown> = { 'child-a': childA, 'child-b': childB, 'child-bare': bare }
  const reader = new DirectSessionReader(host({ sessionProjections: projectionsFace({}) }), {
    sessionOf: id => sessions[String(id)],
    agentOf: () => undefined,
  }, modelOwner({ provider: 'parent', model: 'parent-model' }))
  assert.equal(reader.sessionStatus('child-bare')?.model, undefined,
    'a child Session with no durable model fact is UNKNOWN — never the parent or the global default')
  assert.deepEqual(reader.sessionStatus('child-a')?.model, { provider: 'deepseek', model: 'model-a' })
  assert.deepEqual(reader.sessionStatus('child-b')?.model, { provider: 'deepseek', model: 'model-b' })
  assert.deepEqual(reader.sessionStatus('child-a')?.model, { provider: 'deepseek', model: 'model-a' },
    'returning to A must not carry B’s model')
  assert.equal(reader.sessionStatus('child-missing'), undefined, 'an unmounted Session is still unavailable')
})

test('projectionBatch distinguishes a proved title absence from an unknown live projection', async () => {
  const provedHeader = header('session-title-proved', 400)
  const provedSession = { header: provedHeader }
  const proved = new DirectSessionReader(host({
    sessionQuery: query([{ header: provedHeader, live: true }]),
    sessionProjections: { cachedSnapshot: (target: unknown) => target === provedSession ? { values: { title: null } } : undefined },
    agentPresets: { composedPreset: () => undefined },
  }), {
    sessionOf: id => String(id) === 'session-title-proved' ? provedSession : undefined,
    agentOf: () => undefined,
  }, NO_DURABLE_MODEL_SELECTION)
  const provedRows = await proved.list(undefined)
  assert.deepEqual((await proved.projectionBatch(provedRows!)).get('session-title-proved'), { titleKnown: true },
    'a real live projection title:null is a proved absence')
  const partialHeader = header('session-title-partial', 400)
  const partialSession = { header: partialHeader }
  const partial = new DirectSessionReader(host({
    sessionQuery: query([{ header: partialHeader, live: true }]),
    sessionProjections: { cachedSnapshot: (target: unknown) => target === partialSession ? { values: { agentPreset: 'ptc' } } : undefined },
    agentPresets: { composedPreset: () => undefined },
  }), {
    sessionOf: id => String(id) === 'session-title-partial' ? partialSession : undefined,
    agentOf: () => undefined,
  }, NO_DURABLE_MODEL_SELECTION)
  const partialRows = await partial.list(undefined)
  assert.deepEqual((await partial.projectionBatch(partialRows!)).get('session-title-partial'),
    { preset: 'ptc' }, 'a cached snapshot that omits the title cell is unknown, not empty')

  const unknownHeader = header('session-title-unknown', 400)
  const unknownSession = { header: unknownHeader }
  const unknown = new DirectSessionReader(host({
    sessionQuery: query([{ header: unknownHeader, live: true }]),
    sessionProjections: { cachedSnapshot: () => undefined },
    agentPresets: { composedPreset: () => undefined },
  }), {
    sessionOf: id => String(id) === 'session-title-unknown' ? unknownSession : undefined,
    agentOf: () => undefined,
  }, NO_DURABLE_MODEL_SELECTION)
  const unknownRows = await unknown.list(undefined)
  assert.equal((await unknown.projectionBatch(unknownRows!)).has('session-title-unknown'), false,
    'a missing projection snapshot remains unknown, never an empty title')
})

test('projectionBatch treats a real cold cache checkpoint as a proved title outcome', async () => {
  const coldHeader = header('session-cold-title-known', 100)
  const reader = new DirectSessionReader(host({
    sessionQuery: query([{ header: coldHeader, live: false }]),
    sessionProjectionCache: {
      cachedSnapshot: () => ({ values: { title: null } }),
    },
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  const rows = await reader.list(undefined)
  assert.deepEqual((await reader.projectionBatch(rows!)).get('session-cold-title-known'), { titleKnown: true })

  const partialHeader = header('session-cold-title-partial', 100)
  const partialReader = new DirectSessionReader(host({
    sessionQuery: query([{ header: partialHeader, live: false }]),
    sessionProjectionCache: {
      cachedSnapshot: () => ({ values: { agentPreset: 'ptc' } }),
    },
  }), undefined, NO_DURABLE_MODEL_SELECTION)
  const partialRows = await partialReader.list(undefined)
  assert.deepEqual((await partialReader.projectionBatch(partialRows!)).get('session-cold-title-partial'),
    { preset: 'ptc' }, 'a cold cache block missing the title cell is unknown, not empty')
})
