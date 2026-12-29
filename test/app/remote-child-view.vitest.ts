/** Remote child-view adapter lifecycle over controlled reference/reader/ingress
 * inputs. The mounted runner task-center suite owns actual Host/Client wire,
 * input, rendering and teardown evidence; this suite controls the otherwise
 * difficult read/commit and reference replacement interleavings.
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  createRemoteChildViewSource,
  type RemoteChildBinding,
  type RemoteChildViewSessions,
} from '../../src/app/remote/child-view.ts'
import type { RemoteLiveIngress, RemoteLiveIngressHydrate, RemoteLiveIngressSinks } from '../../src/app/remote/live-ingress.ts'
import type { ViewerChildLiveSinks, ViewerChildOpenTarget } from '../../src/app/surface/viewer-runtime.ts'
import type { AssistantLiveInput } from '../../src/runtime/assistant-stream-port.ts'
import type { PresentationDurableEvent, PresentationReadSnapshot } from '../../src/runtime/presentation-read-port.ts'
import type {
  RemoteSubagentViewAddress,
  TuiSessionReferenceSource,
} from '../../src/runtime/remote/session-reference.ts'

/** The event shape this suite casts at the composition seam. */
interface WireEvent {
  readonly tag: 'cast'
  readonly raw: unknown
}

interface RetainRecord {
  readonly address: RemoteSubagentViewAddress
  readonly source: TuiSessionReferenceSource
  readonly signal: AbortSignal | undefined
}

interface ChildSessionsFixture {
  readonly sessions: RemoteChildViewSessions
  readonly retains: RetainRecord[]
  readonly releases: string[]
  setBinding(id: string, binding: RemoteChildBinding | undefined): void
  /** Install the settlement of the NEXT retain's `ready` wait. */
  setReady(factory: (binding: RemoteChildBinding) => Promise<unknown>): void
}

/**
 * A borrow-only child-sessions double: the id is retained only while a
 * reference is held, `binding()` borrows without extending it, and a same-id
 * `setBinding` models a generation replacement the official Client performs.
 */
function childSessions(childId: string, binding: RemoteChildBinding): ChildSessionsFixture {
  const bindings = new Map<string, RemoteChildBinding>([[childId, binding]])
  const counts = new Map<string, number>([[childId, 1]])
  const retains: RetainRecord[] = []
  const releases: string[] = []
  let readyFactory: (held: RemoteChildBinding) => Promise<unknown> = async held => held
  const sessions: RemoteChildViewSessions = {
    binding: id => (counts.get(id) ?? 0) > 0 ? bindings.get(id) : undefined,
    retain: (target, options) => {
      const address = target as RemoteSubagentViewAddress
      const id = String(address.childSessionId)
      retains.push({ address, source: options.source, signal: options.signal })
      options.signal?.throwIfAborted()
      const held = bindings.get(id)
      if (held === undefined) throw new Error(`sessions.retain: unknown session ${id}`)
      counts.set(id, (counts.get(id) ?? 0) + 1)
      let live = true
      return {
        sessionId: id,
        get binding(): unknown {
          if (!live) throw new Error(`Session reference "${id}" is released`)
          return held
        },
        ready: readyFactory(held),
        release: (): void => {
          if (!live) return
          live = false
          releases.push(id)
          const next = (counts.get(id) ?? 1) - 1
          if (next <= 0) counts.delete(id)
          else counts.set(id, next)
        },
      }
    },
  }
  return {
    sessions,
    retains,
    releases,
    setReady(factory) { readyFactory = factory },
    setBinding(id, next) {
      if (next === undefined) {
        bindings.delete(id)
        counts.delete(id)
        return
      }
      bindings.set(id, next)
      if ((counts.get(id) ?? 0) === 0) counts.set(id, 1)
    },
  }
}

function childBinding(
  running: boolean,
  revision = 2,
): RemoteChildBinding & { setRevision(next: number): void } {
  let current = revision
  return {
    session: {
      getSnapshot: () => ({ running }),
      readAttachment: async () => ({ ok: true, value: { attachment: {}, data: new Uint8Array() } }),
    },
    // S3-R0: the child re-fold fence reads this official window revision.
    eventSource: { getSnapshot: () => ({ revision: current }) },
    setRevision: next => { current = next },
  }
}

interface IngressCapture {
  readonly sessionId: string
  readonly sinks: RemoteLiveIngressSinks
  readonly hydrate: RemoteLiveIngressHydrate | undefined
  disposeCount: number
  /** The proofs this handle was acknowledged with (S3-R0). */
  readonly acknowledged: Array<{ generation: unknown; binding: unknown; revision: number }>
}

