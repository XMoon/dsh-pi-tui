import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterEach, test, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { createApplicationEvents } from '../../../src/app/surface/application-events.ts'
import { createEventRouting } from '../../../src/app/surface/event-routing.ts'
import { createOpeningJournal } from '../../../src/app/surface/opening-journal.ts'
import {
  createSplitClientInteractionDelivery,
  type SplitClientInteractionEventsSource,
} from '../../../src/app/remote-process/client-interaction-delivery.ts'
import {
  createViewerRuntime,
  type ViewerChildLiveSinks,
  type ViewerChildSource,
  type ViewerChildView,
} from '../../../src/app/surface/viewer-runtime.ts'
import type { SessionPresentationEvent } from '../../../src/app/surface/session-presentation.ts'
import type { SurfaceRuntime } from '../../../src/app/surface/runtime.ts'
import { TuiApp } from '../../../src/tui-app.ts'
import { runOwned } from '../../../src/runtime/process/tasks.ts'
import { createDiag } from '../../../src/runtime/process/diagnostics.ts'
import { DraftImageStore } from '../../../src/client/media/image/draft-store.ts'
import { DraftFileStore } from '../../../src/client/media/attachment/file-draft.ts'
import { toolSummaryKeys } from '../../../src/tui/transcript/tool-presentation.ts'
import { displaySeamStub } from '../../support/display-seam-stub.ts'
import { createAppLifecycleGuard } from '../../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../../support/virtual-terminal.ts'
import { sessionScopeFacts } from '../../support/session-scope-facts.ts'
import { createCommandSurface, type CommandSurfaceDeps } from '../../../src/app/command/surface.ts'
import { createClientCommandRegistry } from '../../../src/app/command/client-command-registry.ts'
import type { ModelSelectionValue } from '../../../src/domain/session/model-selection.ts'
import type { ModelPickerDirectory, ModelPickerRequest, ModelPresentation } from '../../../src/app/command/model-presentation.ts'
import type { SubagentSelectModelRequest } from '../../../src/runtime/subagent-port.ts'
import type { ModelSelectionDto } from '../../../src/runtime/catalog-port.ts'
import type { OperationResult } from '../../../src/runtime/write-outcome.ts'

const { started, disposeAll } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeAll() })

const PARENT = 'session-parent'
const CHILD = 'session-child'
const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })

