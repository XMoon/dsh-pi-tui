import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
/**
 * The installed Client store drives the Browser read owner.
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
import { test } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { createSessionBrowserReadOwner } from '../../src/app/command/session-browser-read.ts'
import { SessionArchiveActionOwner, type SessionRenameActionOutcome } from '../../src/app/command/session-archive-action.ts'
import { RemoteSelectedSessionTitle } from '../../src/runtime/remote/selected-session-title-remote.ts'
import SessionTitleService, { titleProjectionDefinition } from '@deepseek-ai/dsh-session-title'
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
import { createRemoteHostRuntime, type InProcessHostCarrier } from '../support/m3-inprocess/host-runtime.ts'
import { createSessionAllocationClient } from '../../src/app/remote/session-allocation.ts'
import { createRemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'

const CURRENT = 'browser-current'
const LATE = 'browser-late'
const INITIAL_PRESET = 'l5-browser-initial-preset'
const UPDATED_PRESET = 'l5-browser-updated-preset'
const INITIAL_TITLE = 'Browser initial title'
const UPDATED_TITLE = 'Browser updated title'
const INITIAL_NEEDLE = 'browser initial reader needle'
const UPDATED_NEEDLE = 'browser updated reader needle'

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
  closes = 0

  open(request: SessionBrowserPanelRequest): import('../../src/app/command/session-browser-presentation.ts').SessionBrowserPanelHandle {
    this.requests.push(request)
    let disposed = false
    return {
      isDisposed: () => disposed,
      setSnapshot: (snapshot) => { this.snapshots.push(snapshot) },
      close: () => { disposed = true; this.closes++ },
    }
  }

  notify(): void {}
}

test('the real Client store drives the Browser owner roster and its Workspace recovery', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'l5-browser-owner')
  const sessionProjections = host.ctx.get('sessionProjections') as {
    register(definition: unknown): Promise<unknown>
  }
  await sessionProjections.register(titleProjectionDefinition)
  const currentSession = await createLiveSession(host.ctx, { id: SessionId(CURRENT), meta: { cwd: host.anchorDir } })
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(() => client.dispose())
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
  life.defer(() => { diag.dispose() })
  // SB-3: the ONE Client-root archive/membership observation. The Browser
  // borrows it instead of opening a per-open follow.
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
  life.defer(() => { owner.dispose() })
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
  // blank lookup or optimistic false is involved. The same first real turn
  // carries the initial title/preset/content facts read below.
  currentSession.append('agent-preset/selected', { agentPreset: INITIAL_PRESET })
  currentSession.append('session/title', {
    title: INITIAL_TITLE,
    messageSeqs: [],
    source: { kind: 'user' },
  })
  currentSession.append('turn/start', { turn: 1 })
  currentSession.append('user/message', {
    id: MessageId('l5-rename-current-user'),
    role: 'user',
    content: [{ type: 'text', text: INITIAL_NEEDLE }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  currentSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor('the official nonblank push reaches the owner', () =>
    presentation.latest()?.rows.find(entry => entry.id === CURRENT)?.blank === false)

  const initialRows = await reader.list(CURRENT)
  assert.ok(initialRows !== undefined, 'the real RemoteSessionReader list is available')
  const initialRow = initialRows.find(row => row.id === CURRENT)
  assert.ok(initialRow !== undefined, 'the reader list contains the seeded Session')
  assert.equal(initialRow.title, INITIAL_TITLE, 'the reader list exposes the seeded title')
  assert.equal(initialRow.preset, INITIAL_PRESET, 'the reader list exposes the seeded preset')
  const initialProjection = (await reader.projectionBatch(initialRows)).get(CURRENT)
  assert.deepEqual(initialProjection, { title: INITIAL_TITLE, preset: INITIAL_PRESET },
    'the reader projectionBatch returns the exact initial title and preset')
  const initialMatches: Array<{ readonly sessionId: string; readonly snippet: string }> = []
  let initialDone: { readonly available: boolean } | undefined
  for await (const frame of reader.searchStream(INITIAL_NEEDLE, undefined, 'include')) {
    if (frame.type === 'matches') initialMatches.push(...frame.items)
    else initialDone = frame
  }
  assert.ok(initialDone?.available === true, 'the official session search is available')
  assert.ok(initialMatches.some(item =>
    item.sessionId === CURRENT && item.snippet.includes(INITIAL_NEEDLE)),
  'the reader search finds the seeded content needle')

  currentSession.append('agent-preset/selected', { agentPreset: UPDATED_PRESET })
  currentSession.append('user/message', {
    id: MessageId('l5-rename-current-user-updated'),
    role: 'user',
    content: [{ type: 'text', text: UPDATED_NEEDLE }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  currentSession.append('session/title', {
    title: UPDATED_TITLE,
    messageSeqs: [],
    source: { kind: 'user' },
  })
  await client.sessions.refresh()
  const updatedRows = await reader.list(CURRENT)
  assert.ok(updatedRows !== undefined, 'the reader list remains available after the Host update')
  const updatedRow = updatedRows.find(row => row.id === CURRENT)
  assert.ok(updatedRow !== undefined, 'the reader list still contains the Session')
  assert.equal(updatedRow.title, UPDATED_TITLE, 'the reader list exposes the updated title')
  assert.equal(updatedRow.preset, UPDATED_PRESET, 'the reader list exposes the updated preset')
  const updatedProjection = (await reader.projectionBatch(updatedRows)).get(CURRENT)
  assert.deepEqual(updatedProjection, { title: UPDATED_TITLE, preset: UPDATED_PRESET },
    'the reader projectionBatch returns the exact updated title and preset')
  const updatedMatches: Array<{ readonly sessionId: string; readonly snippet: string }> = []
  let updatedDone: { readonly available: boolean } | undefined
  for await (const frame of reader.searchStream(UPDATED_NEEDLE, undefined, 'include')) {
    if (frame.type === 'matches') updatedMatches.push(...frame.items)
    else updatedDone = frame
  }
  assert.ok(updatedDone?.available === true, 'the official session search remains available')
  assert.ok(updatedMatches.some(item =>
    item.sessionId === CURRENT && item.snippet.includes(UPDATED_NEEDLE)),
  'the reader search finds the updated content needle')

  // A real Host Session create reaches the SAME owner through the official push.
  await createLiveSession(host.ctx, { id: SessionId(LATE), meta: { cwd: host.anchorDir } })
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
  assert.equal(presentation.requests.length, 1, 'the open Browser was not replaced')
  assert.equal(presentation.closes, 0, 'the Browser stays open through recovery')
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

test('borrowed binding release and same-id rebind drive exact Activity reads through the installed Client', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'l5-browser-binding')
  await createLiveSession(host.ctx, { id: SessionId(CURRENT), meta: { cwd: host.anchorDir } })
  await createLiveSession(host.ctx, { id: SessionId(LATE), meta: { cwd: host.anchorDir } })
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(() => client.dispose())
  await waitFor('the official Session list is ready', () => client.sessions.list.getSnapshot().phase === 'ready')
  await waitFor('the target Session is listed', () => client.sessions.list.getSnapshot().ids.includes(SessionId(CURRENT)))
  await waitFor('the cold Session is listed', () => client.sessions.list.getSnapshot().ids.includes(SessionId(LATE)))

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
  const target = client.remote.session as unknown as Record<'state' | 'projections', (...args: unknown[]) => unknown>
  const calls = { state: [] as string[], projections: [] as string[] }
  for (const method of ['state', 'projections'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(target, method)!
    const original = target[method]
    Object.defineProperty(target, method, {
      configurable: true,
      enumerable: true,
      value: async (...args: unknown[]): Promise<unknown> => {
        const request = args[0] as { readonly sessionId?: unknown } | undefined
        if (typeof request?.sessionId === 'string') calls[method].push(request.sessionId)
        return await Reflect.apply(original, target, args)
      },
    })
    life.defer(() => { Object.defineProperty(target, method, descriptor) })
  }

  const observation = facts.observeActivity(new AbortController().signal)
  life.defer(() => { observation.dispose() })
  const roster = await new RemoteSessionReader(client.sessions, generation).list(undefined)
  assert.ok(roster)
  observation.setRoster(roster, 1, undefined)
  assert.deepEqual(observation.getSnapshot().facts.map(fact => fact.sessionId).sort(), [CURRENT, LATE].sort())
  assert.equal(client.sessions.binding(SessionId(CURRENT)), undefined)
  assert.deepEqual(calls, { state: [], projections: [] }, 'unbound cold rows perform no Activity reads')

  const first = client.sessions.retain(SessionId(CURRENT), { source: 'controllerOperation' })
  life.defer(() => { first.release() })
  const firstBinding = await first.ready
  await waitFor('the first borrowed binding drives one exact read', () => calls.projections.filter(id => id === CURRENT).length === 1)
  assert.equal(client.sessions.binding(SessionId(CURRENT)), firstBinding)
  assert.equal(client.sessions.retainInfo(SessionId(CURRENT)).getSnapshot().referenceCount, 1)

  first.release()
  await waitFor('last release removes the borrowed binding', () => client.sessions.binding(SessionId(CURRENT)) === undefined)
  assert.equal(client.sessions.retainInfo(SessionId(CURRENT)).getSnapshot().referenceCount, 0)

  const second = client.sessions.retain(SessionId(CURRENT), { source: 'controllerOperation' })
  life.defer(() => { second.release() })
  const secondBinding = await second.ready
  assert.notEqual(secondBinding, firstBinding, 'same-id rebind is a new official binding identity')
  await waitFor('the rebound binding drives its own exact read', () => calls.projections.filter(id => id === CURRENT).length === 2)
  assert.equal(client.sessions.binding(SessionId(CURRENT)), secondBinding)
  assert.equal(client.sessions.retainInfo(SessionId(CURRENT)).getSnapshot().referenceCount, 1)
  assert.deepEqual(calls.state, [], 'initial-generation Activity requires no state recovery')
  assert.deepEqual(calls.projections, [CURRENT, CURRENT], 'only borrowed bindings drive exact projections')
  assert.equal(client.sessions.retainInfo(SessionId(LATE)).getSnapshot().referenceCount, 0)
  const cold = observation.getSnapshot().facts.find(fact => fact.sessionId === LATE)
  assert.ok(cold)
  assert.equal(cold.attention, 'unknown')
  assert.equal(cold.pendingKinds, undefined)
  assert.equal(cold.continuedQuestionCallIds, undefined)
})

test('selected Rename commits exact bound and cold targets, fences retired intents and preserves lost-response truth', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'l5-selected-rename')
  const persistence = host.ctx.get('sessionPersistence') as unknown as {
    create(header: unknown, options?: unknown): Promise<{
      append(events: readonly unknown[]): Promise<void>
      flush(): Promise<void>
      close(): Promise<void>
    }>
    open(id: never, access: 'read'): Promise<{ read(): Promise<{ events: readonly { type: string; data?: unknown; seq?: number }[] }>; close(): Promise<void> }>
  }
  const coldId = SessionId('l5-rename-cold')
  const cold = await persistence.create({
    id: coldId,
    cwd: host.anchorDir,
    createdAt: Date.now(),
    version: SESSION_FORMAT_VERSION,
    isSeeded: false,
    delegationDepth: 0,
  })
  await cold.append([
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    {
      type: 'user/message', seq: 1, time: 1, surfaceOp: 'append',
      data: {
        id: MessageId('l5-rename-cold-user'),
        role: 'user',
        content: [{ type: 'text', text: 'cold seed turn' }],
        source: { kind: 'user' },
      },
    },
    { type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  await cold.flush()
  await cold.close()
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  // D3B pre-dispatch: the REAL carrier holds the exact cold B's initial
  // `session/follow` opening (the official readiness the selected Save waits
  // on). Every other endpoint passes through to the genuine Host stream.
  const carrier = hostRuntime.carrier as {
    openStream: InProcessHostCarrier['openStream']
    fetch: InProcessHostCarrier['fetch']
  }
  const originalOpenStream = carrier.openStream
  const originalFetch = carrier.fetch
  let holdFollowId: string | undefined
  let followHeld = (): boolean => false
  let releaseFollow = (): void => {}
  carrier.openStream = (endpoint, payload, signal, uplink) => {
    const source = originalOpenStream(endpoint, payload, signal, uplink)
    const target = endpoint === 'session/follow'
      ? String((payload as { readonly args?: { readonly request?: { readonly address?: { readonly sessionId?: unknown } } } })
        .args?.request?.address?.sessionId)
      : undefined
    if (target === undefined || target !== holdFollowId) return source
    holdFollowId = undefined
    let held = false
    followHeld = () => held
    return (async function* heldStream(): AsyncGenerator<unknown> {
      held = true
      await new Promise<void>((resolve, reject) => {
        releaseFollow = resolve
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      yield* source
    })()
  }
  // Every official `session/rename` unary call passes through the genuine
  // Host. The dispatch is recorded AT ENTRY (before the call is forwarded), so
  // the counter measures actual dispatch starts — a pending dispatched call
  // cannot escape a zero-dispatch observation. When armed, the REAL correlated
  // response is dropped only AFTER the Host committed the write.
  const renameCalls: string[] = []
  const renameDispatchCounts: number[] = []
  let clientSessionsAtDispatch: (() => Map<string, { readonly referenceCount: number }>) | undefined
  let dropRenameResponseFor: string | undefined
  let renameResponseDropped = false
  carrier.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    const renameRequest = url.endsWith('api/session/rename')
      ? (() => {
        const body = init?.body
        return typeof body === 'string'
          ? String((JSON.parse(body) as { readonly payload?: { readonly args?: { readonly request?: { readonly sessionId?: unknown } } } })
            .payload?.args?.request?.sessionId)
          : ''
      })()
      : undefined
    if (renameRequest !== undefined) {
      renameCalls.push(renameRequest)
      // The reference count observed AT the dispatch cut (after the selected
      // operation's own retain, before its release).
      renameDispatchCounts.push(clientSessionsAtDispatch?.().get(String(renameRequest))?.referenceCount ?? -1)
    }
    const response = await originalFetch(input, init)
    if (renameRequest === undefined) return response
    const sessionId = renameRequest
    if (dropRenameResponseFor !== undefined && sessionId === dropRenameResponseFor) {
      dropRenameResponseFor = undefined
      renameResponseDropped = true
      throw new Error('carrier lost the committed rename response')
    }
    return response
  }
  life.defer(() => {
    releaseFollow()
    carrier.openStream = originalOpenStream
    carrier.fetch = originalFetch
  })
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(() => client.dispose())
  clientSessionsAtDispatch = () => {
    const counts = new Map<string, { readonly referenceCount: number }>()
    for (const id of client.sessions.list.getSnapshot().ids) {
      counts.set(String(id), { referenceCount: client.sessions.retainInfo(id).getSnapshot().referenceCount })
    }
    return counts
  }
  const allocation = createSessionAllocationClient({
    remote: client.remote.piTuiSessionAllocation,
    generation: client.connection.generation,
  })
  life.defer(() => allocation.dispose())
  await host.ctx.plugin(SessionTitleService as never, {
    fallbackMaxWords: 5,
    fallbackMaxBytes: 40,
    maxTitleBytes: 80,
  } as never)
  const { RemoteSessionLifecycle } = await import('../../src/runtime/remote/session-lifecycle-remote.ts')
  const lifecycle = new RemoteSessionLifecycle(
    client.sessions,
    client.connection.generation,
    client.remote.workspace,
    client.remote.session,
    allocation,
    () => 'current',
  )
  const capture = lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  const workspace = await lifecycle.resolveWorkspace({ kind: 'host-path', path: host.anchorDir }, undefined, capture)
  const created = await lifecycle.create({ workspaceId: workspace.workspaceId, capture })
  assert.equal(created.outcome.kind, 'created')
  if (created.outcome.kind !== 'created') throw new Error('unreachable')
  const currentSessionId = SessionId(created.outcome.handle.session.id)
  await client.sessions.refresh()
  const currentSession = host.ctx.sessions.get(currentSessionId)
  assert.ok(currentSession, 'the current Session is created through the official post-controller lifecycle')
  currentSession.append('turn/start', { turn: 1 })
  currentSession.append('user/message', {
    id: MessageId('l5-rename-current-user'),
    role: 'user',
    content: [{ type: 'text', text: 'current seed turn' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  currentSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor('the official list is ready', () => client.sessions.list.getSnapshot().phase === 'ready')
  await client.sessions.refresh()
  await waitFor('the cold row is listed', () => client.sessions.list.getSnapshot().ids.includes(coldId))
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
  const archiveController = new AbortController()
  const diag = createDiag({ stderrLevel: 'off' })
  life.defer(() => diag.dispose())
  const workspaceArchive = new WorkspaceArchiveObservation({ facts, signal: archiveController.signal, diag })
  workspaceArchive.start()
  life.defer(() => {
    archiveController.abort()
    workspaceArchive.dispose()
  })
  const selectedTitle = new RemoteSelectedSessionTitle({
    sessions: client.sessions as never,
    generation,
    archiveEligibility: id => workspaceArchive.archiveState(id),
  })
  const action = new SessionArchiveActionOwner({
    mutation: undefined,
    observation: workspaceArchive,
    hasUnresolvedContent: () => false,
    currentSessionId: () => String(currentSessionId),
    selectedTitle,
    admitCurrent: sessionId => selectedTitle.admitCurrent(sessionId),
    currentRename: (intent, title, canDispatch) => selectedTitle.renameCurrent(intent.target.sessionId, title, intent.authority, canDispatch),
    diag,
  })
  const currentRef = client.sessions.retain(currentSessionId, { source: 'tuiMainView' })
  life.defer(() => currentRef.release())
  await currentRef.ready
  const currentReferencesBefore = client.sessions.retainInfo(currentSessionId).getSnapshot().referenceCount
  const presentation = new ProbePresentation()
  const owner = createSessionBrowserReadOwner({
    reader,
    presentation,
    captureSubject: () => ({
      subject: { currentSessionId: String(currentSessionId), currentCwd: host.anchorDir, isCurrent: () => true },
      scope: { sessionId: String(currentSessionId) } as unknown as SessionScope,
    }),
    diag,
    sessionId: () => String(currentSessionId),
    sessionWorkspaceFacts: facts,
    workspaceArchive,
    onRenameAdmission: target => action.renameAdmission(target),
    onRenameSession: (intent, rawTitle, liveAdmission, signal) =>
      action.rename(intent, rawTitle, liveAdmission, signal),
  })
  life.defer(() => owner.dispose())
  const ownerHandle = owner.open()
  await waitFor('the current row is listed', () => presentation.latest()?.rows.some(row => row.id === String(currentSessionId)) === true)
  await waitFor('the cold row is listed', () => presentation.latest()?.rows.some(row => row.id === String(coldId)) === true)
  const selectExact = async (id: ReturnType<typeof SessionId>): Promise<void> => {
    const request = presentation.requests.at(-1)!
    request.onInspectorSelection?.({ sessionId: String(id), origin: 'browse' })
    await waitFor('the exact Inspector cut is settled (ready, not refreshing)', () => {
      const inspector = presentation.latest()?.inspector
      return inspector?.sessionId === String(id) && inspector.state === 'ready' && inspector.refreshing !== true
    })
  }
  const revision = workspaceArchive.revision()
  const rowCold = presentation.latest()!.rows.find(row => row.id === String(coldId))!
  assert.equal(rowCold.formatStatus, 'current', 'the cold row carries the official current format fact')

  await selectExact(currentSessionId)
  const currentAdmission = presentation.requests[0]!.onRenameAdmission!(
    { sessionId: String(currentSessionId), viewRevision: revision, formatStatus: 'current' },
  )
  assert.equal(currentAdmission.kind, 'editable', JSON.stringify(currentAdmission))
  if (currentAdmission.kind !== 'editable') assert.fail('current read-owner admission')
  const current = await presentation.requests[0]!.onRenameSession!(currentAdmission.intent, 'bound selected title')
  assert.deepEqual(current, { kind: 'renamed', title: 'bound selected title', notice: 'Session renamed' })
  await host.ctx.sessions.flush(currentSession)
  const currentEvents = await persistence.open(currentSessionId as never, 'read')
  let currentTitles: readonly { type: string; data?: unknown }[] = []
  try { currentTitles = (await currentEvents.read()).events } finally { await currentEvents.close() }
  assert.deepEqual(currentTitles.filter(event => event.type === 'session/title'
    && (event.data as { source?: { kind?: string } }).source?.kind === 'user').map(event => (event.data as { title?: string }).title), ['bound selected title'])
  assert.equal(host.ctx.agents.get(currentSessionId)?.session, currentSession, 'the current exact Agent is unchanged')
  assert.equal(client.sessions.retainInfo(currentSessionId).getSnapshot().referenceCount, currentReferencesBefore,
    'the current selected rename leaves the pre-existing reference count unchanged')
  await waitFor('the post-mutation refresh adopts the current title', () =>
    presentation.latest()?.rows.find(row => row.id === String(currentSessionId))?.title === 'bound selected title')
  await selectExact(coldId)
  const coldAdmission = presentation.requests[0]!.onRenameAdmission!(
    { sessionId: String(coldId), viewRevision: workspaceArchive.revision(), formatStatus: 'current' },
  )
  assert.equal(coldAdmission.kind, 'editable', JSON.stringify(coldAdmission))
  if (coldAdmission.kind !== 'editable') assert.fail('cold read-owner admission')

  const coldOutcome = await presentation.requests[0]!.onRenameSession!(coldAdmission.intent, 'cold selected title')
  assert.deepEqual(coldOutcome, { kind: 'renamed', title: 'cold selected title', notice: 'Session renamed' })
  assert.equal(client.sessions.retainInfo(coldId).getSnapshot().referenceCount, 0,
    'the cold selected rename releases its one operation reference')
  const liveCold = host.ctx.sessions.get(coldId)
  assert.ok(liveCold, 'the official Host activation is the accepted cold behavior')
  await host.ctx.sessions.flush(liveCold)
  const coldEvents = await persistence.open(coldId as never, 'read')
  let coldTitles: readonly { type: string; data?: unknown }[] = []
  try { coldTitles = (await coldEvents.read()).events } finally { await coldEvents.close() }
  assert.deepEqual(coldTitles.filter(event => event.type === 'session/title'
    && (event.data as { source?: { kind?: string } }).source?.kind === 'user').map(event => (event.data as { title?: string }).title), ['cold selected title'])
  await waitFor('the open roster refreshes the accepted cold title', () =>
    presentation.latest()?.rows.find(row => row.id === String(coldId))?.title === 'cold selected title')

  // A REAL carrier reconnect after admission, before Save: the original
  // intent can never be re-targeted to the recovered generation and writes
  // nothing. This is the live-graph pre-dispatch stale boundary, not a fake.
  await selectExact(currentSessionId)
  const staleAdmission = presentation.requests[0]!.onRenameAdmission!(
    { sessionId: String(currentSessionId), viewRevision: workspaceArchive.revision(), formatStatus: 'current' },
  )
  assert.equal(staleAdmission.kind, 'editable', JSON.stringify(staleAdmission))
  if (staleAdmission.kind !== 'editable') assert.fail('pre-reconnect admission')
  const revisionBeforeReconnect = presentation.latest()?.workspace?.revision ?? 0
  const renamesBeforeReconnect = renameCalls.length
  client.connection.reconnect()
  await waitFor('the live carrier re-proves a newer Workspace baseline', () => {
    const workspace = presentation.latest()?.workspace
    return workspace !== undefined && workspace.baselineProven && workspace.revision > revisionBeforeReconnect
  })
  assert.deepEqual(await presentation.requests[0]!.onRenameSession!(staleAdmission.intent, 'must not write'),
    { kind: 'stale' })
  assert.equal(renameCalls.length, renamesBeforeReconnect, 'the stale intent does not reach the official rename endpoint')
  await host.ctx.sessions.flush(currentSession)
  const afterReconnect = await persistence.open(currentSessionId as never, 'read')
  let afterReconnectEvents: readonly { type: string; data?: unknown }[] = []
  try { afterReconnectEvents = (await afterReconnect.read()).events } finally { await afterReconnect.close() }
  assert.equal(afterReconnectEvents.filter(event => event.type === 'session/title').length,
    currentTitles.filter(event => event.type === 'session/title').length,
  'the reconnect-stale intent appends no title event')

  // Post-dispatch response loss on the REAL carrier. The official
  // `session/rename` unary call reaches the Host and commits; the genuine
  // correlated response is then dropped at the carrier boundary. The selected
  // operation must report indeterminate (never a known refusal, never a
  // retry), and the durable truth stays exactly one committed title.
  const titlesBeforeLoss = await (async () => {
    const handle = await persistence.open(currentSessionId as never, 'read')
    try {
      return (await handle.read()).events.filter(event => event.type === 'session/title').length
    } finally { await handle.close() }
  })()
  const renamesBeforeLoss = renameCalls.length
  dropRenameResponseFor = String(currentSessionId)
  await selectExact(currentSessionId)
  const unknownAdmission = presentation.requests[0]!.onRenameAdmission!(
    { sessionId: String(currentSessionId), viewRevision: workspaceArchive.revision(), formatStatus: 'current' },
  )
  assert.equal(unknownAdmission.kind, 'editable', JSON.stringify(unknownAdmission))
  if (unknownAdmission.kind !== 'editable') assert.fail('post-dispatch admission')
  assert.deepEqual(await presentation.requests[0]!.onRenameSession!(unknownAdmission.intent, 'committed then lost'),
    { kind: 'indeterminate', notice: 'Rename outcome unknown — do not retry automatically' })
  assert.equal(renameResponseDropped, true, 'the genuine correlated response was dropped after the Host commit')
  assert.equal(renameCalls.length, renamesBeforeLoss + 1, 'exactly one rename was dispatched; nothing was retried')
  await host.ctx.sessions.flush(currentSession)
  const afterUnknown = await persistence.open(currentSessionId as never, 'read')
  let afterUnknownEvents: readonly { type: string; data?: unknown }[] = []
  try { afterUnknownEvents = (await afterUnknown.read()).events } finally { await afterUnknown.close() }
  const afterLossTitles = afterUnknownEvents.filter(event => event.type === 'session/title')
  assert.equal(afterLossTitles.length, titlesBeforeLoss + 1,
    'the Host committed the lost-response title exactly once (durable truth, not a known success)')
  assert.equal((afterLossTitles.at(-1)?.data as { title?: string } | undefined)?.title, 'committed then lost')
  assert.equal(client.sessions.retainInfo(currentSessionId).getSnapshot().referenceCount, currentReferencesBefore,
    'the indeterminate operation still released its own reference')
  // The settled write triggers the read owner's authoritative post-write
  // refresh; the next exact Inspector cut is a NEW authoritative reading of
  // the committed title, not a re-read of the same dirty cut.
  await waitFor('the authoritative post-write refresh shows the committed lost-response title', () =>
    presentation.latest()?.rows.find(row => row.id === String(currentSessionId))?.title === 'committed then lost')

  const originalRetain = client.sessions.retain.bind(client.sessions)
  let injectCleanupFailure = false
  client.sessions.retain = ((target, retainOptions) => {
    const reference = originalRetain(target, retainOptions)
    if (!injectCleanupFailure) return reference
    const originalRelease = reference.release.bind(reference)
    ;(reference as { release: () => void }).release = () => {
      originalRelease()
      throw new Error('controlled reference release failure')
    }
    return reference
  }) as typeof client.sessions.retain
  try {
    injectCleanupFailure = true
    await selectExact(currentSessionId)
    const cleanupAdmission = presentation.requests[0]!.onRenameAdmission!(
      { sessionId: String(currentSessionId), viewRevision: workspaceArchive.revision(), formatStatus: 'current' },
    )
    assert.equal(cleanupAdmission.kind, 'editable', JSON.stringify(cleanupAdmission))
    if (cleanupAdmission.kind !== 'editable') assert.fail('cleanup admission')
    const cleanupOutcome = await presentation.requests[0]!.onRenameSession!(cleanupAdmission.intent, 'cleanup committed')
    assert.equal(cleanupOutcome.kind, 'committed-with-cleanup-issue')
    assert.equal((cleanupOutcome as { readonly title?: string }).title, 'cleanup committed')
  } finally {
    client.sessions.retain = originalRetain
  }
  await host.ctx.sessions.flush(currentSession)
  const afterCleanup = await persistence.open(currentSessionId as never, 'read')
  let afterCleanupEvents: readonly { type: string; data?: unknown }[] = []
  try { afterCleanupEvents = (await afterCleanup.read()).events } finally { await afterCleanup.close() }
  assert.equal(afterCleanupEvents.filter(event => event.type === 'session/title').length,
    afterLossTitles.length + 1,
    'the cleanup-issue result keeps its real committed title exactly once')
  assert.equal(client.sessions.retainInfo(currentSessionId).getSnapshot().referenceCount,
    currentReferencesBefore, 'the cleanup failure still released the operation reference once')

  // The original edit intent must be re-proved at the ACTUAL dispatch cut, not
  // only before the async title owner is entered. The REAL carrier holds B's
  // official `session/follow` opening; the original panel is retired while the
  // binding attempt and Connection generation remain unchanged. The official
  // `reference.ready` waiter must reject through the existing panel signal, the
  // selected write must do zero official rename and release its ONE operation
  // reference BEFORE the held opening is released; a fresh intent succeeds.
  await waitFor('the accepted cold title is painted before the ready-window case', () =>
    presentation.latest()?.rows.find(row => row.id === String(coldId))?.title === 'cold selected title')
  // The cold binding from the earlier cold write is released; the next retain
  // is a genuine new opening through the carrier.
  await waitFor('the cold operation reference from the earlier write is released', () =>
    client.sessions.retainInfo(coldId).getSnapshot().referenceCount === 0)
  await waitFor('the earlier cold binding is dropped', () => client.sessions.binding(coldId) === undefined)
  await selectExact(coldId)
  const readyAdmission = presentation.requests[0]!.onRenameAdmission!(
    { sessionId: String(coldId), viewRevision: workspaceArchive.revision(), formatStatus: 'current' },
  )
  assert.equal(readyAdmission.kind, 'editable', JSON.stringify(readyAdmission))
  if (readyAdmission.kind !== 'editable') assert.fail('ready-window admission')
  const generationBeforeReadyWindow = client.connection.generation.getSnapshot()
  const renamesBeforeReadyWindow = renameCalls.length
  // Narrow test-local call-through over the REAL `retain`: the unbound original
  // is saved and the exact reference `release` is observed once (receiver
  // preserved, original restored in finally). No synthetic ready/race.
  const originalRetainForRelease = client.sessions.retain
  const releasedSessions: string[] = []
  client.sessions.retain = function (this: unknown, ...args: Parameters<typeof originalRetainForRelease>) {
    const reference = originalRetainForRelease.apply(this, args)
    const originalRelease = reference.release
    reference.release = function (this: unknown) {
      releasedSessions.push(String(reference.sessionId))
      return originalRelease.call(reference)
    }
    return reference
  } as typeof client.sessions.retain
  holdFollowId = String(coldId)
  let readyOutcome: { readonly kind: string } | undefined
  const readyPromise = presentation.requests[0]!.onRenameSession!(readyAdmission.intent, 'must not write')
  try {
    await waitFor('the real carrier holds B\'s official opening', () => followHeld(), 5_000)
    assert.equal(renameCalls.length, renamesBeforeReadyWindow,
      'the held official opening precedes any rename dispatch')
    assert.equal(client.sessions.retainInfo(coldId).getSnapshot().referenceCount, 1,
      'the selected Save acquired exactly one operation reference for the held opening')
    ownerHandle.close()
    // The panel retirement aborts the existing read-owner controller; the
    // official `reference.ready` waiter must settle and release BEFORE the held
    // opening is allowed to complete.
    readyOutcome = await readyPromise
    assert.deepEqual(readyOutcome, { kind: 'stale' })
    // The release edge is observed WHILE the opening is still held: the official
    // reference was released exactly once, before `releaseFollow()` below.
    assert.equal(followHeld(), true, 'the official opening is still held at settlement')
    assert.deepEqual(releasedSessions, [String(coldId)], 'the operation reference was released exactly once, before the opening completed')
    assert.equal(client.sessions.retainInfo(coldId).getSnapshot().referenceCount, 0,
      'the operation reference count is already zero before the opening is released')
  } finally {
    releaseFollow()
    client.sessions.retain = originalRetainForRelease
  }
  assert.equal(renameCalls.length, renamesBeforeReadyWindow, 'the closed original panel reaches no official rename')
  assert.deepEqual(releasedSessions, [String(coldId)],
    'releasing the held opening afterwards triggers no second release')
  assert.equal(client.sessions.retainInfo(coldId).getSnapshot().referenceCount, 0,
    'the ready-window stale leaves no operation reference')
  assert.equal(client.connection.generation.getSnapshot(), generationBeforeReadyWindow,
    'the ready-window stale is not a generation change')
  const readyCold = host.ctx.sessions.get(coldId)
  assert.ok(readyCold, 'the cold Session remains persisted after the stale')
  await host.ctx.sessions.flush(readyCold)
  const afterReadyStale = await persistence.open(coldId as never, 'read')
  let afterReadyStaleEvents: readonly { type: string; data?: unknown }[] = []
  try { afterReadyStaleEvents = (await afterReadyStale.read()).events } finally { await afterReadyStale.close() }
  assert.equal(afterReadyStaleEvents.filter(event => event.type === 'session/title').length,
    coldTitles.filter(event => event.type === 'session/title').length,
    'a pre-dispatch ready-window stale appends no title event')

  // The fresh success after the stale is ALSO the already-bound, non-current B
  // positive: one INDEPENDENT official reference binds B in THIS operating
  // Client (n=1). The selected operation must then reuse that exact binding
  // through its own reference (n=2 at dispatch), release only its own (n=1),
  // leave the same exact binding in place, and append exactly one title.
  const independentBoundRef = client.sessions.retain(coldId, { source: 'controllerOperation' })
  life.defer(() => independentBoundRef.release())
  const independentBinding = await independentBoundRef.ready
  await waitFor('the independent reference opens the B history', () =>
    independentBinding.session.getSnapshot().openState === 'open')
  assert.equal(client.sessions.binding(coldId), independentBinding, 'B is bound in the operating Client')
  assert.equal(client.sessions.retainInfo(coldId).getSnapshot().referenceCount, 1, 'exactly the independent reference holds B')
  const originalRetainForBound = client.sessions.retain
  const boundReleases: string[] = []
  client.sessions.retain = function (this: unknown, ...args: Parameters<typeof originalRetainForBound>) {
    const reference = originalRetainForBound.apply(this, args)
    const originalRelease = reference.release
    reference.release = function (this: unknown) {
      boundReleases.push(String(reference.sessionId))
      return originalRelease.call(reference)
    }
    return reference
  } as typeof client.sessions.retain
  const boundTitleCountBefore = afterReadyStaleEvents.filter(event => event.type === 'session/title'
    && (event.data as { source?: { kind?: string } }).source?.kind === 'user').length
  const renamesBeforeBound = renameCalls.length
  owner.open()
  let boundOutcome: SessionRenameActionOutcome | undefined
  const onRenameSessionOf = (request: SessionBrowserPanelRequest): NonNullable<SessionBrowserPanelRequest['onRenameSession']> => {
    assert.ok(request.onRenameSession, 'the reopened request carries the selected rename owner')
    return request.onRenameSession
  }
  try {
    await waitFor('the reopened panel lists the bound B', () =>
      presentation.latest()?.rows.some(row => row.id === String(coldId)) === true)
    await selectExact(coldId)
    const boundAdmission = presentation.requests.at(-1)!.onRenameAdmission!(
      { sessionId: String(coldId), viewRevision: workspaceArchive.revision(), formatStatus: 'current' },
    )
    assert.equal(boundAdmission.kind, 'editable', JSON.stringify(boundAdmission))
    if (boundAdmission.kind !== 'editable') assert.fail('bound non-current B admission')
    boundOutcome = await onRenameSessionOf(presentation.requests.at(-1)!)(boundAdmission.intent, 'bound title reused')
  } finally {
    client.sessions.retain = originalRetainForBound
  }
  assert.deepEqual(boundOutcome, { kind: 'renamed', title: 'bound title reused', notice: 'Session renamed' })
  assert.equal(renameCalls.length, renamesBeforeBound + 1, 'the bound B write dispatched exactly one official rename')
  assert.equal(renameDispatchCounts.at(-1), 2,
    'AT the dispatch cut B is held by the independent reference AND the operation reference (n+1 = 2)')
  assert.equal(client.sessions.binding(coldId), independentBinding,
    'the SAME exact B binding remains after the operation (not replaced, not re-opened)')
  assert.equal(client.sessions.retainInfo(coldId).getSnapshot().referenceCount, 1,
    'the operation released only its own reference; the independent one still holds B')
  assert.deepEqual(boundReleases, [String(coldId)],
    'exactly one release belonged to the selected operation')
  const boundCold = host.ctx.sessions.get(coldId)
  assert.ok(boundCold, 'B remains live in the Host after the bound write')
  await host.ctx.sessions.flush(boundCold)
  const afterBound = await persistence.open(coldId as never, 'read')
  let afterBoundEvents: readonly { type: string; data?: unknown }[] = []
  try { afterBoundEvents = (await afterBound.read()).events } finally { await afterBound.close() }
  const boundUserTitles = afterBoundEvents.filter(event => event.type === 'session/title'
    && (event.data as { source?: { kind?: string } }).source?.kind === 'user')
  assert.equal(boundUserTitles.length, boundTitleCountBefore + 1,
    'the bound non-current write appended exactly one durable user title')
  assert.equal((boundUserTitles.at(-1)?.data as { title?: string } | undefined)?.title, 'bound title reused',
    'the durable value is the official normalized title')
})

/** A hold-aware scripted LLM: one real text turn, but the stream waits on an
 *  abort-aware gate so the Host Turn is genuinely RUNNING while held. */
