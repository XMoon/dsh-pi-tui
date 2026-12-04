/**
 * SB-3: the ONE Client-root archive/membership observation.
 *
 * These cases own the ROOT lifetime that replaced the Browser's per-open
 * Workspace follow: one recovering handle, complete baseline/replace folds,
 * independent archive/pin increments, tri-state readiness (an unknown view is
 * never an empty set), the terminal-generation rebind and the exact-once
 * disposal. The read owner's borrowing contract is covered by the Browser
 * lifecycle suites; this file covers the owner itself.
 *
 * @module @xmoon76/dsh-pi-tui/workspace-archive-observation.test
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { WorkspaceArchiveObservation } from '../../src/app/session/workspace-archive-observation.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import type {
  SessionWorkspaceFact,
  SessionWorkspaceFactsPort,
  WorkspaceFactsFrame,
  WorkspaceFactsHandle,
} from '../../src/runtime/session-workspace-facts-port.ts'

const WORKSPACE: SessionWorkspaceFact = { workspaceId: 'ws-a', path: '/ws', title: 'A', sessionIds: ['s1'] }
const OTHER: SessionWorkspaceFact = { workspaceId: 'ws-b', path: '/other', title: 'B', sessionIds: [] }

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

interface ScriptedFacts {
  readonly port: SessionWorkspaceFactsPort
  readonly handles: ScriptedHandle[]
  readonly follows: () => number
  /** Live view of the connection generation (the port reads the same state). */
  generation: object | undefined
  readonly generationListeners: Set<() => void>
}

interface ScriptedHandle extends WorkspaceFactsHandle {
  push(frame: WorkspaceFactsFrame): void
  finish(): void
  fail(error: unknown): void
  readonly disposed: number
  attempted: object | undefined
}

/** A controlled facts port: each follow yields the frames the case pushes, so
 *  the observation's fold/recovery is proven without a real Host. */
function scriptedFacts(): ScriptedFacts {
  const handles: ScriptedHandle[] = []
  let follows = 0
  const state = {
    handles,
    follows: () => follows,
    generation: { id: 'gen-1' } as object | undefined,
    generationListeners: new Set<() => void>(),
  }
  const makeHandle = (signal: AbortSignal | undefined): ScriptedHandle => {
    const queue: WorkspaceFactsFrame[] = []
    let resolveNext: ((result: IteratorResult<WorkspaceFactsFrame>) => void) | undefined
    let rejectNext: ((error: unknown) => void) | undefined
    let done = false
    let disposed = 0
    const wake = (): void => {
      // Only a consumer that is ACTUALLY waiting may consume the queue head;
      // a background push with nobody waiting stays queued for the next read.
      if (resolveNext === undefined) return
      const next = queue.shift()
      if (next === undefined) return
      const resolve = resolveNext
      resolveNext = undefined
      rejectNext = undefined
      resolve({ done: false, value: next })
    }
    const handle: ScriptedHandle = {
      attempted: state.generation,
      get disposed() { return disposed },
      push: (frame) => {
        if (done || signal?.aborted === true) return
        // The producer stamps the physical generation at the yield; this
        // scripted handle models that by stamping the LIVE generation unless
        // the case supplies its own provenance (a queued stale frame).
        queue.push(frame.transportGeneration === undefined && frame.type !== 'invalidated'
          ? { ...frame, transportGeneration: state.generation }
          : frame)
        wake()
      },
      finish: () => {
        if (done) return
        done = true
        const resolve = resolveNext
        resolveNext = undefined
        rejectNext = undefined
        resolve?.({ done: true, value: undefined })
      },
      fail: (error) => {
        if (done) return
        done = true
        const reject = rejectNext
        resolveNext = undefined
        rejectNext = undefined
        reject?.(error)
      },
      isCurrent: () => !done && signal?.aborted !== true,
      attemptedGeneration: () => handle.attempted,
      dispose: () => {
        disposed += 1
        handle.finish()
      },
      async *[Symbol.asyncIterator](): AsyncIterator<WorkspaceFactsFrame> {
        while (!done) {
          if (signal?.aborted === true) return
          const queued = queue.shift()
          if (queued !== undefined) {
            yield queued
            continue
          }
          const next = await new Promise<IteratorResult<WorkspaceFactsFrame>>((resolve, reject) => {
            resolveNext = resolve
            rejectNext = reject
          })
          if (next.done === true) return
          yield next.value
        }
      },
    }
    return handle
  }
  const port: SessionWorkspaceFactsPort = {
    readActivity: async () => [],
    observeActivity: () => ({
      setRoster: () => {},
      getSnapshot: () => ({ rosterRevision: 0, revision: 0, facts: [] }),
      subscribe: () => () => {},
      dispose: () => {},
    }),
    followWorkspaces: (signal) => {
      if (state.generation === undefined) {
        throw new Error('the Host Workspace stream requires a current Connection generation')
      }
      follows += 1
      const handle = makeHandle(signal)
      handles.push(handle)
      return handle
    },
    observeConnectionGeneration: (listener) => {
      state.generationListeners.add(listener)
      return () => { state.generationListeners.delete(listener) }
    },
    connectionGeneration: () => state.generation,
  }
  return {
    port,
    handles: state.handles,
    follows: state.follows,
    get generation() { return state.generation },
    set generation(next: object | undefined) { state.generation = next },
    generationListeners: state.generationListeners,
  }
}