function fakeIngress(options: {
  /** S3-R0: whether a read at this revision may replace the child fold. */
  readonly eligible?: (revision: number) => boolean
} = {}): { readonly ingress: RemoteLiveIngress; readonly captures: IngressCapture[] } {
  const captures: IngressCapture[] = []
  return {
    captures,
    ingress: {
      subscribe(sessionId, sinks, hydrate) {
        const capture: IngressCapture = { sessionId, sinks, hydrate, disposeCount: 0, acknowledged: [] }
        captures.push(capture)
        return {
          dispose: () => { capture.disposeCount += 1 },
          acknowledgeWindowRefold: proof => { capture.acknowledged.push(proof); return true },
          refoldEligible: revision => options.eligible?.(revision) ?? true,
        }
      },
    },
  }
}

function snapshotOf(
  revision: number,
  overrides: Partial<PresentationReadSnapshot> = {},
): PresentationReadSnapshot {
  return {
    sessionId: 'child-1',
    durableEvents: [],
    liveInputs: [],
    revision,
    coverage: 'bounded',
    hasMore: false,
    loadingOlder: false,
    openState: 'open',
    ...overrides,
  }
}

function openTarget(overrides: Partial<ViewerChildOpenTarget> = {}): ViewerChildOpenTarget {
  return {
    parentSessionId: 'parent-1',
    childSessionId: 'child-1',
    mode: 'continuable',
    activity: 'running',
    signal: new AbortController().signal,
    ...overrides,
  }
}

const asEvent = (event: unknown): WireEvent => ({ tag: 'cast', raw: event })

function buildSource(options: {
  sessions: RemoteChildViewSessions
  ingress: RemoteLiveIngress
  read?: (sessionId: string, signal?: AbortSignal) => Promise<PresentationReadSnapshot | undefined>
  loadOlder?: (sessionId: string, signal?: AbortSignal) => Promise<PresentationReadSnapshot | undefined>
  childCwd?: (childSessionId: string) => string
  generation?: { getSnapshot(): { id: number } | undefined; subscribe(listener: () => void): () => void }
}) {
  // The fixture models the PRODUCTION invariant the S3-R0 fence checks: the
  // official binding's window revision IS the revision the reader returns. A
  // test that wants a mismatch sets the binding revision explicitly afterwards.
  const syncBindingRevision = (id: string, revision: number): void => {
    const binding = options.sessions.binding(id) as unknown as { setRevision?(next: number): void } | undefined
    binding?.setRevision?.(revision)
  }
  return createRemoteChildViewSource<WireEvent>({
    sessions: options.sessions,
    reader: {
      read: async (id, signal) => {
        const snapshot = await (options.read ?? (async () => snapshotOf(0)))(id, signal)
        if (snapshot !== undefined) syncBindingRevision(id, snapshot.revision)
        return snapshot
      },
      loadOlder: async (id, signal) => {
        const snapshot = await (options.loadOlder ?? (async () => undefined))(id, signal)
        if (snapshot !== undefined) syncBindingRevision(id, snapshot.revision)
        return snapshot
      },
    },
    liveIngress: options.ingress,
    // The official generation source answers a STABLE snapshot object (the
    // S3-R0 fence compares identity, never a freshly-built value).
    generation: options.generation ?? (() => {
      const stable = { id: 1 }
      return { getSnapshot: () => stable, subscribe: () => () => {} }
    })(),
    childCwd: options.childCwd ?? (() => ''),
    asEvent,
  })
}

