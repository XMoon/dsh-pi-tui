/**
 * Host-side `piTuiCompanionPanel` relay behavior: channel quotas, single
 * attachment, cross-peer refusals, bounded queues, reason clamping, attach
 * TTL, orphan cleanup and disconnect settlement over the real Gateway.
 *
 * @module @xmoon76/dsh-pi-tui/app/host/companion-panel
 */

import { hostConnection } from '../../support/host-connection.ts'
import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { RemoteAccessService } from '@deepseek-ai/dsh-api-remote-access'
import { ConnectionAuthentication, HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import {
  PI_TUI_COMPANION_PANEL_NAMESPACE,
  parseCompanionPanelDownlinkEvent,
  parseCompanionPanelUplinkEvent,
  type CompanionPanelDownlinkEvent,
  type CompanionPanelOpenSpec,
  type CompanionPanelUplinkEvent,
} from '../../../src/runtime/remote/pi-tui-companion-panel-contract.ts'
import { PI_TUI_HOST_CONTRIBUTION } from '../../../src/runtime/remote/pi-tui-remote-contribution.ts'
import {
  PiTuiCompanionPanelHostService,
  type PiTuiCompanionPanelHostOptions,
} from '../../../src/app/host/features/companion-panel.ts'
import type { ExtensionView } from '../../../src/extension/public-types.ts'

interface Harness {
  readonly ctx: Context
  readonly gateway: Context['typertGateway']
  ownerPeer(): PeerScope
  call(method: string, args: Record<string, unknown>, peer: PeerScope, signal?: AbortSignal): Promise<unknown>
  stream(method: string, args: Record<string, unknown>, peer: PeerScope, signal?: AbortSignal): Promise<AsyncIterable<unknown>>
  dispose(): Promise<void>
}

async function createHarness(options: PiTuiCompanionPanelHostOptions = {}): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccessService)
  await ctx.inject(TypertGatewayService.inject, gatewayCtx => {
    new TypertGatewayService(gatewayCtx, { websocketHeartbeatIntervalMs: 50 })
  })
  await ctx.plugin(connectionCtx => {
    new ConnectionAuthentication(connectionCtx)
    new HostConnectionService(connectionCtx, [])
  })
  await ctx.inject(PiTuiCompanionPanelHostService.inject, pluginCtx => {
    new PiTuiCompanionPanelHostService(pluginCtx, options)
  })
  ctx.effect(() => ctx.typert.register(PI_TUI_HOST_CONTRIBUTION), 'companion-panel-test-contribution')
  const peers: PeerScope[] = []
  const gateway = ctx.typertGateway
  return {
    ctx,
    gateway,
    ownerPeer: () => {
      const peer = hostConnection(ctx).createPeer({ principal: { kind: 'owner' } })
      peers.push(peer)
      return peer
    },
    call: async (method, args, peer, signal = new AbortController().signal) =>
      await gateway.invoke({ namespace: PI_TUI_COMPANION_PANEL_NAMESPACE, method, args, peer, signal }),
    stream: async (method, args, peer, signal = new AbortController().signal) =>
      await gateway.stream({ namespace: PI_TUI_COMPANION_PANEL_NAMESPACE, method, args, peer, signal }),
    dispose: async () => {
      for (const peer of peers) await peer.dispose()
      await ctx.fiber.dispose()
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

interface StreamReader<T> {
  next(label?: string): Promise<IteratorResult<T>>
  nextRaw(): Promise<IteratorResult<T>>
  nextValue(label?: string): Promise<T>
  close(): Promise<void>
}

async function openStream<T>(
  harness: Harness,
  method: string,
  args: Record<string, unknown>,
  peer: PeerScope,
): Promise<StreamReader<T>> {
  const controller = new AbortController()
  const iterable = await harness.stream(method, args, peer, controller.signal) as AsyncIterable<T>
  const iterator = iterable[Symbol.asyncIterator]()
  let first: Promise<IteratorResult<T>> | undefined = iterator.next()
  let closed = false
  const raw = (): Promise<IteratorResult<T>> => {
    if (first !== undefined) {
      const current = first
      first = undefined
      return current
    }
    return iterator.next()
  }
  return {
    nextRaw: raw,
    next: async (label = `${method} event`) => await withTimeout(raw(), label),
    nextValue: async (label = `${method} event`) => {
      const result = await withTimeout(raw(), label)
      assert.equal(result.done, false, `${label}: stream ended before yielding`)
      return result.value as T
    },
    close: async () => {
      if (closed) return
      closed = true
      controller.abort()
      if (first !== undefined) {
        try { await first } catch { /* closing */ }
        first = undefined
      }
      try { await iterator.return?.() } catch { /* closing */ }
    },
  }
}

const openSpec = (overrides: Partial<CompanionPanelOpenSpec> = {}): CompanionPanelOpenSpec => ({
  panelId: 'ext:acme/panel',
  title: 'Panel',
  slotClass: 'readonly-inspector',
  themeTone: 'dark',
  ...overrides,
})

const textView = (text: string): ExtensionView => ({ kind: 'text', spans: [{ text }] })

async function openChannel(harness: Harness, peer: PeerScope): Promise<string> {
  const result = await harness.call('openChannel', { spec: openSpec() }, peer) as
    | { readonly ok: true; readonly channelId: string }
    | { readonly ok: false; readonly code: string }
  assert.equal(result.ok, true)
  return (result as { readonly ok: true; readonly channelId: string }).channelId
}

async function expectUplink(reader: StreamReader<unknown>, label: string): Promise<CompanionPanelUplinkEvent> {
  const event = parseCompanionPanelUplinkEvent(await reader.nextValue(label))
  assert.notEqual(event, undefined, `${label}: expected a valid uplink event`)
  return event!
}

async function expectDownlink(reader: StreamReader<unknown>, label: string): Promise<CompanionPanelDownlinkEvent> {
  const event = parseCompanionPanelDownlinkEvent(await reader.nextValue(label))
  assert.notEqual(event, undefined, `${label}: expected a valid downlink event`)
  return event!
}

async function attach(
  harness: Harness,
  channelId: string,
  peer: PeerScope,
): Promise<StreamReader<unknown>> {
  return await openStream(harness, 'attachCompanion', {
    channelId,
    initialViewport: { width: 80, height: 22 },
  }, peer)
}

async function startWatch(
  harness: Harness,
  channelId: string,
  peer: PeerScope,
): Promise<StreamReader<unknown>> {
  return await openStream(harness, 'watchEvents', { channelId }, peer)
}

test('openChannel issues unique 128-bit ids, enforces a 16-channel peer quota, and releases it on close', async () => {
  const harness = await createHarness()
  try {
    const owner = harness.ownerPeer()
    const ids: string[] = []
    for (let index = 0; index < 16; index += 1) {
      ids.push(await openChannel(harness, owner))
    }
    assert.equal(new Set(ids).size, 16)
    for (const id of ids) assert.match(id, /^[0-9a-f]{32}$/u)
    assert.deepEqual(
      await harness.call('openChannel', { spec: openSpec() }, owner),
      { ok: false, code: 'channel-limit-exceeded' },
    )
    assert.deepEqual(
      await harness.call('closeChannel', { channelId: ids[0], reason: 'closed-by-plugin' }, owner),
      { ok: true },
    )
    const replacement = await openChannel(harness, owner)
    assert.equal(ids.includes(replacement), false)
    assert.deepEqual(
      await harness.call('openChannel', { spec: openSpec() }, owner),
      { ok: false, code: 'channel-limit-exceeded' },
    )
  } finally {
    await harness.dispose()
  }
})

test('17 open-attach-detach-close rounds release the per-peer quota', { timeout: 30_000 }, async () => {
  const harness = await createHarness()
  try {
    const owner = harness.ownerPeer()
    const companion = harness.ownerPeer()
    for (let round = 0; round < 17; round += 1) {
      const channelId = await openChannel(harness, owner)
      const attached = await attach(harness, channelId, companion)
      await attached.close()
      assert.deepEqual(
        await harness.call('closeChannel', { channelId, reason: 'companion-closed' }, owner),
        { ok: true },
      )
    }
    for (let index = 0; index < 16; index += 1) await openChannel(harness, owner)
    assert.deepEqual(
      await harness.call('openChannel', { spec: openSpec() }, owner),
      { ok: false, code: 'channel-limit-exceeded' },
    )
  } finally {
    await harness.dispose()
  }
})

test('a detached companion is reclaimed by the host orphan timer and frees its quota', async () => {
  const harness = await createHarness()
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const owner = harness.ownerPeer()
    const companion = harness.ownerPeer()
    const channelId = await openChannel(harness, owner)
    const watch = await startWatch(harness, channelId, owner)
    const attached = await attach(harness, channelId, companion)
    assert.deepEqual(await expectUplink(watch, 'attached before detach'), {
      kind: 'attached',
      width: 80,
      height: 22,
    })
    await attached.close()
    assert.deepEqual(await expectUplink(watch, 'detached event'), { kind: 'detached' })
    await vi.advanceTimersByTimeAsync(5_000)
    assert.deepEqual(
      await expectUplink(watch, 'orphan cleanup closed event'),
      { kind: 'closed', reason: 'companion-closed' },
    )
    await watch.close()
    for (let index = 0; index < 16; index += 1) await openChannel(harness, owner)
    assert.deepEqual(
      await harness.call('openChannel', { spec: openSpec() }, owner),
      { ok: false, code: 'channel-limit-exceeded' },
    )
  } finally {
    vi.useRealTimers()
    await harness.dispose()
  }
})

test('attach exclusivity, cross-peer matrix, monotonic seq, input merge and companion reason clamp', async () => {
  const harness = await createHarness()
  try {
    const owner = harness.ownerPeer()
    const otherOwner = harness.ownerPeer()
    const companion = harness.ownerPeer()
    const channelId = await openChannel(harness, owner)
    const watch = await startWatch(harness, channelId, owner)
    const attached = await attach(harness, channelId, companion)
    assert.deepEqual(await expectUplink(watch, 'attached event'), {
      kind: 'attached',
      width: 80,
      height: 22,
    })

    const duplicate = await openStream(harness, 'attachCompanion', {
      channelId,
      initialViewport: { width: 80, height: 22 },
    }, companion)
    assert.deepEqual(await expectDownlink(duplicate, 'duplicate attachment rejection'), {
      kind: 'rejected',
      code: 'channel-already-attached',
    })
    await duplicate.close()

    const missing = await openStream(harness, 'attachCompanion', {
      channelId: 'f'.repeat(32),
      initialViewport: { width: 80, height: 22 },
    }, companion)
    assert.deepEqual(await expectDownlink(missing, 'missing channel rejection'), {
      kind: 'rejected',
      code: 'channel-not-found',
    })
    await missing.close()

    assert.deepEqual(
      await harness.call('publishFrame', {
        channelId,
        seq: 1,
        frame: textView('cross-peer'),
        title: 'Cross',
        themeTone: 'dark',
      }, otherOwner),
      { ok: false, code: 'not-owner' },
    )
    await assert.rejects(
      () => openStream(harness, 'watchEvents', { channelId }, otherOwner),
      error => (error as { readonly code?: string }).code === 'companion-panel/not-owner',
    )
    assert.deepEqual(
      await harness.call('closeChannel', { channelId, reason: 'closed-by-plugin' }, otherOwner),
      { ok: true },
    )
    assert.deepEqual(
      await harness.call('sendInput', { channelId, event: { kind: 'text', text: 'not attached' } }, owner),
      { ok: false, code: 'not-attached-companion' },
    )

    const rawFrame = {
      kind: 'text' as const,
      spans: [{ text: 'first', tone: 'primary' as const }],
      ignored: true,
    }
    assert.deepEqual(
      await harness.call('publishFrame', {
        channelId,
        seq: 1,
        frame: rawFrame,
        title: 'First',
        themeTone: 'light',
      }, owner),
      { ok: true, accepted: true },
    )
    const firstFrame = await expectDownlink(attached, 'first frame')
    assert.equal(firstFrame.kind, 'frame')
    if (firstFrame.kind === 'frame') {
      assert.equal(firstFrame.seq, 1)
      assert.equal(firstFrame.title, 'First')
      assert.equal(firstFrame.themeTone, 'light')
      assert.deepEqual(firstFrame.frame, { kind: 'text', spans: [{ text: 'first', tone: 'primary' }] })
      assert.equal('ignored' in (firstFrame.frame as unknown as Record<string, unknown>), false)
    }
    assert.deepEqual(
      await harness.call('publishFrame', {
        channelId,
        seq: 1,
        frame: textView('stale'),
        title: 'Stale',
        themeTone: 'dark',
      }, owner),
      { ok: true, accepted: false },
    )
    assert.deepEqual(
      await harness.call('publishFrame', {
        channelId,
        seq: 2,
        frame: textView('second'),
        title: undefined,
        themeTone: undefined,
      }, owner),
      { ok: true, accepted: true },
    )
    const secondFrame = await expectDownlink(attached, 'second frame')
    assert.equal(secondFrame.kind, 'frame')
    if (secondFrame.kind === 'frame') {
      assert.equal(secondFrame.seq, 2)
      assert.equal(secondFrame.title, 'First')
      assert.equal(secondFrame.themeTone, 'light')
    }

    assert.deepEqual(
      await harness.call('sendInput', { channelId, event: { kind: 'resize', width: 100, height: 20 } }, companion),
      { ok: true },
    )
    assert.deepEqual(
      await harness.call('sendInput', { channelId, event: { kind: 'resize', width: 110, height: 21 } }, companion),
      { ok: true },
    )
    assert.deepEqual(
      await harness.call('sendInput', {
        channelId,
        event: { kind: 'key', key: { key: 'a', ctrl: false, alt: false, shift: false, super: false } },
      }, companion),
      { ok: true },
    )
    assert.deepEqual(
      await harness.call('sendInput', { channelId, event: { kind: 'resize', width: 120, height: 22 } }, companion),
      { ok: true },
    )
    assert.deepEqual(
      await harness.call('sendInput', { channelId, event: { kind: 'resize', width: 130, height: 23 } }, companion),
      { ok: true },
    )
    assert.deepEqual(await expectUplink(watch, 'merged tail resize'), {
      kind: 'input',
      event: { kind: 'resize', width: 110, height: 21 },
    })
    assert.deepEqual(await expectUplink(watch, 'key after resize'), {
      kind: 'input',
      event: { kind: 'key', key: { key: 'a', ctrl: false, alt: false, shift: false, super: false } },
    })
    assert.deepEqual(await expectUplink(watch, 'merged tail resize after key'), {
      kind: 'input',
      event: { kind: 'resize', width: 130, height: 23 },
    })

    assert.deepEqual(
      await harness.call('closeChannel', { channelId, reason: 'owner-disconnected' }, companion),
      { ok: true },
    )
    assert.deepEqual(await expectUplink(watch, 'clamped closed event'), {
      kind: 'closed',
      reason: 'companion-closed',
    })
    assert.deepEqual(await expectDownlink(attached, 'companion closed event'), {
      kind: 'closed',
      reason: 'companion-closed',
    })
    await attached.close()
    await watch.close()
  } finally {
    await harness.dispose()
  }
})

test('the 64-frame watch queue survives 65 tail-merged resizes and fails closed on non-mergeable overflow', async () => {
  const harness = await createHarness()
  try {
    const owner = harness.ownerPeer()
    const companion = harness.ownerPeer()
    const channelId = await openChannel(harness, owner)
    const watch = await startWatch(harness, channelId, owner)
    const attached = await attach(harness, channelId, companion)
    assert.deepEqual(await expectUplink(watch, 'attached for resize soak'), {
      kind: 'attached',
      width: 80,
      height: 22,
    })
    for (let index = 0; index < 65; index += 1) {
      assert.deepEqual(
        await harness.call('sendInput', {
          channelId,
          event: { kind: 'resize', width: 100 + index, height: 20 },
        }, companion),
        { ok: true },
      )
    }
    assert.deepEqual(await expectUplink(watch, 'merged resize tail'), {
      kind: 'input',
      event: { kind: 'resize', width: 164, height: 20 },
    })
    await watch.close()
    await attached.close()
    assert.deepEqual(
      await harness.call('closeChannel', { channelId, reason: 'closed-by-plugin' }, owner),
      { ok: true },
    )

    const overflowChannel = await openChannel(harness, owner)
    const overflowWatch = await startWatch(harness, overflowChannel, owner)
    const overflowAttached = await attach(harness, overflowChannel, companion)
    assert.deepEqual(await expectUplink(overflowWatch, 'attached for overflow'), {
      kind: 'attached',
      width: 80,
      height: 22,
    })
    for (let index = 0; index < 64; index += 1) {
      assert.deepEqual(
        await harness.call('sendInput', {
          channelId: overflowChannel,
          event: {
            kind: 'key',
            key: { key: String.fromCharCode(97 + (index % 26)), ctrl: false, alt: false, shift: false, super: false },
          },
        }, companion),
        { ok: true },
      )
    }
    await assert.rejects(
      () => harness.call('sendInput', {
        channelId: overflowChannel,
        event: {
          kind: 'key',
          key: { key: 'overflow', ctrl: false, alt: false, shift: false, super: false },
        },
      }, companion),
      /overflow/u,
    )
    await assert.rejects(
      () => overflowWatch.nextRaw(),
      /overflow/u,
    )
    assert.deepEqual(
      await harness.call('closeChannel', { channelId: overflowChannel, reason: 'closed-by-plugin' }, owner),
      { ok: true },
    )
    await overflowAttached.close()
    await overflowWatch.close()
  } finally {
    await harness.dispose()
  }
})

test('host attach TTL emits attach-timeout, owner disconnect closes the companion with owner-disconnected, and a bare watcher end is not a close', async () => {
  const harness = await createHarness()
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const owner = harness.ownerPeer()
    const channelId = await openChannel(harness, owner)
    const watch = await startWatch(harness, channelId, owner)
    await vi.advanceTimersByTimeAsync(15_000)
    assert.deepEqual(await expectUplink(watch, 'attach timeout closed'), {
      kind: 'closed',
      reason: 'attach-timeout',
    })
    await watch.close()
    vi.useRealTimers()

    const owner2 = harness.ownerPeer()
    const companion = harness.ownerPeer()
    const liveChannel = await openChannel(harness, owner2)
    const watch2 = await startWatch(harness, liveChannel, owner2)
    const attached = await attach(harness, liveChannel, companion)
    assert.deepEqual(await expectUplink(watch2, 'attached before owner disconnect'), {
      kind: 'attached',
      width: 80,
      height: 22,
    })
    await owner2.dispose()
    assert.deepEqual(await expectDownlink(attached, 'owner disconnected closed event'), {
      kind: 'closed',
      reason: 'owner-disconnected',
    })
    await attached.close()
    await watch2.close()

    const owner3 = harness.ownerPeer()
    const bareChannel = await openChannel(harness, owner3)
    const bareWatch = await startWatch(harness, bareChannel, owner3)
    await bareWatch.close()
    assert.deepEqual(
      await harness.call('publishFrame', {
        channelId: bareChannel,
        seq: 1,
        frame: textView('still live'),
        title: 'Live',
        themeTone: 'dark',
      }, owner3),
      { ok: true, accepted: true },
    )
    assert.deepEqual(
      await harness.call('closeChannel', { channelId: bareChannel, reason: 'closed-by-plugin' }, owner3),
      { ok: true },
    )
  } finally {
    vi.useRealTimers()
    await harness.dispose()
  }
})

