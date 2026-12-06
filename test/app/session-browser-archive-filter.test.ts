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
import { afterEach, test } from 'node:test'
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
import type { SessionSummary } from '../../src/runtime/session-reader-port.ts'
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
}

function scriptedFacts(): Scripted {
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
  return {
    port: {
      readActivity: async () => [],
      observeActivity: () => ({
        setRoster: () => {},
        getSnapshot: () => ({ rosterRevision: 0, revision: 0, facts: [] }),
        subscribe: () => () => {},
        dispose: () => {},
      }),
      followWorkspaces: () => handle,
    },
    push: frame => handle.push(frame),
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
  }) => void) | undefined
  const owner = createSessionBrowserReadOwner({
    reader: {
      list: async () => {
        calls.list += 1
        return [row(CURRENT), row(ARCHIVED), row(OTHER)]
      },
      projectionBatch: async () => new Map(),
      search: async () => {
        calls.search += 1
        if (holdSearch) {
          return await new Promise(resolve => { releaseSearch = resolve })
        }
        return { items: [], hasMore: false }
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
    scope: { kind: 'all' },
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
    scope: { kind: 'all' },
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
  releaseSearch!({ items: [{ sessionId: OTHER, snippet: 'needle excerpt' }], hasMore: true })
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
