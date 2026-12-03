/**
 * SB-3: the Workspace archive mutation adapters.
 *
 * These cases own the detached outcome taxonomy both backends must agree on:
 * a durable archive/unarchive ACK, a proved active refusal that preserves the
 * official activity, a proved typed refusal, and a dispatched-but-unprovable
 * result. An archive ACK is never a stop receipt.
 *
 * @module @xmoon76/dsh-pi-tui/session-archive-mutation.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DirectSessionArchiveMutation,
  type DirectWorkspaceArchiveRegistryLike,
} from '../../src/runtime/direct/session-archive-mutation-direct.ts'
import { detachArchiveActivity } from '../../src/runtime/session-archive-mutation-port.ts'
import {
  RemoteSessionArchiveMutation,
  remoteArchiveFailureOf,
  type RemoteWorkspaceArchiveNamespaceLike,
} from '../../src/runtime/remote/session-archive-mutation-remote.ts'
import type {
  RemoteConnectionGeneration,
  RemoteConnectionGenerationSource,
  RemoteReadResult,
} from '../../src/runtime/remote/session-reader-remote.ts'

const sessionId = 'session-archive-target'

function directContext(registry: DirectWorkspaceArchiveRegistryLike | undefined): { get(name: string): unknown } {
  return { get: name => (name === 'workspaceRegistry' ? registry : undefined) }
}

function registryOf(overrides: Partial<DirectWorkspaceArchiveRegistryLike> = {}): {
  readonly registry: DirectWorkspaceArchiveRegistryLike
  readonly calls: string[]
} {
  const calls: string[] = []
  const registry: DirectWorkspaceArchiveRegistryLike = {
    archiveSession: async (id, options) => { calls.push(`archive:${id}:${options?.stopActivity === true ? 'stop' : 'plain'}`) },
    unarchiveSession: async (id) => { calls.push(`unarchive:${id}`) },
    pinSession: async (id) => { calls.push(`pin:${id}`) },
    unpinSession: async (id) => { calls.push(`unpin:${id}`) },
    ...overrides,
  }
  return { registry, calls }
}

test('Direct: one archive dispatches ONE registry write and never claims a stop it did not request', async () => {
  const { registry, calls } = registryOf()
  const port = new DirectSessionArchiveMutation(directContext(registry))
  assert.deepEqual(await port.archive(sessionId), { kind: 'archived', stopRequested: false })
  assert.deepEqual(calls, [`archive:${sessionId}:plain`])
  assert.deepEqual(await port.archive(sessionId, { stopActivity: true }), { kind: 'archived', stopRequested: true })
  assert.equal(calls.length, 2, 'the caller dispatches once per gesture; the adapter never retries')
})

test('Direct: the active refusal keeps the official activity verbatim and writes nothing', async () => {
  const activity = [
    { kind: 'turn' },
    { kind: 'job', items: [{ id: 'job-1', label: 'Build' }] },
  ]
  const { registry } = registryOf({
    archiveSession: async () => {
      const error = new Error('session has running work')
      error.name = 'WorkspaceActiveSessionError'
      Object.assign(error, { activity })
      throw error
    },
  })
  const port = new DirectSessionArchiveMutation(directContext(registry))
  assert.deepEqual(await port.archive(sessionId), {
    kind: 'active-refusal',
    activity: [
      { kind: 'turn' },
      { kind: 'job', items: [{ id: 'job-1', label: 'Build' }] },
    ],
  })
})

test('Direct: a typed unknown Session is a proven refusal, any other failure is indeterminate', async () => {
  const notFound = new Error('unknown session')
  notFound.name = 'WorkspaceUnknownSessionError'
  const { registry } = registryOf({
    archiveSession: async () => { throw notFound },
    unarchiveSession: async () => { throw new Error('storage write failed') },
  })
  const port = new DirectSessionArchiveMutation(directContext(registry))
  assert.deepEqual(await port.archive(sessionId), {
    kind: 'refused',
    code: 'session/not-found',
    message: 'unknown session',
  })
  assert.equal((await port.unarchive(sessionId)).kind, 'indeterminate',
    'a fault after the registry enqueued the write is not a refusal')
})

test('Direct: an unavailable registry and a successful unarchive stay truthful', async () => {
  const unavailable = new DirectSessionArchiveMutation(directContext(undefined))
  assert.equal((await unavailable.archive(sessionId)).kind, 'refused')
  assert.equal((await unavailable.unarchive(sessionId)).kind, 'refused')
  const { registry, calls } = registryOf()
  const port = new DirectSessionArchiveMutation(directContext(registry))
  assert.deepEqual(await port.unarchive(sessionId), { kind: 'unarchived' })
  assert.deepEqual(calls, [`unarchive:${sessionId}`])
})

test('activity detachment keeps known families with items and drops malformed ones', () => {
  assert.deepEqual(detachArchiveActivity(undefined), [])
  assert.deepEqual(detachArchiveActivity(['x', { kind: 1 }, { kind: 'turn' }, { kind: 'subagent', items: [{ id: 2 }, { id: 's' }] }]), [
    { kind: 'turn' },
    { kind: 'subagent', items: [{ id: 's' }] },
  ])
})

function remoteNamespace(
  reply: () => Promise<RemoteReadResult<{ readonly archivedSessionIds: readonly string[] }>>,
  pinReply?: () => Promise<RemoteReadResult<{ readonly pinnedSessionIds: readonly string[] }>>,
): {
  readonly namespace: RemoteWorkspaceArchiveNamespaceLike
  readonly calls: string[]
} {
  const calls: string[] = []
  const settlePin = async (): Promise<RemoteReadResult<{ readonly pinnedSessionIds: readonly string[] }>> =>
    await (pinReply ?? (async () => ({ ok: true as const, value: { pinnedSessionIds: [] as readonly string[] } })))()
  return {
    calls,
    namespace: {
      archiveSession: async (request) => {
        calls.push(`archive:${request.sessionId}:${request.stopActivity === true ? 'stop' : 'plain'}`)
        return await reply()
      },
      unarchiveSession: async (request) => {
        calls.push(`unarchive:${request.sessionId}`)
        return await reply()
      },
      pinSession: async (request) => {
        calls.push(`pin:${request.sessionId}`)
        return await settlePin()
      },
      unpinSession: async (request) => {
        calls.push(`unpin:${request.sessionId}`)
        return await settlePin()
      },
    },
  }
}

function remoteGeneration(): {
  readonly source: RemoteConnectionGenerationSource
  generation: RemoteConnectionGeneration | undefined
} {
  const state = { generation: { id: 'gen-1' } as RemoteConnectionGeneration | undefined }
  return {
    get source() {
      return {
        getSnapshot: () => state.generation,
        subscribe: () => () => {},
      }
    },
    get generation() { return state.generation },
    set generation(next: RemoteConnectionGeneration | undefined) { state.generation = next },
  }
}

test('Remote: a durable archive reply is acknowledged on the SAME generation only', async () => {
  const { namespace, calls } = remoteNamespace(async () => ({ ok: true, value: { archivedSessionIds: [sessionId] } }))
  const generation = remoteGeneration()
  const port = new RemoteSessionArchiveMutation(namespace, generation.source)
  assert.deepEqual(await port.archive(sessionId, { stopActivity: true }), { kind: 'archived', stopRequested: true })
  assert.deepEqual(calls, [`archive:${sessionId}:stop`])

  const changed = remoteNamespace(async () => {
    generation.generation = { id: 'gen-2' }
    return { ok: true, value: { archivedSessionIds: [sessionId] } }
  })
  const raced = new RemoteSessionArchiveMutation(changed.namespace, generation.source)
  const outcome = await raced.unarchive(sessionId)
  assert.equal(outcome.kind, 'indeterminate', 'a superseded generation reply is never applied as this scope success')
})

test('Remote: the official active refusal and typed refusals keep their real codes', async () => {
  const { namespace } = remoteNamespace(async () => ({
    ok: false,
    error: {
      code: 'workspace/session-active',
      details: { sessionId, activity: [{ kind: 'turn' }] },
    },
  }))
  const generation = remoteGeneration()
  const port = new RemoteSessionArchiveMutation(namespace, generation.source)
  assert.deepEqual(await port.archive(sessionId), { kind: 'active-refusal', activity: [{ kind: 'turn' }] })

  const denied = remoteNamespace(async () => ({
    ok: false,
    error: { code: 'remote-access/denied', message: 'not allowed' },
  }))
  assert.deepEqual(
    await new RemoteSessionArchiveMutation(denied.namespace, generation.source).archive(sessionId),
    { kind: 'refused', code: 'remote-access/denied', message: 'not allowed' },
  )
})

test('Remote: a dispatched transport failure, a gateway fault and a missing connection are distinguished', async () => {
  const generation = remoteGeneration()
  const thrown = remoteNamespace(async () => { throw new Error('carrier closed') })
  assert.equal((await new RemoteSessionArchiveMutation(thrown.namespace, generation.source).archive(sessionId)).kind,
    'indeterminate')
  const internal = remoteNamespace(async () => ({ ok: false, error: { code: 'gateway/internal', message: 'boom' } }))
  assert.equal((await new RemoteSessionArchiveMutation(internal.namespace, generation.source).unarchive(sessionId)).kind,
    'indeterminate')
  generation.generation = undefined
  const missing = remoteNamespace(async () => ({ ok: true, value: { archivedSessionIds: [] } }))
  const unavailable = await new RemoteSessionArchiveMutation(missing.namespace, generation.source).archive(sessionId)
  assert.equal(unavailable.kind, 'refused')
  assert.deepEqual(missing.calls, [], 'no call is dispatched without a current generation')
})

test('Remote: the failure classifier never invents a refusal for an unknown code', () => {
  assert.equal(remoteArchiveFailureOf({ code: 'workspace/unknown-fault' }).kind, 'indeterminate')
  assert.equal(remoteArchiveFailureOf(undefined).kind, 'indeterminate')
  assert.equal(remoteArchiveFailureOf({ code: 'session/not-found' }).kind, 'refused')
})

test('Direct: pin and unpin dispatch ONE registry write and classify the official typed failures', async () => {
  const { registry, calls } = registryOf()
  const port = new DirectSessionArchiveMutation(directContext(registry))
  assert.deepEqual(await port.pin(sessionId), { kind: 'pinned' })
  assert.deepEqual(await port.unpin(sessionId), { kind: 'unpinned' })
  assert.deepEqual(calls, [`pin:${sessionId}`, `unpin:${sessionId}`], 'one caller gesture is one registry write')

  const unknown = new Error('unknown session')
  unknown.name = 'WorkspaceUnknownSessionError'
  const archived = new Error('session is archived')
  archived.name = 'WorkspaceArchivedSessionPinError'
  const failed = registryOf({ pinSession: async () => { throw unknown } })
  assert.deepEqual(await new DirectSessionArchiveMutation(directContext(failed.registry)).pin(sessionId), {
    kind: 'refused',
    code: 'session/not-found',
    message: 'unknown session',
  })
  const archivedPort = new DirectSessionArchiveMutation(directContext(registryOf({
    pinSession: async () => { throw archived },
  }).registry))
  assert.deepEqual(await archivedPort.pin(sessionId), {
    kind: 'refused',
    code: 'gateway/bad-request',
    message: 'session is archived',
  }, 'the official archived-pin refusal is a proved request rejection, not a new error taxonomy')
  const faulted = registryOf({ unpinSession: async () => { throw new Error('storage write failed') } })
  assert.equal((await new DirectSessionArchiveMutation(directContext(faulted.registry)).unpin(sessionId)).kind,
    'indeterminate', 'a fault after the registry enqueued the write is not a refusal')
  const unavailable = new DirectSessionArchiveMutation(directContext(undefined))
  assert.equal((await unavailable.pin(sessionId)).kind, 'refused')
  assert.equal((await unavailable.unpin(sessionId)).kind, 'refused')
})

test('Remote: a same-generation pin ACK, an archived rejection and an old-generation reply stay distinct', async () => {
  const generation = remoteGeneration()
  const pinnedSet = Object.freeze(['session-pinned-first', sessionId])
  const { namespace, calls } = remoteNamespace(
    async () => ({ ok: true, value: { archivedSessionIds: [] } }),
    async () => ({ ok: true, value: { pinnedSessionIds: pinnedSet } }),
  )
  const port = new RemoteSessionArchiveMutation(namespace, generation.source)
  assert.deepEqual(await port.pin(sessionId), { kind: 'pinned' })
  assert.deepEqual(await port.unpin(sessionId), { kind: 'unpinned' })
  assert.deepEqual(calls, [`pin:${sessionId}`, `unpin:${sessionId}`])

  const archived = remoteNamespace(
    async () => ({ ok: true, value: { archivedSessionIds: [] } }),
    async () => ({ ok: false, error: { code: 'gateway/bad-request', message: 'archived' } }),
  )
  assert.deepEqual(await new RemoteSessionArchiveMutation(archived.namespace, generation.source).pin(sessionId), {
    kind: 'refused',
    code: 'gateway/bad-request',
    message: 'archived',
  })
  const unknown = remoteNamespace(
    async () => ({ ok: true, value: { archivedSessionIds: [] } }),
    async () => ({ ok: false, error: { code: 'gateway/internal', message: 'boom' } }),
  )
  assert.equal((await new RemoteSessionArchiveMutation(unknown.namespace, generation.source).pin(sessionId)).kind,
    'indeterminate')

  const stale = remoteNamespace(
    async () => ({ ok: true, value: { archivedSessionIds: [] } }),
    async () => {
      generation.generation = { id: 'gen-2' }
      return { ok: true, value: { pinnedSessionIds: [sessionId] } }
    },
  )
  assert.equal((await new RemoteSessionArchiveMutation(stale.namespace, generation.source).pin(sessionId)).kind,
    'indeterminate', 'a superseded generation reply is never applied as this scope pin ACK')

  generation.generation = undefined
  const missing = remoteNamespace(
    async () => ({ ok: true, value: { archivedSessionIds: [] } }),
    async () => ({ ok: true, value: { pinnedSessionIds: [] } }),
  )
  const absent = await new RemoteSessionArchiveMutation(missing.namespace, generation.source).unpin(sessionId)
  assert.equal(absent.kind, 'refused')
  assert.deepEqual(missing.calls, [], 'no pin call is dispatched without a current generation')
})
