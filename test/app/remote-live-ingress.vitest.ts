/**
 * M3-4 PR2 / S3-R0 live-ingress contract tests (L3): the change partition, the
 * staleness fences, the hydrate→subscribe gap recovery, and the S3-R0
 * **delivery-sequence contract** — an incremental change is only a valid fold
 * input while it is CONTIGUOUS with what the fold holds; every generation
 * rollover, revision discontinuity, window replace/prepend, missing change or
 * hydrate gap enters `recovering`, suppresses partial delivery, and asks the
 * fold owner to reconcile the current official window before it acknowledges
 * the committed revision.
 *
 * These lock the ingress module's own semantics; the L5/L6 suites prove the
 * same wiring over the real wire (official Host → Client binding → ingress →
 * main/child fold → viewport).
 *
 * @module @xmoon76/dsh-pi-tui/remote-live-ingress.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createRemoteLiveIngress, type RemoteLiveIngressBinding, type RemoteLiveIngressSinks, type RemoteLiveIngressSessions } from '../../src/app/remote/live-ingress.ts'

interface WindowState {
  entries: Array<{ type: 'event'; event: unknown } | { type: 'transient'; event: unknown }>
  revision: number
  hasMore: boolean
  change?: { kind: string; entries?: unknown[]; attemptId?: string; entry?: { type: 'event'; event: unknown } }
}

function sourceWith(initial: WindowState): {
  sessions: RemoteLiveIngressSessions
  binding: RemoteLiveIngressBinding
  publish(next: WindowState): void
  publishSnapshot(): void
  publishProjection(key: string): void
  projectionKeyCount(): number
  replaceBinding(withBinding: RemoteLiveIngressBinding | undefined): void
  getBinding(): RemoteLiveIngressBinding | undefined
  setOpenState(state: 'cold' | 'loading' | 'open' | 'error'): void
} {
  let window = initial
  let openState: 'cold' | 'loading' | 'open' | 'error' = 'open'
  let current: RemoteLiveIngressBinding | undefined = {
    session: {
      getSnapshot: () => ({ openState }),
      subscribe: (listener: () => void) => {
        snapshotListeners.add(listener)
        return () => { snapshotListeners.delete(listener) }
      },
      projections: {
        faceOf: (key: string) => ({
          subscribe: (listener: () => void) => {
            projectionListeners.get(key)?.add(listener) ?? projectionListeners.set(key, new Set([listener]))
            return () => { projectionListeners.get(key)?.delete(listener) }
          },
        }),
      },
    },
    eventSource: {
      getSnapshot: () => window as never,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
  }
  const listeners = new Set<() => void>()
  const snapshotListeners = new Set<() => void>()
  const projectionListeners = new Map<string, Set<() => void>>()
  return {
    sessions: { binding: () => current },
    binding: current,
    publish(next) {
      window = next
      for (const listener of listeners) listener()
    },
    publishSnapshot() {
      for (const listener of snapshotListeners) listener()
    },
    publishProjection(key) {
      for (const listener of projectionListeners.get(key) ?? []) listener()
    },
    projectionKeyCount: () => projectionListeners.size,
    replaceBinding(withBinding) { current = withBinding },
    getBinding: () => current,
    setOpenState(state) {
      openState = state
      for (const listener of snapshotListeners) listener()
    },
  }
}

interface SinkLog {
  durable: Array<{ type: string }>
  live: Array<{ kind: string }>
  /** The unified recovery wakeups (`onWindowRefoldRequired`) with their reason. */
  refolds: string[]
  refoldReasons?: Array<string | undefined>
  snapshots?: string[]
  /** Each coalesced projection notification: the session id plus the REAL
   *  projection keys that fired in that microtask batch. */
  projections?: Array<{ id: string; keys: readonly string[] }>
}

function transientEntry(attemptId: string, turn: number, step: number, index: number, text: string) {
  return {
    type: 'transient' as const,
    event: {
      type: 'assistant/live-chunk' as const,
      seq: 0,
      time: 1,
      data: { attemptId, turn, step, chunk: { type: 'text-delta', index, text } },
    },
  }
}