class HeldTurnLlmAdapter extends (await import('@deepseek-ai/dsh-llm')).LlmAdapter {
  calls = 0
  private gate: Promise<void> | undefined
  private openGate: (() => void) | undefined

  hold(): () => void {
    this.gate = new Promise<void>(resolve => { this.openGate = resolve })
    return () => {
      const open = this.openGate
      this.gate = undefined
      this.openGate = undefined
      open?.()
    }
  }

  override listModels(provider: string): Promise<Array<{ provider: string; id: string; name: string }>> {
    return Promise.resolve([{ provider, id: 'smoke', name: 'Smoke Model' }])
  }

  override async *stream(options: import('@deepseek-ai/dsh-llm').GenerateOptions): AsyncIterable<import('@deepseek-ai/dsh-llm').StreamChunk> {
    this.calls += 1
    options.signal?.throwIfAborted()
    const gate = this.gate
    if (gate !== undefined) {
      const signal = options.signal
      if (signal === undefined) {
        await gate
      } else {
        await new Promise<void>((resolve, reject) => {
          const onAbort = (): void => {
            cleanup()
            reject(signal.reason instanceof Error ? signal.reason : new Error('LLM stream aborted'))
          }
          const cleanup = (): void => { signal.removeEventListener('abort', onAbort) }
          signal.addEventListener('abort', onAbort, { once: true })
          gate.then(() => { cleanup(); resolve() }, error => { cleanup(); reject(error) })
        })
      }
    }
    options.signal?.throwIfAborted()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'held reply' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'held reply' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

test('a selected Rename of cold B leaves the running A turn, its queued input and its exact owner untouched', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const llm = new HeldTurnLlmAdapter()
  const release = llm.hold()
  const host = await createRemoteApplicationHostFixture(life, 'l5-held-current-rename', { llmAdapter: llm })
  life.defer(release)
  const coldId = SessionId('l5-held-cold')
  const persistence = host.ctx.get('sessionPersistence') as unknown as {
    create(header: unknown, options?: unknown): Promise<{
      append(events: readonly unknown[]): Promise<void>
      flush(): Promise<void>
      close(): Promise<void>
    }>
    open(id: never, access: 'read'): Promise<{ read(): Promise<{ events: readonly { type: string; data?: unknown }[] }>; close(): Promise<void> }>
  }
  const cold = await persistence.create({
    id: coldId, cwd: host.anchorDir, createdAt: Date.now(), version: SESSION_FORMAT_VERSION, isSeeded: false, delegationDepth: 0,
  })
  await cold.append([
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    {
      type: 'user/message', seq: 1, time: 1, surfaceOp: 'append',
      data: { id: MessageId('l5-held-cold-user'), role: 'user', content: [{ type: 'text', text: 'cold seed turn' }], source: { kind: 'user' } },
    },
    { type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  await cold.flush()
  await cold.close()
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(() => client.dispose())
  const allocation = createSessionAllocationClient({
    remote: client.remote.piTuiSessionAllocation,
    generation: client.connection.generation,
  })
  life.defer(() => allocation.dispose())
  await host.ctx.plugin(SessionTitleService as never, {
    fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 80,
  } as never)
  const { RemoteSessionLifecycle } = await import('../../src/runtime/remote/session-lifecycle-remote.ts')
  const lifecycle = new RemoteSessionLifecycle(
    client.sessions,
    client.connection.generation,
    client.remote.workspace,
    client.remote.session,
    allocation,
    () => 'current',
  )
  const capture = lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  const workspace = await lifecycle.resolveWorkspace({ kind: 'host-path', path: host.anchorDir }, undefined, capture)
  const created = await lifecycle.create({ workspaceId: workspace.workspaceId, capture })
  assert.equal(created.outcome.kind, 'created')
  if (created.outcome.kind !== 'created') throw new Error('unreachable')
  const currentSessionId = SessionId(created.outcome.handle.session.id)
  await client.sessions.refresh()
  await waitFor('the official list is ready', () => client.sessions.list.getSnapshot().phase === 'ready')
  await waitFor('the cold row is listed', () => client.sessions.list.getSnapshot().ids.includes(coldId))

  // A is the current Session with a REAL running Turn and a REAL queued input.
  const currentRef = client.sessions.retain(currentSessionId, { source: 'tuiMainView' })
  life.defer(() => currentRef.release())
  await currentRef.ready
  const currentBinding = client.sessions.binding(currentSessionId)
  assert.ok(currentBinding, 'the current A binding is retained')
  const promptFace = currentBinding.session as unknown as {
    prompt(content: readonly { type: 'text'; text: string }[], mode: 'queue' | 'steer'): Promise<{ ok: boolean; error?: unknown }>
    getSnapshot(): { readonly openState?: string; readonly status?: string }
  }
  const opener = await promptFace.prompt([{ type: 'text', text: 'held opener turn' }], 'queue')
  assert.equal(opener.ok, true, `the opener must be accepted: ${JSON.stringify(opener.error)}`)
  await waitFor('the real model work for A is running', () => llm.calls === 1)
  const queued = await promptFace.prompt([{ type: 'text', text: 'queued input behind the held turn' }], 'queue')
  assert.equal(queued.ok, true, `the queued input must be accepted: ${JSON.stringify(queued.error)}`)
  const hostCurrent = host.ctx.agents.get(currentSessionId)
  assert.ok(hostCurrent, 'A has a live Host Agent')
  const sessionEvents = (): Array<{ type: string; data: unknown }> =>
    (hostCurrent.session as unknown as { snapshotEvents(): Array<{ type: string; data: unknown }> }).snapshotEvents()
  const queuedOccurrence = (): { target: string; rpcId: string } | undefined => {
    for (const event of sessionEvents()) {
      if (event.type !== 'agent/inbox/spliced') continue
      const parsed = JSON.stringify(event.data)
      if (!parsed.includes('queued input behind the held turn')) continue
      const data = event.data as { target: string; inserted?: Array<{ content?: Array<{ type: string; text?: string }>; source?: { rpcId?: string } }> }
      const first = data.inserted?.[0]
      return { target: data.target, rpcId: first?.source?.rpcId ?? '' }
    }
    return undefined
  }
  await waitFor('the queued input is spliced into the real next-turn inbox', () => queuedOccurrence() !== undefined)
  const queuedBefore = queuedOccurrence()!
  assert.equal(queuedBefore.target, 'next-turn')
  // The Host event cut of A's live Session log (an in-memory Host fact; this
  // case does not claim independently flushed A persistence).
  const eventCutBefore = sessionEvents().length
  // The current A reference count BEFORE the B write (the lifecycle's own
  // retained current plus the main-view reference); the B write must not
  // change it.
  const currentReferencesBefore = client.sessions.retainInfo(currentSessionId).getSnapshot().referenceCount
  assert.equal(currentReferencesBefore, 2, 'the pre-write A references are the lifecycle current + main view')
  const titlesBefore = sessionEvents().filter(event => event.type === 'session/title').length
  const aStatusRunning = (): boolean => hostCurrent.status === 'running'

  // The selected Rename of the COLD B through the real read owner/action
  // owner/adapter while A is held.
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
  const archiveController = new AbortController()
  const diag = createDiag({ stderrLevel: 'off' })
  life.defer(() => diag.dispose())
  const workspaceArchive = new WorkspaceArchiveObservation({ facts, signal: archiveController.signal, diag })
  workspaceArchive.start()
  life.defer(() => { archiveController.abort(); workspaceArchive.dispose() })
  const selectedTitle = new RemoteSelectedSessionTitle({
    sessions: client.sessions as never,
    generation,
    archiveEligibility: id => workspaceArchive.archiveState(id),
  })
  const action = new SessionArchiveActionOwner({
    mutation: undefined,
    observation: workspaceArchive,
    hasUnresolvedContent: () => false,
    currentSessionId: () => String(currentSessionId),
    selectedTitle,
    admitCurrent: sessionId => selectedTitle.admitCurrent(sessionId),
    currentRename: (intent, title, canDispatch) => selectedTitle.renameCurrent(intent.target.sessionId, title, intent.authority, canDispatch),
    diag,
  })
  const presentation = new ProbePresentation()
  const owner = createSessionBrowserReadOwner({
    reader,
    presentation,
    captureSubject: () => ({
      subject: { currentSessionId: String(currentSessionId), currentCwd: host.anchorDir, isCurrent: () => true },
      scope: { sessionId: String(currentSessionId) } as unknown as SessionScope,
    }),
    diag,
    sessionId: () => String(currentSessionId),
    sessionWorkspaceFacts: facts,
    workspaceArchive,
    onRenameAdmission: target => action.renameAdmission(target),
    onRenameSession: (intent, rawTitle, liveAdmission, signal) =>
      action.rename(intent, rawTitle, liveAdmission, signal),
  })
  life.defer(() => owner.dispose())
  owner.open()
  await waitFor('both rows are listed', () => {
    const ids = presentation.latest()?.rows.map(row => row.id) ?? []
    return ids.includes(String(currentSessionId)) && ids.includes(String(coldId))
  })
  await waitFor('A is still running with its queued input before the B write', () =>
    aStatusRunning() && queuedOccurrence() !== undefined && llm.calls === 1)
  const presentationRequest = presentation.requests[0]!
  presentationRequest.onInspectorSelection?.({ sessionId: String(coldId), origin: 'browse' })
  await waitFor('the exact cold Inspector title is ready', () => {
    const inspector = presentation.latest()?.inspector
    return inspector?.sessionId === String(coldId) && inspector.state === 'ready'
  })
  const admission = presentationRequest.onRenameAdmission!(
    { sessionId: String(coldId), viewRevision: workspaceArchive.revision(), formatStatus: 'current' },
  )
  assert.equal(admission.kind, 'editable', JSON.stringify(admission))
  if (admission.kind !== 'editable') assert.fail('held-A cold admission')
  const outcome = await presentationRequest.onRenameSession!(admission.intent, 'cold title while A is held')
  assert.deepEqual(outcome, { kind: 'renamed', title: 'cold title while A is held', notice: 'Session renamed' })

  // A retains the same exact owner, running turn and queued occurrence.
  assert.equal(host.ctx.agents.get(currentSessionId), hostCurrent, 'the same exact A Agent object')
  assert.equal(client.sessions.binding(currentSessionId), currentBinding, 'the same exact A Client binding')
  assert.equal(client.sessions.retainInfo(currentSessionId).getSnapshot().referenceCount, currentReferencesBefore,
    'the A reference count is unchanged (the B operation released its own reference)')
  assert.equal(aStatusRunning(), true, 'the held A Turn is still running')
  assert.equal(llm.calls, 1, 'the B title write dispatched no model work')
  assert.deepEqual(queuedOccurrence(), queuedBefore, 'the queued A occurrence keeps its exact target and rpcId')
  const afterWrite = sessionEvents()
  assert.ok(!afterWrite.slice(eventCutBefore).some(event =>
    event.type === 'turn/end' || event.type === 'agent/inbox/spliced' || event.type === 'user/message'),
    'the B rename neither ends A nor changes its queued input')
  assert.equal(afterWrite.filter(event => event.type === 'session/title').length, titlesBefore,
    'A\'s own title events are untouched')
  assert.equal(host.ctx.agents.get(currentSessionId)?.status, 'running')
  const liveCold = host.ctx.sessions.get(coldId)
  assert.ok(liveCold, 'the cold B was activated through the official Host (the accepted cold behavior)')
  await host.ctx.sessions.flush(liveCold)
  const coldEvents = await persistence.open(coldId as never, 'read')
  let coldTitles: readonly { type: string; data?: unknown }[] = []
  try { coldTitles = (await coldEvents.read()).events } finally { await coldEvents.close() }
  assert.deepEqual(coldTitles.filter(event => event.type === 'session/title'
    && (event.data as { source?: { kind?: string } }).source?.kind === 'user').map(event => (event.data as { title?: string }).title), ['cold title while A is held'])
  assert.equal(client.sessions.retainInfo(coldId).getSnapshot().referenceCount, 0,
    'the B operation reference was released once')

  // Release the held Turn: A completes normally and the queued input is
  // genuinely consumed (the queue was never discarded).
  release()
  await waitFor('the held A Turn completes', () => hostCurrent.status !== 'running', 20_000)
  await waitFor('the queued A input becomes a durable user row of the next Turn', () =>
    sessionEvents().some(event => event.type === 'user/message'
      && JSON.stringify(event.data).includes('queued input behind the held turn')), 20_000)
  assert.equal(llm.calls, 2, 'exactly the opener and the queued Turn ran; nothing extra')
})

test('selected Remote Fork at the real Workspace attach failure boundary reports the actual partial child and leaves the current owner unchanged', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'l5-selected-fork-attach-partial')
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const controller = host.ctx.get('sessionController') as unknown as {
    fork(request: unknown): Promise<unknown>
  }
  const originalFork = controller.fork
  let forkCalls = 0
  controller.fork = async function patchedFork(this: unknown, request: unknown) {
    forkCalls += 1
    return await originalFork.call(this, request)
  }
  life.defer(() => { controller.fork = originalFork })
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(() => client.dispose())
  const allocation = createSessionAllocationClient({
    remote: client.remote.piTuiSessionAllocation,
    generation: client.connection.generation,
  })
  life.defer(() => allocation.dispose())
  const { RemoteSessionLifecycle } = await import('../../src/runtime/remote/session-lifecycle-remote.ts')
  const lifecycle = new RemoteSessionLifecycle(
    client.sessions,
    client.connection.generation,
    client.remote.workspace,
    client.remote.session,
    allocation,
    () => 'current',
  )
  const capture = lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  const workspaceSelection = await lifecycle.resolveWorkspace({ kind: 'host-path', path: host.anchorDir }, undefined, capture)
  const created = await lifecycle.create({ workspaceId: workspaceSelection.workspaceId, capture })
  assert.equal(created.outcome.kind, 'created')
  if (created.outcome.kind !== 'created') throw new Error('unreachable')
  const currentSessionId = SessionId(created.outcome.handle.session.id)
  const appendCompletedTurn = (session: unknown, label: string): void => {
    const target = session as {
      append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
    }
    target.append('turn/start', { turn: 1 })
    target.append('user/message', {
      id: MessageId(`l5-fork-partial-${label}-user`),
      role: 'user',
      content: [{ type: 'text', text: `${label} completed turn` }],
      source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    target.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  }
  const currentSession = host.ctx.sessions.get(currentSessionId)
  assert.ok(currentSession, 'the current Session exists on the Host')
  appendCompletedTurn(currentSession, 'current')
  const sourceId = 'l5-selected-fork-attach-source'
  const sourceSession = await createLiveSession(host.ctx, { id: SessionId(sourceId), meta: { cwd: host.anchorDir } })
  appendCompletedTurn(sourceSession, 'source')
  const workspaceEntity = host.ctx.workspaceRegistry.list().find(
    workspace => String(workspace.id) === workspaceSelection.workspaceId,
  )
  assert.ok(workspaceEntity !== undefined, 'the selected fork source Workspace exists on the Host')
  await workspaceEntity.attachSession(SessionId(sourceId))
  let armAttachFailure = false
  const attemptedAttachIds: string[] = []
  const originalAttach = workspaceEntity.attachSession
  workspaceEntity.attachSession = async function patchedAttach(sessionId: unknown) {
    if (armAttachFailure) {
      armAttachFailure = false
      attemptedAttachIds.push(String(sessionId))
      throw new Error('controlled Workspace attach refusal')
    }
    return await originalAttach.call(this, sessionId as never)
  }
  life.defer(() => { workspaceEntity.attachSession = originalAttach })
  await client.sessions.refresh()
  await waitFor('the official list is ready', () => client.sessions.list.getSnapshot().phase === 'ready')
  await waitFor('both real rows are listed', () =>
    client.sessions.list.getSnapshot().ids.includes(currentSessionId)
    && client.sessions.list.getSnapshot().ids.includes(SessionId(sourceId)))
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
  const archiveController = new AbortController()
  const diag = createDiag({ stderrLevel: 'off' })
  life.defer(() => diag.dispose())
  const workspaceArchive = new WorkspaceArchiveObservation({ facts, signal: archiveController.signal, diag })
  workspaceArchive.start()
  life.defer(() => {
    archiveController.abort()
    workspaceArchive.dispose()
  })
  let rawForkResult: Awaited<ReturnType<typeof lifecycle.fork>> | undefined
  const action = new SessionArchiveActionOwner({
    mutation: undefined,
    observation: workspaceArchive,
    hasUnresolvedContent: () => false,
    currentSessionId: () => String(currentSessionId),
    onForkSession: async (target, canDispatch) => {
      const result = await lifecycle.fork({
        sourceSessionId: target.sessionId,
        selected: { canDispatch: () => canDispatch?.() === true },
      })
      rawForkResult = result
      if (result.outcome.kind === 'forked') {
        return {
          ownership: result.ownership,
          outcome: { kind: 'forked', sessionId: String(result.outcome.handle.session.id) },
        }
      }
      return { ownership: result.ownership, outcome: result.outcome }
    },
    diag,
  })
  const currentRef = client.sessions.retain(currentSessionId, { source: 'tuiMainView' })
  life.defer(() => currentRef.release())
  await currentRef.ready
  const currentBinding = client.sessions.binding(currentSessionId)
  assert.ok(currentBinding !== undefined, 'the current owner binding exists')
  const currentReferencesBefore = client.sessions.retainInfo(currentSessionId).getSnapshot().referenceCount
  const presentation = new ProbePresentation()
  const owner = createSessionBrowserReadOwner({
    reader,
    presentation,
    captureSubject: () => ({
      subject: { currentSessionId: String(currentSessionId), currentCwd: host.anchorDir, isCurrent: () => true },
      scope: { sessionId: String(currentSessionId) } as unknown as SessionScope,
    }),
    diag,
    sessionId: () => String(currentSessionId),
    sessionWorkspaceFacts: facts,
    workspaceArchive,
    onForkSession: (target, liveAdmission) => action.fork(target, liveAdmission),
  })
  life.defer(() => owner.dispose())
  owner.open()
  await waitFor('the real Browser roster lists the source and current rows', () =>
    presentation.latest()?.rows.some(row => row.id === sourceId) === true
    && presentation.latest()?.rows.some(row => row.id === String(currentSessionId)) === true)
  assert.equal(action.forkAvailable, true, 'the selected Fork entry is installed')
  armAttachFailure = true
  const target = {
    sessionId: sourceId,
    viewRevision: workspaceArchive.revision(),
    formatStatus: 'current' as const,
    origin: 'list' as const,
  }
  const outcome = await presentation.requests.at(-1)!.onForkSession!(target, () => true)
  assert.ok(rawForkResult !== undefined, 'the selected Fork crosses the real Remote lifecycle')
  assert.equal(rawForkResult.outcome.kind, 'published-with-error')
  if (rawForkResult.outcome.kind === 'published-with-error') {
    assert.equal(rawForkResult.outcome.error.code, 'session/workspace-attach-failed')
  }
  assert.equal(rawForkResult.ownership, 'current')
  assert.equal(outcome.kind, 'published-with-error')
  if (outcome.kind !== 'published-with-error') throw new Error('expected typed selected Fork partial')
  const childId = outcome.sessionId
  assert.equal(attemptedAttachIds.length, 1, 'the real Workspace attach operation is invoked once and never retried')
  assert.equal(attemptedAttachIds[0], childId, 'the failed attach names the actual published child id')
  assert.equal(outcome.notice, `Forked · ${childId} — workspace attach failed`)
  assert.equal(forkCalls, 1, 'exactly one official Host fork is dispatched')
  const childSession = host.ctx.sessions.get(SessionId(childId))
  assert.ok(childSession !== undefined, 'the published child exists on the Host')
  assert.equal(childSession.header.cwd, host.ctx.workspaceRegistry.environments.mainDirectory(workspaceEntity.defaultEnvironmentId), 'the published child carries the source Workspace directory')
  const hostSessions = host.ctx.sessions.list().map(session => String(session.id)).sort()
  assert.deepEqual(hostSessions, [String(currentSessionId), sourceId, childId].sort(),
    'the partial fork creates exactly one new Session')
  assert.equal(client.sessions.binding(currentSessionId), currentBinding,
    'the selected Fork leaves the current owner binding unchanged')
  assert.equal(client.sessions.retainInfo(currentSessionId).getSnapshot().referenceCount, currentReferencesBefore,
    'the selected Fork leaves the current owner reference count unchanged')
  assert.equal(client.sessions.binding(SessionId(childId)), undefined,
    'the partial child is never adopted as the current owner')
  assert.equal(client.sessions.retainInfo(SessionId(childId)).getSnapshot().referenceCount, 0,
    'the partial child is published without a retained main-view reference')
})
