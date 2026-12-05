/** SessionReader-to-read-owner contract for the internal TSP Session Browser path. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { createSessionBrowserReadOwner } from '../../src/app/command/session-browser-read.ts'
import { findSessionMatch } from '../../src/tui/pickers/sessions.ts'
import type {
  SessionBrowserPanelHandle,
  SessionBrowserPanelRequest,
  SessionBrowserPresentation,
  SessionBrowserReadSnapshot,
  SessionBrowserResumeIntent,
} from '../../src/app/command/session-browser-presentation.ts'
import type { SessionProjectionSummary, SessionReader, SessionSummary } from '../../src/runtime/session-reader-port.ts'
import type {
  SessionInspectorData,
  SessionInspectorReadResult,
  SessionInspectorSource,
  SessionWorkspaceFactsPort,
} from '../../src/runtime/session-workspace-facts-port.ts'
import { inertActivityObservation } from '../support/session-workspace-facts-fake.ts'
import { SESSION_RENAME_TITLE_UNAVAILABLE_NOTICE } from '../../src/app/command/session-archive-action.ts'
import { waitUntil } from '../support/tsp-runner-harness.ts'
import type { SessionScope } from '../../src/app/session/scope.ts'

const DIAG = () => createDiag({ stderrLevel: 'off' })
const row = (id: string, overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  id,
  updatedAt: 100,
  createdAt: 10,
  cwd: '/workspace/project',
  live: false,
  ...overrides,
})

function reader(overrides: Partial<SessionReader> = {}): SessionReader {
  return {
    list: async () => [],
    projectionBatch: async () => new Map(),
    search: async () => undefined,
    blank: () => undefined,
    measureContext: () => undefined,
    turnOutline: () => undefined,
    sessionStatus: () => undefined,
    ...overrides,
  }
}

class PresentationProbe implements SessionBrowserPresentation {
  readonly requests: SessionBrowserPanelRequest[] = []
  readonly snapshots: SessionBrowserReadSnapshot[][] = []
  readonly initialQueries: Array<string | undefined> = []
  readonly closed: boolean[] = []
  readonly notifications: string[] = []

  open(request: SessionBrowserPanelRequest): SessionBrowserPanelHandle {
    this.requests.push(request)
    const snapshots: SessionBrowserReadSnapshot[] = []
    this.snapshots.push(snapshots)
    const index = this.closed.length
    this.closed.push(false)
    let disposed = false
    return {
      isDisposed: () => disposed,
      setSnapshot: (snapshot, options) => {
        if (disposed) return
        snapshots.push(snapshot)
        this.initialQueries.push(options?.initialQuery)
      },
      close: () => { disposed = true; this.closed[index] = true },
    }
  }

  notify(message: string): void {
    this.notifications.push(message)
  }

  latest(index = this.snapshots.length - 1): SessionBrowserReadSnapshot | undefined {
    return this.snapshots[index]?.at(-1)
  }
}

const subject = (isCurrent: () => boolean = () => true) => ({
  currentSessionId: 'session-current',
  currentCwd: '/workspace/project',
  isCurrent,
})
const captured = (isCurrent?: () => boolean) => ({
  subject: subject(isCurrent),
  scope: { sessionId: 'session-current' } as SessionScope,
})

function ownerFor(
  presentation: PresentationProbe,
  value: SessionReader,
  options: {
    readonly isCurrent?: () => boolean
    readonly onResumeIntent?: (intent: SessionBrowserResumeIntent, scope: SessionScope, settle: (outcome: import('../../src/app/command/session-browser-read.ts').SessionBrowserResumeSettlement) => void) => void
    readonly sessionWorkspaceFacts?: SessionWorkspaceFactsPort
    readonly onRenameSession?: import('../../src/app/command/session-browser-read.ts').SessionBrowserReadOwnerOptions['onRenameSession']
    readonly onRenameAdmission?: import('../../src/app/command/session-browser-read.ts').SessionBrowserReadOwnerOptions['onRenameAdmission']
    readonly onForkSession?: import('../../src/app/command/session-browser-read.ts').SessionBrowserReadOwnerOptions['onForkSession']
  } = {},
) {
  const diag = DIAG()
  const owner = createSessionBrowserReadOwner({
    reader: value,
    presentation,
    captureSubject: () => captured(options.isCurrent),
    diag,
    sessionId: () => 'session-current',
    ...(options.onResumeIntent === undefined ? {} : { onResumeIntent: options.onResumeIntent }),
    ...(options.sessionWorkspaceFacts === undefined ? {} : { sessionWorkspaceFacts: options.sessionWorkspaceFacts }),
    ...(options.onRenameSession === undefined ? {} : { onRenameSession: options.onRenameSession }),
    ...(options.onRenameAdmission === undefined ? {} : { onRenameAdmission: options.onRenameAdmission }),
    ...(options.onForkSession === undefined ? {} : { onForkSession: options.onForkSession }),
  })
  return { owner, diag }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

test('synchronous presentation retirement closes the returned handle before any read starts', (t) => {
  const diag = DIAG()
  let closed = false
  let listCalls = 0
  const owner = createSessionBrowserReadOwner({
    reader: reader({ list: async () => { listCalls++; return [] } }),
    presentation: {
      open: (request) => {
        request.onClose()
        return {
          isDisposed: () => false,
          setSnapshot() {},
          close: () => { closed = true },
        }
      },
      notify() {},
    },
    captureSubject: () => captured(),
    diag,
  })
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open()
  assert.equal(closed, true)
  assert.equal(listCalls, 0)
})

test('listing unavailable, empty, and list failure remain distinct', async (t) => {
  let unavailableSearches = 0
  const unavailable = new PresentationProbe()
  const unavailableOwner = ownerFor(unavailable, reader({
    list: async () => undefined,
    search: async () => { unavailableSearches++; return undefined },
  }))
  t.after(() => { unavailableOwner.owner.dispose(); unavailableOwner.diag.dispose() })
  unavailableOwner.owner.open()
  await waitUntil('unavailable listing state', () => unavailable.latest()?.listState === 'unavailable')
  assert.equal(unavailable.latest()?.rows.length, 0)
  unavailable.requests[0]!.onQueryChange('content')
  assert.equal(unavailable.latest()?.searchState, 'idle', 'a query cannot leave content search loading without a list')
  assert.equal(unavailableSearches, 0, 'the unavailable listing has no authorized row corpus to search')

  const empty = new PresentationProbe()
  const emptyOwner = ownerFor(empty, reader({
    list: async () => [],
    search: async () => ({ items: [], hasMore: false }),
  }))
  t.after(() => { emptyOwner.owner.dispose(); emptyOwner.diag.dispose() })
  emptyOwner.owner.open()
  await waitUntil('empty listing state', () => empty.latest()?.listState === 'empty')
  assert.equal(empty.latest()?.listError, undefined)
  empty.requests[0]!.onQueryChange('content')
  await waitUntil('empty corpus content-search state', () => empty.latest()?.searchState === 'ready')
  assert.deepEqual(empty.latest()?.searchResults, [])

  const failed = new PresentationProbe()
  let failedSearches = 0
  const failedOwner = ownerFor(failed, reader({
    list: async () => { throw new Error('list failed') },
    search: async () => { failedSearches++; return undefined },
  }))
  t.after(() => { failedOwner.owner.dispose(); failedOwner.diag.dispose() })
  failedOwner.owner.open()
  await waitUntil('failed listing state', () => failed.latest()?.listState === 'error')
  assert.match(failed.latest()?.listError ?? '', /list failed/u)
  failed.requests[0]!.onQueryChange('content')
  assert.equal(failed.latest()?.searchState, 'idle', 'a failed list cannot leave content search loading')
  assert.equal(failedSearches, 0, 'content search is not attempted without an authoritative row corpus')
})

test('projection enriches listed main rows and Host search merges in authoritative order', async (t) => {
  const presentation = new PresentationProbe()
  const searchQueries: string[] = []
  const listed = [
    row('session-meta', { updatedAt: 40 }),
    row('session-both', { updatedAt: 30 }),
    row('session-content', { updatedAt: 20 }),
    row('session-other', { updatedAt: 10 }),
    row('session-agent-child', { origin: 'subagent', updatedAt: 5 }),
  ]
  const read = reader({
    list: async (currentSessionId) => {
      assert.equal(currentSessionId, 'session-current')
      return listed
    },
    projectionBatch: async (batch) => new Map(batch.map((item) => [item.id, {
      ...(item.id === 'session-meta' || item.id === 'session-both' ? { title: `Needle ${item.id}` } : { title: 'Unrelated title' }),
      preset: 'reviewer',
    }])),
    search: async (query) => {
      searchQueries.push(query)
      return {
        items: [
          { sessionId: 'session-content', snippet: 'host excerpt content' },
          { sessionId: 'session-both', snippet: 'host excerpt both' },
          { sessionId: 'session-agent-child', snippet: 'subagent must be excluded' },
          { sessionId: 'session-not-listed', snippet: 'foreign hit must be excluded' },
        ],
        hasMore: true,
      }
    },
  })
  const { owner, diag } = ownerFor(presentation, read)
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('projection enrichment', () => presentation.latest()?.rows.some((entry) => entry.id === 'session-meta' && entry.title === 'Needle session-meta') === true)
  assert.deepEqual(presentation.latest()?.rows.map((entry) => entry.id), [
    'session-meta', 'session-both', 'session-content', 'session-other',
  ])
  presentation.requests[0]!.onQueryChange('  NEEDLE\0 ')
  await waitUntil('merged Host search page', () => presentation.latest()?.searchState === 'ready')
  const snapshot = presentation.latest()!
  assert.equal(snapshot.query, 'NEEDLE')
  assert.deepEqual(searchQueries, ['NEEDLE'], 'one canonical query is passed to the Host search')
  assert.deepEqual(snapshot.searchResults.map((result) => [result.row.id, result.source]), [
    ['session-meta', 'Metadata'],
    ['session-both', 'Both'],
    ['session-content', 'Content'],
  ])
  assert.equal(snapshot.searchResults[1]?.snippet, 'host excerpt both')
  assert.equal(snapshot.searchResults[2]?.snippet, 'host excerpt content')
  assert.equal(snapshot.hasMore, true, 'hasMore is represented as a refine signal, not a page request')
  presentation.requests[0]!.onQueryChange('NEEDLE')
  assert.deepEqual(searchQueries, ['NEEDLE'], 'equivalent canonical queries do not restart Host search')
})

test('a blank-only roster revision prunes accepted search without projection/search IO', async (t) => {
  const presentation = new PresentationProbe()
  let rows = [row('session-target', { title: 'Needle target', blank: false }), row('session-other')]
  let projectionCalls = 0
  let searchCalls = 0
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => rows,
    projectionBatch: async () => { projectionCalls += 1; return new Map() },
    search: async () => {
      searchCalls += 1
      return { items: [{ sessionId: 'session-target', snippet: 'needle excerpt' }], hasMore: false }
    },
  }))
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open({ initialQuery: 'needle' })
  await waitUntil('the accepted blank-false search hit', () =>
    presentation.latest()?.searchState === 'ready'
    && presentation.latest()?.searchResults.some(result => result.row.id === 'session-target') === true)
  await waitUntil('the initial projection batch', () => projectionCalls === 1)
  const revision = presentation.latest()!.listRevision
  const projectionsBefore = projectionCalls
  const searchesBefore = searchCalls

  rows = [row('session-target', { title: 'Needle target', blank: true }), row('session-other')]
  owner.refresh()
  await waitUntil('the blank-only revision', () => presentation.latest()!.listRevision > revision)
  const snapshot = presentation.latest()!
  assert.equal(snapshot.rows[0]?.blank, true, 'the full semantic roster retains the official fact')
  assert.equal(snapshot.listState, 'ready', 'a nonempty raw roster is not relabelled empty')
  assert.equal(snapshot.searchState, 'ready')
  assert.deepEqual(snapshot.searchResults, [], 'the accepted hit disappears in the same publication')
  assert.equal(projectionCalls, projectionsBefore, 'blank-only visibility does not re-project metadata')
  assert.equal(searchCalls, searchesBefore, 'blank-only visibility does not start another Host search')
})

test('typed direct matching still resumes a hidden quiet blank from the full roster', async (t) => {
  const presentation = new PresentationProbe()
  const intents: SessionBrowserResumeIntent[] = []
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [row('session-target', { blank: true })],
  }), {
    onResumeIntent: intent => { intents.push(intent) },
  })
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open({ directMatch: { query: 'session-target', find: findSessionMatch } })
  await waitUntil('the explicit hidden-id direct match', () => intents.length === 1)
  assert.equal(intents[0]?.sessionId, 'session-target')
  assert.equal(intents[0]?.source, 'direct')
})

test('Host content search is canonical, debounced, and canceled with its panel', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  const presentation = new PresentationProbe()
  const searchQueries: string[] = []
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [row('session-needle')],
    search: async (query) => {
      searchQueries.push(query)
      return { items: [], hasMore: false }
    },
  }))
  t.after(() => { owner.dispose(); diag.dispose() })
  const handle = owner.open()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(presentation.latest()?.listState, 'ready')
  const request = presentation.requests[0]!
  request.onQueryChange(' \tNeedle\0 \t')
  assert.equal(presentation.latest()?.query, 'Needle')
  t.mock.timers.tick(249)
  assert.deepEqual(searchQueries, [], 'the Host query waits for the full debounce')
  request.onQueryChange('Needle ')
  assert.deepEqual(searchQueries, [], 'an equivalent canonical edit does not restart the timer')
  t.mock.timers.tick(1)
  assert.deepEqual(searchQueries, ['Needle'], 'the Host receives one clean canonical query')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(presentation.latest()?.searchState, 'ready')
  request.onQueryChange('later')
  handle.close()
  t.mock.timers.tick(250)
  assert.deepEqual(searchQueries, ['Needle'], 'closing cancels the pending query timer')
})

test('Resume intent stays scoped to a listed non-current row and captured subject', async (t) => {
  const presentation = new PresentationProbe()
  const intents: SessionBrowserResumeIntent[] = []
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [row('session-current'), row('session-other')],
  }), { onResumeIntent: (intent) => intents.push(intent) })
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('intent rows list', () => presentation.latest()?.listState === 'ready')
  const request = presentation.requests[0]!
  request.onResumeIntent({ sessionId: 'session-current', currentSessionId: 'session-current', source: 'enter' })
  request.onResumeIntent({ sessionId: 'session-other', currentSessionId: 'different-current', source: 'activate' })
  request.onResumeIntent({ sessionId: 'session-unlisted', currentSessionId: 'session-current', source: 'activate' })
  request.onResumeIntent({ sessionId: 'session-other', currentSessionId: 'session-current', source: 'activate' })
  assert.deepEqual(intents, [{ sessionId: 'session-other', currentSessionId: 'session-current', source: 'activate' }])
})

test('typed direct resume matches a unique main-session prefix only', async (t) => {
  const presentation = new PresentationProbe()
  const intents: SessionBrowserResumeIntent[] = []
  let listCalls = 0
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => {
      listCalls += 1
      return [
        row('session-subagent-first', { origin: 'subagent' }),
        row('session-main-second'),
      ]
    },
  }), { onResumeIntent: (intent) => intents.push(intent) })
  t.after(() => { owner.dispose(); diag.dispose() })
  const handle = owner.open({ directMatch: { query: 'session-main-sec', find: findSessionMatch } })

  assert.deepEqual(await handle.settlement, { kind: 'matched', sessionId: 'session-main-second' })
  assert.deepEqual(intents, [{
    sessionId: 'session-main-second',
    currentSessionId: 'session-current',
    source: 'direct',
  }], 'after excluding subagents, the unique main-session prefix starts the one direct switch')
  assert.deepEqual(presentation.latest()?.rows.map((entry) => entry.id), ['session-main-second'],
    'the Browser presentation still excludes every subagent row')
  assert.equal(presentation.closed[0], true, 'a direct match closes after the existing switch handoff starts')
  assert.equal(listCalls, 1, 'the typed match still uses the panel\'s ONE official list read')
})

test('an empty session- prefix never auto-resumes and seeds the global search', async (t) => {
  const presentation = new PresentationProbe()
  const intents: SessionBrowserResumeIntent[] = []
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [row('session-subagent-first', { origin: 'subagent' }), row('session-main-second')],
  }), { onResumeIntent: (intent) => intents.push(intent) })
  t.after(() => { owner.dispose(); diag.dispose() })
  const handle = owner.open({ directMatch: { query: 'session-', find: findSessionMatch } })

  assert.deepEqual(await handle.settlement, { kind: 'ready' })
  assert.deepEqual(intents, [], 'an empty prefix never resolves a main row and never starts a switch')
  assert.equal(presentation.closed[0], false, 'the Browser stays open on the shared search')
  assert.deepEqual(presentation.initialQueries.filter((query) => query !== undefined), ['session-'],
    'the same original text seeds the global search once')
  assert.equal(presentation.latest()?.query, 'session-')
})

test('typed direct resume lets a full exact id win over an earlier main prefix candidate', async (t) => {
  const presentation = new PresentationProbe()
  const intents: SessionBrowserResumeIntent[] = []
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [
      row('session-alpha-subagent', { origin: 'subagent' }),
      row('session-alpha-first-main'),
      row('session-alpha'),
      row('session-alpha-second-main'),
    ],
  }), { onResumeIntent: (intent) => intents.push(intent) })
  t.after(() => { owner.dispose(); diag.dispose() })
  const handle = owner.open({ directMatch: { query: 'session-alpha', find: findSessionMatch } })

  assert.deepEqual(await handle.settlement, { kind: 'matched', sessionId: 'session-alpha' })
  assert.deepEqual(intents, [{
    sessionId: 'session-alpha',
    currentSessionId: 'session-current',
    source: 'direct',
  }], 'the full exact id wins ahead of an earlier listed main prefix candidate')
  assert.deepEqual(presentation.latest()?.rows.map((entry) => entry.id), [
    'session-alpha-first-main',
    'session-alpha',
    'session-alpha-second-main',
  ], 'the excluded subagent does not disturb the ordered main candidate corpus')
  assert.equal(presentation.closed[0], true)
})

test('an ambiguous main-session prefix keeps the Browser open on the same global search', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  const presentation = new PresentationProbe()
  const intents: SessionBrowserResumeIntent[] = []
  const searchQueries: string[] = []
  let listCalls = 0
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => {
      listCalls += 1
      return [row('session-alpha-first-main'), row('session-alpha-second-main')]
    },
    search: async (query) => {
      searchQueries.push(query)
      return { items: [], hasMore: false }
    },
  }), { onResumeIntent: (intent) => intents.push(intent) })
  t.after(() => { owner.dispose(); diag.dispose() })
  const handle = owner.open({ directMatch: { query: 'session-al', find: findSessionMatch } })

  assert.deepEqual(await handle.settlement, { kind: 'ready' })
  assert.deepEqual(intents, [], 'two main rows share the prefix: nothing is resumed')
  assert.equal(presentation.closed[0], false, 'the same Browser stays open on the ambiguous query')
  assert.deepEqual(presentation.initialQueries.filter((query) => query !== undefined), ['session-al'])
  assert.equal(presentation.latest()?.query, 'session-al', 'the original text is the search query')
  t.mock.timers.tick(249)
  assert.deepEqual(searchQueries, [], 'the Host content search still waits for its debounce')
  t.mock.timers.tick(1)
  assert.deepEqual(searchQueries, ['session-al'], 'one debounced Host search carries the same original text')
  assert.equal(listCalls, 1, 'the ambiguous fallback never starts a second list read')
})

test('closing a pending direct-match read settles its request and ignores a late matching list', async (t) => {
  const presentation = new PresentationProbe()
  const listed = deferred<SessionSummary[] | undefined>()
  const intents: SessionBrowserResumeIntent[] = []
  const { owner, diag } = ownerFor(presentation, reader({ list: async () => listed.promise }), {
    onResumeIntent: (intent) => intents.push(intent),
  })
  t.after(() => { owner.dispose(); diag.dispose() })
  const handle = owner.open({ directMatch: { query: 'session-direct-target', find: findSessionMatch } })
  const beforeClose = presentation.latest()

  presentation.closed[0] = true
  presentation.requests[0]!.onClose()
  assert.deepEqual(await handle.settlement, { kind: 'cancelled' })
  assert.equal(presentation.closed[0], true)
  listed.resolve([row('session-direct-target')])
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(intents, [], 'a late matching list cannot dispatch Resume after close')
  assert.equal(presentation.latest(), beforeClose, 'a closed direct-match panel cannot publish a late list')
})

test('a manual query entered during a matching direct read suppresses typed Resume', async (t) => {
  const presentation = new PresentationProbe()
  const listed = deferred<SessionSummary[] | undefined>()
  const intents: SessionBrowserResumeIntent[] = []
  const { owner, diag } = ownerFor(presentation, reader({ list: async () => listed.promise }), {
    onResumeIntent: (intent) => intents.push(intent),
  })
  t.after(() => { owner.dispose(); diag.dispose() })
  const handle = owner.open({ directMatch: { query: 'session-target', find: findSessionMatch } })
  presentation.requests[0]!.onQueryChange('manual query')
  listed.resolve([row('session-target'), row('session-manual-query')])

  assert.deepEqual(await handle.settlement, { kind: 'ready' })
  assert.deepEqual(intents, [], 'a matching typed argument does not override a newer query edit')
  assert.equal(presentation.latest()?.query, 'manual query')
  assert.deepEqual(presentation.latest()?.rows.map((entry) => entry.id), ['session-target', 'session-manual-query'])
})

test('a no-match direct query opens the filtered Browser without overriding live user input', async (t) => {
  const presentation = new PresentationProbe()
  const listed = deferred<SessionSummary[] | undefined>()
  const { owner, diag } = ownerFor(presentation, reader({ list: async () => listed.promise }))
  t.after(() => { owner.dispose(); diag.dispose() })
  const handle = owner.open({ directMatch: { query: 'not-found', find: findSessionMatch } })
  presentation.requests[0]!.onQueryChange('manual query')
  listed.resolve([row('session-main-row')])

  assert.deepEqual(await handle.settlement, { kind: 'ready' })
  assert.equal(presentation.latest()?.query, 'manual query', 'a user edit during listing wins over the typed fallback')
  assert.equal(presentation.latest()?.rows[0]?.id, 'session-main-row')
  assert.deepEqual(presentation.initialQueries.filter((query) => query !== undefined), [],
    'a manually edited query never receives a programmatic initial-query seed')
})

test('a no-match typed Resume supplies a one-time initial-query seed', async (t) => {
  const presentation = new PresentationProbe()
  const listed = deferred<SessionSummary[] | undefined>()
  const { owner, diag } = ownerFor(presentation, reader({ list: async () => listed.promise }))
  t.after(() => { owner.dispose(); diag.dispose() })
  const handle = owner.open({ directMatch: { query: 'not-found', find: findSessionMatch } })
  listed.resolve([row('session-main-row')])

  assert.deepEqual(await handle.settlement, { kind: 'ready' })
  assert.equal(presentation.latest()?.query, 'not-found')
  assert.deepEqual(presentation.initialQueries.filter((query) => query !== undefined), ['not-found'])
})

test('metadata search re-evaluates when projection titles arrive after the Host page', async (t) => {
  const presentation = new PresentationProbe()
  const projection = deferred<Map<string, SessionProjectionSummary>>()
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [row('session-title-arrives-late')],
    projectionBatch: async () => projection.promise,
    search: async () => ({ items: [], hasMore: false }),
  }))
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('unprojected list publishes', () => presentation.latest()?.listState === 'ready')
  presentation.requests[0]!.onQueryChange('needle')
  await waitUntil('empty Host page returns before projection', () => presentation.latest()?.searchState === 'ready')
  assert.deepEqual(presentation.latest()?.searchResults, [])
  projection.resolve(new Map([['session-title-arrives-late', { title: 'Needle arrives after content search' }]]))
  await waitUntil('late projection joins the metadata results', () => presentation.latest()?.searchResults[0]?.row.id === 'session-title-arrives-late')
  assert.equal(presentation.latest()?.searchResults[0]?.source, 'Metadata')
})

test('unavailable and failed content search preserve metadata results separately', async (t) => {
  for (const mode of ['unavailable', 'error'] as const) {
    const presentation = new PresentationProbe()
    const { owner, diag } = ownerFor(presentation, reader({
      list: async () => [row('session-needle')],
      search: mode === 'unavailable'
        ? async () => undefined
        : async () => { throw new Error('search failed') },
    }))
    t.after(() => { owner.dispose(); diag.dispose() })
    owner.open()
    await waitUntil(`${mode} list`, () => presentation.latest()?.listState === 'ready')
    presentation.requests[0]!.onQueryChange('needle')
    await waitUntil(`${mode} content result`, () => presentation.latest()?.searchState === mode)
    const snapshot = presentation.latest()!
    assert.equal(snapshot.searchResults[0]?.row.id, 'session-needle')
    assert.equal(snapshot.searchResults[0]?.source, 'Metadata')
    assert.equal(snapshot.hasMore, false)
    if (mode === 'unavailable') assert.equal(snapshot.searchError, undefined)
    else assert.match(snapshot.searchError ?? '', /search failed/u)
  }
})

test('aborted and stale query generations cannot publish late results', async (t) => {
  const presentation = new PresentationProbe()
  const calls: Array<{ query: string; signal: AbortSignal; result: ReturnType<typeof deferred<{ items: { sessionId: string; snippet: string }[]; hasMore: boolean }>> }> = []
  const read = reader({
    list: async () => [row('session-alpha'), row('session-beta')],
    search: (query, signal) => {
      assert.ok(signal)
      const result = deferred<{ items: { sessionId: string; snippet: string }[]; hasMore: boolean }>()
      calls.push({ query, signal, result })
      return result.promise
    },
  })
  const { owner, diag } = ownerFor(presentation, read)
  t.after(() => { owner.dispose(); diag.dispose() })
  const handle = owner.open()
  await waitUntil('initial list', () => presentation.latest()?.listState === 'ready')
  presentation.requests[0]!.onQueryChange('alpha')
  await waitUntil('first search starts', () => calls.length === 1)
  presentation.requests[0]!.onQueryChange('beta')
  assert.equal(calls[0]!.signal.aborted, true)
  await waitUntil('second search starts', () => calls.length === 2)
  calls[0]!.result.resolve({ items: [{ sessionId: 'session-alpha', snippet: 'stale' }], hasMore: false })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(presentation.latest()?.query, 'beta')
  assert.equal(presentation.latest()?.searchState, 'loading')
  calls[1]!.result.resolve({ items: [{ sessionId: 'session-beta', snippet: 'current' }], hasMore: false })
  await waitUntil('current search result', () => presentation.latest()?.searchState === 'ready')
  assert.deepEqual(presentation.latest()?.searchResults.map((result) => result.row.id), ['session-beta'])
  const beforeClose = presentation.latest()
  handle.close()
  assert.equal(presentation.closed[0], true)
  assert.equal(presentation.latest(), beforeClose, 'closed handles no longer receive snapshots')
})

test('closing and disposing during active Host searches abort and reject late pages', async (t) => {
  const presentation = new PresentationProbe()
  const calls: Array<{
    readonly signal: AbortSignal
    readonly result: ReturnType<typeof deferred<{ items: { sessionId: string; snippet: string }[]; hasMore: boolean }>>
  }> = []
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [row('session-search-result')],
    search: (_query, signal) => {
      assert.ok(signal)
      const result = deferred<{ items: { sessionId: string; snippet: string }[]; hasMore: boolean }>()
      calls.push({ signal, result })
      return result.promise
    },
  }))
  t.after(() => { owner.dispose(); diag.dispose() })

  const first = owner.open()
  await waitUntil('first search panel list', () => presentation.latest(0)?.listState === 'ready')
  presentation.requests[0]!.onQueryChange('needle')
  await waitUntil('first Host search starts', () => calls.length === 1)
  const firstBeforeClose = presentation.latest(0)
  first.close()
  assert.equal(calls[0]!.signal.aborted, true)
  calls[0]!.result.resolve({ items: [{ sessionId: 'session-search-result', snippet: 'late close page' }], hasMore: false })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(presentation.latest(0), firstBeforeClose, 'a closed Reader cannot publish a late Host page')

  owner.open()
  await waitUntil('replacement search panel list', () => presentation.latest(1)?.listState === 'ready')
  presentation.requests[1]!.onQueryChange('needle')
  await waitUntil('replacement Host search starts', () => calls.length === 2)
  const secondBeforeDispose = presentation.latest(1)
  owner.dispose()
  assert.equal(calls[1]!.signal.aborted, true)
  assert.equal(presentation.closed[1], true)
  calls[1]!.result.resolve({ items: [{ sessionId: 'session-search-result', snippet: 'late dispose page' }], hasMore: false })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(presentation.latest(1), secondBeforeDispose, 'disposed owners cannot publish a late Host page')
})

test('opening a new panel cancels the prior Reader identity and ignores its late list', async (t) => {
  const presentation = new PresentationProbe()
  const first = deferred<SessionSummary[]>()
  const second = deferred<SessionSummary[]>()
  const signals: AbortSignal[] = []
  let calls = 0
  const { owner, diag } = ownerFor(presentation, reader({
    list: (_id, signal) => {
      assert.ok(signal)
      signals.push(signal)
      calls++
      return calls === 1 ? first.promise : second.promise
    },
  }))
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('first panel list begins', () => calls === 1)
  owner.open()
  assert.equal(presentation.closed[0], true)
  assert.equal(signals[0]?.aborted, true)
  await waitUntil('second panel list begins', () => calls === 2)
  const firstPanelBeforeLateResult = presentation.latest(0)
  first.resolve([row('session-stale-panel')])
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(presentation.latest(0), firstPanelBeforeLateResult)
  second.resolve([row('session-current-panel')])
  await waitUntil('new panel owns its own list result', () => presentation.latest(1)?.rows[0]?.id === 'session-current-panel')
})

test('opening a new panel aborts a pending Host search before its late page can publish', async (t) => {
  const presentation = new PresentationProbe()
  const calls: Array<{
    readonly signal: AbortSignal
    readonly result: ReturnType<typeof deferred<{ items: { sessionId: string; snippet: string }[]; hasMore: boolean }>>
  }> = []
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [row('session-search-result')],
    search: (_query, signal) => {
      assert.ok(signal)
      const result = deferred<{ items: { sessionId: string; snippet: string }[]; hasMore: boolean }>()
      calls.push({ signal, result })
      return result.promise
    },
  }))
  t.after(() => { owner.dispose(); diag.dispose() })

  owner.open()
  await waitUntil('old panel list', () => presentation.latest(0)?.listState === 'ready')
  presentation.requests[0]!.onQueryChange('needle')
  await waitUntil('old panel Host search starts', () => calls.length === 1)
  const oldPanelSnapshot = presentation.latest(0)
  owner.open()
  assert.equal(presentation.closed[0], true)
  assert.equal(calls[0]!.signal.aborted, true)
  await waitUntil('new panel list', () => presentation.latest(1)?.listState === 'ready')
  presentation.requests[1]!.onQueryChange('needle')
  await waitUntil('new panel Host search starts', () => calls.length === 2)
  const newPanelSnapshot = presentation.latest(1)

  calls[0]!.result.resolve({ items: [{ sessionId: 'session-search-result', snippet: 'stale panel page' }], hasMore: false })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(presentation.latest(0), oldPanelSnapshot)
  assert.equal(presentation.latest(1), newPanelSnapshot, 'the old panel cannot publish into its replacement')
  assert.deepEqual(presentation.latest(1)?.searchResults, [])

  calls[1]!.result.resolve({ items: [{ sessionId: 'session-search-result', snippet: 'current panel page' }], hasMore: false })
  await waitUntil('new panel search result', () => presentation.latest(1)?.searchState === 'ready')
  assert.equal(presentation.latest(1)?.searchResults[0]?.snippet, 'current panel page')
})

test('closed panels abort projection and reject a late enrichment result', async (t) => {
  const presentation = new PresentationProbe()
  const projection = deferred<Map<string, SessionProjectionSummary>>()
  let projectionSignal: AbortSignal | undefined
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [row('session-projection')],
    projectionBatch: async (_batch, signal) => {
      assert.ok(signal)
      projectionSignal = signal
      return projection.promise
    },
  }))
  t.after(() => { owner.dispose(); diag.dispose() })
  const handle = owner.open()
  await waitUntil('projection batch begins', () => projectionSignal !== undefined)
  await waitUntil('baseline row publishes', () => presentation.latest()?.listState === 'ready')
  const beforeClose = presentation.latest()
  handle.close()
  assert.equal(projectionSignal?.aborted, true)
  projection.resolve(new Map([['session-projection', { title: 'late stale title' }]]))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(presentation.latest(), beforeClose, 'a late projection cannot repaint a closed panel')
})

test('captured subject retirement cancels its reader before it can publish', async (t) => {
  const presentation = new PresentationProbe()
  let current = true
  let listSignal: AbortSignal | undefined
  const { owner, diag } = ownerFor(presentation, reader({
    list: async (_id, signal) => {
      assert.ok(signal)
      listSignal = signal
      return new Promise<SessionSummary[]>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
      })
    },
  }), { isCurrent: () => current })
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('list read begins', () => listSignal !== undefined)
  current = false
  presentation.requests[0]!.onQueryChange('stale')
  await waitUntil('captured panel retired', () => presentation.closed[0] === true)
  assert.equal(listSignal?.aborted, true)
})

test('an already-disposed presentation handle starts NO listing and leaves the owner reopenable', async (t) => {
  const diag = DIAG()
  let listCalls = 0
  // ONE owner, two sequenced presentations: the first refuses the panel with an
  // inert handle, the second admits it. That proves the owner itself went
  // inactive after the refusal instead of only proving another owner works.
  const probe = new PresentationProbe()
  const admitting: SessionBrowserPresentation = {
    open: (request) => probe.open(request),
    notify: (message) => probe.notify(message),
  }
  let refuse = true
  const refusing: SessionBrowserPresentation = {
    open: (request) => {
      if (!refuse) return admitting.open(request)
      probe.requests.push(request)
      return { isDisposed: () => true, setSnapshot() {}, close() {} }
    },
    notify: (message) => probe.notify(message),
  }
  const owner = createSessionBrowserReadOwner({
    reader: reader({ list: async () => { listCalls += 1; return [] } }),
    presentation: refusing,
    captureSubject: () => captured(),
    diag,
  })
  t.after(() => { owner.dispose(); diag.dispose() })
  const refused = owner.open()
  assert.deepEqual(await refused.settlement, { kind: 'cancelled' },
    'the refused panel settles as cancelled instead of hanging')
  // `startList` runs its reader through `runOwned`, which invokes the factory
  // synchronously, so a zero call count is already a decisive fact here: no
  // observation window is needed.
  assert.equal(listCalls, 0, 'a hidden listing must never run behind an inert presentation')
  refuse = false
  const admitted = owner.open()
  await waitUntil('the SAME owner lists after the refusal', () => probe.latest()?.listState === 'empty')
  assert.equal(listCalls, 1, 'exactly the admitted panel read the listing')
  assert.deepEqual(await admitted.settlement, { kind: 'ready' },
    'the admitted panel settles its own listing outcome')
})

test('a direct resume accepts the intent but the resume settlement carries the real switch outcome', async () => {
  const presentation = new PresentationProbe()
  let settleResume!: (outcome: import('../../src/app/command/session-browser-read.ts').SessionBrowserResumeSettlement) => void
  const { owner } = ownerFor(presentation, reader({ list: async () => [row('session-target')] }), {
    onResumeIntent: (_intent, _scope, settle) => { settleResume = settle },
  })
  const handle = owner.open({ directMatch: { query: 'target', find: findSessionMatch } })
  assert.deepEqual(await handle.settlement, { kind: 'matched', sessionId: 'session-target' },
    'the read owner accepts the matched row')
  let resolved: import('../../src/app/command/session-browser-read.ts').SessionBrowserResumeSettlement | undefined
  void handle.resumeSettlement.then(outcome => { resolved = outcome })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(resolved, undefined, 'acceptance is not a committed switch')
  settleResume({ kind: 'failed', text: 'session open failed: lease held' })
  assert.deepEqual(await handle.resumeSettlement, { kind: 'failed', text: 'session open failed: lease held' })
})

test('a failed resume attempt re-enables the panel and each intent settles independently', async () => {
  const presentation = new PresentationProbe()
  const settles: Array<(outcome: import('../../src/app/command/session-browser-read.ts').SessionBrowserResumeSettlement) => void> = []
  const { owner } = ownerFor(presentation, reader({ list: async () => [row('session-target'), row('session-other')] }), {
    onResumeIntent: (_intent, _scope, settle) => { settles.push(settle) },
  })
  const handle = owner.open()
  assert.deepEqual(await handle.settlement, { kind: 'ready' })
  const request = presentation.requests[0]!
  request.onResumeIntent({ sessionId: 'session-target', currentSessionId: 'session-current', source: 'enter' })
  await waitUntil('first resume accepted', () => presentation.latest()?.resumePending === true, 3_000)
  settles[0]!({ kind: 'failed', text: 'lease held' })
  await waitUntil('the failed attempt clears pending', () => presentation.latest()?.resumePending === false, 3_000)
  request.onResumeIntent({ sessionId: 'session-other', currentSessionId: 'session-current', source: 'enter' })
  await waitUntil('the retry is accepted', () => presentation.latest()?.resumePending === true, 3_000)
  // A LATE settle from the FIRST attempt must not clear the SECOND attempt.
  settles[0]!({ kind: 'switched', sessionId: 'session-target' })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(presentation.latest()?.resumePending, true,
    'the older attempt must not settle the newer pending intent')
  settles[1]!({ kind: 'switched', sessionId: 'session-other' })
  await waitUntil('the retry settles pending', () => presentation.latest()?.resumePending === false, 3_000)
})

test('an explicit refresh retries admissible work on the SAME Activity observation', async (t) => {
  const observations: Array<{ disposed: number; refreshed: number }> = []
  const facts: SessionWorkspaceFactsPort = {
    readActivity: async () => [],
    observeActivity: () => {
      const record = { disposed: 0, refreshed: 0 }
      observations.push(record)
      return {
        setRoster() {},
        refresh: () => { record.refreshed += 1 },
        getSnapshot: () => ({ rosterRevision: 0, revision: 0, facts: [] }),
        subscribe: () => () => {},
        dispose: () => { record.disposed += 1 },
      }
    },
    followWorkspaces: () => ({
      dispose() {},
      isCurrent: () => true,
      async *[Symbol.asyncIterator]() { /* no frames in this read-only case */ },
    }),
  }
  const presentation = new PresentationProbe()
  const owner = createSessionBrowserReadOwner({
    reader: reader(),
    presentation,
    captureSubject: () => captured(),
    diag: DIAG(),
    sessionWorkspaceFacts: facts,
  })
  t.after(() => { owner.dispose() })
  owner.open()
  assert.equal(observations.length, 1, 'opening starts exactly ONE observation')
  owner.refresh()
  assert.equal(observations[0]!.refreshed, 1, 'the explicit refresh retries only currently admissible targets')
  assert.equal(observations[0]!.disposed, 0, 'the explicit refresh keeps the one observation alive')
  assert.equal(observations.length, 1, 'the refresh does not recreate a cold scanner')
})