test('open acquires the EXACT durable address with tuiChildView and awaits ready before reading', async () => {
  const binding = childBinding(true)
  const fixture = childSessions('child-1', binding)
  let settleReady!: (value: unknown) => void
  fixture.setReady(() => new Promise(resolve => { settleReady = resolve }))
  const reads: string[] = []
  const { ingress } = fakeIngress()
  const durable = [
    { type: 'turn/start', seq: 1, time: 10 },
    { type: 'turn/end', seq: 2, time: 20 },
  ] satisfies PresentationDurableEvent[]
  const liveInputs: AssistantLiveInput[] = [
    { kind: 'start', sessionId: 'child-1', attemptId: 'attempt-a', turn: 0, step: 0 },
  ]
  const source = buildSource({
    sessions: fixture.sessions,
    ingress,
    childCwd: id => id === 'child-1' ? '/child/work' : '/wrong/work',
    read: async (id) => { reads.push(id); return snapshotOf(3, { durableEvents: durable, liveInputs }) },
  })
  const target = openTarget()

  const opened = source.open(target)
  // The retain is synchronous; `ready` is still pending.
  assert.deepEqual(
    fixture.retains.map(record => ({ address: record.address, source: record.source })),
    [{
      address: { parentSessionId: 'parent-1', childSessionId: 'child-1', mode: 'continuable' },
      source: 'tuiChildView',
    }],
    'the reference is acquired from the exact parent+child+catalog-mode address',
  )
  assert.equal(fixture.retains[0]?.signal, target.signal, 'the open cancellation signal reaches the retain')
  assert.deepEqual(reads, [], 'hydration must not start before the initial Client open settles')

  let settled = false
  void opened.then(() => { settled = true })
  await Promise.resolve()
  assert.equal(settled, false, 'open awaits `ready` before it resolves')

  settleReady(binding)
  const view = await opened
  assert.ok(view !== undefined)
  assert.deepEqual(reads, ['child-1'], 'hydration runs only after the awaited open')
  assert.equal(view.childSessionId, 'child-1')
  assert.equal(view.parentSessionId, 'parent-1')
  assert.deepEqual(view.snapshot, {
    durableEvents: durable, liveInputs, activity: 'running', cwd: '/child/work', revision: 3,
  }, 'cold hydration carries the child-owned committed and transient facts')
  view.release()
})

test('a rejected ready releases the reference and rethrows (a real open failure is never swallowed)', async () => {
  const fixture = childSessions('child-1', childBinding(true))
  fixture.setReady(() => Promise.reject(new Error('the child open failed')))
  const { ingress } = fakeIngress()
  const source = buildSource({ sessions: fixture.sessions, ingress })

  await assert.rejects(source.open(openTarget()), /the child open failed/)
  assert.deepEqual(fixture.releases, ['child-1'], 'the failed acquisition releases its reference exactly once')
})

test('the official openState:error releases the reference and surfaces the REAL error, never an empty child', async () => {
  const officialFailure = new Error('the Host history stream failed')
  // The official `Session.doOpen` records a real RemoteFailure as
  // `openState: 'error'` + `openError` and RESOLVES the promise, so `ready`
  // never rejects and the reader still returns a window.
  const errored: RemoteChildBinding = {
    session: {
      getSnapshot: () => ({ running: false, openState: 'error', openError: officialFailure }),
      readAttachment: async () => ({ ok: true, value: { attachment: {}, data: new Uint8Array() } }),
    },
  }
  const fixture = childSessions('child-1', errored)
  const { ingress } = fakeIngress()
  const source = buildSource({
    sessions: fixture.sessions,
    ingress,
    read: async () => snapshotOf(1, { openState: 'error' }),
  })

  await assert.rejects(source.open(openTarget()), error => error === officialFailure,
    'the official recorded failure is preserved, not replaced by a generic one')
  assert.deepEqual(fixture.releases, ['child-1'], 'a failed open releases its reference exactly once')
})

test('an errored window is never re-folded by rehydrate', async () => {
  let openState: 'open' | 'error' = 'open'
  const mutable: RemoteChildBinding = {
    session: {
      getSnapshot: () => ({
        running: false,
        openState,
        ...(openState === 'error' ? { openError: new Error('the child history stream failed') } : {}),
      }),
      readAttachment: async () => ({ ok: true, value: { attachment: {}, data: new Uint8Array() } }),
    },
    eventSource: { getSnapshot: () => ({ revision: 1 }) },
  }
  const fixture = childSessions('child-1', mutable)
  const { ingress } = fakeIngress()
  const source = buildSource({ sessions: fixture.sessions, ingress, read: async () => snapshotOf(1) })
  const view = await source.open(openTarget())
  assert.ok(view !== undefined)
  assert.notEqual(await view.rehydrate(), undefined, 'an OPEN window re-folds normally')
  openState = 'error'
  assert.equal(await view.rehydrate(), undefined,
    'an errored window must never be re-folded as a legitimate (empty) child')
  view.release()
})

