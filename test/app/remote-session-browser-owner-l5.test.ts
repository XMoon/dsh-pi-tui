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
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { createSessionBrowserReadOwner } from '../../src/app/command/session-browser-read.ts'
import { SessionArchiveActionOwner } from '../../src/app/command/session-archive-action.ts'
import { RemoteSelectedSessionTitle } from '../../src/runtime/remote/selected-session-title-remote.ts'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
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
import { createSessionAllocationClient } from '../../src/app/remote/session-allocation.ts'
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
  currentSession.append('turn/start', { turn: 1 })
  currentSession.append('user/message', {
    id: MessageId('l5-rename-current-user'),
    role: 'user',
    content: [{ type: 'text', text: 'current seed turn' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  currentSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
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

test('L5 the selected Rename writes a bound current title and a cold exact reference title', async (t) => {
  const life = testLifecycle(t)
  const host = await createRemoteApplicationHostFixture(life, 'l5-selected-rename')
  const currentSessionId = SessionId('l5-rename-current')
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
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  const allocation = createSessionAllocationClient({
    remote: client.remote.piTuiSessionAllocation,
    generation: client.connection.generation,
  })
  await host.ctx.plugin(SessionTitleService as never, {
    fallbackMaxWords: 5,
    fallbackMaxBytes: 40,
    maxTitleBytes: 80,
  } as never)
  const { RemoteSessionLifecycle } = await import('../../src/runtime/remote/session-lifecycle-remote.ts')
  const lifecycle = new RemoteSessionLifecycle(client.sessions, client.connection.generation, client.remote.workspace, client.remote.session, allocation)
  const workspace = await lifecycle.resolveWorkspace({ kind: 'host-path', path: host.anchorDir })
  const created = await lifecycle.create({ sessionId: String(currentSessionId), workspaceId: workspace.workspaceId })
  assert.equal(created.outcome.kind, 'created')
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
  t.after(async () => {
    await allocation.dispose()
    await client.dispose()
    await hostRuntime.dispose()
    await host.dispose()
  })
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
  const workspaceArchive = new WorkspaceArchiveObservation({ facts, signal: archiveController.signal, diag: createDiag({ stderrLevel: 'off' }) })
  workspaceArchive.start()
  t.after(() => {
    archiveController.abort()
    workspaceArchive.dispose()
  })
  const selectedTitle = new RemoteSelectedSessionTitle({
    sessions: client.sessions as never,
    generation,
    archiveEligibility: () => 'current',
  })
  const action = new SessionArchiveActionOwner({
    mutation: undefined,
    observation: workspaceArchive,
    hasUnresolvedContent: () => false,
    currentSessionId: () => String(currentSessionId),
    selectedTitle,
    admitCurrent: sessionId => selectedTitle.admitCurrent(sessionId),
    currentRename: (intent, title) => selectedTitle.renameCurrent(intent.target.sessionId, title, intent.authority),
    diag: createDiag({ stderrLevel: 'off' }),
  })
  const currentRef = client.sessions.retain(currentSessionId, { source: 'tuiMainView' })
  await currentRef.ready
  const currentReferencesBefore = client.sessions.retainInfo(currentSessionId).getSnapshot().referenceCount
  t.after(() => currentRef.release())
  const presentation = new ProbePresentation()
  const diag = createDiag({ stderrLevel: 'off' })
  t.after(() => diag.dispose())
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
    onRenameSession: (intent, rawTitle, liveAdmission, exactTitle, signal) =>
      action.rename(intent, rawTitle, liveAdmission, exactTitle, signal),
  })
  t.after(() => owner.dispose())
  const ownerHandle = owner.open()
  await waitFor('the current row is listed', () => presentation.latest()?.rows.some(row => row.id === String(currentSessionId)) === true)
  await waitFor('the cold row is listed', () => presentation.latest()?.rows.some(row => row.id === String(coldId)) === true)
  const selectExact = async (id: ReturnType<typeof SessionId>): Promise<void> => {
    const request = presentation.requests.at(-1)!
    request.onInspectorSelection?.({ sessionId: String(id), origin: 'browse' })
    await waitFor('the exact Inspector title is ready', () => {
      const inspector = presentation.latest()?.inspector
      return inspector?.sessionId === String(id) && inspector.state === 'ready'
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
  assert.equal(currentTitles.filter(event => event.type === 'session/title'
    && (event.data as { source?: { kind?: string } }).source?.kind === 'user').length, 1)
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
  assert.equal(coldTitles.filter(event => event.type === 'session/title'
    && (event.data as { source?: { kind?: string } }).source?.kind === 'user').length, 1,
  'the cold selected title is the one durable user title event')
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
  client.connection.reconnect()
  await waitFor('the live carrier re-proves a newer Workspace baseline', () => {
    const workspace = presentation.latest()?.workspace
    return workspace !== undefined && workspace.baselineProven && workspace.revision > revisionBeforeReconnect
  })
  assert.deepEqual(await presentation.requests[0]!.onRenameSession!(staleAdmission.intent, 'must not write'),
    { kind: 'stale' })
  await host.ctx.sessions.flush(currentSession)
  const afterReconnect = await persistence.open(currentSessionId as never, 'read')
  let afterReconnectEvents: readonly { type: string; data?: unknown }[] = []
  try { afterReconnectEvents = (await afterReconnect.read()).events } finally { await afterReconnect.close() }
  assert.equal(afterReconnectEvents.filter(event => event.type === 'session/title').length,
    currentTitles.filter(event => event.type === 'session/title').length,
  'the reconnect-stale intent appends no title event')

  // Controlled production-graph post-dispatch failures. The real Client
  // binding/retain lifecycle is used; only the exact Host result or release
  // seam is substituted, so the selected action owner/adapter/read-owner path
  // is the production one.
  const liveBinding = client.sessions.binding(currentSessionId)
  assert.ok(liveBinding, 'the current binding remains after reconnect recovery')
  const originalRename = liveBinding.session.rename
  liveBinding.session.rename = (async () => ({ ok: false, error: { code: 'gateway/cancelled' } })) as unknown as typeof liveBinding.session.rename
  try {
    await selectExact(currentSessionId)
    const unknownAdmission = presentation.requests[0]!.onRenameAdmission!(
      { sessionId: String(currentSessionId), viewRevision: workspaceArchive.revision(), formatStatus: 'current' },
    )
    assert.equal(unknownAdmission.kind, 'editable', JSON.stringify(unknownAdmission))
    if (unknownAdmission.kind !== 'editable') assert.fail('post-dispatch admission')
    assert.deepEqual(await presentation.requests[0]!.onRenameSession!(unknownAdmission.intent, 'unknown write'),
      { kind: 'indeterminate', notice: 'Rename outcome unknown — do not retry automatically' })
  } finally {
    liveBinding.session.rename = originalRename
  }
  await host.ctx.sessions.flush(currentSession)
  const afterUnknown = await persistence.open(currentSessionId as never, 'read')
  let afterUnknownEvents: readonly { type: string; data?: unknown }[] = []
  try { afterUnknownEvents = (await afterUnknown.read()).events } finally { await afterUnknown.close() }
  assert.equal(afterUnknownEvents.filter(event => event.type === 'session/title').length,
    currentTitles.filter(event => event.type === 'session/title').length,
  'the post-dispatch unknown does not append a durable title')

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
    currentTitles.filter(event => event.type === 'session/title').length + 1,
  'the cleanup-issue result keeps its real committed title exactly once')
  assert.equal(client.sessions.retainInfo(currentSessionId).getSnapshot().referenceCount,
    currentReferencesBefore, 'the cleanup failure still released the operation reference once')

  // The original edit intent must be re-proved at the ACTUAL dispatch cut, not
  // only before the async title owner is entered. Hold the real official
  // binding/ready acquisition for a cold target, retire the original panel
  // while the binding and Connection generation remain unchanged, then release.
  // The selected write must do zero official rename and release its ONE
  // operation reference; a fresh intent afterwards must still succeed.
  await waitFor('the accepted cold title is painted before the ready-window case', () =>
    presentation.latest()?.rows.find(row => row.id === String(coldId))?.title === 'cold selected title')
  await selectExact(coldId)
  const readyAdmission = presentation.requests[0]!.onRenameAdmission!(
    { sessionId: String(coldId), viewRevision: workspaceArchive.revision(), formatStatus: 'current' },
  )
  assert.equal(readyAdmission.kind, 'editable', JSON.stringify(readyAdmission))
  if (readyAdmission.kind !== 'editable') assert.fail('ready-window admission')
  const generationBeforeReadyWindow = client.connection.generation.getSnapshot()
  const originalRetainForReady = client.sessions.retain.bind(client.sessions)
  let signalReadyStart!: () => void
  const readyStarted = new Promise<void>(resolve => { signalReadyStart = resolve })
  let releaseReady!: () => void
  const readyGate = new Promise<void>(resolve => { releaseReady = resolve })
  let controlledReleaseCalls = 0
  let controlledRenameCalls = 0
  client.sessions.retain = ((target, retainOptions) => {
    const reference = originalRetainForReady(target, retainOptions)
    if (String(target) !== String(coldId)) return reference
    const binding = reference.binding
    const originalRename = binding.session.rename.bind(binding.session)
    ;(binding.session as { rename: typeof binding.session.rename }).rename = (async (...args) => {
      controlledRenameCalls += 1
      return originalRename(...args)
    }) as typeof binding.session.rename
    const originalRelease = reference.release.bind(reference)
    ;(reference as { release: () => void }).release = () => {
      controlledReleaseCalls += 1
      originalRelease()
    }
    const originalReady = reference.ready
    const retainSignal = retainOptions.signal
    const officialReady = readyGate.then(() => originalReady)
    // The held official opening is a controlled test seam; the production
    // signal must still cancel THIS waiter before the held gate is released.
    officialReady.catch(() => {})
    const aborted = new Promise<never>((_, reject) => {
      if (retainSignal === undefined) return
      if (retainSignal.aborted) {
        reject(retainSignal.reason)
        return
      }
      retainSignal.addEventListener('abort', () => reject(retainSignal.reason), { once: true })
    })
    signalReadyStart()
    return {
      ...reference,
      ready: (async () => await Promise.race([officialReady, aborted]))(),
    } as unknown as typeof reference
  }) as typeof client.sessions.retain
  let readyOutcome: { readonly kind: string } | undefined
  try {
    const readyPromise = presentation.requests[0]!.onRenameSession!(readyAdmission.intent, 'must not write')
    await readyStarted
    ownerHandle.close()
    // The panel retirement aborts the existing read-owner controller. The
    // selected waiter must settle and release BEFORE the held opening gate is
    // released; the gate is only a test seam for the official pending open.
    readyOutcome = await readyPromise
    assert.deepEqual(readyOutcome, { kind: 'stale' })
    assert.equal(controlledReleaseCalls, 1, 'retirement releases before the held opening settles')
  } finally {
    releaseReady()
    client.sessions.retain = originalRetainForReady
  }
  assert.equal(controlledRenameCalls, 0, 'the closed original panel reaches no official rename')
  assert.equal(controlledReleaseCalls, 1, 'the held acquisition releases its one reference once')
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

  // A fresh admission after the stale must still write through the same
  // production read owner -> action owner -> official sink.
  owner.open()
  await waitFor('the reopened panel lists the cold target', () =>
    presentation.latest()?.rows.some(row => row.id === String(coldId)) === true)
  await selectExact(coldId)
  const freshReadyAdmission = presentation.requests.at(-1)!.onRenameAdmission!(
    { sessionId: String(coldId), viewRevision: workspaceArchive.revision(), formatStatus: 'current' },
  )
  assert.equal(freshReadyAdmission.kind, 'editable', JSON.stringify(freshReadyAdmission))
  if (freshReadyAdmission.kind !== 'editable') assert.fail('fresh ready admission')
  const freshReadyOutcome = await presentation.requests.at(-1)!.onRenameSession!(
    freshReadyAdmission.intent, 'ready window recovered',
  )
  assert.deepEqual(freshReadyOutcome, { kind: 'renamed', title: 'ready window recovered', notice: 'Session renamed' })
  const freshCold = host.ctx.sessions.get(coldId)
  assert.ok(freshCold, 'the cold Session remains persisted after the fresh write')
  await host.ctx.sessions.flush(freshCold)
  const afterFresh = await persistence.open(coldId as never, 'read')
  let afterFreshEvents: readonly { type: string; data?: unknown }[] = []
  try { afterFreshEvents = (await afterFresh.read()).events } finally { await afterFresh.close() }
  assert.equal(afterFreshEvents.filter(event => event.type === 'session/title').length,
    coldTitles.filter(event => event.type === 'session/title').length + 1,
    'a fresh admitted intent appends exactly one durable title')
})