function appendChange(entries: unknown[]) {
  return { kind: 'append', entries } as never
}

function durableEntry(type: string, seq: number) {
  return { type: 'event', event: { type, seq, time: 1, data: {} } }
}

function sinksOf(log: SinkLog): RemoteLiveIngressSinks {
  return {
    onDurableEvent: (_id, event) => { log.durable.push({ type: (event as { type: string }).type }) },
    onLiveInput: input => { log.live.push(input as { kind: string }) },
    onWindowRefoldRequired: (id, reason) => {
      log.refolds.push(id)
      log.refoldReasons?.push(reason)
    },
    onSessionSnapshotChanged: id => { log.snapshots?.push(id) },
    onProjectionsChanged: (id, changedKeys) => { log.projections?.push({ id, keys: changedKeys }) },
  }
}

function generationSource() {
  let gen: { id: number } | undefined = { id: 1 }
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => gen,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    replace: (id = 2) => {
      gen = { id }
      for (const listener of [...listeners]) listener()
    },
    drop: () => {
      gen = undefined
      for (const listener of [...listeners]) listener()
    },
  }
}

/** The recovery wakeup is deferred by exactly one microtask (reentrancy rule),
 *  so every recovery assertion flushes it first. */
async function flushWakeup(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

/** The exact ACK proof shape (see `PresentationWindowRefoldProof`). */
function proofOf(
  source: ReturnType<typeof sourceWith>,
  generation: ReturnType<typeof generationSource>,
  revision: number,
): { generation: unknown; binding: unknown; revision: number } {
  return { generation: generation.getSnapshot(), binding: source.getBinding(), revision }
}

test('append change routes durable events and synthesizes one start per attempt tuple', () => {
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  const source = sourceWith({ entries: [], revision: 1, hasMore: false })
  const ingress = createRemoteLiveIngress(source.sessions, generationSource())
  const handle = ingress.subscribe('s', sinksOf(log))
  assert.ok(handle !== undefined)
  source.publish({
    entries: [],
    revision: 2,
    hasMore: false,
    change: {
      kind: 'append',
      entries: [
        { type: 'transient', event: { type: 'assistant/live-chunk', time: 1, data: { attemptId: 'a1', turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'x' } } } },
        { type: 'transient', event: { type: 'assistant/live-chunk', time: 2, data: { attemptId: 'a1', turn: 1, step: 1, chunk: { type: 'text-delta', index: 1, text: 'y' } } } },
        { type: 'event', event: { type: 'user/message', seq: 5, time: 3, data: {} } },
      ],
    },
  })
  assert.deepEqual(log.live.map(input => (input as { kind: string }).kind), ['start', 'chunk', 'chunk'],
    'one synthetic start per attempt tuple, then chunks')
  assert.deepEqual(log.durable.map(event => (event as { type: string }).type), ['user/message'])
  assert.deepEqual(log.refolds, [])
  handle.dispose()
})

test('a same-generation revision discontinuity requires the full-window reconcile', async () => {
  // A skipped revision means the intervening deltas are unobservable: the
  // window is authoritative, the latest change is not.
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  const source = sourceWith({ entries: [], revision: 2, hasMore: false })
  const ingress = createRemoteLiveIngress(source.sessions, generationSource())
  const handle = ingress.subscribe('s', sinksOf(log))
  assert.ok(handle !== undefined)
  source.publish({ entries: [], revision: 5, hasMore: false, change: appendChange([durableEntry('user/message', 9)]) })
  assert.deepEqual(log.durable, [], 'the partial delta of a jumped revision is not a fold input')
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s'], 'a revision jump (2 -> 5) is a gap, not an increment')
  handle.dispose()
})

test('continuous same-generation appends stay incremental and ignore duplicate revisions', async () => {
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  const source = sourceWith({ entries: [], revision: 1, hasMore: false })
  const ingress = createRemoteLiveIngress(source.sessions, generationSource())
  const handle = ingress.subscribe('s', sinksOf(log))
  assert.ok(handle !== undefined)
  for (const revision of [2, 2, 3, 4]) {
    source.publish({ entries: [], revision, hasMore: false, change: appendChange([durableEntry('user/message', revision)]) })
  }
  await flushWakeup()
  assert.deepEqual(log.refolds, [], 'a contiguous append sequence is the normal incremental path')
  assert.deepEqual(log.durable.map(event => (event as { type: string }).type),
    ['user/message', 'user/message', 'user/message'])
  handle.dispose()
})