test('a child fold commits only while revision, transport and ingress provenance remain current', async () => {
  // The child re-fold must not be able to write a fold the ingress would then
  // refuse to acknowledge: the identity/revision/eligibility checks and the
  // WRITE are one synchronous step.
  const generation = (() => {
    let current: { id: number } | undefined = { id: 1 }
    return {
      source: { getSnapshot: () => current, subscribe: () => () => {} },
      replace: (id: number) => { current = { id } },
    }
  })()
  const binding = childBinding(true)
  const fixture = childSessions('child-1', binding)
  let revision = 3
  let eligible = true
  const { ingress, captures } = fakeIngress({ eligible: revision => eligible && revision >= 3 })
  const source = buildSource({
    sessions: fixture.sessions,
    ingress,
    generation: generation.source,
    read: async () => snapshotOf(revision),
  })
  const view = await source.open(openTarget())
  assert.ok(view !== undefined)
  const handle = view.subscribe({
    onDurableEvent: () => {},
    onLiveInput: () => {},
    onWindowRefoldRequired: () => {},
    onSessionSnapshotChanged: () => {},
    onProjectionsChanged: () => {},
  })
  assert.ok(handle !== undefined)
  const rehydrated = await view.rehydrate()
  assert.ok(rehydrated?.commit !== undefined, 'the Remote snapshot carries the commit closure')
  const writes: number[] = []
  assert.equal(rehydrated!.commit!(() => { writes.push(3) }), true,
    'a current read commits the fold')
  assert.deepEqual(writes, [3])
  assert.deepEqual(captures[0]?.acknowledged, [{ generation: generation.source.getSnapshot(), binding: fixture.sessions.binding('child-1'), revision: 3 }],
    'the fold write and the acknowledgement are one step')

  const movedWindow = await view.rehydrate()
  assert.ok(movedWindow?.commit !== undefined)
  binding.setRevision(4)
  revision = 4
  assert.equal(movedWindow.commit(() => { writes.push(4) }), false,
    'a newer window revision after the read refuses the write')
  assert.deepEqual(writes, [3])
  assert.equal(captures[0]?.acknowledged.length, 1)

  const ineligible = await view.rehydrate()
  assert.ok(ineligible?.commit !== undefined)
  eligible = false
  assert.equal(ineligible.commit(() => { writes.push(5) }), false,
    'a retained window that ingress marks ineligible cannot replace the fold')
  assert.deepEqual(writes, [3])
  assert.equal(captures[0]?.acknowledged.length, 1)
  eligible = true

  // The transport rolls over after the read: nothing may be written or acked.
  const stale = await view.rehydrate()
  assert.ok(stale?.commit !== undefined)
  generation.replace(2)
  const before = writes.length
  assert.equal(stale!.commit!(() => { writes.push(4) }), false,
    'a rollover between the read and the write refuses the commit')
  assert.equal(writes.length, before, 'a refused commit writes NOTHING')
  assert.equal(captures[0]?.acknowledged.length, 1, 'a refused commit acknowledges nothing')
  view.release()
})

test('child ingress forwards live inputs and releases its subscription and reference once', async () => {
  const fixture = childSessions('child-1', childBinding(true))
  const { ingress, captures } = fakeIngress()
  const source = buildSource({
    sessions: fixture.sessions,
    ingress,
    read: async () => snapshotOf(7, { liveInputs: [{ kind: 'start', sessionId: 'child-1', attemptId: 'a', turn: 0, step: 0 }] }),
  })
  const view = await source.open(openTarget())
  assert.ok(view !== undefined)

  const live: AssistantLiveInput[] = []
  const projections: Array<readonly string[]> = []
  const sinks: ViewerChildLiveSinks<WireEvent> = {
    onDurableEvent: () => {},
    onLiveInput: input => { live.push(input) },
    onWindowRefoldRequired: () => {},
    onSessionSnapshotChanged: () => {},
    onProjectionsChanged: keys => { projections.push(keys) },
  }
  const handle = view.subscribe(sinks)
  assert.ok(handle !== undefined)
  assert.equal(captures.length, 1)
  const capture = captures[0]!
  assert.equal(capture.sessionId, 'child-1')
  assert.equal(capture.hydrate?.revision, 7, 'the hydrated reader revision fences the subscribe gap')

  const input: AssistantLiveInput = { kind: 'start', sessionId: 'child-1', attemptId: 'a', turn: 0, step: 0 }
  capture.sinks.onLiveInput(input)
  assert.equal(live.length, 1)
  assert.equal(live[0], input, 'the live input is forwarded by identity')
  capture.sinks.onProjectionsChanged('child-1', ['tokenUsage', 'inbox'])
  assert.deepEqual(projections, [['tokenUsage', 'inbox']], 'the projection key batch is forwarded by identity')

  view.release()
  view.release()
  assert.equal(capture.disposeCount, 1, 'the ingress is disposed once')
  assert.deepEqual(fixture.releases, ['child-1'], 'the retained reference is released once')
  assert.equal(view.subscribe(sinks), undefined, 'a released view never installs another subscription')
})