test('R17 an explicit refresh owns exactly ONE projection chain and an older chain cannot overwrite it', async (t) => {
  const presentation = new PresentationProbe()
  const listed = Array.from({ length: 45 }, (_, index) => row(`session-row-${String(index).padStart(2, '0')}`, { updatedAt: 1_000 - index }))
  let listRows = listed
  const calls: string[][] = []
  const held: Array<() => void> = []
  let holdNext = false
  const read = reader({
    list: async () => listRows,
    projectionBatch: async (batch) => {
      calls.push(batch.map(item => item.id))
      const stale = holdNext
      if (holdNext) {
        holdNext = false
        await new Promise<void>((resolve) => { held.push(resolve) })
      }
      return new Map(batch.map(item => [item.id, {
        title: stale ? `STALE ${item.id}` : `Fresh ${item.id}`,
      }]))
    },
  })
  const { owner, diag } = ownerFor(presentation, read)
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('the initial one-chain enrichment settles', () => calls.length === 2
    && presentation.latest()?.rows[0]?.title === `Fresh ${listed[0]!.id}`)
  calls.length = 0
  // An UNCHANGED explicit refresh still re-reads metadata, with exactly ONE
  // chain (a second simultaneous chain would double these calls).
  owner.refresh()
  await waitUntil('the unchanged refresh chain settles', () => calls.length === 2
    && presentation.latest()?.rows[0]?.title === `Fresh ${listed[0]!.id}`)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(calls.length, 2, 'an unchanged refresh runs exactly ONE projection chain')
  calls.length = 0
  // A changed refresh also runs exactly ONE chain (never one beside it).
  listRows = [...listed, row('session-new', { updatedAt: 2_000 })]
  owner.refresh()
  await waitUntil('the changed refresh chain settles', () => calls.length === 2
    && presentation.latest()?.rows.some(entry => entry.id === 'session-new' && entry.title === 'Fresh session-new') === true)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(calls.length, 2, 'a changed refresh runs exactly ONE projection chain')
  calls.length = 0
  // A held older chain is retired: its late result can never overwrite the
  // newer accepted enrichment, and exactly one new chain starts.
  holdNext = true
  owner.refresh()
  await waitUntil('the held refresh chain starts', () => calls.length === 1)
  owner.refresh()
  // The newer chain must DISPATCH its own batch (not merely inherit the title
  // the previous refresh already proved).
  await waitUntil('the newer refresh chain dispatches', () => calls.length >= 2)
  await waitUntil('the newer refresh chain settles', () => presentation.latest()?.rows[0]?.title === `Fresh ${listed[0]!.id}`)
  held.splice(0).forEach(release => { release() })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(!presentation.latest()?.rows.some(entry => entry.title?.startsWith('STALE ') === true),
    'a retired chain never writes its stale projection into the accepted roster')
})