test('the acknowledge resumes incremental delivery, and a stale revision never does', async () => {
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  const source = sourceWith({ entries: [], revision: 1, hasMore: false })
  const generation = generationSource()
  const ingress = createRemoteLiveIngress(source.sessions, generation)
  const handle = ingress.subscribe('s', sinksOf(log))
  assert.ok(handle !== undefined)
  generation.replace()
  source.publish({ entries: [], revision: 2, hasMore: false, change: appendChange([durableEntry('user/message', 6)]) })
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s'])
  // While recovering, further increments are suppressed even when contiguous.
  source.publish({ entries: [], revision: 3, hasMore: false, change: appendChange([durableEntry('user/message', 7)]) })
  assert.deepEqual(log.durable, [], 'recovering suppresses every partial increment')
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s', 's'], 'a newer revision re-arms the wakeup (no lost wakeup)')
  // A stale proof (revision already superseded) must not resume delivery.
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 2)), false,
    'a superseded revision cannot acknowledge the recovery')
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 3)), true,
    'the committed revision acknowledges and resumes')
  source.publish({ entries: [], revision: 4, hasMore: false, change: appendChange([durableEntry('user/message', 8)]) })
  assert.deepEqual(log.durable.map(event => (event as { type: string }).type), ['user/message'],
    'delivery resumes from the acknowledged revision')
  handle.dispose()
})

test('the acknowledge validates the EXACT binding and Connection generation identity', async () => {
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  const source = sourceWith({ entries: [], revision: 1, hasMore: false })
  const generation = generationSource()
  const ingress = createRemoteLiveIngress(source.sessions, generation)
  const handle = ingress.subscribe('s', sinksOf(log))
  assert.ok(handle !== undefined)
  source.publish({ entries: [], revision: 5, hasMore: false, change: appendChange([durableEntry('user/message', 5)]) })
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s'])
  assert.equal(handle.acknowledgeWindowRefold({ generation: generation.getSnapshot(), binding: {}, revision: 5 }), false,
    'a different binding object can never acknowledge this handle')
  assert.equal(handle.acknowledgeWindowRefold({ generation: { id: 99 }, binding: source.getBinding(), revision: 5 }), false,
    'a different Connection generation object can never acknowledge this handle')
  // A closed/loading Session cannot acknowledge either.
  source.setOpenState('loading')
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 5)), false,
    'a Session that is not open cannot acknowledge the recovery')
  source.setOpenState('open')
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 5)), true)
  handle.dispose()
})

test('a disposed handle acknowledges nothing and publishes nothing', async () => {
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  const source = sourceWith({ entries: [], revision: 1, hasMore: false })
  const generation = generationSource()
  const ingress = createRemoteLiveIngress(source.sessions, generation)
  const handle = ingress.subscribe('s', sinksOf(log))
  assert.ok(handle !== undefined)
  source.publish({ entries: [], revision: 4, hasMore: false, change: appendChange([durableEntry('user/message', 4)]) })
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s'])
  handle.dispose()
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 4)), false,
    'a disposed handle cannot acknowledge')
  generation.replace(3)
  source.publish({ entries: [], revision: 5, hasMore: false, change: appendChange([durableEntry('user/message', 5)]) })
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s'], 'a disposed handle never wakes the owner again')
  assert.deepEqual(log.durable, [], 'a disposed handle never delivers')
})

