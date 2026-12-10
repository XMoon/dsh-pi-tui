/**
 * The per-open Remote History scope capture: the active Session's exact
 * workingDirectory face (subscribe before the passive read) and the
 * sessionless confirmed-Workspace follow baseline. These are structural
 * application cases; the real face/wire are proved by the E0 gate, the Remote
 * suite and the packed lane.
 *
 * @module @xmoon76/dsh-pi-tui/remote-history-scope.test
 */

import assert from 'node:assert/strict'
import { test, vi, onTestFinished } from 'vitest'
import { createRemoteHistoryOpenScope } from '../../src/app/remote/history-scope.ts'
import { createInputMemoryRecall } from '../../src/client/history/memory-recall.ts'
import { createWorkspaceNextIntentOwner } from '../../src/app/session/workspace-next-intent.ts'
import type { RemoteSessionFacts } from '../../src/app/remote/presentation-source.ts'
import type {
  SessionWorkspaceFactsPort,
  WorkspaceFactsFrame,
  WorkspaceFactsHandle,
} from '../../src/runtime/session-workspace-facts-port.ts'

const DIAG = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} }

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  await vi.waitFor(() => assert.ok(predicate(), label), { timeout: 2000 })
}

class FollowHandle implements WorkspaceFactsHandle {
  readonly frames: WorkspaceFactsFrame[] = []
  private readonly waiters: Array<(frame: WorkspaceFactsFrame | undefined) => void> = []
  private done = false
  current = true
  disposed = 0
  attemptedGeneration(): unknown { return { id: 1 } }
  isCurrent(): boolean { return this.current }
  dispose(): void { this.disposed += 1; this.end() }
  get waiting(): boolean { return this.waiters.length > 0 }
  push(frame: WorkspaceFactsFrame): void {
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter(frame)
    else this.frames.push(frame)
  }
  end(): void {
    this.done = true
    for (const waiter of this.waiters.splice(0)) waiter(undefined)
  }
  [Symbol.asyncIterator](): AsyncIterator<WorkspaceFactsFrame> {
    return {
      next: async () => {
        if (this.frames.length > 0) return { done: false, value: this.frames.shift() as WorkspaceFactsFrame }
        if (this.done) return { done: true, value: undefined }
        const frame = await new Promise<WorkspaceFactsFrame | undefined>((resolve) => { this.waiters.push(resolve) })
        return frame === undefined ? { done: true, value: undefined } : { done: false, value: frame }
      },
    }
  }
}

const WORKSPACE = { workspaceId: 'workspace-a', path: '/repo/a', title: 'a', sessionIds: [] }

function readyInspector(
  sessionId = 'session-a',
  cwd = '/repo/a',
  hooks: { open?: () => void; read?: () => void; dispose?: () => void } = {},
): {
  read(signal?: AbortSignal): Promise<{ kind: 'ready'; data: { sessionId: string; asOfSeq: number; effectiveCwd: string } }>
  dispose(): void
} {
  return {
    async read() {
      hooks.read?.()
      return { kind: 'ready', data: { sessionId, asOfSeq: 7, effectiveCwd: cwd } }
    },
    dispose() { hooks.dispose?.() },
  }
}

function workspacePort(
  handle: FollowHandle,
  inspector?: { read(signal?: AbortSignal): Promise<unknown>; dispose(): void } | null,
): SessionWorkspaceFactsPort {
  const base = {
    readActivity: async () => [],
    observeActivity: () => { throw new Error('not used') },
    followWorkspaces: (signal?: AbortSignal) => {
      signal?.addEventListener('abort', () => handle.end(), { once: true })
      return handle
    },
    connectionGeneration: () => 'generation-1',
  }
  if (inspector === undefined) return { ...base, openInspector: () => readyInspector() } as unknown as SessionWorkspaceFactsPort
  if (inspector === null) return base as unknown as SessionWorkspaceFactsPort
  return { ...base, openInspector: () => inspector } as unknown as SessionWorkspaceFactsPort
}

