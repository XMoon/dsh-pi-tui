/**
 * Contract tests for the Remote SessionLifecycle adapter under the rc.2
 * explicit-reference Client contract: ONE official Client create for ordinary
 * and preset creates alike, open-as-retain, and publication-only fork that
 * passes `allowMigration:false` (never an implicit migration).
 */

import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import {
  RemoteSessionLifecycle,
  type RemoteLifecycleSessions,
  type RemoteWorkspaceNamespaceLike,
  type RemoteWorkspaceViewLike,
  type RemoteSessionListRowLike,
} from '../../../src/runtime/remote/session-lifecycle-remote.ts'
import type { RemoteReadResult } from '../../../src/runtime/remote/session-reader-remote.ts'
import type { MainSurfaceReference, RemoteSessionReferenceLike, TuiSessionReferenceSource } from '../../../src/runtime/remote/session-reference.ts'
import type {
  SessionAllocationAcquisition,
  SessionAllocationClientPort,
  SessionAllocationGrant,
  SessionAllocationIntent,
} from '../../../src/runtime/remote/session-allocation-port.ts'
import { clientOwnerOf, directAgentOf, ownerHandleOf, WorkspaceSelectionError } from '../../../src/runtime/session-lifecycle-port.ts'

interface RetainCall {
  readonly target: string
  readonly source: TuiSessionReferenceSource
}

/** A faithful model of the rc.2 Client reference lifetime: a binding
 * generation exists only while at least one reference is retained, and a
 * same-id re-retain after full release yields a NEW binding object. */
function harness() {
  const calls = {
    /** Every private allocation intent the lifecycle dispatched. */
    allocations: [] as SessionAllocationIntent[],
    /** The official Host create request the fake allocator performed. */
    creates: [] as unknown[],
    /** Official Client catalogue refreshes. */
    refreshes: 0,
    /** Provisional claims abandoned by the lifecycle. */
    allocationAborts: 0,
    forks: [] as unknown[],
    retains: [] as RetainCall[],
    releases: [] as string[],
    workspaceCreates: [] as string[],
    follows: 0,
    followDisposals: 0,
    sessionLists: 0,
    projectionRefreshes: [] as string[],
  }
  const catalogued = new Set<string>()
  const generations = new Map<string, {
    readonly id: string
    readonly session: {
      getSnapshot(): { readonly openState: 'cold' | 'loading' | 'open' | 'error' | undefined; readonly openError: unknown; readonly blank: boolean }
    }
  }>()
  const counts = new Map<string, number>()
  const blankBits = new Map<string, boolean>()
  let generation: { id: number } | undefined = { id: 1 }
  // The ONE root observation's change listeners (the open admission waits on
  // this SAME subscription; there is no second follow proof).
  const archiveListeners = new Set<() => void>()
  let createResult: string | undefined
  let createError: unknown
  let createHook: (() => void) | undefined
  let forkResult = 'session-child'
  let forkError: unknown
  let forkHook: (() => void) | undefined
  /** Whether the simulated official failure follows the child publication
   *  (the real client invokes onCreated before its increaseTitle rename). */
  let forkCreatedBeforeError = false
  let retainError: unknown
  let retainHook: (() => void) | undefined
  /** When set, the official retained reference's release throws (the exact
   *  conservative-retention path). */
  let referenceReleaseError: unknown
  /** The official initial-open settlement the fake reference exposes. `ready`
   *  is independent from the open state: the real Client RESOLVES ready even
   *  when `doOpen` records `openState: 'error'`. */
  let openState: 'cold' | 'loading' | 'open' | 'error' | undefined = 'open'
  let openError: unknown
  let readyMode: 'resolve' | 'hold' = 'resolve'
  let resolveReady: (() => void) | undefined
  let rejectReady: ((error: unknown) => void) | undefined
  /** A queued resolve/reject requested before the reference exists (the open
   *  path awaits the Host reservation before creating it). */
  let readyResolveRequested = false
  let readyRejectRequested: { readonly error: unknown } | undefined
  /** Runs inside the ready settlement, AFTER the settlement is published. */
  let readyAction: (() => void) | undefined
  let workspaceRows: RemoteWorkspaceViewLike[] = []
  let workspaceCreateReply: RemoteReadResult<{ readonly workspace: RemoteWorkspaceViewLike; readonly created: boolean }> | undefined
  let workspaceCreateFailure: unknown
  let workspaceCreateHook: (() => void) | undefined
  let followFrames: Array<{ readonly type: string; readonly value?: { readonly items: readonly RemoteWorkspaceViewLike[]; readonly archivedSessionIds?: readonly string[] } }> | undefined
  let followFailure: unknown
  let followHook: (() => void) | undefined
  let sessionListRows: RemoteSessionListRowLike[] = []
  let sessionListReply: RemoteReadResult<{ readonly items: readonly RemoteSessionListRowLike[] }> | undefined
  let sessionListFailure: unknown
  let sessionListHook: (() => void) | undefined
  // The Client catalogue the lifecycle must admit actual ids through. The fast
  // path simulates the official `api-session/added` event; the `on-refresh`
  // mode simulates a publication the Client only sees through `refresh()`.
  let catalogueMode: 'immediate' | 'on-refresh' = 'immediate'
  let refreshesBeforeReveal = 0
  let refreshCount = 0
  const pendingCatalogue = new Set<string>()
  let claimSequence = 0
  let allocationHook: (() => void) | undefined
  let allocationError: unknown
  let allocationActualId: string | undefined
  let candidateChoice: ((candidateIds: readonly string[]) => string | undefined) | undefined
  const sessions: RemoteLifecycleSessions = {
    list: {
      getSnapshot: () => ({ ids: [...catalogued] as readonly string[] }),
    },
    refresh: async () => {
      calls.refreshes += 1
      refreshCount += 1
      if (refreshCount > refreshesBeforeReveal) {
        for (const id of pendingCatalogue) catalogued.add(id)
        pendingCatalogue.clear()
      }
    },
    refreshProjections: async (sessionId: string) => {
      calls.projectionRefreshes.push(sessionId)
    },
    fork: async options => {
      calls.forks.push(options)
      const onCreated = options.onCreated as ((childId: string) => void) | undefined
      if (forkCreatedBeforeError) onCreated?.(forkResult)
      forkHook?.()
      if (forkError !== undefined) throw forkError
      if (!forkCreatedBeforeError) onCreated?.(forkResult)
      catalogued.add(forkResult)
      return forkResult
    },
    retain: (target, options) => {
      // This adapter only ever addresses plain Session ids; the structural
      // official target union also allows a durable subagent address.
      if (typeof target !== 'string') throw new Error('remote session lifecycle must address a plain Session id')
      calls.retains.push({ target, source: options.source })
      retainHook?.()
      options.signal?.throwIfAborted()
      if (retainError !== undefined) throw retainError
      if (!catalogued.has(target)) throw new Error(`sessions.retain: unknown session ${target}`)
      counts.set(target, (counts.get(target) ?? 0) + 1)
      if (!generations.has(target)) {
        generations.set(target, {
          id: target,
          session: { getSnapshot: () => ({ openState, openError, blank: blankBits.get(target) ?? true }) },
        })
      }
      let live = true
      const ready = new Promise<unknown>((resolve, reject) => {
        if (readyMode === 'resolve') {
          resolve(undefined)
          if (readyAction !== undefined) {
            const action = readyAction
            readyAction = undefined
            action()
          }
          return
        }
        resolveReady = () => { resolve(undefined) }
        rejectReady = (error) => { reject(error) }
        if (readyResolveRequested) {
          readyResolveRequested = false
          resolve(undefined)
        }
        if (readyRejectRequested !== undefined) {
          const error = readyRejectRequested.error
          readyRejectRequested = undefined
          reject(error)
        }
        if (readyAction !== undefined) {
          const action = readyAction
          readyAction = undefined
          // Resolve inside a microtask and then run the action in the SAME
          // microtask, so the lifecycle's own `await ready` continuation runs
          // AFTER the action and observes the post-settlement change.
          queueMicrotask(() => {
            resolve(undefined)
            action()
          })
        }
      })
      const abortSignal = options.signal
      if (abortSignal !== undefined) {
        if (abortSignal.aborted) {
          rejectReady?.(abortSignal.reason)
        } else {
          abortSignal.addEventListener('abort', () => { rejectReady?.(abortSignal.reason) }, { once: true })
        }
      }
      // The official reference swallows its readiness rejection itself; a
      // create that never awaits ready must not turn it into an unhandled one.
      ready.catch(() => {})
      const reference: RemoteSessionReferenceLike = {
        sessionId: target,
        get binding() {
          if (!live) throw new Error(`Session reference "${target}" is released`)
          return generations.get(target)
        },
        ready,
        release: () => {
          if (!live) return
          if (referenceReleaseError !== undefined) throw referenceReleaseError
          live = false
          calls.releases.push(target)
          const next = (counts.get(target) ?? 1) - 1
          if (next <= 0) {
            counts.delete(target)
            generations.delete(target)
          } else counts.set(target, next)
        },
      }
      return reference
    },
  }
  // WS-2 Finding 1: the historical-header fallback reads the OFFICIAL Host
  // Session list DIRECTLY, so a failed pull can never fall back to a cached row
  // (the Client list store carries no pull-failure bit).
  const sessionList = {
    list: async () => {
      calls.sessionLists += 1
      sessionListHook?.()
      if (sessionListFailure !== undefined) throw sessionListFailure
      if (sessionListReply !== undefined) return sessionListReply
      return { ok: true as const, value: { items: sessionListRows } }
    },
  }
  const workspace: RemoteWorkspaceNamespaceLike = {
    create: async (request) => {
      calls.workspaceCreates.push(request.path)
      workspaceCreateHook?.()
      if (workspaceCreateFailure !== undefined) throw workspaceCreateFailure
      if (workspaceCreateReply !== undefined) return workspaceCreateReply
      const existing = workspaceRows.find(row => row.path === request.path)
      if (existing !== undefined) return { ok: true, value: { workspace: existing, created: false } }
      const created = { workspaceId: `ws-${workspaceRows.length + 1}`, path: request.path, title: request.path, sessionIds: [] }
      workspaceRows.push(created)
      return { ok: true, value: { workspace: created, created: true } }
    },
    follow: (signal) => {
      calls.follows += 1
      const frames = followFrames ?? [{ type: 'baseline', value: { items: workspaceRows, archivedSessionIds: [] } }]
      let disposed = false
      const iterator = (async function* () {
        signal?.throwIfAborted()
        for (const frame of frames) {
          followHook?.()
          yield frame
        }
        if (followFailure !== undefined) throw followFailure
      })()
      return {
        [Symbol.asyncIterator]: () => iterator,
        dispose: () => {
          if (disposed) return
          disposed = true
          calls.followDisposals += 1
        },
      }
    },
  }
  let archiveState: (sessionId: string) => import('../../../src/runtime/session-workspace-facts-port.ts').SessionArchiveEligibility = () => 'current'
  let archiveTerminal = false
  /**
   * The test-local Client allocation port: it records the exact intent the
   * lifecycle builds and simulates the Host's official create (identity choice,
   * published/declined actual id and error propagation). The real Host FIFO and
   * kernel lifecycle are owned by the allocation service wire tests.
   */
  const allocation: SessionAllocationClientPort = {
    beginAcquisition(signal?: AbortSignal): SessionAllocationAcquisition {
      let grant: SessionAllocationGrant | undefined
      const claimSeq = (): number => ++claimSequence
      return {
        async allocate(intent: SessionAllocationIntent): Promise<SessionAllocationGrant> {
          calls.allocations.push(intent)
          allocationHook?.()
          signal?.throwIfAborted()
          if (allocationError !== undefined) throw allocationError
          const chosen = intent.kind === 'workspace-new'
            ? (candidateChoice?.(intent.candidateIds) ?? intent.candidateIds[0])
            : intent.sessionId
          // Host create request as the official controller receives it.
          calls.creates.push({
            workspaceId: intent.workspaceId,
            ...(chosen === undefined ? {} : { sessionId: chosen }),
            ...(intent.agentPreset === undefined ? {} : { agentPreset: intent.agentPreset }),
          })
          createHook?.()
          if (createError !== undefined) throw createError
          const actualId = allocationActualId ?? createResult ?? chosen ?? String(`session-host-new-${calls.creates.length}`)
          if (catalogueMode === 'immediate') catalogued.add(actualId)
          else pendingCatalogue.add(actualId)
          grant = {
            sessionId: actualId,
            claimId: claimSeq(),
            ...(chosen === undefined ? {} : { requestedSessionId: chosen }),
          }
          return grant
        },
        async reserve(sessionId: string): Promise<SessionAllocationGrant> {
          signal?.throwIfAborted()
          grant = { sessionId, claimId: claimSeq() }
          return grant
        },
        bind(_grant: SessionAllocationGrant, reference: MainSurfaceReference): MainSurfaceReference {
          return {
            sessionId: reference.sessionId,
            bindingIdentity: reference.bindingIdentity,
            ready: reference.ready,
            openState: () => reference.openState(),
            release: () => reference.release(),
          }
        },
        abort(): void { calls.allocationAborts += 1 },
        end(): void {},
      }
    },
    hasBoundClaim: () => true,
    holdForHandoff: () => true,
    beginRevisionGap: () => {},
    endRevisionGap: () => {},
    dispose: async () => {},
  }
  const lifecycle = new RemoteSessionLifecycle(sessions, {
    getSnapshot: () => generation,
    subscribe: () => () => {},
  }, workspace, sessionList, allocation, sessionId => archiveState(sessionId), listener => {
    archiveListeners.add(listener)
    return () => { archiveListeners.delete(listener) }
  }, () => archiveTerminal)
  return {
    lifecycle,
    calls,
    sessions,
    bindingOf: (id: string) => generations.get(id),
    setGeneration: (id: number | undefined) => { generation = id === undefined ? undefined : { id } },
    setCreateResult: (id: string | undefined) => { createResult = id },
    /** The actual Host-created identity when it differs from the requested one. */
    setAllocationActualId: (id: string | undefined) => { allocationActualId = id },
    setAllocationError: (error: unknown) => { allocationError = error },
    setAllocationHook: (hook: () => void) => { allocationHook = hook },
    /** Script the Host's candidate choice (default: the first candidate). */
    setCandidateChoice: (choice: ((candidateIds: readonly string[]) => string | undefined) | undefined) => { candidateChoice = choice },
    /** Whether the actual id is already visible (added event) or only after a refresh. */
    setCatalogueMode: (mode: 'immediate' | 'on-refresh') => { catalogueMode = mode },
    setRefreshesBeforeReveal: (count: number) => { refreshesBeforeReveal = count },
    setCreateError: (error: unknown) => { createError = error },
    setCreateHook: (hook: () => void) => { createHook = hook },
    setForkResult: (id: string) => { forkResult = id },
    setForkError: (error: unknown) => { forkError = error },
    setForkHook: (hook: () => void) => { forkHook = hook },
    setForkCreatedBeforeError: (value: boolean) => { forkCreatedBeforeError = value },
    setRetainError: (error: unknown) => { retainError = error },
    setReferenceReleaseError: (error: unknown) => { referenceReleaseError = error },
    setRetainHook: (hook: () => void) => { retainHook = hook },
    /** Hold the next reference's `ready` until resolved/rejected by the test. */
    setReadyHold: () => { readyMode = 'hold' },
    resolveReady: () => {
      if (resolveReady === undefined) readyResolveRequested = true
      else resolveReady()
    },
    rejectReadyWith: (error: unknown) => {
      if (rejectReady === undefined) readyRejectRequested = { error }
      else rejectReady(error)
    },
    /** Run this action inside the ready settlement, after it is published (a
     *  deterministic post-settlement currentness change for open tests). */
    setReadyAction: (action: () => void) => { readyAction = action },
    /** The official open settlement the retained generation reports. */
    setOpenState: (state: 'cold' | 'loading' | 'open' | 'error' | undefined, error?: unknown) => {
      openState = state
      openError = error
    },
    setCatalogued: (id: string, present: boolean) => {
      if (present) catalogued.add(id)
      else catalogued.delete(id)
    },
    setWorkspaceRows: (rows: RemoteWorkspaceViewLike[]) => { workspaceRows = rows },
    setWorkspaceCreateReply: (reply: typeof workspaceCreateReply) => { workspaceCreateReply = reply },
    setWorkspaceCreateFailure: (error: unknown) => { workspaceCreateFailure = error },
    setWorkspaceCreateHook: (hook: () => void) => { workspaceCreateHook = hook },
    setFollowFrames: (frames: typeof followFrames) => { followFrames = frames },
    setArchiveState: (next: (sessionId: string) => import('../../../src/runtime/session-workspace-facts-port.ts').SessionArchiveEligibility) => {
      archiveState = next
      for (const listener of [...archiveListeners]) listener()
    },
    setArchiveTerminal: (terminal: boolean) => { archiveTerminal = terminal },
    notifyArchive: () => { for (const listener of [...archiveListeners]) listener() },
    setFollowFailure: (error: unknown) => { followFailure = error },
    setFollowHook: (hook: () => void) => { followHook = hook },
    setSessionListRows: (rows: RemoteSessionListRowLike[]) => { sessionListRows = rows },
    setSessionListReply: (reply: typeof sessionListReply) => { sessionListReply = reply },
    setSessionListFailure: (error: unknown) => { sessionListFailure = error },
    setSessionListHook: (hook: () => void) => { sessionListHook = hook },
  }
}