test('the hydrate→subscribe GAP is recovered through onWindowRefoldRequired, never lost', async () => {
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  // The subscription-time revision (3) is HIGHER than the caller's hydrate
  // snapshot revision (1): an event landed in between and will never arrive
  // as an incremental change.
  const source = sourceWith({ entries: [], revision: 3, hasMore: false, change: { kind: 'append', entries: [] } })
  const generation = generationSource()
  const ingress = createRemoteLiveIngress(source.sessions, generation)
  const handle = ingress.subscribe('s', sinksOf(log), { revision: 1, transportToken: proofOf(source, generation, 1) })
  assert.ok(handle !== undefined)
  // The wakeup is deferred by exactly one microtask: the caller's
  // `handle = subscribe(...)` assignment must complete before the owner may
  // start an async re-fold (reentrancy), so it is not observable synchronously.
  assert.deepEqual(log.refolds, [], 'the wakeup never precedes the handle assignment')
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s'],
    'the gap is surfaced as the authoritative window-recovery requirement')
  source.setOpenState('loading')
  source.setOpenState('open')
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s', 's'], 'the same revision re-arms on the official open transition')
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 3)), true)
  handle.dispose()
})

test('no gap: the same transport identity and revision start incrementally (the normal path)', async () => {
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  const source = sourceWith({ entries: [], revision: 5, hasMore: false })
  const generation = generationSource()
  const ingress = createRemoteLiveIngress(source.sessions, generation)
  const handle = ingress.subscribe('s', sinksOf(log), {
    revision: 5,
    transportToken: { generation: generation.getSnapshot(), binding: source.getBinding() },
  })
  await flushWakeup()
  assert.deepEqual(log.refolds, [], 'a matching identity + revision ⇒ no recovery')
  source.publish({ entries: [], revision: 6, hasMore: false, change: appendChange([durableEntry('user/message', 6)]) })
  assert.deepEqual(log.durable.map(event => (event as { type: string }).type), ['user/message'],
    'the normal path stays incremental')
  handle.dispose()
})

test('a replace change requires the window reconcile and re-seeds the tuple memory on acknowledge', async () => {
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  const source = sourceWith({ entries: [transientEntry('a1', 1, 1, 0, 'old')], revision: 1, hasMore: false })
  const generation = generationSource()
  const ingress = createRemoteLiveIngress(source.sessions, generation)
  const handle = ingress.subscribe('s', sinksOf(log))
  assert.ok(handle !== undefined)
  // The authoritative replacement window carries a DIFFERENT attempt (b2)
  // whose baseline the owner's re-fold will synthesize: the tuple memory must
  // re-seed from the NEW window so b2's next chunk is a bare chunk too.
  source.publish({
    entries: [transientEntry('b2', 2, 1, 0, 'replacement')],
    revision: 2,
    hasMore: false,
    change: { kind: 'replace', entries: [] } as never,
  })
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s'], 'the replace requires the authoritative window reconcile')
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 2)), true)
  source.publish({
    entries: [transientEntry('b2', 2, 1, 0, 'replacement'), transientEntry('b2', 2, 1, 1, 'next')],
    revision: 3,
    hasMore: false,
    change: appendChange([transientEntry('b2', 2, 1, 1, 'next')]),
  })
  assert.deepEqual(log.live.map(input => (input as { kind: string }).kind), ['chunk'],
    'the acknowledge re-seeded the tuple memory from the replacement window (no duplicate start for b2)')
  handle.dispose()
})