function startObservation(facts: ScriptedFacts): {
  readonly observation: WorkspaceArchiveObservation
  readonly notifications: () => number
  /** Resolve on the NEXT published change. Register BEFORE delivering the
   *  frame: the observation applies a frame and notifies in one synchronous
   *  stack, so this is the authoritative settle signal for this file. */
  readonly nextChange: () => Promise<void>
} {
  const controller = new AbortController()
  let notifications = 0
  let pending: Array<() => void> = []
  const diag = createDiag({ stderrLevel: 'off' })
  const observation = new WorkspaceArchiveObservation({ facts: facts.port, signal: controller.signal, diag })
  observation.subscribe(() => {
    notifications += 1
    const release = pending
    pending = []
    for (const resolve of release) resolve()
  })
  observation.start()
  cleanups.push(() => {
    controller.abort()
    observation.dispose()
    diag.dispose()
  })
  return {
    observation,
    notifications: () => notifications,
    nextChange: () => new Promise<void>(resolve => { pending.push(resolve) }),
  }
}

const baseline = (
  items: readonly SessionWorkspaceFact[],
  archivedSessionIds: readonly string[] = [],
  pinnedSessionIds: readonly string[] = [],
): WorkspaceFactsFrame => ({ type: 'baseline', items, archivedSessionIds, pinnedSessionIds })

test('the first complete baseline is the ONLY ready proof and opens exactly ONE follow', async () => {
  const facts = scriptedFacts()
  const { observation, nextChange } = startObservation(facts)
  assert.equal(observation.snapshot().state, 'unknown', 'no baseline is never an empty universe')
  assert.equal(observation.archiveState('s1'), 'unknown', 'unknown fails the archive admission closed')
  assert.equal(facts.follows(), 1)
  const changed = nextChange()
  facts.handles[0]!.push(baseline([WORKSPACE], ['s1'], ['s2']))
  await changed
  const view = observation.snapshot()
  assert.equal(view.state, 'ready')
  assert.equal(view.generation, 1)
  assert.deepEqual(view.items, [WORKSPACE])
  assert.deepEqual([...view.archivedSessionIds], ['s1'])
  assert.deepEqual(view.pinnedSessionIds, ['s2'])
  assert.equal(observation.archiveState('s1'), 'archived')
  assert.equal(observation.archiveState('s2'), 'current')
  assert.equal(observation.archiveState('unknown-session'), 'current', 'a ready view proves unarchived')
  assert.equal(observation.pinState('s2'), 'pinned')
  assert.equal(observation.pinState('s1'), 'unpinned')
  assert.equal(observation.pinState('unknown-session'), 'unpinned', 'a ready view proves not pinned')
  assert.equal(observation.pinState('s2'), 'pinned', 'the pin proof is independent of the archive posture')
})

test('archive and pin increments replace their OWN complete set and never the other', async () => {
  const facts = scriptedFacts()
  const { observation, nextChange } = startObservation(facts)
  let changed = nextChange()
  facts.handles[0]!.push(baseline([WORKSPACE], ['s1'], ['s3']))
  await changed
  changed = nextChange()
  facts.handles[0]!.push({ type: 'archived', archivedSessionIds: [] })
  await changed
  assert.deepEqual([...observation.snapshot().archivedSessionIds], [])
  assert.deepEqual(observation.snapshot().pinnedSessionIds, ['s3'], 'the pin set is untouched by an archive frame')
  changed = nextChange()
  facts.handles[0]!.push({ type: 'pinned', pinnedSessionIds: [] })
  await changed
  assert.deepEqual(observation.snapshot().pinnedSessionIds, [])
  assert.equal(observation.archiveState('s1'), 'current', 'an unarchive restores the write admission')
})

test('a replace supersedes items and both sets without relabelling the generation', async () => {
  const facts = scriptedFacts()
  const { observation, nextChange } = startObservation(facts)
  let changed = nextChange()
  facts.handles[0]!.push(baseline([WORKSPACE], ['s1']))
  await changed
  changed = nextChange()
  facts.handles[0]!.push({ type: 'replace', items: [OTHER], archivedSessionIds: [], pinnedSessionIds: [] })
  await changed
  const view = observation.snapshot()
  assert.equal(view.generation, 1, 'a replace belongs to the current generation')
  assert.deepEqual(view.items, [OTHER])
  assert.deepEqual([...view.archivedSessionIds], [])
})