test('ordinary create names the official WorkspaceId on the one official ClientSessions.create', async () => {
  const h = harness()
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  assert.equal(result.outcome.kind, 'created')
  assert.deepEqual(h.calls.creates, [{ workspaceId: 'ws-a', sessionId: 'session-a' }])
})

test('workspace New selects the first eligible official blank in raw Session-list order', async () => {
  const h = harness()
  h.setWorkspaceRows([{ workspaceId: 'ws-a', path: '/ws/a', title: 'A', sessionIds: ['session-b', 'session-c'] }])
  h.setSessionListRows([
    { sessionId: 'session-c', cwd: '/ws/a', blank: true },
    { sessionId: 'session-b', cwd: '/ws/a', blank: true },
  ])
  h.setCreateResult('session-host-chosen')
  const capture = h.lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  await h.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'ws-a' }, undefined, capture)
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', capture, agentPreset: 'minimal' })
  assert.equal(result.outcome.kind, 'created')
  assert.deepEqual(h.calls.creates, [{ workspaceId: 'ws-a', sessionId: 'session-c', agentPreset: 'minimal' }])
  assert.deepEqual(h.calls.retains, [{ target: 'session-host-chosen', source: 'tuiMainView' }])
  assert.deepEqual(h.calls.projectionRefreshes, ['session-c'])
  assert.equal(h.calls.follows, 1)
  assert.equal(h.calls.sessionLists, 1)
})