test('a missing transport yields a PENDING handle that attaches on the official generation', async () => {
  // A disconnect between the caller's hydrate and its subscription must leave an
  // explicit pending state that the OFFICIAL generation channel later completes —
  // never a missing ingress that no reconnect can wake (plan §2.2/§2.5).
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  const source = sourceWith({ entries: [], revision: 4, hasMore: false })
  const generation = generationSource()
  generation.drop()
  const ingress = createRemoteLiveIngress(source.sessions, generation)
  const handle = ingress.subscribe('s', sinksOf(log), { revision: 4 })
  assert.ok(handle !== undefined, 'the handle exists even while the transport is unavailable')
  source.publish({ entries: [], revision: 5, hasMore: false, change: appendChange([durableEntry('user/message', 5)]) })
  await flushWakeup()
  assert.deepEqual(log.durable, [], 'a pending handle delivers nothing')
  assert.deepEqual(log.refolds, [], 'a pending handle asks for nothing yet')
  // The official generation returns (a reconnect): the handle attaches and the
  // hydrate baseline it was given is NOT this transport identity, so the owner
  // must reconcile the window before incremental delivery is trusted.
  generation.replace(7)
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s'], 'the late attach reconciles the hydrated window')
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 5)), false,
    'the RETAINED window of the previous transport cannot be acknowledged (the republish must come first)')
  // The new generation republishes its opening page: a `replace` at a new revision.
  source.publish({ entries: [], revision: 6, hasMore: false, change: { kind: 'replace', entries: [] } as never })
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s', 's'], 'the republish re-arms the reconcile')
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 6)), true,
    'the republished window acknowledges and resumes delivery')
  source.publish({ entries: [], revision: 7, hasMore: false, change: appendChange([durableEntry('user/message', 7)]) })
  assert.deepEqual(log.durable.map(event => (event as { type: string }).type), ['user/message'],
    'delivery resumes after the republished baseline')
  handle.dispose()
})

test('a hydrate committed under another transport identity cannot start incrementally', async () => {
  // A rollover between the caller's read and this subscription: the hydrate
  // window belongs to the dead generation even when the revision is unchanged.
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  const source = sourceWith({ entries: [], revision: 4, hasMore: false })
  const generation = generationSource()
  const deadGeneration = generation.getSnapshot()
  const binding = source.getBinding()!
  generation.replace(9)
  const ingress = createRemoteLiveIngress(source.sessions, generation)
  const handle = ingress.subscribe('s', sinksOf(log), {
    revision: 4,
    transportToken: { generation: deadGeneration, binding },
  })
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s'],
    'the same revision under a NEW generation still requires the authoritative reconcile')
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 4)), false,
    'the dead generation retained window is not the new baseline')
  source.publish({ entries: [], revision: 5, hasMore: false, change: { kind: 'replace', entries: [] } as never })
  await flushWakeup()
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 5)), true,
    'the republished window acknowledges')
  handle.dispose()
})

test('a rollover during an in-flight re-fold re-arms the wakeup (no lost wakeup)', async () => {
  // The first reconcile is requested at revision 5; while the owner is still
  // awaiting its read the Connection rolls over WITHOUT any revision/open
  // change. The in-flight read is already doomed by the transport fence, so the
  // notification watermark MUST include the generation identity — otherwise the
  // handle stays recovering with no future wakeup.
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  const source = sourceWith({ entries: [], revision: 4, hasMore: false })
  const generation = generationSource()
  const ingress = createRemoteLiveIngress(source.sessions, generation)
  const handle = ingress.subscribe('s', sinksOf(log), { revision: 4 })
  source.publish({ entries: [], revision: 5, hasMore: false, change: appendChange([durableEntry('user/message', 5)]) })
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s'], 'the initial hydrate gap asks for the first reconcile')
  // The owner is "inside" its read here: the generation rolls over, revision and
  // open state stay identical.
  generation.replace(11)
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s', 's'],
    'the rollover re-arms the wakeup even at the same revision (the old read is superseded)')
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 5)), false,
    'the retained window still belongs to the DEAD generation: no acknowledge before the republish')
  // The new generation publishes its opening page (upstream keeps the old
  // window until then, then replaces it at a NEW revision).
  source.publish({ entries: [], revision: 6, hasMore: false, change: { kind: 'replace', entries: [] } as never })
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s', 's', 's'], 'the republish wakes the owner again')
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 6)), true,
    'only the republished window acknowledges')
  source.publish({ entries: [], revision: 7, hasMore: false, change: appendChange([durableEntry('user/message', 7)]) })
  assert.deepEqual(log.durable.map(event => (event as { type: string }).type), ['user/message'],
    'delivery resumes on the republished baseline')
  handle.dispose()
})

