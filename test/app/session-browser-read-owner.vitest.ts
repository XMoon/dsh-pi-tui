/** Shared Session Browser read, projection, selection and currentness authority. */
import assert from 'node:assert/strict'
import { test, vi, type TestContext } from 'vitest'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { createSessionBrowserReadOwner } from '../../src/app/command/session-browser-read.ts'
import { SessionBrowserViewOwner } from '../../src/app/command/session-browser-view-owner.ts'
import { WorkspaceArchiveObservation } from '../../src/app/session/workspace-archive-observation.ts'
import { findSessionMatch } from '../../src/tui/pickers/sessions.ts'
import type {
  SessionBrowserPanelHandle,
  SessionBrowserPanelRequest,
  SessionBrowserPresentation,
  SessionBrowserReadSnapshot,
  SessionBrowserResumeIntent,
} from '../../src/app/command/session-browser-presentation.ts'
import type {
  SessionContentSearchFrame,
  SessionContentSearchItem,
  SessionContentSearchPage,
  SessionContentSearchRequestOptions,
  SessionProjectionSummary,
  SessionReader,
  SessionSummary,
} from '../../src/runtime/session-reader-port.ts'
import type {
  SessionInspectorData,
  SessionInspectorReadResult,
  SessionInspectorSource,
  SessionWorkspaceFactsPort,
  WorkspaceEnvironmentFact,
  WorkspaceEnvironmentResource,
  WorkspaceFactsFrame,
} from '../../src/runtime/session-workspace-facts-port.ts'
import type { WorkspaceEnvironmentCheckResult } from '../../src/runtime/session-archive-mutation-port.ts'
import { inertActivityObservation } from '../support/session-workspace-facts-fake.ts'
import { SESSION_RENAME_TITLE_UNAVAILABLE_NOTICE } from '../../src/app/command/session-archive-action.ts'
import { waitUntil } from '../support/tsp-runner-harness.ts'
import type { SessionScope } from '../../src/app/session/scope.ts'
import {
  ScheduleUnavailableError,
  type ScheduleCatalogEntry,
  type SchedulePort,
} from '../../src/runtime/schedule-port.ts'

const DIAG = () => createDiag({ stderrLevel: 'off' })
const row = (id: string, overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  id,
  updatedAt: 100,
  createdAt: 10,
  cwd: '/workspace/project',
  live: false,
  ...overrides,
})

async function* searchPages(page: SessionContentSearchPage | undefined): AsyncIterable<SessionContentSearchFrame> {
  if (page === undefined) {
    yield { type: 'done' as const, available: false, hasMore: false, complete: true }
    return
  }
  if (page.items.length > 0) yield { type: 'matches' as const, items: page.items }
  yield {
    type: 'done' as const,
    available: true,
    hasMore: page.hasMore,
    complete: page.complete,
    ...(page.progressState === undefined ? {} : { progressState: page.progressState }),
  }
}

function reader(overrides: Partial<SessionReader> = {}): SessionReader {
  return {
    list: async () => [],
    projectionBatch: async () => new Map(),
    searchStream: () => searchPages(undefined),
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
    readonly schedule?: SchedulePort
    readonly sessionBrowserView?: SessionBrowserViewOwner
    readonly workspaceArchive?: WorkspaceArchiveObservation
    readonly onUpdateWorkspaceEnvironment?: (
      target: import('../../src/app/command/session-archive-action.ts').WorkspaceFolderTarget,
      environmentId: string,
      resources: readonly WorkspaceEnvironmentResource[],
      liveAdmission?: () => boolean,
    ) => Promise<import('../../src/app/command/session-archive-action.ts').WorkspaceActionOutcome>
    readonly onCheckWorkspaceEnvironmentResources?: (
      resources: readonly WorkspaceEnvironmentResource[],
      signal?: AbortSignal,
    ) => Promise<WorkspaceEnvironmentCheckResult>
    readonly searchRetryMs?: number
    readonly searchRetryMaxMs?: number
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
    ...(options.schedule === undefined ? {} : { schedule: options.schedule }),
    ...(options.sessionBrowserView === undefined ? {} : { sessionBrowserView: options.sessionBrowserView }),
    ...(options.workspaceArchive === undefined ? {} : { workspaceArchive: options.workspaceArchive }),
    ...(options.onUpdateWorkspaceEnvironment === undefined ? {} : { onUpdateWorkspaceEnvironment: options.onUpdateWorkspaceEnvironment }),
    ...(options.onCheckWorkspaceEnvironmentResources === undefined
      ? {}
      : { onCheckWorkspaceEnvironmentResources: options.onCheckWorkspaceEnvironmentResources }),
    ...(options.searchRetryMs === undefined ? {} : { searchRetryMs: options.searchRetryMs }),
    ...(options.searchRetryMaxMs === undefined ? {} : { searchRetryMaxMs: options.searchRetryMaxMs }),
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  owner.open()
  assert.equal(closed, true)
  assert.equal(listCalls, 0)
})

test('listing unavailable, empty, and list failure remain distinct', async (t) => {
  let unavailableSearches = 0
  const unavailable = new PresentationProbe()
  const unavailableOwner = ownerFor(unavailable, reader({
    list: async () => undefined,
    searchStream: async function* () { unavailableSearches++; yield* searchPages(undefined) },
  }))
  t.onTestFinished(() => { unavailableOwner.owner.dispose(); unavailableOwner.diag.dispose() })
  unavailableOwner.owner.open()
  await waitUntil('unavailable listing state', () => unavailable.latest()?.listState === 'unavailable')
  assert.equal(unavailable.latest()?.rows.length, 0)
  unavailable.requests[0]!.onQueryChange('content')
  assert.equal(unavailable.latest()?.searchState, 'idle', 'a query cannot leave content search loading without a list')
  assert.equal(unavailableSearches, 0, 'the unavailable listing has no authorized row corpus to search')

  const empty = new PresentationProbe()
  const emptyOwner = ownerFor(empty, reader({
    list: async () => [],
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
  }))
  t.onTestFinished(() => { emptyOwner.owner.dispose(); emptyOwner.diag.dispose() })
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
    searchStream: async function* () { failedSearches++; yield* searchPages(undefined) },
  }))
  t.onTestFinished(() => { failedOwner.owner.dispose(); failedOwner.diag.dispose() })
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
    searchStream: async function* (query) {
      searchQueries.push(query)
      yield* searchPages({
        items: [
          { sessionId: 'session-content', snippet: 'host excerpt content' },
          { sessionId: 'session-both', snippet: 'host excerpt both' },
          { sessionId: 'session-agent-child', snippet: 'subagent must be excluded' },
          { sessionId: 'session-not-listed', snippet: 'foreign hit must be excluded' },
        ],
        hasMore: true, complete: true,
      })
    },
  })
  const { owner, diag } = ownerFor(presentation, read)
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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

test('local metadata search ranks by relevance before Host content-only hits and keeps snippets in place', async (t) => {
  const presentation = new PresentationProbe()
  const listed = [
    row('session-path', { updatedAt: 50, cwd: '/workspace/compact' }),
    row('session-subsequence', { updatedAt: 40 }),
    row('session-substring', { updatedAt: 30 }),
    row('session-prefix', { updatedAt: 20 }),
    row('session-content-only', { updatedAt: 10 }),
  ]
  const titles: Record<string, string> = {
    'session-path': 'Other path',
    'session-subsequence': 'c-o-m-p-a-c-t',
    'session-substring': 'My compact tool',
    'session-prefix': 'Compact session',
    'session-content-only': 'Unrelated title',
  }
  const read = reader({
    list: async () => listed,
    projectionBatch: async (batch) => new Map(batch.map((item) => [item.id, { title: titles[item.id] ?? 'Other' }])),
    searchStream: async function* () { yield* searchPages({
      items: [
        { sessionId: 'session-content-only', snippet: 'host content excerpt' },
        { sessionId: 'session-substring', snippet: 'host both excerpt' },
      ],
      hasMore: false, complete: true,
    }) },
  })
  const { owner, diag } = ownerFor(presentation, read)
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('projection enrichment', () =>
    presentation.latest()?.rows.some((entry) => entry.id === 'session-prefix' && entry.title === 'Compact session') === true)
  presentation.requests[0]!.onQueryChange('comp')
  await waitUntil('merged Host search page', () =>
    presentation.latest()?.searchState === 'ready'
    && presentation.latest()?.searchResults.some((result) => result.row.id === 'session-content-only') === true)
  const results = presentation.latest()!.searchResults
  assert.deepEqual(results.map((result) => [result.row.id, result.source]), [
    ['session-prefix', 'Metadata'],
    ['session-substring', 'Both'],
    ['session-subsequence', 'Metadata'],
    ['session-path', 'Metadata'],
    ['session-content-only', 'Content'],
  ])
  assert.equal(results[1]?.snippet, 'host both excerpt', 'the duplicate Session keeps its metadata position and gains the snippet')
  assert.equal(results[4]?.snippet, 'host content excerpt')
})

test('a blank-only roster revision prunes accepted search without projection/search IO', async (t) => {
  const presentation = new PresentationProbe()
  let rows = [row('session-target', { title: 'Needle target', blank: false }), row('session-other')]
  let projectionCalls = 0
  let searchCalls = 0
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => rows,
    projectionBatch: async () => { projectionCalls += 1; return new Map() },
    searchStream: async function* () {
      searchCalls += 1
      yield* searchPages({ items: [{ sessionId: 'session-target', snippet: 'needle excerpt' }], hasMore: false, complete: true })
    },
  }))
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  owner.open({ directMatch: { query: 'session-target', find: findSessionMatch } })
  await waitUntil('the explicit hidden-id direct match', () => intents.length === 1)
  assert.equal(intents[0]?.sessionId, 'session-target')
  assert.equal(intents[0]?.source, 'direct')
})

