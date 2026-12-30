import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  createSideSurfaceController,
  type SideSurfaceDeps,
  type SideView,
  type SideViewLiveSinks,
  type SideViewSource,
  type SideViewSnapshot,
} from '../../src/app/surface/side-surface-runtime.ts'
import { createRemoteSideViewSource } from '../../src/app/remote/side-view.ts'
import { stripActionCardFences } from '../../src/tui/presentation/action-cards.ts'
import type { RemoteLiveIngress, RemoteLiveIngressHydrate, RemoteLiveIngressSinks } from '../../src/app/remote/live-ingress.ts'
import type { PresentationReadSnapshot } from '../../src/runtime/presentation-read-port.ts'
import type { SessionPresentationEvent } from '../../src/app/surface/session-presentation.ts'
import type { SidechatArchiveUnusedOutcome, SidechatForkOutcome, SidechatPort, SideConversationsSnapshot } from '../../src/runtime/sidechat-port.ts'
import type { WriteOutcome } from '../../src/runtime/session-writer-port.ts'
import type { SessionScope, LiveSessionScope } from '../../src/app/session/scope.ts'
import { SessionScopeSupersededError } from '../../src/app/session/scope.ts'
import type { SurfaceRuntime } from '../../src/app/surface/runtime.ts'
import type { CompanionOpenResult, CompanionOpenRouter } from '../../src/app/companion/open-router.ts'
import type { RemoteCompanionDraftCapability } from '../../src/app/application-runtime.ts'
import { PI_TUI_COMPANION_DRAFT_MAX_TEXT_BYTES } from '../../src/runtime/remote/pi-tui-companion-draft-contract.ts'

type Event = SessionPresentationEvent

function durableTurn(text: string, turn = 0): Event[] {
  let seq = turn * 10
  return [
    { type: 'turn/start', seq: seq++, time: seq, data: { turn } },
    { type: 'user/message', seq: seq++, time: seq, data: { content: [{ type: 'text', text: 'question' }], source: { kind: 'user' } } },
    {
      type: 'assistant/message',
      seq: seq++, time: seq,
      data: {
        turn, step: 0,
        message: { id: `m${turn}`, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'assistant' } },
      },
    },
    { type: 'turn/end', seq: seq++, time: seq, data: { turn, reason: { kind: 'completed' } } },
  ] as unknown as Event[]
}

interface FakeApp {
  sideMode: { parentSessionId: string; sideSessionId: string } | undefined
  generation: number
  visible: string
  mainDraft: string
  sideDrafts: Map<string, string>
  setSideMode(mode: { parentSessionId: string; sideSessionId: string } | undefined, options?: { restoreMainDraft?: boolean }): void
  getViewerGeneration(): number
  appendToMainDraft(text: string): void
  setSideDraft(sideSessionId: string, text: string): void
  restoreSideDraft(sideSessionId: string, text: string): 'merged-verbatim' | 'merged'
  getSideDraft(sideSessionId: string): string
}

function fakeApp(): FakeApp {
  const app: FakeApp = {
    sideMode: undefined,
    generation: 0,
    visible: 'main draft',
    mainDraft: 'main draft',
    sideDrafts: new Map(),
    setSideMode(mode, options) {
      app.generation += 1
      if (mode === undefined) {
        if (app.sideMode !== undefined) app.sideDrafts.set(app.sideMode.sideSessionId, app.visible)
        app.sideMode = undefined
        app.visible = options?.restoreMainDraft === false ? '' : app.mainDraft
        return
      }
      if (app.sideMode === undefined) app.mainDraft = app.visible
      app.sideMode = mode
      app.visible = app.sideDrafts.get(mode.sideSessionId) ?? ''
    },
    getViewerGeneration: () => app.generation,
    appendToMainDraft(text: string) {
      app.mainDraft = app.mainDraft === '' ? text : `${app.mainDraft}\n\n${text}`
    },
    setSideDraft(sideSessionId, text) {
      app.sideDrafts.set(sideSessionId, text)
      if (app.sideMode?.sideSessionId === sideSessionId) app.visible = text
    },
    getSideDraft(sideSessionId) {
      return app.sideMode?.sideSessionId === sideSessionId
        ? app.visible
        : (app.sideDrafts.get(sideSessionId) ?? '')
    },
    restoreSideDraft(sideSessionId, text) {
      const current = app.getSideDraft(sideSessionId)
      const merged = current === '' ? text : `${current}\n\n${text}`
      app.sideDrafts.set(sideSessionId, merged)
      if (app.sideMode?.sideSessionId === sideSessionId) app.visible = merged
      return merged === text ? 'merged-verbatim' : 'merged'
    },
  }
  return app
}

interface FixtureOptions {
  readonly available?: boolean
  readonly fork?: (parentSessionId: string) => Promise<SidechatForkOutcome>
  readonly waitUntilListed?: (childSessionId: string) => Promise<'listed' | 'cancelled' | 'disconnected'>
  readonly list?: SideConversationsSnapshot
  readonly initialEvents?: Event[]
  readonly rowFor?: (sessionId: string) => { origin?: 'subagent' | 'side' | 'rewind'; running: boolean } | undefined
  readonly archiveUnused?: (sideSessionId: string, signal?: AbortSignal) => Promise<SidechatArchiveUnusedOutcome>
  readonly preparePrompt?: (sessionId: string, text: string) => Promise<unknown>
  readonly router?: CompanionOpenRouter
  readonly lockedCompanion?: {
    readonly parentSessionId: string
    readonly sideSessionId: string
    readonly onRequestExit?: () => void
  }
  readonly companionDraft?: RemoteCompanionDraftCapability
  readonly openView?: (
    base: SideView<Event>,
    target: { readonly parentSessionId: string; readonly sideSessionId: string; readonly signal: AbortSignal },
  ) => Promise<SideView<Event> | undefined>
}