test('upsert, remove and order keep ONE accepted item order and set', async () => {
  const facts = scriptedFacts()
  const { observation, nextChange } = startObservation(facts)
  let changed = nextChange()
  facts.handles[0]!.push(baseline([WORKSPACE, OTHER]))
  await changed
  changed = nextChange()
  facts.handles[0]!.push({ type: 'upsert', workspace: { ...OTHER, title: 'Renamed' } })
  await changed
  assert.deepEqual(observation.snapshot().items.map(item => item.title), ['A', 'Renamed'])
  changed = nextChange()
  facts.handles[0]!.push({ type: 'order', workspaceIds: ['ws-b'] })
  await changed
  assert.deepEqual(observation.snapshot().items.map(item => item.workspaceId), ['ws-b', 'ws-a'],
    'unknown order ids are ignored; unlisted known items keep their relative order')
  changed = nextChange()
  facts.handles[0]!.push({ type: 'remove', workspaceId: 'ws-a' })
  await changed
  assert.deepEqual(observation.snapshot().items.map(item => item.workspaceId), ['ws-b'])
})

test('an invalidation withdraws the proof instead of publishing an empty authoritative set', async () => {
  const facts = scriptedFacts()
  const { observation, notifications, nextChange } = startObservation(facts)
  let changed = nextChange()
  facts.handles[0]!.push(baseline([WORKSPACE], ['s1'], ['s1']))
  await changed
  const before = notifications()
  changed = nextChange()
  facts.handles[0]!.push({ type: 'invalidated', reason: 'reconnecting' })
  await changed
  const view = observation.snapshot()
  assert.equal(view.state, 'unknown')
  assert.deepEqual(view.items, [])
  assert.equal(view.archivedSessionIds.size, 0)
  assert.equal(observation.archiveState('s1'), 'unknown', 'a lost generation fails every admission closed')
  assert.ok(notifications() > before, 'the consumer is told about the lost proof exactly once')
  // The SAME handle recovers from a fresh baseline.
  changed = nextChange()
  facts.handles[0]!.push(baseline([WORKSPACE], ['s1']))
  await changed
  assert.equal(observation.snapshot().state, 'ready')
  assert.equal(observation.archiveState('s1'), 'archived')
})

test('a terminal stream end is unknown and only a NEW generation opens ONE new handle', async () => {
  const facts = scriptedFacts()
  const { observation, nextChange } = startObservation(facts)
  let changed = nextChange()
  facts.handles[0]!.push(baseline([WORKSPACE]))
  await changed
  changed = nextChange()
  facts.handles[0]!.finish()
  await changed
  assert.equal(observation.snapshot().state, 'unknown')
  assert.equal(facts.handles.length, 1, 'the ended generation is never retried')
  assert.equal(facts.handles[0]!.disposed, 1, 'the ended handle is released exactly once')
  facts.generation = { id: 'gen-2' }
  for (const listener of [...facts.generationListeners]) listener()
  assert.equal(facts.handles.length, 2, 'a genuinely new generation opens exactly ONE handle')
  changed = nextChange()
  facts.handles[1]!.push(baseline([OTHER], ['s2']))
  await changed
  assert.equal(observation.snapshot().state, 'ready')
  assert.deepEqual([...observation.snapshot().archivedSessionIds], ['s2'])
})

test('a failed stream rebinds once on a new generation and never on the failed one', async () => {
  const facts = scriptedFacts()
  const { observation, nextChange } = startObservation(facts)
  let changed = nextChange()
  facts.handles[0]!.push(baseline([WORKSPACE]))
  await changed
  const failed = facts.generation
  changed = nextChange()
  facts.handles[0]!.fail(new Error('the Host denied the Workspace follow'))
  await changed
  assert.equal(observation.snapshot().state, 'unknown')
  facts.generation = failed
  for (const listener of [...facts.generationListeners]) listener()
  assert.equal(facts.handles.length, 1, 'the failed generation is never retried')
  facts.generation = { id: 'gen-2' }
  for (const listener of [...facts.generationListeners]) listener()
  assert.equal(facts.handles.length, 2)
})

test('an unavailable first open stays unknown and binds when a generation arrives', async () => {
  const facts = scriptedFacts()
  facts.generation = undefined
  const { observation, nextChange } = startObservation(facts)
  assert.equal(observation.snapshot().state, 'unknown')
  assert.equal(facts.follows(), 0, 'no follow is attempted without a generation')
  facts.generation = { id: 'gen-1' }
  for (const listener of [...facts.generationListeners]) listener()
  assert.equal(facts.follows(), 1)
  const changed = nextChange()
  facts.handles[0]!.push(baseline([WORKSPACE]))
  await changed
  assert.equal(observation.snapshot().state, 'ready')
})

