/**
 * TimelineController lifecycle contracts: opt-in silence, dynamic
 * enable/withdraw, subject isolation, truthful action notices and stale-read
 * fences.
 * @module @xmoon76/dsh-pi-tui/app/timeline-controller.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { TimelineController, type TimelinePresentation, type TimelineSubject } from '../../src/app/timeline/controller.ts'
import type { TimelineActionExecutionContext, TimelinePort, TimelineSettingsConfig, TimelineTaskActionInput } from '../../src/runtime/timeline/port.ts'
import type { TimelineActionResult, TimelineReadOutcome, TimelineSettingsSnapshot, TimelineViewSnapshot } from '../../src/domain/timeline/types.ts'
import type { PluginManagerPort } from '../../src/runtime/plugin-manager-port.ts'
import type { LiveSessionScope } from '../../src/app/session/scope.ts'
import { loadTimelineHeadless, peekTimelineHeadless, resetTimelineHeadlessForTest } from '../../src/runtime/timeline/loader.ts'
import { waitFor } from '../support/remote-application-fixture.ts'

const NOW = 1_800_000_000_000

function viewWith(title: string, options: { activeTree?: boolean; deliveryUnknown?: boolean } = {}): TimelineViewSnapshot {
  const activeTree = options.activeTree !== false
  return {
    trees: activeTree
      ? [{
          id: 'tree-1', title, description: '', createdAt: NOW,
          tasks: [
            {
              id: 'done-task', parent: null, title: 'Done work', description: '', status: 'done',
              done: [1, 1], timeShare: 1, remaining: 0, mode: 'serial', note: '', details: '',
              priority: null, createdAt: NOW, updatedAt: NOW, history: [],
            },
            {
              id: 'active-task', parent: null, title: 'Active work', description: '', status: 'active',
              done: [1, 2], timeShare: 3, remaining: 10, mode: 'serial', note: '', details: '',
              priority: 'P1', createdAt: NOW, updatedAt: NOW, history: [],
            },
          ],
        }]
      : [],
    annotations: options.deliveryUnknown
      ? [{
          id: 'note-0123456789abcdef',
          target: { kind: 'tree', tree: 'tree-1' },
          text: 'pause please',
          createdAt: NOW,
          reply: null,
          control: { action: 'pause', delivery: 'unknown', outcome: null },
        }]
      : [],
    activeTreeId: activeTree ? 'tree-1' : null,
    reports: [],
    error: null,
  }
}

class FakeSettings implements TimelineSettingsConfig {
  snapshot: TimelineSettingsSnapshot = {
    available: false, progressDecimals: 2, segmentedProgress: true, reportsEnabled: true,
  }
  private readonly listeners = new Set<() => void>()
  read(): TimelineSettingsSnapshot { return this.snapshot }
  async refresh(): Promise<void> {}
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  update(patch: Partial<TimelineSettingsSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of [...this.listeners]) listener()
  }
}

interface DeferredRead {
  readonly sessionId: string
  readonly resolve: (outcome: TimelineReadOutcome) => void
}

class FakePort implements TimelinePort {
  readonly settings = new FakeSettings()
  availableFlag = false
  faceSnapshot = false
  faceSubscriptionEnabled = true
  faceSubscribeCalls = 0
  faceUnsubscribeCalls = 0
  reads: Array<{ readonly sessionId: string; readonly signal: AbortSignal }> = []
  executeCalls: TimelineTaskActionInput[] = []
  readImpl: (sessionId: string, signal: AbortSignal) => Promise<TimelineReadOutcome> =
    async () => ({ kind: 'absent' })
  actionImpl: (context: TimelineActionExecutionContext, action: TimelineTaskActionInput) => Promise<TimelineActionResult> =
    async () => ({ kind: 'priority' })
  private readonly faceListeners = new Map<string, Set<() => void>>()

  available(): boolean { return this.availableFlag }
  hasFaceSnapshot(): boolean { return this.faceSnapshot }
  subscribeFaceInvalidation(sessionId: string, listener: () => void): (() => void) | undefined {
    this.faceSubscribeCalls += 1
    if (!this.faceSubscriptionEnabled) return undefined
    let set = this.faceListeners.get(sessionId)
    if (set === undefined) {
      set = new Set()
      this.faceListeners.set(sessionId, set)
    }
    set.add(listener)
    return () => {
      if (set!.delete(listener)) this.faceUnsubscribeCalls += 1
    }
  }
  get faceListenerCount(): number {
    let count = 0
    for (const listeners of this.faceListeners.values()) count += listeners.size
    return count
  }
  emitFace(sessionId: string): void {
    for (const listener of [...this.faceListeners.get(sessionId) ?? []]) listener()
  }
  async readFreshView(sessionId: string, signal: AbortSignal): Promise<TimelineReadOutcome> {
    this.reads.push({ sessionId, signal })
    return await this.readImpl(sessionId, signal)
  }
  async executeAction(context: TimelineActionExecutionContext, action: TimelineTaskActionInput): Promise<TimelineActionResult> {
    this.executeCalls.push(action)
    return await this.actionImpl(context, action)
  }
  dispose(): void {}
}

function mount(
  port: FakePort,
  initialSubject: TimelineSubject = { kind: 'main', sessionId: 'main-1', lockedCompanion: false },
  options: { readonly throwGenerationUnsubscribe?: boolean } = {},
) {
  let subject: TimelineSubject | undefined = initialSubject
  let generation: { id: number } | undefined = { id: 1 }
  let transportRevision = 0
  let scopeCurrent = true
  const ownershipListeners = new Set<() => void>()
  const generationListeners = new Set<() => void>()
  const viewerListeners = new Set<() => void>()
  const sideListeners = new Set<() => void>()
  const pluginListeners = new Set<() => void>()
  const bindingListeners = new Set<() => void>()
  const notices: Array<{ readonly text: string; readonly kind?: string }> = []
  const owned: Promise<void>[] = []
  let presentCalls = 0
  let retireCalls = 0
  let entryAllowed = true
  const controller = new TimelineController({
    port,
    pluginManager: {
      subscribeInvalidation: (listener: () => void) => {
        pluginListeners.add(listener)
        return () => { pluginListeners.delete(listener) }
      },
    } as unknown as PluginManagerPort,
    connectionGeneration: {
      getSnapshot: () => generation,
      subscribe: (listener: () => void) => {
        generationListeners.add(listener)
        return () => {
          generationListeners.delete(listener)
          if (options.throwGenerationUnsubscribe === true) throw new Error('generation unsubscribe failed')
        }
      },
    },
    resolveSubject: () => subject,
    observeMainBinding: (_sessionId, listener) => {
      bindingListeners.add(listener)
      return () => { bindingListeners.delete(listener) }
    },
    captureTransportToken: (sessionId) => ({ sessionId, revision: transportRevision }),
    isTransportTokenCurrent: (sessionId, token) => {
      const value = token as { sessionId?: string; revision?: number } | undefined
      return value?.sessionId === sessionId && value.revision === transportRevision
    },
    captureScope: () => ({ sessionId: subject?.sessionId ?? '' } as LiveSessionScope),
    isScopeCurrent: () => scopeCurrent,
    subscribeOwnership: (listener) => {
      ownershipListeners.add(listener)
      return () => { ownershipListeners.delete(listener) }
    },
    subscribeViewer: (listener) => {
      viewerListeners.add(listener)
      return () => { viewerListeners.delete(listener) }
    },
    subscribeSide: (listener) => {
      sideListeners.add(listener)
      return () => { sideListeners.delete(listener) }
    },
    withWriter: async (_scope, task) => await task(),
    runOwned: (_label, task) => {
      owned.push(task().catch(() => {}))
    },
    notify: (text, kind) => { notices.push({ text, ...(kind === undefined ? {} : { kind }) }) },
    isCleanedUp: () => false,
  })
  const presentation: TimelinePresentation = {
    present: () => { presentCalls += 1 },
    retire: () => { retireCalls += 1 },
    entryAllowed: () => entryAllowed,
  }
  controller.attach(presentation)
  return {
    controller,
    notices,
    get presentCalls() { return presentCalls },
    get retireCalls() { return retireCalls },
    setEntryAllowed(value: boolean) { entryAllowed = value },
    setSubject(next: TimelineSubject | undefined) { subject = next },
    notifyViewer() { for (const listener of [...viewerListeners]) listener() },
    notifySide() { for (const listener of [...sideListeners]) listener() },
    notifyBinding() { for (const listener of [...bindingListeners]) listener() },
    notifyPlugin() { for (const listener of [...ownershipListeners]) listener() },
    setGeneration(next: { id: number } | undefined) {
      generation = next
      for (const listener of [...generationListeners]) listener()
    },
    advanceTransport() { transportRevision += 1 },
    setScopeCurrent(value: boolean) { scopeCurrent = value },
    async settleOwned() { await Promise.allSettled(owned) },
    get listenerCounts() {
      return {
        generation: generationListeners.size,
        ownership: ownershipListeners.size,
        viewer: viewerListeners.size,
        side: sideListeners.size,
        binding: bindingListeners.size,
        plugin: pluginListeners.size,
      }
    },
  }
}

test('disabled Timeline performs zero reads and does not load the headless chunk', async () => {
  resetTimelineHeadlessForTest()
  const port = new FakePort()
  const fixture = mount(port)
  await fixture.settleOwned()
  assert.equal(port.reads.length, 0)
  assert.equal(peekTimelineHeadless(), undefined)
  fixture.controller.dispose()
  assert.ok(fixture.retireCalls >= 1)
})

test('a cold-start missing face subscription retries after binding and refreshes on face invalidation', async () => {
  await loadTimelineHeadless()
  const port = new FakePort()
  port.faceSubscriptionEnabled = false
  const fixture = mount(port)
  assert.equal(port.faceSubscribeCalls, 1)
  assert.equal(port.faceListenerCount, 0)
  assert.equal(port.reads.length, 0)

  port.faceSubscriptionEnabled = true
  fixture.notifyBinding()
  assert.equal(port.faceSubscribeCalls, 2, 'the binding callback retries the missing face subscription')
  assert.equal(port.faceListenerCount, 1)

  port.readImpl = async () => ({ kind: 'ready', view: viewWith('Face Plan') })
  port.availableFlag = true
  port.emitFace('main-1')
  await waitFor('face invalidation refresh', () => fixture.controller.dockSummary()?.title === 'Face Plan')
  assert.equal(port.reads.length, 1)
  fixture.controller.dispose()
})

test('binding replacement and generation rollover replace the same-session face subscription', async () => {
  await loadTimelineHeadless()
  const port = new FakePort()
  port.availableFlag = true
  port.readImpl = async () => ({ kind: 'ready', view: viewWith('Initial Plan') })
  const fixture = mount(port)
  await waitFor('initial ready', () => fixture.controller.dockSummary()?.title === 'Initial Plan')
  assert.equal(port.faceListenerCount, 1)
  const initialSubscribes = port.faceSubscribeCalls

  fixture.advanceTransport()
  port.readImpl = async () => ({ kind: 'ready', view: viewWith('Binding Plan') })
  fixture.notifyBinding()
  await waitFor('replacement binding refresh', () => fixture.controller.dockSummary()?.title === 'Binding Plan')
  assert.equal(port.faceListenerCount, 1, 'the old binding face listener is released')
  assert.equal(port.faceUnsubscribeCalls, 1)
  assert.equal(port.faceSubscribeCalls, initialSubscribes + 1)

  fixture.advanceTransport()
  port.readImpl = async () => ({ kind: 'ready', view: viewWith('Generation Plan') })
  fixture.setGeneration({ id: 2 })
  await waitFor('generation face refresh', () => fixture.controller.dockSummary()?.title === 'Generation Plan')
  assert.equal(port.faceListenerCount, 1, 'the old generation face listener is released')
  assert.equal(port.faceUnsubscribeCalls, 2)
  assert.equal(port.faceSubscribeCalls, initialSubscribes + 2)

  port.readImpl = async () => ({ kind: 'ready', view: viewWith('Face Plan') })
  const readsBeforeFace = port.reads.length
  port.emitFace('main-1')
  await waitFor('replacement face listener refresh', () =>
    fixture.controller.dockSummary()?.title === 'Face Plan' && port.reads.length === readsBeforeFace + 1)
  fixture.controller.dispose()
  assert.equal(port.faceListenerCount, 0)
})

test('dispose releases every later subscription even when an earlier unsubscribe throws', () => {
  const fixture = mount(new FakePort(), undefined, { throwGenerationUnsubscribe: true })
  assert.throws(() => fixture.controller.dispose(), /generation unsubscribe failed/u)
  assert.deepEqual(fixture.listenerCounts, {
    generation: 0,
    ownership: 0,
    viewer: 0,
    side: 0,
    binding: 0,
    plugin: 0,
  })
  assert.ok(fixture.retireCalls >= 1)
})

test('dynamic enable reads once and withdraws on settings removal without session events', async () => {
  await loadTimelineHeadless()
  const port = new FakePort()
  const fixture = mount(port)
  port.readImpl = async () => ({ kind: 'ready', view: viewWith('Main Plan') })
  assert.equal(port.reads.length, 0)
  port.availableFlag = true
  port.settings.update({ available: true })
  await waitFor('dynamic enable read', () => port.reads.length === 1 && fixture.controller.hasActiveTree())
  assert.equal(port.reads[0]!.sessionId, 'main-1')
  const dock = fixture.controller.dockSummary()
  assert.equal(dock?.title, 'Main Plan')
  assert.ok(Math.abs((dock?.progress ?? 0) - 0.625) < 1e-9, `official measureAll progress: ${String(dock?.progress)}`)
  assert.equal(dock?.status, 'active')
  assert.ok(fixture.presentCalls >= 2)

  fixture.controller.openFromDock()
  assert.equal(fixture.controller.isOverlayOpen(), true)

  port.readImpl = async () => ({ kind: 'absent' })
  port.availableFlag = false
  port.settings.update({ available: false })
  await waitFor('dynamic withdrawal', () => !fixture.controller.hasActiveTree() && !fixture.controller.isOverlayOpen())
  assert.equal(port.reads.length, 2, 'withdrawal still performs one authoritative fresh read with zero session events')
  assert.equal(fixture.controller.dockSummary(), undefined)
  fixture.controller.dispose()
})

test('display subjects observe only their own session and child/locked viewers refuse writes', async () => {
  await loadTimelineHeadless()
  const port = new FakePort()
  const fixture = mount(port)
  port.readImpl = async (sessionId) => ({
    kind: 'ready',
    view: viewWith(sessionId === 'main-1' ? 'Main Plan' : sessionId === 'side-1' ? 'Side Plan' : 'Child Plan'),
  })
  port.availableFlag = true
  port.settings.update({ available: true })
  await waitFor('main read', () => fixture.controller.hasActiveTree())
  assert.equal(fixture.controller.dockSummary()?.title, 'Main Plan')
  assert.equal(fixture.controller.isWritable(), true)

  fixture.setSubject({ kind: 'subagent', sessionId: 'child-1', lockedCompanion: false })
  fixture.notifyViewer()
  await waitFor('child read', () => fixture.controller.dockSummary()?.title === 'Child Plan')
  assert.equal(port.reads.at(-1)?.sessionId, 'child-1')
  assert.equal(fixture.controller.isWritable(), false)
  fixture.controller.requestSend('pause', { id: 'tree-1', title: 'Child Plan' })
  await waitFor('child write refusal notice', () =>
    fixture.notices.some(notice => notice.text === 'Timeline is unavailable for the current session.'))
  assert.equal(port.executeCalls.length, 0, 'child viewer never dispatches a Host action')

  fixture.setSubject({ kind: 'side', sessionId: 'side-1', lockedCompanion: false })
  fixture.notifySide()
  await waitFor('side read', () => fixture.controller.dockSummary()?.title === 'Side Plan')
  assert.equal(port.reads.at(-1)?.sessionId, 'side-1')
  assert.equal(fixture.controller.isWritable(), true)

  fixture.setSubject({ kind: 'side', sessionId: 'side-1', lockedCompanion: true })
  fixture.notifySide()
  await waitFor('locked side reset', () => fixture.controller.isWritable() === false)
  fixture.controller.dispose()
})

test('send notices remain truthful when prompt delivery failed or refreshed control delivery is unknown', async () => {
  await loadTimelineHeadless()
  const port = new FakePort()
  const fixture = mount(port)
  port.readImpl = async () => ({ kind: 'ready', view: viewWith('Plan') })
  port.availableFlag = true
  port.settings.update({ available: true })
  await waitFor('ready', () => fixture.controller.hasActiveTree())

  port.actionImpl = async () => ({ kind: 'send', promptDeliveryFailed: true })
  fixture.controller.requestSend('pause', { id: 'tree-1', title: 'Plan' }, { id: 'active-task', title: 'Active work' })
  await waitFor('prompt failure notice', () =>
    fixture.notices.some(notice => notice.text === 'Request saved; delivery to conversation unconfirmed. Check the conversation before retrying.'))
  assert.ok(!fixture.notices.some(notice => notice.text === 'Pause requested'))

  // Even a non-throwing prompt reports unknown when the refreshed Host control delivery is unknown.
  fixture.notices.length = 0
  port.actionImpl = async () => {
    port.readImpl = async () => ({ kind: 'ready', view: viewWith('Plan', { deliveryUnknown: true }) })
    return { kind: 'send', promptDeliveryFailed: false }
  }
  fixture.controller.requestSend('pause', { id: 'tree-1', title: 'Plan' })
  await waitFor('unknown delivery notice', () =>
    fixture.notices.some(notice => notice.text === 'Request saved; delivery to conversation unconfirmed. Check the conversation before retrying.'))
  assert.ok(!fixture.notices.some(notice => notice.text === 'Pause requested'))

  // Priority and annotation settlements map their own outcomes.
  fixture.notices.length = 0
  port.readImpl = async () => ({ kind: 'ready', view: viewWith('Plan') })
  port.actionImpl = async () => ({ kind: 'priority' })
  fixture.controller.requestPriority('tree-1', 'active-task', 'P0')
  await waitFor('priority notice', () => fixture.notices.some(notice => notice.text === 'Priority updated'))

  fixture.notices.length = 0
  port.actionImpl = async () => ({ kind: 'annotate', notified: false, promptDeliveryFailed: true })
  let saved: boolean | undefined
  fixture.controller.requestAnnotation('note-0123456789abcdef', { kind: 'tree', tree: 'tree-1' }, 'hello', (value) => { saved = value })
  await waitFor('annotation notice', () =>
    fixture.notices.some(notice => notice.text === 'Discussion saved. Notification was not confirmed; check the conversation.'))
  await waitFor('annotation saved callback', () => saved === true)

  fixture.notices.length = 0
  saved = undefined
  port.actionImpl = async () => { throw new Error('rpc failed') }
  fixture.controller.requestAnnotation('note-0123456789abcdee', { kind: 'tree', tree: 'tree-1' }, 'hello', (value) => { saved = value })
  await waitFor('annotation failure notice', () =>
    fixture.notices.some(notice => notice.text === 'Could not confirm the save. Your draft is retained; check for a saved discussion before retrying.'))
  await waitFor('annotation failure callback', () => saved === false)
  fixture.controller.dispose()
})

test('a stale in-flight read from the previous subject cannot overwrite the new subject', async () => {
  await loadTimelineHeadless()
  const port = new FakePort()
  const pending: DeferredRead[] = []
  port.readImpl = (sessionId, signal) => new Promise<TimelineReadOutcome>(resolve => {
    pending.push({ sessionId, resolve })
    // The aborted read still resolves with a late ready result: the controller
    // must drop it by read-token/subject fence and continue with the new read.
    signal.addEventListener('abort', () => {
      resolve({ kind: 'ready', view: viewWith(sessionId === 'main-1' ? 'Stale Main' : 'Aborted Child') })
    }, { once: true })
  })
  const fixture = mount(port)
  port.availableFlag = true
  port.settings.update({ available: true })
  await waitFor('initial pending read', () => pending.length === 1)
  assert.equal(pending[0]!.sessionId, 'main-1')

  fixture.setSubject({ kind: 'subagent', sessionId: 'child-1', lockedCompanion: false })
  fixture.notifyViewer()
  await waitFor('new subject pending read', () => pending.length === 2)
  assert.equal(pending[1]!.sessionId, 'child-1')

  pending[1]!.resolve({ kind: 'ready', view: viewWith('Fresh Child') })
  await waitFor('fresh child dock', () => fixture.controller.dockSummary()?.title === 'Fresh Child')
  fixture.controller.dispose()
})

test('official command success opens even with no active tree, while stale scope is refused', async () => {
  await loadTimelineHeadless()
  const port = new FakePort()
  const fixture = mount(port)
  port.readImpl = async () => ({ kind: 'ready', view: viewWith('Empty', { activeTree: false }) })
  port.availableFlag = true
  port.settings.update({ available: true })
  await waitFor('initial ready', () => fixture.controller.overlayState().status === 'ready')
  fixture.setScopeCurrent(false)
  fixture.controller.openFromCommand({ sessionId: 'main-1' } as LiveSessionScope)
  await fixture.settleOwned()
  assert.equal(fixture.controller.isOverlayOpen(), false, 'stale scope never opens the overlay')
  fixture.setScopeCurrent(true)
  fixture.controller.openFromCommand({ sessionId: 'main-1' } as LiveSessionScope)
  await waitFor('command open with no tree', () => fixture.controller.isOverlayOpen())
  assert.equal(fixture.controller.hasActiveTree(), false)
  fixture.controller.dispose()
})

test('a queued forced command refresh still runs when a non-forced read finishes after shouldRead turns false', async () => {
  await loadTimelineHeadless()
  const port = new FakePort()
  const pending: DeferredRead[] = []
  let reads = 0
  port.readImpl = (sessionId) => new Promise<TimelineReadOutcome>(resolve => {
    reads += 1
    if (reads === 1) pending.push({ sessionId, resolve })
    else resolve({ kind: 'ready', view: viewWith('Forced Plan') })
  })
  const fixture = mount(port)
  port.availableFlag = true
  port.settings.update({ available: true })
  await waitFor('initial non-forced read pending', () => pending.length === 1)

  port.availableFlag = false
  port.faceSnapshot = false
  fixture.controller.openFromCommand({ sessionId: 'main-1' } as LiveSessionScope)
  pending[0]!.resolve({ kind: 'absent' })
  await waitFor('queued forced command read opens overlay', () =>
    fixture.controller.isOverlayOpen() && reads === 2)
  assert.equal(port.reads.length, 2)
  assert.equal(fixture.controller.dockSummary()?.title, 'Forced Plan')
  fixture.controller.dispose()
})
