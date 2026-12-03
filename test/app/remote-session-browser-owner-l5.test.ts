/**
 * L5: the REAL installed Client store drives the Browser read owner.
 *
 * One real Host fixture + the real in-process Client (the same carrier the
 * production split Client uses), the real Remote reader/facts adapters over the
 * official generated namespaces, and the real `createSessionBrowserReadOwner`
 * + presentation seam. This proves the changed authority producer→decision→
 * render path instead of a precomputed fact: the official list push reaches the
 * accepted roster, and a REAL carrier reconnect keeps the panel open while the
 * Workspace follow invalidates and re-proves a fresh baseline.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSessionBrowserReadOwner } from '../../src/app/command/session-browser-read.ts'
import type {
  SessionBrowserPanelRequest,
  SessionBrowserPresentation,
  SessionBrowserReadSnapshot,
} from '../../src/app/command/session-browser-presentation.ts'
import type { SessionScope } from '../../src/app/session/scope.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { WorkspaceArchiveObservation } from '../../src/app/session/workspace-archive-observation.ts'
import { RemoteSessionReader } from '../../src/runtime/remote/session-reader-remote.ts'
import { RemoteSessionWorkspaceFacts } from '../../src/runtime/remote/session-workspace-facts-remote.ts'
import { createRemoteApplicationHostFixture, testLifecycle } from '../support/remote-application-fixture.ts'
import { createRemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import { createRemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'

const CURRENT = 'l5-browser-owner-row'
const LATE = 'l5-browser-owner-late'

async function waitFor(label: string, predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise<void>(resolve => setTimeout(resolve, 5))
  }
}

class ProbePresentation implements SessionBrowserPresentation {
  readonly requests: SessionBrowserPanelRequest[] = []
  readonly snapshots: SessionBrowserReadSnapshot[] = []
  readonly latest = (): SessionBrowserReadSnapshot | undefined => this.snapshots.at(-1)

  open(request: SessionBrowserPanelRequest): import('../../src/app/command/session-browser-presentation.ts').SessionBrowserPanelHandle {
    this.requests.push(request)
    return {
      isDisposed: () => false,
      setSnapshot: (snapshot) => { this.snapshots.push(snapshot) },
      close: () => { request.onClose() },
    }
  }

  notify(): void {}
}

test('L5 the REAL Client store drives the Browser owner roster and its Workspace recovery', async (t) => {
  const life = testLifecycle(t)
  const host = await createRemoteApplicationHostFixture(life, 'l5-browser-owner')
  const currentSession = host.ctx.sessions.create(SessionId(CURRENT), { meta: { cwd: host.anchorDir } })
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  t.after(async () => {
    await client.dispose()
    await hostRuntime.dispose()
    await host.dispose()
  })
  await waitFor('the official Session list is ready', () => client.sessions.list.getSnapshot().phase === 'ready')
  await waitFor('the seeded Session arrives in the official list', () => client.sessions.list.getSnapshot().ids.includes(SessionId(CURRENT)))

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

  const presentation = new ProbePresentation()
  const diag = createDiag({ stderrLevel: 'off' })
  t.after(() => { diag.dispose() })
  // SB-3: the ONE Client-root archive/membership observation. The Browser
  // borrows it instead of opening a per-open follow.
  const archiveController = new AbortController()
  const workspaceArchive = new WorkspaceArchiveObservation({
    facts,
    signal: archiveController.signal,
    diag,
  })
  workspaceArchive.start()
  t.after(() => {
    archiveController.abort()
    workspaceArchive.dispose()
  })
  const owner = createSessionBrowserReadOwner({
    reader,
    presentation,
    captureSubject: () => ({
      subject: { currentSessionId: CURRENT, currentCwd: host.anchorDir, isCurrent: () => true },
      scope: { sessionId: CURRENT } as unknown as SessionScope,
    }),
    diag,
    sessionId: () => CURRENT,
    sessionWorkspaceFacts: facts,
    workspaceArchive,
  })
  t.after(() => { owner.dispose() })
  owner.open()

  // The real official row reaches the accepted roster: a row and its Room.
  await waitFor('the real seeded row paints from the official store', () =>
    presentation.latest()?.rows.some(entry => entry.id === CURRENT) === true)
  await waitFor('the real Workspace baseline is proven', () =>
    presentation.latest()?.workspace?.baselineProven === true)
  assert.equal(presentation.latest()?.rows.find(entry => entry.id === CURRENT)?.blank, true,
    'the official empty Session reaches the owner as a known blank')

  // The first accepted turn clears the official summary bit. The Client store
  // pushes that same row through RemoteSessionReader.rowsOf; no renderer-side
  // blank lookup or optimistic false is involved.
  currentSession.append('turn/start', { turn: 0 })
  await waitFor('the official nonblank push reaches the owner', () =>
    presentation.latest()?.rows.find(entry => entry.id === CURRENT)?.blank === false)

  // A real Host Session create reaches the SAME owner through the official push.
  host.ctx.sessions.create(SessionId(LATE), { meta: { cwd: host.anchorDir } })
  await waitFor('the late real Session reaches the owner roster', () =>
    presentation.latest()?.rows.some(entry => entry.id === LATE) === true)

  // A REAL carrier reconnect with the panel OPEN: the one Workspace follow
  // invalidates the membership and re-proves a fresh baseline; the panel never
  // closes and its roster survives.
  const revisionBefore = presentation.latest()?.workspace?.revision ?? 0
  const snapshotsBefore = presentation.snapshots.length
  client.connection.reconnect()
  // The invalidation is a REAL published frame BEFORE the recovered baseline:
  // the panel states the membership proof is gone rather than retaining it.
  await waitFor('the real carrier loss publishes the invalidation frame', () =>
    presentation.snapshots.slice(snapshotsBefore).some(snapshot =>
      snapshot.workspace?.state === 'unavailable' && snapshot.workspace.baselineProven === false))
  await waitFor('the Workspace baseline is re-proven after the real reconnect', () => {
    const workspace = presentation.latest()?.workspace
    return workspace !== undefined && workspace.baselineProven && workspace.revision > revisionBefore
  })
  const recovered = presentation.latest()?.workspace
  assert.equal(presentation.latest()?.rows.some(entry => entry.id === CURRENT), true,
    'the same panel keeps its real roster across the reconnect')
  assert.equal(recovered?.state, 'ready',
    'the recovered Workspace membership is a real current baseline, not a stale paint')
  // The recovered baseline is a real fresh baseline frame (not a retained old
  // one plus a delta): the invalidation frame above already proved the proof was
  // revoked in between, and the baseline revision advanced after it.
  assert.equal(Array.isArray(recovered?.facts), true,
    'the recovered workspace snapshot is a real baseline, never an undefined carry-over')
})

test('L5 borrowed binding release and same-id rebind drive exact Activity reads through the installed Client', async (t) => {
  const life = testLifecycle(t)
  const host = await createRemoteApplicationHostFixture(life, 'l5-browser-binding')
  host.ctx.sessions.create(SessionId(CURRENT), { meta: { cwd: host.anchorDir } })
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  t.after(async () => {
    await client.dispose()
    await hostRuntime.dispose()
    await host.dispose()
  })
  await waitFor('the official Session list is ready', () => client.sessions.list.getSnapshot().phase === 'ready')
  await waitFor('the target Session is listed', () => client.sessions.list.getSnapshot().ids.includes(SessionId(CURRENT)))

  const generation = client.connection.generation
  const forwarded = client.remote.$on.bind(client.remote)
  const facts = new RemoteSessionWorkspaceFacts({
    sessions: client.sessions,
    remote: { session: client.remote.session, workspace: client.remote.workspace },
    connection: { generation },
    events: { onSessionStatus: listener => forwarded('api-session/status', listener) },
    workspaceStream: client.workspaceStream,
    initialGeneration: client.initialGeneration,
  })
  const target = client.remote.session as unknown as { projections: (...args: unknown[]) => unknown }
  const descriptor = Object.getOwnPropertyDescriptor(target, 'projections')
  const original = target.projections
  const calls: string[] = []
  Object.defineProperty(target, 'projections', {
    configurable: true,
    enumerable: true,
    value: async (...args: unknown[]): Promise<unknown> => {
      const request = args[0] as { readonly sessionId?: unknown } | undefined
      if (typeof request?.sessionId === 'string') calls.push(request.sessionId)
      return await Reflect.apply(original, target, args)
    },
  })
  t.after(() => {
    if (descriptor !== undefined) Object.defineProperty(target, 'projections', descriptor)
  })

  const observation = facts.observeActivity(new AbortController().signal)
  t.after(() => { observation.dispose() })
  observation.setRoster([{ id: CURRENT, updatedAt: 1, live: false }], 1, undefined)
  assert.equal(client.sessions.binding(SessionId(CURRENT)), undefined)
  assert.deepEqual(calls, [], 'an unbound cold row performs no exact Activity read')

  const first = client.sessions.retain(SessionId(CURRENT), { source: 'controllerOperation' })
  t.after(() => { first.release() })
  const firstBinding = await first.ready
  await waitFor('the first borrowed binding drives one exact read', () => calls.filter(id => id === CURRENT).length === 1)
  assert.equal(client.sessions.binding(SessionId(CURRENT)), firstBinding)
  assert.equal(client.sessions.retainInfo(SessionId(CURRENT)).getSnapshot().referenceCount, 1)

  first.release()
  await waitFor('last release removes the borrowed binding', () => client.sessions.binding(SessionId(CURRENT)) === undefined)
  assert.equal(client.sessions.retainInfo(SessionId(CURRENT)).getSnapshot().referenceCount, 0)

  const second = client.sessions.retain(SessionId(CURRENT), { source: 'controllerOperation' })
  t.after(() => { second.release() })
  const secondBinding = await second.ready
  assert.notEqual(secondBinding, firstBinding, 'same-id rebind is a new official binding identity')
  await waitFor('the rebound binding drives its own exact read', () => calls.filter(id => id === CURRENT).length === 2)
  assert.equal(client.sessions.binding(SessionId(CURRENT)), secondBinding)
  assert.equal(client.sessions.retainInfo(SessionId(CURRENT)).getSnapshot().referenceCount, 1)
})