test('workspace New skips nonblank, subagent, archived, nonmember, wrong-cwd and known different-preset rows', async () => {
  const h = harness()
  h.setWorkspaceRows([{ workspaceId: 'ws-a', path: '/ws/a', title: 'A', sessionIds: ['false', 'unknown', 'child', 'archived', 'wrong-cwd', 'preset', 'empty-preset', 'eligible'] }])
  h.setFollowFrames([{ type: 'baseline', value: { items: [{ workspaceId: 'ws-a', path: '/ws/a', title: 'A', sessionIds: ['false', 'unknown', 'child', 'archived', 'wrong-cwd', 'preset', 'empty-preset', 'eligible'] }], archivedSessionIds: ['archived'] } }])
  h.setSessionListRows([
    { sessionId: 'false', cwd: '/ws/a', blank: false },
    { sessionId: 'unknown', cwd: '/ws/a' },
    { sessionId: 'child', cwd: '/ws/a', blank: true, origin: 'subagent' },
    { sessionId: 'archived', cwd: '/ws/a', blank: true },
    { sessionId: 'foreign', cwd: '/ws/a', blank: true },
    { sessionId: 'wrong-cwd', cwd: '/ws/other', blank: true },
    { sessionId: 'preset', cwd: '/ws/a', blank: true, projections: { values: { agentPreset: 'other' } } },
    { sessionId: 'empty-preset', cwd: '/ws/a', blank: true, projections: { values: { agentPreset: '' } } },
    { sessionId: 'eligible', cwd: '/ws/a', blank: true },
  ])
  h.setCreateResult('session-created')
  const capture = h.lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  await h.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'ws-a' }, undefined, capture)
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', capture, agentPreset: 'minimal' })
  assert.equal(result.outcome.kind, 'created')
  assert.deepEqual(h.calls.creates, [{ workspaceId: 'ws-a', sessionId: 'eligible', agentPreset: 'minimal' }])
})

test('workspace New omits sessionId when no eligible blank exists', async () => {
  const h = harness()
  h.setWorkspaceRows([{ workspaceId: 'ws-a', path: '/ws/a', title: 'A', sessionIds: [] }])
  h.setSessionListRows([])
  h.setCreateResult('session-fresh')
  const capture = h.lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  await h.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'ws-a' }, undefined, capture)
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', capture })
  assert.equal(result.outcome.kind, 'created')
  assert.deepEqual(h.calls.creates, [{ workspaceId: 'ws-a' }])
})

test('workspace New refuses a baseline without the archive set and dispatches nothing', async () => {
  const h = harness()
  h.setWorkspaceRows([{ workspaceId: 'ws-a', path: '/ws/a', title: 'A', sessionIds: ['session-b'] }])
  h.setFollowFrames([{ type: 'baseline', value: { items: [{ workspaceId: 'ws-a', path: '/ws/a', title: 'A', sessionIds: ['session-b'] }] } }])
  h.setSessionListRows([{ sessionId: 'session-b', cwd: '/ws/a', blank: true }])
  const capture = h.lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  await assert.rejects(h.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'ws-a' }, undefined, capture), WorkspaceSelectionError)
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', capture })
  assert.equal(result.outcome.kind, 'rejected')
  assert.deepEqual(h.calls.creates, [])
})

test('workspace New refuses malformed raw list rows instead of treating them as an empty candidate set', async () => {
  const malformedRows: readonly unknown[] = [
    { cwd: '/ws/a', blank: true },
    { sessionId: '', cwd: '/ws/a', blank: true },
    { sessionId: 'bad-blank', cwd: '/ws/a', blank: 'yes' },
    { sessionId: 'bad-origin', cwd: '/ws/a', blank: true, origin: 'invalid' },
    { sessionId: 'bad-cwd', cwd: 42, blank: true },
    { sessionId: 'bad-projections', cwd: '/ws/a', blank: true, projections: [] },
    { sessionId: 'bad-projection-values', cwd: '/ws/a', blank: true, projections: { values: [] } },
  ]
  for (const row of malformedRows) {
    const h = harness()
    h.setWorkspaceRows([{ workspaceId: 'ws-a', path: '/ws/a', title: 'A', sessionIds: ['session-b'] }])
    h.setSessionListRows([row as RemoteSessionListRowLike])
    const capture = h.lifecycle.captureWorkspaceNewConversation()
    assert.ok(capture !== undefined)
    await assert.rejects(h.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'ws-a' }, undefined, capture), WorkspaceSelectionError)
    const result = await h.lifecycle.create({ workspaceId: 'ws-a', capture })
    assert.equal(result.outcome.kind, 'rejected')
    assert.deepEqual(h.calls.creates, [])
  }
})

test('ordinary workspace resolve keeps the minimal baseline requirement without an archive set', async () => {
  const h = harness()
  h.setWorkspaceRows([{ workspaceId: 'ws-a', path: '/ws/a', title: 'A', sessionIds: [] }])
  h.setFollowFrames([{ type: 'baseline', value: { items: [{ workspaceId: 'ws-a', path: '/ws/a', title: 'A', sessionIds: [] }] } }])
  const resolved = await h.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'ws-a' })
  assert.deepEqual(resolved, { workspaceId: 'ws-a', path: '/ws/a' })
  assert.equal(h.calls.sessionLists, 0)
})

test('workspace New dispatches one Host create for an exact current binding', async () => {
  const h = harness()
  const first = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-b' })
  if (first.outcome.kind !== 'created') throw new Error('unreachable')
  h.setWorkspaceRows([{ workspaceId: 'ws-a', path: '/ws/a', title: 'A', sessionIds: ['session-b'] }])
  h.setSessionListRows([{ sessionId: 'session-b', cwd: '/ws/a', blank: true }])
  const capture = h.lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  await h.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'ws-a' }, undefined, capture)
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', capture })
  assert.equal(result.outcome.kind, 'created')
  if (result.outcome.kind !== 'created') throw new Error('unreachable')
  assert.deepEqual(h.calls.creates, [
    { workspaceId: 'ws-a', sessionId: 'session-b' },
    { workspaceId: 'ws-a', sessionId: 'session-b' },
  ])
  assert.deepEqual(h.calls.retains, [
    { target: 'session-b', source: 'tuiMainView' },
    { target: 'session-b', source: 'tuiMainView' },
  ])
  assert.equal(result.outcome.handle.client?.bindingIdentity, first.outcome.handle.client?.bindingIdentity)
  assert.deepEqual(h.calls.projectionRefreshes, [])
  assert.deepEqual(h.calls.releases, [])
})

test('workspace New always lets the Host decide for a retained blank binding', async () => {
  const h = harness()
  const first = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-b' })
  if (first.outcome.kind !== 'created') throw new Error('unreachable')
  h.setWorkspaceRows([{ workspaceId: 'ws-a', path: '/ws/a', title: 'A', sessionIds: ['session-b'] }])
  h.setSessionListRows([{ sessionId: 'session-b', cwd: '/ws/a', blank: true }])
  const capture = h.lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  await h.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'ws-a' }, undefined, capture)
  h.setCreateResult('session-host-chosen')
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', capture })
  assert.equal(result.outcome.kind, 'created')
  assert.deepEqual(h.calls.creates, [
    { workspaceId: 'ws-a', sessionId: 'session-b' },
    { workspaceId: 'ws-a', sessionId: 'session-b' },
  ])
  assert.deepEqual(h.calls.retains, [
    { target: 'session-b', source: 'tuiMainView' },
    { target: 'session-host-chosen', source: 'tuiMainView' },
  ])
  assert.deepEqual(h.calls.projectionRefreshes, ['session-b'])
  assert.notEqual(first.outcome.handle.session.id, 'session-host-chosen')
})

test('workspace New does not reuse a same-id replacement binding', async () => {
  const h = harness()
  const first = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-b' })
  if (first.outcome.kind !== 'created') throw new Error('unreachable')
  first.outcome.handle.client?.release()
  h.setWorkspaceRows([{ workspaceId: 'ws-a', path: '/ws/a', title: 'A', sessionIds: ['session-b'] }])
  h.setSessionListRows([{ sessionId: 'session-b', cwd: '/ws/a', blank: true }])
  const capture = h.lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  await h.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'ws-a' }, undefined, capture)
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', capture })
  assert.equal(result.outcome.kind, 'created')
  assert.equal(h.calls.creates.length, 2, 'the replacement binding must go through the official create')
  assert.equal(h.calls.retains.length, 2)
  if (result.outcome.kind !== 'created') throw new Error('unreachable')
  assert.notEqual(result.outcome.handle.client?.bindingIdentity, first.outcome.handle.client?.bindingIdentity)
})

test('workspace New generation rollover before dispatch creates nothing', async () => {
  const h = harness()
  h.setWorkspaceRows([{ workspaceId: 'ws-a', path: '/ws/a', title: 'A', sessionIds: ['session-b'] }])
  h.setSessionListRows([{ sessionId: 'session-b', cwd: '/ws/a', blank: true }])
  const capture = h.lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  h.setGeneration(2)
  await assert.rejects(h.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'ws-a' }, undefined, capture), WorkspaceSelectionError)
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', capture })
  assert.deepEqual(result, { ownership: 'superseded', outcome: { kind: 'cancelled' } })
  assert.deepEqual(h.calls.creates, [])
})