test('a watcher opened after attach still receives the attached snapshot and the companion receives published frames', async () => {
  const harness = await createHarness()
  try {
    const owner = harness.ownerPeer()
    const companion = harness.ownerPeer()
    const channelId = await openChannel(harness, owner)
    const attached = await attach(harness, channelId, companion)
    const watch = await startWatch(harness, channelId, owner)
    assert.deepEqual(await expectUplink(watch, 'late watcher attached snapshot'), {
      kind: 'attached',
      width: 80,
      height: 22,
    })
    assert.deepEqual(
      await harness.call('publishFrame', {
        channelId,
        seq: 1,
        frame: textView('late frame'),
        title: 'Late',
        themeTone: 'dark',
      }, owner),
      { ok: true, accepted: true },
    )
    const frame = await expectDownlink(attached, 'late companion frame')
    assert.equal(frame.kind, 'frame')
    if (frame.kind === 'frame') {
      assert.equal(frame.seq, 1)
      assert.deepEqual(frame.frame, { kind: 'text', spans: [{ text: 'late frame' }] })
    }
    assert.deepEqual(
      await harness.call('closeChannel', { channelId, reason: 'closed-by-plugin' }, owner),
      { ok: true },
    )
    assert.deepEqual(await expectUplink(watch, 'closed after late snapshot'), {
      kind: 'closed',
      reason: 'closed-by-plugin',
    })
    assert.deepEqual(await expectDownlink(attached, 'closed companion'), {
      kind: 'closed',
      reason: 'closed-by-plugin',
    })
  } finally {
    await harness.dispose()
  }
})