function makeFixture(options: FixtureOptions = {}) {
  const app = fakeApp()
  const logs: string[] = []
  const effects = {
    routes: [] as Array<{ sessionId: string; event: Event }>,
    refreshes: 0,
    pendingRefreshes: 0,
    repaints: 0,
    scheduledPaints: 0,
    withdrawals: 0,
    notifications: [] as Array<{ text: string; kind?: 'info' | 'error' }>,
    forks: [] as string[],
    archives: [] as string[],
    cancels: [] as string[],
    prompts: [] as Array<{ sessionId: string; text: unknown; mode: string }>,
    clipboard: [] as string[],
    exitView: 0,
    refreshProjections: [] as string[],
    pins: [] as string[],
    pinReleases: [] as string[],
    loadsOlder: 0,
    liveSinks: undefined as SideViewLiveSinks<Event> | undefined,
    liveDisposed: 0,
    refReleased: 0,
    sideRows: new Map<string, { origin?: 'subagent' | 'side' | 'rewind'; running: boolean }>(),
    archiveStates: new Map<string, 'current' | 'archived' | 'unknown'>(),
    sidechatDisposed: 0,
    viewerViewing: false,
    transientReferences: [] as Array<{ readonly sessionId: string; readonly signal: AbortSignal }>,
    lockedExitRequests: 0,
  }
  const archiveListeners = new Set<() => void>()
  const sessionListeners = new Set<() => void>()
  const eligibilityListeners = new Set<() => void>()
  let eligibility: Array<{ sessionId: string; live?: boolean }> = []
  let currentParent = 'main-1'
  let parentScopeCurrent = true
  let running = false
  let revision = 1
  let durable = options.initialEvents ?? durableTurn('side answer')
  let promptOutcome: WriteOutcome = { kind: 'committed', value: undefined }
  let cancelOutcome: WriteOutcome = { kind: 'committed', value: undefined }
  let archiveOutcome: SidechatArchiveUnusedOutcome = { kind: 'archived' }
  let activePinRelease: (() => void) | undefined
  const signalController = new AbortController()

  const sideView: SideViewSource<Event> = {
    async open(target): Promise<SideView<Event> | undefined> {
      const snapshot: SideViewSnapshot<Event> = {
        durableEvents: durable,
        liveInputs: [],
        activity: running ? 'running' : 'idle',
        cwd: '/side',
        revision,
      }
      const base: SideView<Event> = {
        sideSessionId: target.sideSessionId,
        parentSessionId: target.parentSessionId,
        snapshot,
        async rehydrate() {
          return {
            durableEvents: durable,
            liveInputs: [],
            activity: running ? 'running' : 'idle',
            cwd: '/side',
            revision,
            commit: (write: () => void) => {
              write()
              return true
            },
          }
        },
        async loadOlder() { effects.loadsOlder += 1 },
        currentActivity: () => running ? 'running' : 'idle',
        subscribe(sinks) {
          effects.liveSinks = sinks
          return { dispose: () => { effects.liveDisposed += 1 } }
        },
        release() { effects.refReleased += 1 },
      }
      return options.openView === undefined ? base : await options.openView(base, target)
    },
    pinGeneration(sessionId) {
      effects.pins.push(sessionId)
      return { release: () => { effects.pinReleases.push(sessionId) } }
    },
    async withTransientOperationReference(sessionId, signal, task) {
      effects.transientReferences.push({ sessionId, signal })
      return await task()
    },
    sessionRow(sessionId) {
      if (options.rowFor !== undefined) return options.rowFor(sessionId)
      return effects.sideRows.get(sessionId)
    },
    subscribeSessions(listener) {
      sessionListeners.add(listener)
      return () => { sessionListeners.delete(listener) }
    },
  }

  const sidechat: SidechatPort = {
    available: () => options.available ?? true,
    fork: async (parentSessionId) => {
      effects.forks.push(parentSessionId)
      if (options.fork !== undefined) return options.fork(parentSessionId)
      const id = `side-${effects.forks.length}`
      effects.sideRows.set(id, { origin: 'side', running: false, ...(effects.sideRows.get(id) ?? {}) })
      effects.archiveStates.set(id, 'current')
      return { kind: 'forked', sessionId: id }
    },
    waitUntilListed: async (childSessionId) => {
      if (options.waitUntilListed !== undefined) return options.waitUntilListed(childSessionId)
      if (!effects.sideRows.has(childSessionId)) effects.sideRows.set(childSessionId, { origin: 'side', running: false })
      if (!effects.archiveStates.has(childSessionId)) effects.archiveStates.set(childSessionId, 'current')
      effects.sideRows.set(childSessionId, effects.sideRows.get(childSessionId)!)
      return 'listed'
    },
    archiveUnused: async (sideSessionId, requestOptions) => {
      effects.archives.push(sideSessionId)
      if (options.archiveUnused !== undefined) return options.archiveUnused(sideSessionId, requestOptions?.signal)
      return archiveOutcome
    },
    readSideConversations: () => options.list ?? { availability: 'ready', items: [] },
    subscribeSideConversations: () => () => {},
    refreshProjections: async (parentSessionId) => { effects.refreshProjections.push(parentSessionId) },
    dispose: () => { effects.sidechatDisposed += 1 },
  }

  let controller: ReturnType<typeof createSideSurfaceController<Event>> | undefined
  const surface = {
    get app() { return app },
    routeSessionEvent(session: { id: string }, event: Event) {
      effects.routes.push({ sessionId: session.id, event })
      const read = controller?.read()
      if (read !== undefined && read.id === session.id) {
        read.folder.apply([event])
        read.stats.apply([event])
      }
    },
    repaint: () => { effects.repaints += 1 },
    schedulePaint: () => { effects.scheduledPaints += 1 },
    withdrawReplacedPresentation: () => { effects.withdrawals += 1 },
    refreshPendingInput: () => { effects.pendingRefreshes += 1 },
  } as unknown as SurfaceRuntime<Event>

  const deps: SideSurfaceDeps<Event> = {
    surface,
    diag: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} } as never,
    isCleanedUp: () => false,
    signal: signalController.signal,
    sidechat,
    sideView,
    sessionWriter: {
      prompt: async (sessionId, message, mode) => {
        effects.prompts.push({ sessionId, text: message, mode })
        return promptOutcome
      },
      updateQueue: async () => ({ kind: 'committed', value: undefined }),
      cancel: async (sessionId) => { effects.cancels.push(sessionId); return cancelOutcome },
      rename: async () => ({ kind: 'committed', value: { title: '' } }),
      refreshTitle: async () => ({ kind: 'ok', title: undefined }),
    },
    pendingInputReader: {
      snapshot: () => undefined,
    } as never,
    summaryKeys: () => [],
    preparePrompt: async (sessionId, text) => options.preparePrompt !== undefined
      ? await options.preparePrompt(sessionId, text)
      : { text },
    copyToClipboard: async text => { effects.clipboard.push(text); return true },
    stripActionCardFences,
    workspaceArchive: {
      archiveState: sessionId => effects.archiveStates.get(sessionId) ?? 'current',
      subscribe(listener) {
        archiveListeners.add(listener)
        return () => { archiveListeners.delete(listener) }
      },
    },
    viewer: {
      isViewing: () => effects.viewerViewing,
      exitView: () => { effects.exitView += 1; effects.viewerViewing = false; return true },
    },
    parent: {
      captureScope: () => ({ sessionId: currentParent }) as SessionScope,
      isScopeCurrent: () => parentScopeCurrent,
      currentSessionId: () => currentParent,
      exists: sessionId => sessionId === 'main-1'
        || sessionId === currentParent
        || sessionId === options.lockedCompanion?.parentSessionId,
    },
    refreshStatus: () => { effects.refreshes += 1 },
    restoreMainTranscriptAnchor: () => {},
    forwardedAnswerEligibility: () => eligibility,
    subscribeForwardedAnswerEligibility: (listener) => {
      eligibilityListeners.add(listener)
      return () => { eligibilityListeners.delete(listener) }
    },
    notify: (text, kind) => { effects.notifications.push({ text, kind }) },
    now: () => 1_000,
    ...(options.router === undefined ? {} : { companionRouter: options.router }),
    currentTheme: () => 'dark',
    ...(options.lockedCompanion === undefined ? {} : {
      lockedCompanion: {
        parentSessionId: options.lockedCompanion.parentSessionId,
        sideSessionId: options.lockedCompanion.sideSessionId,
        onRequestExit: () => {
          effects.lockedExitRequests += 1
          options.lockedCompanion?.onRequestExit?.()
        },
      },
    }),
    ...(options.companionDraft === undefined ? {} : { companionDraft: options.companionDraft }),
  }
  controller = createSideSurfaceController(deps)

  return {
    app,
    effects,
    controller,
    deps,
    logs,
    setRunning(next: boolean) { running = next },
    setDurable(next: Event[], nextRevision = revision) { durable = next; revision = nextRevision },
    setPromptOutcome(outcome: WriteOutcome) { promptOutcome = outcome },
    setCancelOutcome(outcome: WriteOutcome) { cancelOutcome = outcome },
    setArchiveOutcome(outcome: SidechatArchiveUnusedOutcome) { archiveOutcome = outcome },
    markArchive(sessionId: string, state: 'current' | 'archived' | 'unknown') {
      effects.archiveStates.set(sessionId, state)
      for (const listener of [...archiveListeners]) listener()
    },
    markRow(sessionId: string, row: { origin?: 'subagent' | 'side' | 'rewind'; running: boolean } | undefined) {
      if (row === undefined) effects.sideRows.delete(sessionId)
      else effects.sideRows.set(sessionId, row)
    },
    notifySessions() { for (const listener of [...sessionListeners]) listener() },
    setEligibility(next: Array<{ sessionId: string; live?: boolean }>) {
      eligibility = next
      for (const listener of [...eligibilityListeners]) listener()
    },
    setParent(next: string) { currentParent = next },
    setParentScopeCurrent(next: boolean) { parentScopeCurrent = next },
    setRevision(next: number) { revision = next },
    liveSinks: () => effects.liveSinks,
    stashPinRelease(fn: () => void) { activePinRelease = fn },
    get pinRelease() { return activePinRelease },
    abortSignal: () => { signalController.abort() },
  }
}