function mountLockedViewer(options: { readonly promptThrows?: boolean } = {}) {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  started.add(app)
  let cleanedUp = false
  const view: ViewerChildView<SessionPresentationEvent> = {
    childSessionId: CHILD,
    parentSessionId: PARENT,
    snapshot: { durableEvents: [], liveInputs: [], activity: 'inactive', cwd: '', revision: 1 },
    rehydrate: async () => undefined,
    loadOlder: async () => {},
    currentActivity: () => 'inactive',
    subscribe: () => ({ dispose() {} }),
    release: () => {},
  }
  const childView: ViewerChildSource<SessionPresentationEvent> = {
    open: async () => view,
    childWriterSubject: () => undefined,
  }
  const surface = {
    app,
    routeSessionEvent: () => {},
    repaint: () => {},
    schedulePaint: () => {},
    refreshPendingInput: () => {},
    display: displaySeamStub(),
    restoreMainTranscriptAnchor: () => {},
  } as unknown as SurfaceRuntime<SessionPresentationEvent>
  const viewer = createViewerRuntime<SessionPresentationEvent>({
    surface,
    isCleanedUp: () => cleanedUp,
    summaryKeys: toolSummaryKeys,
    currentSessionId: () => undefined,
    viewerParentSessionId: () => PARENT,
    liveParentSessionId: () => PARENT,
    childView,
    refreshStatus: () => {},
    restoreMainTranscriptAnchor: () => {},
    runDetached: () => {},
  })
  let exitRequests = 0
  let permissionCycles = 0
  let releases = 0
  let active = 0
  let writerSectionCalls = 0
  let steers = 0
  const notices: string[] = []
  const prompts: Array<{ parentSessionId: string; childSessionId: string; text: string }> = []
  const steerSubject = { session: { id: CHILD } }
  const deps = {
    lockedViewer: true,
    archiveEligibility: () => 'current' as const,
    submission: {
      beginClientWrite: () => {
        active += 1
        let released = false
        return () => {
          if (released) return
          released = true
          active -= 1
          releases += 1
        }
      },
      withWriterSection: () => Promise.reject(new Error('the locked viewer must not require the main writer section')),
    },
    queueManager: { open: () => {} },
    viewer,
    surface: {
      app,
      display: { getViewerGeneration: () => app.getViewerGeneration() },
      handleTerminalFocus: () => {},
      noteUserInput: () => {},
      openTasksBrowser: () => {},
    },
    status: { cyclePermission: () => { permissionCycles += 1 } },
    settings: { busyEnter: () => false },
    client: {},
    drafts: { images: new DraftImageStore(), files: new DraftFileStore() },
    imageLimits: () => undefined,
    rewind: {},
    subagentDelivery: {
      queueSubjectFor: (childId: string) =>
        viewer.viewedQueueAuthority()?.childSessionId === childId ? steerSubject : undefined,
      pendingInputReader: {
        snapshot: () => ({
          running: true,
          items: [{ id: 'queued-1', placement: 'queued' }],
        }) as never,
      },
      writer: {
        prompt: async () => { throw new Error('must not prompt the parent') },
        updateQueue: async () => {
          steers += 1
          return { kind: 'committed' }
        },
      },
      writerSection: async <T>(task: () => Promise<T>): Promise<T> => {
        writerSectionCalls += 1
        return await task()
      },
      subagent: {
        prompt: async (request: {
          parentSessionId: string
          childSessionId: string
          content: Array<{ text?: string }>
        }) => {
          if (options.promptThrows === true) throw new Error('rejected by Host')
          prompts.push({
            parentSessionId: request.parentSessionId,
            childSessionId: request.childSessionId,
            text: request.content.map(part => part.text ?? '').join(''),
          })
          return { kind: 'ok' as const, messageId: 'msg-1' }
        },
      },
      hostFile: { canonicalizeMentions: async (_scope: unknown, text: string) => text },
    },
    lifecycle: {
      runOwned: <T>(label: string, task: () => T | Promise<T>, owned?: {
        onResult?: (value: T) => void
        onError?: (error: unknown) => void
        onCancel?: (error: unknown) => void
      }): void => {
        runOwned(label, task, { diag, ...owned })
      },
      isCleanedUp: () => cleanedUp,
      requestExit: () => { exitRequests += 1 },
      liveAgent: () => ({ session: { id: PARENT } }),
      generation: () => 1,
      currentSessionId: () => undefined,
      viewerParentSessionId: () => PARENT,
      navigationEpoch: () => 1,
      signal: () => new AbortController().signal,
    },
  }
  const inert: unknown = new Proxy(function () {}, {
    get: (_target, key) => key === 'then' ? undefined : inert,
    apply: () => inert,
  })
  const full = new Proxy(deps as object, {
    get: (target, key) => key in target ? (target as Record<PropertyKey, unknown>)[key] : inert,
  }) as unknown as Parameters<typeof createApplicationEvents>[0]
  const events = createApplicationEvents(full).events
  const originalNotify = app.notify.bind(app)
  app.notify = (text, kind) => { notices.push(text); originalNotify(text, kind) }
  return {
    app,
    vt,
    viewer,
    events,
    notices,
    prompts,
    exitRequests: () => exitRequests,
    permissionCycles: () => permissionCycles,
    releases: () => releases,
    active: () => active,
    writerSectionCalls: () => writerSectionCalls,
    steers: () => steers,
    cleanup: () => {
      cleanedUp = true
      viewer.dispose()
      app.dispose()
    },
  }
}

test('viewer subject changes notify subscribers and accept the locked parent session', async () => {
  const h = mountLockedViewer()
  const changes: number[] = []
  const throwingListener = (): void => { throw new Error('subscriber failed') }
  h.viewer.subscribeSubjectChange(throwingListener)
  const unsubscribe = h.viewer.subscribeSubjectChange(() => { changes.push(1) })
  await h.viewer.enterView(CHILD, 'child', 'continuable', PARENT, 'inactive', 1)
  assert.equal(h.viewer.read()?.access, 'interactive-direct-child')
  assert.equal(h.viewer.viewedQueueAuthority()?.parentSessionId, PARENT)
  assert.equal(h.viewer.viewedQueueAuthority()?.childSessionId, CHILD)
  assert.equal(changes.length, 1, 'committing the viewing state wakes subscribers, even when one throws')
  assert.equal(h.viewer.exitView(), true)
  assert.equal(changes.length, 2, 'clearing the viewing state wakes subscribers')
  assert.equal(h.viewer.viewedQueueAuthority(), undefined)
  await h.viewer.enterView(CHILD, 'child', 'continuable', PARENT, 'inactive', 1)
  h.viewer.dispose()
  assert.equal(changes.length, 4, 'dispose wakes subscribers after releasing the viewing state')
  unsubscribe()
  h.cleanup()
})

