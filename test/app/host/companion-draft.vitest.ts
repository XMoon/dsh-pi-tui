/**
 * Host-side `piTuiCompanionDraft` relay contract: explicit ACKs, self
 * exclusion, live-presence ordering, disconnect failover, shared total
 * timeout, duplicate in-flight rejection, and Owner-only admission.
 *
 * @module @xmoon76/dsh-pi-tui/app/host/companion-draft.test
 */

import { hostConnection } from '../../support/host-connection.ts'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { createRemoteApplicationHostFixture } from '../../support/remote-application-fixture.ts'
import { createRemoteHostRuntime } from '../../support/m3-inprocess/host-runtime.ts'
import { testLifecycle } from '../../support/temp-lifecycle.ts'
import {
  PI_TUI_COMPANION_DRAFT_NAMESPACE,
  parsePiTuiCompanionDraftFrame,
  parsePiTuiCompanionDraftInsertResult,
  type CompanionDraftInsertDelivery,
  type CompanionDraftInsertRequest,
} from '../../../src/runtime/remote/pi-tui-companion-draft-contract.ts'
import {
  PI_TUI_PROMPT_PRESENCE_NAMESPACE,
  parsePresenceSyncResult,
} from '../../../src/runtime/remote/pi-tui-prompt-presence-contract.ts'

type Host = Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>

interface Wire {
  readonly host: Host
  readonly peers: PeerScope[]
  invoke(method: string, args: Record<string, unknown>, peer: PeerScope, signal?: AbortSignal): Promise<unknown>
  openWatch(peer: PeerScope, signal: AbortSignal): Promise<AsyncIterable<unknown>>
  ownerPeer(): PeerScope
  dispose(): Promise<void>
}

async function wireHost(life: ReturnType<typeof testLifecycle>, presetId: string): Promise<Wire> {
  const host = await createRemoteApplicationHostFixture(life, presetId)
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  const peers: PeerScope[] = []
  const gateway = host.ctx.typertGateway
  const ownerPeer = (): PeerScope => {
    const peer = hostConnection(host.ctx).createPeer({ principal: { kind: 'owner' } })
    peers.push(peer)
    return peer
  }
  return {
    host,
    peers,
    invoke: async (method, args, peer, signal = new AbortController().signal) => await gateway.invoke({
      namespace: PI_TUI_COMPANION_DRAFT_NAMESPACE,
      method,
      args,
      peer,
      signal,
    }),
    openWatch: async (peer, signal) => await gateway.stream({
      namespace: PI_TUI_COMPANION_DRAFT_NAMESPACE,
      method: 'watch',
      args: {},
      peer,
      signal,
    }),
    ownerPeer,
    dispose: async () => {
      for (const peer of peers) await peer.dispose()
      await hostRuntime.dispose()
      await host.dispose()
    },
  }
}

function withTimeout<T>(promise: Promise<T>, label: string, timeoutMs = 1_500): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`timed out waiting for ${label}`)) }, timeoutMs)
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

interface Watch {
  readonly peer: PeerScope
  readonly controller: AbortController
  readonly iterator: AsyncIterator<unknown>
  nextResult(label?: string): Promise<IteratorResult<unknown>>
  nextDelivery(label?: string): Promise<CompanionDraftInsertDelivery>
  end(): Promise<void>
}

async function openWatch(wire: Wire, peer: PeerScope): Promise<Watch> {
  const controller = new AbortController()
  const iterable = await wire.openWatch(peer, controller.signal)
  const iterator = iterable[Symbol.asyncIterator]()
  const normalize = (operation: Promise<IteratorResult<unknown>>): Promise<IteratorResult<unknown>> =>
    operation.catch(error => {
      const code = (error as { readonly code?: unknown } | null)?.code
      const name = (error as { readonly name?: unknown } | null)?.name
      if (code === 'gateway/cancelled' || name === 'AbortError') {
        return { value: undefined, done: true }
      }
      throw error
    })
  let pending: Promise<IteratorResult<unknown>> | undefined = normalize(iterator.next())
  const take = async (label: string): Promise<IteratorResult<unknown>> => {
    const current = pending ?? normalize(iterator.next())
    pending = undefined
    return await withTimeout(current, label)
  }
  return {
    peer,
    controller,
    iterator,
    nextResult: async label => await take(label ?? 'companion draft watch end'),
    nextDelivery: async (label = 'companion draft delivery') => {
      const next = await take(label)
      assert.equal(next.done, false, `${label}: the watch ended instead of delivering`)
      const delivery = parsePiTuiCompanionDraftFrame(next.value)
      assert.notEqual(delivery, undefined, `${label}: the frame must be a valid detached delivery`)
      return delivery!
    },
    end: async () => {
      controller.abort()
      if (pending !== undefined) {
        await pending
        pending = undefined
      }
    },
  }
}