async function openSide(fixture: ReturnType<typeof makeFixture>, prompt?: string) {
  const result = await fixture.controller.openNewSide(prompt)
  assert.equal(result.kind, 'success', `openNewSide failed: ${JSON.stringify(result)}`)
  const ref = fixture.controller.activeSideRef()
  assert.ok(ref !== undefined)
  return ref
}

test('side controller: forks, mounts, sends the first prompt, and restores failed/indeterminate prompts', async () => {
  const fixture = makeFixture()
  let subjectChanges = 0
  fixture.controller.subscribeSubjectChange(() => { subjectChanges += 1 })
  const ref = await openSide(fixture, 'first message')
  assert.equal(fixture.effects.forks.length, 1)
  assert.equal(fixture.effects.prompts[0]?.sessionId, ref.sideSessionId)
  assert.equal(fixture.effects.prompts[0]?.mode, 'queue')
  assert.equal(fixture.app.sideMode?.sideSessionId, ref.sideSessionId)
  assert.equal((fixture.controller.read()?.folder.messages().length ?? 0) > 0, true)
  assert.equal(subjectChanges, 1, 'mount publishes the subject change for interaction/exit waiters')
  assert.equal(fixture.effects.withdrawals, 1, 'mount withdraws the replaced Main presentation first')
  assert.equal((await fixture.controller.openNewSide()).kind, 'error')
  assert.equal(fixture.effects.forks.length, 1)

  fixture.controller.exitToMain()
  assert.equal(subjectChanges, 2, 'exit publishes the subject change')
  assert.equal(fixture.effects.withdrawals, 2, 'exit withdraws the Side presentation')
  assert.equal(fixture.app.sideMode, undefined)
  assert.equal(fixture.app.visible, 'main draft')
  assert.equal(fixture.controller.isActive(), false)

  // A second /side forks a fresh independent side (never reuses the first).
  fixture.setPromptOutcome({ kind: 'rejected', error: { code: 'session/refused', message: 'no start' } })
  const second = await fixture.controller.openNewSide('keep me')
  assert.notEqual(second.kind, 'success')
  assert.equal(fixture.effects.forks.length, 2)
  assert.equal(fixture.controller.read()?.id, 'side-2')
  assert.equal(fixture.app.getSideDraft('side-2'), 'keep me')

  fixture.controller.exitToMain()
  fixture.setPromptOutcome({ kind: 'indeterminate', error: { code: 'session/unknown', message: 'unknown' } })
  const third = await fixture.controller.openNewSide('unknown prompt')
  assert.equal(third.kind, 'error')
  assert.equal(fixture.app.getSideDraft('side-3'), 'unknown prompt')
  await fixture.controller.cleanupCreatedSidesOnExit()
  assert.ok(!fixture.effects.archives.includes('side-3'), 'indeterminate first submit forbids archiveUnused')
})

test('side controller: unavailable plugin, fork refusals, and workspace-attach warning', async () => {
  const unavailable = makeFixture({ available: false })
  const denied = await unavailable.controller.openNewSide()
  assert.equal(denied.kind, 'error')
  assert.match(denied.text ?? '', /dsh plugin add @deepseek-ai\/dsh-client-ui-sidechat/)
  assert.match(denied.text ?? '', /restart the Client/)

  const refused = makeFixture({
    fork: async () => ({ kind: 'no-started-turn', message: 'No started turn to fork.' }),
  })
  assert.deepEqual(await refused.controller.openNewSide(), { kind: 'error', text: 'No started turn to fork.' })

  const attached = makeFixture({
    fork: async () => ({ kind: 'forked-workspace-attach-failed', sessionId: 'side-attach', message: 'workspace missing' }),
    initialEvents: durableTurn('hi'),
  })
  await openSide(attached)
  assert.ok(attached.effects.notifications.some(n => n.text.includes('workspace missing')))
  assert.equal(attached.controller.read()?.id, 'side-attach')
})