// ── Session Workspace PR2: the ONE owner-side selected Inspector lifecycle ───

const INS_A = 'session-a'
const INS_B = 'session-b'
const INS_C = 'session-c'
const INS_DEBOUNCE_MS = 150

const browse = (sessionId: string) => ({ sessionId, origin: 'browse' as const })
const search = (sessionId: string) => ({ sessionId, origin: 'search' as const })

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

interface DeferredRead {
  readonly promise: Promise<SessionInspectorReadResult>
  readonly resolve: (result: SessionInspectorReadResult) => void
}

interface ProbeInspectorSource extends SessionInspectorSource {
  readonly sessionId: string
  readonly reads: number
  readonly active: number
  readonly disposed: number
}

interface ProbeSourceState {
  readonly probe: ProbeInspectorSource
  readonly invalidate: (reason: 'changed' | 'source-replaced') => void
  resolveNext(result: SessionInspectorReadResult): void
}

/** A caller-controlled Inspector source probe. A read stays pending until the
 *  case resolves it, which is what lets the owner's abort/fence semantics be
 *  observed without weakening them. */
class InspectorProbe {
  readonly states: ProbeSourceState[] = []
  maxActive = 0
  private active = 0

  open(sessionId: string, onInvalidated: (reason: 'changed' | 'source-replaced') => void): SessionInspectorSource {
    const pending: DeferredRead[] = []
    let reads = 0
    let disposed = 0
    const state: ProbeSourceState = {
      probe: {
        sessionId,
        get reads() { return reads },
        get active() { return pending.length },
        get disposed() { return disposed },
        read: (signal: AbortSignal) => {
          if (disposed > 0) return Promise.reject(new Error('the disposed probe source was read'))
          if (signal.aborted) return Promise.reject(new Error('the probe source was read with an aborted signal'))
          reads += 1
          this.active += 1
          this.maxActive = Math.max(this.maxActive, this.active)
          let resolve!: (result: SessionInspectorReadResult) => void
          const promise = new Promise<SessionInspectorReadResult>((done) => { resolve = done })
          pending.push({ promise, resolve })
          return promise.finally(() => { this.active -= 1 })
        },
        dispose: () => { disposed += 1 },
      },
      invalidate: (reason) => {
        if (disposed > 0) return
        onInvalidated(reason)
      },
      resolveNext: (result) => {
        const entry = pending.shift()
        assert.ok(entry !== undefined, `the ${sessionId} source has no pending read to resolve`)
        entry.resolve(result)
      },
    }
    this.states.push(state)
    return state.probe
  }