async function syncPresence(
  wire: Wire,
  peer: PeerScope,
  sessionId: string,
  revision: number,
): Promise<void> {
  const result = await wire.host.ctx.typertGateway.invoke({
    namespace: PI_TUI_PROMPT_PRESENCE_NAMESPACE,
    method: 'syncView',
    args: { viewedSessionId: sessionId, displayPreset: 'focus', revision },
    peer,
    signal: new AbortController().signal,
  })
  assert.deepEqual(parsePresenceSyncResult(result), { kind: 'applied', revision })
}

function delivery(requestId: string, targetSessionId: string, text: string): CompanionDraftInsertRequest {
  return { requestId, targetSessionId, sourceSessionId: 'side-source', text }
}

async function insertQuote(
  wire: Wire,
  peer: PeerScope,
  request: CompanionDraftInsertRequest,
  signal?: AbortSignal,
) {
  const raw = await wire.invoke('insertQuote', { request }, peer, signal)
  return parsePiTuiCompanionDraftInsertResult(raw)
}

test('routes to the most recently viewing watcher, excludes the caller, and stops on inserted', { timeout: 60_000 }, async (t) => {
  const wire = await wireHost(testLifecycle({ after: t.onTestFinished }), 'companion-draft-route')
  try {
    const { host } = wire
    await host.harness.create(
      SessionId('companion-draft-target'),
      { provider: 'smoke', model: 'smoke' } as never,
      { cwd: host.anchorDir },
    )
    const caller = wire.ownerPeer()
    const older = wire.ownerPeer()
    const newer = wire.ownerPeer()
    await syncPresence(wire, older, 'companion-draft-target', 1)
    await syncPresence(wire, newer, 'companion-draft-target', 1)
    await syncPresence(wire, caller, 'companion-draft-target', 1)
    const callerWatch = await openWatch(wire, caller)
    const olderWatch = await openWatch(wire, older)
    const newerWatch = await openWatch(wire, newer)
    try {
      const pending = insertQuote(wire, caller, delivery('req-route', 'companion-draft-target', 'quote one'))
      const first = await newerWatch.nextDelivery('newest viewer delivery')
      assert.equal(first.requestId, 'req-route')
      assert.equal(first.text, 'quote one')
      assert.ok(first.expiresAt > Date.now() && first.expiresAt <= Date.now() + 2_100,
        'the delivered frame carries the Host deadline for client-side expiry fencing')
      await wire.invoke('ack', { requestId: 'req-route', outcome: 'refused-busy' }, newer)
      const fallback = await olderWatch.nextDelivery('fallback viewer delivery')
      assert.equal(fallback.requestId, 'req-route')
      await wire.invoke('ack', { requestId: 'req-route', outcome: 'inserted' }, older)
      assert.deepEqual(await pending, { outcome: 'inserted' })
      callerWatch.controller.abort()
      assert.equal((await callerWatch.nextResult('caller self-exclusion')).done, true)
    } finally {
      await newerWatch.end()
      await olderWatch.end()
      await callerWatch.end()
    }
  } finally {
    await wire.dispose()
  }
})

test('aggregates refusals by priority and enforces one shared deadline across watchers', { timeout: 60_000 }, async (t) => {
  const wire = await wireHost(testLifecycle({ after: t.onTestFinished }), 'companion-draft-timeout')
  try {
    const caller = wire.ownerPeer()
    const first = wire.ownerPeer()
    const second = wire.ownerPeer()
    const firstWatch = await openWatch(wire, first)
    const secondWatch = await openWatch(wire, second)
    try {
      const busyThenSilent = insertQuote(
        wire,
        caller,
        delivery('req-busy-timeout', 'companion-draft-target', 'quote two'),
      )
      await firstWatch.nextDelivery('first watcher delivery')
      await wire.invoke('ack', { requestId: 'req-busy-timeout', outcome: 'refused-busy' }, first)
      await secondWatch.nextDelivery('second watcher delivery')
      assert.deepEqual(await busyThenSilent, { outcome: 'refused-busy' },
        'refused-busy outranks the later timeout')

      const startedAt = Date.now()
      const sharedDeadline = insertQuote(
        wire,
        caller,
        delivery('req-shared-deadline', 'companion-draft-target', 'quote three'),
      )
      await firstWatch.nextDelivery('shared deadline first delivery')
      // reason: keep the first watcher pending inside the one shared 2000ms deadline window before its late ACK.
      await new Promise(resolveWait => setTimeout(resolveWait, 1_400))
      await wire.invoke('ack', { requestId: 'req-shared-deadline', outcome: 'refused-not-viewing' }, first)
      await secondWatch.nextDelivery('shared deadline second delivery')
      assert.deepEqual(await sharedDeadline, { outcome: 'timeout' })
      const elapsed = Date.now() - startedAt
      assert.ok(elapsed >= 1_900 && elapsed < 3_000,
        `one shared 2000ms deadline must govern both watchers (elapsed ${elapsed}ms)`)
    } finally {
      await firstWatch.end()
      await secondWatch.end()
    }
  } finally {
    await wire.dispose()
  }
})