test('locked viewer Escape and back request process exit while permission cycling is inert', async () => {
  const h = mountLockedViewer()
  assert.equal(h.events.lockedViewer, true)
  await h.viewer.enterView(CHILD, 'child', 'continuable', PARENT, 'inactive', 1)
  assert.equal(h.events.onSingleEscape?.(), true)
  assert.equal(h.exitRequests(), 1)
  assert.equal(h.viewer.isViewing(), true, 'the locked viewer does not exit locally; the process detach owns exit')
  h.events.onViewerBack?.()
  assert.equal(h.exitRequests(), 2)
  h.events.onCyclePermission?.()
  assert.equal(h.permissionCycles(), 0)
  h.cleanup()
})

test('locked viewer Ctrl+C and Ctrl+D request process exit in both viewer modes', async () => {
  for (const mode of ['continuable', 'one-shot'] as const) {
    const vt = new VirtualTerminal(80, 24)
    let exits = 0
    const app = new TuiApp(vt, {
      onSubmit: () => {},
      onExit: () => { exits += 1 },
      onSingleEscape: () => true,
      lockedViewer: true,
    })
    app.start()
    started.add(app)
    app.setViewerMode({
      parentSessionId: PARENT,
      childSessionId: CHILD,
      label: 'child',
      mode,
      activity: mode === 'continuable' ? 'running' : 'inactive',
    })
    await vt.waitForRender()
    vt.sendInput('\x03')
    await vt.waitForRender()
    assert.equal(exits, 1, `${mode}: Ctrl+C exits the locked viewer`)
    vt.sendInput('\x04')
    await vt.waitForRender()
    assert.equal(exits, 2, `${mode}: Ctrl+D exits the locked viewer`)
    app.dispose()
  }
})

test('locked viewer follow-up accepts the viewer parent and passes the writer section through', async () => {
  const h = mountLockedViewer()
  await h.viewer.enterView(CHILD, 'child', 'continuable', PARENT, 'inactive', 1)
  h.app.setEditorText('')
  h.events.onSubagentSubmit!({
    parentSessionId: PARENT,
    childSessionId: CHILD,
    text: 'follow this child',
    gesture: 'enter',
  })
  await vi.waitFor(() => assert.equal(h.releases(), 1))
  assert.deepEqual(h.prompts, [{
    parentSessionId: PARENT,
    childSessionId: CHILD,
    text: 'follow this child',
  }])
  assert.equal(h.active(), 0)
  h.events.onSubagentSubmit!({
    parentSessionId: PARENT,
    childSessionId: CHILD,
    text: '',
    gesture: 'accelerated',
  })
  await vi.waitFor(() => assert.equal(h.steers(), 1))
  await vi.waitFor(() => assert.equal(h.releases(), 2))
  assert.ok(h.writerSectionCalls() >= 1, 'the locked writer section is a direct pass-through')
  assert.equal(h.active(), 0)
  h.cleanup()
})

test('locked viewer rejected follow-up restores the child draft through the viewer parent', async () => {
  const h = mountLockedViewer({ promptThrows: true })
  await h.viewer.enterView(CHILD, 'child', 'continuable', PARENT, 'inactive', 1)
  h.app.setEditorText('')
  h.events.onSubagentSubmit!({
    parentSessionId: PARENT,
    childSessionId: CHILD,
    text: 'restore me',
    gesture: 'enter',
  })
  await vi.waitFor(() => assert.equal(h.releases(), 1))
  assert.equal(h.app.getDraft(), 'restore me')
  assert.ok(h.notices.some(text => text.includes('could not send to child')), JSON.stringify(h.notices))
  h.cleanup()
})