  sourcesOf(sessionId: string): ProbeInspectorSource[] {
    return this.states.filter(state => state.probe.sessionId === sessionId).map(state => state.probe)
  }
}

function inspectorFactsOf(probe: InspectorProbe): SessionWorkspaceFactsPort {
  return {
    readActivity: async () => [],
    observeActivity: () => inertActivityObservation(),
    followWorkspaces: () => ({
      isCurrent: () => true,
      dispose: () => {},
      [Symbol.asyncIterator]: async function* (): AsyncGenerator<never> {
        await new Promise<void>(() => {})
      },
    }),
    openInspector: (sessionId, onInvalidated) => probe.open(sessionId, onInvalidated),
  }
}

function exactTitleFacts(
  readTitle: () => string | null,
  /** Test-local capture of the REAL source invalidation callback, so a
   *  controlled title source can report its own change exactly like the
   *  production exact source does on a Host title event. */
  captureInvalidate?: (invalidate: (reason: import('../../src/runtime/session-workspace-facts-port.ts').InspectorInvalidation) => void) => void,
): SessionWorkspaceFactsPort {
  return {
    readActivity: async () => [],
    observeActivity: () => inertActivityObservation(),
    followWorkspaces: () => ({
      isCurrent: () => true,
      dispose: () => {},
      [Symbol.asyncIterator]: async function* (): AsyncGenerator<never> {
        await new Promise<void>(() => {})
      },
    }),
    openInspector: (sessionId, onInvalidate) => {
      captureInvalidate?.(onInvalidate)
      return {
      read: async () => {
        const title = readTitle()
        return {
          kind: 'ready',
          data: {
            sessionId,
            asOfSeq: 0,
            titleKnown: true,
            ...(title === null ? {} : { title }),
          },
        }
      },
      dispose: () => {},
      }
    },
  }
}