test('replaces a same-peer watch safely, fails over on watcher disconnect, and rejects duplicate in-flight ids', { timeout: 60_000 }, async (t) => {
  const wire = await wireHost(testLifecycle({ after: t.onTestFinished }), 'companion-draft-replace')
  try {
    const caller = wire.ownerPeer()
    const watcher = wire.ownerPeer()
    const backup = wire.ownerPeer()
    const oldWatch = await openWatch(wire, watcher)
    const newWatch = await openWatch(wire, watcher)
    assert.equal((await oldWatch.nextResult('replaced watcher close')).done, true, 'the replaced stream ends')
    const backupWatch = await openWatch(wire, backup)
    try {
      const request = delivery('req-duplicate', 'companion-draft-target', 'quote four')
      const firstCall = insertQuote(wire, caller, request)
      const duplicate = await insertQuote(wire, caller, request)
      assert.deepEqual(duplicate, { outcome: 'invalid' }, 'a duplicate in-flight requestId is refused')
      await newWatch.nextDelivery('replacement watcher delivery')
      await watcher.dispose()
      const failedOver = await backupWatch.nextDelivery('disconnect failover delivery')
      assert.equal(failedOver.requestId, request.requestId)
      await wire.invoke('ack', { requestId: request.requestId, outcome: 'inserted' }, backup)
      assert.deepEqual(await firstCall, { outcome: 'inserted' })
      await backupWatch.end()
      await new Promise(resolveWait => setImmediate(resolveWait))
      assert.deepEqual(
        await insertQuote(wire, caller, delivery('req-none', 'companion-draft-target', 'quote five')),
        { outcome: 'no-watcher' },
        'a disposed watcher is never selected',
      )
    } finally {
      await newWatch.end()
      await backupWatch.end()
      await oldWatch.end()
    }
  } finally {
    await wire.dispose()
  }
})

test('denies non-Owner Peers before the relay commits any state', { timeout: 60_000 }, async (t) => {
  const wire = await wireHost(testLifecycle({ after: t.onTestFinished }), 'companion-draft-owner')
  try {
    const peer = hostConnection(wire.host.ctx).createPeer({ principal: { kind: 'viewer' } } as never)
    wire.peers.push(peer)
    await assert.rejects(
      () => wire.invoke('insertQuote', {
        request: delivery('req-viewer', 'companion-draft-target', 'blocked'),
      }, peer),
      (error: unknown) => (error as { code?: string }).code === 'remote-access/denied',
      'the Gateway denies a non-Owner before the service runs',
    )
    await assert.rejects(
      () => wire.invoke('ack', { requestId: 'req-viewer', outcome: 'inserted' }, peer),
      (error: unknown) => (error as { code?: string }).code === 'remote-access/denied',
    )
    await assert.rejects(
      () => wire.openWatch(peer, new AbortController().signal),
      (error: unknown) => (error as { code?: string }).code === 'remote-access/denied',
    )
  } finally {
    await wire.dispose()
  }
})

test('presence routing orders live viewers by most recent accepted activity', { timeout: 60_000 }, async (t) => {
  const wire = await wireHost(testLifecycle({ after: t.onTestFinished }), 'companion-draft-presence-order')
  try {
    const { host } = wire
    await host.harness.create(
      SessionId('companion-draft-order'),
      { provider: 'smoke', model: 'smoke' } as never,
      { cwd: host.anchorDir },
    )
    const first = wire.ownerPeer()
    const second = wire.ownerPeer()
    await syncPresence(wire, first, 'companion-draft-order', 1)
    await syncPresence(wire, second, 'companion-draft-order', 1)
    const service = host.ctx.reflect.get('piTuiPromptPresence') as {
      watcherTargetsViewingSession(sessionId: string): readonly string[]
    }
    assert.deepEqual(service.watcherTargetsViewingSession('companion-draft-order'), [`peer:${second.id}`, `peer:${first.id}`])
    await syncPresence(wire, first, 'companion-draft-order', 2)
    assert.deepEqual(service.watcherTargetsViewingSession('companion-draft-order'), [`peer:${first.id}`, `peer:${second.id}`])
    assert.deepEqual(service.watcherTargetsViewingSession('unknown-session'), [])
  } finally {
    await wire.dispose()
  }
})