function activeFacts(overrides: {
  subscribeWorkingDirectory?: (sessionId: string, listener: () => void) => (() => void) | undefined
  workingDirectory?: () => string | undefined
  tokenCurrent?: () => boolean
} = {}): RemoteSessionFacts {
  return {
    sessionStatus: () => ({ cwd: '/repo/a' }),
    plan: () => undefined,
    running: () => undefined,
    captureTransportToken: () => 'token',
    isTransportTokenCurrent: () => overrides.tokenCurrent?.() ?? true,
    mainViewRetained: () => true,
    windowRefoldProof: () => undefined,
    sessionStatsProjection: () => undefined,
    subscribeWorkingDirectory: overrides.subscribeWorkingDirectory ?? (() => () => {}),
    workingDirectory: overrides.workingDirectory ?? (() => '/repo/a'),
  } as unknown as RemoteSessionFacts
}

test('the exact workingDirectory face is subscribed before the exact passive cut', async () => {
  const order: string[] = []
  let face: (() => void) | undefined
  let unsubscribed = 0
  let inspectorDisposed = 0
  const facts = activeFacts({
    subscribeWorkingDirectory: (_sessionId, listener) => {
      order.push('subscribe')
      face = listener
      return () => { unsubscribed += 1 }
    },
  })
  const inspector = readyInspector('session-a', '/repo/a', {
    open: () => order.push('open'),
    read: () => order.push('read'),
    dispose: () => { inspectorDisposed += 1 },
  })
  let opened: ((reason: 'changed' | 'source-replaced') => void) | undefined
  const port = {
    ...workspacePort(new FollowHandle(), inspector),
    openInspector: (id: string, onInvalidated: (reason: 'changed' | 'source-replaced') => void) => {
      order.push('open')
      opened = onInvalidated
      return inspector
    },
  } as unknown as SessionWorkspaceFactsPort
  const scope = createRemoteHistoryOpenScope({
    sessionId: 'session-a',
    isScopeCurrent: () => true,
    sessionFacts: facts,
    workspaceFacts: port,
    workspaceIntent: undefined,
    diag: DIAG,
  })
  onTestFinished(() => scope.dispose())
  await waitFor(() => scope.directory().available, 'the exact cut')
  assert.deepEqual(order, ['subscribe', 'open', 'read'])
  assert.equal(scope.directory().cwd, '/repo/a')
  let invalidations = 0
  const unsubscribe = scope.subscribe(() => { invalidations += 1 })
  assert.ok(face)
  face()
  face() // a value returning to A does not revive this capture
  assert.equal(invalidations, 1)
  assert.equal(scope.isCurrent(), false, 'a face publication permanently revokes the open')
  assert.equal(scope.directory().available, false)
  assert.ok(opened)
  opened('source-replaced')
  assert.equal(invalidations, 1)
  unsubscribe()
  scope.dispose()
  assert.equal(unsubscribed, 1)
  assert.equal(inspectorDisposed, 1)
})

test('a stale transport token or a missing retained binding revokes the open', async () => {
  const stale = createRemoteHistoryOpenScope({
    sessionId: 'session-a',
    isScopeCurrent: () => true,
    sessionFacts: activeFacts({ tokenCurrent: () => false }),
    workspaceFacts: workspacePort(new FollowHandle()),
    workspaceIntent: undefined,
    diag: DIAG,
  })
  assert.equal(stale.isCurrent(), false)
  assert.equal(stale.directory().available, false)
  stale.dispose()

  let live = true
  const midOpen = createRemoteHistoryOpenScope({
    sessionId: 'session-a',
    isScopeCurrent: () => true,
    sessionFacts: activeFacts({ tokenCurrent: () => live }),
    workspaceFacts: workspacePort(new FollowHandle()),
    workspaceIntent: undefined,
    diag: DIAG,
  })
  await waitFor(() => midOpen.directory().available, 'the exact cut')
  live = false
  assert.equal(midOpen.isCurrent(), false, 'a same-id transport replacement revokes the open')
  assert.equal(midOpen.directory().available, false)
  midOpen.dispose()

  const unretained = createRemoteHistoryOpenScope({
    sessionId: 'session-a',
    isScopeCurrent: () => true,
    sessionFacts: activeFacts({ subscribeWorkingDirectory: () => undefined }),
    workspaceFacts: workspacePort(new FollowHandle()),
    workspaceIntent: undefined,
    diag: DIAG,
  })
  assert.equal(unretained.directory().available, false)
  assert.equal(unretained.directory().reason, 'session-not-retained')
  unretained.dispose()
})

