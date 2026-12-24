/**
 * Companion plugin-panel renderer host: TTY admission, theme bootstrap,
 * downlink validation/rendering, input ordering and resize, pointer journey,
 * disconnect notices, local close and cleanup.
 *
 * @module @xmoon76/dsh-pi-tui/app/bootstrap/companion-plugin-panel-host
 */

import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { visibleWidth } from '@xmoon76/pi-tui'
import {
  runCompanionPluginPanelHost,
  type CompanionPluginPanelHostOptions,
} from '../../../src/app/bootstrap/companion-plugin-panel-host.ts'
import type {
  RemoteCompanionPanelCapability,
  RemoteCompanionPanelStream,
} from '../../../src/app/application-runtime.ts'
import { darkColors, lightColors } from '../../../src/domain/display/theme.ts'
import {
  computeBodyHeight,
  ScrollableExtensionViewShell,
} from '../../../src/tui/components/scrollable-extension-view.ts'
import { COMPANION_PANEL_CLOSE_LABEL } from '../../../src/tui/keybindings/hints.ts'
import { currentPalette, setTheme } from '../../../src/tui/theme/runtime.ts'
import { VirtualTerminal } from '../../support/virtual-terminal.ts'
import type { ExtensionView } from '../../../src/extension/public-types.ts'

const CHANNEL_ID = '0123456789abcdef0123456789abcdef'

const diagLifecycle = vi.hoisted(() => ({ created: 0, disposed: 0 }))
vi.mock('../../../src/runtime/process/diagnostics.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/runtime/process/diagnostics.ts')>()
  return {
    ...actual,
    createDiag: (...args: Parameters<typeof actual.createDiag>) => {
      diagLifecycle.created += 1
      const diag = actual.createDiag(...args)
      return {
        ...diag,
        dispose: () => {
          diagLifecycle.disposed += 1
          diag.dispose()
        },
      }
    },
  }
})

class HostStdin {
  isTTY = true
  private readonly listeners = new Map<string, Set<() => void>>()
  on(event: 'end' | 'close', listener: () => void): unknown {
    let set = this.listeners.get(event)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener)
    return this
  }
  off(event: 'end' | 'close', listener: () => void): unknown {
    this.listeners.get(event)?.delete(listener)
    return this
  }
  emit(event: 'end' | 'close'): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener()
  }
  count(): number {
    let total = 0
    for (const set of this.listeners.values()) total += set.size
    return total
  }
}

interface TestDownlinkStream {
  readonly handle: RemoteCompanionPanelStream
  readonly push: (event: unknown) => void
  readonly end: () => void
  readonly fail: (error: unknown) => void
  readonly isDisposed: () => boolean
}

