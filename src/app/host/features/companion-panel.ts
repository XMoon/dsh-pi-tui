/**
 * The private `piTuiCompanionPanel` Host service: an Owner-only, bounded,
 * non-persistent frame relay between the main Client and a companion panel
 * renderer process. The Host keeps only in-memory channel state (latest
 * sanitized frame, bounded uplink queue and attachment timers); it never
 * persists view frames or loads plugin code into the companion process.
 *
 * @module @xmoon76/dsh-pi-tui/app/host/features/companion-panel
 */

import { randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { RemoteError, TypertRemoteService, type RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import type { ExtensionView } from '../../../extension/public-types.ts'
import {
  PI_TUI_COMPANION_PANEL_HOST_ATTACH_TTL_MS,
  PI_TUI_COMPANION_PANEL_HOST_ORPHAN_CLEANUP_MS,
  PI_TUI_COMPANION_PANEL_MAX_CHANNELS_PER_PEER,
  PI_TUI_COMPANION_PANEL_NAMESPACE,
  PI_TUI_COMPANION_PANEL_WATCH_QUEUE_LIMIT,
  type CompanionPanelCloseReason,
  type CompanionPanelDownlinkEvent,
  type CompanionPanelOpenResult,
  type CompanionPanelOpenSpec,
  type CompanionPanelPublishResult,
  type CompanionPanelSendInputResult,
  type CompanionPanelUplinkEvent,
  type CompanionPanelViewport,
  type CompanionPanelWireInputEvent,
} from '../../../runtime/remote/pi-tui-companion-panel-contract.ts'

export interface PiTuiCompanionPanelHostOptions {
  readonly hostAttachTtlMs?: number
  readonly hostOrphanCleanupMs?: number
}

interface ChannelRecord {
  readonly channelId: string
  readonly ownerPeerId: string
  readonly panelId: string
  readonly title: string
  readonly slotClass: 'readonly-inspector' | 'interactive'
  latestSeq: number
  latestFrame: ExtensionView | undefined
  latestTitle: string | undefined
  latestThemeTone: 'dark' | 'light' | undefined
  readonly watchQueue: CompanionPanelUplinkEvent[]
  watchActive: boolean
  watchOverflowError: Error | undefined
  watchWake: (() => void) | undefined
  attachedCompanionPeerId: string | undefined
  attachedViewport: CompanionPanelViewport | undefined
  companionWake: (() => void) | undefined
  attachTimer: ReturnType<typeof setTimeout> | undefined
  orphanTimer: ReturnType<typeof setTimeout> | undefined
  closed: boolean
  closedReason: CompanionPanelCloseReason | undefined
}

function addPeerChannel(map: Map<string, Set<string>>, peerId: string, channelId: string): void {
  let set = map.get(peerId)
  if (set === undefined) {
    set = new Set<string>()
    map.set(peerId, set)
  }
  set.add(channelId)
}

function removePeerChannel(map: Map<string, Set<string>>, peerId: string, channelId: string): void {
  const set = map.get(peerId)
  if (set === undefined) return
  set.delete(channelId)
  if (set.size === 0) map.delete(peerId)
}

function wakeCallback(callback: (() => void) | undefined): void {
  callback?.()
}

function waitForWake(
  signal: AbortSignal,
  setWake: (wake: (() => void) | undefined) => void,
): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    if (signal.aborted) {
      resolve(false)
      return
    }
    let settled = false
    const finish = (woken: boolean): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      setWake(undefined)
      resolve(woken)
    }
    const onAbort = (): void => { finish(false) }
    setWake(() => { finish(true) })
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * One instance per built-in Host Runtime. Every channel, timer and peer
 * registration is in-memory and leaves with the owning fiber.
 */
export class PiTuiCompanionPanelHostService extends TypertRemoteService {
  static readonly inject = ['typert']

  private readonly options: PiTuiCompanionPanelHostOptions
  private readonly lifecycle = new AbortController()
  private readonly channels = new Map<string, ChannelRecord>()
  private readonly ownerChannels = new Map<string, Set<string>>()
  private readonly companionChannels = new Map<string, Set<string>>()
  private readonly observedPeers = new Set<string>()
  private disposed = false

  constructor(ctx: Context, options: PiTuiCompanionPanelHostOptions = {}) {
    super(ctx, PI_TUI_COMPANION_PANEL_NAMESPACE)
    this.options = options
    ctx.effect(() => () => { this.shutdown() }, 'pi-tui-companion-panel')
  }

  private get hostAttachTtlMs(): number {
    return this.options.hostAttachTtlMs ?? PI_TUI_COMPANION_PANEL_HOST_ATTACH_TTL_MS
  }

  private get hostOrphanCleanupMs(): number {
    return this.options.hostOrphanCleanupMs ?? PI_TUI_COMPANION_PANEL_HOST_ORPHAN_CLEANUP_MS
  }

  private isOwnerCurrent(
    invocation: RemoteInvocation | undefined,
    signal: AbortSignal,
  ): boolean {
    if (this.disposed || this.lifecycle.signal.aborted) return false
    if (invocation === undefined) return false
    if (invocation.peer.principal.kind !== 'owner') return false
    return !signal.aborted && !invocation.signal.aborted && !invocation.peer.signal.aborted
  }

  /** Register one disconnect cleanup per connected Owner Peer. */
  private observePeer(invocation: RemoteInvocation): void {
    const peerId = invocation.peer.id
    if (this.observedPeers.has(peerId)) return
    this.observedPeers.add(peerId)
    invocation.peer.ctx.effect(() => () => {
      this.observedPeers.delete(peerId)
      this.disconnectPeer(peerId)
    }, 'pi-tui-companion-panel-peer')
  }

  private disconnectPeer(peerId: string): void {
    const owned = [...(this.ownerChannels.get(peerId) ?? [])]
    for (const channelId of owned) {
      const record = this.channels.get(channelId)
      if (record !== undefined) this.closeRecord(record, 'owner-disconnected')
    }
    const companions = [...(this.companionChannels.get(peerId) ?? [])]
    for (const channelId of companions) {
      const record = this.channels.get(channelId)
      if (record !== undefined) this.detachCompanion(record, peerId)
    }
    this.ownerChannels.delete(peerId)
    this.companionChannels.delete(peerId)
  }

  private wakeWatch(record: ChannelRecord): void {
    const wake = record.watchWake
    record.watchWake = undefined
    wakeCallback(wake)
  }

  private wakeCompanion(record: ChannelRecord): void {
    const wake = record.companionWake
    record.companionWake = undefined
    wakeCallback(wake)
  }

  private enqueueWatchControl(record: ChannelRecord, event: CompanionPanelUplinkEvent): boolean {
    if (record.closed) return true
    if (record.watchQueue.length >= PI_TUI_COMPANION_PANEL_WATCH_QUEUE_LIMIT) return false
    record.watchQueue.push(event)
    this.wakeWatch(record)
    return true
  }

  private failWatchQueueOverflow(record: ChannelRecord, error: Error): Error {
    record.watchOverflowError = error
    this.closeRecord(record, 'companion-closed')
    this.wakeWatch(record)
    return error
  }

  private enqueueWatchInput(record: ChannelRecord, event: CompanionPanelWireInputEvent): boolean {
    const tail = record.watchQueue[record.watchQueue.length - 1]
    if (
      tail?.kind === 'input'
      && tail.event.kind === 'resize'
      && event.kind === 'resize'
    ) {
      record.watchQueue[record.watchQueue.length - 1] = { kind: 'input', event }
      this.wakeWatch(record)
      return true
    }
    if (record.watchQueue.length >= PI_TUI_COMPANION_PANEL_WATCH_QUEUE_LIMIT) return false
    record.watchQueue.push({ kind: 'input', event })
    this.wakeWatch(record)
    return true
  }

  private startOrphanTimer(record: ChannelRecord): void {
    if (record.orphanTimer !== undefined) clearTimeout(record.orphanTimer)
    record.orphanTimer = setTimeout(() => {
      record.orphanTimer = undefined
      if (!record.closed) this.closeRecord(record, 'companion-closed')
    }, Math.max(0, this.hostOrphanCleanupMs))
  }

  private clearTimers(record: ChannelRecord): void {
    if (record.attachTimer !== undefined) {
      clearTimeout(record.attachTimer)
      record.attachTimer = undefined
    }
    if (record.orphanTimer !== undefined) {
      clearTimeout(record.orphanTimer)
      record.orphanTimer = undefined
    }
  }

  private detachCompanion(record: ChannelRecord, companionPeerId: string): void {
    if (record.closed || record.attachedCompanionPeerId !== companionPeerId) return
    record.attachedCompanionPeerId = undefined
    record.attachedViewport = undefined
    removePeerChannel(this.companionChannels, companionPeerId, record.channelId)
    if (!this.enqueueWatchControl(record, { kind: 'detached' })) {
      this.failWatchQueueOverflow(record, new Error('companion panel watch queue overflow'))
      return
    }
    this.startOrphanTimer(record)
    this.wakeCompanion(record)
  }

  private closeRecord(record: ChannelRecord, reason: CompanionPanelCloseReason): void {
    if (record.closed) return
    record.closed = true
    record.closedReason = reason
    this.clearTimers(record)
    if (this.channels.get(record.channelId) === record) this.channels.delete(record.channelId)
    removePeerChannel(this.ownerChannels, record.ownerPeerId, record.channelId)
    if (record.attachedCompanionPeerId !== undefined) {
      removePeerChannel(this.companionChannels, record.attachedCompanionPeerId, record.channelId)
      record.attachedCompanionPeerId = undefined
      record.attachedViewport = undefined
    }
    this.wakeWatch(record)
    this.wakeCompanion(record)
  }

  async openChannel(
    spec: CompanionPanelOpenSpec,
    signal: AbortSignal,
  ): Promise<CompanionPanelOpenResult> {
    const invocation = this.ctx.invocation
    if (!this.isOwnerCurrent(invocation, signal) || invocation === undefined) {
      return { ok: false, code: 'unauthorized' }
    }
    const peerId = invocation.peer.id
    const ownSet = this.ownerChannels.get(peerId)
    if ((ownSet?.size ?? 0) >= PI_TUI_COMPANION_PANEL_MAX_CHANNELS_PER_PEER) {
      return { ok: false, code: 'channel-limit-exceeded' }
    }
    let channelId: string
    do {
      channelId = randomBytes(16).toString('hex')
    } while (this.channels.has(channelId))
    const record: ChannelRecord = {
      channelId,
      ownerPeerId: peerId,
      panelId: spec.panelId,
      title: spec.title,
      slotClass: spec.slotClass,
      latestSeq: 0,
      latestFrame: undefined,
      latestTitle: undefined,
      latestThemeTone: undefined,
      watchQueue: [],
      watchActive: false,
      watchOverflowError: undefined,
      watchWake: undefined,
      attachedCompanionPeerId: undefined,
      attachedViewport: undefined,
      companionWake: undefined,
      attachTimer: undefined,
      orphanTimer: undefined,
      closed: false,
      closedReason: undefined,
    }
    this.channels.set(channelId, record)
    addPeerChannel(this.ownerChannels, peerId, channelId)
    this.observePeer(invocation)
    record.attachTimer = setTimeout(() => {
      record.attachTimer = undefined
      if (!record.closed && record.attachedCompanionPeerId === undefined) {
        this.closeRecord(record, 'attach-timeout')
      }
    }, Math.max(0, this.hostAttachTtlMs))
    return { ok: true, channelId }
  }

  watchEvents(channelId: string, signal: AbortSignal): AsyncIterable<CompanionPanelUplinkEvent> {
    const invocation = this.ctx.invocation
    if (!this.isOwnerCurrent(invocation, signal) || invocation === undefined) {
      return (async function* (): AsyncGenerator<CompanionPanelUplinkEvent> {})()
    }
    const record = this.channels.get(channelId)
    if (record === undefined) {
      return (async function* (): AsyncGenerator<CompanionPanelUplinkEvent> {})()
    }
    if (record.ownerPeerId !== invocation.peer.id) {
      throw new RemoteError(
        'companion-panel/not-owner',
        'piTuiCompanionPanel watchEvents: the calling peer does not own this channel',
        { channelId },
      )
    }
    if (record.watchActive) {
      throw new RemoteError(
        'companion-panel/already-watching',
        'piTuiCompanionPanel watchEvents: this channel already has an active watcher',
        { channelId },
      )
    }
    record.watchActive = true
    this.observePeer(invocation)
    const attachedSnapshot = record.attachedViewport === undefined
      ? undefined
      : {
          kind: 'attached' as const,
          width: record.attachedViewport.width,
          height: record.attachedViewport.height,
        }
    return this.iterateWatchEvents(record, invocation, signal, attachedSnapshot)
  }

  private async *iterateWatchEvents(
    record: ChannelRecord,
    invocation: RemoteInvocation,
    signal: AbortSignal,
    attachedSnapshot: { readonly kind: 'attached'; readonly width: number; readonly height: number } | undefined,
  ): AsyncGenerator<CompanionPanelUplinkEvent> {
    const lifetime = AbortSignal.any([signal, invocation.signal, invocation.peer.signal, this.lifecycle.signal])
    try {
      if (
        attachedSnapshot !== undefined
        && !record.watchQueue.some(event => event.kind === 'attached')
      ) {
        yield attachedSnapshot
      }
      for (;;) {
        if (record.watchOverflowError !== undefined) throw record.watchOverflowError
        const next = record.watchQueue.shift()
        if (next !== undefined) {
          yield next
          continue
        }
        if (record.closed) {
          yield { kind: 'closed', reason: record.closedReason ?? 'owner-disconnected' }
          return
        }
        const woke = await waitForWake(lifetime, wake => { record.watchWake = wake })
        if (!woke) return
      }
    } finally {
      if (record.watchActive) record.watchActive = false
      record.watchWake = undefined
    }
  }

  attachCompanion(
    channelId: string,
    initialViewport: CompanionPanelViewport,
    signal: AbortSignal,
  ): AsyncIterable<CompanionPanelDownlinkEvent> {
    const invocation = this.ctx.invocation
    if (!this.isOwnerCurrent(invocation, signal) || invocation === undefined) {
      return (async function* (): AsyncGenerator<CompanionPanelDownlinkEvent> {})()
    }
    const record = this.channels.get(channelId)
    if (record === undefined) {
      return (async function* (): AsyncGenerator<CompanionPanelDownlinkEvent> {
        yield { kind: 'rejected', code: 'channel-not-found' }
      })()
    }
    if (record.attachedCompanionPeerId !== undefined) {
      return (async function* (): AsyncGenerator<CompanionPanelDownlinkEvent> {
        yield { kind: 'rejected', code: 'channel-already-attached' }
      })()
    }
    const peerId = invocation.peer.id
    record.attachedCompanionPeerId = peerId
    record.attachedViewport = { width: initialViewport.width, height: initialViewport.height }
    if (record.attachTimer !== undefined) {
      clearTimeout(record.attachTimer)
      record.attachTimer = undefined
    }
    if (record.orphanTimer !== undefined) {
      clearTimeout(record.orphanTimer)
      record.orphanTimer = undefined
    }
    addPeerChannel(this.companionChannels, peerId, channelId)
    this.observePeer(invocation)
    if (!this.enqueueWatchControl(record, {
      kind: 'attached',
      width: initialViewport.width,
      height: initialViewport.height,
    })) {
      this.failWatchQueueOverflow(record, new Error('companion panel watch queue overflow'))
    }
    return this.iterateCompanion(record, invocation, signal)
  }

  private async *iterateCompanion(
    record: ChannelRecord,
    invocation: RemoteInvocation,
    signal: AbortSignal,
  ): AsyncGenerator<CompanionPanelDownlinkEvent> {
    const lifetime = AbortSignal.any([signal, invocation.signal, invocation.peer.signal, this.lifecycle.signal])
    let sentSeq = 0
    try {
      for (;;) {
        if (record.latestFrame !== undefined && record.latestSeq > sentSeq) {
          sentSeq = record.latestSeq
          yield {
            kind: 'frame',
            seq: sentSeq,
            frame: record.latestFrame,
            ...(record.latestTitle === undefined ? {} : { title: record.latestTitle }),
            ...(record.latestThemeTone === undefined ? {} : { themeTone: record.latestThemeTone }),
          }
          continue
        }
        if (record.closed) {
          yield { kind: 'closed', reason: record.closedReason ?? 'owner-disconnected' }
          return
        }
        const woke = await waitForWake(lifetime, wake => { record.companionWake = wake })
        if (!woke) return
      }
    } finally {
      record.companionWake = undefined
      if (!record.closed && record.attachedCompanionPeerId === invocation.peer.id) {
        this.detachCompanion(record, invocation.peer.id)
      }
    }
  }

  async publishFrame(
    channelId: string,
    seq: number,
    frame: ExtensionView,
    title: string | undefined,
    themeTone: 'dark' | 'light' | undefined,
    signal: AbortSignal,
  ): Promise<CompanionPanelPublishResult> {
    const invocation = this.ctx.invocation
    if (!this.isOwnerCurrent(invocation, signal) || invocation === undefined) {
      return { ok: false, code: 'not-owner' }
    }
    const record = this.channels.get(channelId)
    if (record === undefined) return { ok: false, code: 'channel-not-found' }
    if (record.ownerPeerId !== invocation.peer.id) return { ok: false, code: 'not-owner' }
    if (seq <= record.latestSeq) return { ok: true, accepted: false }
    record.latestSeq = seq
    record.latestFrame = frame
    if (title !== undefined) record.latestTitle = title
    if (themeTone !== undefined) record.latestThemeTone = themeTone
    this.wakeCompanion(record)
    return { ok: true, accepted: true }
  }

  async sendInput(
    channelId: string,
    event: CompanionPanelWireInputEvent,
    signal: AbortSignal,
  ): Promise<CompanionPanelSendInputResult> {
    const invocation = this.ctx.invocation
    if (!this.isOwnerCurrent(invocation, signal) || invocation === undefined) {
      return { ok: false, code: 'not-attached-companion' }
    }
    const record = this.channels.get(channelId)
    if (record === undefined) return { ok: false, code: 'channel-not-found' }
    if (record.attachedCompanionPeerId !== invocation.peer.id) {
      return { ok: false, code: 'not-attached-companion' }
    }
    if (!this.enqueueWatchInput(record, event)) {
      throw this.failWatchQueueOverflow(record, new Error('companion panel input queue overflow'))
    }
    return { ok: true }
  }

  async closeChannel(
    channelId: string,
    reason: CompanionPanelCloseReason,
    signal: AbortSignal,
  ): Promise<{ readonly ok: true }> {
    const invocation = this.ctx.invocation
    if (!this.isOwnerCurrent(invocation, signal) || invocation === undefined) return { ok: true }
    const record = this.channels.get(channelId)
    if (record === undefined) return { ok: true }
    const peerId = invocation.peer.id
    const isOwner = record.ownerPeerId === peerId
    const isAttachedCompanion = record.attachedCompanionPeerId === peerId
    if (!isOwner && !isAttachedCompanion) return { ok: true }
    const effectiveReason: CompanionPanelCloseReason = isOwner ? reason : 'companion-closed'
    this.closeRecord(record, effectiveReason)
    return { ok: true }
  }

  private shutdown(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifecycle.abort()
    for (const record of [...this.channels.values()]) {
      this.closeRecord(record, 'owner-disconnected')
    }
    this.channels.clear()
    this.ownerChannels.clear()
    this.companionChannels.clear()
    this.observedPeers.clear()
  }
}