test('a same-id binding rollover while the open awaits ready commits nothing and releases the reference', async () => {
  const fixture = childSessions('child-1', childBinding(true))
  let settleReady!: (value: unknown) => void
  fixture.setReady(() => new Promise(resolve => { settleReady = resolve }))
  const reads: string[] = []
  const { ingress } = fakeIngress()
  const source = buildSource({
    sessions: fixture.sessions,
    ingress,
    read: async (id) => { reads.push(id); return snapshotOf(1) },
  })

  const opened = source.open(openTarget())
  // The retain owns generation A; a same-id replacement lands before the read.
  fixture.setBinding('child-1', childBinding(false))
  settleReady(childBinding(true))

  assert.equal(await opened, undefined, 'a rolled-over generation must never hydrate the new binding')
  assert.deepEqual(reads, [], 'the rolled-over open never reaches the reader')
  assert.deepEqual(fixture.releases, ['child-1'], 'the superseded generation is released')
})

test('a rollover during the in-flight read releases the reference and surfaces the unreadable window', async () => {
  const fixture = childSessions('child-1', childBinding(true))
  let releaseRead!: () => void
  const gate = new Promise<void>(resolve => { releaseRead = resolve })
  let readStarted = false
  const { ingress } = fakeIngress()
  const source = buildSource({
    sessions: fixture.sessions,
    ingress,
    read: async () => { readStarted = true; await gate; return snapshotOf(1) },
  })

  const opened = source.open(openTarget())
  await Promise.resolve()
  assert.equal(readStarted, true, 'the read is in flight before the rollover')
  fixture.setBinding('child-1', childBinding(false))
  releaseRead()

  // A stale read is not a silently empty child: the settled generation is
  // refused and the viewer owner surfaces the unreadable window.
  await assert.rejects(opened, /the child session child-1 has no readable window/)
  assert.deepEqual(fixture.releases, ['child-1'], 'the superseded generation is released')
})

test('child reads and paging stay bound to the live exact owner and retire on replacement', async () => {
  const fixture = childSessions('child-1', childBinding(true))
  const reads: string[] = []
  const pages: string[] = []
  let generation: { id: number } | undefined = { id: 1 }
  const { ingress } = fakeIngress()
  const source = buildSource({
    sessions: fixture.sessions,
    ingress,
    read: async (id) => { reads.push(id); return snapshotOf(reads.length) },
    loadOlder: async id => { pages.push(id); return snapshotOf(2) },
    generation: { getSnapshot: () => generation, subscribe: () => () => {} },
  })
  const view = await source.open(openTarget())
  assert.ok(view !== undefined)
  assert.equal(reads.length, 1)

  const refreshed = await view.rehydrate()
  assert.equal(refreshed?.revision, 2, 'a live exact generation rehydrates normally')
  assert.equal(reads.length, 2)

  await view.loadOlder()
  assert.deepEqual(pages, ['child-1'], 'paging targets this child rather than the parent')
  generation = undefined
  await view.loadOlder()
  assert.deepEqual(pages, ['child-1'], 'no paging dispatch without a transport generation')
  generation = { id: 2 }
  fixture.setBinding('child-1', childBinding(false))
  await view.loadOlder()
  assert.deepEqual(pages, ['child-1'], 'replacement binding cannot inherit paging authority')
  assert.equal(await view.rehydrate(), undefined, 'a same-id rollover reads stale')
  assert.equal(reads.length, 2, 'the rolled-over generation is refused before any reader call')

  view.release()
  assert.equal(await view.rehydrate(), undefined, 'a released view never rehydrates')
  assert.equal(reads.length, 2)
  await view.loadOlder()
  assert.deepEqual(pages, ['child-1'], 'released view never pages')
})

test('a missing readable window releases the reference and throws instead of fabricating an empty child', async () => {
  const fixture = childSessions('child-1', childBinding(true))
  const { ingress } = fakeIngress()
  const source = buildSource({
    sessions: fixture.sessions,
    ingress,
    read: async () => undefined,
  })

  await assert.rejects(source.open(openTarget()), /the child session child-1 has no readable window/)
  assert.deepEqual(fixture.releases, ['child-1'])
})
