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
import { test } from 'vitest'
import {
  DirectSessionArchiveMutation,
  type DirectWorkspaceArchiveRegistryLike,
  type DirectWorkspaceControllerLike,
} from '../../src/runtime/direct/session-archive-mutation-direct.ts'
import { detachArchiveActivity } from '../../src/runtime/session-archive-mutation-port.ts'
import {
  RemoteSessionArchiveMutation,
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
  assert.deepEqual(calls, [`archive:${sessionId}:plain`, `archive:${sessionId}:stop`], 'one exact write per gesture')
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
      // The registered-Workspace verbs have their own scripted namespace in
      // the SB-5 cases below; the archive/pin cases never reach them.
      rename: async () => ({ ok: false, error: { code: 'workspace/not-found', message: 'not scripted' } }),
      delete: async () => ({ ok: false, error: { code: 'workspace/not-found', message: 'not scripted' } }),
      insertBefore: async () => ({ ok: false, error: { code: 'workspace/not-found', message: 'not scripted' } }),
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
  const unknown = remoteNamespace(async () => ({ ok: false, error: { code: 'workspace/unknown-fault', message: 'unknown' } }))
  assert.equal((await new RemoteSessionArchiveMutation(unknown.namespace, generation.source).archive(sessionId)).kind, 'indeterminate')
  const notFound = remoteNamespace(async () => ({ ok: false, error: { code: 'session/not-found', message: 'gone' } }))
  assert.equal((await new RemoteSessionArchiveMutation(notFound.namespace, generation.source).archive(sessionId)).kind, 'refused')
  generation.generation = undefined
  const missing = remoteNamespace(async () => ({ ok: true, value: { archivedSessionIds: [] } }))
  const unavailable = await new RemoteSessionArchiveMutation(missing.namespace, generation.source).archive(sessionId)
  assert.equal(unavailable.kind, 'refused')
  assert.deepEqual(missing.calls, [], 'no call is dispatched without a current generation')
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

// ── SB-5: registered-Workspace rename / remove / move ─────────────────────

const workspaceId = 'workspace-sb-5'

/** The official Controller subset, scripted for the three Folder verbs. */
function directController(overrides: Partial<DirectWorkspaceControllerLike> = {}): {
  readonly controller: DirectWorkspaceControllerLike
  readonly calls: string[]
} {
  const calls: string[] = []
  const controller: DirectWorkspaceControllerLike = {
    rename: async (request) => {
      calls.push(`rename:${request.workspaceId}:${request.title}`)
      return { workspace: { workspaceId: request.workspaceId, title: request.title.trim() } }
    },
    delete: async (request) => {
      calls.push(`delete:${request.workspaceId}`)
      return { deleted: true }
    },
    insertBefore: async (request) => {
      calls.push(`move:${request.workspaceId}:${request.beforeWorkspaceId ?? 'append'}`)
      return { workspaceIds: ['ws-b', request.workspaceId] }
    },
    ...overrides,
  }
  return { controller, calls }
}

function directWorkspaceContext(controller: DirectWorkspaceControllerLike | undefined): { get(name: string): unknown } {
  return { get: name => (name === 'workspaceController' ? controller : undefined) }
}

/** The official `RemoteError` marker the Controller throws across realms. */
function remoteError(code: string, message: string): Error {
  return Object.assign(new Error(message), { isDSHRemoteError: true as const, code, details: {} })
}

test('Direct: rename, remove and move call the ONE official Controller with the exact request shape', async () => {
  const { controller, calls } = directController()
  const port = new DirectSessionArchiveMutation(directWorkspaceContext(controller))
  assert.deepEqual(await port.renameWorkspace(workspaceId, '  Renamed  '), {
    kind: 'renamed', workspaceId, title: 'Renamed',
  }, 'the official projection is detached; the Host trim is the returned title')
  assert.deepEqual(await port.removeWorkspace(workspaceId), { kind: 'removed', workspaceId })
  assert.deepEqual(await port.moveWorkspace(workspaceId), { kind: 'moved', workspaceIds: ['ws-b', workspaceId] })
  assert.deepEqual(await port.moveWorkspace(workspaceId, 'ws-anchor'), { kind: 'moved', workspaceIds: ['ws-b', workspaceId] })
  assert.deepEqual(calls, [
    `rename:${workspaceId}:  Renamed  `,
    `delete:${workspaceId}`,
    `move:${workspaceId}:append`,
    `move:${workspaceId}:ws-anchor`,
  ], 'one caller gesture is one Controller call; the adapter never retries')
})

test('Direct: the Controller typed request refusals are proved; any other failure is indeterminate', async () => {
  const conflict = directController({ rename: async () => { throw remoteError('workspace/name-conflict', 'name in use') } })
  assert.deepEqual(await new DirectSessionArchiveMutation(directWorkspaceContext(conflict.controller)).renameWorkspace(workspaceId, 'dup'), {
    kind: 'refused', code: 'workspace/name-conflict', message: 'name in use',
  })
  const blank = directController({ rename: async () => { throw remoteError('gateway/bad-request', 'non-blank title') } })
  assert.equal((await new DirectSessionArchiveMutation(directWorkspaceContext(blank.controller)).renameWorkspace(workspaceId, ' ')).kind, 'refused')
  const gone = directController({ delete: async () => { throw remoteError('workspace/not-found', 'gone') } })
  assert.deepEqual(await new DirectSessionArchiveMutation(directWorkspaceContext(gone.controller)).removeWorkspace(workspaceId), {
    kind: 'refused', code: 'workspace/not-found', message: 'gone',
  })
  // A storage fault after the Controller enqueued the write is not a refusal.
  const faulted = directController({ delete: async () => { throw new Error('disk write failed') } })
  assert.equal((await new DirectSessionArchiveMutation(directWorkspaceContext(faulted.controller)).removeWorkspace(workspaceId)).kind, 'indeterminate')
  const missing = new DirectSessionArchiveMutation(directWorkspaceContext(undefined))
  assert.equal((await missing.renameWorkspace(workspaceId, 'x')).kind, 'refused', 'no mounted Controller means no write')
  assert.equal((await missing.removeWorkspace(workspaceId)).kind, 'refused')
  assert.equal((await missing.moveWorkspace(workspaceId)).kind, 'refused')
})

function remoteWorkspaceNamespace(
  reply: {
    rename?: () => Promise<RemoteReadResult<{ readonly workspace: { readonly workspaceId: string; readonly title: string } }>>
    delete?: () => Promise<RemoteReadResult<{ readonly deleted: true }>>
    insertBefore?: () => Promise<RemoteReadResult<{ readonly workspaceIds: readonly string[] }>>
  },
): { readonly namespace: RemoteWorkspaceArchiveNamespaceLike; readonly calls: string[] } {
  const calls: string[] = []
  const archive = remoteNamespace(async () => ({ ok: true, value: { archivedSessionIds: [] } }))
  return {
    calls,
    namespace: {
      ...archive.namespace,
      rename: async (request) => {
        calls.push(`rename:${request.workspaceId}:${request.title}`)
        return await (reply.rename ?? (async () => ({ ok: true as const, value: { workspace: { workspaceId: request.workspaceId, title: request.title } } })))()
      },
      delete: async (request) => {
        calls.push(`delete:${request.workspaceId}`)
        return await (reply.delete ?? (async () => ({ ok: true as const, value: { deleted: true as const } })))()
      },
      insertBefore: async (request) => {
        calls.push(`move:${request.workspaceId}:${request.beforeWorkspaceId ?? 'append'}`)
        return await (reply.insertBefore ?? (async () => ({ ok: true as const, value: { workspaceIds: ['ws-b', request.workspaceId] as readonly string[] } })))()
      },
    },
  }
}

test('Remote: rename, remove and move go through the generated workspace namespace and keep the official refusals', async () => {
  const generation = remoteGeneration()
  const { namespace, calls } = remoteWorkspaceNamespace({})
  const port = new RemoteSessionArchiveMutation(namespace, generation.source)
  assert.deepEqual(await port.renameWorkspace(workspaceId, 'Renamed'), { kind: 'renamed', workspaceId, title: 'Renamed' })
  assert.deepEqual(await port.removeWorkspace(workspaceId), { kind: 'removed', workspaceId })
  assert.deepEqual(await port.moveWorkspace(workspaceId, 'ws-anchor'), { kind: 'moved', workspaceIds: ['ws-b', workspaceId] })
  assert.deepEqual(calls, [`rename:${workspaceId}:Renamed`, `delete:${workspaceId}`, `move:${workspaceId}:ws-anchor`])

  const refused = remoteWorkspaceNamespace({
    rename: async () => ({ ok: false, error: { code: 'workspace/name-conflict', message: 'dup' } }),
    delete: async () => ({ ok: false, error: { code: 'workspace/not-found', message: 'gone' } }),
    insertBefore: async () => ({ ok: false, error: { code: 'gateway/internal', message: 'boom' } }),
  })
  const refusedPort = new RemoteSessionArchiveMutation(refused.namespace, generation.source)
  assert.deepEqual(await refusedPort.renameWorkspace(workspaceId, 'dup'), { kind: 'refused', code: 'workspace/name-conflict', message: 'dup' })
  assert.deepEqual(await refusedPort.removeWorkspace(workspaceId), { kind: 'refused', code: 'workspace/not-found', message: 'gone' })
  assert.equal((await refusedPort.moveWorkspace(workspaceId)).kind, 'indeterminate', 'an unknown official fault is never a refusal')
})

test('Remote: a lost ACK or a replaced generation is indeterminate and never replayed', async () => {
  const generation = remoteGeneration()
  const lost = remoteWorkspaceNamespace({ delete: async () => { throw new Error('carrier closed') } })
  const lostPort = new RemoteSessionArchiveMutation(lost.namespace, generation.source)
  assert.equal((await lostPort.removeWorkspace(workspaceId)).kind, 'indeterminate')
  assert.deepEqual(lost.calls, [`delete:${workspaceId}`], 'the adapter does not retry a dispatched call')

  const raced = remoteWorkspaceNamespace({
    rename: async () => {
      generation.generation = { id: 'gen-2' }
      return { ok: true, value: { workspace: { workspaceId, title: 'late' } } }
    },
  })
  const racedOutcome = await new RemoteSessionArchiveMutation(raced.namespace, generation.source).renameWorkspace(workspaceId, 'late')
  assert.equal(racedOutcome.kind, 'indeterminate', 'an old-carrier success is never this scope success')

  generation.generation = undefined
  const missing = remoteWorkspaceNamespace({})
  const unavailable = await new RemoteSessionArchiveMutation(missing.namespace, generation.source).moveWorkspace(workspaceId)
  assert.equal(unavailable.kind, 'refused')
  assert.deepEqual(missing.calls, [], 'no call is dispatched without a current generation')
})