test('Host content search is canonical, debounced, and canceled with its panel', async (t) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  t.onTestFinished(() => { vi.useRealTimers() })
  const presentation = new PresentationProbe()
  const searchQueries: string[] = []
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [row('session-needle')],
    searchStream: async function* (query) {
      searchQueries.push(query)
      yield* searchPages({ items: [], hasMore: false, complete: true })
    },
  }))
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  const handle = owner.open()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(presentation.latest()?.listState, 'ready')
  const request = presentation.requests[0]!
  request.onQueryChange('   ')
  await vi.advanceTimersByTimeAsync(250)
  assert.equal(presentation.latest()?.query, '')
  assert.deepEqual(searchQueries, [], 'a whitespace-only edit admits no Host read')
  request.onQueryChange(' \tNeedle\0 \t')
  assert.equal(presentation.latest()?.query, 'Needle')
  await vi.advanceTimersByTimeAsync(249)
  assert.deepEqual(searchQueries, [], 'the Host query waits for the full debounce')
  request.onQueryChange('Needle ')
  assert.deepEqual(searchQueries, [], 'an equivalent canonical edit does not restart the timer')
  await vi.advanceTimersByTimeAsync(1)
  assert.deepEqual(searchQueries, ['Needle'], 'the Host receives one clean canonical query')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(presentation.latest()?.searchState, 'ready')
  request.onQueryChange('Needle ')
  await vi.advanceTimersByTimeAsync(250)
  assert.deepEqual(searchQueries, ['Needle'], 'a settled identical canonical query does not restart')
  request.onQueryChange('later')
  handle.close()
  await vi.advanceTimersByTimeAsync(250)
  assert.deepEqual(searchQueries, ['Needle'], 'closing cancels the pending query timer')
})

test('Resume intent stays scoped to a listed non-current row and captured subject', async (t) => {
  const presentation = new PresentationProbe()
  const intents: SessionBrowserResumeIntent[] = []
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [row('session-current'), row('session-other')],
  }), { onResumeIntent: (intent) => intents.push(intent) })
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  t.onTestFinished(() => { vi.useRealTimers() })
  const presentation = new PresentationProbe()
  const intents: SessionBrowserResumeIntent[] = []
  const searchQueries: string[] = []
  let listCalls = 0
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => {
      listCalls += 1
      return [row('session-alpha-first-main'), row('session-alpha-second-main')]
    },
    searchStream: async function* (query) {
      searchQueries.push(query)
      yield* searchPages({ items: [], hasMore: false, complete: true })
    },
  }), { onResumeIntent: (intent) => intents.push(intent) })
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  const handle = owner.open({ directMatch: { query: 'session-al', find: findSessionMatch } })

  assert.deepEqual(await handle.settlement, { kind: 'ready' })
  assert.deepEqual(intents, [], 'two main rows share the prefix: nothing is resumed')
  assert.equal(presentation.closed[0], false, 'the same Browser stays open on the ambiguous query')
  assert.deepEqual(presentation.initialQueries.filter((query) => query !== undefined), ['session-al'])
  assert.equal(presentation.latest()?.query, 'session-al', 'the original text is the search query')
  await vi.advanceTimersByTimeAsync(249)
  assert.deepEqual(searchQueries, [], 'the Host content search still waits for its debounce')
  await vi.advanceTimersByTimeAsync(1)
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
    searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
  }))
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
      searchStream: mode === 'unavailable'
        ? async function* () { yield* searchPages(undefined) }
        : async function* () { throw new Error('search failed') },
    }))
    t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  const calls: Array<{ query: string; signal: AbortSignal; result: ReturnType<typeof deferred<{ items: { sessionId: string; snippet: string }[]; hasMore: boolean; complete: boolean }>> }> = []
  const read = reader({
    list: async () => [row('session-alpha'), row('session-beta')],
    searchStream: async function* (query, signal) {
      assert.ok(signal)
      const result = deferred<{ items: { sessionId: string; snippet: string }[]; hasMore: boolean; complete: boolean }>()
      calls.push({ query, signal, result })
      yield* searchPages(await result.promise)
    },
  })
  const { owner, diag } = ownerFor(presentation, read)
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  const handle = owner.open()
  await waitUntil('initial list', () => presentation.latest()?.listState === 'ready')
  presentation.requests[0]!.onQueryChange('alpha')
  await waitUntil('first search starts', () => calls.length === 1)
  presentation.requests[0]!.onQueryChange('beta')
  assert.equal(calls[0]!.signal.aborted, true)
  await waitUntil('second search starts', () => calls.length === 2)
  calls[0]!.result.resolve({ items: [{ sessionId: 'session-alpha', snippet: 'stale' }], hasMore: false, complete: true })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(presentation.latest()?.query, 'beta')
  assert.equal(presentation.latest()?.searchState, 'loading')
  calls[1]!.result.resolve({ items: [{ sessionId: 'session-beta', snippet: 'current' }], hasMore: false, complete: true })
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
    readonly result: ReturnType<typeof deferred<{ items: { sessionId: string; snippet: string }[]; hasMore: boolean; complete: boolean }>>
  }> = []
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [row('session-search-result')],
    searchStream: async function* (_query, signal) {
      assert.ok(signal)
      const result = deferred<{ items: { sessionId: string; snippet: string }[]; hasMore: boolean; complete: boolean }>()
      calls.push({ signal, result })
      yield* searchPages(await result.promise)
    },
  }))
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })

  const first = owner.open()
  await waitUntil('first search panel list', () => presentation.latest(0)?.listState === 'ready')
  presentation.requests[0]!.onQueryChange('needle')
  await waitUntil('first Host search starts', () => calls.length === 1)
  const firstBeforeClose = presentation.latest(0)
  first.close()
  assert.equal(calls[0]!.signal.aborted, true)
  calls[0]!.result.resolve({ items: [{ sessionId: 'session-search-result', snippet: 'late close page' }], hasMore: false, complete: true })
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
  calls[1]!.result.resolve({ items: [{ sessionId: 'session-search-result', snippet: 'late dispose page' }], hasMore: false, complete: true })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
    readonly result: ReturnType<typeof deferred<{ items: { sessionId: string; snippet: string }[]; hasMore: boolean; complete: boolean }>>
  }> = []
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [row('session-search-result')],
    searchStream: async function* (_query, signal) {
      assert.ok(signal)
      const result = deferred<{ items: { sessionId: string; snippet: string }[]; hasMore: boolean; complete: boolean }>()
      calls.push({ signal, result })
      yield* searchPages(await result.promise)
    },
  }))
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })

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

  calls[0]!.result.resolve({ items: [{ sessionId: 'session-search-result', snippet: 'stale panel page' }], hasMore: false, complete: true })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(presentation.latest(0), oldPanelSnapshot)
  assert.equal(presentation.latest(1), newPanelSnapshot, 'the old panel cannot publish into its replacement')
  assert.deepEqual(presentation.latest(1)?.searchResults, [])

  calls[1]!.result.resolve({ items: [{ sessionId: 'session-search-result', snippet: 'current panel page' }], hasMore: false, complete: true })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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

test('a direct resume accepts the intent but the resume settlement carries the real switch outcome', async (t) => {
  const presentation = new PresentationProbe()
  let settleResume!: (outcome: import('../../src/app/command/session-browser-read.ts').SessionBrowserResumeSettlement) => void
  const { owner, diag } = ownerFor(presentation, reader({ list: async () => [row('session-target')] }), {
    onResumeIntent: (_intent, _scope, settle) => { settleResume = settle },
  })
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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

test('a failed resume attempt re-enables the panel and each intent settles independently', async (t) => {
  const presentation = new PresentationProbe()
  const settles: Array<(outcome: import('../../src/app/command/session-browser-read.ts').SessionBrowserResumeSettlement) => void> = []
  const { owner, diag } = ownerFor(presentation, reader({ list: async () => [row('session-target'), row('session-other')] }), {
    onResumeIntent: (_intent, _scope, settle) => { settles.push(settle) },
  })
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  const diag = DIAG()
  const owner = createSessionBrowserReadOwner({
    reader: reader(),
    presentation,
    captureSubject: () => captured(),
    diag,
    sessionWorkspaceFacts: facts,
  })
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  owner.open()
  assert.equal(observations.length, 1, 'opening starts exactly ONE observation')
  owner.refresh()
  assert.equal(observations[0]!.refreshed, 1, 'the explicit refresh retries only currently admissible targets')
  assert.equal(observations[0]!.disposed, 0, 'the explicit refresh keeps the one observation alive')
  assert.equal(observations.length, 1, 'the refresh does not recreate a cold scanner')
})

test('projection covers the complete main roster once per refresh and rejects an older chain', async (t) => {
  const presentation = new PresentationProbe()
  const listed = Array.from({ length: 250 }, (_, index) => row(`session-row-${String(index).padStart(2, '0')}`, { updatedAt: 1_000 - index }))
  const child = row('session-subagent', { origin: 'subagent' })
  let listRows = [child, ...listed]
  const calls: string[][] = []
  const held: Array<() => void> = []
  let holdNext = false
  let revision = 0
  const read = reader({
    list: async () => listRows,
    projectionBatch: async (batch) => {
      calls.push(batch.map(item => item.id))
      const readRevision = revision
      const stale = holdNext
      if (holdNext) {
        holdNext = false
        await new Promise<void>((resolve) => { held.push(resolve) })
      }
      return new Map(batch.map(item => [item.id, {
        title: stale ? `STALE ${item.id}` : `Fresh ${readRevision} ${item.id}`,
        preset: 'reviewer',
      }]))
    },
  })
  const { owner, diag } = ownerFor(presentation, read)
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  const assertCoverage = async (expected: readonly SessionSummary[]) => {
    await waitUntil('every authoritative main row has its accepted projection', () =>
      presentation.latest()?.rows.length === expected.length
      && presentation.latest()?.rows.every(entry => entry.title === `Fresh ${revision} ${entry.id}` && entry.preset === 'reviewer') === true)
    assert.deepEqual(calls.flat(), expected.map(entry => entry.id), 'the chain reads all main rows exactly once, never a subagent')
    assert.ok(calls.length > 1, 'the large roster remains progressively enriched')
  }
  owner.open()
  await assertCoverage(listed)

  calls.length = 0
  revision++
  owner.refresh()
  await assertCoverage(listed)

  calls.length = 0
  revision++
  const extra = row('session-new', { updatedAt: 2_000 })
  listRows = [child, extra, ...listed]
  owner.refresh()
  await assertCoverage([extra, ...listed])

  calls.length = 0
  holdNext = true
  owner.refresh()
  try {
    await waitUntil('the held older refresh starts', () => held.length === 1)
    calls.length = 0
    revision++
    owner.refresh()
    await assertCoverage([extra, ...listed])
  } finally {
    held.splice(0).forEach(release => { release() })
  }
  // The released promise's continuation runs before the next immediate.
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(presentation.latest()?.rows.every(entry => entry.title === `Fresh ${revision} ${entry.id}`),
    'the retired read cannot overwrite or continue the accepted chain')
  assert.deepEqual(calls.flat(), [extra, ...listed].map(entry => entry.id))
})

// Selected Inspector lifecycle

const INS_A = 'session-a'
const INS_B = 'session-b'
const INS_C = 'session-c'
const INS_DEBOUNCE_MS = 150

const browse = (sessionId: string) => ({ sessionId, origin: 'browse' as const })
const search = (sessionId: string) => ({ sessionId, origin: 'search' as const })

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
  t: TestContext,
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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

test('rapid selection changes read only the final target after its own debounce; repeated selection is inert', async (t) => {
  const probe = new InspectorProbe()
  const h = await inspectorOwner(t, probe)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  t.onTestFinished(() => { vi.useRealTimers() })
  assert.equal(probe.states.length, 0, 'no selection has no Inspector source')
  h.request.onInspectorSelection!(browse(INS_A))
  h.request.onInspectorSelection!(browse(INS_B))
  await vi.advanceTimersByTimeAsync(50)
  h.request.onInspectorSelection!(browse(INS_C))
  await vi.advanceTimersByTimeAsync(INS_DEBOUNCE_MS - 1)
  assert.equal(probe.maxActive, 0, 'no earlier deadline can admit the final selection')
  await vi.advanceTimersByTimeAsync(1)
  assert.equal(probe.sourcesOf(INS_C)[0]?.reads, 1)
  assert.equal(probe.sourcesOf(INS_A)[0]?.reads, 0)
  assert.equal(probe.sourcesOf(INS_B)[0]?.reads, 0)
  assert.equal(probe.sourcesOf(INS_A)[0]?.disposed, 1)
  assert.equal(probe.sourcesOf(INS_B)[0]?.disposed, 1)
  assert.equal(h.presentation.latest()?.inspector?.state, 'loading')
  probe.states.find(state => state.probe.sessionId === INS_C)!.resolveNext({ kind: 'ready', data: inspectorData(INS_C, 1) })
  await vi.advanceTimersByTimeAsync(0)
  const accepted = h.presentation.latest()?.inspector
  assert.equal(accepted?.state, 'ready')
  if (accepted?.state !== 'ready') assert.fail('expected the selected cut')
  assert.equal(accepted.data.stats?.turns, 1)
  h.request.onInspectorSelection!(browse(INS_C))
  await vi.advanceTimersByTimeAsync(INS_DEBOUNCE_MS)
  assert.equal(probe.sourcesOf(INS_C)[0]?.reads, 1)
  assert.equal(probe.sourcesOf(INS_C).length, 1)
  h.request.onInspectorSelection!(undefined)
  await vi.advanceTimersByTimeAsync(0)
  assert.equal(h.presentation.latest()?.inspector, undefined)
  assert.equal(probe.sourcesOf(INS_C)[0]?.disposed, 1)
})

test('A→B→A keeps one physical flight; only the latest A read commits', async (t) => {
  const probe = new InspectorProbe()
  const h = await inspectorOwner(t, probe)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  t.onTestFinished(() => { vi.useRealTimers() })
  h.request.onInspectorSelection!(browse(INS_A))
  await vi.advanceTimersByTimeAsync(INS_DEBOUNCE_MS)
  assert.equal(probe.sourcesOf(INS_A)[0]?.reads, 1)
  h.request.onInspectorSelection!(browse(INS_B))
  h.request.onInspectorSelection!(browse(INS_A))
  await vi.advanceTimersByTimeAsync(INS_DEBOUNCE_MS)
  assert.equal(probe.sourcesOf(INS_A).length, 2)
  assert.equal(probe.sourcesOf(INS_B)[0]!.reads, 0)
  assert.equal(probe.sourcesOf(INS_A)[1]!.reads, 0)
  assert.equal(probe.maxActive, 1)
  probe.states[0]!.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 99) })
  await vi.advanceTimersByTimeAsync(0)
  assert.equal(probe.sourcesOf(INS_A)[1]!.reads, 1)
  assert.equal(h.presentation.latest()?.inspector?.state, 'loading', 'the retired A cut is never published')
  probe.states.at(-1)!.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 2) })
  await vi.advanceTimersByTimeAsync(0)
  const accepted = h.presentation.latest()?.inspector
  assert.equal(accepted?.state, 'ready')
  if (accepted?.state !== 'ready') assert.fail('expected the latest A cut')
  assert.equal(accepted.data.stats?.turns, 2)
  assert.equal(probe.maxActive, 1)
})