test('workspace New source-session fallback reuses one raw list and proves the adopted Workspace with a complete baseline', async () => {
  const h = harness()
  h.setFollowFrames([{ type: 'baseline', value: { items: [], archivedSessionIds: [] } }])
  h.setSessionListRows([{ sessionId: 'session-historical', cwd: '/ws/historical', blank: true }])
  h.setWorkspaceCreateReply({
    ok: true,
    value: {
      workspace: { workspaceId: 'ws-historical', path: '/ws/historical', title: 'Historical', sessionIds: [] },
      created: true,
    },
  })
  h.setFollowHook(() => {
    if (h.calls.follows === 1) {
      h.setFollowFrames([{ type: 'baseline', value: {
        items: [{ workspaceId: 'ws-historical', path: '/ws/historical', title: 'Historical', sessionIds: ['session-historical'] }],
        archivedSessionIds: [],
      } }])
    }
  })
  const capture = h.lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  const resolved = await h.lifecycle.resolveWorkspace({ kind: 'source-session', sessionId: 'session-historical' }, undefined, capture)
  assert.deepEqual(resolved, { workspaceId: 'ws-historical', path: '/ws/historical' })
  const result = await h.lifecycle.create({ workspaceId: 'ws-historical', capture })
  assert.equal(result.outcome.kind, 'created')
  assert.deepEqual(h.calls.creates, [{ workspaceId: 'ws-historical', sessionId: 'session-historical' }])
  assert.equal(h.calls.follows, 2)
  assert.equal(h.calls.sessionLists, 1)
  assert.deepEqual(h.calls.workspaceCreates, ['/ws/historical'])
})

test('workspace New source-session fallback refuses when the adopted Workspace has no complete baseline proof', async () => {
  const h = harness()
  h.setFollowFrames([{ type: 'baseline', value: { items: [], archivedSessionIds: [] } }])
  h.setSessionListRows([{ sessionId: 'session-historical', cwd: '/ws/historical', blank: true }])
  h.setWorkspaceCreateReply({
    ok: true,
    value: {
      workspace: { workspaceId: 'ws-historical', path: '/ws/historical', title: 'Historical', sessionIds: [] },
      created: true,
    },
  })
  const capture = h.lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  await assert.rejects(h.lifecycle.resolveWorkspace({ kind: 'source-session', sessionId: 'session-historical' }, undefined, capture), WorkspaceSelectionError)
  const result = await h.lifecycle.create({ workspaceId: 'ws-historical', capture })
  assert.equal(result.outcome.kind, 'rejected')
  assert.deepEqual(h.calls.creates, [])
  assert.equal(h.calls.follows, 2)
  assert.equal(h.calls.sessionLists, 1)
})

test('workspace New raw read failure cannot fall back to the ready Client snapshot', async () => {
  const h = harness()
  h.setWorkspaceRows([{ workspaceId: 'ws-a', path: '/ws/a', title: 'A', sessionIds: ['session-b'] }])
  h.setSessionListRows([{ sessionId: 'session-b', cwd: '/ws/a', blank: true }])
  h.setSessionListFailure(new Error('raw list failed'))
  const capture = h.lifecycle.captureWorkspaceNewConversation()
  assert.ok(capture !== undefined)
  await assert.rejects(h.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'ws-a' }, undefined, capture), WorkspaceSelectionError)
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', capture })
  assert.equal(result.outcome.kind, 'rejected')
  assert.deepEqual(h.calls.creates, [])
})
test('an explicit preset rides the SAME single official ClientSessions.create call', async () => {
  const h = harness()
  h.setCreateResult('session-remote')
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a', agentPreset: 'minimal' })
  assert.equal(result.outcome.kind, 'created')
  assert.deepEqual(h.calls.creates,
    [{ workspaceId: 'ws-a', sessionId: 'session-a', agentPreset: 'minimal' }],
    'rc.2 ClientSessions.create accepts agentPreset atomically; there is no raw session.create path')
  assert.deepEqual(h.calls.retains, [{ target: 'session-remote', source: 'tuiMainView' }],
    'the PUBLISHED id, not the requested id, is retained')
})

test('create adopts the Host-returned identity, never the requested correlation id', async () => {
  const h = harness()
  h.setCreateResult('session-host-chosen')
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-requested' })
  assert.equal(result.outcome.kind, 'created')
  if (result.outcome.kind !== 'created') throw new Error('unreachable')
  assert.equal(result.outcome.handle.session.id, 'session-host-chosen')
  assert.equal(h.bindingOf('session-requested'), undefined, 'the requested id is correlation only')
  assert.ok(h.bindingOf('session-host-chosen') !== undefined, 'the returned id is the retained generation')
})

test('a blank reuse returns the reused id and still retains exactly once', async () => {
  const h = harness()
  // A blank reuse: the Host returns the named id it reused.
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-blank' })
  assert.equal(result.outcome.kind, 'created')
  assert.deepEqual(h.calls.creates, [{ workspaceId: 'ws-a', sessionId: 'session-blank' }])
  assert.deepEqual(h.calls.retains, [{ target: 'session-blank', source: 'tuiMainView' }])
})

test('a current create retains the published Session exactly once for the visible main surface', async () => {
  const h = harness()
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  assert.equal(result.ownership, 'current')
  assert.equal(result.outcome.kind, 'created')
  assert.deepEqual(h.calls.retains, [{ target: 'session-a', source: 'tuiMainView' }])
  if (result.outcome.kind !== 'created') throw new Error('unreachable')
  const owner = result.outcome.handle.client
  assert.ok(owner !== undefined, 'a Remote create handle must carry its Client generation owner')
  // The token is the exact live binding generation, not a copy or a lookup key.
  assert.equal(owner.bindingIdentity, h.bindingOf('session-a'))
})

test('create admits an already visible actual id without an extra catalogue refresh', async () => {
  const h = harness()
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  assert.equal(result.outcome.kind, 'created')
  assert.equal(h.calls.refreshes, 0, 'the official added-event visibility is the fast path')
  assert.deepEqual(h.calls.retains, [{ target: 'session-a', source: 'tuiMainView' }])
})

test('create admits an actual id through ONE bounded refresh when the added event is still absent', async () => {
  const h = harness()
  h.setCatalogueMode('on-refresh')
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  assert.equal(result.outcome.kind, 'created')
  assert.equal(h.calls.refreshes, 1, 'a real old in-flight pull is joined once')
  assert.deepEqual(h.calls.retains, [{ target: 'session-a', source: 'tuiMainView' }])
})

test('create keeps a bounded two-refresh admission and reports published-with-error when the id never appears', async () => {
  const h = harness()
  h.setCatalogueMode('on-refresh')
  h.setRefreshesBeforeReveal(Number.MAX_SAFE_INTEGER)
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  assert.equal(result.outcome.kind, 'published-with-error')
  assert.equal(result.outcome.kind === 'published-with-error' ? result.outcome.sessionId : undefined, 'session-a')
  assert.equal(result.outcome.kind === 'published-with-error' ? result.outcome.error.code : undefined,
    'session/reconcile-failed')
  assert.equal(h.calls.refreshes, 2, 'catalogue admission is bounded to two sequential official refreshes')
  assert.equal(h.calls.creates.length, 1, 'an unaddressable publication is never re-created')
  assert.deepEqual(h.calls.retains, [], 'a missing catalogue row never retains the published id')
})

test('create does not await the reference ready promise', async () => {
  const h = harness()
  // The harness ready promise never settles; a resolved create proves no gate.
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  assert.equal(result.outcome.kind, 'created')
})

test('create success superseded by a reconnect is a real child without Client ownership', async () => {
  const h = harness()
  h.setGeneration(1)
  h.setAllocationHook(() => h.setGeneration(2))
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  assert.equal(result.ownership, 'superseded')
  assert.equal(result.outcome.kind, 'created')
  assert.equal(h.calls.retains.length, 0, 'a superseded create must not retain the child')
})

test('create retain failure is published-with-error and never retries creation', async () => {
  const h = harness()
  h.setRetainError(new Error('controller disposed'))
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  assert.equal(result.outcome.kind, 'published-with-error')
  if (result.outcome.kind === 'published-with-error') {
    assert.equal(result.outcome.sessionId, 'session-a')
    assert.equal(result.outcome.error.code, 'session/reconcile-failed')
  }
  assert.equal(h.calls.creates.length, 1, 'a post-publication failure must not re-create')
})

test('a preset create failure is classified by the SAME proven-code policy', async () => {
  const h = harness()
  h.setCreateError({ rpcError: { code: 'agent-preset/not-found', message: 'unknown preset' } })
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a', agentPreset: 'missing' })
  assert.equal(result.outcome.kind, 'rejected')
  if (result.outcome.kind === 'rejected') assert.equal(result.outcome.error.code, 'agent-preset/not-found')
  assert.equal(h.calls.creates.length, 1, 'a proven refusal must never be resent')
})

test('a create failure with a proven published identity is published-with-error', async () => {
  const h = harness()
  h.setCreateError({
    rpcError: {
      code: 'session/workspace-attach-failed',
      message: 'attach failed',
      details: { sessionId: 'session-published' },
    },
  })
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  assert.equal(result.outcome.kind, 'published-with-error')
  if (result.outcome.kind === 'published-with-error') assert.equal(result.outcome.sessionId, 'session-published')
})

test('an unproven create failure stays indeterminate with the requested id as correlation', async () => {
  const h = harness()
  h.setCreateError(new Error('socket closed'))
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  assert.equal(result.outcome.kind, 'indeterminate')
  if (result.outcome.kind === 'indeterminate') assert.equal(result.outcome.requestedSessionId, 'session-a')
  assert.equal(h.calls.creates.length, 1, 'an indeterminate create must never be retried')
})

test('same-id release and re-retain yields a different binding generation', async () => {
  const h = harness()
  const first = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  if (first.outcome.kind !== 'created') throw new Error('unreachable')
  const firstOwner = first.outcome.handle.client
  assert.ok(firstOwner !== undefined)
  const firstBinding = h.bindingOf('session-a')
  firstOwner.release()
  const second = await h.lifecycle.open({ sessionId: 'session-a' })
  if (second.outcome.kind !== 'opened') throw new Error('unreachable')
  const secondOwner = second.outcome.handle.client
  assert.ok(secondOwner !== undefined)
  assert.notEqual(h.bindingOf('session-a'), firstBinding,
    'a re-retained same id must be a NEW Client generation')
  assert.notEqual(secondOwner.bindingIdentity, firstOwner.bindingIdentity)
})

