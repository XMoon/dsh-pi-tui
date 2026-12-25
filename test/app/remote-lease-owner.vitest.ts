/**
 * The Client-root Remote lease owner seam: single-flight per generation,
 * caller-scoped abort, snapshot-before-notify, stale open/close isolation and
 * demand-only reopen after a same-generation logical cancel.
 *
 * A controlled capability stands in for the private namespace so the seam's
 * concurrency invariants are observable directly; the real Host + official
 * mux path is proved in test/integration/remote-client-lease-mux.vitest.ts.
 *
 * @module @xmoon76/dsh-pi-tui/test/app/remote-lease-owner
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'
import { createRemoteLeaseOwner } from '../../src/app/remote/remote-lease-owner.ts'
import type { RemoteConnectionGeneration } from '../../src/runtime/remote/session-reader-remote.ts'

const LEASE_1 = '11111111-1111-4111-8111-111111111111'
const LEASE_2 = '22222222-2222-4222-8222-222222222222'
const LEASE_3 = '33333333-3333-4333-8333-333333333333'

interface FakeStream {
  readonly handle: RemoteStreamHandle<string, never>
  yield(value: string): void
  end(): void
  readonly disposeCalls: () => number
  readonly nextCalls: () => number
}

function makeFakeStream(): FakeStream {
  type Item = { readonly kind: 'value'; readonly value: string } | { readonly kind: 'end' }
  const queue: Item[] = []
  let wake: (() => void) | undefined
  let disposed = 0
  let nexts = 0
  const iterator: AsyncIterator<string> = {
    async next(): Promise<IteratorResult<string>> {
      nexts += 1
      for (;;) {
        const item = queue.shift()
        if (item !== undefined) {
          return item.kind === 'value'
            ? { value: item.value, done: false }
            : { value: undefined, done: true }
        }
        await new Promise<void>(resolve => { wake = resolve })
      }
    },
  }
  const handle = {
    [Symbol.asyncIterator]: () => iterator,
    send: () => {},
    end: () => {},
    dispose: () => { disposed += 1 },
  } as unknown as RemoteStreamHandle<string, never>
  return {
    handle,
    yield: value => { queue.push({ kind: 'value', value }); wake?.(); wake = undefined },
    end: () => { queue.push({ kind: 'end' }); wake?.(); wake = undefined },
    disposeCalls: () => disposed,
    nextCalls: () => nexts,
  }
}

interface Opened {
  readonly clientId: string
  readonly signal: AbortSignal
  readonly stream: FakeStream
  readonly generationAtOpen: unknown
}

function setup() {
  let generation: RemoteConnectionGeneration | undefined = { id: 1 }
  const listeners = new Set<() => void>()
  const generationSource = {
    getSnapshot: () => generation,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const opened: Opened[] = []
  const capability = {
    open: (clientId: string, signal?: AbortSignal) => {
      const stream = makeFakeStream()
      signal?.addEventListener('abort', () => { stream.end() }, { once: true })
      opened.push({ clientId, signal: signal!, stream, generationAtOpen: generation })
      return stream.handle
    },
  }
  return {
    generationSource,
    capability,
    opened,
    setGeneration(next: RemoteConnectionGeneration | undefined): void {
      generation = next
      for (const listener of [...listeners]) listener()
    },
  }
}

async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

test('ensureLease is single-flight per generation and publishes the snapshot before notifying', async () => {
  const fx = setup()
  const owner = createRemoteLeaseOwner({ capability: fx.capability as never, generation: fx.generationSource, clientId: 'client-a' })
  assert.equal(fx.opened.length, 1, 'the construction auto-opened once for the current generation')
  assert.equal(fx.opened[0]!.clientId, 'client-a')
  let notifiedWith: string | undefined
  owner.subscribe(() => { notifiedWith = owner.getSnapshot()?.leaseId })
  const a = owner.ensureLease()
  const b = owner.ensureLease()
  assert.equal(fx.opened.length, 1, 'single-flight per generation')
  fx.opened[0]!.stream.yield(LEASE_1)
  const [leaseA, leaseB] = await Promise.all([a, b])
  assert.equal(leaseA, leaseB)
  assert.equal(leaseA.leaseId, LEASE_1)
  assert.deepEqual(leaseA.generation, { id: 1 })
  assert.equal(notifiedWith, LEASE_1, 'the subscriber observed the already-published snapshot')
  assert.equal(owner.getSnapshot(), leaseA)
  assert.ok(Object.isFrozen(leaseA))
  owner.dispose()
})

test('a caller signal abort ends only that caller wait; the shared open continues', async () => {
  const fx = setup()
  const owner = createRemoteLeaseOwner({ capability: fx.capability as never, generation: fx.generationSource })
  const first = new AbortController()
  const second = new AbortController()
  const rejected = owner.ensureLease(first.signal)
  const resolved = owner.ensureLease(second.signal)
  first.abort(new Error('caller cancelled'))
  await assert.rejects(rejected, /caller cancelled/u)
  assert.equal(fx.opened[0]!.signal.aborted, false, 'the root stream was not cancelled by the caller abort')
  fx.opened[0]!.stream.yield(LEASE_1)
  const lease = await resolved
  assert.equal(lease.leaseId, LEASE_1)
  owner.dispose()
})

test('dispose cancels an in-flight open and never re-opens', async () => {
  const fx = setup()
  const owner = createRemoteLeaseOwner({ capability: fx.capability as never, generation: fx.generationSource })
  const pending = owner.ensureLease()
  owner.dispose()
  await assert.rejects(pending)
  assert.equal(owner.getSnapshot(), undefined)
  assert.equal(fx.opened.length, 1)
  assert.ok(fx.opened[0]!.stream.disposeCalls() >= 1)
  await assert.rejects(owner.ensureLease())
  assert.equal(fx.opened.length, 1)
})

test('a generation change cancels the in-flight open, auto-opens once, and stale completion cannot overwrite the new lease', async () => {
  const fx = setup()
  const owner = createRemoteLeaseOwner({ capability: fx.capability as never, generation: fx.generationSource })
  assert.equal(fx.opened.length, 1)
  fx.setGeneration({ id: 2 })
  assert.equal(fx.opened.length, 2, 'auto-opens once for the new generation')
  assert.ok(fx.opened[0]!.stream.disposeCalls() >= 1, 'the old in-flight open was cancelled')
  fx.opened[1]!.stream.yield(LEASE_2)
  await settle()
  assert.equal(owner.getSnapshot()?.leaseId, LEASE_2)
  // The stale first stream finally yields: it must not overwrite the newer lease.
  fx.opened[0]!.stream.yield(LEASE_1)
  await settle()
  assert.equal(owner.getSnapshot()?.leaseId, LEASE_2)
  assert.equal(owner.getSnapshot()?.generation.id, 2)
  owner.dispose()
})

test('a same-generation logical cancel clears the snapshot and only a later ensureLease reopens', async () => {
  const fx = setup()
  const owner = createRemoteLeaseOwner({ capability: fx.capability as never, generation: fx.generationSource })
  fx.opened[0]!.stream.yield(LEASE_1)
  await settle()
  assert.equal(owner.getSnapshot()?.leaseId, LEASE_1)

  owner.cancelLease()
  assert.equal(owner.getSnapshot(), undefined, 'logical cancel clears the snapshot immediately')
  await settle()
  assert.equal(fx.opened.length, 1, 'no automatic reopen loop after the logical cancel')
  const reopened = owner.ensureLease()
  assert.equal(fx.opened.length, 2, 'only the explicit demand opened a new stream')
  fx.opened[1]!.stream.yield(LEASE_2)
  const lease = await reopened
  assert.equal(lease.leaseId, LEASE_2)

  // The stale stream closing later must not clear the newer snapshot.
  fx.opened[0]!.stream.end()
  await settle()
  assert.equal(owner.getSnapshot()?.leaseId, LEASE_2)
  owner.dispose()
})

test('a stream end clears only its own lease snapshot (stale close never overwrites)', async () => {
  const fx = setup()
  const owner = createRemoteLeaseOwner({ capability: fx.capability as never, generation: fx.generationSource })
  fx.opened[0]!.stream.yield(LEASE_1)
  await settle()
  fx.opened[0]!.stream.end()
  await settle()
  assert.equal(owner.getSnapshot(), undefined)
  const reopened = owner.ensureLease()
  fx.opened[1]!.stream.yield(LEASE_3)
  assert.equal((await reopened).leaseId, LEASE_3)
  owner.dispose()
})


test('a publish subscriber that synchronously cancels the new lease prevents its consumer from starting', async () => {
  const fx = setup()
  const owner = createRemoteLeaseOwner({ capability: fx.capability as never, generation: fx.generationSource })
  let cancelled = false
  owner.subscribe(() => {
    if (!cancelled && owner.getSnapshot() !== undefined) {
      cancelled = true
      owner.cancelLease()
    }
  })
  const pending = owner.ensureLease()
  fx.opened[0]!.stream.yield(LEASE_1)
  const lease = await pending
  assert.equal(lease.leaseId, LEASE_1)
  await settle()
  assert.equal(owner.getSnapshot(), undefined, 'the synchronous cancel cleared the just-published snapshot')
  assert.ok(fx.opened[0]!.stream.disposeCalls() >= 1)
  assert.equal(fx.opened[0]!.stream.nextCalls(), 1, 'the invalidated lease stream consumer never started')
  const again = owner.ensureLease()
  assert.equal(fx.opened.length, 2)
  fx.opened[1]!.stream.yield(LEASE_2)
  assert.equal((await again).leaseId, LEASE_2)
  assert.equal(owner.getSnapshot()?.leaseId, LEASE_2)
  owner.dispose()
})

test('a publish subscriber that synchronously disposes the owner prevents consumption and future opens', async () => {
  const fx = setup()
  const owner = createRemoteLeaseOwner({ capability: fx.capability as never, generation: fx.generationSource })
  let disposedOnce = false
  owner.subscribe(() => {
    if (!disposedOnce && owner.getSnapshot() !== undefined) {
      disposedOnce = true
      owner.dispose()
    }
  })
  const pending = owner.ensureLease()
  fx.opened[0]!.stream.yield(LEASE_1)
  await pending
  await settle()
  assert.equal(owner.getSnapshot(), undefined)
  assert.equal(fx.opened[0]!.stream.nextCalls(), 1, 'a disposed owner never starts consuming the invalidated run')
  await assert.rejects(owner.ensureLease())
  assert.equal(fx.opened.length, 1)
})

test('an invalidate subscriber that synchronously calls ensureLease gets a new stream that is not aborted', async () => {
  const fx = setup()
  const owner = createRemoteLeaseOwner({ capability: fx.capability as never, generation: fx.generationSource })
  fx.opened[0]!.stream.yield(LEASE_1)
  await settle()
  assert.equal(owner.getSnapshot()?.leaseId, LEASE_1)
  let replacement: Promise<{ readonly leaseId: string }> | undefined
  owner.subscribe(() => {
    if (owner.getSnapshot() === undefined && replacement === undefined) {
      replacement = owner.ensureLease()
    }
  })
  owner.cancelLease()
  assert.ok(replacement !== undefined, 'the invalidate subscriber requested a replacement lease synchronously')
  assert.equal(fx.opened.length, 2)
  fx.opened[1]!.stream.yield(LEASE_2)
  const lease = await replacement
  assert.equal(lease.leaseId, LEASE_2)
  assert.equal(owner.getSnapshot()?.leaseId, LEASE_2)
  assert.equal(fx.opened[1]!.signal.aborted, false, 'the new open was not aborted by the old invalidation continuation')
  assert.equal(fx.opened[0]!.signal.aborted, true)
  owner.dispose()
})