test('same-source changes coalesce one trailing read; repeated source replacement revokes the old cut without losing future invalidation', async (t) => {
  const probe = new InspectorProbe()
  const h = await inspectorOwner(t, probe)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  t.onTestFinished(() => { vi.useRealTimers() })
  h.request.onInspectorSelection!(browse(INS_A))
  await vi.advanceTimersByTimeAsync(INS_DEBOUNCE_MS)
  const source = probe.states[0]!
  assert.equal(source.probe.reads, 1)
  source.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 1) })
  await vi.advanceTimersByTimeAsync(0)
  assert.equal(h.presentation.latest()?.inspector?.state, 'ready')

  source.invalidate('changed')
  source.invalidate('changed')
  await vi.advanceTimersByTimeAsync(0)
  const refreshing = h.presentation.latest()?.inspector
  assert.equal(refreshing?.state, 'ready')
  if (refreshing?.state !== 'ready') assert.fail('expected the retained cut')
  assert.equal(refreshing.refreshing, true)
  assert.equal(refreshing.data.stats?.turns, 1)
  await vi.advanceTimersByTimeAsync(INS_DEBOUNCE_MS * 2)
  assert.equal(source.probe.reads, 2, 'the two invalidations dispatch once')
  source.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 2) })
  await vi.advanceTimersByTimeAsync(0)
  const fresh = h.presentation.latest()?.inspector
  assert.equal(fresh?.state, 'ready')
  if (fresh?.state !== 'ready') assert.fail('expected the refreshed cut')
  assert.equal(fresh.refreshing, false)
  assert.equal(fresh.data.stats?.turns, 2)

  for (const [reason, turns] of [['source-replaced', 3], ['changed', 4], ['source-replaced', 5]] as const) {
    source.invalidate(reason)
    await vi.advanceTimersByTimeAsync(0)
    assert.equal(h.presentation.latest()?.inspector?.state, reason === 'changed' ? 'ready' : 'loading')
    await vi.advanceTimersByTimeAsync(INS_DEBOUNCE_MS)
    assert.equal(source.probe.reads, turns)
    source.resolveNext({ kind: 'ready', data: inspectorData(INS_A, turns) })
    await vi.advanceTimersByTimeAsync(0)
    const accepted = h.presentation.latest()?.inspector
    assert.equal(accepted?.state, 'ready')
    if (accepted?.state !== 'ready') assert.fail('expected the current cut')
    assert.equal(accepted.data.stats?.turns, turns)
  }
  assert.equal(probe.states.length, 1)
})

test('a rearmed debounce supersedes the old due intent while the physical read is held', async (t) => {
  const probe = new InspectorProbe()
  const h = await inspectorOwner(t, probe)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  t.onTestFinished(() => { vi.useRealTimers() })
  h.request.onInspectorSelection!(browse(INS_A))
  await vi.advanceTimersByTimeAsync(INS_DEBOUNCE_MS)
  const source = probe.states[0]!
  assert.equal(source.probe.reads, 1)
  source.invalidate('changed')
  await vi.advanceTimersByTimeAsync(INS_DEBOUNCE_MS)
  assert.equal(source.probe.reads, 1, 'the expired intent cannot dispatch beside the held read')
  source.invalidate('changed')
  await vi.advanceTimersByTimeAsync(40)
  source.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 1) })
  await vi.advanceTimersByTimeAsync(INS_DEBOUNCE_MS - 41)
  assert.equal(source.probe.reads, 1, 'the old due flag cannot dispatch before the new deadline')
  await vi.advanceTimersByTimeAsync(1)
  assert.equal(source.probe.reads, 2)
  source.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 2) })
  await vi.advanceTimersByTimeAsync(INS_DEBOUNCE_MS)
  const accepted = h.presentation.latest()?.inspector
  assert.equal(accepted?.state, 'ready')
  if (accepted?.state !== 'ready') assert.fail('expected the trailing cut')
  assert.equal(accepted.data.stats?.turns, 2)
  assert.equal(source.probe.reads, 2, 'the latest deadline leaves no duplicate read')
})

test('an accepted Search result removal retires the Inspector in the SAME publication', async (t) => {
  const probe = new InspectorProbe()
  const presentation = new PresentationProbe()
  let page: { readonly items: readonly { readonly sessionId: string; readonly snippet: string }[]; readonly hasMore: boolean; readonly complete: boolean } = {
    items: [{ sessionId: INS_A, snippet: 'host hit' }],
    hasMore: false, complete: true,
  }
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [row(INS_A), row(INS_B)],
    searchStream: async function* () { yield* searchPages(page) },
  }), { sessionWorkspaceFacts: inspectorFactsOf(probe) })
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    request.onInspectorSelection!(browse(INS_A))
    request.onInspectorSelection!(search(INS_A))
    await vi.advanceTimersByTimeAsync(INS_DEBOUNCE_MS)
  } finally { vi.useRealTimers() }
  assert.equal(probe.states.length, 1, 'provenance alone never opens a second source')
  assert.equal(probe.states[0]!.probe.reads, 1, 'provenance alone never starts another read')
  assert.equal(presentation.latest()?.inspector?.state, 'ready')

  // Hold a trailing read, then remove the SELECTED HIT from the accepted search
  // while the main roster still lists X. The first publication of the new
  // accepted search state must already carry no stale Inspector cut.
  probe.states[0]!.invalidate('changed')
  await waitUntil('the held trailing read', () => probe.states[0]!.probe.reads === 2)
  page = { items: [], hasMore: false, complete: true }
  request.onQueryChange('other')
  await waitUntil('the replacement accepted search state', () =>
    presentation.latest()?.searchState === 'ready'
    && presentation.latest()?.searchResults.length === 0)
  assert.equal(presentation.latest()?.inspector, undefined,
    'the accepted search snapshot cannot keep the old X Inspector cut')

  probe.states[0]!.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 9) })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(presentation.latest()?.inspector, undefined,
    'a late held read cannot resurrect the removed Search target')
  assert.equal(probe.states[0]!.probe.disposed, 1, 'the removed Search target source is released')
  assert.ok(presentation.latest()?.rows.some(entry => entry.id === INS_A) === true,
    'the main roster still lists X: removal is search-scoped, not roster-scoped')
})

test('a metadata-only roster revision keeps the cut; a removed target clears it and invalidates a late read', async (t) => {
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
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.presentation.latest()?.inspector, undefined,
    'a late read of a removed target never repaints an exact Inspector cut')
  assert.equal(probe.states[0]!.probe.disposed, 1, 'the removed target source is released')
})

test('a quiet blank revokes Browse Inspector while the raw roster row remains', async (t) => {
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
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.presentation.latest()?.inspector, undefined, 'the late cut cannot revive a hidden target')
  assert.equal(probe.states[0]!.probe.disposed, 1, 'the hidden target source is released')
})