test('create is a pre-dispatch cancellation on a disconnected client', async () => {
  const h = harness()
  h.setGeneration(undefined)
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  assert.deepEqual(result, { ownership: 'current', outcome: { kind: 'cancelled' } })
  assert.deepEqual(h.calls.creates, [])
})

test('open acquires the Session through retain and never through a selection verb', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  const result = await h.lifecycle.open({ sessionId: 'session-a' })
  assert.equal(result.ownership, 'current')
  assert.equal(result.outcome.kind, 'opened')
  assert.deepEqual(h.calls.retains, [{ target: 'session-a', source: 'tuiMainView' }])
  assert.deepEqual(h.calls.forks, [])
  if (result.outcome.kind !== 'opened') throw new Error('unreachable')
  assert.ok(result.outcome.handle.client !== undefined, 'open must return a client-owned handle')
})

test('open is cancelled before dispatch when the signal is already aborted', async () => {
  const h = harness()
  const controller = new AbortController()
  controller.abort()
  const result = await h.lifecycle.open({ sessionId: 'session-a', signal: controller.signal })
  assert.deepEqual(result, { ownership: 'current', outcome: { kind: 'cancelled' } })
  assert.deepEqual(h.calls.retains, [])
})

test('open reports an unknown identity as unavailable, never as a created Session', async () => {
  const h = harness()
  const result = await h.lifecycle.open({ sessionId: 'session-missing' })
  assert.equal(result.outcome.kind, 'unavailable')
  assert.deepEqual(h.calls.creates, [])
  // `retain` refuses an unknown identity before any reference exists, so there
  // is nothing to release.
  assert.deepEqual(h.calls.releases, [])
})

test('open on a disconnected client is unavailable without acquisition', async () => {
  const h = harness()
  h.setGeneration(undefined)
  const result = await h.lifecycle.open({ sessionId: 'session-a' })
  assert.equal(result.outcome.kind, 'unavailable')
  assert.deepEqual(h.calls.retains, [])
})

test('open releases the new reference when a synchronous subscriber supersedes it', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  // `retain` publishes reference counts and may synchronously notify
  // subscribers; a navigation cancelled from that notification is real.
  h.setRetainHook(() => h.setGeneration(2))
  const result = await h.lifecycle.open({ sessionId: 'session-a' })
  assert.deepEqual(result, { ownership: 'superseded', outcome: { kind: 'cancelled' } })
  assert.equal(h.calls.releases.length, 1, 'the superseded acquisition must not leak its reference')
  assert.equal(h.bindingOf('session-a'), undefined, 'no generation may stay live for a superseded open')
})

test('open does not report opened before the initial history open settles', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  h.setReadyHold()
  let settled = false
  const pending = h.lifecycle.open({ sessionId: 'session-a' }).then((result) => {
    settled = true
    return result
  })
  // Let the retained reference's pending readiness win any microtask race.
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(settled, false, 'retain alone is not a successful open')
  h.resolveReady()
  assert.equal((await pending).outcome.kind, 'opened')
})

test('open reports opened+superseded when the generation is lost after a real open settles', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  h.setReadyHold()
  h.setReadyAction(() => h.setGeneration(2))
  const pending = h.lifecycle.open({ sessionId: 'session-a' })
  const result = await pending
  assert.deepEqual(result, {
    ownership: 'superseded',
    outcome: { kind: 'opened', handle: { session: { id: 'session-a' } } },
  }, 'an official open that already reached open is not a proven non-execution')
  assert.equal(h.calls.releases.length, 1, 'the superseded reference is released exactly once')
  assert.equal(h.bindingOf('session-a'), undefined, 'no superseded generation leaks')
})

test('open reports an official history-open error as unavailable and releases exactly once', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  // The real Client RESOLVES ready after `doOpen` records the error.
  h.setOpenState('error', {
    code: 'session/format-unsupported',
    message: 'the generation cannot be promoted',
  })
  const result = await h.lifecycle.open({ sessionId: 'session-a' })
  assert.equal(result.outcome.kind, 'unavailable')
  if (result.outcome.kind === 'unavailable') {
    assert.match(result.outcome.message, /failed to open/u)
    assert.match(result.outcome.message, /cannot be promoted/u,
      'the official openError is carried, not replaced by a generic message')
  }
  assert.equal(h.calls.releases.length, 1, 'the failed generation is released exactly once')
  assert.equal(h.bindingOf('session-a'), undefined, 'no leaked generation after a failed open')
})

test('a resync whose old ready wins is fail-closed, never a committed open', async () => {
  // The official `Session.configureSubagent()` address replacement calls
  // `resync()`: it invalidates the old open, sets the SAME binding to `cold`
  // and starts a new open (`loading`). The OLD reference.ready can resolve
  // first, so "not error" is not enough to commit.
  for (const state of ['cold', 'loading'] as const) {
    const h = harness()
    h.setCatalogued('session-a', true)
    h.setReadyHold()
    const pending = h.lifecycle.open({ sessionId: 'session-a' })
    h.setOpenState(state)
    h.resolveReady()
    const result = await pending
    assert.equal(result.outcome.kind, 'unavailable', `a ${state} history must not be opened`)
    if (result.outcome.kind === 'unavailable') {
      assert.match(result.outcome.message, new RegExp(`not settled \\(state: ${state}\\)`, 'u'))
    }
    assert.equal(h.calls.releases.length, 1, `the ${state} stale generation is released exactly once`)
    assert.equal(h.bindingOf('session-a'), undefined, `no ${state} generation leaks`)
  }
})

test('open fails closed when the official open state is absent', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  h.setOpenState(undefined)
  const result = await h.lifecycle.open({ sessionId: 'session-a' })
  assert.equal(result.outcome.kind, 'unavailable',
    'a structural binding without the official state is never accepted')
  if (result.outcome.kind === 'unavailable') {
    assert.match(result.outcome.message, /open state is unavailable/u)
  }
  assert.equal(h.calls.releases.length, 1)
  assert.equal(h.bindingOf('session-a'), undefined)
})

test('open refuses a proven archived target before any acquisition', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  h.setArchiveState(() => 'archived')
  const result = await h.lifecycle.open({ sessionId: 'session-a' })
  assert.equal(result.outcome.kind, 'unavailable')
  assert.match(result.outcome.kind === 'unavailable' ? result.outcome.message : '', /archived/u)
  assert.deepEqual(h.calls.retains, [], 'an archived target is never retained')
  assert.equal(h.calls.follows, 0, 'a READY archive view needs no follow')
})

test('an unknown archive view waits on the SAME root subscription and refuses an archived target', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  h.setArchiveState(() => 'unknown')
  const pending = h.lifecycle.open({ sessionId: 'session-a' })
  h.setArchiveState(() => 'archived')
  const result = await pending
  assert.equal(result.outcome.kind, 'unavailable')
  assert.match(result.outcome.kind === 'unavailable' ? result.outcome.message : '', /archived/u)
  assert.equal(h.calls.follows, 0, 'the open wait adds no second follow')
  assert.deepEqual(h.calls.retains, [], 'zero retain for a proven archived target')
})

test('an unknown archive view opens after the SAME root subscription reports current', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  h.setArchiveState(() => 'unknown')
  const pending = h.lifecycle.open({ sessionId: 'session-a' })
  h.setArchiveState(() => 'current')
  const result = await pending
  assert.equal(result.outcome.kind, 'opened')
  assert.equal(h.calls.follows, 0, 'no bounded follow is opened')
  assert.deepEqual(h.calls.retains, [{ target: 'session-a', source: 'tuiMainView' }])
})

test('open re-proves the archive state after acquisition and releases an archived target once', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  let state: 'current' | 'archived' = 'current'
  h.setArchiveState(() => state)
  h.setRetainHook(() => { state = 'archived' })
  const result = await h.lifecycle.open({ sessionId: 'session-a' })
  assert.equal(result.outcome.kind, 'unavailable')
  assert.match(result.outcome.kind === 'unavailable' ? result.outcome.message : '', /became archived/u)
  assert.equal(h.calls.releases.length, 1, 'the exact reference is released exactly once')
  assert.equal(h.bindingOf('session-a'), undefined, 'the refused target is never published')
})

test('open reports a rejected readiness as unavailable and releases exactly once', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  h.setReadyHold()
  const pending = h.lifecycle.open({ sessionId: 'session-a' })
  h.rejectReadyWith(new Error('history read failed'))
  const result = await pending
  assert.equal(result.outcome.kind, 'unavailable')
  if (result.outcome.kind === 'unavailable') assert.match(result.outcome.message, /history read failed/u)
  assert.equal(h.calls.releases.length, 1)
  assert.equal(h.bindingOf('session-a'), undefined)
})

test('a Connection rollover while open waits for readiness reports opened+superseded and releases once', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  h.setReadyHold()
  h.setReadyAction(() => h.setGeneration(2))
  const pending = h.lifecycle.open({ sessionId: 'session-a' })
  assert.deepEqual(await pending, {
    ownership: 'superseded',
    outcome: { kind: 'opened', handle: { session: { id: 'session-a' } } },
  }, 'the official open may have reached open before currentness was lost')
  assert.equal(h.calls.releases.length, 1)
  assert.equal(h.bindingOf('session-a'), undefined)
})

test('an abort before the official open settles is superseded and releases once', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  h.setOpenState('cold')
  h.setReadyHold()
  const controller = new AbortController()
  const pending = h.lifecycle.open({ sessionId: 'session-a', signal: controller.signal })
  // Let the Host reservation + retain reach the readiness wait, then abort.
  await new Promise<void>(resolve => setImmediate(resolve))
  controller.abort()
  h.resolveReady()
  assert.deepEqual(await pending, { ownership: 'superseded', outcome: { kind: 'cancelled' } })
  assert.equal(h.calls.releases.length, 1)
  assert.equal(h.bindingOf('session-a'), undefined)
})