test('a missing or stale exact cut refuses Directory but keeps the Session/All open', async () => {
  const missing = createRemoteHistoryOpenScope({
    sessionId: 'session-a',
    isScopeCurrent: () => true,
    sessionFacts: activeFacts(),
    workspaceFacts: workspacePort(new FollowHandle(), null),
    workspaceIntent: undefined,
    diag: DIAG,
  })
  assert.equal(missing.directory().available, false)
  assert.equal(missing.directory().reason, 'directory-unavailable')
  assert.equal(missing.isCurrent(), true)
  missing.dispose()

  const stale = createRemoteHistoryOpenScope({
    sessionId: 'session-a',
    isScopeCurrent: () => true,
    sessionFacts: activeFacts(),
    workspaceFacts: workspacePort(new FollowHandle(), {
      read: async () => ({ kind: 'unavailable' as const, message: 'stale' }),
      dispose: () => {},
    }),
    workspaceIntent: undefined,
    diag: DIAG,
  })
  await waitFor(() => stale.directory().reason === 'directory-unavailable', 'the stale cut settled')
  assert.equal(stale.isCurrent(), true)
  stale.dispose()
})

test('a rejected Inspector read settles Directory as unavailable and releases the source', async () => {
  let disposed = 0
  const inspector = {
    read: async () => { throw new Error('transport read cancelled') },
    dispose: () => { disposed += 1 },
  }
  const scope = createRemoteHistoryOpenScope({
    sessionId: 'session-a',
    isScopeCurrent: () => true,
    sessionFacts: activeFacts(),
    workspaceFacts: workspacePort(new FollowHandle(), inspector),
    workspaceIntent: undefined,
    diag: DIAG,
  })
  await waitFor(() => scope.directory().reason === 'directory-unavailable', 'the rejected Inspector read')
  assert.equal(scope.directory().available, false)
  assert.equal(scope.isCurrent(), true, 'a rejected read refuses Directory without retiring the Session/All open')
  scope.dispose()
  assert.equal(disposed, 1, 'the Inspector source is released once')
})

test('an inspector invalidation revokes the captured authority', async () => {
  let invalidate: ((reason: 'changed' | 'source-replaced') => void) | undefined
  const port = {
    ...workspacePort(new FollowHandle()),
    openInspector: (_id: string, onInvalidated: (reason: 'changed' | 'source-replaced') => void) => {
      invalidate = onInvalidated
      return readyInspector()
    },
  } as unknown as SessionWorkspaceFactsPort
  const scope = createRemoteHistoryOpenScope({
    sessionId: 'session-a',
    isScopeCurrent: () => true,
    sessionFacts: activeFacts(),
    workspaceFacts: port,
    workspaceIntent: undefined,
    diag: DIAG,
  })
  onTestFinished(() => scope.dispose())
  await waitFor(() => scope.directory().available, 'the exact cut')
  assert.ok(invalidate)
  invalidate('changed')
  assert.equal(scope.isCurrent(), true, 'a normal Inspector changed (running/stats) is not a cwd revocation')
  assert.equal(scope.directory().available, true)
  invalidate('source-replaced')
  assert.equal(scope.isCurrent(), false)
  scope.dispose()
})