function createDownlinkStream(): TestDownlinkStream {
  type Item =
    | { readonly kind: 'value'; readonly value: unknown }
    | { readonly kind: 'done' }
    | { readonly kind: 'error'; readonly error: unknown }
  const items: Item[] = []
  let wake: (() => void) | undefined
  let disposed = false
  const notify = (): void => {
    const current = wake
    wake = undefined
    current?.()
  }
  const handle: RemoteCompanionPanelStream = {
    dispose: () => {
      if (disposed) return
      disposed = true
      notify()
    },
    [Symbol.asyncIterator]: () => ({
      next: async (): Promise<IteratorResult<unknown>> => {
        for (;;) {
          const next = items.shift()
          if (next !== undefined) {
            if (next.kind === 'value') return { done: false, value: next.value }
            if (next.kind === 'error') throw next.error
            return { done: true, value: undefined }
          }
          if (disposed) return { done: true, value: undefined }
          await new Promise<void>(resolve => { wake = resolve })
        }
      },
    }),
  }
  return {
    handle,
    push: (event) => {
      if (disposed) return
      items.push({ kind: 'value', value: event })
      notify()
    },
    end: () => {
      items.push({ kind: 'done' })
      notify()
    },
    fail: (error) => {
      items.push({ kind: 'error', error })
      notify()
    },
    isDisposed: () => disposed,
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function createRendererCapability(options: {
  readonly closeChannel?: (
    channelId: string,
    reason: string,
    signal?: AbortSignal,
  ) => Promise<Awaited<ReturnType<RemoteCompanionPanelCapability['closeChannel']>>>
  readonly sendInput?: (
    event: Parameters<RemoteCompanionPanelCapability['sendInput']>[1],
    callIndex: number,
  ) => Promise<Awaited<ReturnType<RemoteCompanionPanelCapability['sendInput']>>>
} = {}) {
  const stream = createDownlinkStream()
  const state = {
    attachCalls: [] as Array<{
      readonly channelId: string
      readonly initialViewport: { readonly width: number; readonly height: number }
      readonly signal?: AbortSignal
    }>,
    sendInputCalls: [] as Array<{
      readonly channelId: string
      readonly event: Parameters<RemoteCompanionPanelCapability['sendInput']>[1]
      readonly signal?: AbortSignal
    }>,
    closeChannelCalls: [] as Array<{
      readonly channelId: string
      readonly reason: string
      readonly signal?: AbortSignal
    }>,
  }
  const capability: RemoteCompanionPanelCapability = {
    openChannel: async () => { throw new Error('main-client-only method') },
    publishFrame: async () => { throw new Error('main-client-only method') },
    watchEvents: () => { throw new Error('main-client-only method') },
    attachCompanion: (channelId, initialViewport, signal) => {
      state.attachCalls.push({
        channelId,
        initialViewport: { width: initialViewport.width, height: initialViewport.height },
        ...(signal === undefined ? {} : { signal }),
      })
      return stream.handle
    },
    sendInput: async (channelId, event, signal) => {
      state.sendInputCalls.push({ channelId, event, ...(signal === undefined ? {} : { signal }) })
      if (options.sendInput !== undefined) return await options.sendInput(event, state.sendInputCalls.length)
      return { ok: true, value: { ok: true } }
    },
    closeChannel: async (channelId, reason, signal) => {
      state.closeChannelCalls.push({ channelId, reason, ...(signal === undefined ? {} : { signal }) })
      if (options.closeChannel !== undefined) return await options.closeChannel(channelId, reason, signal)
      return { ok: true, value: { ok: true } }
    },
  }
  return { capability, state, stream }
}

interface StartHostOptions {
  readonly vt?: VirtualTerminal
  readonly stdin?: HostStdin
  readonly isTTY?: boolean
  readonly theme?: 'dark' | 'light'
  readonly slotClass?: 'readonly-inspector' | 'interactive'
  readonly signal?: AbortSignal
  readonly connectTimeoutMs?: number
  readonly disconnectNoticeMs?: number
  readonly stderr?: { write(text: string): unknown }
}

function startHost(harness: ReturnType<typeof createRendererCapability>, options: StartHostOptions = {}) {
  const vt = options.vt ?? new VirtualTerminal(100, 30)
  const stdin = options.stdin ?? new HostStdin()
  const runnerOptions: CompanionPluginPanelHostOptions = {
    channelId: CHANNEL_ID,
    panelId: 'ext:acme/release-notes',
    title: 'Release notes',
    slotClass: options.slotClass ?? 'readonly-inspector',
    capability: harness.capability,
    terminal: vt,
    isTTY: options.isTTY ?? true,
    stdin,
    ...(options.theme === undefined ? {} : { theme: options.theme }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: options.connectTimeoutMs }),
    ...(options.disconnectNoticeMs === undefined ? {} : { disconnectNoticeMs: options.disconnectNoticeMs }),
    ...(options.stderr === undefined ? {} : { stderr: options.stderr }),
  }
  const pending = runCompanionPluginPanelHost(runnerOptions)
  return { vt, stdin, pending }
}

const textView = (text: string): ExtensionView => ({ kind: 'text', spans: [{ text }] })

function longView(count: number, prefix = 'line'): ExtensionView {
  return {
    kind: 'stack',
    direction: 'vertical',
    children: Array.from({ length: count }, (_, index) => ({
      kind: 'text' as const,
      spans: [{ text: `${prefix}-${String(index + 1).padStart(2, '0')}` }],
    })),
  }
}

const frameEvent = (
  seq: number,
  frame: ExtensionView,
  extra: { readonly title?: string; readonly themeTone?: 'dark' | 'light' } = {},
) => ({ kind: 'frame', seq, frame, ...extra })

function stripAnsi(line: string): string {
  return line.replace(/\x1b\[[0-9;]*m/gu, '')
}

function viewportText(vt: VirtualTerminal): string {
  return vt.getViewport().map(stripAnsi).join('\n')
}

afterEach(() => {
  vi.restoreAllMocks()
  setTheme('dark')
})

test('a non-TTY fails closed before attaching and a pre-aborted signal exits 0 without side effects', async () => {
  let stderr = ''
  const harness = createRendererCapability()
  assert.equal(await runCompanionPluginPanelHost({
    channelId: CHANNEL_ID,
    panelId: 'ext:acme/release-notes',
    title: 'Release notes',
    slotClass: 'readonly-inspector',
    capability: harness.capability,
    isTTY: false,
    stderr: { write: (text: string) => { stderr += text } },
  }), 1)
  assert.equal(stderr, 'companion plugin panel view requires an interactive TTY\n')
  assert.equal(harness.state.attachCalls.length, 0)
  assert.equal(harness.state.closeChannelCalls.length, 0)

  const vt = new VirtualTerminal(100, 30)
  const controller = new AbortController()
  controller.abort()
  assert.equal(await runCompanionPluginPanelHost({
    channelId: CHANNEL_ID,
    panelId: 'ext:acme/release-notes',
    title: 'Release notes',
    slotClass: 'readonly-inspector',
    capability: harness.capability,
    terminal: vt,
    isTTY: true,
    stdin: new HostStdin(),
    signal: controller.signal,
  }), 0)
  assert.equal(harness.state.attachCalls.length, 0)
  assert.equal(vt.writes.join(''), '')
})

test('renders Connecting…, attaches with the body viewport, applies live frames and themes, ignores malformed frames, and closes on q', async () => {
  const harness = createRendererCapability()
  const diagBefore = { ...diagLifecycle }
  const { vt, stdin, pending } = startHost(harness, {
    theme: 'light',
    slotClass: 'readonly-inspector',
  })
  try {
    await vt.waitForViewport(viewport => viewport.join('\n').includes('Connecting…'))
    assert.equal(harness.state.attachCalls.length, 1)
    const call = harness.state.attachCalls[0]!
    assert.equal(call.channelId, CHANNEL_ID)
    assert.deepEqual(call.initialViewport, {
      width: 100,
      height: computeBodyHeight(30).bodyHeight,
    })
    assert.equal(call.signal?.aborted, false)
    assert.equal(currentPalette, lightColors)

    harness.stream.push(frameEvent(1, textView('First body'), { title: 'First title' }))
    await vt.waitForViewport(viewport => {
      const text = viewport.join('\n')
      return text.includes('First body') && text.includes('First title')
    })
    assert.equal(currentPalette, lightColors)

    harness.stream.push({ kind: 'frame', seq: 2, frame: { kind: 'bogus' } })
    harness.stream.push({ kind: 'closed', reason: 'not-a-reason' })
    await vt.waitForRender()
    assert.ok(viewportText(vt).includes('First body'), 'malformed downlink frames are ignored')
    let settled = false
    void pending.then(() => { settled = true })
    await Promise.resolve()
    assert.equal(settled, false)

    harness.stream.push(frameEvent(3, textView('Second body'), {
      title: 'Second title',
      themeTone: 'dark',
    }))
    await vt.waitForViewport(viewport => {
      const text = viewport.join('\n')
      return text.includes('Second body') && text.includes('Second title')
    })
    assert.equal(currentPalette, darkColors)

    vt.sendInput('q')
    assert.equal(await pending, 0)
    assert.equal(harness.state.closeChannelCalls.length, 1)
    assert.equal(harness.state.closeChannelCalls[0]?.channelId, CHANNEL_ID)
    assert.equal(harness.state.closeChannelCalls[0]?.reason, 'companion-closed')
    assert.ok(harness.state.closeChannelCalls[0]?.signal instanceof AbortSignal)
    assert.equal(harness.stream.isDisposed(), true)
    assert.equal(stdin.count(), 0)
    assert.ok(vt.writes.join('').includes('\x1b[?1049l'), 'the alt screen is restored')
    assert.equal(diagLifecycle.created, diagBefore.created + 1)
    assert.equal(diagLifecycle.disposed, diagBefore.disposed + 1, 'the private diagnostics channel is disposed')
  } finally {
    if (!harness.stream.isDisposed()) vt.sendInput('q')
    await pending.catch(() => undefined)
  }
})

test('interactive panels forward Esc and Ctrl+C to onInput while Ctrl+] detaches and clears pending input', async () => {
  const firstSend = deferred<{ readonly ok: true; readonly value: { readonly ok: true } }>()
  const harness = createRendererCapability({
    sendInput: async (event, index) => {
      if (index === 1 && event.kind === 'key' && event.key.key === 'x') return await firstSend.promise
      return { ok: true, value: { ok: true } }
    },
  })
  const { vt, stdin, pending } = startHost(harness, { slotClass: 'interactive' })
  harness.stream.push(frameEvent(1, textView('Interactive body')))
  await vt.waitForViewport(viewport => viewport.join('\n').includes('Interactive body'))

  vt.sendInput('\x03')
  await vi.waitFor(() => assert.equal(harness.state.sendInputCalls.length, 1))
  assert.deepEqual(harness.state.sendInputCalls[0]?.event, {
    kind: 'key',
    key: { key: 'c', ctrl: true, alt: false, shift: false, super: false },
  })
  vt.sendInput('\x1b')
  await vi.waitFor(() => assert.equal(harness.state.sendInputCalls.length, 2))
  assert.deepEqual(harness.state.sendInputCalls[1]?.event, {
    kind: 'key',
    key: { key: 'escape', ctrl: false, alt: false, shift: false, super: false },
  })

  vt.sendInput('x')
  await vi.waitFor(() => assert.equal(harness.state.sendInputCalls.length, 3))
  vt.sendInput('y')
  vt.sendInput('\x1d')
  assert.equal(await pending, 0)
  assert.equal(harness.state.closeChannelCalls.length, 1)
  assert.equal(harness.state.closeChannelCalls[0]?.reason, 'companion-closed')
  assert.equal(harness.stream.isDisposed(), true)
  firstSend.resolve({ ok: true, value: { ok: true } })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(harness.state.sendInputCalls.length, 3, 'the pending input queue is cleared on local close')
  assert.equal(stdin.count(), 0)
})

test('the input pump serializes sends, merges tail-contiguous resizes from frame-painted resize, and stops on fatal refusal', async () => {
  const firstSend = deferred<{ readonly ok: true; readonly value: { readonly ok: true } }>()
  const calls: Array<{ readonly kind: string; readonly detail: string }> = []
  const harness = createRendererCapability({
    sendInput: async (event, index) => {
      if (event.kind === 'key') {
        calls.push({ kind: 'key', detail: event.key.key })
      } else if (event.kind === 'resize') {
        calls.push({ kind: 'resize', detail: `${event.width}x${event.height}` })
      } else {
        calls.push({ kind: event.kind, detail: '' })
      }
      if (index === 1) return await firstSend.promise
      if (index === 4) {
        return { ok: true, value: { ok: false, code: 'not-attached-companion' } }
      }
      return { ok: true, value: { ok: true } }
    },
  })
  const resizeOrder: string[] = []
  const originalReset = ScrollableExtensionViewShell.prototype.resetPointerGesture
  const originalNotify = ScrollableExtensionViewShell.prototype.notifyViewportResize
  vi.spyOn(ScrollableExtensionViewShell.prototype, 'resetPointerGesture').mockImplementation(function (this: ScrollableExtensionViewShell) {
    resizeOrder.push('reset')
    originalReset.call(this)
  })
  vi.spyOn(ScrollableExtensionViewShell.prototype, 'notifyViewportResize').mockImplementation(function (
    this: ScrollableExtensionViewShell,
    width: number,
    totalHeight: number,
  ) {
    resizeOrder.push(`notify:${width}x${totalHeight}`)
    originalNotify.call(this, width, totalHeight)
  })

  const { vt, pending } = startHost(harness, { slotClass: 'interactive' })
  harness.stream.push(frameEvent(1, textView('Input body')))
  await vt.waitForViewport(viewport => viewport.join('\n').includes('Input body'))

  vt.sendInput('a')
  await vi.waitFor(() => assert.equal(calls.length, 1))
  vt.sendInput('b')
  vt.resize(120, 40)
  await vt.waitForRender()
  vt.resize(130, 45)
  await vt.waitForRender()
  await vi.waitFor(() => assert.ok(resizeOrder.length >= 4))
  assert.deepEqual(resizeOrder.slice(0, 4), ['reset', 'notify:120x40', 'reset', 'notify:130x45'])
  assert.equal(calls.length, 1, 'later inputs wait behind the serialized send')

  firstSend.resolve({ ok: true, value: { ok: true } })
  await vi.waitFor(() => assert.equal(calls.length, 3))
  assert.deepEqual(calls, [
    { kind: 'key', detail: 'a' },
    { kind: 'key', detail: 'b' },
    { kind: 'resize', detail: '130x43' },
  ])

  vt.sendInput('c')
  await vi.waitFor(() => assert.equal(calls.length, 4))
  assert.deepEqual(calls[3], { kind: 'key', detail: 'c' })
  vt.sendInput('d')
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(calls.length, 4, 'a returned not-attached-companion clears queued input')
  vt.sendInput('e')
  await Promise.resolve()
  assert.equal(calls.length, 4, 'stopped input pump ignores further keys')

  vt.sendInput('\x1d')
  assert.equal(await pending, 0)
  assert.equal(harness.state.closeChannelCalls.length, 1)
})

test('mouse header close and body wheel use the real alt-screen pointer route, and focus-out resets pointer gestures', async () => {
  const harness = createRendererCapability()
  const { vt, pending } = startHost(harness, { slotClass: 'readonly-inspector' })
  harness.stream.push(frameEvent(1, longView(60, 'row')))
  await vt.waitForViewport(viewport => viewport.join('\n').includes('row-01'))
  const resetCalls: number[] = []
  const original = ScrollableExtensionViewShell.prototype.resetPointerGesture
  vi.spyOn(ScrollableExtensionViewShell.prototype, 'resetPointerGesture').mockImplementation(function (this: ScrollableExtensionViewShell) {
    resetCalls.push(1)
    original.call(this)
  })

  vt.sendInput('\x1b[O')
  await vi.waitFor(() => assert.ok(resetCalls.length >= 1))

  vt.sendInput('\x1b[<65;10;5M')
  await vt.waitForViewport(viewport => viewport.join('\n').includes('row-04'))
  const closeX = 100 - visibleWidth(COMPANION_PANEL_CLOSE_LABEL) + 1
  vt.sendInput(`\x1b[<0;${closeX + 1};1M`)
  vt.sendInput(`\x1b[<0;${closeX + 1};1m`)
  assert.equal(await pending, 0)
  assert.equal(harness.state.closeChannelCalls.length, 1)
  assert.equal(harness.state.closeChannelCalls[0]?.reason, 'companion-closed')
  assert.equal(harness.stream.isDisposed(), true)
})

test('owner-disconnected and unexpected EOF show a bounded notice that any key dismisses', async () => {
  {
    const harness = createRendererCapability()
    const { vt, pending } = startHost(harness, { disconnectNoticeMs: 10_000 })
    harness.stream.push(frameEvent(1, textView('Body before close')))
    await vt.waitForViewport(viewport => viewport.join('\n').includes('Body before close'))
    harness.stream.push({ kind: 'closed', reason: 'owner-disconnected' })
    await vt.waitForViewport(viewport => viewport.join('\n').includes('Main session disconnected'))
    let settled = false
    void pending.then(() => { settled = true })
    await Promise.resolve()
    assert.equal(settled, false)
    vt.sendInput('z')
    assert.equal(await pending, 0)
    assert.equal(harness.state.closeChannelCalls.length, 0)
    assert.equal(harness.stream.isDisposed(), true)
  }
  {
    const harness = createRendererCapability()
    const { vt, pending } = startHost(harness, { disconnectNoticeMs: 20 })
    harness.stream.push(frameEvent(1, textView('Body before timeout notice')))
    await vt.waitForViewport(viewport => viewport.join('\n').includes('Body before timeout notice'))
    harness.stream.end()
    await vt.waitForViewport(viewport => viewport.join('\n').includes('Main session disconnected'))
    assert.equal(await pending, 0)
    assert.equal(harness.stream.isDisposed(), true)
  }
  {
    const harness = createRendererCapability()
    const { vt, pending } = startHost(harness, { disconnectNoticeMs: 20 })
    harness.stream.fail(new Error('transport lost'))
    await vt.waitForViewport(viewport => viewport.join('\n').includes('Main session disconnected'))
    assert.equal(await pending, 0)
    assert.equal(harness.stream.isDisposed(), true)
  }
  {
    const harness = createRendererCapability()
    const { vt, pending } = startHost(harness, { disconnectNoticeMs: 10_000 })
    harness.stream.push({ kind: 'closed', reason: 'companion-closed' })
    assert.equal(await pending, 0)
    assert.equal(viewportText(vt).includes('Main session disconnected'), false)
    assert.equal(harness.state.closeChannelCalls.length, 0)
    assert.equal(harness.stream.isDisposed(), true)
  }
  {
    const harness = createRendererCapability()
    const { stdin, pending } = startHost(harness, { disconnectNoticeMs: 10_000 })
    harness.stream.push({ kind: 'rejected', code: 'channel-not-found' })
    assert.equal(await pending, 0)
    assert.equal(harness.stream.isDisposed(), true)
    assert.equal(stdin.count(), 0)
  }
})

test('the 5s connect timeout shows the disconnect notice and exits 0 after its bounded window', async () => {
  const harness = createRendererCapability()
  const { vt, pending } = startHost(harness, {
    connectTimeoutMs: 20,
    disconnectNoticeMs: 20,
  })
  await vt.waitForViewport(viewport => viewport.join('\n').includes('Main session disconnected'))
  assert.equal(await pending, 0)
  assert.equal(harness.stream.isDisposed(), true)
  assert.equal(harness.state.closeChannelCalls.length, 0)
})

test('stdin end and options.signal abort end the renderer cleanly with 0 and remove all listeners', async () => {
  {
    const harness = createRendererCapability()
    const { vt, stdin, pending } = startHost(harness)
    harness.stream.push(frameEvent(1, textView('Before stdin end')))
    await vt.waitForViewport(viewport => viewport.join('\n').includes('Before stdin end'))
    stdin.emit('end')
    assert.equal(await pending, 0)
    assert.equal(harness.stream.isDisposed(), true)
    assert.equal(stdin.count(), 0)
  }
  {
    const harness = createRendererCapability()
    const controller = new AbortController()
    const { vt, stdin, pending } = startHost(harness, { signal: controller.signal })
    harness.stream.push(frameEvent(1, textView('Before signal abort')))
    await vt.waitForViewport(viewport => viewport.join('\n').includes('Before signal abort'))
    controller.abort()
    assert.equal(await pending, 0)
    assert.equal(harness.stream.isDisposed(), true)
    assert.equal(stdin.count(), 0)
  }
})