test('side controller: toggle, draft restore, quote, and archive cleanup', async () => {
  const fixture = makeFixture({
    initialEvents: durableTurn('Here is the answer\n\n```action-card\n{"x":1}\n```\n'),
    archiveUnused: async () => ({ kind: 'kept' }),
  })
  const noSide = await fixture.controller.toggle()
  assert.equal(noSide.kind, 'info')
  assert.equal(fixture.effects.forks.length, 0, 'Alt+S without an active side must not fork')
  const viewerFixture = makeFixture()
  viewerFixture.effects.viewerViewing = true
  assert.equal((await viewerFixture.controller.toggle()).kind, 'info')
  assert.equal(viewerFixture.effects.exitView, 1, 'Alt+S leaves Subagent Viewer before main Side rule')

  const ref = await openSide(fixture)
  fixture.app.visible = 'side draft text'
  const exiting = await fixture.controller.toggle()
  assert.equal(exiting.kind, 'success')
  assert.equal(fixture.app.visible, 'main draft')
  assert.equal(fixture.app.getSideDraft(ref.sideSessionId), 'side draft text')
  assert.ok(fixture.effects.archives.includes(ref.sideSessionId))
  const reentered = await fixture.controller.toggle()
  assert.equal(reentered.kind, 'success', 'the remembered Side re-enters without a new fork')
  assert.equal(fixture.effects.forks.length, 1, 'remembered re-entry never forks')
  assert.equal(fixture.controller.read()?.id, ref.sideSessionId)
  fixture.controller.exitToMain()

  // Quote the completed reply through the real controller.
  const second = makeFixture({ initialEvents: durableTurn('Quoted reply\nmore') })
  await openSide(second)
  const quoted = await second.controller.quoteSideToMain()
  assert.equal(quoted.kind, 'success')
  assert.ok(second.app.mainDraft.includes('> Quoted reply'))
  assert.ok(second.app.mainDraft.includes('> more'))
  assert.ok(!second.app.mainDraft.includes('action-card'))
  assert.equal(second.controller.isActive(), false)

  // Archived parent falls back to the clipboard instead of touching Main.
  const archivedParent = makeFixture({ initialEvents: durableTurn('Clipboard answer') })
  await openSide(archivedParent)
  archivedParent.markArchive('main-1', 'archived')
  const fallback = await archivedParent.controller.quoteSideToMain()
  assert.equal(fallback.kind, 'info')
  assert.deepEqual(archivedParent.effects.clipboard, ['Clipboard answer'])
  assert.equal(archivedParent.app.mainDraft, 'main draft')
  assert.equal(archivedParent.controller.isActive(), true)

  // Main quote is refused.
  assert.equal((await makeFixture().controller.quoteSideToMain()).kind, 'error')
})

test('side controller: lastSideAssistantText selects the Nth completed turn while quote stays on the latest', async () => {
  const fixture = makeFixture({
    initialEvents: [
      ...durableTurn('first side reply', 0),
      ...durableTurn('second side reply', 1),
      ...durableTurn('third side reply', 2),
    ],
  })
  const ref = await openSide(fixture)
  assert.equal(fixture.controller.lastSideAssistantText(ref, 1), 'third side reply')
  assert.equal(fixture.controller.lastSideAssistantText(ref, 2), 'second side reply')
  assert.equal(fixture.controller.lastSideAssistantText(ref, 3), 'first side reply')
  assert.equal(fixture.controller.lastSideAssistantText(ref, 4), undefined)
  assert.equal(fixture.controller.lastSideAssistantText(ref, 0), undefined)

  const quoted = await fixture.controller.quoteSideToMain()
  assert.equal(quoted.kind, 'success')
  assert.ok(fixture.app.mainDraft.includes('> third side reply'))
  assert.ok(!fixture.app.mainDraft.includes('second side reply'))
})

test('side controller: external archive auto-exits, live event fold and side stop idle proof', async () => {
  const fixture = makeFixture({ initialEvents: durableTurn('initial') })
  await openSide(fixture)
  assert.deepEqual(await fixture.controller.interrupt(), { kind: 'committed', value: undefined })
  assert.deepEqual(fixture.effects.cancels, ['side-1'])
  const sinks = fixture.liveSinks()
  assert.ok(sinks !== undefined)
  const before = fixture.effects.refreshes
  const compactionStart = { type: 'compaction/start', seq: 90, time: 90, data: { compactionId: 'c1' } } as unknown as Event
  sinks.onDurableEvent(compactionStart)
  assert.equal(fixture.controller.read()?.compactionPhase, 'summarizing')
  assert.ok(fixture.effects.routes.some(route => route.event === compactionStart))
  sinks.onSessionSnapshotChanged()
  assert.ok(fixture.effects.refreshes > before)

  fixture.setRunning(true)
  fixture.setCancelOutcome({ kind: 'committed', value: undefined })
  const ref = fixture.controller.activeSideRef()!
  const stopPromise = fixture.controller.stopForExit(ref, new AbortController().signal)
  await Promise.resolve()
  fixture.setRunning(false)
  sinks.onSessionSnapshotChanged()
  assert.deepEqual(await stopPromise, { kind: 'stopped' })
  assert.ok(fixture.effects.pins.includes(ref.sideSessionId))
  assert.ok(fixture.effects.pinReleases.includes(ref.sideSessionId))

  fixture.markArchive(ref.sideSessionId, 'archived')
  assert.equal(fixture.controller.isActive(), false)
  assert.ok(fixture.effects.notifications.some(n => n.text.includes('archived')))
  assert.equal(fixture.app.visible, 'main draft')
})

test('side controller: a refold preserves the active history window anchor', async () => {
  const initial = Array.from({ length: 25 }, (_, turn) => durableTurn(`answer ${turn}`, turn)).flat()
  const fixture = makeFixture({ initialEvents: initial })
  await openSide(fixture)
  const read = fixture.controller.read()
  assert.ok(read !== undefined)
  const window = read.window
  assert.equal(window.moveOlder(), true, 'the Side starts an older history page')
  const anchored = window.state()
  assert.equal(anchored.mode, 'history')
  assert.ok(anchored.endTurn !== undefined)

  const next = [
    ...initial,
    ...durableTurn('answer 25', 25),
  ]
  fixture.setDurable(next, 2)
  const before = fixture.effects.refreshes
  fixture.liveSinks()?.onWindowRefoldRequired()
  const deadline = Date.now() + 1000
  while (fixture.effects.refreshes <= before) {
    if (Date.now() > deadline) throw new Error('timed out waiting for Side refold')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(fixture.controller.read()?.window, window, 'the same window controller is updated in place')
  assert.deepEqual(window.state(), anchored, 'refold keeps history mode and the endTurn anchor')
  assert.equal(window.isLatest(), false)
})

test('side controller: exiting while the first prompt prepares cancels quietly and restores the Side draft', async () => {
  let entered!: () => void
  let release!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const fixture = makeFixture({
    preparePrompt: async (_sessionId, text) => {
      entered()
      await gate
      return { text }
    },
  })
  const opening = fixture.controller.openNewSide('keep first prompt')
  await started
  fixture.app.setSideDraft('side-1', 'existing ')
  assert.equal(fixture.controller.exitToMain(), true)
  release()
  assert.deepEqual(await opening, { kind: 'cancelled' })
  assert.equal(fixture.effects.prompts.length, 0, 'the stale first prompt never reaches the Side writer')
  assert.equal(fixture.app.getSideDraft('side-1'), 'existing \n\nkeep first prompt',
    'the submitted prompt restores onto the parked Side draft without overwriting it')
  assert.deepEqual(fixture.effects.notifications, [], 'a user-initiated exit produces no spurious error toast')
})

test('side controller: cleanup is memoized, bounded, and runs archiveUnused concurrently', async () => {
  const started: string[] = []
  let sawSignal: AbortSignal | undefined
  const fixture = makeFixture({
    archiveUnused: async (id, signal) => {
      started.push(id)
      sawSignal = signal
      await new Promise<void>((resolve) => {
        signal?.addEventListener('abort', () => resolve(), { once: true })
        if (signal?.aborted) resolve()
      })
      return { kind: 'cancelled' }
    },
  })
  await openSide(fixture)
  fixture.controller.exitToMain({ restoreMainDraft: false })
  // pending archiveUnused from exit uses the live signal; first call starts it.
  const start = Date.now()
  const cleanup = fixture.controller.cleanupCreatedSidesOnExit()
  assert.equal(fixture.controller.cleanupCreatedSidesOnExit(), cleanup, 'cleanup promise is memoized')
  fixture.controller.dispose()
  await cleanup
  assert.ok(sawSignal !== undefined)
  assert.ok(sawSignal?.aborted === true, 'the 1500ms cleanup budget aborts the archive call')
  assert.ok(Date.now() - start <= 2500, 'cleanup is bounded')
  assert.ok(started.includes('side-1'))
})

test('side controller: a fork resolving after teardown or dispose is still tracked and archived', async () => {
  const waitFor = async (predicate: () => boolean): Promise<void> => {
    const deadline = Date.now() + 1000
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('timed out waiting for abandoned Side archive')
      await new Promise(resolve => setImmediate(resolve))
    }
  }
  let resolveTeardownFork!: (outcome: SidechatForkOutcome) => void
  const teardownFixture = makeFixture({
    fork: () => new Promise<SidechatForkOutcome>(resolve => { resolveTeardownFork = resolve }),
  })
  teardownFixture.markRow('side-abandoned-teardown', { origin: 'side', running: false })
  teardownFixture.markArchive('side-abandoned-teardown', 'current')
  const opening = teardownFixture.controller.openNewSide()
  assert.equal(teardownFixture.effects.forks.length, 1)
  teardownFixture.controller.teardownForSessionSwap()
  resolveTeardownFork({ kind: 'forked', sessionId: 'side-abandoned-teardown' })
  assert.deepEqual(await opening, { kind: 'cancelled' })
  await waitFor(() => teardownFixture.effects.archives.includes('side-abandoned-teardown'))
  assert.equal(teardownFixture.controller.isActive(), false)

  let resolveDisposeFork!: (outcome: SidechatForkOutcome) => void
  const disposeFixture = makeFixture({
    fork: () => new Promise<SidechatForkOutcome>(resolve => { resolveDisposeFork = resolve }),
  })
  disposeFixture.markRow('side-abandoned-dispose', { origin: 'side', running: false })
  disposeFixture.markArchive('side-abandoned-dispose', 'current')
  const disposing = disposeFixture.controller.openNewSide()
  assert.equal(disposeFixture.effects.forks.length, 1)
  disposeFixture.controller.dispose()
  resolveDisposeFork({ kind: 'forked', sessionId: 'side-abandoned-dispose' })
  assert.deepEqual(await disposing, { kind: 'cancelled' })
  await waitFor(() => disposeFixture.effects.archives.includes('side-abandoned-dispose'))
  assert.equal(disposeFixture.controller.isActive(), false)
})