function mountCompanionModelHarness(options: {
  readonly register: boolean
  readonly mode?: 'one-shot' | 'continuable'
  readonly access?: 'interactive-direct-child' | 'readonly-one-shot' | 'readonly-nested'
}) {
  const vt = new VirtualTerminal(100, 30)
  const notices: string[] = []
  const requests: ModelPickerRequest[] = []
  const selectRequests: SubagentSelectModelRequest[] = []
  let command: ReturnType<typeof createCommandSurface<ModelSelectionValue, string, never>> | undefined
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    onFooterModelOpen: () => command?.openModelPicker('models'),
    footerModelAvailable: () => command?.modelPickerAvailable() === true,
  })
  app.start()
  started.add(app)
  const view = {
    mode: options.mode ?? 'continuable',
    access: options.access ?? 'interactive-direct-child',
  }
  const directory: ModelPickerDirectory = {
    directory: {
      default: { provider: 'deepseek', model: 'child-model' },
      routableProviders: ['deepseek'],
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [
          { id: 'child-model', name: 'Child Model' },
          { id: 'selected-model', name: 'Selected Model' },
        ],
      }],
      failures: [],
    },
    current: { provider: 'deepseek', model: 'child-model' },
  }
  const presentation: ModelPresentation = {
    notify: (message) => { notices.push(message) },
    open: (request) => {
      requests.push(request)
      return {
        setLoading: () => {},
        setDirectory: () => {},
        setLoadError: () => {},
        isDisposed: () => false,
        close: () => {},
      }
    },
  }
  const scopeFacts = sessionScopeFacts(() => undefined, () => 0)
  const ctx = new Context()
  const selection: OperationResult<ModelSelectionDto> = {
    ownership: 'current',
    outcome: { kind: 'committed', value: { provider: 'deepseek', model: 'selected-model' } },
  }
  const deps = {
    ctx,
    logError: () => {},
    diag,
    signal: new AbortController().signal,
    app: () => app,
    notify: (text: string) => { notices.push(text) },
    liveAgent: () => undefined,
    sessionScope: {
      capture: () => scopeFacts.captureSessionScope(),
      captureLive: () => undefined,
      isCurrent: (scope: never) => scopeFacts.isSessionScopeCurrent(scope),
    },
    ownership: { generation: () => 0, currentSessionId: () => undefined },
    transition: { pending: () => false, run: async (task: () => Promise<unknown>) => task() },
    clientCommands: createClientCommandRegistry(parseCommand),
    direct: {
      sessionStats: async () => undefined,
      lastAssistantText: async () => undefined,
      promptAdmission: async (_agent: never, _hasImages: boolean, task: () => Promise<unknown>) => task(),
    },
    catalog: { skills: {} } as never,
    toCatalogAgent: (agent: never) => agent,
    presets: {
      launch: undefined,
      pending: () => undefined,
      setPending: () => {},
      current: () => undefined,
      blank: () => undefined,
    },
    clientCwd: '/client',
    surface: {
      setNotificationMode: () => {},
      setNotificationMethod: () => {},
      currentNotificationMode: () => 'focused',
      currentNotificationMethod: () => 'auto',
      setTerminalProgressMode: () => {},
      openJobView: () => {},
      openTasksBrowser: () => {},
      openScheduleWorkspace: () => ({ kind: 'success' }),
      composer: () => app,
      deliveredFilesSnapshot: () => undefined,
      installTspCommandCompletions: () => {},
      installTspInlineAttachmentStager: () => {},
      tspCommandPickerCapabilities: () => ({}),
    },
    backend: {
      kind: 'remote',
      sessionReader: {} as never,
      sessionWorkspaceFacts: {} as never,
      hostDirectoryBrowse: {} as never,
      sessionWriter: {} as never,
      interaction: {} as never,
      catalog: {
        models: {
          available: () => true,
          loadDirectory: async () => directory,
          defaultSelection: () => ({ provider: 'deepseek', model: 'child-model' }),
          sessionSelection: () => ({ provider: 'deepseek', model: 'child-model' }),
          childSessionSelection: () => ({ provider: 'deepseek', model: 'child-model' }),
          selectSessionModel: async () => { throw new Error('parent model write must not run') },
          discoverModels: async () => [],
          listConfigurableProviders: () => [],
        },
        presets: { available: () => false },
        skills: { available: () => false },
      },
      config: {} as never,
      hostFile: {} as never,
      webAccess: {} as never,
      acpAccess: {} as never,
      hostShellCompletion: {} as never,
    },
    session: {
      ensureSession: async () => {},
      withWriter: async (_scope: never, task: () => Promise<unknown>) => task(),
      switchSession: async () => undefined,
      forkSession: async () => ({ kind: 'committed', value: undefined }),
      isNavigationCurrent: () => false,
      transitionTo: async () => ({ ok: false, message: 'not exercised' }),
    },
    status: {
      forceContextMeasurementResult: () => ({ value: undefined, observation: 'unavailable' }),
      sessionCwd: () => '/client',
      refresh: () => {},
      updateWelcomeCard: () => {},
      subscribeSessionScopeInvalidation: () => () => {},
    },
    settings: { applyFooterSettings: () => {}, setDisplayPreset: () => ({ applied: true }) },
    model: { selected: undefined, setPending: () => {} } as never,
    viewer: { enterView: async () => {} },
    drafts: { images: {} as never, files: {} as never },
    extensions: { current: () => undefined, recordError: () => {}, clearError: () => {} },
    pluginManager: { page: () => undefined },
    client: { runCopyCommand: async () => true, copyEnv: {} },
    submission: {
      prepareDeps: () => ({}) as never,
      settleQueueRecalls: () => {},
      beginClientWrite: () => () => {},
    },
    promptState: {
      progressUpdates: { mode: 'milestones' },
      responseStyle: { style: 'default' },
      gitAttribution: { mode: 'off' },
    },
    tuiSettings: undefined,
    displayState: { preset: 'full' } as never,
    agents: {} as never,
    imageLimits: () => undefined,
    openRewindPicker: () => {},
    requestExit: () => {},
    exit: () => {},
    modelPresentation: () => presentation,
    workspaceArchive: () => ({ archiveState: () => 'current' as const }),
    viewedSubagent: () => ({
      parentSessionId: PARENT,
      childSessionId: CHILD,
      mode: view.mode,
      access: view.access,
      viewerGeneration: app.getViewerGeneration(),
    }),
    selectSubagentModel: async (request: SubagentSelectModelRequest) => {
      selectRequests.push(request)
      return selection
    },
  } as unknown as CommandSurfaceDeps<ModelSelectionValue, never>
  const surface = createCommandSurface<ModelSelectionValue, string, never>(deps)
  surface.attachRuntime()
  if (options.register) surface.registerCompanionModel()
  command = surface
  return { vt, app, command: surface, notices, requests, selectRequests, view }
}