test('a COLD attach after a rollover verifies the first publication', async () => {
  // Upstream keeps a Session resident and the journal stream retains its
  // published window across a restart, so an owner/surface rebuild can cold-read
  // the SAME binding at the OLD revision while the generation is already the new
  // one. No handle observed the rollover for that binding, so the cold handle
  // must not trust its attached revision as an incremental baseline: the first
  // later publication reconciles the window instead.
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  const source = sourceWith({ entries: [], revision: 9, hasMore: false })
  const generation = generationSource()
  const ingress = createRemoteLiveIngress(source.sessions, generation)
  // A rollover is observed by the process BEFORE the cold attach.
  generation.replace(4)
  const handle = ingress.subscribe('s', sinksOf(log), {
    revision: 9,
    transportToken: { generation: generation.getSnapshot(), binding: source.getBinding() },
  })
  await flushWakeup()
  assert.deepEqual(log.refolds, [], 'the hydrated window is not re-folded immediately')
  source.publish({ entries: [], revision: 10, hasMore: false, change: appendChange([durableEntry('user/message', 10)]) })
  await flushWakeup()
  assert.deepEqual(log.durable, [], 'the first publication is not trusted as a continuous delta')
  assert.deepEqual(log.refolds, ['s'], 'it reconciles the window instead')
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 10)), true,
    'the acknowledged revision resumes incremental delivery')
  source.publish({ entries: [], revision: 11, hasMore: false, change: appendChange([durableEntry('user/message', 11)]) })
  assert.deepEqual(log.durable.map(event => (event as { type: string }).type), ['user/message'],
    'delivery resumes after the verification')
  handle.dispose()
})

test('a prepend before the opening page still cannot shortcut the reconcile', async () => {
  // A `prepend` (older history joining the front) can arrive while the retained
  // window is still the previous generation's. Verify-first already holds the
  // handle in recovering, so the prepend reconciles the window instead of being
  // acknowledged as the new baseline; the opening-page `replace` then reconciles
  // again with the new generation's content.
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  const source = sourceWith({ entries: [], revision: 9, hasMore: true })
  const generation = generationSource()
  const ingress = createRemoteLiveIngress(source.sessions, generation)
  generation.replace(6)
  const handle = ingress.subscribe('s', sinksOf(log), {
    revision: 9,
    transportToken: { generation: generation.getSnapshot(), binding: source.getBinding() },
  })
  source.publish({ entries: [], revision: 10, hasMore: true, change: { kind: 'prepend', entries: [durableEntry('user/message', 1)] } })
  await flushWakeup()
  assert.deepEqual(log.durable, [], 'the prepend is not routed incrementally while verifying')
  assert.deepEqual(log.refolds, ['s'], 'the prepend reconciles the window')
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 10)), true,
    'the acknowledged revision resumes delivery')
  // The opening page still arrives as a replace: it reconciles again.
  source.publish({ entries: [], revision: 11, hasMore: false, change: { kind: 'replace', entries: [] } as never })
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s', 's'], 'the opening page replaces the retained window')
  handle.dispose()
})

test('a COLD attach under a live generation recovers on the opening page replace', async () => {
  // The retained window can still be the previous generation's when a cold
  // hydrate runs under the new one (the upstream journal stream keeps it until the
  // opening page arrives). No prior handle observed the rollover, so no baseline
  // exists — the recovery therefore rests on the upstream guarantee that the
  // opening page is published as a `replace`: that replace must reconcile the
  // window instead of being consumed as an ordinary delta.
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  const generation = generationSource()
  const source = sourceWith({ entries: [], revision: 9, hasMore: false })
  const ingress = createRemoteLiveIngress(source.sessions, generation)
  const handle = ingress.subscribe('s', sinksOf(log), {
    revision: 9,
    transportToken: { generation: generation.getSnapshot(), binding: source.getBinding() },
  })
  await flushWakeup()
  assert.deepEqual(log.refolds, [], 'the matching cold baseline starts incrementally')
  // The new generation's opening page: a replace at a new revision.
  source.publish({ entries: [], revision: 10, hasMore: false, change: { kind: 'replace', entries: [] } as never })
  await flushWakeup()
  assert.deepEqual(log.refolds, ['s'],
    'the opening page replace reconciles the retained window instead of appending')
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 10)), true)
  handle.dispose()
})