test('side controller: a pending split router open is fenced after session teardown and never prompts or mounts', async () => {
  const waitFor = async (predicate: () => boolean, label: string): Promise<void> => {
    const deadline = Date.now() + 1000
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
      await new Promise(resolve => setImmediate(resolve))
    }
  }
  const pending: Array<(result: CompanionOpenResult) => void> = []
  const signals: Array<AbortSignal | undefined> = []
  const router: CompanionOpenRouter = {
    canSplitRight: () => true,
    open: (_spec, options) => {
      signals.push(options?.signal)
      return new Promise<CompanionOpenResult>(resolve => { pending.push(resolve) })
    },
  }
  const fixture = makeFixture({ router, initialEvents: durableTurn('answer') })
  fixture.markRow('side-1', { origin: 'side', running: false })
  fixture.markArchive('side-1', 'current')
  const opening = fixture.controller.openNewSide('abandoned prompt')
  await waitFor(() => pending.length === 1, 'pending split router call')
  fixture.controller.teardownForSessionSwap()
  assert.equal(signals[0]?.aborted, true, 'teardown aborts the per-open router signal')
  pending[0]!({ kind: 'opened-pane', host: 'tmux', paneId: '%9' })
  assert.deepEqual(await opening, { kind: 'cancelled' })
  assert.equal(fixture.effects.prompts.length, 0, 'a cancelled split open never sends its first prompt')
  assert.equal(fixture.controller.isActive(), false)
  await waitFor(() => fixture.effects.archives.includes('side-1'), 'abandoned fork archive')

  fixture.markRow('side-existing', { origin: 'side', running: false })
  fixture.markArchive('side-existing', 'current')
  const existing = fixture.controller.openExistingSide('main-1', 'side-existing')
  await waitFor(() => pending.length === 2, 'pending existing split router call')
  fixture.controller.teardownForSessionSwap()
  pending[1]!({ kind: 'opened-pane', host: 'tmux', paneId: '%10' })
  assert.deepEqual(await existing, { kind: 'cancelled' })
  assert.equal(fixture.controller.isActive(), false)
  assert.equal(fixture.effects.prompts.length, 0)
})

test('side controller: a fork abandoned by waitUntilListed throw or non-listed is archived', async () => {
  const waitFor = async (predicate: () => boolean): Promise<void> => {
    const deadline = Date.now() + 1000
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('timed out waiting for abandoned Side archive')
      await new Promise(resolve => setImmediate(resolve))
    }
  }
  const throwing = makeFixture({
    fork: async () => ({ kind: 'forked', sessionId: 'side-wait-throw' }),
    waitUntilListed: async () => { throw new Error('list failed') },
  })
  throwing.markRow('side-wait-throw', { origin: 'side', running: false })
  throwing.markArchive('side-wait-throw', 'current')
  assert.equal((await throwing.controller.openNewSide()).kind, 'error')
  await waitFor(() => throwing.effects.archives.includes('side-wait-throw'))

  const disconnected = makeFixture({
    fork: async () => ({ kind: 'forked', sessionId: 'side-wait-disconnected' }),
    waitUntilListed: async () => 'disconnected',
  })
  disconnected.markRow('side-wait-disconnected', { origin: 'side', running: false })
  disconnected.markArchive('side-wait-disconnected', 'current')
  assert.equal((await disconnected.controller.openNewSide()).kind, 'error')
  await waitFor(() => disconnected.effects.archives.includes('side-wait-disconnected'))
})