for (const move of ['path', 'remove', 'replace', 'end', 'intent'] as const) {
  test('sessionless confirmed Workspace revokes on ' + move + ' and releases its observation', async () => {
    const intent = createWorkspaceNextIntentOwner(undefined)
    intent.setResolvedWorkspace('workspace-a', '/repo/a')
    const handle = new FollowHandle()
    const scope = createRemoteHistoryOpenScope({
      sessionId: undefined, isScopeCurrent: () => true, sessionFacts: undefined,
      workspaceFacts: workspacePort(handle), workspaceIntent: intent, diag: DIAG,
    })
    try {
      handle.push({ type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [], items: [WORKSPACE] })
      await waitFor(() => scope.directory().available, 'workspace baseline')
      assert.equal(scope.directory().cwd, '/repo/a')
      assert.equal(scope.isCurrent(), true)
      handle.push({ type: 'upsert', workspace: { ...WORKSPACE } })
      await waitFor(() => handle.waiting, 'the unchanged publication was processed')
      assert.equal(scope.isCurrent(), true)
      const reason = {
        path: 'workspace-path-changed', remove: 'workspace-removed', replace: 'workspace-path-changed',
        end: 'workspace-stream-ended', intent: 'workspace-intent-changed',
      }[move]
      if (move === 'path') handle.push({ type: 'upsert', workspace: { ...WORKSPACE, path: '/repo/changed' } })
      if (move === 'remove') handle.push({ type: 'remove', workspaceId: 'workspace-a' })
      if (move === 'replace') handle.push({ type: 'replace', archivedSessionIds: [], pinnedSessionIds: [], items: [{ ...WORKSPACE, path: '/repo/replaced' }] })
      if (move === 'end') handle.end()
      if (move === 'intent') intent.setResolvedWorkspace('workspace-a', '/repo/a')
      await waitFor(() => scope.directory().reason === reason, 'the actual invalidation publication')
      assert.equal(scope.directory().available, false)
      assert.equal(scope.isCurrent(), false)
    } finally {
      scope.dispose()
      intent.dispose()
      await waitFor(() => handle.disposed === 1, 'the follow task settled and disposed its handle')
    }
  })
}

test('blank-directory preference is exact-Session scoped, observable and disposed with the open', async () => {
  const recall = createInputMemoryRecall()
  recall.bindScope({ carrier: { connection: {}, binding: {} }, sessionId: 'session-a' })
  const scope = createRemoteHistoryOpenScope({
    sessionId: 'session-a', isScopeCurrent: () => true, sessionFacts: activeFacts(),
    workspaceFacts: workspacePort(new FollowHandle()), workspaceIntent: undefined,
    inputRecall: recall, diag: DIAG,
  })
  let publications = 0
  scope.subscribe(() => { publications += 1 })
  recall.applyDirectory([], 'session-a', '/repo/a')
  assert.deepEqual(scope.blankDirectory?.(), { sessionId: 'session-a', cwd: '/repo/a' })
  assert.equal(publications, 1, 'the open observes the root preference publication')
  recall.revokeDirectory()
  assert.equal(scope.blankDirectory?.(), undefined)
  assert.equal(publications, 2, 'revocation reaches the same open')
  scope.dispose()

  recall.applyDirectory([], 'session-a', '/repo/a')
  assert.equal(publications, 2, 'a disposed open releases the root observation')
  assert.equal(scope.blankDirectory?.(), undefined, 'a disposed open exposes no stale preference')
})

test('a working-directory publication during a pending Inspector read permanently retires the open', async () => {
  let face!: () => void
  let resolve!: (answer: Awaited<ReturnType<ReturnType<typeof readyInspector>['read']>>) => void
  let signal: AbortSignal | undefined
  let disposed = 0
  const inspector = {
    read: (captured?: AbortSignal) => {
      signal = captured
      return new Promise<Awaited<ReturnType<ReturnType<typeof readyInspector>['read']>>>(done => { resolve = done })
    },
    dispose: () => { disposed += 1 },
  }
  const scope = createRemoteHistoryOpenScope({
    sessionId: 'session-a', isScopeCurrent: () => true,
    sessionFacts: activeFacts({ subscribeWorkingDirectory: (_id, listener) => { face = listener; return () => {} } }),
    workspaceFacts: workspacePort(new FollowHandle(), inspector), workspaceIntent: undefined, diag: DIAG,
  })
  const ready = { kind: 'ready', data: { sessionId: 'session-a', asOfSeq: 7, effectiveCwd: '/repo/a' } } as const
  try {
    assert.ok(signal)
    assert.ok(resolve)
    assert.equal(scope.directory().reason, 'directory-checking')
    face()
    assert.equal(signal.aborted, true)
    resolve(ready)
    // The existing owned-task result callback is a promise reaction;
    // drain its actual resolved read before checking the revoked scope.
    await new Promise<void>(done => setImmediate(done))
    assert.deepEqual(scope.directory(), { available: false, reason: 'working-directory-changed' })
    assert.equal(scope.isCurrent(), false)
  } finally {
    resolve?.(ready)
    scope.dispose()
  }
  assert.equal(disposed, 1)
})