test('an abort after the official open settled but before continuation is opened+superseded', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  h.setReadyHold()
  h.setOpenState('open')
  const controller = new AbortController()
  h.setReadyAction(() => controller.abort())
  const pending = h.lifecycle.open({ sessionId: 'session-a', signal: controller.signal })
  assert.deepEqual(await pending, {
    ownership: 'superseded',
    outcome: { kind: 'opened', handle: { session: { id: 'session-a' } } },
  }, 'an official open that already reached open is not a proven non-execution')
  assert.equal(h.calls.releases.length, 1, 'the aborted-opened reference is released exactly once')
  assert.equal(h.bindingOf('session-a'), undefined)
})

test('open keeps the provisional claim when the retained reference release throws', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  h.setOpenState('error', { code: 'session/format-unsupported', message: 'the history cannot be promoted' })
  h.setReferenceReleaseError(new Error('official release failed'))
  const result = await h.lifecycle.open({ sessionId: 'session-a' })
  assert.equal(result.outcome.kind, 'unavailable')
  assert.equal(h.calls.allocationAborts, 0,
    'a throwing release is not proof of retirement: keep the provisional claim')
})

test('a superseded create keeps the provisional claim when the retained reference release throws', async () => {
  const h = harness()
  h.setReferenceReleaseError(new Error('official release failed'))
  h.setRetainHook(() => h.setGeneration(2))
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  assert.equal(result.ownership, 'superseded')
  assert.equal(result.outcome.kind, 'created')
  assert.equal(h.calls.allocationAborts, 0,
    'the exact claim survives a failed release instead of being removed locally')
})

test('fork refuses implicit migration and maps only source session plus the optional exact event cut', async () => {
  const h = harness()
  const result = await h.lifecycle.fork({ sourceSessionId: 'session-source', atSeq: 42 })
  assert.equal(result.ownership, 'current')
  assert.equal(result.outcome.kind, 'forked')
  assert.deepEqual(h.calls.forks, [{ sessionId: 'session-source', atSeq: 42, allowMigration: false }])
  // No local seed construction: the forwarded payload carries only the official
  // fields — the Host owns the cut, seed, repair and child identity.
  assert.deepEqual(h.calls.forks.map(payload => Object.keys(payload).sort()),
    [['allowMigration', 'atSeq', 'sessionId']])
  assert.deepEqual(h.calls.creates, [])
})

test('fork omits atSeq rather than encoding an empty prefix', async () => {
  const h = harness()
  await h.lifecycle.fork({ sourceSessionId: 'session-source' })
  assert.deepEqual(h.calls.forks, [{ sessionId: 'session-source', allowMigration: false }])
})

test('non-canonical fork cuts are rejected before Client dispatch', async () => {
  const h = harness()
  const result = await h.lifecycle.fork({ sourceSessionId: 'session-source', atSeq: 0.5 })
  assert.equal(result.outcome.kind, 'rejected')
  assert.deepEqual(h.calls.forks, [])
})

test('an official migration-required fork refusal is rejected and never retried', async () => {
  const h = harness()
  h.setForkError({ rpcError: { code: 'session/migration-required', message: 'open the source Session first' } })
  const result = await h.lifecycle.fork({ sourceSessionId: 'session-source' })
  assert.equal(result.outcome.kind, 'rejected')
  assert.equal(h.calls.forks.length, 1)
})

test('official fork refusal is rejected and never retried', async () => {
  const h = harness()
  h.setForkError({ rpcError: { code: 'session/fork-unavailable', message: 'no completed turn' } })
  const result = await h.lifecycle.fork({ sourceSessionId: 'session-source' })
  assert.equal(result.outcome.kind, 'rejected')
  assert.equal(h.calls.forks.length, 1)
})

test('unknown fork failure is indeterminate and never retried', async () => {
  const h = harness()
  h.setForkError({ rpcError: { code: 'gateway/internal', message: 'connection lost' } })
  const result = await h.lifecycle.fork({ sourceSessionId: 'session-source' })
  assert.equal(result.outcome.kind, 'indeterminate')
  assert.equal(h.calls.forks.length, 1)
})

test('published-with-error preserves the authoritative child id', async () => {
  const h = harness()
  h.setForkError({ rpcError: { code: 'session/workspace-attach-failed', message: 'attach failed', details: { sessionId: 'session-published' } } })
  const result = await h.lifecycle.fork({ sourceSessionId: 'session-source' })
  assert.equal(result.outcome.kind, 'published-with-error')
  if (result.outcome.kind === 'published-with-error') assert.equal(result.outcome.sessionId, 'session-published')
})

test('a resolved fork is publication only: no binding is required and none is retained', async () => {
  const h = harness()
  h.setForkResult('session-reconciled')
  const result = await h.lifecycle.fork({ sourceSessionId: 'session-source' })
  assert.equal(result.ownership, 'current')
  assert.deepEqual(result.outcome, { kind: 'forked', handle: { session: { id: 'session-reconciled' } } })
  assert.equal(h.calls.forks.length, 1)
  assert.deepEqual(h.calls.retains, [], 'fork publication must never retain the child')
  assert.equal(h.bindingOf('session-reconciled'), undefined,
    'rc.2 does not guarantee a binding for a catalogued fork child')
})

test('a superseded fork child stays real but is never adopted', async () => {
  const h = harness()
  h.setForkHook(() => h.setGeneration(2))
  const result = await h.lifecycle.fork({ sourceSessionId: 'session-source' })
  assert.equal(result.ownership, 'superseded')
  assert.equal(result.outcome.kind, 'forked')
  assert.deepEqual(h.calls.retains, [])
})

test('disconnected fork is a client-local pre-dispatch refusal, never a Host outcome', async () => {
  const h = harness()
  h.setGeneration(undefined)
  const result = await h.lifecycle.fork({ sourceSessionId: 'session-source' })
  assert.deepEqual(result, {
    ownership: 'current',
    outcome: { kind: 'unavailable', message: 'the remote connection is not connected' },
  })
  assert.deepEqual(h.calls.forks, [])
})

test('a Remote handle exposes its Client generation owner and no Direct owner', async () => {
  const h = harness()
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  if (result.outcome.kind !== 'created') throw new Error('unreachable')
  const owner = clientOwnerOf(result.outcome.handle)
  assert.ok(owner !== undefined, 'a Remote handle must expose its Client generation owner')
  assert.equal(owner.bindingIdentity, h.bindingOf('session-a'))
  // The Direct escapes stay undefined so transition code cannot mistake a
  // Remote handle for a live in-process Agent.
  assert.equal(directAgentOf(result.outcome.handle), undefined)
  assert.equal(ownerHandleOf(result.outcome.handle), undefined)
})

test('adopting a fork child whose retain fails does not duplicate the fork', async () => {
  const h = harness()
  const forkResult = await h.lifecycle.fork({ sourceSessionId: 'session-source' })
  assert.equal(forkResult.outcome.kind, 'forked')
  const childId = forkResult.outcome.kind === 'forked' ? forkResult.outcome.handle.session.id : undefined
  assert.ok(childId !== undefined)
  // The child is catalogued but the Client generation cannot be acquired.
  h.setRetainError(new Error('unknown session'))
  const adopted = await h.lifecycle.open({ sessionId: childId })
  assert.equal(adopted.outcome.kind, 'unavailable')
  assert.equal(h.calls.forks.length, 1, 'a failed adoption must never re-dispatch the Host fork')
  assert.equal(h.calls.retains.length, 1, 'only the adoption attempted a retain')
})

test('a create superseded by a synchronous retain subscriber releases the new owner', async () => {
  const h = harness()
  // `retain` can synchronously notify a subscriber that supersedes navigation.
  h.setRetainHook(() => h.setGeneration(2))
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  assert.equal(result.ownership, 'superseded')
  assert.equal(result.outcome.kind, 'created')
  if (result.outcome.kind !== 'created') throw new Error('unreachable')
  assert.equal(result.outcome.handle.client, undefined, 'a superseded create must not hand back a Client owner')
  assert.deepEqual(h.calls.releases, ['session-a'], 'the superseded acquisition releases exactly once')
  assert.equal(h.bindingOf('session-a'), undefined, 'no generation may stay live for a superseded create')
})

test('a preset create superseded by a synchronous retain subscriber releases the new owner', async () => {
  const h = harness()
  h.setCreateResult('session-remote')
  h.setRetainHook(() => h.setGeneration(2))
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a', agentPreset: 'minimal' })
  assert.equal(result.ownership, 'superseded')
  assert.equal(result.outcome.kind, 'created')
  if (result.outcome.kind !== 'created') throw new Error('unreachable')
  assert.equal(result.outcome.handle.client, undefined)
  assert.deepEqual(h.calls.releases, ['session-remote'], 'the superseded acquisition releases exactly once')
})

test('a retain refused after a supersession reports published-with-error + superseded', async () => {
  const h = harness()
  h.setRetainHook(() => h.setGeneration(2))
  h.setRetainError(new Error('controller disposed'))
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  assert.equal(result.ownership, 'superseded', 'a post-publication failure is never labelled current once superseded')
  assert.equal(result.outcome.kind, 'published-with-error')
  if (result.outcome.kind === 'published-with-error') assert.equal(result.outcome.sessionId, 'session-a')
  assert.deepEqual(h.calls.releases, [], 'a refused retain created no reference to release')
})