test('Remote side view: companion reference, open-error release, live ingress, refold and release order', async () => {
  const log: string[] = []
  let readyResolve!: () => void
  let readyPromise = new Promise<void>((resolve) => { readyResolve = resolve })
  let openState: 'loading' | 'open' | 'error' = 'loading'
  let binding = {
    session: {
      getSnapshot: () => ({ running: true, openState }),
      subscribe: () => () => {},
      projections: { faceOf: () => ({ subscribe: () => () => {} }) },
    },
    eventSource: { getSnapshot: () => ({ revision: 3 }) },
  }
  let bindingPresent = true
  const sessions = {
    binding: (id: string) => bindingPresent && id === 'side-1' ? binding : undefined,
    list: {
      getSnapshot: () => ({ byId: { 'side-1': { origin: 'side' as const, running: true } } }),
      subscribe: () => () => {},
    },
    retain: (target: unknown, options: { signal?: AbortSignal }) => {
      const id = typeof target === 'string' ? target : String((target as { sideSessionId?: string }).sideSessionId ?? '')
      log.push(`retain:${id}:${options.signal === undefined ? 'no-signal' : 'signal'}`)
      return {
        sessionId: id,
        binding,
        ready: readyPromise,
        release: () => log.push(`release:${id}`),
      }
    },
  }
  const ingest = {
    subscribe(_sessionId: string, sinks: RemoteLiveIngressSinks, hydrate: RemoteLiveIngressHydrate | undefined) {
      log.push(`subscribe:${String(hydrate?.revision)}`)
      return {
        dispose: () => log.push('live.dispose'),
        acknowledgeWindowRefold: () => { log.push('ack'); return true },
        refoldEligible: () => true,
        sink: sinks,
      }
    },
  } as unknown as RemoteLiveIngress & { last?: RemoteLiveIngressSinks }
  let lastSinks: RemoteLiveIngressSinks | undefined
  const originalSubscribe = ingest.subscribe.bind(ingest)
  ;(ingest as { subscribe: typeof ingest.subscribe }).subscribe = (id, sinks, hydrate) => {
    lastSinks = sinks
    return originalSubscribe(id, sinks, hydrate)
  }
  const reads: string[] = []
  const loadOlder: string[] = []
  const source = createRemoteSideViewSource<Event>({
    sessions,
    reader: {
      read: async (id: string): Promise<PresentationReadSnapshot | undefined> => {
        reads.push(id)
        return {
          sessionId: id,
          durableEvents: durableTurn('remote side') as never,
          liveInputs: [],
          revision: 3,
          coverage: 'bounded',
          hasMore: true,
          loadingOlder: false,
          openState: 'open',
        }
      },
      loadOlder: async (id) => { loadOlder.push(id); return undefined },
    },
    liveIngress: ingest,
    generation: (() => {
      const stable = { id: 1 }
      return { getSnapshot: () => stable, subscribe: () => () => {} }
    })() as never,
    sideCwd: id => `/side/${id}`,
    asEvent: event => event as Event,
  })
  assert.equal(source.sessionRow('side-1')?.origin, 'side')
  assert.equal(source.sessionRow('side-1')?.running, true)
  assert.ok(source.subscribeSessions(() => {}) !== undefined)
  const pin = source.pinGeneration('side-1')
  assert.ok(pin !== undefined)
  pin?.release()

  log.length = 0
  const openedPromise = source.open({
    parentSessionId: 'main-1',
    sideSessionId: 'side-1',
    signal: new AbortController().signal,
  })
  assert.deepEqual(reads, [], 'open waits for reference.ready before reading')
  assert.deepEqual(log, ['retain:side-1:signal'], 'acquires the companion reference with the caller signal')
  openState = 'open'
  readyResolve()
  const view = await openedPromise
  assert.ok(view !== undefined)
  assert.equal(reads[0], 'side-1')
  assert.equal(view?.snapshot.activity, 'running')
  assert.equal(view?.snapshot.cwd, '/side/side-1')
  const seen: string[] = []
  const live = view?.subscribe({
    onDurableEvent: event => { seen.push(`durable:${event.type}`) },
    onLiveInput: () => { seen.push('live') },
    onWindowRefoldRequired: () => { seen.push('refold') },
    onSessionSnapshotChanged: () => { seen.push('snapshot') },
    onProjectionsChanged: changedKeys => { seen.push(`projections:${changedKeys.join(',')}`) },
  })
  assert.ok(live !== undefined)
  assert.ok(lastSinks !== undefined)
  lastSinks!.onDurableEvent('side-1', { type: 'turn/start', data: {} } as never)
  assert.deepEqual(seen, ['durable:turn/start'])
  lastSinks!.onProjectionsChanged('side-1', ['tokenUsage', 'inbox'])
  assert.deepEqual(seen, ['durable:turn/start', 'projections:tokenUsage,inbox'],
    'the Remote side view forwards the real projection key batch')
  await view?.loadOlder()
  assert.deepEqual(loadOlder, ['side-1'])
  const refold = await view?.rehydrate()
  assert.ok(refold?.commit !== undefined)
  const committed = refold!.commit!(() => { seen.push('commit') })
  assert.equal(committed, true)
  live!.dispose()
  view!.release()
  await view!.release()
  assert.ok(log.indexOf('live.dispose') < log.indexOf('release:side-1'), 'live ingress is disposed before the reference release')

  // An unobservable binding releases the acquired reference and returns undefined.
  bindingPresent = false
  const aborted = await source.open({
    parentSessionId: 'main-1',
    sideSessionId: 'side-1',
    signal: new AbortController().signal,
  })
  assert.equal(aborted, undefined)
  assert.equal(log.filter(item => item.startsWith('release:')).length >= 2, true)

  // Open failure rejects after releasing the reference.
  bindingPresent = true
  readyPromise = Promise.resolve()
  openState = 'error'
  binding = {
    ...binding,
    session: { ...binding.session, getSnapshot: () => ({ running: false, openState: 'error' as const, openError: new Error('open failed') }) },
  }
  await assert.rejects(source.open({
    parentSessionId: 'main-1',
    sideSessionId: 'side-1',
    signal: new AbortController().signal,
  }), /open failed/)

  bindingPresent = true
  readyPromise = Promise.resolve()
  openState = 'open'
  log.length = 0
  assert.equal(
    await source.withTransientOperationReference(
      'side-1',
      new AbortController().signal,
      () => { log.push('task'); return 42 },
    ),
    42,
  )
  assert.deepEqual(log, ['retain:side-1:signal', 'task', 'release:side-1'])
  log.length = 0
  await assert.rejects(
    source.withTransientOperationReference('side-1', new AbortController().signal, () => {
      throw new Error('transient task failed')
    }),
    /transient task failed/,
  )
  assert.deepEqual(log, ['retain:side-1:signal', 'release:side-1'],
    'the temporary companion reference is released even when the task throws')
})

test('side controller: an opened companion pane sends the first prompt through a transient reference and hands off cleanup ownership', async () => {
  const routerCalls: Array<{ readonly payload: unknown; readonly options: unknown }> = []
  const router: CompanionOpenRouter = {
    canSplitRight: () => true,
    open: async (spec, options) => {
      routerCalls.push({ payload: spec.payload, options })
      return { kind: 'opened-pane', host: 'tmux', paneId: '%9' }
    },
  }
  const fixture = makeFixture({ router })
  const result = await fixture.controller.openNewSide('first remote prompt')
  assert.deepEqual(result, { kind: 'success' })
  assert.deepEqual(routerCalls[0]?.payload, {
    kind: 'side',
    parentSessionId: 'main-1',
    sideSessionId: 'side-1',
    title: 'Side conversation',
    theme: 'dark',
  })
  assert.equal(fixture.effects.transientReferences.length, 1)
  assert.equal(fixture.effects.transientReferences[0]?.sessionId, 'side-1')
  assert.equal(fixture.effects.transientReferences[0]?.signal, fixture.deps.signal)
  assert.equal(fixture.effects.prompts.length, 1)
  assert.equal(fixture.effects.prompts[0]?.sessionId, 'side-1')
  assert.deepEqual(fixture.effects.prompts[0]?.text, { text: 'first remote prompt' })
  assert.equal(fixture.app.sideMode, undefined, 'the main Client did not mount a fullscreen side for the remote pane')
  assert.equal(fixture.controller.isActive(), false)
  await fixture.controller.cleanupCreatedSidesOnExit()
  assert.deepEqual(fixture.effects.archives, [],
    'D1: the companion pane owns the created side, so main-Client exit cleanup must not archive it')
})

