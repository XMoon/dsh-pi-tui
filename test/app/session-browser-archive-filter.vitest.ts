/**
 * SB-3: the archive view filter across the shared classifier and the Browser
 * read owner.
 *
 * `hide` is the default; a proven archived row disappears from Browse/Search
 * admission (so a Resume can never address it) while `show`/`only` are
 * explicit Client-local choices. An UNKNOWN archive view is never "unarchived":
 * the row keeps Open unavailable and `only` does not claim it.
 *
 * @module @xmoon76/dsh-pi-tui/session-browser-archive-filter.test
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import {
  classifySessionBrowserRow,
  type SessionBrowserPanelHandle,
  type SessionBrowserPanelRequest,
  type SessionBrowserPresentation,
  type SessionBrowserReadSnapshot,
  type SessionBrowserRow,
} from '../../src/app/command/session-browser-presentation.ts'
import { createSessionBrowserReadOwner } from '../../src/app/command/session-browser-read.ts'
import { SessionBrowserViewOwner } from '../../src/app/command/session-browser-view-owner.ts'
import { WorkspaceArchiveObservation } from '../../src/app/session/workspace-archive-observation.ts'
import { buildSessionWorkspaceView } from '../../src/tui/presentation/session-workspace-view.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import type { SessionScope } from '../../src/app/session/scope.ts'
import type { SessionContentSearchPage, SessionSummary } from '../../src/runtime/session-reader-port.ts'
import type {
  SessionWorkspaceFactsPort,
  SessionWorkspaceFact,
  WorkspaceFactsFrame,
  WorkspaceFactsHandle,
} from '../../src/runtime/session-workspace-facts-port.ts'

const CURRENT = 'session-current'
const ARCHIVED = 'session-archived'
const OTHER = 'session-other'
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const row = (id: string, overrides: Partial<SessionSummary> = {}): SessionSummary =>
  ({ id, updatedAt: 1, createdAt: 1, cwd: '/ws', live: false, ...overrides })

const WORKSPACE: SessionWorkspaceFact = {
  workspaceId: 'ws-a',
  path: '/ws',
  title: 'Workspace',
  sessionIds: [CURRENT, ARCHIVED, OTHER],
}

test('the shared classifier applies the filter and separates read from write admission', () => {
  const current = row(CURRENT) as SessionBrowserRow
  const archived = { ...row(ARCHIVED), archive: 'archived' as const } as SessionBrowserRow
  const unknown = { ...row('session-unknown'), archive: 'unknown' as const } as SessionBrowserRow

  assert.deepEqual(
    [classifySessionBrowserRow(current, undefined, undefined).archive, classifySessionBrowserRow(archived, undefined, undefined).archive],
    ['current', 'archived'],
  )
  // Hide is the default: only the archived row is excluded.
  assert.equal(classifySessionBrowserRow(archived, undefined, undefined).browseEligible, false)
  assert.equal(classifySessionBrowserRow(archived, undefined, undefined).searchEligible, false)
  assert.equal(classifySessionBrowserRow(archived, undefined, undefined).openable, false)
  assert.equal(classifySessionBrowserRow(archived, undefined, undefined).unarchivable, true)
  // Show keeps it visible but still read-only.
  const shown = classifySessionBrowserRow(archived, undefined, undefined, undefined, 'show')
  assert.equal(shown.browseEligible, true)
  assert.equal(shown.searchEligible, true)
  assert.equal(shown.openable, false)
  // Only admits proven archived rows exclusively.
  assert.equal(classifySessionBrowserRow(current, undefined, undefined, undefined, 'only').browseEligible, false)
  assert.equal(classifySessionBrowserRow(archived, undefined, undefined, undefined, 'only').browseEligible, true)
  // An unprovable row is never "unarchived": Open is unavailable, and Only
  // cannot claim it as archived.
  const unknownFacts = classifySessionBrowserRow(unknown, undefined, undefined)
  assert.equal(unknownFacts.archive, 'unknown')
  assert.equal(unknownFacts.openable, false)
  assert.equal(unknownFacts.browseEligible, true, 'Hide cannot prove it archived, so it stays visible')
  assert.equal(classifySessionBrowserRow(unknown, undefined, undefined, undefined, 'only').browseEligible, false)
})

test('the view owner keeps ONE preference and notifies only on a real change', () => {
  const view = new SessionBrowserViewOwner()
  assert.equal(view.filter(), 'hide')
  assert.equal(view.groupMode(), 'workspace')
  assert.equal(view.sortMode(), 'activity')
  let notifications = 0
  const off = view.subscribe(() => { notifications += 1 })
  view.setFilter('hide')
  assert.equal(notifications, 0, 'the same filter is not a change')
  view.setFilter('only')
  assert.equal(view.filter(), 'only')
  assert.equal(notifications, 1)
  view.setGroupMode('tree')
  assert.equal(view.groupMode(), 'tree')
  assert.equal(notifications, 2, 'a real grouping change notifies')
  view.setGroupMode('tree')
  assert.equal(notifications, 2, 'the same grouping is not a change')
  view.setSortMode('updated')
  assert.equal(view.sortMode(), 'updated')
  assert.equal(notifications, 3, 'a real ordering change notifies')
  view.setOption({ kind: 'group', value: 'flat' })
  assert.equal(view.groupMode(), 'flat')
  assert.equal(view.filter(), 'only', 'a single-field mutation leaves the other values intact')
  assert.equal(view.sortMode(), 'updated')
  view.setOption({ kind: 'archive', value: 'show' })
  assert.equal(view.filter(), 'show')
  view.setOption({ kind: 'sort', value: 'activity' })
  assert.equal(view.sortMode(), 'activity')
  view.setOption({ kind: 'sort', value: 'activity' })
  assert.equal(notifications, 6, 'one call mutates exactly one field and only a real change notifies')
  off()
  view.setFilter('hide')
  assert.equal(notifications, 6, 'an unsubscribed listener is inert after a real mutation')
})

interface Scripted {
  readonly port: SessionWorkspaceFactsPort
  readonly push: (frame: WorkspaceFactsFrame) => void
  finishCurrent(): void
  rollGeneration(): void
}

function scriptedFacts(): Scripted {
  let currentGeneration: object = {}
  const generationListeners = new Set<() => void>()
  let finishCurrentHandle: () => void = () => {}
  const makeHandle = (signal?: AbortSignal): WorkspaceFactsHandle & { push(frame: WorkspaceFactsFrame): void } => {
    const queue: WorkspaceFactsFrame[] = []
    let resolveNext: ((result: IteratorResult<WorkspaceFactsFrame>) => void) | undefined
    let ended = false
    let disposed = false
    const end = (): void => {
      if (ended) return
      ended = true
      queue.length = 0
      const resolve = resolveNext
      resolveNext = undefined
      resolve?.({ done: true, value: undefined })
    }
    finishCurrentHandle = end
    const handle: WorkspaceFactsHandle & { push(frame: WorkspaceFactsFrame): void } = {
      push: (frame) => {
        if (ended) return
        const resolve = resolveNext
        if (resolve !== undefined) {
          // A waiting consumer receives this frame exactly once; it must not
          // also remain queued for the next iterator turn.
          resolveNext = undefined
          resolve({ done: false, value: frame })
          return
        }
        queue.push(frame)
      },
      isCurrent: () => !ended && !disposed,
      dispose: () => {
        if (disposed) return
        disposed = true
        end()
      },
      async *[Symbol.asyncIterator](): AsyncIterator<WorkspaceFactsFrame> {
        while (!ended) {
          if (signal?.aborted === true) return
          const queued = queue.shift()
          if (queued !== undefined) {
            yield queued
            continue
          }
          const next = await new Promise<IteratorResult<WorkspaceFactsFrame>>((resolve) => { resolveNext = resolve })
          if (ended || next.done === true) return
          yield next.value
        }
      },
    }
    return handle
  }
  let currentHandle: ReturnType<typeof makeHandle> | undefined
  const port: SessionWorkspaceFactsPort = {
    readActivity: async () => [],
    observeActivity: () => ({
      setRoster: () => {},
      getSnapshot: () => ({ rosterRevision: 0, revision: 0, facts: [] }),
      subscribe: () => () => {},
      dispose: () => {},
    }),
    followWorkspaces: (signal) => {
      currentHandle = makeHandle(signal)
      return currentHandle
    },
    observeConnectionGeneration: (listener) => {
      generationListeners.add(listener)
      return () => { generationListeners.delete(listener) }
    },
    connectionGeneration: () => currentGeneration,
  }
  return {
    port,
    push: (frame) => {
      if (currentHandle === undefined) throw new Error('no active Workspace follow')
      const stamped = frame.transportGeneration === undefined && frame.type !== 'invalidated'
        ? { ...frame, transportGeneration: currentGeneration }
        : frame
      currentHandle.push(stamped)
    },
    finishCurrent: () => { finishCurrentHandle() },
    rollGeneration: () => {
      currentGeneration = {}
      for (const listener of [...generationListeners]) listener()
    },
  }
}

test('the read owner publishes archive facts, borrows the filter and refuses an archived Resume', async () => {
  const facts = scriptedFacts()
  const controller = new AbortController()
  const diag = createDiag({ stderrLevel: 'off' })
  const observation = new WorkspaceArchiveObservation({ facts: facts.port, signal: controller.signal, diag })
  observation.start()
  const view = new SessionBrowserViewOwner()
  const snapshots: SessionBrowserReadSnapshot[] = []
  let pending: Array<{ readonly predicate: (snapshot: SessionBrowserReadSnapshot) => boolean; readonly resolve: () => void }> = []
  const waitFor = (predicate: (snapshot: SessionBrowserReadSnapshot) => boolean): Promise<void> =>
    new Promise(resolve => { pending.push({ predicate, resolve }) })
  const waitUntil = async (predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out: ${label}`)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  let request: SessionBrowserPanelRequest | undefined
  const handle: SessionBrowserPanelHandle = {
    isDisposed: () => false,
    setSnapshot: (snapshot) => {
      snapshots.push(snapshot)
      const ready = pending.filter(entry => entry.predicate(snapshot))
      pending = pending.filter(entry => !entry.predicate(snapshot))
      for (const entry of ready) entry.resolve()
    },
    close: () => {},
  }
  const presentation: SessionBrowserPresentation = {
    open: (openRequest) => { request = openRequest; return handle },
    notify: () => {},
  }
  const resumeIntents: string[] = []
  const calls = { list: 0, search: 0 }
  let holdSearch = false
  let releaseSearch: ((page: {
    readonly items: readonly { readonly sessionId: string; readonly snippet: string }[]
    readonly hasMore: boolean
    readonly complete: boolean
  }) => void) | undefined
  const owner = createSessionBrowserReadOwner({
    reader: {
      list: async () => {
        calls.list += 1
        return [row(CURRENT), row(ARCHIVED), row(OTHER)]
      },
      projectionBatch: async () => new Map(),
      searchStream: async function* () {
        calls.search += 1
        const page = holdSearch
          ? await new Promise<{
              readonly items: readonly { readonly sessionId: string; readonly snippet: string }[]
              readonly hasMore: boolean
              readonly complete: boolean
            }>(resolve => { releaseSearch = resolve })
          : { items: [] as readonly { readonly sessionId: string; readonly snippet: string }[], hasMore: false, complete: true }
        if (page.items.length > 0) yield { type: 'matches' as const, items: page.items }
        yield { type: 'done' as const, available: true, hasMore: page.hasMore, complete: page.complete }
      },
      blank: () => undefined,
      measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
    },
    presentation,
    captureSubject: () => ({
      subject: { currentSessionId: CURRENT, currentCwd: '/ws', isCurrent: () => true },
      scope: { sessionId: CURRENT } as unknown as SessionScope,
    }),
    diag,
    sessionId: () => CURRENT,
    sessionWorkspaceFacts: facts.port,
    workspaceArchive: observation,
    sessionBrowserView: view,
    onResumeIntent: (intent) => { resumeIntents.push(intent.sessionId) },
  })
  cleanups.push(() => { controller.abort(); owner.dispose(); observation.dispose(); diag.dispose() })
  owner.open()
  assert.ok(request !== undefined)
  const accepted = waitFor(candidate => candidate.rows.some(entry => entry.id === ARCHIVED))
  facts.push({
    type: 'baseline',
    items: [WORKSPACE],
    archivedSessionIds: [ARCHIVED],
    pinnedSessionIds: [],
  })
  await accepted
  const snapshot = snapshots.at(-1)!
  assert.equal(snapshot.archiveFilter, 'hide')
  assert.equal(snapshot.rows.find(entry => entry.id === CURRENT)?.archive, 'current')
  assert.equal(snapshot.rows.find(entry => entry.id === ARCHIVED)?.archive, 'archived')
  const sharedView = buildSessionWorkspaceView({
    rows: snapshot.rows,
    archiveFilter: snapshot.archiveFilter,
    activity: undefined,
    answerEligibility: undefined,
    workspaces: snapshot.workspace?.facts ?? [],
    workspaceBaselineProven: snapshot.workspace?.baselineProven === true,
    pinnedSessionIds: snapshot.workspace?.pinnedSessionIds ?? [],
    currentSessionId: CURRENT,
  })
  assert.ok(sharedView.listIds.includes(CURRENT))
  assert.ok(!sharedView.listIds.includes(ARCHIVED), 'Hide keeps the archived row out of the browsable list')

  // Hide refuses the archived Resume intent at the read owner's admission.
  request!.onResumeIntent({ sessionId: ARCHIVED, currentSessionId: CURRENT, source: 'browse' } as never)
  assert.deepEqual(resumeIntents, [])
  request!.onResumeIntent({ sessionId: OTHER, currentSessionId: CURRENT, source: 'browse' } as never)
  assert.deepEqual(resumeIntents, [OTHER])

  // Show republishes with the explicit filter.
  const changed = waitFor(candidate => candidate.archiveFilter === 'show')
  view.setFilter('show')
  await changed
  assert.equal(snapshots.at(-1)?.archiveFilter, 'show')
  const shown = buildSessionWorkspaceView({
    rows: snapshots.at(-1)!.rows,
    archiveFilter: snapshots.at(-1)!.archiveFilter,
    activity: undefined,
    answerEligibility: undefined,
    workspaces: snapshots.at(-1)!.workspace?.facts ?? [],
    workspaceBaselineProven: true,
    pinnedSessionIds: snapshots.at(-1)!.workspace?.pinnedSessionIds ?? [],
    currentSessionId: CURRENT,
  })
  assert.ok(shown.listIds.includes(ARCHIVED), 'Show keeps the archived row visible (read-only)')

  // SB-6: Group/Sort are pure display derivations of the accepted cut. They
  // publish the SAME snapshot with the new values and start no list, search,
  // projection or Host read. This runs while a Search page is genuinely
  // pending: the query and its own generation stay untouched.
  const listsBeforeDisplay = calls.list
  const searchesBeforeDisplay = calls.search
  holdSearch = true
  request!.onQueryChange('needle')
  await waitUntil(
    () => calls.search === searchesBeforeDisplay + 1 && snapshots.at(-1)?.query === 'needle',
    'the pending Search page started',
  )
  const displayChanged = waitFor(candidate => candidate.groupMode === 'tree' && candidate.sortMode === 'updated')
  view.setGroupMode('tree')
  view.setSortMode('updated')
  await displayChanged
  assert.equal(snapshots.at(-1)?.groupMode, 'tree')
  assert.equal(snapshots.at(-1)?.sortMode, 'updated')
  assert.equal(calls.list, listsBeforeDisplay, 'a Group/Sort change never re-lists')
  assert.equal(calls.search, searchesBeforeDisplay + 1, 'a Group/Sort change never restarts the pending Search')
  assert.equal(snapshots.at(-1)?.archiveFilter, 'show', 'the archive filter is untouched by Group/Sort mutation')
  assert.equal(snapshots.at(-1)?.query, 'needle', 'the active query survives a Group/Sort change')
  releaseSearch!({ items: [{ sessionId: OTHER, snippet: 'needle excerpt' }], hasMore: true, complete: true })
  await waitUntil(
    () => snapshots.at(-1)?.searchState === 'ready' && snapshots.at(-1)?.query === 'needle',
    'the original Search page settles',
  )
  assert.equal(calls.search, searchesBeforeDisplay + 1, 'the original Search generation is the only one')
  assert.equal(snapshots.at(-1)?.groupMode, 'tree', 'the settled page keeps the accepted display mode')
  assert.deepEqual(snapshots.at(-1)?.searchResults.map(result => [result.row.id, result.snippet, result.source]), [
    [OTHER, 'needle excerpt', 'Content'],
  ], 'the nonempty result page keeps its order, row and snippet')
  assert.equal(snapshots.at(-1)?.hasMore, true, 'the original hasMore is retained')
  holdSearch = false

  // A same-root reopen borrows the SAME owner values; a new root is the only
  // place defaults are created.
  const reopened = waitFor(candidate => candidate.listRevision >= 1 && candidate.groupMode === 'tree' && candidate.sortMode === 'updated')
  owner.open()
  await reopened
  assert.equal(snapshots.at(-1)?.groupMode, 'tree')
  assert.equal(snapshots.at(-1)?.sortMode, 'updated')
  assert.equal(calls.list, listsBeforeDisplay + 1, 'the reopened panel starts exactly ONE new listing')

  // A disposed owner never reacts to a later preference change.
  owner.dispose()
  const frozen = snapshots.length
  view.setGroupMode('flat')
  view.setSortMode('activity')
  assert.equal(snapshots.length, frozen, 'a disposed owner publishes nothing')
})

test('same-text archive replacement keeps only eligible interim hits while proof loss reprojects the page and recovery replaces it', async () => {
  const facts = scriptedFacts()
  const controller = new AbortController()
  const diag = createDiag({ stderrLevel: 'off' })
  const observation = new WorkspaceArchiveObservation({ facts: facts.port, signal: controller.signal, diag })
  observation.start()
  const view = new SessionBrowserViewOwner()
  const snapshots: SessionBrowserReadSnapshot[] = []
  let request: SessionBrowserPanelRequest | undefined
  const handle: SessionBrowserPanelHandle = {
    isDisposed: () => false,
    setSnapshot: (snapshot) => { snapshots.push(snapshot) },
    close: () => {},
  }
  const presentation: SessionBrowserPresentation = {
    open: (openRequest) => { request = openRequest; return handle },
    notify: () => {},
  }
  const searchCalls: Array<{ readonly query: string; readonly archived: string }> = []
  const held: Array<{ readonly signal: AbortSignal; readonly resolve: (page: {
    readonly items: readonly { readonly sessionId: string; readonly snippet: string }[]
    readonly hasMore: boolean
    readonly complete: boolean
  }) => void }> = []
  let searchHolds = true
  let livePage = { items: [] as readonly { readonly sessionId: string; readonly snippet: string }[], hasMore: false, complete: true }
  const owner = createSessionBrowserReadOwner({
    reader: {
      list: async () => [row(CURRENT, { updatedAt: 3 }), row(ARCHIVED, { updatedAt: 2 }), row(OTHER, { updatedAt: 1 })],
      projectionBatch: async () => new Map(),
      searchStream: async function* (query, signal, archived) {
        searchCalls.push({ query, archived })
        const page = searchHolds
          ? await new Promise<{
              readonly items: readonly { readonly sessionId: string; readonly snippet: string }[]
              readonly hasMore: boolean
              readonly complete: boolean
            }>((resolve, reject) => {
              const requestSignal = signal ?? new AbortController().signal
              requestSignal.addEventListener('abort', () => reject(new Error('search aborted')), { once: true })
              held.push({ signal: requestSignal, resolve })
            })
          : livePage
        if (page.items.length > 0) yield { type: 'matches' as const, items: page.items }
        yield { type: 'done' as const, available: true, hasMore: page.hasMore, complete: page.complete }
      },
      blank: () => undefined,
      measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
    },
    presentation,
    captureSubject: () => ({
      subject: { currentSessionId: CURRENT, currentCwd: '/ws', isCurrent: () => true },
      scope: { sessionId: CURRENT } as unknown as SessionScope,
    }),
    diag,
    sessionId: () => CURRENT,
    sessionWorkspaceFacts: facts.port,
    workspaceArchive: observation,
    sessionBrowserView: view,
  })
  cleanups.push(() => { controller.abort(); owner.dispose(); observation.dispose(); diag.dispose() })
  const waitUntil = async (predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out: ${label}`)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  owner.open()
  facts.push({ type: 'baseline', items: [WORKSPACE], archivedSessionIds: [ARCHIVED], pinnedSessionIds: [] })
  await waitUntil(() => snapshots.at(-1)?.workspace?.baselineProven === true, 'the archive baseline is proven')
  assert.equal(observation.snapshot().archivedSessionIds.has(ARCHIVED), true)

  request!.onQueryChange('needle')
  await waitUntil(() => searchCalls.length === 1, 'the hide-filter search starts')
  assert.deepEqual(searchCalls[0], { query: 'needle', archived: 'exclude' })
  held[0]!.resolve({
    items: [
      { sessionId: ARCHIVED, snippet: 'archived hit' },
      { sessionId: OTHER, snippet: 'current hit' },
    ],
    hasMore: true,
    complete: false,
  })
  await waitUntil(() => snapshots.at(-1)?.searchState === 'ready', 'the hide-filter page settles')
  assert.deepEqual(snapshots.at(-1)?.searchResults.map(result => [result.row.id, result.snippet]), [
    [OTHER, 'current hit'],
  ], 'the archived hit is ineligible under Hide')
  assert.equal(snapshots.at(-1)?.searchComplete, false)
  assert.equal(snapshots.at(-1)?.hasMore, true)

  view.setFilter('show')
  assert.equal(snapshots.at(-1)?.archiveFilter, 'show')
  assert.equal(snapshots.at(-1)?.searchState, 'loading', 'the same-text filter change is loading')
  assert.equal(snapshots.at(-1)?.hasMore, false, 'the previous hasMore bound is withdrawn immediately')
  assert.equal('searchComplete' in (snapshots.at(-1) ?? {}), false, 'coverage is withdrawn until the new done')
  assert.deepEqual(snapshots.at(-1)?.searchResults.map(result => [result.row.id, result.snippet]), [
    [ARCHIVED, 'archived hit'],
    [OTHER, 'current hit'],
  ], 'eligible hits remain visible as the interim projection under Show')
  await waitUntil(() => searchCalls.length === 2, 'the show-filter replacement search starts')
  assert.deepEqual(searchCalls[1], { query: 'needle', archived: 'include' })
  held[1]!.resolve({ items: [{ sessionId: ARCHIVED, snippet: 'fresh show hit' }], hasMore: false, complete: true })
  await waitUntil(() => snapshots.at(-1)?.searchState === 'ready' && snapshots.at(-1)?.searchComplete === true,
    'the show-filter page settles complete')

  view.setFilter('only')
  await waitUntil(() => searchCalls.length === 3, 'the only-filter replacement search starts')
  assert.deepEqual(searchCalls[2], { query: 'needle', archived: 'only' })
  assert.equal(snapshots.at(-1)?.searchState, 'loading')
  assert.equal(snapshots.at(-1)?.hasMore, false)
  assert.deepEqual(snapshots.at(-1)?.searchResults.map(result => result.row.id), [ARCHIVED],
    'only the archived interim hit remains projected under Only')
  held[2]!.resolve({ items: [{ sessionId: ARCHIVED, snippet: 'only archived hit' }], hasMore: false, complete: false })
  await waitUntil(() => snapshots.at(-1)?.searchState === 'ready' && snapshots.at(-1)?.searchComplete === false,
    'the only-filter incomplete page settles')

  searchHolds = true
  request!.onQueryChange('needle while in flight')
  await waitUntil(() => searchCalls.length === 4 && held.length === 4,
    'the query-change replacement search starts')
  assert.deepEqual(searchCalls[3], { query: 'needle while in flight', archived: 'only' })
  assert.equal(snapshots.at(-1)?.searchState, 'loading')
  const inFlight = held[3]!
  assert.equal(inFlight.signal.aborted, false)
  facts.finishCurrent()
  await waitUntil(() => snapshots.at(-1)?.workspace?.baselineProven === false,
    'the local archive proof is withdrawn while the search is in flight')
  assert.equal(inFlight.signal.aborted, false, 'local proof loss does not cancel the official search')
  assert.equal(snapshots.at(-1)?.searchState, 'loading',
    'local proof loss does not clear or mark the official search unavailable')
  inFlight.resolve({ items: [{ sessionId: ARCHIVED, snippet: 'in-flight archived hit' }], hasMore: false, complete: true })
  await waitUntil(() => snapshots.at(-1)?.searchState === 'ready' && snapshots.at(-1)?.searchComplete === true,
    'the in-flight official page still publishes after local proof loss')
  assert.deepEqual(snapshots.at(-1)?.searchResults, [],
    'unknown local archive membership excludes the Only row even when official search is complete')
  assert.equal(searchCalls.length, 4, 'local proof loss alone dispatches no new search')

  searchHolds = false
  livePage = { items: [{ sessionId: ARCHIVED, snippet: 'recovered archived hit' }], hasMore: false, complete: true }
  facts.rollGeneration()
  facts.push({ type: 'baseline', items: [WORKSPACE], archivedSessionIds: [ARCHIVED], pinnedSessionIds: [] })
  await waitUntil(() => searchCalls.length === 5,
    'the recovered proven baseline reissues one search for the known membership change')
  assert.deepEqual(searchCalls[4], { query: 'needle while in flight', archived: 'only' })
  await waitUntil(() => snapshots.at(-1)?.searchState === 'ready'
    && snapshots.at(-1)?.searchComplete === true && snapshots.at(-1)?.searchResults.length === 1,
  'the recovered page settles complete')
  assert.deepEqual(snapshots.at(-1)?.searchResults.map(result => [result.row.id, result.snippet]), [
    [ARCHIVED, 'recovered archived hit'],
  ])
})

test('official search dispatches before local archive proof and known recovery replaces it once', async () => {
  const facts = scriptedFacts()
  const controller = new AbortController()
  const diag = createDiag({ stderrLevel: 'off' })
  const observation = new WorkspaceArchiveObservation({ facts: facts.port, signal: controller.signal, diag })
  observation.start()
  const view = new SessionBrowserViewOwner()
  view.setFilter('only')
  const snapshots: SessionBrowserReadSnapshot[] = []
  let request: SessionBrowserPanelRequest | undefined
  const handle: SessionBrowserPanelHandle = {
    isDisposed: () => false,
    setSnapshot: (snapshot) => { snapshots.push(snapshot) },
    close: () => {},
  }
  const searchCalls: Array<{ readonly query: string; readonly archived: string }> = []
  const owner = createSessionBrowserReadOwner({
    reader: {
      list: async () => [row(CURRENT, { updatedAt: 3 }), row(ARCHIVED, { updatedAt: 2 })],
      projectionBatch: async () => new Map(),
      searchStream: async function* (query, _signal, archived) {
        searchCalls.push({ query, archived })
        yield { type: 'matches' as const, items: [{ sessionId: ARCHIVED, snippet: 'archived hit' }] }
        yield { type: 'done' as const, available: true, hasMore: false, complete: true }
      },
      blank: () => undefined,
      measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
    },
    presentation: {
      open: (openRequest) => { request = openRequest; return handle },
      notify: () => {},
    },
    captureSubject: () => ({
      subject: { currentSessionId: CURRENT, currentCwd: '/ws', isCurrent: () => true },
      scope: { sessionId: CURRENT } as unknown as SessionScope,
    }),
    diag,
    sessionId: () => CURRENT,
    sessionWorkspaceFacts: facts.port,
    workspaceArchive: observation,
    sessionBrowserView: view,
  })
  cleanups.push(() => { controller.abort(); owner.dispose(); observation.dispose(); diag.dispose() })
  const waitUntil = async (predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out: ${label}`)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  owner.open()
  request!.onQueryChange('needle')
  await waitUntil(() => searchCalls.length === 1, 'search dispatches before the local archive baseline')
  assert.deepEqual(searchCalls[0], { query: 'needle', archived: 'only' })
  await waitUntil(() => snapshots.at(-1)?.searchState === 'ready' && snapshots.at(-1)?.searchComplete === true,
    'the complete official page is accepted without local archive proof')
  assert.equal(snapshots.at(-1)?.workspace?.baselineProven, false)
  assert.deepEqual(snapshots.at(-1)?.searchResults, [],
    'the unknown local membership excludes Only rows from the admitted projection')

  facts.push({ type: 'baseline', items: [WORKSPACE], archivedSessionIds: [ARCHIVED], pinnedSessionIds: [] })
  await waitUntil(() => searchCalls.length === 2, 'the first known archive baseline reissues one search')
  assert.deepEqual(searchCalls[1], { query: 'needle', archived: 'only' })
  await waitUntil(() => snapshots.at(-1)?.searchState === 'ready' && snapshots.at(-1)?.searchResults.length === 1,
    'the known archive membership admits the archived row')
  assert.deepEqual(snapshots.at(-1)?.searchResults.map(result => [result.row.id, result.snippet]), [
    [ARCHIVED, 'archived hit'],
  ])

  facts.push({ type: 'archived', archivedSessionIds: [] })
  await waitUntil(() => searchCalls.length === 3,
    'a known archive membership change reissues one search under the same text and filter')
  assert.deepEqual(searchCalls[2], { query: 'needle', archived: 'only' })
  await waitUntil(() => snapshots.at(-1)?.searchState === 'ready' && snapshots.at(-1)?.searchResults.length === 0,
    'the unarchived row leaves the Only projection after the replacement settles')
})

test('switching unknown archive membership from Only to Hide drops the old Only page before the exclude replacement settles', async () => {
  const facts = scriptedFacts()
  const controller = new AbortController()
  const diag = createDiag({ stderrLevel: 'off' })
  const observation = new WorkspaceArchiveObservation({ facts: facts.port, signal: controller.signal, diag })
  observation.start()
  const view = new SessionBrowserViewOwner()
  view.setFilter('only')
  const snapshots: SessionBrowserReadSnapshot[] = []
  let request: SessionBrowserPanelRequest | undefined
  const handle: SessionBrowserPanelHandle = {
    isDisposed: () => false,
    setSnapshot: (snapshot) => { snapshots.push(snapshot) },
    close: () => {},
  }
  const calls: Array<{ readonly query: string; readonly archived: string }> = []
  let resolveSecondSearch!: (page: SessionContentSearchPage) => void
  const secondSearch = new Promise<SessionContentSearchPage>(resolve => { resolveSecondSearch = resolve })
  const owner = createSessionBrowserReadOwner({
    reader: {
      list: async () => [row(CURRENT, { updatedAt: 3 }), row(ARCHIVED, { updatedAt: 2 })],
      projectionBatch: async () => new Map(),
      searchStream: async function* (query, _signal, archived) {
        calls.push({ query, archived })
        const page: SessionContentSearchPage = calls.length === 1
          ? {
            items: [{ sessionId: ARCHIVED, snippet: 'archived Only hit' }],
            hasMore: true,
            complete: true,
          }
          : await secondSearch
        if (page.items.length > 0) yield { type: 'matches' as const, items: page.items }
        yield {
          type: 'done' as const,
          available: true,
          hasMore: page.hasMore,
          complete: page.complete,
          ...(page.progressState === undefined ? {} : { progressState: page.progressState }),
        }
      },
      blank: () => undefined,
      measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
    },
    presentation: {
      open: (openRequest) => { request = openRequest; return handle },
      notify: () => {},
    },
    captureSubject: () => ({
      subject: { currentSessionId: CURRENT, currentCwd: '/ws', isCurrent: () => true },
      scope: { sessionId: CURRENT } as unknown as SessionScope,
    }),
    diag,
    sessionId: () => CURRENT,
    sessionWorkspaceFacts: facts.port,
    workspaceArchive: observation,
    sessionBrowserView: view,
  })
  cleanups.push(() => { controller.abort(); owner.dispose(); observation.dispose(); diag.dispose() })
  const waitUntil = async (predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out: ${label}`)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  owner.open()
  request!.onQueryChange('needle')
  await waitUntil(() => calls.length === 1, 'the Only search starts under unknown local archive membership')
  assert.deepEqual(calls[0], { query: 'needle', archived: 'only' })
  await waitUntil(() => snapshots.at(-1)?.searchState === 'ready'
    && snapshots.at(-1)?.searchComplete === true && snapshots.at(-1)?.hasMore === true,
  'the Only page with an archived Content hit is accepted while membership is unknown')
  assert.equal(snapshots.at(-1)?.workspace?.baselineProven, false)
  assert.deepEqual(snapshots.at(-1)?.searchResults, [])

  const afterSwitch = snapshots.length
  view.setFilter('hide')
  const loading = snapshots.at(-1)!
  assert.equal(loading.archiveFilter, 'hide')
  assert.equal(loading.searchState, 'loading')
  assert.equal(loading.hasMore, false, 'the old Only hasMore bound is withdrawn immediately')
  assert.equal(loading.searchComplete, undefined, 'the old Only completion claim is withdrawn immediately')
  assert.deepEqual(loading.searchResults, [], 'the old Only archived Content hit cannot leak into Hide while loading')
  await waitUntil(() => calls.length === 2, 'the exclude search starts')
  assert.deepEqual(calls[1], { query: 'needle', archived: 'exclude' })
  assert.equal(snapshots.at(-1)?.searchState, 'loading')
  assert.deepEqual(snapshots.at(-1)?.searchResults, [],
    'the old Only page remains absent while the exclude request is in flight')

  resolveSecondSearch({
    items: [{ sessionId: CURRENT, snippet: 'fresh Hide hit' }],
    hasMore: false,
    complete: true,
  })
  await waitUntil(() => snapshots.at(-1)?.searchState === 'ready'
    && snapshots.at(-1)?.searchResults.some(result => result.snippet === 'fresh Hide hit') === true,
  'the exclude replacement settles')
  assert.deepEqual(snapshots.at(-1)?.searchResults.map(result => [result.row.id, result.snippet]), [
    [CURRENT, 'fresh Hide hit'],
  ])
  for (const snapshot of snapshots.slice(afterSwitch)) {
    assert.equal(snapshot.searchResults.some(result => result.snippet === 'archived Only hit'), false,
      'no post-switch snapshot admits the archived Only Content hit under Hide')
  }
})