test('an interactive direct child installs only /model and its picker reaches selectSubagentModel', async () => {
  const h = mountCompanionModelHarness({ register: true })
  try {
    assert.equal(h.command.modelPickerAvailable(), true)
    assert.deepEqual(h.command.runner().clientCommands.list().map(entry => entry.name), ['model'])
    assert.equal(h.command.sessionBrowserAvailable(), false)
    assert.equal(h.command.tasksBrowserUiAvailable(), false)
    h.app.setViewerMode({
      parentSessionId: PARENT,
      childSessionId: CHILD,
      label: 'research',
      mode: 'continuable',
      activity: 'inactive',
    })
    await h.vt.waitForRender()

    // The footer model action is the same command entry the surface wires.
    h.command.openModelPicker('models')
    await vi.waitFor(() => assert.equal(h.requests.length, 1))
    const footerRequest = h.requests[0]!
    assert.equal(await footerRequest.apply({ provider: 'deepseek', model: 'selected-model' }), 'committed')
    assert.deepEqual(h.selectRequests, [{
      childSessionId: CHILD,
      provider: 'deepseek',
      model: 'selected-model',
    }])
    assert.ok(h.notices.includes('model selection saved for subagent'))

    // Bare /model typed into the interactive child viewer goes through the
    // same command entry instead of becoming a child prompt.
    h.vt.sendInput('/model')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await vi.waitFor(() => assert.equal(h.requests.length, 2))
    const typedRequest = h.requests[1]!
    assert.equal(await typedRequest.apply({ provider: 'deepseek', model: 'selected-model' }), 'committed')
    assert.equal(h.selectRequests.length, 2)
    assert.equal(h.app.getDraft(), '')

    // A viewer state mutation that is no longer interactive is refused by
    // the command handler before opening any picker or writing the child.
    h.view.access = 'readonly-nested'
    h.command.openModelPicker('models')
    await vi.waitFor(() => assert.ok(h.notices.some(text => text.includes('only available for continuable subagents'))))
    assert.equal(h.requests.length, 2)
    assert.equal(h.selectRequests.length, 2)
  } finally {
    h.app.dispose()
  }
})