test('side controller: a non-inserted remote first prompt falls back once to the clipboard with an honest notice', async () => {
  const router: CompanionOpenRouter = {
    canSplitRight: () => true,
    open: async () => ({ kind: 'opened-pane', host: 'tmux', paneId: '%10' }),
  }
  const fixture = makeFixture({ router })
  fixture.setPromptOutcome({
    kind: 'indeterminate',
    error: { code: 'session/unknown', message: 'unknown' },
  })
  const result = await fixture.controller.openNewSide('lost remote prompt')
  assert.equal(result.kind, 'error')
  assert.match(result.text ?? '', /Do not retry automatically/u)
  assert.match(result.text ?? '', /copied to the clipboard/u)
  assert.deepEqual(fixture.effects.clipboard, ['lost remote prompt'])
  assert.equal(fixture.effects.prompts.length, 1, 'an indeterminate prompt is never retried automatically')
  assert.equal(fixture.effects.transientReferences.length, 1)
})

test('side controller: openExistingSide forwards forceFullscreen and maps every router outcome without archiving', async () => {
  const seen: unknown[] = []
  const router: CompanionOpenRouter = {
    canSplitRight: () => true,
    open: async (_spec, options) => {
      seen.push(options)
      return { kind: 'opened-pane', host: 'tmux', paneId: '%11' }
    },
  }
  const fixture = makeFixture({ router })
  fixture.markRow('side-1', { origin: 'side', running: false })
  fixture.markArchive('side-1', 'current')
  const result = await fixture.controller.openExistingSide('main-1', 'side-1', { forceFullscreen: true })
  assert.deepEqual(result, { kind: 'success' })
  assert.equal((seen[0] as { forceFullscreen?: boolean } | undefined)?.forceFullscreen, true)
  assert.ok((seen[0] as { signal?: AbortSignal } | undefined)?.signal instanceof AbortSignal)
  assert.deepEqual(fixture.effects.archives, [])
})

test('side controller: a locked companion bypasses main ownership, keeps all runtime fences, and closes through onRequestExit', async () => {
  const fixture = makeFixture({
    lockedCompanion: { parentSessionId: 'locked-parent', sideSessionId: 'side-locked' },
    initialEvents: durableTurn('locked side answer'),
  })
  fixture.markRow('side-locked', { origin: 'side', running: false })
  fixture.markArchive('side-locked', 'current')
  assert.equal((await fixture.controller.openLockedCompanion('wrong-parent', 'side-locked')).kind, 'error')
  const opened = await fixture.controller.openLockedCompanion('locked-parent', 'side-locked')
  assert.deepEqual(opened, { kind: 'success' })
  assert.equal(fixture.effects.forks.length, 0, 'the locked side never uses the main ownership router or forks')
  assert.equal(fixture.app.sideMode?.sideSessionId, 'side-locked')
  assert.equal((await fixture.controller.openNewSide()).kind, 'error')
  assert.equal((await fixture.controller.openExistingSide('locked-parent', 'side-locked')).kind, 'error')
  assert.equal((await fixture.controller.toggle()).kind, 'error')

  // The fake main owner still reports main-1 as current; the locked target must ignore it.
  fixture.setParentScopeCurrent(false)
  const ref = fixture.controller.activeSideRef()!
  const scope = fixture.controller.captureLiveScope()!
  const token = fixture.controller.captureOwnerToken()!
  assert.equal(fixture.controller.isRefCurrent(ref), true)
  assert.equal(fixture.controller.isScopeCurrent(scope), true)
  assert.equal(fixture.controller.isOwnerTokenCurrent(token), true)
  assert.equal(await fixture.controller.withSideWriter(ref, () => 'side-writer'), 'side-writer')
  assert.equal(await fixture.controller.withScopeWriter(scope, () => 'scope-writer'), 'scope-writer')
  assert.deepEqual(await fixture.controller.interrupt(), { kind: 'committed', value: undefined })
  assert.equal(fixture.effects.cancels.at(-1), 'side-locked')
  assert.deepEqual(await fixture.controller.stopForExit(ref, new AbortController().signal), { kind: 'stopped' })
  assert.equal(fixture.controller.lastSideAssistantText(ref), 'locked side answer')

  assert.equal(fixture.controller.exitToMain(), true)
  assert.equal(fixture.effects.lockedExitRequests, 1)
  assert.deepEqual(fixture.effects.archives, [], 'exitToMain never archives the locked companion itself')
  assert.equal(fixture.controller.isActive(), false)
})

test('side controller: a disposed locked companion refuses stale writers and cleans up with an independent un-aborted signal', async () => {
  const signals: Array<AbortSignal | undefined> = []
  const fixture = makeFixture({
    lockedCompanion: { parentSessionId: 'locked-parent', sideSessionId: 'side-locked' },
    archiveUnused: async (_id, signal) => {
      signals.push(signal)
      return { kind: 'archived' }
    },
  })
  fixture.markRow('side-locked', { origin: 'side', running: false })
  fixture.markArchive('side-locked', 'current')
  const opened = await fixture.controller.openLockedCompanion('locked-parent', 'side-locked')
  assert.deepEqual(opened, { kind: 'success' })
  const ref = fixture.controller.activeSideRef()!
  const scope = fixture.controller.captureLiveScope()!
  const token = fixture.controller.captureOwnerToken()!
  fixture.abortSignal()
  fixture.controller.dispose()
  assert.equal(fixture.controller.isRefCurrent(ref), false)
  assert.equal(fixture.controller.isScopeCurrent(scope), false)
  assert.equal(fixture.controller.isOwnerTokenCurrent(token), false)
  assert.equal(fixture.controller.lastSideAssistantText(ref), undefined)
  await assert.rejects(
    () => fixture.controller.withSideWriter(ref, () => 'stale'),
    error => error instanceof SessionScopeSupersededError,
  )
  assert.deepEqual(await fixture.controller.interrupt(), { kind: 'cancelled' })
  const cleanup = fixture.controller.cleanupLockedCompanionOnExit()
  assert.equal(fixture.controller.cleanupLockedCompanionOnExit(), cleanup)
  await cleanup
  assert.deepEqual(fixture.effects.archives, ['side-locked'])
  assert.equal(signals.length, 1)
  assert.equal(signals[0]?.aborted, false, 'cleanup owns a fresh AbortController instead of the aborted lifecycle signal')
})