test('a retain refused by a synchronous abort is superseded, never current', async () => {
  const h = harness()
  const controller = new AbortController()
  h.setRetainHook(() => controller.abort())
  const result = await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a', signal: controller.signal })
  assert.equal(result.ownership, 'superseded')
  assert.equal(result.outcome.kind, 'published-with-error')
  if (result.outcome.kind === 'published-with-error') assert.equal(result.outcome.sessionId, 'session-a')
  assert.deepEqual(h.calls.releases, [])
})

// ── WS-2: Host Workspace pre-selection ─────────────────────────────────────

function workspaceRow(overrides: Partial<RemoteWorkspaceViewLike> = {}): RemoteWorkspaceViewLike {
  return { workspaceId: 'ws-a', path: '/host/a', title: 'a', sessionIds: [], ...overrides }
}

test('resolveWorkspace(host-path) adopts the Host canonical directory through the official workspace.create', async () => {
  const h = harness()
  h.setWorkspaceCreateReply({
    ok: true,
    value: { workspace: workspaceRow({ workspaceId: 'ws-canonical', path: '/host/canonical' }), created: true },
  })
  const resolved = await h.lifecycle.resolveWorkspace({ kind: 'host-path', path: '/client/proposal' })
  assert.deepEqual(resolved, { workspaceId: 'ws-canonical', path: '/host/canonical' },
    'the HOST canonical path is returned, never the Client proposal')
  assert.deepEqual(h.calls.workspaceCreates, ['/client/proposal'])
  assert.deepEqual(h.calls.creates, [], 'pre-selection publishes no Session')
})

test('resolveWorkspace(host-path) refuses a Host invalid-path reply and dispatches nothing', async () => {
  const h = harness()
  h.setWorkspaceCreateReply({ ok: false, error: { code: 'workspace/invalid-path', message: 'cannot create a Workspace at "/missing": ENOENT' } })
  const error = await h.lifecycle.resolveWorkspace({ kind: 'host-path', path: '/missing' })
    .then(() => undefined, (thrown: unknown) => thrown)
  assert.ok(error instanceof WorkspaceSelectionError)
  assert.equal(error.kind, 'refused')
  assert.equal(error.code, 'workspace/invalid-path')
  assert.deepEqual(h.calls.creates, [])
})

test('a workspace create whose reply is lost is unavailable and dispatches no Session', async () => {
  const h = harness()
  // WS2-10: the Host may have committed the Workspace, but the Client cannot
  // prove its identity. That is `unavailable` — never a fabricated Workspace id,
  // never an empty result, and zero Session dispatch.
  h.setWorkspaceCreateFailure({ code: 'gateway/internal', message: 'carrier lost after dispatch' })
  const error = await h.lifecycle.resolveWorkspace({ kind: 'host-path', path: '/client/proposal' })
    .then(() => undefined, (thrown: unknown) => thrown)
  assert.ok(error instanceof WorkspaceSelectionError)
  assert.equal(error.kind, 'unavailable')
  assert.deepEqual(h.calls.creates, [], 'an unprovable Workspace never dispatches a Session')
  assert.deepEqual(h.calls.workspaceCreates, ['/client/proposal'], 'exactly one Host create was attempted, with no retry')
})

test('F2: a Host workspace-create failure never echoes the proposed path or the raw detail', async () => {
  const refused = harness()
  refused.setWorkspaceCreateReply({
    ok: false,
    error: { code: 'workspace/invalid-path', message: 'cannot create a Workspace at "/private/secret/project": EACCES' },
  })
  const refusedError = await refused.lifecycle.resolveWorkspace({ kind: 'host-path', path: '/private/secret/project' })
    .then(() => undefined, (thrown: unknown) => thrown)
  assert.ok(refusedError instanceof WorkspaceSelectionError)
  assert.equal(refusedError.kind, 'refused')
  assert.equal(refusedError.code, 'workspace/invalid-path', 'the official business code is preserved')
  assert.equal(refusedError.message, 'the Host refused the proposed workspace directory')
  assert.equal(refusedError.message.includes('/private/secret'), false)
  assert.equal(refusedError.message.includes('cannot create a Workspace'), false)
  assert.deepEqual(refused.calls.creates, [])

  const unavailable = harness()
  unavailable.setWorkspaceCreateReply({
    ok: false,
    error: { code: 'gateway/internal', message: 'carrier lost while reading /private/secret/project' },
  })
  const unavailableError = await unavailable.lifecycle.resolveWorkspace({ kind: 'host-path', path: '/private/secret/project' })
    .then(() => undefined, (thrown: unknown) => thrown)
  assert.ok(unavailableError instanceof WorkspaceSelectionError)
  assert.equal(unavailableError.kind, 'unavailable')
  assert.equal(unavailableError.code, 'gateway/internal')
  assert.equal(unavailableError.message, 'the Host Workspace state is unavailable')
  assert.equal(unavailableError.message.includes('/private/secret'), false)
})

test('resolveWorkspace(workspace-id) reads exactly one follow baseline and refuses an unknown identity', async () => {
  const h = harness()
  h.setWorkspaceRows([workspaceRow({ workspaceId: 'ws-a', path: '/host/a' })])
  assert.deepEqual(await h.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'ws-a' }),
    { workspaceId: 'ws-a', path: '/host/a' })
  assert.equal(h.calls.follows, 1, 'each pre-selection opens its own generation')
  assert.equal(h.calls.followDisposals, 1, 'the stream handle is disposed exactly once')

  const error = await h.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'ws-gone' })
    .then(() => undefined, (thrown: unknown) => thrown)
  assert.ok(error instanceof WorkspaceSelectionError)
  assert.equal(error.kind, 'refused', 'an absent Workspace is a Host refusal, not an empty list')
  assert.equal(error.code, 'workspace/not-found')
  assert.equal(h.calls.follows, 2)
  assert.equal(h.calls.followDisposals, 2)
})

test('resolveWorkspace(source-session) uses official membership FIRST, never the Host list row', async () => {
  const h = harness()
  h.setWorkspaceRows([workspaceRow({ workspaceId: 'ws-member', path: '/host/member', sessionIds: ['session-a'] })])
  h.setSessionListRows([{ sessionId: 'session-a', cwd: '/host/status-only' }])
  assert.deepEqual(await h.lifecycle.resolveWorkspace({ kind: 'source-session', sessionId: 'session-a' }),
    { workspaceId: 'ws-member', path: '/host/member' })
  assert.equal(h.calls.sessionLists, 0, 'membership-first never reads the Host Session list')
  assert.deepEqual(h.calls.workspaceCreates, [])
})

test('resolveWorkspace(source-session) falls back to the persisted immutable header directory', async () => {
  const h = harness()
  h.setWorkspaceRows([])
  h.setSessionListRows([{ sessionId: 'session-a', cwd: '/host/old-project' }])
  const resolved = await h.lifecycle.resolveWorkspace({ kind: 'source-session', sessionId: 'session-a' })
  assert.deepEqual(resolved, { workspaceId: 'ws-1', path: '/host/old-project' })
  assert.equal(h.calls.sessionLists, 1, 'exactly one official Host Session-list read')
  assert.deepEqual(h.calls.workspaceCreates, ['/host/old-project'],
    'the header directory is only a Host path proposal')
})

test('resolveWorkspace(source-session) without a listed header cwd is unavailable and adopts nothing', async () => {
  const h = harness()
  h.setWorkspaceRows([])
  h.setSessionListRows([])
  const absent = await h.lifecycle.resolveWorkspace({ kind: 'source-session', sessionId: 'session-a' })
    .then(() => undefined, (thrown: unknown) => thrown)
  assert.ok(absent instanceof WorkspaceSelectionError)
  assert.equal(absent.kind, 'unavailable')
  assert.deepEqual(h.calls.workspaceCreates, [], 'no Workspace is created from an absent header cwd')

  h.setSessionListRows([{ sessionId: 'session-a' }])
  const noCwd = await h.lifecycle.resolveWorkspace({ kind: 'source-session', sessionId: 'session-a' })
    .then(() => undefined, (thrown: unknown) => thrown)
  assert.ok(noCwd instanceof WorkspaceSelectionError)
  assert.equal(noCwd.kind, 'unavailable', 'a row without a Host header cwd is never a Client guess')
})

test('F1: a failed Host Session-list read never falls back to a cached header cwd', async () => {
  // The official Client list STORE drops the pull state, so its cached row is
  // indistinguishable from a fresh one. The pre-selection must read the Host
  // directly and refuse when that read fails: zero Workspace create, zero
  // Session create, no old-Turn stop.
  for (const failure of [
    { reply: { ok: false as const, error: { code: 'gateway/internal', message: 'session list exploded at /private/secret' } } },
    { thrown: new Error('carrier lost at /private/secret') },
  ]) {
    const h = harness()
    h.setWorkspaceRows([])
    h.setSessionListRows([{ sessionId: 'session-a', cwd: '/host/cached-old' }])
    if ('reply' in failure) h.setSessionListReply(failure.reply)
    else h.setSessionListFailure(failure.thrown)
    const error = await h.lifecycle.resolveWorkspace({ kind: 'source-session', sessionId: 'session-a' })
      .then(() => undefined, (thrown: unknown) => thrown)
    assert.ok(error instanceof WorkspaceSelectionError)
    assert.equal(error.kind, 'unavailable')
    assert.equal(error.message.includes('/private/secret'), false, 'the raw Host failure never reaches the user text')
    assert.deepEqual(h.calls.workspaceCreates, [], 'a failed Host read authorizes no Workspace')
    assert.deepEqual(h.calls.creates, [], 'a failed Host read dispatches no Session')
  }
})