async function selectExact(probe: PresentationProbe, sessionId: string): Promise<void> {
  probe.requests[0]!.onInspectorSelection?.({ sessionId, origin: 'browse' })
  await waitUntil('the exact Inspector title is ready', () =>
    probe.latest()?.inspector?.state === 'ready'
    && probe.latest()?.inspector?.sessionId === sessionId)
}

function inspectorData(sessionId: string, turns: number, asOfSeq = turns): SessionInspectorData {
  return {
    sessionId,
    asOfSeq,
    stats: {
      turns,
      steps: turns,
      llmMs: 10,
      toolMs: 0,
    },
  }
}

async function inspectorOwner(
  t: { after(fn: () => unknown): void },
  probe: InspectorProbe,
  options: {
    readonly presentation?: PresentationProbe
    readonly rows?: readonly SessionSummary[]
    readonly facts?: SessionWorkspaceFactsPort
  } = {},
): Promise<{
  readonly presentation: PresentationProbe
  readonly owner: ReturnType<typeof createSessionBrowserReadOwner>
  readonly request: SessionBrowserPanelRequest
  setRows(rows: readonly SessionSummary[]): void
}> {
  const presentation = options.presentation ?? new PresentationProbe()
  let rows: SessionSummary[] = [...(options.rows ?? [row(INS_A), row(INS_B), row(INS_C)])]
  const { owner, diag } = ownerFor(presentation, reader({ list: async () => rows }), {
    ...(options.facts === undefined
      ? { sessionWorkspaceFacts: inspectorFactsOf(probe) }
      : { sessionWorkspaceFacts: options.facts }),
  })
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('the Inspector owner roster', () =>
    presentation.latest()?.rows.some(entry => entry.id === INS_A) === true)
  return {
    presentation,
    owner,
    request: presentation.requests[0]!,
    setRows: (next) => { rows = [...next] },
  }
}

test('INS-O1 a settled selection is ONE read after the debounce; rapid moves coalesce and same-id repaint is inert', async (t) => {
  const probe = new InspectorProbe()
  const h = await inspectorOwner(t, probe)
  await delay(INS_DEBOUNCE_MS + 50)
  assert.equal(probe.states.length, 0, 'no selection means zero Inspector sources and zero reads')

  h.request.onInspectorSelection!(browse(INS_A))
  h.request.onInspectorSelection!(browse(INS_B))
  await delay(50)
  h.request.onInspectorSelection!(browse(INS_C))
  await waitUntil('the final selected read', () => probe.sourcesOf(INS_C)[0]?.reads === 1)
  assert.equal(probe.sourcesOf(INS_A)[0]?.reads ?? 0, 0, 'the superseded A never reads')
  assert.equal(probe.sourcesOf(INS_B)[0]?.reads ?? 0, 0, 'the superseded B never reads')
  assert.equal(probe.sourcesOf(INS_A)[0]?.disposed, 1, 'each superseded source is released once')
  assert.equal(probe.sourcesOf(INS_B)[0]?.disposed, 1)
  await waitUntil('the loading Inspector cut', () => h.presentation.latest()?.inspector?.state === 'loading')

  probe.states.find(state => state.probe.sessionId === INS_C)!.resolveNext({
    kind: 'ready',
    data: inspectorData(INS_C, 1),
  })
  await waitUntil('the exact selected Inspector cut', () =>
    h.presentation.latest()?.inspector?.state === 'ready'
    && (h.presentation.latest()?.inspector as { data?: SessionInspectorData }).data?.stats?.turns === 1)
  const reads = probe.sourcesOf(INS_C)[0]!.reads
  h.request.onInspectorSelection!(browse(INS_C))
  await delay(INS_DEBOUNCE_MS + 50)
  assert.equal(probe.sourcesOf(INS_C)[0]!.reads, reads, 'a same-id repaint never starts a second read')
  assert.equal(probe.sourcesOf(INS_C).length, 1, 'a same-id repaint never recreates the source')

  h.request.onInspectorSelection!(undefined)
  await waitUntil('the cleared Inspector state', () => h.presentation.latest()?.inspector === undefined)
  assert.equal(probe.sourcesOf(INS_C)[0]!.disposed, 1, 'clearing the selection releases the source')
})

