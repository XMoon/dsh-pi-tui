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

function remoteWorkspaceNamespace(
  reply: {
    rename?: () => Promise<RemoteReadResult<{ readonly workspace: { readonly workspaceId: string; readonly title: string } }>>
    delete?: () => Promise<RemoteReadResult<{ readonly deleted: true }>>
    insertBefore?: () => Promise<RemoteReadResult<{ readonly workspaceIds: readonly string[] }>>
    archiveAllSessions?: (request: { readonly workspaceId: string }) => Promise<RemoteReadResult<{
      readonly archivedSessionIds: readonly string[]
      readonly newlyArchivedSessionIds: readonly string[]
    }>>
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
      ...(reply.archiveAllSessions === undefined ? {} : {
        archiveAllSessions: async (request: { readonly workspaceId: string }) => {
          calls.push(`archive-all:${request.workspaceId}`)
          return await reply.archiveAllSessions!(request)
        },
      }),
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
    rename: async () => ({ ok: false, error: { code: 'gateway/bad-request', message: 'dup' } }),
    delete: async () => ({ ok: false, error: { code: 'workspace/not-found', message: 'gone' } }),
    insertBefore: async () => ({ ok: false, error: { code: 'gateway/internal', message: 'boom' } }),
  })
  const refusedPort = new RemoteSessionArchiveMutation(refused.namespace, generation.source)
  assert.deepEqual(await refusedPort.renameWorkspace(workspaceId, 'dup'), { kind: 'refused', code: 'gateway/bad-request', message: 'dup' })
  assert.deepEqual(await refusedPort.removeWorkspace(workspaceId), { kind: 'refused', code: 'workspace/not-found', message: 'gone' })
  assert.equal((await refusedPort.moveWorkspace(workspaceId)).kind, 'indeterminate', 'an unknown official fault is never a refusal')
  const unknown = remoteWorkspaceNamespace({
    rename: async () => ({ ok: false, error: { code: 'workspace/name-conflict', message: 'dup' } }),
  })
  assert.equal(
    (await new RemoteSessionArchiveMutation(unknown.namespace, generation.source).renameWorkspace(workspaceId, 'dup')).kind,
    'indeterminate',
    'an unrecognized error code is never a refusal',
  )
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

// ── Batch archive of one registered Workspace ──────────────────────────────

test('Remote: archive all forwards the workspace id and keeps both official archive id lists', async () => {
  const generation = remoteGeneration()
  const { namespace, calls } = remoteWorkspaceNamespace({
    archiveAllSessions: async (request) => ({
      ok: true,
      value: { archivedSessionIds: ['old', 'new-a', 'new-b'], newlyArchivedSessionIds: ['new-a', 'new-b'] },
    }),
  })
  const port = new RemoteSessionArchiveMutation(namespace, generation.source)
  assert.deepEqual(await port.archiveAllWorkspaceSessions(workspaceId), {
    kind: 'archived-all',
    workspaceId,
    archivedSessionIds: ['old', 'new-a', 'new-b'],
    newlyArchivedSessionIds: ['new-a', 'new-b'],
  })
  assert.deepEqual(calls, [`archive-all:${workspaceId}`])
})

test('Remote: workspace/sessions-active is a definite active refusal with the active session count', async () => {
  const generation = remoteGeneration()
  const refused = remoteWorkspaceNamespace({
    archiveAllSessions: async () => ({
      ok: false,
      error: {
        code: 'workspace/sessions-active',
        message: '2 sessions are running',
        details: { workspaceId, sessions: [{ sessionId: 's1', activity: [] }, { sessionId: 's2', activity: [] }] },
      },
    }),
  })
  assert.deepEqual(await new RemoteSessionArchiveMutation(refused.namespace, generation.source).archiveAllWorkspaceSessions(workspaceId), {
    kind: 'active-refusal',
    activeSessionCount: 2,
    message: '2 sessions are running',
  })

  const malformed = remoteWorkspaceNamespace({
    archiveAllSessions: async () => ({
      ok: false,
      error: { code: 'workspace/sessions-active', message: '', details: { sessions: 'not-an-array' } },
    }),
  })
  assert.deepEqual(await new RemoteSessionArchiveMutation(malformed.namespace, generation.source).archiveAllWorkspaceSessions(workspaceId), {
    kind: 'active-refusal',
    activeSessionCount: 0,
    message: 'Active sessions are running in this workspace',
  })
})

test('Remote: batch archive unknown faults stay indeterminate and never retry; a missing method is a graceful refusal', async () => {
  const generation = remoteGeneration()
  let calls = 0
  const failed = remoteWorkspaceNamespace({
    archiveAllSessions: async () => {
      calls += 1
      return { ok: false, error: { code: 'gateway/internal', message: 'boom' } }
    },
  })
  assert.equal((await new RemoteSessionArchiveMutation(failed.namespace, generation.source).archiveAllWorkspaceSessions(workspaceId)).kind, 'indeterminate')
  assert.equal(calls, 1, 'the dispatched call is never retried')

  const oldHost = remoteWorkspaceNamespace({})
  assert.deepEqual(await new RemoteSessionArchiveMutation(oldHost.namespace, generation.source).archiveAllWorkspaceSessions(workspaceId), {
    kind: 'refused',
    code: 'gateway/invocation-unavailable',
    message: 'Host does not support workspace batch archive',
  })
  assert.deepEqual(oldHost.calls, [], 'an unsupported Host receives no call')

  assert.deepEqual(await new RemoteSessionArchiveMutation(oldHost.namespace, generation.source).archiveAllWorkspaceSessions(''), {
    kind: 'refused',
    code: 'gateway/bad-request',
    message: 'workspace id is required',
  })

  generation.generation = undefined
  const disconnected = remoteWorkspaceNamespace({
    archiveAllSessions: async () => ({
      ok: true,
      value: { archivedSessionIds: [], newlyArchivedSessionIds: [] },
    }),
  })
  assert.equal((await new RemoteSessionArchiveMutation(disconnected.namespace, generation.source).archiveAllWorkspaceSessions(workspaceId)).kind, 'refused')
  assert.deepEqual(disconnected.calls, [], 'no call is dispatched without a current generation')
})