test('a prepend wakeup is PAGING, a replace/rollover wakeup is recovery', async () => {
  const log: SinkLog = { durable: [], live: [], refolds: [], refoldReasons: [] }
  const source = sourceWith({ entries: [], revision: 5, hasMore: false })
  const generation = generationSource()
  const ingress = createRemoteLiveIngress(source.sessions, generation)
  const handle = ingress.subscribe('s', sinksOf(log), {
    revision: 5,
    transportToken: { generation: generation.getSnapshot(), binding: source.getBinding() },
  })
  // Older history joins the front: no new model-visible event arrived.
  source.publish({ entries: [], revision: 6, hasMore: true, change: { kind: 'prepend', entries: [durableEntry('user/message', 1)] } })
  await flushWakeup()
  assert.deepEqual(log.durable, [], 'front-joined events never enter the incremental fold')
  assert.deepEqual(log.refoldReasons, ['paging'], 'a prepend is a PAGING wakeup')
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 6)), true)
  // A replace is a recovery: the window may carry events the surface never saw.
  source.publish({ entries: [], revision: 7, hasMore: false, change: { kind: 'replace', entries: [] } as never })
  await flushWakeup()
  assert.deepEqual(log.refoldReasons, ['paging', 'recovery'], 'a replace is a recovery wakeup')
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 7)), true, 'incremental again')
  // A generation rollover is a recovery too; its opening page restores the
  // incremental baseline before the coalescing case runs.
  generation.replace(9)
  await flushWakeup()
  assert.equal(log.refoldReasons.at(-1), 'recovery', 'a rollover is a recovery wakeup')
  source.publish({ entries: [], revision: 8, hasMore: false, change: { kind: 'replace', entries: [] } as never })
  await flushWakeup()
  assert.equal(handle.acknowledgeWindowRefold(proofOf(source, generation, 8)), true,
    'the new generation baseline is acknowledged: incremental again')
  // SAME-microtask coalescing IN INCREMENTAL MODE: a prepend followed by a
  // replace before the wakeup flushes must deliver ONE wakeup, and it must be
  // the double one (this is the escalation the reason contract promises).
  const beforeCoalesced = log.refolds.length
  source.publish({ entries: [], revision: 9, hasMore: true, change: { kind: 'prepend', entries: [] } })
  source.publish({ entries: [], revision: 10, hasMore: false, change: { kind: 'replace', entries: [] } as never })
  await flushWakeup()
  assert.equal(log.refolds.length, beforeCoalesced + 1, 'coalesced into ONE wakeup')
  assert.equal(log.refoldReasons.at(-1), 'recovery',
    'a recovery escalates a paging wakeup coalesced in the same microtask')
  handle.dispose()
})

test('a same-id binding replacement detaches the subscription (exact binding identity)', async () => {
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  const source = sourceWith({ entries: [], revision: 1, hasMore: false })
  const generation = generationSource()
  const ingress = createRemoteLiveIngress(source.sessions, generation)
  const handle = ingress.subscribe('s', sinksOf(log))
  assert.ok(handle !== undefined)
  const oldBinding = source.getBinding()!
  source.replaceBinding({ ...oldBinding })
  source.publish({ entries: [], revision: 2, hasMore: false, change: appendChange([durableEntry('user/message', 7)]) })
  await flushWakeup()
  assert.deepEqual(log.durable, [], 'a NEW binding object for the same id must not receive the OLD subscription')
  assert.deepEqual(log.refolds, [], 'a detached handle never wakes the owner')
  assert.equal(handle.acknowledgeWindowRefold({ generation: generation.getSnapshot(), binding: oldBinding, revision: 2 }), false,
    'the replaced binding can never acknowledge')
  handle.dispose()
})

