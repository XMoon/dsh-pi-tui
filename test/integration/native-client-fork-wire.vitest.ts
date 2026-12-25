/**
 * Native Client Session fork over the REAL official rc.5 wire.
 *
 * REAL: the shared remote-application Host fixture (real Session store,
 * persistence, workspace registry, official SessionController and generated
 * `remote.session.fork`), the shared official Client/Gateway composition over
 * its in-process carrier, and the production `executeNativeForkSession`.
 * ABSENT: OS processes, a physical terminal and the TUI selection/title
 * surfaces.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage, MessageId } from '@deepseek-ai/dsh-llm'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRemoteClientRuntime, type RemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'
import { createRemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import { createRemoteApplicationHostFixture } from '../support/remote-application-fixture.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import {
  executeNativeForkSession,
  type NativeForkSessionSource,
} from '../../src/app/remote-process/native-client-fork.ts'

type Host = Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>
type LiveSession = Awaited<ReturnType<typeof createLiveSession>>

interface WireSessionEvent {
  readonly seq: number
  readonly type: string
  readonly data?: Record<string, unknown>
}

interface WireSessionSnapshot {
  readonly session: {
    readonly id: string
    readonly isSeeded: boolean
    readonly parentSession?: string
    readonly origin?: string
  }
  readonly inheritedEventCount: number
  readonly events: readonly WireSessionEvent[]
}

interface WorkspaceEntityLike {
  readonly id: string
  readonly sessionIds: readonly string[]
  attachSession(sessionId: SessionId): Promise<unknown>
}

interface WorkspaceRegistryLike {
  list(): readonly WorkspaceEntityLike[]
}

async function readLog(host: Host, sessionId: string): Promise<WireSessionSnapshot> {
  return await (host.ctx as unknown as {
    sessionQuery: { readSession(id: SessionId): Promise<WireSessionSnapshot> }
  }).sessionQuery.readSession(SessionId(sessionId))
}

function workspaceRegistry(host: Host): WorkspaceRegistryLike {
  return (host.ctx as unknown as { workspaceRegistry: WorkspaceRegistryLike }).workspaceRegistry
}

function appendCompletedTurn(session: LiveSession, turn: number, text: string): void {
  session.append('turn/start', { turn })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

interface ForkWire {
  readonly host: Host
  readonly client: RemoteClientRuntime
  readonly source: NativeForkSessionSource
  readonly lifetime: AbortController
}

async function mountForkWire(life: TestLifecycle, label: string): Promise<ForkWire> {
  const host = await createRemoteApplicationHostFixture(life, label)
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(() => client.dispose())
  const lifetime = new AbortController()
  life.defer(() => lifetime.abort())
  return {
    host,
    client,
    lifetime,
    source: { closed: false, lifetime, remote: client.remote, generation: client.connection.generation },
  }
}

async function createWorkspace(host: Host, client: RemoteClientRuntime, path: string): Promise<WorkspaceEntityLike> {
  const result = await client.remote.workspace.create({ path })
  assert.equal(result.ok, true, 'the official workspace create succeeds')
  if (!result.ok) throw new Error('unreachable')
  const workspaceId = String(result.value.workspace.workspaceId)
  const entity = workspaceRegistry(host).list().find(workspace => String(workspace.id) === workspaceId)
  assert.ok(entity !== undefined, 'the created workspace is in the real registry')
  return entity
}

async function createSourceWithCompletedTurns(
  host: Host,
  workspace: WorkspaceEntityLike,
  sessionId: string,
): Promise<LiveSession> {
  const session = await createLiveSession(host.ctx, { id: SessionId(sessionId), meta: { cwd: host.anchorDir } })
  session.append('session/title', { title: 'Fork wire source', messageSeqs: [], source: { kind: 'user' } })
  appendCompletedTurn(session, 1, 'first completed turn')
  appendCompletedTurn(session, 2, 'second completed turn')
  await workspace.attachSession(SessionId(sessionId))
  return session
}

test('the real wire forks at the default and explicit completed-turn cut with lineage and no UI side effects', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const wire = await mountForkWire(life, 'native-client-fork-wire-positive')
  const { host, client, source } = wire
  const workspace = await createWorkspace(host, client, host.anchorDir)
  const sourceId = 'native-fork-wire-source'
  await createSourceWithCompletedTurns(host, workspace, sourceId)
  const before = await readLog(host, sourceId)
  assert.equal(before.session.isSeeded, false)
  assert.equal(before.events.filter(event => event.type === 'turn/end').length, 2)
  assert.equal(before.events.filter(event => event.type === 'session/title').length, 1)
  const firstTurnEnd = before.events.find(event => event.type === 'turn/end'
    && (event.data as { readonly turn?: unknown } | undefined)?.turn === 1)
  assert.ok(firstTurnEnd !== undefined, 'the source has a first completed turn')
  const firstTurnEndSeq = firstTurnEnd.seq

  // A TUI ClientSessions.fork path would call projectList/onCreated/rename.
  // The Native dispatch bypasses it: any call here is a test failure.
  const sessionsFork = client.sessions as unknown as { fork(...args: unknown[]): Promise<unknown> }
  const originalSessionsFork = sessionsFork.fork
  let uiForkCalls = 0
  sessionsFork.fork = async () => {
    uiForkCalls += 1
    throw new Error('ClientSessions.fork must not be used by Native forkSession')
  }
  life.defer(() => { sessionsFork.fork = originalSessionsFork })

  const defaultFork = await executeNativeForkSession(source, sourceId)
  assert.equal(defaultFork.kind, 'committed', JSON.stringify(defaultFork))
  if (defaultFork.kind !== 'committed') throw new Error('unreachable')
  const defaultChildId = defaultFork.value.sessionId
  assert.notEqual(defaultChildId, sourceId)
  assert.equal(defaultFork.value.sessionId, defaultChildId)

  const defaultChild = await readLog(host, defaultChildId)
  assert.equal(defaultChild.session.id, defaultChildId)
  assert.equal(defaultChild.session.isSeeded, true, 'the child carries fork lineage')
  assert.equal(defaultChild.inheritedEventCount, before.events.length)
  assert.deepEqual(defaultChild.events.slice(0, before.events.length), before.events,
    'the child inherits the complete source prefix byte-for-byte')
  assert.equal(defaultChild.events[before.events.length]?.type, 'session/end-seed')
  assert.equal(defaultChild.events.length, before.events.length + 1,
    'a completed-turn boundary adds only the inherited seed marker')
  assert.equal(defaultChild.session.origin, undefined)
  assert.equal(defaultChild.session.parentSession, undefined)
  assert.equal(defaultChild.events.filter(event => event.type === 'session/title').length, 1,
    'no automatic title increment was emitted')

  const explicitFork = await executeNativeForkSession(source, sourceId, { atSeq: firstTurnEndSeq })
  assert.equal(explicitFork.kind, 'committed', JSON.stringify(explicitFork))
  if (explicitFork.kind !== 'committed') throw new Error('unreachable')
  const explicitChildId = explicitFork.value.sessionId
  const explicitChild = await readLog(host, explicitChildId)
  assert.equal(explicitChild.session.isSeeded, true)
  assert.equal(explicitChild.inheritedEventCount, firstTurnEndSeq + 1)
  assert.deepEqual(explicitChild.events.slice(0, firstTurnEndSeq + 1), before.events.slice(0, firstTurnEndSeq + 1),
    'the explicit atSeq cuts the exact inclusive source prefix')
  assert.equal(explicitChild.events[firstTurnEndSeq + 1]?.type, 'session/end-seed')
  assert.equal(explicitChild.events.length, firstTurnEndSeq + 2)
  assert.equal(explicitChild.events.some(event => event.type === 'turn/end'
    && (event.data as { readonly turn?: unknown } | undefined)?.turn === 2), false,
  'the earlier cut excludes the later completed turn')
  assert.equal(explicitChild.events.filter(event => event.type === 'session/title').length, 1)

  // Source events and header are untouched by both forks.
  const after = await readLog(host, sourceId)
  assert.deepEqual(after.events, before.events)
  assert.deepEqual(after.session, before.session)
  assert.equal(after.inheritedEventCount, before.inheritedEventCount)

  assert.equal(uiForkCalls, 0, 'the Native fork never enters the TUI ClientSessions.fork path')
  assert.equal(client.sessions.binding(SessionId(defaultChildId)), undefined,
    'the fork does not retain or select a child handle')
  assert.equal(client.sessions.binding(SessionId(explicitChildId)), undefined)
  const members = workspaceRegistry(host).list().find(entity => String(entity.id) === String(workspace.id))
  assert.ok(members !== undefined)
  assert.ok(members.sessionIds.includes(defaultChildId), 'the child was attached through the real workspace owner')
  assert.ok(members.sessionIds.includes(explicitChildId))
})

test('the real wire classifies official refusals, partial attach and a cold source without mutating the source', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const wire = await mountForkWire(life, 'native-client-fork-wire-negative')
  const { host, client, source } = wire
  const workspace = await createWorkspace(host, client, host.anchorDir)
  const sourceId = 'native-fork-wire-negative-source'
  await createSourceWithCompletedTurns(host, workspace, sourceId)
  const before = await readLog(host, sourceId)

  const missing = await executeNativeForkSession(source, 'native-fork-wire-missing')
  assert.equal(missing.kind, 'rejected')
  if (missing.kind === 'rejected') assert.equal(missing.code, 'session/not-found')

  const nonexistentAtSeq = before.events.at(-1)!.seq + 1
  const unavailable = await executeNativeForkSession(source, sourceId, { atSeq: nonexistentAtSeq })
  assert.equal(unavailable.kind, 'rejected')
  if (unavailable.kind === 'rejected') assert.equal(unavailable.code, 'session/fork-unavailable')

  const blankId = 'native-fork-wire-blank'
  await createLiveSession(host.ctx, { id: SessionId(blankId), meta: { cwd: host.anchorDir } })
  const blank = await executeNativeForkSession(source, blankId)
  assert.equal(blank.kind, 'rejected')
  if (blank.kind === 'rejected') assert.equal(blank.code, 'session/fork-unavailable')

  // Real workspace attach failure after the child was truly published.
  let armAttachFailure = false
  const originalAttach = workspace.attachSession
  workspace.attachSession = async function patchedAttach(sessionId: SessionId) {
    if (armAttachFailure) {
      armAttachFailure = false
      throw new Error('controlled Workspace attach refusal')
    }
    return await originalAttach.call(this, sessionId)
  }
  life.defer(() => { workspace.attachSession = originalAttach })
  armAttachFailure = true
  const partial = await executeNativeForkSession(source, sourceId)
  assert.equal(partial.kind, 'published-with-error', JSON.stringify(partial))
  if (partial.kind !== 'published-with-error') throw new Error('unreachable')
  assert.equal(partial.code, 'session/workspace-attach-failed')
  assert.equal(partial.workspaceId, String(workspace.id))
  assert.equal(typeof partial.sessionId, 'string')
  assert.notEqual(partial.sessionId, '')
  assert.match(partial.message, /could not attach to workspace/u)
  const partialChild = await readLog(host, partial.sessionId)
  assert.equal(partialChild.session.isSeeded, true)
  assert.equal(partialChild.inheritedEventCount, before.events.length)
  assert.ok(host.ctx.sessions.get(SessionId(partial.sessionId)) !== undefined,
    'the partial-publication child is a real Host Session')

  // A genuinely cold persisted source stays cold and byte-identical after fork.
  const coldId = 'native-fork-wire-cold'
  const coldPersistence = (host.ctx as unknown as {
    sessionPersistence: {
      create(header: unknown): Promise<{
        append(events: readonly unknown[]): Promise<void>
        flush(): Promise<void>
        close(): Promise<void>
      }>
    }
  }).sessionPersistence
  const coldHandle = await coldPersistence.create({
    version: SESSION_FORMAT_VERSION,
    id: SessionId(coldId),
    createdAt: 1_700_000_000_000,
    cwd: host.anchorDir,
    isSeeded: false,
  })
  try {
    await coldHandle.append([
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 1, data: { turn: 1, step: 1 } },
      {
        type: 'user/message', seq: 2, time: 2, surfaceOp: 'append',
        data: createUserMessage({ content: [{ type: 'text', text: 'cold question' }], source: { kind: 'user' } }),
      },
      {
        type: 'assistant/message', seq: 3, time: 3, surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: MessageId(`${coldId}-assistant`),
            role: 'assistant',
            content: [{ type: 'text', text: 'cold answer' }],
            source: { kind: 'model', provider: 'smoke', model: 'smoke-model' },
          },
          stream: [],
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      },
      { type: 'step/end', seq: 4, time: 4, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 5, time: 5, data: { turn: 1, reason: { kind: 'completed' } } },
    ])
    await coldHandle.flush()
  } finally {
    await coldHandle.close()
  }
  assert.equal(host.ctx.sessions.get(SessionId(coldId)), undefined, 'the source is genuinely cold')
  const coldBefore = await readLog(host, coldId)
  const coldFork = await executeNativeForkSession(source, coldId)
  assert.equal(coldFork.kind, 'committed', JSON.stringify(coldFork))
  if (coldFork.kind !== 'committed') throw new Error('unreachable')
  const coldAfter = await readLog(host, coldId)
  assert.deepEqual(coldAfter.session, coldBefore.session)
  assert.deepEqual(coldAfter.events, coldBefore.events)
  assert.equal(coldAfter.inheritedEventCount, coldBefore.inheritedEventCount)
  assert.equal(host.ctx.sessions.get(SessionId(coldId)), undefined,
    'forking a cold source neither activates nor migrates it')
  const coldChild = await readLog(host, coldFork.value.sessionId)
  assert.equal(coldChild.session.isSeeded, true)
  assert.equal(coldChild.inheritedEventCount, coldBefore.events.length)
  assert.deepEqual(coldChild.events.slice(0, coldBefore.events.length), coldBefore.events)
})