test('INS-O2 A→B→A keeps ONE physical flight; only the latest A read commits', async (t) => {
  const probe = new InspectorProbe()
  const h = await inspectorOwner(t, probe)
  h.request.onInspectorSelection!(browse(INS_A))
  await waitUntil('the first A read', () => probe.sourcesOf(INS_A)[0]?.reads === 1)

  h.request.onInspectorSelection!(browse(INS_B))
  await delay(20)
  h.request.onInspectorSelection!(browse(INS_A))
  await delay(INS_DEBOUNCE_MS + 70)
  assert.equal(probe.sourcesOf(INS_A).length, 2, 'A→B→A opens a fresh A source')
  assert.equal(probe.sourcesOf(INS_B)[0]!.reads, 0, 'the B intent never becomes a read while A is unsettled')
  assert.equal(probe.sourcesOf(INS_A)[1]!.reads, 0, 'the new A read waits for the unsettled physical slot')
  assert.equal(probe.maxActive, 1, 'at most ONE physical Inspector read is ever in flight')

  // The OLD A promise settles after its source/epoch is gone: it must not paint.
  probe.states.find(state => state.probe.sessionId === INS_A)!.resolveNext({
    kind: 'ready',
    data: inspectorData(INS_A, 99),
  })
  await waitUntil('the latest A read after the old settle', () => probe.sourcesOf(INS_A)[1]!.reads === 1)
  const latest = probe.states.filter(state => state.probe.sessionId === INS_A).at(-1)!
  latest.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 2) })
  await waitUntil('the latest A cut', () =>
    h.presentation.latest()?.inspector?.state === 'ready'
    && (h.presentation.latest()?.inspector as { data?: SessionInspectorData }).data?.stats?.turns === 2)
  assert.equal(probe.maxActive, 1, 'the trailing read reused the ONE physical slot')
})

test('INS-O3 same-source changes coalesce ONE trailing read and a source replacement revokes the old cut', async (t) => {
  const probe = new InspectorProbe()
  const h = await inspectorOwner(t, probe)
  h.request.onInspectorSelection!(browse(INS_A))
  await waitUntil('the first exact read', () => probe.sourcesOf(INS_A)[0]?.reads === 1)
  probe.states[0]!.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 1) })
  await waitUntil('the first exact cut', () => h.presentation.latest()?.inspector?.state === 'ready')

  const source = probe.states[0]!
  source.invalidate('changed')
  source.invalidate('changed')
  await waitUntil('the refreshing cut', () =>
    (h.presentation.latest()?.inspector as { refreshing?: boolean } | undefined)?.refreshing === true)
  await waitUntil('the ONE trailing read', () => source.probe.reads === 2)
  await delay(INS_DEBOUNCE_MS + 50)
  assert.equal(source.probe.reads, 2, 'two relevant changes coalesce into exactly one trailing read')
  source.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 2) })
  await waitUntil('the fresh trailing cut', () =>
    h.presentation.latest()?.inspector?.state === 'ready'
    && (h.presentation.latest()?.inspector as { data?: SessionInspectorData }).data?.stats?.turns === 2
    && (h.presentation.latest()?.inspector as { refreshing?: boolean }).refreshing === false)

  source.invalidate('source-replaced')
  await waitUntil('the revoked exact cut', () => h.presentation.latest()?.inspector?.state === 'loading')
  await waitUntil('the replacement read', () => source.probe.reads === 3)
  source.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 3) })
  await waitUntil('the re-proved cut', () =>
    h.presentation.latest()?.inspector?.state === 'ready'
    && (h.presentation.latest()?.inspector as { data?: SessionInspectorData }).data?.stats?.turns === 3)
  assert.equal(probe.states.length, 1, 'a source replacement reuses the ONE selected source')

  // The SAME source must keep its invalidation duty after `source-replaced`.
  // A replacement fences the in-flight READ identity; it does not retire the
  // source's future changed/replaced notifications.
  source.invalidate('changed')
  await waitUntil('a post-replacement same-source change', () => source.probe.reads === 4)
  source.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 4) })
  await waitUntil('the post-replacement refreshed cut', () =>
    h.presentation.latest()?.inspector?.state === 'ready'
    && (h.presentation.latest()?.inspector as { data?: SessionInspectorData }).data?.stats?.turns === 4)
  source.invalidate('source-replaced')
  await waitUntil('a second replacement revokes again', () => h.presentation.latest()?.inspector?.state === 'loading')
  await waitUntil('the second replacement read', () => source.probe.reads === 5)
  source.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 5) })
  await waitUntil('the twice-replaced cut', () =>
    h.presentation.latest()?.inspector?.state === 'ready'
    && (h.presentation.latest()?.inspector as { data?: SessionInspectorData }).data?.stats?.turns === 5)
})

test('INS-O3b a re-armed debounce supersedes an earlier due intent while the flight is held', async (t) => {
  const probe = new InspectorProbe()
  const h = await inspectorOwner(t, probe)
  h.request.onInspectorSelection!(browse(INS_A))
  await waitUntil('the held first exact read', () => probe.sourcesOf(INS_A)[0]?.reads === 1)
  const source = probe.states[0]!

  // Expire the first debounce while the physical flight is still held.
  source.invalidate('changed')
  await delay(INS_DEBOUNCE_MS + 40)
  assert.equal(source.probe.reads, 1, 'the expired intent must not start beside the held flight')

  // A newer change at the same source re-arms the ONLY current deadline.
  source.invalidate('changed')
  await delay(40)
  source.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 1) })
  await delay(40)
  assert.equal(source.probe.reads, 1,
    'the old due flag must not dispatch before the latest debounce deadline')
  await waitUntil('the one latest trailing read', () => source.probe.reads === 2)
  source.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 2) })
  await waitUntil('the latest trailing cut', () =>
    (h.presentation.latest()?.inspector as { data?: SessionInspectorData } | undefined)?.data?.stats?.turns === 2)
  await delay(INS_DEBOUNCE_MS + 50)
  assert.equal(source.probe.reads, 2, 'the latest debounce never leaves an extra queued read behind')
})

test('INS-O10 an accepted Search result removal retires the Inspector in the SAME publication', async (t) => {
  const probe = new InspectorProbe()
  const presentation = new PresentationProbe()
  let page: { readonly items: readonly { readonly sessionId: string; readonly snippet: string }[]; readonly hasMore: boolean } = {
    items: [{ sessionId: INS_A, snippet: 'host hit' }],
    hasMore: false,
  }
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [row(INS_A), row(INS_B)],
    search: async () => page,
  }), { sessionWorkspaceFacts: inspectorFactsOf(probe) })
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('the main roster keeps X', () => presentation.latest()?.rows.some(entry => entry.id === INS_A) === true)
  const request = presentation.requests[0]!
  request.onQueryChange('needle')
  await waitUntil('the accepted Host search hit', () =>
    presentation.latest()?.searchState === 'ready'
    && presentation.latest()?.searchResults.some(result => result.row.id === INS_A) === true)
  request.onInspectorSelection!(search(INS_A))
  await waitUntil('the Search Inspector read', () => probe.sourcesOf(INS_A)[0]?.reads === 1)
  probe.states[0]!.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 1) })
  await waitUntil('the Search Inspector cut', () => presentation.latest()?.inspector?.state === 'ready')

  // The same still-legal id changing Browse <-> Search provenance keeps the
  // ONE source and does not gratuitously reopen or re-read.
  request.onInspectorSelection!(browse(INS_A))
  request.onInspectorSelection!(search(INS_A))
  await delay(INS_DEBOUNCE_MS + 40)
  assert.equal(probe.states.length, 1, 'provenance alone never opens a second source')
  assert.equal(probe.states[0]!.probe.reads, 1, 'provenance alone never starts another read')
  assert.equal(presentation.latest()?.inspector?.state, 'ready')

  // Hold a trailing read, then remove the SELECTED HIT from the accepted search
  // while the main roster still lists X. The first publication of the new
  // accepted search state must already carry no stale Inspector cut.
  probe.states[0]!.invalidate('changed')
  await waitUntil('the held trailing read', () => probe.states[0]!.probe.reads === 2)
  page = { items: [], hasMore: false }
  request.onQueryChange('other')
  await waitUntil('the replacement accepted search state', () =>
    presentation.latest()?.searchState === 'ready'
    && presentation.latest()?.searchResults.length === 0)
  assert.equal(presentation.latest()?.inspector, undefined,
    'the accepted search snapshot cannot keep the old X Inspector cut')

  probe.states[0]!.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 9) })
  await delay(50)
  assert.equal(presentation.latest()?.inspector, undefined,
    'a late held read cannot resurrect the removed Search target')
  assert.equal(probe.states[0]!.probe.disposed, 1, 'the removed Search target source is released')
  assert.ok(presentation.latest()?.rows.some(entry => entry.id === INS_A) === true,
    'the main roster still lists X: removal is search-scoped, not roster-scoped')
})

test('INS-O4 a metadata-only roster revision keeps the cut; a removed target clears it and invalidates a late read', async (t) => {
  const probe = new InspectorProbe()
  const h = await inspectorOwner(t, probe)
  h.request.onInspectorSelection!(browse(INS_A))
  await waitUntil('the ready Inspector cut', () => probe.states[0]?.probe.reads === 1)
  probe.states[0]!.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 1) })
  await waitUntil('the published exact cut', () => h.presentation.latest()?.inspector?.state === 'ready')
  const accepted = h.presentation.latest()!.inspector

  h.setRows([row(INS_A, { title: 'renamed' }), row(INS_B), row(INS_C)])
  h.owner.refresh()
  await waitUntil('the metadata roster revision', () => h.presentation.latest()?.rows[0]?.title === 'renamed')
  assert.deepEqual(h.presentation.latest()!.inspector, accepted,
    'an ordinary metadata roster revision never invalidates the selected exact cut')
  assert.equal(probe.states[0]!.probe.reads, 1, 'an ordinary metadata roster revision never re-reads')

  probe.states[0]!.invalidate('changed')
  await waitUntil('a pending trailing read', () => probe.states[0]!.probe.reads === 2)
  h.setRows([row(INS_B), row(INS_C)])
  h.owner.refresh()
  await waitUntil('the removed target cleared', () => h.presentation.latest()?.inspector === undefined)
  probe.states[0]!.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 9) })
  await delay(50)
  assert.equal(h.presentation.latest()?.inspector, undefined,
    'a late read of a removed target never repaints an exact Inspector cut')
  assert.equal(probe.states[0]!.probe.disposed, 1, 'the removed target source is released')
})