test('retire/dispose clears the timer/source and ignores the late settlement', async (t) => {
  const probe = new InspectorProbe()
  const h = await inspectorOwner(t, probe)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  t.onTestFinished(() => { vi.useRealTimers() })
  h.request.onInspectorSelection!(browse(INS_A))
  await vi.advanceTimersByTimeAsync(INS_DEBOUNCE_MS)
  assert.equal(probe.states[0]?.probe.reads, 1)
  probe.states[0]!.invalidate('changed')
  const snapshots = h.presentation.snapshots[0]!.length
  h.owner.dispose()
  assert.equal(probe.states[0]!.probe.disposed, 1, 'dispose releases the selected source')
  probe.states[0]!.resolveNext({ kind: 'ready', data: inspectorData(INS_A, 1) })
  await vi.advanceTimersByTimeAsync(INS_DEBOUNCE_MS)
  assert.equal(h.presentation.snapshots[0]!.length, snapshots, 'a late read after retire publishes nothing')
  assert.equal(probe.states[0]!.probe.reads, 1, 'retire starts no replacement read')
})

test('an omitted Inspector capability is a truthful unavailable state with zero reads', async (t) => {
  const presentation = new PresentationProbe()
  const { owner, diag } = ownerFor(presentation, reader({ list: async () => [row(INS_A)] }))
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('the roster without a facts port', () => presentation.latest()?.rows.length === 1)
  presentation.requests[0]!.onInspectorSelection!(browse(INS_A))
  await waitUntil('the unavailable Inspector state', () =>
    presentation.latest()?.inspector?.state === 'unavailable')
  assert.equal(presentation.latest()?.inspector?.sessionId, INS_A)
})

