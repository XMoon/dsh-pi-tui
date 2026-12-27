import assert from 'node:assert/strict'
import { test } from 'vitest'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionSearchStreamRequest } from '@deepseek-ai/dsh-api-session-controller/client'
import { createRemoteApplicationHostFixture, testLifecycle, waitFor } from '../support/remote-application-fixture.ts'
import { createRemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import { createRemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'
import { RemoteSessionReader } from '../../src/runtime/remote/session-reader-remote.ts'
import { RemoteSessionWorkspaceFacts } from '../../src/runtime/remote/session-workspace-facts-remote.ts'
import { WorkspaceArchiveObservation } from '../../src/app/session/workspace-archive-observation.ts'
import { SessionBrowserViewOwner } from '../../src/app/command/session-browser-view-owner.ts'
import { createSessionBrowserReadOwner } from '../../src/app/command/session-browser-read.ts'
import type {
  SessionBrowserPanelHandle,
  SessionBrowserPanelRequest,
  SessionBrowserPresentation,
  SessionBrowserReadSnapshot,
} from '../../src/app/command/session-browser-presentation.ts'
import { SessionWorkspacePanel, type SessionWorkspacePanelHost } from '../../src/tui/panels/session-workspace-panel.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { color } from '../../src/tui/theme/runtime.ts'
import type { SessionScope } from '../../src/app/session/scope.ts'

const ALPHA = 'wire-search-alpha'
const BETA = 'wire-search-beta'
const GAMMA = 'wire-search-gamma'
const ARCHIVED = 'wire-search-archived'

async function seedSession(
  host: Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>,
  id: string,
): Promise<void> {
  const session = await createLiveSession(host.ctx, { id: SessionId(id), meta: { cwd: host.anchorDir } })
  session.append('turn/start', { turn: 1 })
  session.append('user/message', {
    id: MessageId(`wire-${id}-user`),
    role: 'user',
    content: [{ type: 'text', text: `unique needle content for ${id}` }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
}

test('real Host searchStream pages through the real Remote reader, ReadOwner and SessionWorkspacePanel', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'smoke', { searchMaxLimit: 2 })
  for (const id of [ALPHA, BETA, GAMMA, ARCHIVED]) await seedSession(host, id)

  const registry = host.ctx.get('workspaceRegistry') as unknown as {
    archiveSession(id: unknown): Promise<void>
    archivedSessionIds: readonly unknown[]
  }
  await registry.archiveSession(SessionId(ARCHIVED))
  assert.ok(registry.archivedSessionIds.includes(SessionId(ARCHIVED)), 'the real registry lists the archived Session')

  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const controller = host.ctx.get('sessionController') as unknown as {
    searchStream(request: SessionSearchStreamRequest, signal: AbortSignal): AsyncIterable<unknown>
  }
  const requests: SessionSearchStreamRequest[] = []
  const originalSearchStream = controller.searchStream
  controller.searchStream = function patchedSearchStream(
    this: unknown,
    request: SessionSearchStreamRequest,
    signal: AbortSignal,
  ) {
    requests.push(request)
    return originalSearchStream.call(this, request, signal)
  }
  life.defer(() => { controller.searchStream = originalSearchStream })

  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(() => client.dispose())
  await waitFor('the official Session list is ready', () => client.sessions.list.getSnapshot().phase === 'ready', 20_000)
  await client.sessions.refresh()
  await waitFor('the seeded nonblank rows reach the official list', () => {
    const snapshot = client.sessions.list.getSnapshot()
    return snapshot.ids.includes(SessionId(ALPHA))
      && snapshot.ids.includes(SessionId(BETA))
      && snapshot.ids.includes(SessionId(GAMMA))
      && snapshot.ids.includes(SessionId(ARCHIVED))
      && snapshot.byId[SessionId(ALPHA)]?.blank === false
      && snapshot.byId[SessionId(BETA)]?.blank === false
      && snapshot.byId[SessionId(GAMMA)]?.blank === false
      && snapshot.byId[SessionId(ARCHIVED)]?.blank === false
  }, 20_000)

  const generation = client.connection.generation
  const forwarded = client.remote.$on.bind(client.remote)
  const reader = new RemoteSessionReader(client.sessions, generation)
  const facts = new RemoteSessionWorkspaceFacts({
    sessions: client.sessions,
    remote: { session: client.remote.session, workspace: client.remote.workspace },
    connection: { generation },
    events: { onSessionStatus: listener => forwarded('api-session/status', listener) },
    workspaceStream: client.workspaceStream,
    initialGeneration: client.initialGeneration,
  })
  const diag = createDiag({ stderrLevel: 'off' })
  life.defer(() => diag.dispose())
  const archiveController = new AbortController()
  const workspaceArchive = new WorkspaceArchiveObservation({
    facts,
    signal: archiveController.signal,
    diag,
  })
  workspaceArchive.start()
  life.defer(() => {
    archiveController.abort()
    workspaceArchive.dispose()
  })
  await waitFor('the real archive baseline proves the archived Session', () => {
    const view = workspaceArchive.snapshot()
    return view.state === 'ready' && view.archivedSessionIds.has(ARCHIVED)
  }, 20_000)

  const view = new SessionBrowserViewOwner()
  const snapshots: SessionBrowserReadSnapshot[] = []
  let request: SessionBrowserPanelRequest | undefined
  let panel: SessionWorkspacePanel | undefined
  const renderPanel = (): string[] => {
    assert.ok(panel !== undefined)
    return panel.render(100)
  }
  const presentation: SessionBrowserPresentation = {
    open(panelRequest) {
      request = panelRequest
      const host: SessionWorkspacePanelHost = {
        rows: () => 30,
        columns: () => 100,
        requestRender: () => {},
        notice: () => undefined,
        onQueryChange: (raw) => { panelRequest.onQueryChange(raw) },
        onLoadMoreSearch: () => { panelRequest.onLoadMoreSearch?.() },
        onResume: (sessionId) => {
          panelRequest.onResumeIntent({ sessionId, currentSessionId: ALPHA, source: 'enter' })
        },
        readMarkdown: async () => ({ kind: 'unavailable' }),
        onClose: () => { panelRequest.onClose() },
      }
      const created = new SessionWorkspacePanel(host, {
        initialMode: 'search',
        initialBrowseScope: 'all',
        currentSessionId: ALPHA,
      })
      panel = created
      const handle: SessionBrowserPanelHandle = {
        isDisposed: () => created.isDisposed(),
        setSnapshot: (snapshot, options) => {
          snapshots.push(snapshot)
          created.setSnapshot(snapshot, options)
        },
        close: () => created.dispose(),
      }
      return handle
    },
    notify() {},
  }
  const owner = createSessionBrowserReadOwner({
    reader,
    presentation,
    captureSubject: () => ({
      subject: { currentSessionId: ALPHA, currentCwd: host.anchorDir, isCurrent: () => true },
      scope: { sessionId: ALPHA } as unknown as SessionScope,
    }),
    diag,
    sessionId: () => ALPHA,
    sessionWorkspaceFacts: facts,
    workspaceArchive,
    sessionBrowserView: view,
  })
  life.defer(() => { owner.dispose() })
  owner.open({ initialQuery: 'needle' })
  assert.ok(request?.onLoadMoreSearch !== undefined, 'the real panel request carries onLoadMoreSearch')

  await waitFor('the first bounded page arrives with real highlights', () => {
    const latest = snapshots.at(-1)
    return latest?.searchState === 'ready'
      && latest.searchResults.length === 2
      && latest.hasMore === true
  }, 20_000)
  const firstPage = snapshots.at(-1)!
  const firstIds = firstPage.searchResults.map(result => result.row.id)
  assert.equal(new Set(firstIds).size, 2)
  assert.equal(firstIds.includes(ARCHIVED), false, 'the exclude filter omits the archived Session')
  assert.ok(firstPage.searchResults.some(result => (result.highlights?.length ?? 0) > 0),
    'the real Host returns highlight spans')
  assert.ok(firstPage.searchResults.every(result => result.field !== undefined),
    'the real Host returns the matched field')
  const initialRendered = renderPanel()
  assert.ok(initialRendered.join('').includes(color.searchMatch('needle')),
    'the real Host highlight paints through the frozen searchMatch token')
  const initialPlain = initialRendered.map(stripTerminalSequences)
  const footerIndex = initialPlain.findIndex(line => line.slice(0, 64).includes('Load more matches'))
  assert.ok(footerIndex >= 0, `the real panel paints the Load more footer:\n${initialPlain.join('\n')}`)
  for (const line of initialRendered) assert.ok(visibleWidth(line) <= 100)

  panel!.onCellPress(5, footerIndex)
  renderPanel()
  panel!.onCellClick(5, footerIndex)
  await waitFor('activating Load more fetches the second page without duplicates', () => {
    const latest = snapshots.at(-1)
    return latest?.searchState === 'ready'
      && latest.searchLoadingMore !== true
      && latest.searchResults.length === 3
      && latest.hasMore === false
  }, 20_000)
  const allResults = snapshots.at(-1)!.searchResults
  const allIds = allResults.map(result => result.row.id)
  assert.equal(new Set(allIds).size, 3, 'the two pages contain no duplicate Sessions')
  assert.deepEqual([...allIds].sort(), [ALPHA, BETA, GAMMA].sort())
  assert.equal(allIds.slice(0, 2).join(','), firstIds.join(','), 'earlier page order stays fixed')
  const loadMoreRequest = requests.find(candidate => candidate.expanded === true)
  assert.ok(loadMoreRequest !== undefined, 'the real Host receives an expanded load-more request')
  assert.deepEqual(loadMoreRequest, {
    query: 'needle',
    archived: 'exclude',
    expanded: true,
    seen: firstIds,
    continuation: true,
  })

  view.setFilter('only')
  await waitFor('the archived-only filter returns the archived Session', () => {
    const latest = snapshots.at(-1)
    return latest?.searchState === 'ready'
      && latest.searchResults.length === 1
      && latest.searchResults[0]?.row.id === ARCHIVED
  }, 20_000)
  const archivedPage = snapshots.at(-1)!
  assert.equal(archivedPage.hasMore, false)
  assert.equal(archivedPage.searchResults[0]?.row.archive, 'archived')
  assert.ok((archivedPage.searchResults[0]?.highlights?.length ?? 0) > 0)
  assert.ok(requests.some(candidate => candidate.archived === 'only'),
    'the archived-only request reaches the real Host search')
  const archivedRendered = renderPanel()
  const archivedPlain = archivedRendered.map(stripTerminalSequences)
  assert.ok(archivedPlain.some(line => line.slice(0, 64).includes('Archived ·')),
    `the archived row keeps its marker and highlight:\n${archivedPlain.join('\n')}`)
  assert.ok(archivedRendered.join('').includes(color.searchMatch('needle')))
  for (const line of archivedRendered) assert.ok(visibleWidth(line) <= 100)
})