test('INS-O4b a quiet blank revokes Browse Inspector while the raw roster row remains', async (t) => {
  const probe = new InspectorProbe()
  const h = await inspectorOwner(t, probe)
  h.request.onInspectorSelection!(browse(INS_A))
  await waitUntil('the ready Browse Inspector cut', () => probe.states[0]?.probe.reads === 1)
  probe.states[0]!.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 1) })
  await waitUntil('the published Browse cut', () => h.presentation.latest()?.inspector?.state === 'ready')

  probe.states[0]!.invalidate('changed')
  await waitUntil('the held trailing read', () => probe.states[0]?.probe.reads === 2)
  h.setRows([row(INS_A, { blank: true }), row(INS_B), row(INS_C)])
  h.owner.refresh()
  await waitUntil('the hidden target cleared', () => h.presentation.latest()?.inspector === undefined)
  assert.ok(h.presentation.latest()?.rows.some(entry => entry.id === INS_A && entry.blank === true) === true,
    'the semantic full roster still contains the now-quiet blank')
  probe.states[0]!.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 9) })
  await delay(50)
  assert.equal(h.presentation.latest()?.inspector, undefined, 'the late cut cannot revive a hidden target')
  assert.equal(probe.states[0]!.probe.disposed, 1, 'the hidden target source is released')
})

test('INS-O5 retire/dispose clears the timer/source and ignores the late settlement', async (t) => {
  const probe = new InspectorProbe()
  const h = await inspectorOwner(t, probe)
  h.request.onInspectorSelection!(browse(INS_A))
  await waitUntil('the pending exact read', () => probe.states[0]?.probe.reads === 1)
  const snapshots = h.presentation.snapshots.length
  h.owner.dispose()
  assert.equal(probe.states[0]!.probe.disposed, 1, 'dispose releases the selected source')
  probe.states[0]!.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 1) })
  await delay(INS_DEBOUNCE_MS + 50)
  assert.equal(h.presentation.snapshots.length, snapshots, 'a late read after retire publishes nothing')
  assert.equal(probe.states[0]!.probe.reads, 1, 'retire starts no replacement read')
})

test('INS-O6 an omitted Inspector capability is a truthful unavailable state with zero reads', async (t) => {
  const presentation = new PresentationProbe()
  const { owner, diag } = ownerFor(presentation, reader({ list: async () => [row(INS_A)] }))
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('the roster without a facts port', () => presentation.latest()?.rows.length === 1)
  presentation.requests[0]!.onInspectorSelection!(browse(INS_A))
  await waitUntil('the unavailable Inspector state', () =>
    presentation.latest()?.inspector?.state === 'unavailable')
  assert.equal(presentation.latest()?.inspector?.sessionId, INS_A)
})

test('INS-O7 a synchronous open-time selection is ignored until the handle and first-ready roster exist', async (t) => {
  class SyncReportingProbe extends PresentationProbe {
    override open(request: SessionBrowserPanelRequest): SessionBrowserPanelHandle {
      const handle = super.open(request)
      // A real renderer may paint during open; the read owner must not admit a
      // read before its handle is installed and its first roster accepted.
      request.onInspectorSelection?.(browse(INS_A))
      return handle
    }
  }
  const probe = new InspectorProbe()
  const presentation = new SyncReportingProbe()
  const h = await inspectorOwner(t, probe, { presentation })
  assert.equal(probe.states.length, 0, 'the open-time report starts no source/read')
  h.request.onInspectorSelection!(browse(INS_A))
  await waitUntil('the post-open selection source', () => probe.sourcesOf(INS_A).length === 1)
})

test('INS-O8 a typed direct resume that closes the panel starts no Inspector read', async (t) => {
  class SyncReportingProbe extends PresentationProbe {
    override open(request: SessionBrowserPanelRequest): SessionBrowserPanelHandle {
      const handle = super.open(request)
      request.onInspectorSelection?.(browse(INS_A))
      return handle
    }
  }
  const probe = new InspectorProbe()
  const presentation = new SyncReportingProbe()
  const { owner, diag } = ownerFor(presentation, reader({ list: async () => [row(INS_A)] }), {
    sessionWorkspaceFacts: inspectorFactsOf(probe),
    onResumeIntent: () => {},
  })
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open({
    directMatch: {
      query: INS_A,
      find: rows => rows.find(entry => entry.id === INS_A),
    },
  })
  await waitUntil('the direct-match close', () => presentation.closed[0] === true)
  await delay(INS_DEBOUNCE_MS + 50)
  assert.equal(probe.states.length, 0, 'a typed direct resume that retires the panel never starts a read')
})

test('a settled selected rename requests ONE coalesced trailing authoritative refresh that re-reconciles Search metadata', async (t) => {
  let listCalls = 0
  const second = deferred<SessionSummary[]>()
  const third = deferred<SessionSummary[]>()
  let searchCalls = 0
  const read = reader({
    list: async () => {
      listCalls += 1
      if (listCalls === 2) return second.promise
      if (listCalls === 3) return third.promise
      return [
        row('session-other', { title: 'sibling' }),
        row('session-sibling', { title: 'sibling docs' }),
        row('session-current', { title: 'old title' }),
      ]
    },
    projectionBatch: async rows => new Map(rows.map(entry => [entry.id, {
      ...(entry.title === undefined ? {} : { title: entry.title }),
    }])),
    // ONE authoritative Host content page for the query: the selected target
    // has an independent content hit, in a known order with a known hasMore.
    search: async () => {
      searchCalls += 1
      return {
        items: [{ sessionId: 'session-other', snippet: 'sibling excerpt' }],
        hasMore: true,
      }
    },
  })
  const probe = new PresentationProbe()
  // The authoritative exact Inspector title follows the real title source.
  let exactTitle: string | null = 'sibling'
  let renameCalls = 0
  let invalidateExact: ((reason: import('../../src/runtime/session-workspace-facts-port.ts').InspectorInvalidation) => void) | undefined
  const { owner, diag } = ownerFor(probe, read, {
    sessionWorkspaceFacts: exactTitleFacts(() => exactTitle, invalidate => { invalidateExact = invalidate }),
    onRenameAdmission: () => ({
      kind: 'editable',
      intent: { kind: 'selected-session-rename-intent' },
    }),
    onRenameSession: async (_intent, rawTitle) => {
      renameCalls += 1
      exactTitle = rawTitle
      // The exact source reports its own same-id change, as the production
      // source does when the Host commits the title event.
      invalidateExact?.('changed')
      return { kind: 'renamed', title: rawTitle, notice: 'Session renamed' }
    },
  })
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open({ initialQuery: 'sibling' })
  await waitUntil('the first roster and its merged Search page are accepted', () =>
    probe.latest()?.rows.some(entry => entry.id === 'session-sibling') === true
    && probe.latest()?.searchState === 'ready'
    && probe.latest()?.searchResults.length === 2)
  assert.equal(listCalls, 1)
  const sourcesOf = () => (probe.latest()?.searchResults ?? []).map(result => [result.row.id, result.source] as const)
  // The settled (ready, not refreshing) exact Inspector title of the selected id.
  const settledInspectorTitle = (sessionId: string): string | null | undefined => {
    const inspector = probe.latest()?.inspector
    if (inspector?.state !== 'ready' || inspector.sessionId !== sessionId || inspector.refreshing) return undefined
    return inspector.data.titleKnown === true ? inspector.data.title ?? null : undefined
  }
  // Before the write: the selected row is Both (metadata + independent content),
  // the sibling is a metadata-only hit; content rank and hasMore are the Host's.
  assert.deepEqual(sourcesOf(), [['session-other', 'Both'], ['session-sibling', 'Metadata']])
  assert.equal(probe.latest()?.hasMore, true)
  const contentOrder = (probe.latest()?.searchResults ?? []).filter(result => result.snippet !== undefined)
    .map(result => [result.row.id, result.snippet])
  const searchesAtStart = searchCalls

  await selectExact(probe, 'session-other')
  assert.equal(settledInspectorTitle('session-other'), 'sibling', 'the selected Inspector cut shows the pre-write authoritative title')
  // A refresh is already in flight when the title settlement arrives.
  owner.refresh()
  await waitUntil('the in-flight refresh starts', () => listCalls === 2)
  const admission = probe.requests[0]!.onRenameAdmission!(
    { sessionId: 'session-other', viewRevision: 1, formatStatus: 'current' },
  )
  assert.equal(admission.kind, 'editable')
  if (admission.kind !== 'editable') assert.fail('read-owner rename admission')
  const outcome = await probe.requests[0]!.onRenameSession!(admission.intent, 'new title')
  assert.deepEqual(outcome, { kind: 'renamed', title: 'new title', notice: 'Session renamed' })
  assert.equal(renameCalls, 1)
  assert.equal(probe.latest()?.query, 'sibling', 'the write never touches the Search query')
  // The in-flight OLD list settles with the OLD title: it must not be read as
  // the post-write authority, and the one trailing refresh still runs.
  second.resolve([
    row('session-other', { title: 'sibling' }),
    row('session-sibling', { title: 'sibling docs' }),
    row('session-current', { title: 'old title' }),
  ])
  await waitUntil('the coalesced trailing refresh starts', () => listCalls === 3)
  // The authoritative post-write list: the renamed row no longer matches the
  // query by title, while a different row now does.
  third.resolve([
    row('session-other', { title: 'new title' }),
    row('session-sibling', { title: 'sibling docs' }),
    row('session-current', { title: 'old title' }),
    row('session-newly-named', { title: 'sibling again' }),
  ])
  await waitUntil('the authoritative new title reaches the open snapshot', () =>
    probe.latest()?.rows.find(entry => entry.id === 'session-other')?.title === 'new title')
  assert.equal(listCalls, 3, 'exactly one trailing refresh; no parallel second read')
  // Search metadata is re-reconciled through the SAME accepted Host content
  // page: the obsolete metadata-only hit for the renamed row is gone (it keeps
  // only its real content hit, downgraded Both -> Content), the surviving
  // metadata hit stays, and a newly matching title appears.
  assert.deepEqual(sourcesOf(), [
    ['session-sibling', 'Metadata'],
    ['session-newly-named', 'Metadata'],
    ['session-other', 'Content'],
  ])
  assert.deepEqual(
    (probe.latest()?.searchResults ?? []).filter(result => result.snippet !== undefined)
      .map(result => [result.row.id, result.snippet]),
    contentOrder,
    'the real Host content rank and excerpt are preserved exactly')
  assert.equal(probe.latest()?.hasMore, true, 'hasMore stays the Host fact')
  assert.equal(probe.latest()?.query, 'sibling')
  // The new accepted roster revision runs the existing roster-change path,
  // which re-reads the SAME Host content page once; there is no extra search
  // beyond that single existing path (no second observer, poll or retry).
  assert.equal(searchCalls, searchesAtStart + 1, 'exactly the existing roster-revision content re-read; no additional search')
  // The selected Inspector re-reads the same id and shows the NEW authoritative
  // title; the old cut never overrides it.
  await waitUntil('the selected Inspector shows the new authoritative title', () =>
    settledInspectorTitle('session-other') === 'new title')
  assert.equal(probe.latest()?.rows.find(entry => entry.id === 'session-current')?.title, 'old title',
    'the unrelated Session keeps its own title')
})