test('a synchronous open-time selection is ignored until the handle and first-ready roster exist', async (t) => {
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

test('a typed direct resume that closes the panel starts no Inspector read', async (t) => {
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  owner.open({
    directMatch: {
      query: INS_A,
      find: rows => rows.find(entry => entry.id === INS_A),
    },
  })
  await waitUntil('the direct-match close', () => presentation.closed[0] === true)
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
    searchStream: async function* () {
      searchCalls += 1
      yield* searchPages({
        items: [{ sessionId: 'session-other', snippet: 'sibling excerpt' }],
        hasMore: true, complete: true,
      })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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

test('a display-only title fallback is visible but never becomes an editable title witness', async (t) => {
  const read = reader({
    list: async () => [row('session-unknown-title'), row('session-display-title', { title: 'cached display title' })],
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('the display fallback is painted', () =>
    probe.latest()?.rows.some(entry => entry.id === 'session-display-title' && entry.title === 'cached display title') === true)
  assert.deepEqual(probe.requests[0]!.onRenameAdmission!({
    sessionId: 'session-unknown-title', viewRevision: 1, formatStatus: 'current',
  }), { kind: 'unavailable', notice: SESSION_RENAME_TITLE_UNAVAILABLE_NOTICE })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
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

function scheduleProbe(initial: readonly ScheduleCatalogEntry[] = []) {
  const listeners = new Set<() => void>()
  const signals: Array<AbortSignal | undefined> = []
  let read: (signal?: AbortSignal) => Promise<readonly ScheduleCatalogEntry[]> = async () => initial
  const schedule = {
    // The read owner consumes only catalog() and onChanged(); the remaining
    // write members are deliberately absent from this read-only double.
    catalog: (signal?: AbortSignal) => {
      signals.push(signal)
      return read(signal)
    },
    onChanged: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  } as unknown as SchedulePort
  return {
    schedule,
    listeners,
    signals,
    setRead(next: (signal?: AbortSignal) => Promise<readonly ScheduleCatalogEntry[]>): void { read = next },
    emit(): void { for (const listener of [...listeners]) listener() },
  }
}

function scheduleEntry(
  id: string,
  status: ScheduleCatalogEntry['status'],
  target: ScheduleCatalogEntry['target'],
): ScheduleCatalogEntry {
  return {
    id,
    kind: 'daily',
    title: id,
    prompt: `Prompt ${id}`,
    time: '09:00:00',
    timeZone: 'UTC',
    scheduledAt: '2026-01-01T09:00:00.000Z',
    target,
    involvedSessionIds: [],
    status,
  } as unknown as ScheduleCatalogEntry
}

test('settled active fixed-session schedules expose target ids through refresh and fail soft', async (t) => {
  const probe = new PresentationProbe()
  const gate = deferred<readonly ScheduleCatalogEntry[]>()
  const sched = scheduleProbe()
  let reads = 0
  sched.setRead(() => {
    reads += 1
    return reads === 1 ? gate.promise : Promise.resolve([])
  })
  const { owner, diag } = ownerFor(probe, reader({
    list: async () => [row('session-current'), row('session-other')],
  }), { schedule: sched.schedule })
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('the roster is ready while the schedule read is still pending',
    () => probe.latest()?.listState === 'ready')
  assert.equal(sched.listeners.size, 1, 'one schedule subscription is installed for the open')
  assert.equal(probe.latest()?.scheduledSessionIds?.size, 0, 'an unsettled schedule read exposes the empty set')
  gate.resolve([
    scheduleEntry('active-session', 'active', { kind: 'session', sessionId: 'session-target' as never }),
    scheduleEntry('active-new-once', 'active', { kind: 'new_once', sessionId: 'session-once' as never, create: {} }),
    scheduleEntry('active-session-2', 'active', { kind: 'session', sessionId: 'session-other' as never }),
    scheduleEntry('paused-session', 'paused', { kind: 'session', sessionId: 'session-paused' as never }),
    scheduleEntry('ended-session', 'ended', { kind: 'session', sessionId: 'session-ended' as never }),
    scheduleEntry('active-new', 'active', { kind: 'new', create: {} }),
  ])
  await waitUntil('the active fixed-session targets settle', () =>
    probe.latest()?.scheduledSessionIds?.has('session-target') === true)
  assert.deepEqual([...(probe.latest()?.scheduledSessionIds ?? [])].sort(), [
    'session-once', 'session-other', 'session-target',
  ], 'only active fixed-session targets are included')

  // A change-triggered refresh retains the last successful set while pending.
  const second = deferred<readonly ScheduleCatalogEntry[]>()
  sched.setRead((signal) => second.promise.then((value) => {
    signal?.throwIfAborted()
    return value
  }))
  sched.emit()
  assert.equal(sched.signals.length, 2, 'onChanged starts one catalog read')
  assert.equal(probe.latest()?.scheduledSessionIds?.has('session-target'), true,
    'the last successful set stays visible during a refresh')
  // A newer change supersedes the pending read; its late answer is dropped.
  const third = deferred<readonly ScheduleCatalogEntry[]>()
  sched.setRead((signal) => third.promise.then((value) => {
    signal?.throwIfAborted()
    return value
  }))
  sched.emit()
  assert.equal(sched.signals.length, 3)
  assert.equal(sched.signals[1]?.aborted, true, 'the superseded read signal is aborted')
  second.resolve([scheduleEntry('stale', 'active', { kind: 'session', sessionId: 'session-stale' as never })])
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(probe.latest()?.scheduledSessionIds?.has('session-stale'), false)
  third.resolve([scheduleEntry('next', 'active', { kind: 'session', sessionId: 'session-next' as never })])
  await waitUntil('the newest read replaces the set', () =>
    probe.latest()?.scheduledSessionIds?.has('session-next') === true)
  assert.equal(probe.latest()?.scheduledSessionIds?.size, 1)

  // An unavailable or failed read is fail-soft: empty set, no notification,
  // and the session list stays ready.
  sched.setRead(async () => { throw new ScheduleUnavailableError('schedule unavailable') })
  sched.emit()
  await waitUntil('ScheduleUnavailableError clears the set', () =>
    probe.latest()?.scheduledSessionIds?.size === 0)
  assert.equal(probe.latest()?.listState, 'ready')
  assert.equal(probe.latest()?.listError, undefined)
  assert.deepEqual(probe.notifications, [])
  sched.setRead(async () => [scheduleEntry('recovered', 'active', { kind: 'session', sessionId: 'session-recovered' as never })])
  sched.emit()
  await waitUntil('a later success recovers the mark', () =>
    probe.latest()?.scheduledSessionIds?.has('session-recovered') === true)
  sched.setRead(async () => { throw new Error('catalog transport failed') })
  sched.emit()
  await waitUntil('a generic read failure also fails soft', () =>
    probe.latest()?.scheduledSessionIds?.size === 0)
  assert.equal(probe.latest()?.listState, 'ready')
  assert.deepEqual(probe.notifications, [])
})

test('disposing the read owner aborts the schedule read and unsubscribes its listener', async (t) => {
  const probe = new PresentationProbe()
  const gate = deferred<readonly ScheduleCatalogEntry[]>()
  const sched = scheduleProbe()
  sched.setRead(() => gate.promise)
  const { owner, diag } = ownerFor(probe, reader({
    list: async () => [row('session-current'), row('session-other')],
  }), { schedule: sched.schedule })
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  owner.open()
  await waitUntil('the roster is accepted', () => probe.latest()?.listState === 'ready')
  await waitUntil('the schedule read is in flight', () => sched.signals.length === 1)
  const signal = sched.signals[0]!
  const snapshotCount = probe.snapshots[0]!.length
  owner.dispose()
  assert.equal(signal.aborted, true, 'the in-flight schedule read is aborted')
  assert.equal(sched.listeners.size, 0, 'the onChanged listener is unsubscribed')
  gate.resolve([scheduleEntry('late', 'active', { kind: 'session', sessionId: 'session-late' as never })])
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(probe.snapshots[0]!.length, snapshotCount, 'a late catalog answer never publishes after dispose')
})

test('a metadata refresh keeps the accepted page visible and a late stale replacement stream never publishes', async (t) => {
  let listCalls = 0
  let searchCalls = 0
  let abortedSecond = false
  const second = deferred<SessionContentSearchPage>()
  const third = deferred<SessionContentSearchPage>()
  const read = reader({
    list: async () => {
      listCalls += 1
      return [
        row('session-a', { title: `Title ${listCalls}` }),
        row('session-b', { title: `Other ${listCalls}` }),
      ]
    },
    searchStream: async function* (_query, signal) {
      searchCalls += 1
      if (searchCalls === 1) {
        yield* searchPages({
          items: [
            { sessionId: 'session-a', snippet: 'rank-1' },
            { sessionId: 'session-b', snippet: 'rank-2' },
          ],
          hasMore: true,
          complete: false,
        })
        return
      }
      if (searchCalls === 2) {
        yield* searchPages(await new Promise<SessionContentSearchPage>((resolve, reject) => {
          signal?.addEventListener('abort', () => {
            abortedSecond = true
            reject(new Error('aborted replacement'))
          }, { once: true })
          second.promise.then(resolve, reject)
        }))
        return
      }
      if (searchCalls === 3) {
        yield* searchPages(await new Promise<SessionContentSearchPage>((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted replacement')), { once: true })
          third.promise.then(resolve, reject)
        }))
        return
      }
      yield* searchPages(undefined)
    },
  })
  const probe = new PresentationProbe()
  const { owner, diag } = ownerFor(probe, read)
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  owner.open({ initialQuery: 'needle' })
  await waitUntil('the accepted roster and search page', () =>
    probe.latest()?.searchState === 'ready' && probe.latest()?.searchResults.length === 2)
  assert.equal(probe.latest()?.hasMore, true)
  assert.equal(probe.latest()?.searchComplete, false)
  const acceptedSnippets = (): readonly string[] =>
    (probe.latest()?.searchResults ?? []).flatMap(result => result.snippet === undefined ? [] : [result.snippet])
  assert.deepEqual(acceptedSnippets(), ['rank-1', 'rank-2'])

  owner.refresh()
  await waitUntil('the metadata refresh starts one replacement search', () =>
    listCalls === 2 && searchCalls === 2)
  assert.equal(probe.latest()?.searchState, 'ready', 'the pure metadata refresh has no visible loading reset')
  assert.equal(probe.latest()?.hasMore, true, 'the accepted hasMore stays during the replacement')
  assert.equal(probe.latest()?.searchComplete, false, 'the accepted completeness stays during the replacement')
  assert.deepEqual(acceptedSnippets(), ['rank-1', 'rank-2'],
    'the accepted rank and snippets stay visible while the replacement is in flight')

  owner.refresh()
  await waitUntil('a newer metadata refresh supersedes the first replacement', () =>
    listCalls === 3 && searchCalls === 3)
  assert.equal(abortedSecond, true, 'the superseded replacement stream is aborted')
  second.resolve({ items: [{ sessionId: 'session-a', snippet: 'stale replacement' }], hasMore: false, complete: true })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(acceptedSnippets(), ['rank-1', 'rank-2'],
    'the late superseded replacement page never publishes')
  assert.equal(probe.latest()?.searchState, 'ready')

  third.resolve({ items: [{ sessionId: 'session-b', snippet: 'fresh replacement' }], hasMore: false, complete: true })
  await waitUntil('the current replacement page publishes', () =>
    probe.latest()?.searchComplete === true && acceptedSnippets().includes('fresh replacement'))
  assert.equal(probe.latest()?.searchState, 'ready')
  assert.equal(probe.latest()?.hasMore, false)
  assert.deepEqual(acceptedSnippets(), ['fresh replacement'])
  assert.equal(searchCalls, 3, 'no extra search beyond the one replacement per metadata change')
})

test('a delayed projection batch settling during a same-text archive switch keeps eligible content hits and the selected Inspector', async (t) => {
  const probe = new InspectorProbe()
  const presentation = new PresentationProbe()
  const projection = deferred<Map<string, SessionProjectionSummary>>()
  const replacement = deferred<SessionContentSearchPage | undefined>()
  let searchCalls = 0
  const read = reader({
    list: async () => [row(INS_A, { title: 'Alpha' }), row(INS_B, { title: 'Beta' })],
    projectionBatch: async () => await projection.promise,
    searchStream: async function* () {
      searchCalls += 1
      if (searchCalls === 1) {
        yield* searchPages({
          items: [
            { sessionId: INS_A, snippet: 'eligible content hit' },
            { sessionId: INS_B, snippet: 'archived content hit' },
          ],
          hasMore: true,
          complete: false,
        })
        return
      }
      yield* searchPages(await replacement.promise)
    },
  })
  const baseFacts = inspectorFactsOf(probe)
  const facts: SessionWorkspaceFactsPort = {
    ...baseFacts,
    followWorkspaces: () => ({
      isCurrent: () => true,
      dispose: () => {},
      [Symbol.asyncIterator]: async function* () {
        yield {
          type: 'baseline' as const,
          items: [{
            workspaceId: 'ws-a',
            path: '/workspace/project',
            title: 'Workspace',
            sessionIds: [INS_A, INS_B],
          }],
          archivedSessionIds: [INS_B],
          pinnedSessionIds: [],
        }
        await new Promise<void>(() => {})
      },
    }),
  }
  const archiveController = new AbortController()
  const archiveDiag = createDiag({ stderrLevel: 'off' })
  const observation = new WorkspaceArchiveObservation({
    facts,
    signal: archiveController.signal,
    diag: archiveDiag,
  })
  observation.start()
  const view = new SessionBrowserViewOwner()
  view.setFilter('show')
  const { owner, diag } = ownerFor(presentation, read, {
    sessionWorkspaceFacts: facts,
    workspaceArchive: observation,
    sessionBrowserView: view,
  })
  t.onTestFinished(() => {
    archiveController.abort()
    observation.dispose()
    archiveDiag.dispose()
    owner.dispose()
    diag.dispose()
  })
  owner.open()
  await waitUntil('the known archive baseline and held projection roster are accepted', () =>
    presentation.latest()?.workspace?.baselineProven === true
    && presentation.latest()?.rows.length === 2)
  const request = presentation.requests[0]!
  request.onQueryChange('needle')
  await waitUntil('the Show search returns both content hits', () =>
    searchCalls === 1 && presentation.latest()?.searchState === 'ready'
    && presentation.latest()?.searchResults.length === 2)
  request.onInspectorSelection!(search(INS_A))
  await waitUntil('the selected content-only hit starts its Inspector read', () =>
    probe.sourcesOf(INS_A)[0]?.reads === 1)
  probe.states.find(state => state.probe.sessionId === INS_A)!.resolveNext({
    kind: 'ready',
    data: inspectorData(INS_A, 1),
  })
  await waitUntil('the selected content-only Inspector is ready', () =>
    presentation.latest()?.inspector?.state === 'ready'
    && presentation.latest()?.inspector?.sessionId === INS_A)

  view.setFilter('hide')
  assert.equal(presentation.latest()?.searchState, 'loading')
  assert.deepEqual(presentation.latest()?.searchResults.map(result => [result.row.id, result.source, result.snippet]), [
    [INS_A, 'Content', 'eligible content hit'],
  ], 'the immediate interim projection keeps only the eligible content-only row')
  assert.equal(presentation.latest()?.hasMore, false, 'the old hasMore is withdrawn while the replacement loads')
  assert.equal('searchComplete' in (presentation.latest() ?? {}), false,
    'the old completeness is withdrawn while the replacement loads')
  assert.equal(presentation.latest()?.inspector?.state, 'ready')
  await waitUntil('the hide replacement search starts', () => searchCalls === 2)

  projection.resolve(new Map([
    [INS_A, { title: 'Alpha enriched' }],
    [INS_B, { title: 'Beta enriched' }],
  ]))
  await waitUntil('the delayed projection settles during loading', () =>
    presentation.latest()?.rows.find(row => row.id === INS_A)?.title === 'Alpha enriched'
    && presentation.latest()?.searchResults.length === 1)
  const projected = presentation.latest()!
  assert.equal(projected.searchState, 'loading', 'the delayed projection does not end the loading search state')
  assert.deepEqual(projected.searchResults.map(result => [result.row.id, result.source, result.snippet]), [
    [INS_A, 'Content', 'eligible content hit'],
  ], 'the delayed projection keeps the eligible content-only hit')
  assert.equal(projected.searchResults.some(result => result.row.id === INS_B), false,
    'the delayed projection drops the archived row that Hide excludes')
  assert.equal(projected.inspector?.state, 'ready', 'the selected content-only Inspector survives the projection')
  assert.equal(projected.inspector?.sessionId, INS_A)
  assert.equal(projected.hasMore, false)
  assert.equal('searchComplete' in projected, false)
  assert.equal(searchCalls, 2, 'the delayed projection starts no extra search')

  replacement.resolve({ items: [{ sessionId: INS_A, snippet: 'fresh hide hit' }], hasMore: false, complete: true })
  await waitUntil('the hide replacement settles', () =>
    presentation.latest()?.searchState === 'ready'
    && presentation.latest()?.searchComplete === true
    && presentation.latest()?.searchResults.some(result => result.snippet === 'fresh hide hit') === true)
  assert.deepEqual(presentation.latest()?.searchResults.map(result => [result.row.id, result.snippet]), [
    [INS_A, 'fresh hide hit'],
  ])
  assert.equal(presentation.latest()?.inspector?.state, 'ready')
  assert.equal(presentation.latest()?.inspector?.sessionId, INS_A)
})

function pushableWorkspaceFacts(): {
  readonly port: SessionWorkspaceFactsPort
  push(frame: WorkspaceFactsFrame): void
} {
  const queue: WorkspaceFactsFrame[] = []
  let resolveNext: ((result: IteratorResult<WorkspaceFactsFrame>) => void) | undefined
  let done = false
  const wake = (): void => {
    if (resolveNext === undefined) return
    const next = queue.shift()
    if (next === undefined) return
    const resolve = resolveNext
    resolveNext = undefined
    resolve({ done: false, value: next })
  }
  const handle = {
    isCurrent: () => !done,
    dispose: () => {
      done = true
      resolveNext?.({ done: true, value: undefined })
      resolveNext = undefined
    },
    async *[Symbol.asyncIterator](): AsyncIterator<WorkspaceFactsFrame> {
      while (!done) {
        const queued = queue.shift()
        if (queued !== undefined) {
          yield queued
          continue
        }
        const next = await new Promise<IteratorResult<WorkspaceFactsFrame>>(resolve => { resolveNext = resolve })
        if (next.done === true) return
        yield next.value
      }
    },
  }
  return {
    port: {
      readActivity: async () => [],
      observeActivity: () => inertActivityObservation(),
      followWorkspaces: () => handle,
    },
    push: (frame) => {
      if (done) return
      queue.push(frame)
      wake()
    },
  }
}

test('ReadOwner publishes accepted environment facts and keeps search stable across environment and main-path changes', async (t) => {
  const facts = pushableWorkspaceFacts()
  const archiveController = new AbortController()
  const archiveDiag = createDiag({ stderrLevel: 'off' })
  const observation = new WorkspaceArchiveObservation({
    facts: facts.port,
    signal: archiveController.signal,
    diag: archiveDiag,
  })
  observation.start()
  let searchCalls = 0
  const presentation = new PresentationProbe()
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [row('session-alpha', { title: 'Alpha' })],
    searchStream: async function* () {
      searchCalls += 1
      yield* searchPages({ items: [{ sessionId: 'session-alpha', snippet: 'needle hit' }], hasMore: false, complete: true })
    },
  }), {
    sessionWorkspaceFacts: facts.port,
    workspaceArchive: observation,
  })
  t.onTestFinished(() => {
    owner.dispose()
    diag.dispose()
    archiveController.abort()
    observation.dispose()
    archiveDiag.dispose()
  })
  owner.open()
  const envA: WorkspaceEnvironmentFact = { environmentId: 'env-a', resources: [{ kind: 'dir', path: '/workspace/project' }] }
  facts.push({
    type: 'baseline',
    items: [{
      workspaceId: 'ws-a',
      path: '/workspace/project',
      title: 'Workspace',
      sessionIds: ['session-alpha'],
      defaultEnvironmentId: 'env-a',
    }],
    environments: [envA],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  })
  await waitUntil('the accepted baseline with its environment', () =>
    presentation.latest()?.workspace?.baselineProven === true
    && presentation.latest()?.workspace?.environments?.length === 1)
  assert.deepEqual(presentation.latest()?.workspace?.environments, [envA])
  const request = presentation.requests[0]!
  request.onQueryChange('needle')
  await waitUntil('the initial Host search settles', () =>
    searchCalls === 1 && presentation.latest()?.searchState === 'ready'
    && presentation.latest()?.searchResults.length === 1)

  const envAUpdated: WorkspaceEnvironmentFact = {
    environmentId: 'env-a',
    resources: [{ kind: 'dir', path: '/workspace/project' }, { kind: 'dir', path: '/workspace/project-extra' }],
  }
  facts.push({ type: 'environment', environment: envAUpdated })
  await waitUntil('the environment increment reaches the snapshot', () =>
    presentation.latest()?.workspace?.environments?.[0]?.resources.length === 2)
  assert.deepEqual(presentation.latest()?.workspace?.environments, [envAUpdated])
  assert.equal(searchCalls, 1, 'an environment-only increment never reruns Host search')

  facts.push({
    type: 'upsert',
    workspace: {
      workspaceId: 'ws-a',
      path: '/workspace/moved',
      title: 'Workspace',
      sessionIds: ['session-alpha'],
      defaultEnvironmentId: 'env-a',
    },
  })
  await waitUntil('the moved main directory reaches the accepted snapshot', () =>
    presentation.latest()?.workspace?.facts[0]?.path === '/workspace/moved')
  assert.equal(searchCalls, 1, 'the environment plus main-path upsert never reruns Host search')
  assert.equal(presentation.latest()?.searchState, 'ready')
  assert.equal(presentation.latest()?.searchResults.length, 1)
  assert.deepEqual(presentation.latest()?.workspace?.environments, [envAUpdated])

  facts.push({ type: 'environmentRemoved', environmentId: 'env-a' })
  await waitUntil('the environment removal reaches the snapshot', () =>
    presentation.latest()?.workspace?.environments?.length === 0)
  assert.equal(presentation.latest()?.workspace?.baselineProven, true)
  assert.equal(searchCalls, 1)
})

test('ReadOwner fences environment writes on active-panel admission and merges the check signal with panel close', async (t) => {
  const presentation = new PresentationProbe()
  const resources: readonly WorkspaceEnvironmentResource[] = [{ kind: 'dir', path: '/workspace/next' }]
  const updates: Array<{ readonly environmentId: string; readonly resources: readonly WorkspaceEnvironmentResource[]; readonly live: () => boolean }> = []
  const signals: AbortSignal[] = []
  const { owner, diag } = ownerFor(presentation, reader({
    list: async () => [row('session-alpha')],
  }), {
    onUpdateWorkspaceEnvironment: async (_target, environmentId, nextResources, liveAdmission) => {
      updates.push({ environmentId, resources: nextResources, live: () => liveAdmission?.() === true })
      return { kind: 'environment-updated', workspaceId: 'ws-a', environment: { environmentId, resources: nextResources }, notice: 'Workspace folders updated' }
    },
    onCheckWorkspaceEnvironmentResources: async (_resources, signal) => {
      if (signal === undefined) return { kind: 'unavailable', message: 'missing signal' }
      signals.push(signal)
      return await new Promise<WorkspaceEnvironmentCheckResult>(resolve => {
        if (signal.aborted) {
          resolve({ kind: 'unavailable', message: 'Workspace folder check cancelled' })
          return
        }
        signal.addEventListener('abort', () => resolve({
          kind: 'unavailable',
          message: 'Workspace folder check cancelled',
        }), { once: true })
      })
    },
  })
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  const handle = owner.open()
  await waitUntil('the panel list is ready', () => presentation.latest()?.listState === 'ready')
  const request = presentation.requests[0]!
  const outcome = await request.onUpdateWorkspaceEnvironment!(
    { workspaceId: 'ws-a', viewRevision: 1 },
    'env-a',
    resources,
  )
  assert.equal(outcome.kind, 'environment-updated')
  assert.equal(updates.length, 1)
  assert.equal(updates[0]?.live(), true, 'the wrapped admission is live while the panel is active')

  const external = new AbortController()
  const mergedPending = request.onCheckWorkspaceEnvironmentResources!(resources, external.signal)
  await waitUntil('the wrapped check receives a merged signal', () => signals.length === 1)
  assert.notEqual(signals[0], external.signal, 'the panel controller signal is composed with the caller signal')
  assert.equal(signals[0]?.aborted, false)
  external.abort()
  assert.deepEqual(await mergedPending, { kind: 'unavailable', message: 'Workspace folder check cancelled' })
  assert.equal(signals[0]?.aborted, true, 'caller abort reaches the composed signal')

  const panelPending = request.onCheckWorkspaceEnvironmentResources!(resources)
  await waitUntil('the panel-signal check starts', () => signals.length === 2)
  handle.close()
  assert.deepEqual(await panelPending, { kind: 'unavailable', message: 'Workspace folder check cancelled' })
  assert.equal(signals[1]?.aborted, true, 'closing the panel aborts its in-flight check signal')
  assert.equal(updates[0]?.live(), false, 'the live admission turns false after the panel closes')
  const afterClose = await request.onUpdateWorkspaceEnvironment!(
    { workspaceId: 'ws-a', viewRevision: 1 },
    'env-a',
    resources,
  )
  assert.deepEqual(afterClose, { kind: 'stale' })
  assert.equal(updates.length, 1, 'a closed panel never dispatches its update callback again')
  const afterCloseCheck = await request.onCheckWorkspaceEnvironmentResources!(resources)
  assert.equal(afterCloseCheck.kind, 'unavailable')
  assert.equal(signals.length, 2, 'a closed panel never dispatches its check callback again')
})

interface ManualSearchFrames {
  readonly frames: AsyncIterable<SessionContentSearchFrame>
  push(frame: SessionContentSearchFrame): void
}

function manualSearchFrames(): ManualSearchFrames {
  const queue: SessionContentSearchFrame[] = []
  let wake: (() => void) | undefined
  const frames = (async function* () {
    for (;;) {
      const next = queue.shift()
      if (next !== undefined) {
        yield next
        continue
      }
      await new Promise<void>((resolve) => { wake = resolve })
    }
  })()
  return {
    frames,
    push(frame) {
      queue.push(frame)
      const resume = wake
      wake = undefined
      resume?.()
    },
  }
}

const flushMicrotasks = async (): Promise<void> => {
  await new Promise<void>(resolve => setImmediate(resolve))
}

test('streamed search batches publish progressively while loading and merge field and highlights', async (t) => {
  const probe = new PresentationProbe()
  const stream = manualSearchFrames()
  const read = reader({
    list: async () => [row('session-b', { title: 'Needle beta' }), row('session-a', { title: 'Alpha' })],
    projectionBatch: async () => new Map(),
    searchStream: () => stream.frames,
  })
  const { owner, diag } = ownerFor(probe, read)
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  owner.open({ initialQuery: 'needle' })
  stream.push({
    type: 'matches',
    items: [{
      sessionId: 'session-b',
      snippet: 'needle excerpt b',
      field: 'response',
      highlights: [{ start: 0, end: 6 }],
    }],
  })
  await waitUntil('first streamed match publishes while loading', () => {
    const latest = probe.latest()
    return latest?.searchState === 'loading'
      && latest.searchResults.some(result => result.row.id === 'session-b'
        && result.source === 'Both'
        && result.snippet === 'needle excerpt b')
  })
  assert.equal(probe.latest()?.searchResults.find(result => result.row.id === 'session-b')?.field, 'response')
  assert.deepEqual(
    probe.latest()?.searchResults.find(result => result.row.id === 'session-b')?.highlights,
    [{ start: 0, end: 6 }],
  )
  stream.push({
    type: 'matches',
    items: [{
      sessionId: 'session-a',
      snippet: 'needle excerpt a',
      field: 'prompt',
      highlights: [{ start: 0, end: 6 }],
    }],
  })
  await waitUntil('second streamed match publishes before done', () => {
    const latest = probe.latest()
    return latest?.searchState === 'loading'
      && latest.searchResults.some(result => result.row.id === 'session-a'
        && result.source === 'Content'
        && result.snippet === 'needle excerpt a')
  })
  assert.equal(probe.latest()?.searchResults.find(result => result.row.id === 'session-a')?.field, 'prompt')
  assert.deepEqual(
    probe.latest()?.searchResults.find(result => result.row.id === 'session-a')?.highlights,
    [{ start: 0, end: 6 }],
  )
  stream.push({ type: 'done', available: true, hasMore: true, complete: true })
  await waitUntil('done settles the streamed page', () => probe.latest()?.searchState === 'ready' && probe.latest()?.hasMore === true)
  assert.deepEqual(probe.latest()?.searchResults.map(result => [result.row.id, result.source, result.field]), [
    ['session-b', 'Both', 'response'],
    ['session-a', 'Content', 'prompt'],
  ])
})

test('explicit load-more is single-flight, forwards expanded seen continuation and keeps early rows fixed', async (t) => {
  const probe = new PresentationProbe()
  const calls: Array<{ readonly query: string; readonly options?: SessionContentSearchRequestOptions }> = []
  const streams: ManualSearchFrames[] = []
  const read = reader({
    list: async () => [
      row('session-a', { title: 'Alpha' }),
      row('session-b', { title: 'Beta' }),
      row('session-c', { title: 'Gamma' }),
    ],
    projectionBatch: async () => new Map(),
    searchStream: (query, _signal, _archived, options) => {
      calls.push({ query, ...(options === undefined ? {} : { options }) })
      const stream = manualSearchFrames()
      streams.push(stream)
      return stream.frames
    },
  })
  const { owner, diag } = ownerFor(probe, read)
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  owner.open({ initialQuery: 'needle' })
  await waitUntil('initial search stream starts', () => streams.length === 1)
  streams[0]!.push({
    type: 'matches',
    items: [
      { sessionId: 'session-b', snippet: 'b first' },
      { sessionId: 'session-a', snippet: 'a second' },
    ],
  })
  streams[0]!.push({ type: 'done', available: true, hasMore: true, complete: true })
  await waitUntil('initial page ready', () =>
    probe.latest()?.searchState === 'ready'
    && probe.latest()?.hasMore === true
    && probe.latest()?.searchResults.length === 2)
  assert.deepEqual(probe.latest()?.searchResults.map(result => result.row.id), ['session-b', 'session-a'])

  const request = probe.requests[0]!
  request.onLoadMoreSearch!()
  assert.equal(streams.length, 2)
  request.onLoadMoreSearch!()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(calls.length, 2, 'a second request while loading-more is ignored')
  assert.deepEqual(calls[1]?.options, {
    expanded: true,
    seen: ['session-b', 'session-a'],
    continuation: true,
  })
  assert.equal(probe.latest()?.searchLoadingMore, true)
  streams[1]!.push({
    type: 'matches',
    items: [
      { sessionId: 'session-b', snippet: 'b duplicate' },
      { sessionId: 'session-c', snippet: 'c new', field: 'prompt', highlights: [{ start: 0, end: 1 }] },
    ],
  })
  await waitUntil('new page batch publishes progressively', () =>
    probe.latest()?.searchLoadingMore === true
    && probe.latest()?.searchResults.some(result => result.row.id === 'session-c') === true)
  assert.deepEqual(probe.latest()?.searchResults.map(result => result.row.id), [
    'session-b', 'session-a', 'session-c',
  ])
  assert.equal(probe.latest()?.searchResults.find(result => result.row.id === 'session-b')?.snippet, 'b first')
  assert.equal(probe.latest()?.searchResults.find(result => result.row.id === 'session-c')?.field, 'prompt')
  streams[1]!.push({ type: 'done', available: true, hasMore: true, complete: true })
  await waitUntil('load-more settles', () =>
    probe.latest()?.searchLoadingMore === undefined && probe.latest()?.hasMore === true)
  assert.deepEqual(probe.latest()?.searchResults.map(result => result.row.id), [
    'session-b', 'session-a', 'session-c',
  ])
  assert.equal(calls.length, 2)
})

test('a load-more page with zero new matches converges hasMore to false', async (t) => {
  const probe = new PresentationProbe()
  const streams: ManualSearchFrames[] = []
  const read = reader({
    list: async () => [row('session-a'), row('session-b')],
    projectionBatch: async () => new Map(),
    searchStream: () => {
      const stream = manualSearchFrames()
      streams.push(stream)
      return stream.frames
    },
  })
  const { owner, diag } = ownerFor(probe, read)
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  owner.open({ initialQuery: 'needle' })
  await waitUntil('initial search starts', () => streams.length === 1)
  streams[0]!.push({ type: 'matches', items: [{ sessionId: 'session-b', snippet: 'b first' }] })
  streams[0]!.push({ type: 'done', available: true, hasMore: true, complete: true })
  await waitUntil('initial ready', () => probe.latest()?.searchState === 'ready' && probe.latest()?.hasMore === true)
  probe.requests[0]!.onLoadMoreSearch!()
  assert.equal(streams.length, 2)
  streams[1]!.push({ type: 'matches', items: [{ sessionId: 'session-b', snippet: 'duplicate only' }] })
  streams[1]!.push({ type: 'done', available: true, hasMore: true, complete: true })
  await waitUntil('zero-new page settles', () =>
    probe.latest()?.searchLoadingMore === undefined && probe.latest()?.hasMore === false)
  assert.deepEqual(probe.latest()?.searchResults.map(result => result.row.id), ['session-b'])
})

test('a failed load-more keeps early results, exposes searchError and allows retry', async (t) => {
  const probe = new PresentationProbe()
  const streams: ManualSearchFrames[] = []
  let calls = 0
  const read = reader({
    list: async () => [row('session-a'), row('session-b'), row('session-c')],
    projectionBatch: async () => new Map(),
    searchStream: () => {
      calls += 1
      if (calls === 2) {
        return (async function* () {
          throw new Error('load more failed')
        })()
      }
      const stream = manualSearchFrames()
      streams.push(stream)
      return stream.frames
    },
  })
  const { owner, diag } = ownerFor(probe, read)
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  owner.open({ initialQuery: 'needle' })
  await waitUntil('initial stream starts', () => streams.length === 1)
  streams[0]!.push({
    type: 'matches',
    items: [
      { sessionId: 'session-b', snippet: 'rank-1' },
      { sessionId: 'session-a', snippet: 'rank-2' },
    ],
  })
  streams[0]!.push({ type: 'done', available: true, hasMore: true, complete: true })
  await waitUntil('initial ready', () => probe.latest()?.searchState === 'ready' && probe.latest()?.hasMore === true)
  const request = probe.requests[0]!
  request.onLoadMoreSearch!()
  await waitUntil('load-more failure publishes', () =>
    probe.latest()?.searchError !== undefined && probe.latest()?.searchLoadingMore === undefined)
  assert.equal(probe.latest()?.searchState, 'ready')
  assert.match(probe.latest()?.searchError ?? '', /load more failed/u)
  assert.equal(probe.latest()?.hasMore, true, 'retry remains available')
  assert.deepEqual(probe.latest()?.searchResults.map(result => result.row.id), ['session-b', 'session-a'])
  assert.equal(probe.latest()?.searchResults[0]?.snippet, 'rank-1')

  request.onLoadMoreSearch!()
  await waitUntil('retry stream starts', () => streams.length === 2)
  streams[1]!.push({ type: 'matches', items: [{ sessionId: 'session-c', snippet: 'rank-3' }] })
  streams[1]!.push({ type: 'done', available: true, hasMore: false, complete: true })
  await waitUntil('retry settles', () =>
    probe.latest()?.searchError === undefined
    && probe.latest()?.searchLoadingMore === undefined
    && probe.latest()?.hasMore === false)
  assert.deepEqual(probe.latest()?.searchResults.map(result => result.row.id), [
    'session-b', 'session-a', 'session-c',
  ])
})

test('indexing incomplete coverage refreshes with continuation and stops once complete', async (t) => {
  const probe = new PresentationProbe()
  const calls: Array<{ readonly query: string; readonly options?: SessionContentSearchRequestOptions }> = []
  const read = reader({
    list: async () => [row('session-a'), row('session-b')],
    projectionBatch: async () => new Map(),
    searchStream: (query, _signal, _archived, options) => {
      calls.push({ query, ...(options === undefined ? {} : { options }) })
      const current = calls.length
      return (async function* () {
        if (current === 1) {
          yield { type: 'matches', items: [{ sessionId: 'session-a', snippet: 'a' }] } as SessionContentSearchFrame
          yield {
            type: 'done', available: true, hasMore: true, complete: false, progressState: 'indexing',
          } as SessionContentSearchFrame
          return
        }
        yield {
          type: 'matches',
          items: [
            { sessionId: 'session-a', snippet: 'a' },
            { sessionId: 'session-b', snippet: 'b' },
          ],
        } as SessionContentSearchFrame
        yield { type: 'done', available: true, hasMore: false, complete: true } as SessionContentSearchFrame
      })()
    },
  })
  const { owner, diag } = ownerFor(probe, read, { searchRetryMs: 100, searchRetryMaxMs: 400 })
  t.onTestFinished(() => { owner.dispose(); diag.dispose(); vi.useRealTimers() })
  owner.open()
  await waitUntil('roster ready before fake timers', () => probe.latest()?.listState === 'ready')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  probe.requests[0]!.onQueryChange('needle')
  await vi.advanceTimersByTimeAsync(250)
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  assert.equal(probe.latest()?.searchState, 'ready')
  assert.equal(probe.latest()?.searchProgressState, 'indexing')
  await vi.advanceTimersByTimeAsync(99)
  await flushMicrotasks()
  assert.equal(calls.length, 1, 'the first retry waits the injected base delay')
  await vi.advanceTimersByTimeAsync(1)
  await flushMicrotasks()
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1]?.options, { continuation: true })
  assert.equal(probe.latest()?.searchComplete, true)
  assert.equal(probe.latest()?.searchProgressState, undefined)
  assert.equal(probe.latest()?.hasMore, false)
  assert.deepEqual(probe.latest()?.searchResults.map(result => result.row.id), ['session-a', 'session-b'])
  await vi.advanceTimersByTimeAsync(500)
  await flushMicrotasks()
  assert.equal(calls.length, 2, 'a complete page schedules no further refresh')
})

test('indexing continuation retries use bounded exponential backoff for at most six attempts', async (t) => {
  const probe = new PresentationProbe()
  const optionsSeen: Array<SessionContentSearchRequestOptions | undefined> = []
  let calls = 0
  const read = reader({
    list: async () => [row('session-a')],
    projectionBatch: async () => new Map(),
    searchStream: (_query, _signal, _archived, options) => {
      calls += 1
      optionsSeen.push(options)
      return (async function* () {
        yield { type: 'matches', items: [{ sessionId: 'session-a', snippet: `hit ${calls}` }] } as SessionContentSearchFrame
        yield {
          type: 'done', available: true, hasMore: true, complete: false, progressState: 'indexing',
        } as SessionContentSearchFrame
      })()
    },
  })
  const { owner, diag } = ownerFor(probe, read, { searchRetryMs: 100, searchRetryMaxMs: 400 })
  t.onTestFinished(() => { owner.dispose(); diag.dispose(); vi.useRealTimers() })
  owner.open()
  await waitUntil('roster ready before fake timers', () => probe.latest()?.listState === 'ready')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  probe.requests[0]!.onQueryChange('needle')
  await vi.advanceTimersByTimeAsync(250)
  await flushMicrotasks()
  assert.equal(calls, 1)
  const step = async (ms: number, expected: number): Promise<void> => {
    await vi.advanceTimersByTimeAsync(ms)
    await flushMicrotasks()
    assert.equal(calls, expected)
  }
  await step(99, 1)
  await step(1, 2)
  await step(199, 2)
  await step(1, 3)
  await step(399, 3)
  await step(1, 4)
  await step(400, 5)
  await step(400, 6)
  await step(400, 7)
  await step(1_600, 7)
  assert.deepEqual(optionsSeen.slice(1), Array.from({ length: 6 }, () => ({ continuation: true })))
})

test('settled failed or omitted progress never schedules an automatic retry', async (t) => {
  for (const progressState of ['settled', 'failed', undefined] as const) {
    const probe = new PresentationProbe()
    let calls = 0
    const read = reader({
      list: async () => [row('session-a')],
      projectionBatch: async () => new Map(),
      searchStream: () => {
        calls += 1
        return (async function* () {
          yield { type: 'matches', items: [{ sessionId: 'session-a', snippet: 'a' }] } as SessionContentSearchFrame
          yield {
            type: 'done',
            available: true,
            hasMore: true,
            complete: false,
            ...(progressState === undefined ? {} : { progressState }),
          } as SessionContentSearchFrame
        })()
      },
    })
    const { owner, diag } = ownerFor(probe, read, { searchRetryMs: 100, searchRetryMaxMs: 400 })
    try {
      owner.open()
      await waitUntil('roster ready', () => probe.latest()?.listState === 'ready')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      probe.requests[0]!.onQueryChange('needle')
      await vi.advanceTimersByTimeAsync(250)
      await flushMicrotasks()
      assert.equal(calls, 1)
      assert.equal(probe.latest()?.searchState, 'ready')
      assert.equal(probe.latest()?.searchProgressState, progressState)
      await vi.advanceTimersByTimeAsync(2_000)
      await flushMicrotasks()
      assert.equal(calls, 1, `${String(progressState)} never auto-retries`)
    } finally {
      vi.useRealTimers()
      owner.dispose()
      diag.dispose()
    }
  }
})

test('indexing retry timers are cleared on query change, load-more and retirement', async (t) => {
  {
    const probe = new PresentationProbe()
    const calls: Array<{ readonly query: string; readonly options?: SessionContentSearchRequestOptions }> = []
    const read = reader({
      list: async () => [row('session-a')],
      projectionBatch: async () => new Map(),
      searchStream: (query, _signal, _archived, options) => {
        calls.push({ query, ...(options === undefined ? {} : { options }) })
        if (query === 'needle') {
          return (async function* () {
            yield { type: 'matches', items: [{ sessionId: 'session-a', snippet: 'a' }] } as SessionContentSearchFrame
            yield {
              type: 'done', available: true, hasMore: true, complete: false, progressState: 'indexing',
            } as SessionContentSearchFrame
          })()
        }
        return (async function* () {
          yield { type: 'done', available: true, hasMore: false, complete: true } as SessionContentSearchFrame
        })()
      },
    })
    const { owner, diag } = ownerFor(probe, read, { searchRetryMs: 100, searchRetryMaxMs: 400 })
    try {
      owner.open()
      await waitUntil('query-change roster ready', () => probe.latest()?.listState === 'ready')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      probe.requests[0]!.onQueryChange('needle')
      await vi.advanceTimersByTimeAsync(250)
      await flushMicrotasks()
      assert.equal(probe.latest()?.searchProgressState, 'indexing')
      probe.requests[0]!.onQueryChange('other')
      await vi.advanceTimersByTimeAsync(250)
      await flushMicrotasks()
      assert.equal(calls.length, 2)
      assert.equal(calls[1]?.query, 'other')
      assert.equal(calls[1]?.options, undefined)
      await vi.advanceTimersByTimeAsync(1_000)
      await flushMicrotasks()
      assert.equal(calls.length, 2, 'the old indexing retry timer is cleared by the query change')
    } finally {
      vi.useRealTimers()
      owner.dispose()
      diag.dispose()
    }
  }

  {
    const probe = new PresentationProbe()
    const optionsSeen: Array<SessionContentSearchRequestOptions | undefined> = []
    let calls = 0
    const read = reader({
      list: async () => [row('session-a')],
      projectionBatch: async () => new Map(),
      searchStream: (_query, _signal, _archived, options) => {
        calls += 1
        optionsSeen.push(options)
        if (calls === 1) {
          return (async function* () {
            yield { type: 'matches', items: [{ sessionId: 'session-a', snippet: 'a' }] } as SessionContentSearchFrame
            yield {
              type: 'done', available: true, hasMore: true, complete: false, progressState: 'indexing',
            } as SessionContentSearchFrame
          })()
        }
        return (async function* () {
          yield { type: 'done', available: true, hasMore: false, complete: true } as SessionContentSearchFrame
        })()
      },
    })
    const { owner, diag } = ownerFor(probe, read, { searchRetryMs: 100, searchRetryMaxMs: 400 })
    try {
      owner.open()
      await waitUntil('load-more roster ready', () => probe.latest()?.listState === 'ready')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      probe.requests[0]!.onQueryChange('needle')
      await vi.advanceTimersByTimeAsync(250)
      await flushMicrotasks()
      assert.equal(calls, 1)
      probe.requests[0]!.onLoadMoreSearch!()
      await flushMicrotasks()
      assert.equal(calls, 2)
      assert.deepEqual(optionsSeen[1], { expanded: true, seen: ['session-a'], continuation: true })
      await vi.advanceTimersByTimeAsync(1_000)
      await flushMicrotasks()
      assert.equal(calls, 2, 'load-more clears the pending indexing retry timer')
    } finally {
      vi.useRealTimers()
      owner.dispose()
      diag.dispose()
    }
  }

  {
    const probe = new PresentationProbe()
    let calls = 0
    const read = reader({
      list: async () => [row('session-a')],
      projectionBatch: async () => new Map(),
      searchStream: () => {
        calls += 1
        return (async function* () {
          yield { type: 'matches', items: [{ sessionId: 'session-a', snippet: 'a' }] } as SessionContentSearchFrame
          yield {
            type: 'done', available: true, hasMore: true, complete: false, progressState: 'indexing',
          } as SessionContentSearchFrame
        })()
      },
    })
    const { owner, diag } = ownerFor(probe, read, { searchRetryMs: 100, searchRetryMaxMs: 400 })
    try {
      const handle = owner.open()
      await waitUntil('retire roster ready', () => probe.latest()?.listState === 'ready')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      probe.requests[0]!.onQueryChange('needle')
      await vi.advanceTimersByTimeAsync(250)
      await flushMicrotasks()
      assert.equal(calls, 1)
      handle.close()
      await vi.advanceTimersByTimeAsync(1_000)
      await flushMicrotasks()
      assert.equal(calls, 1, 'retirement clears the pending indexing retry timer')
    } finally {
      vi.useRealTimers()
      owner.dispose()
      diag.dispose()
    }
  }
})

test('an indexing refresh after an accepted early page forwards expanded seen continuation', async (t) => {
  const probe = new PresentationProbe()
  const optionsSeen: Array<SessionContentSearchRequestOptions | undefined> = []
  let calls = 0
  const read = reader({
    list: async () => [row('session-a'), row('session-b'), row('session-c')],
    projectionBatch: async () => new Map(),
    searchStream: (_query, _signal, _archived, options) => {
      calls += 1
      optionsSeen.push(options)
      const current = calls
      return (async function* () {
        if (current === 1) {
          yield {
            type: 'matches',
            items: [
              { sessionId: 'session-b', snippet: 'b first' },
              { sessionId: 'session-a', snippet: 'a second' },
            ],
          } as SessionContentSearchFrame
          yield { type: 'done', available: true, hasMore: true, complete: true } as SessionContentSearchFrame
          return
        }
        if (current === 2) {
          yield { type: 'matches', items: [{ sessionId: 'session-c', snippet: 'c third' }] } as SessionContentSearchFrame
          yield {
            type: 'done', available: true, hasMore: true, complete: false, progressState: 'indexing',
          } as SessionContentSearchFrame
          return
        }
        yield { type: 'matches', items: [{ sessionId: 'session-c', snippet: 'c third' }] } as SessionContentSearchFrame
        yield { type: 'done', available: true, hasMore: false, complete: true } as SessionContentSearchFrame
      })()
    },
  })
  const { owner, diag } = ownerFor(probe, read, { searchRetryMs: 10, searchRetryMaxMs: 20 })
  t.onTestFinished(() => { owner.dispose(); diag.dispose() })
  owner.open({ initialQuery: 'needle' })
  await waitUntil('initial page ready', () => probe.latest()?.searchState === 'ready' && probe.latest()?.hasMore === true)
  probe.requests[0]!.onLoadMoreSearch!()
  await waitUntil('indexing refresh starts after load-more', () => calls === 3, 2_000)
  assert.deepEqual(optionsSeen[1], { expanded: true, seen: ['session-b', 'session-a'], continuation: true })
  assert.deepEqual(optionsSeen[2], { expanded: true, seen: ['session-b', 'session-a'], continuation: true })
  await waitUntil('refreshed page completes', () =>
    probe.latest()?.searchState === 'ready' && probe.latest()?.searchComplete === true && probe.latest()?.hasMore === false)
  assert.deepEqual(probe.latest()?.searchResults.map(result => result.row.id), [
    'session-b', 'session-a', 'session-c',
  ])
})

test('a refreshed coverage settling or failing stops indexing retries', async (t) => {
  for (const progressState of ['settled', 'failed'] as const) {
    const probe = new PresentationProbe()
    let calls = 0
    const read = reader({
      list: async () => [row('session-a')],
      projectionBatch: async () => new Map(),
      searchStream: () => {
        calls += 1
        const current = calls
        return (async function* () {
          if (current === 1) {
            yield { type: 'matches', items: [{ sessionId: 'session-a', snippet: 'a' }] } as SessionContentSearchFrame
            yield {
              type: 'done', available: true, hasMore: true, complete: false, progressState: 'indexing',
            } as SessionContentSearchFrame
            return
          }
          yield { type: 'matches', items: [{ sessionId: 'session-a', snippet: 'a' }] } as SessionContentSearchFrame
          yield {
            type: 'done', available: true, hasMore: true, complete: false, progressState,
          } as SessionContentSearchFrame
        })()
      },
    })
    const { owner, diag } = ownerFor(probe, read, { searchRetryMs: 100, searchRetryMaxMs: 400 })
    try {
      owner.open()
      await waitUntil('roster ready', () => probe.latest()?.listState === 'ready')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      probe.requests[0]!.onQueryChange('needle')
      await vi.advanceTimersByTimeAsync(250)
      await flushMicrotasks()
      assert.equal(calls, 1)
      await vi.advanceTimersByTimeAsync(100)
      await flushMicrotasks()
      assert.equal(calls, 2)
      assert.equal(probe.latest()?.searchProgressState, progressState)
      await vi.advanceTimersByTimeAsync(1_000)
      await flushMicrotasks()
      assert.equal(calls, 2, `${progressState} coverage stops further retries`)
    } finally {
      vi.useRealTimers()
      owner.dispose()
      diag.dispose()
    }
  }
})