test('TUPLE BASELINE: a chunk for an ALREADY-ACTIVE tuple (seeded from the hydrated window) does NOT re-synthesize a start', () => {
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  // The window ALREADY carries tuple a1's transient baseline: the cold
  // hydrate synthesized+applied its start. A chunk published afterwards must
  // arrive as a bare chunk — a duplicate start would reset the attempt's
  // live blocks (transcript.ts) and drop painted transient text.
  const source = sourceWith({
    entries: [transientEntry('a1', 1, 1, 0, 'first')],
    revision: 1,
    hasMore: false,
  })
  const ingress = createRemoteLiveIngress(source.sessions, generationSource())
  const handle = ingress.subscribe('s', sinksOf(log))
  assert.ok(handle !== undefined)
  source.publish({
    entries: [transientEntry('a1', 1, 1, 0, 'first'), transientEntry('a1', 1, 1, 1, 'second')],
    revision: 2,
    hasMore: false,
    change: appendChange([transientEntry('a1', 1, 1, 1, 'second')]),
  })
  assert.deepEqual(log.live.map(input => (input as { kind: string }).kind), ['chunk'],
    'an already-active tuple resumes with a chunk — never a second start')
  handle.dispose()
})

test('TUPLE SETTLE: settling an attempt retires its tuple, so a later chunk may start it again', () => {
  const log: SinkLog = { durable: [], live: [], refolds: [] }
  const source = sourceWith({ entries: [transientEntry('a1', 1, 1, 0, 'live')], revision: 1, hasMore: false })
  const ingress = createRemoteLiveIngress(source.sessions, generationSource())
  const handle = ingress.subscribe('s', sinksOf(log))
  assert.ok(handle !== undefined)
  // The settlement retires a1's tuple keys (set hygiene).
  source.publish({
    entries: [],
    revision: 2,
    hasMore: false,
    change: { kind: 'settle-assistant', attemptId: 'a1', entry: { type: 'event', event: { type: 'assistant/message', seq: 9, time: 1, data: {} } } } as never,
  })
  assert.deepEqual(log.durable.map(event => (event as { type: string }).type), ['assistant/message'])
  // A LATER chunk naming a1 finds no live tuple: it re-synthesizes a start
  // (the settled attempt's transient plane restarted — bounded by the
  // folder's completed-turn replay guard downstream).
  source.publish({
    entries: [transientEntry('a1', 1, 1, 0, 'late')],
    revision: 3,
    hasMore: false,
    change: appendChange([transientEntry('a1', 1, 1, 0, 'late')]),
  })
  assert.deepEqual(log.live.map(input => (input as { kind: string }).kind), ['start', 'chunk'],
    'a retired tuple restarts with a synthetic start (retirement is real)')
  handle.dispose()
})

test('a projection change reaches the sink with its real changed keys, coalesced, and a stale binding detaches', async () => {
  const log: SinkLog = { durable: [], live: [], refolds: [], projections: [] }
  const source = sourceWith({ entries: [], revision: 1, hasMore: false })
  const generation = generationSource()
  const ingress = createRemoteLiveIngress(source.sessions, generation, ['model', 'workingDirectory'])
  const handle = ingress.subscribe('s', sinksOf(log))
  assert.ok(handle !== undefined)
  // A real `workingDirectory` notification and a normal key notification land
  // in the SAME microtask batch: the sink still receives ONE notification, and
  // it carries the exact distinct key set (never the subscribed inventory, and
  // never only an id the consumer would have to guess from).
  source.publishProjection('workingDirectory')
  source.publishProjection('model')
  source.publishProjection('workingDirectory')
  await Promise.resolve()
  assert.deepEqual(log.projections, [{ id: 's', keys: ['workingDirectory', 'model'] }],
    'one Host frame coalesces into one notification with its real keys')
  assert.equal(source.projectionKeyCount(), 2, 'only the declared keys are followed')
  // A queued notification from a REPLACED binding must not reach the new
  // owner: the microtask re-checks the exact binding identity before the sink.
  source.publishProjection('workingDirectory')
  source.replaceBinding({ ...source.getBinding()! })
  await Promise.resolve()
  assert.deepEqual(log.projections, [{ id: 's', keys: ['workingDirectory', 'model'] }],
    'a queued notification from the replaced binding is dropped')
  source.publishProjection('workingDirectory')
  await Promise.resolve()
  assert.deepEqual(log.projections, [{ id: 's', keys: ['workingDirectory', 'model'] }],
    'a replaced binding detaches the projection subscription too')
  handle.dispose()
})