test('side controller: a locked companion open cancelled after view acquisition releases exactly once and never archives an unmounted target', async () => {
  let resolveOpen!: () => void
  let released = 0
  const fixture = makeFixture({
    lockedCompanion: { parentSessionId: 'locked-parent', sideSessionId: 'side-locked' },
    openView: async base => await new Promise<SideView<Event>>(resolve => {
      resolveOpen = () => {
        resolve({
          ...base,
          release: () => { released += 1 },
        })
      }
    }),
  })
  fixture.markRow('side-locked', { origin: 'side', running: false })
  fixture.markArchive('side-locked', 'current')
  const opening = fixture.controller.openLockedCompanion('locked-parent', 'side-locked')
  fixture.abortSignal()
  resolveOpen()
  assert.deepEqual(await opening, { kind: 'cancelled' })
  assert.equal(released, 1)
  await fixture.controller.cleanupLockedCompanionOnExit()
  assert.deepEqual(fixture.effects.archives, [], 'a failed mount never arms locked exit cleanup')
})

test('side controller: locked quote relay keeps the pane alive on inserted and falls back for refusals, errors, archived parent and oversized quotes', async () => {
  let relayOutcome: 'inserted' | 'refused-busy' = 'inserted'
  let relayThrows = false
  const requests: Array<{
    readonly requestId: string
    readonly targetSessionId: string
    readonly sourceSessionId: string
    readonly text: string
  }> = []
  const draft: RemoteCompanionDraftCapability = {
    watch: () => { throw new Error('companion Side never watches') },
    ack: async () => ({ ok: true, value: undefined }),
    insertQuote: async request => {
      requests.push(request)
      if (relayThrows) throw Object.assign(new Error('old host'), { code: 'gateway/method-unavailable' })
      return { ok: true, value: { outcome: relayOutcome } }
    },
  }
  const fixture = makeFixture({
    lockedCompanion: { parentSessionId: 'locked-parent', sideSessionId: 'side-locked' },
    companionDraft: draft,
    initialEvents: durableTurn('Quoted answer\nsecond line'),
  })
  fixture.markRow('side-locked', { origin: 'side', running: false })
  fixture.markArchive('side-locked', 'current')
  fixture.markArchive('locked-parent', 'current')
  await fixture.controller.openLockedCompanion('locked-parent', 'side-locked')
  const inserted = await fixture.controller.quoteSideToMain()
  assert.deepEqual(inserted, { kind: 'success', text: 'Quoted into main conversation.' })
  assert.equal(fixture.controller.isActive(), true, 'inserted keeps the companion Side alive')
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.targetSessionId, 'locked-parent')
  assert.equal(requests[0]?.sourceSessionId, 'side-locked')
  assert.equal(requests[0]?.text, '> Quoted answer\n> second line')
  assert.match(requests[0]?.requestId ?? '', /^[0-9a-f-]{36}$/u)
  assert.deepEqual(fixture.effects.clipboard, [])

  relayOutcome = 'refused-busy'
  const refused = await fixture.controller.quoteSideToMain()
  assert.equal(refused.kind, 'info')
  assert.match(refused.text ?? '', /copied quote to clipboard/u)
  assert.deepEqual(fixture.effects.clipboard, ['Quoted answer\nsecond line'])
  assert.equal(fixture.controller.isActive(), true)

  relayThrows = true
  const errored = await fixture.controller.quoteSideToMain()
  assert.equal(errored.kind, 'info')
  assert.deepEqual(fixture.effects.clipboard, ['Quoted answer\nsecond line', 'Quoted answer\nsecond line'])
  assert.equal(fixture.controller.isActive(), true)

  fixture.markArchive('locked-parent', 'archived')
  const beforeArchived = requests.length
  const archived = await fixture.controller.quoteSideToMain()
  assert.equal(archived.kind, 'info')
  assert.equal(requests.length, beforeArchived, 'an archived parent never reaches the relay')
  assert.equal(fixture.effects.clipboard.at(-1), 'Quoted answer\nsecond line')
  assert.equal(fixture.controller.isActive(), true)

  const largeText = 'x'.repeat(PI_TUI_COMPANION_DRAFT_MAX_TEXT_BYTES)
  const large = makeFixture({
    lockedCompanion: { parentSessionId: 'locked-parent', sideSessionId: 'side-locked' },
    companionDraft: draft,
    initialEvents: durableTurn(largeText),
  })
  large.markRow('side-locked', { origin: 'side', running: false })
  large.markArchive('side-locked', 'current')
  await large.controller.openLockedCompanion('locked-parent', 'side-locked')
  const beforeLarge = requests.length
  const oversized = await large.controller.quoteSideToMain()
  assert.equal(oversized.kind, 'info')
  assert.equal(requests.length, beforeLarge, 'a quote over 64 KiB is never sent to the relay')
  assert.deepEqual(large.effects.clipboard, [largeText])
})

test('side controller: external archive of a locked companion asks the pane to close with honest copy', async () => {
  const fixture = makeFixture({
    lockedCompanion: { parentSessionId: 'locked-parent', sideSessionId: 'side-locked' },
    initialEvents: durableTurn('locked answer'),
  })
  fixture.markRow('side-locked', { origin: 'side', running: false })
  fixture.markArchive('side-locked', 'current')
  await fixture.controller.openLockedCompanion('locked-parent', 'side-locked')
  fixture.markArchive('side-locked', 'archived')
  assert.equal(fixture.controller.isActive(), false)
  assert.equal(fixture.effects.lockedExitRequests, 1)
  assert.ok(fixture.effects.notifications.some(n => n.text === 'The side conversation was archived — closing pane.'))
})

test('side live input schedules coalesced paints and projections refresh pending input only for inbox', async () => {
  const fixture = makeFixture()
  await openSide(fixture)
  const sinks = fixture.liveSinks()
  assert.ok(sinks !== undefined)
  fixture.effects.repaints = 0
  fixture.effects.scheduledPaints = 0
  const chunk = (text: string) => ({
    kind: 'chunk' as const,
    sessionId: 'side-1',
    attemptId: 'attempt-1',
    turn: 0,
    step: 0,
    time: 1_700_000_100_000,
    chunk: { type: 'text-delta' as const, index: 0, text },
  })
  sinks.onLiveInput(chunk('first'))
  sinks.onLiveInput(chunk(' second'))
  assert.equal(fixture.effects.scheduledPaints, 2, 'every live chunk schedules the coalesced paint path')
  assert.equal(fixture.effects.repaints, 0, 'live chunks never force a synchronous repaint')

  const beforeRefreshes = fixture.effects.refreshes
  const beforePending = fixture.effects.pendingRefreshes
  sinks.onProjectionsChanged(['tokenUsage'])
  sinks.onProjectionsChanged(['piTuiPerformance'])
  assert.equal(fixture.effects.refreshes, beforeRefreshes + 2, 'unrelated projections still refresh status')
  assert.equal(fixture.effects.pendingRefreshes, beforePending, 'unrelated projections never re-join pending input')
  sinks.onProjectionsChanged(['tokenUsage', 'inbox'])
  assert.equal(fixture.effects.refreshes, beforeRefreshes + 3)
  assert.equal(fixture.effects.pendingRefreshes, beforePending + 1, 'the inbox projection re-joins pending input')
})