test('a one-shot or nested companion does not register /model and refuses its picker', async () => {
  for (const access of ['readonly-one-shot', 'readonly-nested'] as const) {
    const h = mountCompanionModelHarness({
      register: false,
      mode: access === 'readonly-one-shot' ? 'one-shot' : 'continuable',
      access,
    })
    try {
      assert.equal(h.command.modelPickerAvailable(), false)
      assert.deepEqual(h.command.runner().clientCommands.list(), [])
      h.command.openModelPicker('models')
      await vi.waitFor(() => assert.ok(h.notices.some(text => text.includes('the /model command is not registered'))))
      assert.equal(h.requests.length, 0)
      assert.equal(h.selectRequests.length, 0)
    } finally {
      h.app.dispose()
    }
  }
})

class InteractionSeat {
  private questionListener: ((this: unknown, request: Record<string, unknown>, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  private approvalListener: ((this: unknown, request: Record<string, unknown>, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  $on(event: string, listener: (this: unknown, request: Record<string, unknown>, next: () => Promise<unknown>) => Promise<unknown>): () => void {
    if (event === 'user-questions/request') this.questionListener = listener
    else this.approvalListener = listener
    return () => {}
  }
  emitQuestion(sessionId: string, request: Record<string, unknown>, next: () => Promise<unknown>): Promise<unknown> {
    assert.ok(this.questionListener)
    return this.questionListener.call({ sessionId }, request, next)
  }
  emitApproval(sessionId: string, request: Record<string, unknown>, next: () => Promise<unknown>): Promise<unknown> {
    assert.ok(this.approvalListener)
    return this.approvalListener.call({ sessionId }, request, next)
  }
}

test('a target request that arrives before viewing commit is presented only after the child subject commits', async () => {
  const h = mountLockedViewer()
  const seat = new InteractionSeat()
  const generation = { id: 1 }
  const delivery = createSplitClientInteractionDelivery({
    remote: seat as unknown as SplitClientInteractionEventsSource,
    sessions: { scopeOf: owner => (owner as { readonly sessionId?: string } | undefined)?.sessionId },
    generation: { getSnapshot: () => generation, subscribe: () => () => {} },
    admitSession: sessionId => sessionId === CHILD,
  })
  delivery.bindCommittedSession(
    () => h.viewer.read()?.id,
    listener => h.viewer.subscribeSubjectChange(listener),
  )
  const presented: string[] = []
  delivery.attachSurface(1, {
    onQuestion: async request => {
      presented.push(`question:${request.sessionId}`)
      return { answers: [] } as never
    },
    onApproval: async request => {
      presented.push(`approval:${request.sessionId}`)
      return 'allowed-once'
    },
  })
  let nextCalls = 0
  const question = seat.emitQuestion(
    CHILD,
    { questions: [{ id: 'q1', question: 'Continue?' }], wait: { callId: 'cold-question' } },
    async () => { nextCalls += 1; return { answers: [] } },
  )
  const approval = seat.emitApproval(
    CHILD,
    { toolName: 'interactive_probe', callId: 'cold-approval' },
    async () => { nextCalls += 1; return 'rejected' },
  )
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(presented, [], 'the requests wait while no child viewing subject is committed')
  assert.deepEqual(
    delivery.currentEligibleRequests().map(request => request.kind).sort(),
    ['approval', 'question'],
  )
  await h.viewer.enterView(CHILD, 'child', 'continuable', PARENT, 'inactive', 1)
  await vi.waitFor(() => assert.equal(presented.length, 2))
  assert.deepEqual(presented.sort(), [`approval:${CHILD}`, `question:${CHILD}`])
  assert.deepEqual(await question, { answers: [] })
  assert.equal(await approval, 'allowed-once')
  assert.equal(nextCalls, 0, 'the target interaction is answered locally, never delegated to the Host fallback')
  assert.deepEqual(delivery.currentEligibleRequests(), [])
  delivery.dispose()
  h.cleanup()
})

test('a readonly companion immediately delegates both target question and approval without presenting', async () => {
  const seat = new InteractionSeat()
  const delivery = createSplitClientInteractionDelivery({
    remote: seat as unknown as SplitClientInteractionEventsSource,
    sessions: { scopeOf: owner => (owner as { readonly sessionId?: string } | undefined)?.sessionId },
    generation: { getSnapshot: () => ({ id: 1 }), subscribe: () => () => {} },
    admitSession: () => false,
  })
  let presented = 0
  delivery.attachSurface(1, {
    onQuestion: async () => { presented += 1; return { answers: [] } as never },
    onApproval: async () => { presented += 1; return 'allowed-once' },
  })
  let nextCalls = 0
  const question = await seat.emitQuestion(
    CHILD,
    { questions: [{ id: 'q1', question: 'Continue?' }], wait: { callId: 'readonly-question' } },
    async () => { nextCalls += 1; return { answers: [] } },
  )
  const approval = await seat.emitApproval(
    CHILD,
    { toolName: 'interactive_probe', callId: 'readonly-approval' },
    async () => { nextCalls += 1; return 'rejected' },
  )
  assert.deepEqual(question, { answers: [] })
  assert.equal(approval, 'rejected')
  assert.equal(nextCalls, 2)
  assert.equal(presented, 0)
  assert.deepEqual(delivery.currentEligibleRequests(), [])
  delivery.dispose()
})

test('disposing the viewer while a child open is pending aborts it and releases the acquired handle', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  started.add(app)
  let cleanedUp = false
  let openStarted = false
  let releaseCalls = 0
  let openAborted = false
  const view: ViewerChildView<SessionPresentationEvent> = {
    childSessionId: CHILD,
    parentSessionId: PARENT,
    snapshot: { durableEvents: [], liveInputs: [], activity: 'inactive', cwd: '', revision: 1 },
    rehydrate: async () => undefined,
    loadOlder: async () => {},
    currentActivity: () => 'inactive',
    subscribe: () => ({ dispose() {} }),
    release: () => { releaseCalls += 1 },
  }
  const childView: ViewerChildSource<SessionPresentationEvent> = {
    open: async target => {
      openStarted = true
      await new Promise<void>(resolve => {
        if (target.signal.aborted) resolve()
        else target.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      openAborted = target.signal.aborted
      return view
    },
    childWriterSubject: () => undefined,
  }
  const surface = {
    app,
    routeSessionEvent: () => {},
    repaint: () => {},
    schedulePaint: () => {},
    refreshPendingInput: () => {},
    display: displaySeamStub(),
    restoreMainTranscriptAnchor: () => {},
  } as unknown as SurfaceRuntime<SessionPresentationEvent>
  const viewer = createViewerRuntime<SessionPresentationEvent>({
    surface,
    isCleanedUp: () => cleanedUp,
    summaryKeys: toolSummaryKeys,
    currentSessionId: () => undefined,
    viewerParentSessionId: () => PARENT,
    liveParentSessionId: () => PARENT,
    childView,
    refreshStatus: () => {},
    restoreMainTranscriptAnchor: () => {},
    runDetached: () => {},
  })
  const changes: number[] = []
  viewer.subscribeSubjectChange(() => { changes.push(1) })
  const opening = viewer.enterView(CHILD, 'child', 'continuable', PARENT, 'inactive', 1)
  await vi.waitFor(() => assert.equal(openStarted, true))
  cleanedUp = true
  viewer.dispose()
  await opening
  assert.equal(openAborted, true, 'dispose aborts the pending child open')
  assert.equal(releaseCalls, 1, 'the late returned handle is released exactly once')
  assert.equal(viewer.read(), undefined, 'a cancelled open never commits a viewer subject')
  assert.equal(changes.length, 1, 'dispose still invalidates the viewer-subject subscribers')
  app.dispose()
})

test('locked companion subagent routes durable tool/call and tool/result without a main session, clearing Preparing previews', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  started.add(app)
  let capturedSinks: ViewerChildLiveSinks<SessionPresentationEvent> | undefined
  const view: ViewerChildView<SessionPresentationEvent> = {
    childSessionId: CHILD,
    parentSessionId: PARENT,
    snapshot: { durableEvents: [], liveInputs: [], activity: 'running', cwd: '', revision: 1 },
    rehydrate: async () => undefined,
    loadOlder: async () => {},
    currentActivity: () => 'running',
    subscribe: sinks => {
      capturedSinks = sinks
      return { dispose() {} }
    },
    release: () => {},
  }
  const childView: ViewerChildSource<SessionPresentationEvent> = {
    open: async () => view,
    childWriterSubject: () => undefined,
  }
  let viewer!: ReturnType<typeof createViewerRuntime<SessionPresentationEvent>>
  let paints = 0
  let surfaceSchedules = 0
  let surfaceRepaints = 0
  const noop = () => {}
  const routing = createEventRouting<SessionPresentationEvent>({
    source: () => ({
      isCleanedUp: () => false,
      isAttachedSession: (session: { readonly id: string }) => viewer.read()?.id === session.id,
      currentSessionId: () => undefined,
      hasLiveAgent: () => viewer.read()?.id !== undefined,
      observeMainEvent: () => ({ refreshAgents: false }),
      appendOpeningViewerEvent: (sessionId: string, event: SessionPresentationEvent) => viewer.appendOpeningEvent(sessionId, event),
      main: () => { throw new Error('locked companion subagent has no main presentation') },
      viewedChildId: () => viewer.read()?.id,
      viewedChild: () => viewer.presentation(),
      mainFolder: () => { throw new Error('locked companion subagent has no main folder') },
      viewedChildFolder: () => viewer.read()!.folder,
    }) as never,
    mounted: () => ({}) as never,
    openingJournal: createOpeningJournal<SessionPresentationEvent>(),
    reconcileQuestions: noop,
    refreshAgents: noop,
    refreshAgentRuntimeOnly: noop,
    hasTaskChild: () => false,
    feedCompletionStatus: noop,
    setMainAgentProgress: noop,
    observeMainTurnStart: noop,
    observeMainTurnEnd: noop,
    mainProgressAuthority: 'host-snapshot',
    refreshPendingInput: noop,
    schedulePaint: () => { paints += 1 },
    paintNow: () => { paints += 1 },
  })
  const surface = {
    app,
    routeSessionEvent: (session: { readonly id: string }, event: SessionPresentationEvent) => {
      routing.routeSessionEvent(session, event)
    },
    repaint: () => { paints += 1; surfaceRepaints += 1 },
    schedulePaint: () => { paints += 1; surfaceSchedules += 1 },
    refreshPendingInput: noop,
    display: displaySeamStub(),
    restoreMainTranscriptAnchor: noop,
  } as unknown as SurfaceRuntime<SessionPresentationEvent>
  viewer = createViewerRuntime<SessionPresentationEvent>({
    surface,
    isCleanedUp: () => false,
    summaryKeys: toolSummaryKeys,
    currentSessionId: () => undefined,
    viewerParentSessionId: () => PARENT,
    liveParentSessionId: () => PARENT,
    childView,
    refreshStatus: noop,
    restoreMainTranscriptAnchor: noop,
    runDetached: noop,
  })

  await viewer.enterView(CHILD, 'Independent review', 'continuable', PARENT, 'running', 1)
  assert.ok(capturedSinks !== undefined, 'the child live sinks are captured')
  paints = 0
  surfaceSchedules = 0
  surfaceRepaints = 0
  capturedSinks!.onLiveInput({
    kind: 'chunk',
    sessionId: CHILD,
    attemptId: 'att-1',
    turn: 1,
    step: 1,
    time: 10,
    chunk: { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'bash', argumentsDelta: '{"command":"git status"}' },
  })
  assert.equal(viewer.read()!.previews.size, 1, 'live tool-call-delta creates a Preparing preview')
  assert.equal(surfaceSchedules, 1, 'live input schedules the coalesced paint')
  assert.equal(surfaceRepaints, 0, 'live input does not force a synchronous repaint')

  capturedSinks!.onDurableEvent({
    type: 'tool/call',
    seq: 1,
    time: 20,
    data: { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '{"command":"git status"}' },
  } as unknown as SessionPresentationEvent)
  assert.equal(viewer.read()!.previews.size, 0, 'durable tool/call clears the Preparing preview instead of piling up')
  assert.equal(
    viewer.read()!.folder.messages().some(m => m.kind === 'tool' && m.callId === 'call-1'),
    true,
    'durable tool/call folds into the child transcript as a formal tool card',
  )

  capturedSinks!.onDurableEvent({
    type: 'tool/result',
    seq: 2,
    time: 30,
    data: {
      turn: 1,
      step: 1,
      message: { role: 'tool', toolCallId: 'call-1', name: 'bash', content: [{ type: 'text', text: 'clean' }] },
    },
  } as unknown as SessionPresentationEvent)
  assert.ok(paints > 0, 'durable child events trigger repaints')

  const bootstrapSource = readFileSync(new URL('../../../src/app/bootstrap.ts', import.meta.url), 'utf8')
  assert.ok(
    bootstrapSource.includes('hasLiveAgent: () => ownership.currentSessionId() !== undefined || viewer.read()?.id !== undefined || sideSurfaceRef?.activeSideSessionId() !== undefined'),
    'bootstrap.ts wires viewer.read()?.id into hasLiveAgent for locked companion subagent panes',
  )
  viewer.dispose()
  app.dispose()
})