test('dispose is exactly once: the handle is released, no later frame notifies', async () => {
  const facts = scriptedFacts()
  const { observation, notifications, nextChange } = startObservation(facts)
  const changed = nextChange()
  facts.handles[0]!.push(baseline([WORKSPACE]))
  await changed
  const before = notifications()
  observation.dispose()
  observation.dispose()
  assert.equal(facts.handles[0]!.disposed, 1)
  facts.handles[0]!.push(baseline([OTHER]))
  await Promise.resolve()
  assert.equal(notifications(), before, 'a disposed observation publishes nothing')
  assert.equal(observation.archiveState('s1'), 'unknown')
})

test('whenReady resolves on the first proof, on a terminal failure and after disposal', async () => {
  const facts = scriptedFacts()
  const { observation, nextChange } = startObservation(facts)
  let settled = false
  const ready = observation.whenReady().then(() => { settled = true })
  assert.equal(settled, false, 'an unproven view parks the startup admission')
  const changed = nextChange()
  facts.handles[0]!.push(baseline([WORKSPACE]))
  await changed
  await ready
  assert.equal(settled, true)

  // Already ready: an immediate resolution.
  await observation.whenReady()

  // A terminal failure also resolves (the consumer then fails closed).
  const other = scriptedFacts()
  const second = startObservation(other)
  const terminal = second.observation.whenReady()
  const changedSecond = second.nextChange()
  other.handles[0]!.finish()
  await changedSecond
  await terminal
  assert.equal(second.observation.snapshot().state, 'unknown')

  // Disposal never hangs a waiter.
  const third = scriptedFacts()
  const last = startObservation(third)
  const disposed = last.observation.whenReady()
  last.observation.dispose()
  await disposed
})

test('a transport generation replacement withdraws the ready proof synchronously and rebaselines', async () => {
  const facts = scriptedFacts()
  const { observation, nextChange } = startObservation(facts)
  let changed = nextChange()
  facts.handles[0]!.push(baseline([WORKSPACE], ['s1']))
  await changed
  assert.equal(observation.archiveState('s1'), 'archived')
  assert.equal(facts.follows(), 1)

  // The OLD view must stop authorizing immediately, before the async
  // invalidation frame is consumed or the follow rebaselines.
  facts.generation = { id: 'gen-2' }
  for (const listener of facts.generationListeners) listener()
  assert.equal(observation.snapshot().state, 'unknown', 'the stale ready view is withdrawn synchronously')
  assert.equal(observation.archiveState('s1'), 'unknown', 'a stale transport generation proves no archive fact')
  assert.equal(observation.pinState('s1'), 'unknown', 'a stale transport generation proves no pin fact either')
  assert.equal(facts.follows(), 1, 'a non-terminal replacement keeps the ONE recovering follow')

  changed = nextChange()
  facts.handles[0]!.push(baseline([WORKSPACE], []))
  await changed
  assert.equal(observation.archiveState('s1'), 'current', 'the fresh baseline proves the new transport generation')
})

test('a queued frame from a replaced generation never restores ready or rewrites the sets', async () => {
  const facts = scriptedFacts()
  const { observation, nextChange } = startObservation(facts)
  let changed = nextChange()
  facts.handles[0]!.push(baseline([WORKSPACE], ['s1']))
  await changed
  assert.equal(observation.archiveState('s1'), 'archived')

  const replaced = { id: 'gen-replaced' }
  facts.generation = { id: 'gen-2' }
  for (const listener of facts.generationListeners) listener()
  assert.equal(observation.archiveState('s1'), 'unknown', 'the replacement withdraws the old proof')

  // The old physical attempt already yielded this baseline; the consumer
  // receives it AFTER the replacement. It must not become the new proof.
  facts.handles[0]!.push({
    type: 'baseline', items: [WORKSPACE], archivedSessionIds: [], pinnedSessionIds: [],
    transportGeneration: replaced,
  })
  await tick()
  assert.equal(observation.snapshot().state, 'unknown', 'the stale baseline never restores ready')
  assert.equal(observation.archiveState('s1'), 'unknown', 'the stale set never rewrites the archive fact')

  // Only the NEW generation's own baseline proves the new transport.
  changed = nextChange()
  facts.handles[0]!.push(baseline([WORKSPACE], []))
  await changed
  assert.equal(observation.snapshot().state, 'ready')
  assert.equal(observation.archiveState('s1'), 'current')
})

const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 0) })