test('a refused rename does not schedule a roster refresh', async (t) => {
  let listCalls = 0
  const read = reader({
    list: async () => {
      listCalls += 1
      return [row('session-other', { title: 'other' })]
    },
  })
  const probe = new PresentationProbe()
  const { owner, diag } = ownerFor(probe, read, {
    sessionWorkspaceFacts: exactTitleFacts(() => 'other'),
    onRenameAdmission: () => ({
      kind: 'editable',
      intent: { kind: 'selected-session-rename-intent' },
    }),
    onRenameSession: async () => ({ kind: 'refused', notice: 'Not renamed · invalid' }),
  })
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('the roster is accepted', () => probe.latest()?.rows.some(entry => entry.id === 'session-other') === true)
  assert.equal(listCalls, 1)
  await selectExact(probe, 'session-other')
  const admission = probe.requests[0]!.onRenameAdmission!(
    { sessionId: 'session-other', viewRevision: 1, formatStatus: 'current' },
  )
  assert.equal(admission.kind, 'editable')
  if (admission.kind !== 'editable') assert.fail('read-owner rename admission')
  const outcome = await probe.requests[0]!.onRenameSession!(admission.intent, 'bad')
  assert.equal(outcome.kind, 'refused')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(listCalls, 1, 'a proven pre-write refusal never triggers a roster read')
})

test('Rename admission refuses an unknown title and never creates an editable witness', async (t) => {
  let admissionCalls = 0
  let renameCalls = 0
  const read = reader({
    list: async () => [row('session-unknown-title')],
    projectionBatch: async () => new Map(),
  })
  const probe = new PresentationProbe()
  const { owner, diag } = ownerFor(probe, read, {
    onRenameAdmission: () => {
      admissionCalls += 1
      return { kind: 'editable', intent: { kind: 'selected-session-rename-intent' } }
    },
    onRenameSession: async () => {
      renameCalls += 1
      return { kind: 'renamed', title: 'x', notice: 'Session renamed' }
    },
  })
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('the unknown-title row is listed', () => probe.latest()?.rows.some(entry => entry.id === 'session-unknown-title') === true)
  const admission = probe.requests[0]!.onRenameAdmission!({
    sessionId: 'session-unknown-title', viewRevision: 1, formatStatus: 'current',
  })
  assert.deepEqual(admission, { kind: 'unavailable', notice: SESSION_RENAME_TITLE_UNAVAILABLE_NOTICE })
  assert.equal(admissionCalls, 1, 'the backend admission was consulted before the title gate')
  assert.equal(renameCalls, 0)
})

test('a display-only title fallback is visible but never becomes an editable title witness', async (t) => {
  const read = reader({
    list: async () => [row('session-display-title', { title: 'cached display title' })],
    projectionBatch: async () => new Map(),
  })
  const probe = new PresentationProbe()
  let renameCalls = 0
  const { owner, diag } = ownerFor(probe, read, {
    onRenameAdmission: () => ({ kind: 'editable', intent: { kind: 'selected-session-rename-intent' } }),
    onRenameSession: async () => {
      renameCalls += 1
      return { kind: 'renamed', title: 'x', notice: 'Session renamed' }
    },
  })
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('the display fallback is painted', () =>
    probe.latest()?.rows.some(entry => entry.id === 'session-display-title' && entry.title === 'cached display title') === true)
  assert.deepEqual(probe.requests[0]!.onRenameAdmission!({
    sessionId: 'session-display-title', viewRevision: 1, formatStatus: 'current',
  }), { kind: 'unavailable', notice: SESSION_RENAME_TITLE_UNAVAILABLE_NOTICE },
  'a non-authoritative label is not an edit admission')
  assert.equal(renameCalls, 0)
})

test('Rename uses a proved empty exact title and a removed target makes the original intent stale', async (t) => {
  let rows = [row('session-empty')]
  let renameCalls = 0
  const read = reader({
    list: async () => rows,
    projectionBatch: async entries => new Map(entries.map(entry => [entry.id, {
      ...(entry.title === undefined ? {} : { title: entry.title }),
    }])),
  })
  const probe = new PresentationProbe()
  let exactTitle: string | null = null
  const { owner, diag } = ownerFor(probe, read, {
    sessionWorkspaceFacts: exactTitleFacts(() => exactTitle),
    onRenameAdmission: () => ({ kind: 'editable', intent: { kind: 'selected-session-rename-intent' } }),
    onRenameSession: async () => {
      renameCalls += 1
      return { kind: 'renamed', title: 'x', notice: 'Session renamed' }
    },
  })
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('the empty-title row is accepted', () =>
    probe.latest()?.rows.some(entry => entry.id === 'session-empty') === true)
  await selectExact(probe, 'session-empty')
  const admission = probe.requests[0]!.onRenameAdmission!({
    sessionId: 'session-empty', viewRevision: 1, formatStatus: 'current',
  })
  assert.equal(admission.kind, 'editable')
  if (admission.kind !== 'editable') assert.fail('empty title admission')
  assert.deepEqual(admission.title, { kind: 'empty' })

  const fresh = probe.requests[0]!.onRenameAdmission!({
    sessionId: 'session-empty', viewRevision: 1, formatStatus: 'current',
  })
  assert.equal(fresh.kind, 'editable')
  if (fresh.kind !== 'editable') assert.fail('fresh title admission')
  rows = []
  owner.refresh()
  await waitUntil('the target leaves the roster', () => (probe.latest()?.rows.length ?? 0) === 0)
  assert.deepEqual(await probe.requests[0]!.onRenameSession!(fresh.intent, 'new'), { kind: 'stale' })
  assert.equal(renameCalls, 0, 'a removed target never reaches the title write')
})

test('the shared read owner admits the exact Fork gesture and refreshes once after a published outcome', async (t) => {
  const probe = new PresentationProbe()
  let listCalls = 0
  const targets: Array<import('../../src/app/command/session-archive-action.ts').SessionForkTarget> = []
  const { owner, diag } = ownerFor(probe, reader({
    list: async () => {
      listCalls += 1
      return [row('session-current'), row('session-other', { title: 'Other session' })]
    },
  }), {
    onForkSession: async (target) => {
      targets.push(target)
      return { kind: 'forked', sessionId: 'session-child', notice: 'Forked · session-child' }
    },
  })
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('the roster is accepted', () =>
    probe.latest()?.rows.some(entry => entry.id === 'session-other') === true)
  const request = probe.requests[0]!
  const target = {
    sessionId: 'session-other',
    viewRevision: 0,
    formatStatus: 'current' as const,
    origin: 'list' as const,
  }
  const outcome = await request.onForkSession!(target, () => true)
  assert.deepEqual(outcome, { kind: 'forked', sessionId: 'session-child', notice: 'Forked · session-child' })
  assert.deepEqual(targets, [target], 'the exact painted target reaches the ONE shared action owner')
  await waitUntil('ONE authoritative roster refresh follows the published child', () => listCalls === 2)
})

test('a Fork gesture whose live seat or query changed can no longer dispatch', async (t) => {
  const probe = new PresentationProbe()
  let releaseLive!: () => void
  const liveGate = new Promise<void>(resolve => { releaseLive = resolve })
  let liveResult: boolean | undefined
  const { owner, diag } = ownerFor(probe, reader({
    list: async () => [row('session-current'), row('session-other', { title: 'Other session' })],
  }), {
    onForkSession: async (_target, liveAdmission) => {
      await liveGate
      liveResult = liveAdmission?.()
      return liveResult === true
        ? { kind: 'forked', sessionId: 'session-child', notice: 'Forked · session-child' }
        : { kind: 'stale' }
    },
  })
  t.after(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('the roster is accepted', () =>
    probe.latest()?.rows.some(entry => entry.id === 'session-other') === true)
  const request = probe.requests[0]!
  const pending = request.onForkSession!({
    sessionId: 'session-other',
    viewRevision: 0,
    formatStatus: 'current',
    origin: 'list',
  }, () => true)
  request.onQueryChange('changed')
  releaseLive()
  assert.deepEqual(await pending, { kind: 'stale' })
  assert.equal(liveResult, false, 'the captured query is re-proved at the real dispatch cut')
})

test('a retired Fork page receives no trailing roster refresh from a late published callback', async (t) => {
  const probe = new PresentationProbe()
  let listCalls = 0
  let releaseFork!: () => void
  const forkGate = new Promise<void>(resolve => { releaseFork = resolve })
  const { owner, diag } = ownerFor(probe, reader({
    list: async () => {
      listCalls += 1
      return [row('session-current'), row('session-other', { title: 'Other session' })]
    },
  }), {
    onForkSession: async () => {
      await forkGate
      return { kind: 'forked', sessionId: 'session-child', notice: 'Forked · session-child' }
    },
  })
  t.after(() => { owner.dispose(); diag.dispose() })
  const handle = owner.open()
  await waitUntil('the roster is accepted', () =>
    probe.latest()?.rows.some(entry => entry.id === 'session-other') === true)
  const request = probe.requests[0]!
  const pending = request.onForkSession!({
    sessionId: 'session-other',
    viewRevision: 0,
    formatStatus: 'current',
    origin: 'list',
  }, () => true)
  handle.close()
  releaseFork()
  assert.equal((await pending).kind, 'forked', 'the published business result is preserved')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(listCalls, 1, 'a retired panel starts no trailing refresh and revives no surface')
})
