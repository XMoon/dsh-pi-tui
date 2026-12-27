/**
 * Contract, strict-codec and real-Gateway roundtrip checks for the private
 * `piTuiCompanionPanel` relay.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/pi-tui-companion-panel-contract
 */

import { hostConnection } from '../../support/host-connection.ts'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { remoteErrorOf, type PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { createRemoteApplicationHostFixture } from '../../support/remote-application-fixture.ts'
import { createRemoteHostRuntime } from '../../support/m3-inprocess/host-runtime.ts'
import { testLifecycle } from '../../support/temp-lifecycle.ts'
import {
  PI_TUI_COMPANION_PANEL_CLIENT_CONTRIBUTION,
  PI_TUI_COMPANION_PANEL_NAMESPACE,
  PI_TUI_COMPANION_PANEL_WATCH_EVENTS,
  parseCompanionPanelDownlinkEvent,
  parseCompanionPanelUplinkEvent,
  validateWireInputEvent,
  type CompanionPanelOpenSpec,
} from '../../../src/runtime/remote/pi-tui-companion-panel-contract.ts'
import type { ExtensionView } from '../../../src/extension/public-types.ts'

interface Wire {
  readonly host: Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>
  readonly gateway: Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>['ctx']['typertGateway']
  ownerPeer(): PeerScope
  call(method: string, args: Record<string, unknown>, peer: PeerScope, signal?: AbortSignal): Promise<unknown>
  stream(method: string, args: Record<string, unknown>, peer: PeerScope, signal?: AbortSignal): Promise<AsyncIterable<unknown>>
  dispose(): Promise<void>
}

async function wireHost(life: ReturnType<typeof testLifecycle>): Promise<Wire> {
  const host = await createRemoteApplicationHostFixture(life, 'companion-panel-contract')
  const runtime = await createRemoteHostRuntime(host.ctx)
  const peers: PeerScope[] = []
  const gateway = host.ctx.typertGateway
  return {
    host,
    gateway,
    ownerPeer: () => {
      const peer = hostConnection(host.ctx).createPeer({ principal: { kind: 'owner' } })
      peers.push(peer)
      return peer
    },
    call: async (method, args, peer, signal = new AbortController().signal) =>
      await gateway.invoke({ namespace: PI_TUI_COMPANION_PANEL_NAMESPACE, method, args, peer, signal }),
    stream: async (method, args, peer, signal = new AbortController().signal) =>
      await gateway.stream({ namespace: PI_TUI_COMPANION_PANEL_NAMESPACE, method, args, peer, signal }),
    dispose: async () => {
      for (const peer of peers) await peer.dispose()
      await runtime.dispose()
      await host.dispose()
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

function textView(text: string): ExtensionView {
  return { kind: 'text', spans: [{ text }] }
}

async function openChannel(wire: Wire, peer: PeerScope, spec: CompanionPanelOpenSpec = openSpec()): Promise<string> {
  const result = await wire.call('openChannel', { spec }, peer) as { readonly ok: true; readonly channelId: string }
  assert.equal(result.ok, true)
  assert.match(result.channelId, /^[0-9a-f]{32}$/u)
  return result.channelId
}

function gatewayCodeOf(error: unknown): string | undefined {
  return (error as { readonly code?: string } | null)?.code
}

test('RAW stream parsers accept exact valid frames and reject malformed or extra fields', () => {
  assert.deepEqual(parseCompanionPanelDownlinkEvent({
    kind: 'frame',
    seq: 1,
    frame: { kind: 'text', spans: [{ text: 'hello', tone: 'primary' }], ignored: true },
    title: 'Title',
    themeTone: 'light',
  }), {
    kind: 'frame',
    seq: 1,
    frame: { kind: 'text', spans: [{ text: 'hello', tone: 'primary' }] },
    title: 'Title',
    themeTone: 'light',
  })
  assert.deepEqual(parseCompanionPanelDownlinkEvent({
    kind: 'closed',
    reason: 'owner-disconnected',
  }), { kind: 'closed', reason: 'owner-disconnected' })
  assert.equal(parseCompanionPanelDownlinkEvent({
    kind: 'frame',
    seq: 1,
    frame: { kind: 'bogus' },
  }), undefined)
  assert.equal(parseCompanionPanelDownlinkEvent({
    kind: 'frame',
    seq: 0,
    frame: textView('bad seq'),
  }), undefined)
  assert.equal(parseCompanionPanelDownlinkEvent({
    kind: 'frame',
    seq: 1,
    frame: textView('extra'),
    extra: true,
  }), undefined)
  assert.equal(parseCompanionPanelDownlinkEvent({ kind: 'rejected', code: 'nope' }), undefined)

  assert.deepEqual(parseCompanionPanelUplinkEvent({
    kind: 'attached',
    width: 80,
    height: 22,
  }), { kind: 'attached', width: 80, height: 22 })
  assert.deepEqual(parseCompanionPanelUplinkEvent({
    kind: 'input',
    event: { kind: 'key', key: { key: 'u', ctrl: false, alt: false, shift: false, super: false } },
  }), {
    kind: 'input',
    event: { kind: 'key', key: { key: 'u', ctrl: false, alt: false, shift: false, super: false } },
  })
  assert.deepEqual(parseCompanionPanelUplinkEvent({ kind: 'detached' }), { kind: 'detached' })
  assert.deepEqual(parseCompanionPanelUplinkEvent({ kind: 'closed', reason: 'companion-closed' }), {
    kind: 'closed',
    reason: 'companion-closed',
  })
  assert.equal(parseCompanionPanelUplinkEvent({ kind: 'attached', width: 0, height: 22 }), undefined)
  assert.equal(parseCompanionPanelUplinkEvent({ kind: 'attached', width: 80, height: 22, extra: 1 }), undefined)
  assert.equal(parseCompanionPanelUplinkEvent({
    kind: 'input',
    event: { kind: 'key', key: { key: 'u', ctrl: false, alt: false, shift: false, super: false, extra: true } },
  }), undefined)
  assert.equal(parseCompanionPanelUplinkEvent({
    kind: 'input',
    event: { kind: 'key', key: { key: 'u', ctrl: 'false', alt: false, shift: false, super: false } },
  }), undefined)
})

test('wire input validation enforces NormalizedKey fields and the 16 KiB text ceiling', () => {
  assert.deepEqual(validateWireInputEvent({ kind: 'text', text: 'ok' }), { kind: 'text', text: 'ok' })
  assert.deepEqual(validateWireInputEvent({ kind: 'paste', text: 'paste' }), { kind: 'paste', text: 'paste' })
  assert.deepEqual(validateWireInputEvent({ kind: 'resize', width: 100, height: 30 }), {
    kind: 'resize',
    width: 100,
    height: 30,
  })
  assert.throws(() => validateWireInputEvent({ kind: 'text', text: 'x'.repeat(16 * 1024 + 1) }), /16|exceeds/u)
  assert.throws(() => validateWireInputEvent({ kind: 'paste', text: 'x'.repeat(16 * 1024 + 1) }), /16|exceeds/u)
  assert.throws(() => validateWireInputEvent({ kind: 'key', key: { key: '', ctrl: false, alt: false, shift: false, super: false } }))
  assert.throws(() => validateWireInputEvent({ kind: 'key', key: { key: 'u', ctrl: false, alt: false, shift: false } }))
  assert.throws(() => validateWireInputEvent({ kind: 'resize', width: 0, height: 10 }))
  assert.throws(() => validateWireInputEvent({ kind: 'resize', width: 10, height: 10, extra: true }))
  assert.equal(validateWireInputEvent({ kind: 'text', text: 'x'.repeat(16 * 1024) }).kind, 'text')
})

test('the companion minimal contribution mounts only its own three descriptors', () => {
  assert.deepEqual(
    PI_TUI_COMPANION_PANEL_CLIENT_CONTRIBUTION.descriptors.map(descriptor => descriptor.method),
    ['attachCompanion', 'sendInput', 'closeChannel'],
  )
  assert.equal(PI_TUI_COMPANION_PANEL_CLIENT_CONTRIBUTION.package, '@xmoon76/dsh-pi-tui')
  const watch = PI_TUI_COMPANION_PANEL_WATCH_EVENTS
  assert.equal(watch.mode, 'stream')
  assert.equal(watch.parameters[0]?.codec.mode, 'strict')
})

test('Gateway accepts the five positional publish arguments with explicit undefined and applies strict codecs', { timeout: 60_000 }, async (t) => {
  const wire = await wireHost(testLifecycle({ after: t.onTestFinished }))
  try {
    const owner = wire.ownerPeer()
    const channelId = await openChannel(wire, owner)
    const view = textView('first')

    assert.deepEqual(
      await wire.call('publishFrame', {
        channelId,
        seq: 1,
        frame: view,
        title: undefined,
        themeTone: undefined,
      }, owner),
      { ok: true, accepted: true },
    )
    assert.deepEqual(
      await wire.call('publishFrame', {
        channelId,
        seq: 2,
        frame: textView('second'),
      }, owner),
      { ok: true, accepted: true },
    )
    assert.deepEqual(
      await wire.call('publishFrame', {
        channelId,
        seq: 1,
        frame: textView('stale'),
        title: 'Stale',
        themeTone: 'light',
      }, owner),
      { ok: true, accepted: false },
    )

    await assert.rejects(
      () => wire.call('publishFrame', { channelId, seq: 3, title: 'missing frame', themeTone: 'dark' }, owner),
      error => gatewayCodeOf(error) === 'gateway/arguments-invalid',
    )
    await assert.rejects(
      () => wire.call('openChannel', {}, owner),
      error => gatewayCodeOf(error) === 'gateway/arguments-invalid',
    )
    await assert.rejects(
      () => wire.call('publishFrame', { channelId, seq: 3n, frame: view, title: 'x', themeTone: 'dark' }, owner),
      error => gatewayCodeOf(error) === 'gateway/input-invalid',
    )
    const cyclic: { kind: 'stack'; direction: 'vertical'; children: unknown[] } = {
      kind: 'stack',
      direction: 'vertical',
      children: [],
    }
    cyclic.children.push(cyclic)
    await assert.rejects(
      () => wire.call('publishFrame', { channelId, seq: 3, frame: cyclic, title: 'x', themeTone: 'dark' }, owner),
      error => gatewayCodeOf(error) === 'gateway/input-invalid',
    )
    await assert.rejects(
      () => wire.call('publishFrame', { channelId, seq: 3, frame: { kind: 'bogus' }, title: 'x', themeTone: 'dark' }, owner),
      error => gatewayCodeOf(error) === 'gateway/input-invalid',
    )
    await assert.rejects(
      () => wire.call('publishFrame', {
        channelId,
        seq: 3,
        frame: { kind: 'markdown', markdown: 'x'.repeat(128 * 1024 + 1) },
        title: 'x',
        themeTone: 'dark',
      }, owner),
      error => gatewayCodeOf(error) === 'gateway/input-invalid',
    )
    await assert.rejects(
      () => wire.call('publishFrame', { channelId, seq: 3, frame: view, title: 'x'.repeat(257), themeTone: 'dark' }, owner),
      error => gatewayCodeOf(error) === 'gateway/input-invalid',
    )
    await assert.rejects(
      () => wire.call('sendInput', {
        channelId,
        event: { kind: 'key', key: { key: 'u', ctrl: false, alt: false, shift: false, super: false, extra: 1 } },
      }, owner),
      error => gatewayCodeOf(error) === 'gateway/input-invalid',
    )
    await assert.rejects(
      () => wire.call('sendInput', { channelId, event: { kind: 'text', text: 'x'.repeat(16 * 1024 + 1) } }, owner),
      error => gatewayCodeOf(error) === 'gateway/input-invalid',
    )
    await assert.rejects(
      () => wire.call('sendInput', { channelId, event: { kind: 'text', text: 1n } }, owner),
      error => gatewayCodeOf(error) === 'gateway/input-invalid',
    )
    await assert.rejects(
      () => wire.call('closeChannel', { channelId, reason: 'made-up' }, owner),
      error => gatewayCodeOf(error) === 'gateway/input-invalid',
    )
  } finally {
    await wire.dispose()
  }
})

test('Gateway preserves companion-panel RemoteError codes across cross-peer and duplicate-watch refusals', { timeout: 60_000 }, async (t) => {
  const wire = await wireHost(testLifecycle({ after: t.onTestFinished }))
  try {
    const owner = wire.ownerPeer()
    const otherOwner = wire.ownerPeer()
    const channelId = await openChannel(wire, owner)

    await assert.rejects(
      () => wire.stream('watchEvents', { channelId }, otherOwner),
      error => {
        const failure = remoteErrorOf(error)
        return failure?.code === 'companion-panel/not-owner'
          && (failure.details as { readonly channelId?: string }).channelId === channelId
      },
    )

    const controller = new AbortController()
    const first = await wire.stream('watchEvents', { channelId }, owner, controller.signal)
    const iterator = first[Symbol.asyncIterator]()
    const pending = iterator.next()
    await assert.rejects(
      () => wire.stream('watchEvents', { channelId }, owner),
      error => {
        const failure = remoteErrorOf(error)
        return failure?.code === 'companion-panel/already-watching'
          && (failure.details as { readonly channelId?: string }).channelId === channelId
      },
    )
    controller.abort()
    await assert.rejects(() => pending, error => gatewayCodeOf(error) === 'gateway/cancelled')
  } finally {
    await wire.dispose()
  }
})