test('a follow stream that never yields its baseline is unavailable, never an empty Workspace set', async () => {
  const h = harness()
  h.setFollowFrames([{ type: 'upsert' }])
  const malformed = await h.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'ws-a' })
    .then(() => undefined, (thrown: unknown) => thrown)
  assert.ok(malformed instanceof WorkspaceSelectionError)
  assert.equal(malformed.kind, 'unavailable')
  assert.equal(h.calls.followDisposals, 1)

  h.setFollowFrames([])
  h.setFollowFailure({ code: 'gateway/internal', message: 'carrier lost' })
  const failed = await h.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'ws-a' })
    .then(() => undefined, (thrown: unknown) => thrown)
  assert.ok(failed instanceof WorkspaceSelectionError)
  assert.equal(failed.kind, 'unavailable')
  assert.equal(h.calls.followDisposals, 2, 'the failed stream is disposed exactly once')
})

test('a Connection generation replaced during the pre-selection is superseded and creates no Session', async () => {
  const h = harness()
  h.setWorkspaceCreateHook(() => h.setGeneration(2))
  const create = await h.lifecycle.resolveWorkspace({ kind: 'host-path', path: '/client/proposal' })
    .then(() => undefined, (thrown: unknown) => thrown)
  assert.ok(create instanceof WorkspaceSelectionError)
  assert.equal(create.kind, 'superseded')

  const follows = harness()
  follows.setFollowHook(() => follows.setGeneration(2))
  const follow = await follows.lifecycle.resolveWorkspace({ kind: 'workspace-id', workspaceId: 'ws-a' })
    .then(() => undefined, (thrown: unknown) => thrown)
  assert.ok(follow instanceof WorkspaceSelectionError)
  assert.equal(follow.kind, 'superseded')
  assert.deepEqual(follows.calls.creates, [])
})

test('a pre-selection on a disconnected Client is unavailable', async () => {
  const h = harness()
  h.setGeneration(undefined)
  const error = await h.lifecycle.resolveWorkspace({ kind: 'host-path', path: '/client/proposal' })
    .then(() => undefined, (thrown: unknown) => thrown)
  assert.ok(error instanceof WorkspaceSelectionError)
  assert.equal(error.kind, 'unavailable')
  assert.deepEqual(h.calls.workspaceCreates, [])
})

test('the WorkspaceId is the ONLY directory argument on the create RPC', async () => {
  const h = harness()
  await h.lifecycle.create({ workspaceId: 'ws-a', sessionId: 'session-a' })
  const request = h.calls.creates[0] as Record<string, unknown>
  assert.equal(request.workspaceId, 'ws-a')
  assert.equal('cwd' in request, false, 'no cwd may ever ride a WorkspaceId create')
})

test('the opened handle carries the open operation archive currentness read', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  h.setArchiveState(() => 'current')
  const result = await h.lifecycle.open({ sessionId: 'session-a' })
  assert.equal(result.outcome.kind, 'opened')
  const handle = result.outcome.kind === 'opened' ? result.outcome.handle : undefined
  assert.equal(typeof handle?.archiveCurrent, 'function', 'the adapter owns the final-cut read')
  assert.equal(handle!.archiveCurrent!(), true, 'the exact current target admits the commit')
  // A newer archived fact refuses the SAME open operation at its final cut.
  h.setArchiveState(() => 'archived')
  assert.equal(handle!.archiveCurrent!(), false)
  // A replaced transport generation refuses it even when the root still says
  // current.
  h.setArchiveState(() => 'current')
  h.setGeneration(2)
  assert.equal(handle!.archiveCurrent!(), false)
})

test('an aborted unknown root wait releases without retaining', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  h.setArchiveState(() => 'unknown')
  const controller = new AbortController()
  const pending = h.lifecycle.open({ sessionId: 'session-a', signal: controller.signal })
  controller.abort()
  const result = await pending
  assert.equal(result.outcome.kind, 'cancelled')
  assert.deepEqual(h.calls.retains, [])
})

test('an unknown root that never becomes ready refuses after the one admission deadline', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  h.setArchiveState(() => 'unknown')
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const pending = h.lifecycle.open({ sessionId: 'session-a' })
    mock.timers.tick(5_000)
    const result = await pending
    assert.equal(result.outcome.kind, 'unavailable')
    assert.match(result.outcome.kind === 'unavailable' ? result.outcome.message : '', /unknown/u)
    assert.deepEqual(h.calls.retains, [], 'the deadline refuses without acquiring')
  } finally {
    mock.timers.reset()
  }
})

test('a terminal root follow refuses an unknown archive target immediately without retaining', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  h.setArchiveState(() => 'unknown')
  const pending = h.lifecycle.open({ sessionId: 'session-a' })
  h.setArchiveTerminal(true)
  h.notifyArchive()
  const result = await pending
  assert.equal(result.outcome.kind, 'unavailable')
  assert.match(result.outcome.kind === 'unavailable' ? result.outcome.message : '', /unknown/u)
  assert.deepEqual(h.calls.retains, [], 'a terminal root never acquires the target')
})

test('a generation replacement during the unknown-root wait supersedes without retaining', async () => {
  const h = harness()
  h.setCatalogued('session-a', true)
  h.setArchiveState(() => 'unknown')
  const pending = h.lifecycle.open({ sessionId: 'session-a' })
  h.setGeneration(2)
  h.setArchiveState(() => 'current')
  const result = await pending
  assert.equal(result.ownership, 'superseded')
  assert.equal(result.outcome.kind, 'cancelled')
  assert.deepEqual(h.calls.retains, [], 'a stale generation never authorizes the retained target')
})

test('selected fork uses ONE official call with increaseTitle and the created id callback', async () => {
  const h = harness()
  h.setForkResult('session-selected-child')
  const result = await h.lifecycle.fork({
    sourceSessionId: 'session-source',
    selected: { canDispatch: () => true },
  })
  assert.deepEqual(result, {
    ownership: 'current',
    outcome: { kind: 'forked', handle: { session: { id: 'session-selected-child' } } },
  })
  assert.equal(h.calls.forks.length, 1, 'exactly one official fork dispatch')
  const payload = h.calls.forks[0] as Record<string, unknown>
  assert.deepEqual(Object.keys(payload).sort(),
    ['allowMigration', 'increaseTitle', 'onCreated', 'sessionId'])
  assert.equal(payload.sessionId, 'session-source')
  assert.equal(payload.allowMigration, false)
  assert.equal(payload.increaseTitle, true)
  assert.equal(typeof payload.onCreated, 'function')
  assert.equal('atSeq' in payload, false, 'a selected fork is always the latest completed prefix')
  assert.deepEqual(h.calls.retains, [], 'the child is published, never retained as current')
  assert.equal(h.calls.refreshes, 0, 'no extra refresh is issued by the fork adapter')
})

test('selected fork reports a post-publication title failure with the exact child id and no retry', async () => {
  const h = harness()
  h.setForkResult('session-title-partial')
  h.setForkCreatedBeforeError(true)
  h.setForkError(new Error('fork child rename failed: session/title-invalid: empty'))
  const result = await h.lifecycle.fork({
    sourceSessionId: 'session-source',
    selected: { canDispatch: () => true },
  })
  assert.equal(result.outcome.kind, 'published-with-error')
  if (result.outcome.kind === 'published-with-error') {
    assert.equal(result.outcome.sessionId, 'session-title-partial')
    assert.equal(result.outcome.error.code, 'session/fork-child-title-failed')
    assert.equal(result.outcome.handle, undefined)
  }
  assert.equal(result.ownership, 'current')
  assert.equal(h.calls.forks.length, 1, 'the published child is never forked twice')
  assert.deepEqual(h.calls.retains, [])
})

test('selected fork keeps a typed attach partial when the callback has not fired', async () => {
  const h = harness()
  h.setForkError({
    rpcError: {
      code: 'session/workspace-attach-failed',
      message: 'attach failed',
      details: { sessionId: 'session-attach-child' },
    },
  })
  const result = await h.lifecycle.fork({
    sourceSessionId: 'session-source',
    selected: { canDispatch: () => true },
  })
  assert.equal(result.outcome.kind, 'published-with-error')
  if (result.outcome.kind === 'published-with-error') {
    assert.equal(result.outcome.sessionId, 'session-attach-child')
    assert.equal(result.outcome.error.code, 'session/workspace-attach-failed')
  }
  assert.equal(h.calls.forks.length, 1)
})

test('a generation replacement after publication keeps the superseded ownership and the published id', async () => {
  const h = harness()
  h.setForkResult('session-title-superseded')
  h.setForkCreatedBeforeError(true)
  h.setForkHook(() => h.setGeneration(2))
  h.setForkError(new Error('fork child rename failed: connection replaced'))
  const result = await h.lifecycle.fork({
    sourceSessionId: 'session-source',
    selected: { canDispatch: () => true },
  })
  assert.equal(result.ownership, 'superseded')
  assert.equal(result.outcome.kind, 'published-with-error')
  if (result.outcome.kind === 'published-with-error') {
    assert.equal(result.outcome.sessionId, 'session-title-superseded')
  }
})

test('a selected fork whose transport result has no publication proof stays indeterminate', async () => {
  const h = harness()
  h.setForkError(new Error('transport lost'))
  const result = await h.lifecycle.fork({
    sourceSessionId: 'session-source',
    selected: { canDispatch: () => true },
  })
  assert.equal(result.outcome.kind, 'indeterminate')
  assert.equal(h.calls.forks.length, 1, 'an unknown outcome is never retried')
})

test('a selected fork with a false dispatch admission dispatches nothing', async () => {
  const h = harness()
  const result = await h.lifecycle.fork({
    sourceSessionId: 'session-source',
    selected: { canDispatch: () => false },
  })
  assert.equal(result.outcome.kind, 'unavailable')
  assert.deepEqual(h.calls.forks, [])
})