test('the 64-entry watch queue bound also fails closed for lifecycle control events and releases the quota', async () => {
  const harness = await createHarness()
  try {
    const owner = harness.ownerPeer()
    const companion = harness.ownerPeer()
    const channelId = await openChannel(harness, owner)
    const watch = await startWatch(harness, channelId, owner)
    const attached = await attach(harness, channelId, companion)
    assert.deepEqual(await expectUplink(watch, 'attached before fill'), {
      kind: 'attached',
      width: 80,
      height: 22,
    })
    for (let index = 0; index < 64; index += 1) {
      assert.deepEqual(
        await harness.call('sendInput', {
          channelId,
          event: {
            kind: 'key',
            key: { key: String.fromCharCode(97 + (index % 26)), ctrl: false, alt: false, shift: false, super: false },
          },
        }, companion),
        { ok: true },
      )
    }
    await attached.close()
    await assert.rejects(() => watch.nextRaw(), /overflow/u)
    assert.deepEqual(
      await harness.call('closeChannel', { channelId, reason: 'closed-by-plugin' }, owner),
      { ok: true },
    )
    for (let index = 0; index < 16; index += 1) await openChannel(harness, owner)
    assert.deepEqual(
      await harness.call('openChannel', { spec: openSpec() }, owner),
      { ok: false, code: 'channel-limit-exceeded' },
    )
  } finally {
    await harness.dispose()
  }
})
