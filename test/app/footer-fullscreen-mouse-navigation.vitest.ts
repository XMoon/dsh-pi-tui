/**
 * PR3 — Fullscreen root-Footer click navigation on the REAL production path.
 *
 * The composition is the production one: the real `createSurfaceRuntime`
 * (which binds `onFooterModelOpen`/`onFooterTasksOpen` to its OWN
 * `openModelPicker` option and its OWN TaskRuntime), the real registered
 * CommandSurface `/model` route (`registerTuiCommands` through
 * `createCommandSurface`), and the real PiTui ModelPicker/Task Center
 * presenters over a mounted TuiApp. Only the Host services (llm/default-model
 * catalog, jobs registry) are stand-ins. The mounted `TuiApp` on a
 * `VirtualTerminal` receives REAL SGR press/release cells; the app resolves
 * them against the composer projection committed with the painted frame
 * (`getPaintedBox`).
 *
 * Negative cases pin the failure classes the plan enumerates: stale frames,
 * geometry changes, child subjects, unavailable capability, modal blocking,
 * separators and non-builtin items.
 * @module @xmoon76/dsh-pi-tui/app/footer-fullscreen-mouse-navigation.vitest
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { stripTerminalSequences } from '@xmoon76/pi-tui'
import { createSurfaceRuntime, type SurfaceRuntime } from '../../src/app/surface/runtime.ts'
import { createViewerRuntime, type ViewerChildSource, type ViewerRuntime } from '../../src/app/surface/viewer-runtime.ts'
import type { SessionPresentationEvent } from '../../src/app/surface/session-presentation.ts'
import { createCommandSurface } from '../../src/app/command/surface.ts'
import { registerTuiCommands, type TuiCommandRunner } from '../../src/commands.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { settingsDirectPageConfig } from '../support/settings-direct-page-stubs.ts'
import { unavailableAcpAccess, unavailableWebAccess, unavailableMcpServers } from '../support/web-access-fake.ts'
import { sessionScopeFacts } from '../support/session-scope-facts.ts'
import { installVirtualProcessTerminal } from '../support/runner-harness.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { createPluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { ExtensionLedger } from '../../src/extension/internal/ledger.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import type { TaskBrowserJobInput } from '../../src/domain/task/browser.ts'
import type { ModelSelectionDto } from '../../src/runtime/catalog-port.ts'
import type { SubagentSelectModelRequest } from '../../src/runtime/subagent-port.ts'
import type { OperationResult } from '../../src/runtime/write-outcome.ts'
import { toolSummaryKeys } from '../../src/tui/transcript/tool-presentation.ts'
import { TranscriptFolder } from '../../src/domain/transcript/folder.ts'
import { TranscriptWindowController } from '../../src/domain/transcript/window.ts'
import { StatsFolder } from '../../src/domain/status/stats.ts'
import type { FooterLayoutV1 } from '../../src/domain/footer/layout.ts'
import type { SessionSubject } from '../../src/app/session/subject.ts'
import type { JobObservationPort } from '../../src/runtime/job-observation-port.ts'
import type { TuiApp } from '../../src/tui-app.ts'
import type { StatusSnapshot } from '../../src/domain/status/types.ts'
import type { SurfaceCommandSummary } from '../../src/domain/catalog/surface.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const strip = (row: string): string => stripTerminalSequences(row)
const rows = (vt: VirtualTerminal): string[] => vt.getViewport().map(strip)
const screen = (vt: VirtualTerminal): string => rows(vt).join('\n')

const press = (vt: VirtualTerminal, x: number, y: number): void => { vt.sendInput(`\x1b[<0;${x + 1};${y + 1}M`) }
const release = (vt: VirtualTerminal, x: number, y: number): void => { vt.sendInput(`\x1b[<0;${x + 1};${y + 1}m`) }
const click = (vt: VirtualTerminal, x: number, y: number): void => { press(vt, x, y); release(vt, x, y) }

/** Poll until the predicate holds (bounded), flushing a render each step. */
async function waitFor(predicate: () => boolean, vt: VirtualTerminal, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for the condition')
    await vt.waitForRender()
  }
}

/** The painted cell of one known footer text, searched from the bottom. */
function cellOf(vt: VirtualTerminal, needle: string): { row: number; x: number } | undefined {
  const lines = rows(vt)
  for (let row = lines.length - 1; row >= 0; row -= 1) {
    const index = lines[row]!.indexOf(needle)
    if (index >= 0) return { row, x: index + 1 }
  }
  return undefined
}

const nullPresentation = {
  handleFocusReport: () => {},
  markFocused: () => {},
  focusState: () => 'focused' as const,
  notify: () => {},
  enableFocusReporting: () => {},
  disableFocusReporting: () => {},
}

interface Harness {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  /** A commit into the surface's own StatusStore (main vs child subject). */
  readonly commitStatus: (patch: Partial<Pick<StatusSnapshot, 'view'>>) => void
  /** The registered `/model` command's own read owner: how many directory
   * reads the real handler started. */
  readonly loads: () => readonly string[]
  readonly modelOpens: () => number
  readonly browserOpens: () => number
  /** Whether the REAL `/model` registration is live (the release path's
   * availability fact). */
  readonly modelRegistered: () => boolean
  /** Revoke/restore the task runtime's session source between press and
   * release — openTasksBrowser's own admission declines. */
  readonly revokeTaskSource: () => void
  readonly restoreTaskSource: () => void
  /** Bump the task count 2 → 3 through the REAL runtime feed (roster +
   * refreshTasks): a SAME-LENGTH footer text change that leaves the model
   * placement's painted geometry byte-identical. */
  readonly bumpTaskCount: () => void
  /** Mouse PR4: the REAL command surface (the Tasks UI entry's owner). */
  readonly command: ReturnType<typeof createCommandSurface>
  /** Every notice the command surface published. */
  readonly notices: readonly string[]
  /** How many times the registered `/tasks` handler reached its opener. */
  readonly tasksOpens: readonly number[]
  /** Replace the LIVE Direct Host catalog the next refresh reads. */
  readonly setCatalogCommands: (rows: readonly SurfaceCommandSummary[]) => void
  readonly viewer: ViewerRuntime<SessionPresentationEvent> | undefined
  readonly selectRequests: readonly SubagentSelectModelRequest[]
  readonly selectionCalls: { readonly parent: number; readonly child: number }
  readonly refreshChildStatus: () => void
  readonly dispose: () => void
}

/**
 * The production composition: `createSurfaceRuntime` mounts the TuiApp; a real
 * `createCommandSurface` + `registerTuiCommands` installs `/model`; the
 * surface's late-bound `openModelPicker` option is EXACTLY the entry the
 * footer callbacks call. Host services (llm / agentDefaultModel / jobs) are
 * structural stand-ins.
 */
async function startHarness(options: {
  jobs?: TaskBrowserJobInput[]
  childSubject?: boolean
  withCommandRegistration?: boolean
  rows?: number
  draft?: string
  /** Count the production exit callback for pointer/key interaction probes. */
  onExit?: () => void
  /** An Unstable raw capture that CONSUMES the given chunks (Esc / wheel)
   * before the Host key ladder sees them. */
  rawCapture?: 'esc' | 'wheel'
  /** Mouse PR4: the rows the Direct Host catalog read returns on the next
   *  coordinator refresh — a genuine Host command of a name this surface also
   *  registers is how the live Host-origin authority changes after startup. */
  catalogCommands?: readonly SurfaceCommandSummary[]
  /** Mouse PR4: advertise the mounted pane's Task Center capability. */
  taskCenterCapability?: boolean
  /** The live viewer subject the surface's footer-model admission reads. */
  viewerTarget?: () => {
    readonly mode: 'one-shot' | 'continuable'
    readonly access: 'interactive-direct-child' | 'readonly-one-shot' | 'readonly-nested'
  } | undefined
  /** Optional real ViewerRuntime + `/model` child target wiring. */
  subagentModel?: {
    readonly childModel: ModelSelectionDto
    readonly parentSelection?: ModelSelectionDto
    readonly directory?: readonly { readonly id: string; readonly name: string }[]
      readonly select: (request: SubagentSelectModelRequest) => Promise<OperationResult<ModelSelectionDto>> | OperationResult<ModelSelectionDto>
  }
  /** Schedule-only footer badge routing through the real surface runtime. */
  readonly scheduledTaskCount?: number
  readonly openScheduleWorkspace?: () => void
  readonly openScheduleWorkspaceAvailable?: () => boolean
} = {}): Promise<Harness> {
  const vt = new VirtualTerminal(100, options.rows ?? 30)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  const ctx = new Context()
  // Mouse PR4: the LIVE Host catalog this harness's coordinator reads, and the
  // notices the command surface published (its refusal path states itself).
  const catalogRows: { rows: readonly SurfaceCommandSummary[] } = { rows: options.catalogCommands ?? [] }
  const notices: string[] = []
  const tasksOpens: number[] = []
  let viewerRuntime: ViewerRuntime<SessionPresentationEvent> | undefined
  let childModel: ModelSelectionDto | undefined = options.subagentModel === undefined
    ? undefined
    : { ...options.subagentModel.childModel }
  const selectRequests: SubagentSelectModelRequest[] = []
  const selectionCalls = { parent: 0, child: 0 }
  let refreshChildStatus: () => void = () => {}
  // Structural Host stand-ins: the llm + agentDefaultModel services the real
  // DirectModelCatalog reads (the /model handler's own read owner).
  const llm = {
    listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
    listModels: async () => [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }],
    resolveModelInfo: async () => ({}),
    resolveCallConfig: async (config: { provider: string; model: string }) => config,
    discoverModels: async () => [],
    listConfigurableProviders: () => [],
  }
  let defaultSelection: { provider: string; model: string } | undefined
  const agentDefaultModel = {
    currentSelection: () => defaultSelection,
    saveSelection: async (next: { provider: string; model: string }) => {
      defaultSelection = next
      return undefined
    },
  }
  ;(ctx as unknown as { provide: (name: string, value: unknown) => void }).provide('llm', llm)
  ;(ctx as unknown as { provide: (name: string, value: unknown) => void }).provide('agentDefaultModel', agentDefaultModel)
  // Availability fencing: a disabled service makes the REAL catalog read
  // unavailable exactly like a Host without the model service.
  const liveCtx = {
    get: (name: string) => {
      if (name === 'llm') return llm
      if (name === 'agentDefaultModel') return agentDefaultModel
      return undefined
    },
  } as never

  let openCount = 0
  const surface = createSurfaceRuntime({
    tuiVersion: '0.0.0-test',
    notificationPresentation: nullPresentation as never,
    notificationMode: undefined,
    notificationMethod: undefined,
    terminalProgress: undefined,
    mainProgressAuthority: 'local-events',
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
    // The composition root's exact late-bound entries (bootstrap.ts): the
    // surface option IS the registered command's body.
    openModelPicker: entry => {
      openCount += 1
      assert.equal(entry, 'models', 'the footer entry opens the full models panel')
      void command.openModelPicker(entry)
    },
    modelPickerAvailable: () => command.modelPickerAvailable(),
    ...(options.subagentModel !== undefined
      ? { viewerTarget: () => viewerRuntime?.read() }
      : options.viewerTarget === undefined ? {} : { viewerTarget: options.viewerTarget }),
    ...(options.openScheduleWorkspace === undefined ? {} : { openScheduleWorkspace: options.openScheduleWorkspace }),
    ...(options.openScheduleWorkspaceAvailable === undefined ? {} : {
      openScheduleWorkspaceAvailable: options.openScheduleWorkspaceAvailable,
    }),
  })
  // The real event routing minimum (the mount needs a current session).
  const mainFolder = new TranscriptFolder()
  const mainWindow = new TranscriptWindowController({ windowTurns: 20, stepTurns: 10 })
  const mainStats = new StatsFolder()
  const mainPresentation = {
    folder: mainFolder,
    stats: mainStats,
    window: mainWindow,
    previews: new Map(),
    applyToolPreview: () => {},
  }
  const notExercised = (): never => { throw new Error('not exercised') }
  surface.attachEventRouting({
    isCleanedUp: () => false,
    isAttachedSession: () => true,
    currentSessionId: () => 'sess-main',
    hasLiveAgent: () => true,
    completionOwnerId: () => undefined,
    observeMainEvent: () => ({ refreshAgents: false }),
    appendOpeningViewerEvent: () => false,
    main: () => options.subagentModel === undefined ? notExercised() : mainPresentation,
    viewedChildId: () => options.subagentModel === undefined ? undefined : viewerRuntime?.read()?.id,
    viewedChild: () => options.subagentModel === undefined ? notExercised() : viewerRuntime!.presentation(),
    mainFolder: () => options.subagentModel === undefined ? notExercised() : mainFolder,
    viewedChildFolder: () => options.subagentModel === undefined
      ? notExercised()
      : viewerRuntime!.presentation().folder as TranscriptFolder,
    pendingSubjectId: () => undefined,
    pendingSnapshot: () => undefined,
    submissionEchoes: () => undefined,
    queueTextOf: () => '',
    exitView: () => {},
    refreshStatusCheap: () => {},
    refreshStatusAndWelcome: () => {},
    applyGoalChange: () => {},
    sessionTitleOf: () => undefined,
    extendLoadedHistory: () => false,
    settleLocalSubmitAck: () => {},
    markSubmitLatency: () => {},
    markContextDirty: () => {},
    refreshContextMeasurement: () => {},
    currentWorkingFromLog: () => false,
    flushTurn: () => {},
    registeredAgentIs: () => true,
    isCurrentOwnerAgent: () => true,
    viewedChildAgent: () => undefined,
    setViewedChildAgent: () => {},
    setViewedQueueAgent: () => {},
    agentForSession: () => undefined,
    applyViewedChildAssistantInput: () => {},
    applyMainAssistantInput: () => {},
  } as never)
  if (options.rawCapture !== undefined) {
    // The Unstable raw stage is wired through the REAL extension host seam
    // (surface.attachExtensionHost): a minimal first-party fake service whose
    // unstable route consumes the named chunks before the Host key ladder.
    surface.attachExtensionHost({
      _ledger: () => new ExtensionLedger(),
      setThemeUnloadedHook: () => () => {},
      detachSurface: () => {},
      _unstableInputsLive: () => true,
      _unstableInputsRevision: () => 1,
      _unstableEmergencyRelease: () => {},
      _advancedInputRoute: () => ({ action: 'passed' }),
      pluginActionFor: () => undefined,
      pluginActionIdFor: () => undefined,
      _unstableInputRoute: (data: string) => {
        const isEsc = data === '\x1b'
        const isWheel = data.startsWith('\x1b[<64;') || data.startsWith('\x1b[<65;')
        const captured = options.rawCapture === 'esc' ? isEsc : isWheel
        return captured ? { action: 'consume' } : { action: 'pass' }
      },
    } as never)
  }
  surface.start({
    events: { onSubmit: () => {}, onExit: options.onExit ?? (() => {}) },
    workspaceRoot: '/tmp',
    iconStyle: 'emoji',
    displayState: { preset: 'full' },
    readImage: () => Promise.reject(new Error('not exercised')),
    imageScope: () => undefined,
    present: { call: () => undefined, result: () => undefined },
    sessionCwd: () => '/tmp',
    captureHistoryScope: () => ({ sessionId: 'sess-main', isCurrent: () => true }),
    onTerminalResize: () => {},
    copySelection: async () => false,
    deliveredFiles: { snapshot: () => undefined, isCurrent: () => false },
    openExternalUrl: () => {},
    readClipboardText: async () => undefined,
    imageFallbackColor: (text: string) => text,
  } as never)
  const app = surface.app
  startedApps.add(app)
  if (options.scheduledTaskCount !== undefined) surface.setScheduledTaskCount(options.scheduledTaskCount)
  if (options.subagentModel !== undefined) {
    refreshChildStatus = () => {
      const viewed = viewerRuntime?.read()
      if (viewed === undefined || childModel === undefined) return
      const model = childModel
      surface.commitStatus({
        view: {
          subject: {
            kind: 'subagent',
            id: viewed.id,
            ...viewed.label === undefined ? {} : { label: viewed.label },
            mode: viewed.mode,
            activity: viewed.activity,
          },
        },
        composition: {
          model: {
            provider: model.provider,
            id: model.model,
            displayName: model.model,
            ...model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort },
          },
        },
      }, {}, undefined)
    }
    const childView: ViewerChildSource<SessionPresentationEvent> = {
      open: async target => ({
        childSessionId: target.childSessionId,
        parentSessionId: target.parentSessionId,
        snapshot: { durableEvents: [], liveInputs: [], activity: 'inactive', cwd: '/tmp', revision: 1 },
        rehydrate: async () => undefined,
        loadOlder: async () => {},
        currentActivity: () => 'inactive',
        subscribe: () => ({ dispose() {} }),
        release: () => {},
      }),
      childWriterSubject: () => undefined,
    }
    viewerRuntime = createViewerRuntime<SessionPresentationEvent>({
      surface: surface as unknown as SurfaceRuntime<SessionPresentationEvent>,
      isCleanedUp: () => false,
      summaryKeys: toolSummaryKeys,
      currentSessionId: () => 'sess-main',
      liveParentSessionId: () => 'sess-main',
      childView,
      refreshStatus: () => refreshChildStatus(),
      restoreMainTranscriptAnchor: () => {},
      runDetached: (_label, task) => { void task().catch(() => {}) },
    })
  }
  // The real TaskRuntime feeds through the surface's own attachTasks.
  const roster: { rows: TaskBrowserJobInput[] } = { rows: [...(options.jobs ?? [{ id: 'j1', kind: 'bash', label: 'build the project', status: 'running', startedAt: 1_000 }])] }
  const subject = {} as SessionSubject
  const taskSessionId: { current: string | undefined } = { current: 'sess-main' }
  surface.attachTasks({
    sessionId: () => taskSessionId.current,
    captureSubject: () => subject,
    subjectMatches: (candidate: unknown) => candidate === subject,
    enterView: async () => {},
    interruptSubagent: async () => ({ kind: 'committed' } as never),
    rowSelectionDisposition: () => 'close',
    subagentJobTranscriptId: () => undefined,
    subagentJobViewHint: (status: string) => status,
    jobObservation: { open: () => () => {}, stop: async () => ({ kind: 'requested' }) } as unknown as JobObservationPort,
    jobs: { list: () => roster.rows, subscribe: () => () => {} },
  } as never, {
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    isCleanedUp: () => false,
  } as never)
  surface.refreshTasks()

  // The REAL command surface + /model registration, built exactly like
  // bootstrap.ts: a TuiCommandRunner facade over the same minimal seams the
  // command-catalog suite uses, then registerTuiCommands through the surface.
  const scopeFacts = sessionScopeFacts(() => undefined, () => 0)
  const tuiSettings = {
    get: () => ({ theme: 'auto', footer: 'full', fullscreen: 'on', busyEnter: 'queue', localShellSandbox: 'bypass', history: {} }) as never,
    replace: () => undefined,
  }
  const runnerBase: TuiCommandRunner = {
    webAccess: unavailableWebAccess(),
    acpAccess: unavailableAcpAccess(),
    mcpServers: unavailableMcpServers(),
    beginClientWrite: () => () => {},
    deliveredFilesSnapshot: () => undefined,
    ctx: liveCtx,
    app,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    ...scopeFacts,
    currentSessionId: 'sess-main',
    ensureSession: async () => {},
    get selected() { return { current: undefined, assembled: undefined, saveSelection: async () => {} } as never },
    tuiSettings: tuiSettings as never,
    applyFooterSettings: () => {},
    agents: {} as never,
    sessionReader: {
      list: async () => [],
      search: async () => ({ items: [], hasMore: false, complete: true }),
      projectionBatch: async () => new Map(), blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined, sessionStatus: () => undefined,
    } as never,
    catalog: {
      models: {
        available: () => true,
        loadDirectory: async () => ({
          default: defaultSelection ?? { provider: 'deepseek', model: 'deepseek-v4-flash' },
          routableProviders: ['deepseek'],
          groups: [{
            id: 'deepseek',
            name: 'DeepSeek',
            models: (options.subagentModel?.directory ?? [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }])
              .map(model => ({ id: model.id, name: model.name })),
          }],
          failures: [],
        }),
        sessionSelection: () => {
          selectionCalls.parent += 1
          return options.subagentModel?.parentSelection
        },
        childSessionSelection: (childId: string) => {
          selectionCalls.child += 1
          return options.subagentModel !== undefined && childId === 'child-1' && childModel !== undefined
            ? { ...childModel }
            : undefined
        },
        selectSessionModel: async () => {
          selectionCalls.parent += 1
          return {
            ownership: 'current' as const,
            outcome: {
              kind: 'committed' as const,
              value: options.subagentModel?.parentSelection ?? { provider: 'deepseek', model: 'deepseek-v4-flash' },
            },
          }
        },
        resolveCallConfig: async (config: { provider: string; model: string }) => config,
        discoverModels: async () => [],
        listConfigurableProviders: () => [],
      },
      presets: { available: () => false },
      skills: { list: async () => ({ skills: [], complete: true }) },
    } as never,
    config: settingsDirectPageConfig({ configReadiness: () => 'ready' as const, permissions: { presetNames: () => [], defaultPreset: () => undefined, approvalOverrideOf: () => undefined } }) as never,
    clientCommands: createClientCommandRegistry(parseCommand),
    hostFile: { listReferences: async () => ({ kind: 'unavailable' as const, reason: 'no workspace' }), resolveReference: async () => ({ kind: 'unavailable' as const, reason: 'no workspace' }), canonicalizeMentions: async (_scope: unknown, text: string) => text },
    hostShellCompletion: { pathLiteralDialect: 'bash', complete: async () => ({ kind: 'unavailable' as const, reason: 'test Host unavailable' }) },
    interaction: {
      questions: {
        onRequest: () => true, subscribe: () => undefined, snapshot: () => undefined,
        claimTimedWait: async () => undefined, answerContinued: async () => 'not-continued' as const,
      },
      onApprovalRequest: () => {},
    } as never,
    sessionWriter: {
      prompt: async () => ({ kind: 'committed' as const, value: undefined }),
      updateQueue: async () => ({ kind: 'committed' as const, value: undefined }),
      cancel: async () => ({ kind: 'committed' as const, value: undefined }),
    } as never,
    cwd: '/tmp',
    sessionCwd: () => '/tmp',
    imageStore: undefined as never,
    copyToClipboard: async () => true,
    imageLimits: () => undefined,
    insertIntoEditor: () => {},
    signal: new AbortController().signal,
    switchSession: async () => undefined,
    transitionTo: async <T>(steps: { prepare?: () => Promise<void> | void; create: () => Promise<T> }) => {
      await steps.prepare?.()
      return { ok: true, next: await steps.create() } as never
    },
    currentPreset: () => undefined,
    set pendingPreset(_id: string | undefined) {},
    get effectivePresetId() { return undefined },
    setModelSelectionPending: () => {},
    sessionBlank: () => undefined,
    refreshStatus: () => { refreshChildStatus() },
    progressUpdatesState: { mode: 'milestones' }, responseStyleState: { style: 'default' }, gitAttributionState: { mode: 'off' },
    displayPreset: () => 'full' as const,
    setNotificationMode: () => {}, currentNotificationMode: () => 'unfocused', currentNotificationMethod: () => 'auto',
    setTerminalProgressMode: () => {}, setNotificationMethod: () => {},
    updateWelcomeCard: () => {},
    openJobView: () => {},
    openTasksBrowser: () => {}, openScheduleWorkspace: () => ({ kind: 'success' } as const), createPluginManagerPage: () => undefined,
    requireLiveSessionScope: async () => ({}) as never,
    openRewindPicker: () => {},
    sessionTransitionPending: () => false,
    withSessionTransition: async <T>(task: () => T | Promise<T>) => task(),
    withWriter: async <T>(_scope: unknown, task: () => T | Promise<T>) => task(),
    withPromptAdmission: async <T>(_agent: unknown, _line: string, task: () => T | Promise<T>) => task(),
    enterView: async () => {},
    requestExit: () => {},
    extensions: undefined,
    exit: () => {},
  } as never
  const command = createCommandSurface({
    ctx: liveCtx,
    logError: () => {},
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    signal: new AbortController().signal,
    app: () => app,
    notify: (text: string) => { notices.push(String(text)) },
    liveAgent: () => undefined,
    sessionScope: {
      capture: () => scopeFacts.captureSessionScope(),
      captureLive: () => undefined,
      isCurrent: (scope: unknown) => scopeFacts.isSessionScopeCurrent(scope as never),
    },
    ownership: { generation: () => 0, currentSessionId: () => 'sess-main' },
    transition: { pending: () => false, run: async (task: () => unknown) => task() },
    clientCommands: runnerBase.clientCommands,
    remoteCommandSource: (() => {
      const gen = { id: 1 }
      return {
        readCommands: async () => catalogRows.rows.map(row => ({ ...row })),
        captureTransportToken: () => gen,
        isTransportTokenCurrent: (_id: string, token: unknown) => token === gen,
        connectionGeneration: () => gen,
        subscribeConnectionGeneration: () => () => {},
      }
    })(),
    direct: {
      sessionStats: async () => undefined,
      lastAssistantText: async () => undefined,
      promptAdmission: async (_agent: unknown, _hasImages: boolean, task: () => unknown) => task(),
    },
    catalog: {
      ...runnerBase.catalog,
      skills: {
        ...runnerBase.catalog.skills,
        listHumanSkills: async () => ({ skills: [], complete: true }),
      },
    } as never,
    toCatalogAgent: (agent: unknown) => agent as never,
    presets: {
      launch: undefined,
      pending: () => undefined,
      setPending: () => {},
      current: () => undefined,
      blank: () => undefined,
    },
    clientCwd: '/tmp',
    surface: {
      setNotificationMode: () => {}, currentNotificationMode: () => 'unfocused', currentNotificationMethod: () => 'auto',
      setTerminalProgressMode: () => {}, setNotificationMethod: () => {},
      openJobView: () => {},
      openTasksBrowser: () => { tasksOpens.push(1) },
      openScheduleWorkspace: () => ({ kind: 'success' } as const),
      composer: () => app,
      deliveredFilesSnapshot: () => undefined,
      installTspCommandCompletions: () => {},
      installTspInlineAttachmentStager: () => {},
      tspCommandPickerCapabilities: () => (options.taskCenterCapability === true ? { taskCenter: true } : {}),
    },
    backend: {
      kind: 'remote',
      sessionReader: runnerBase.sessionReader,
      sessionAutoResume: scopeFacts.sessionAutoResume,
      sessionWorkspaceFacts: scopeFacts.sessionWorkspaceFacts,
      hostDirectoryBrowse: scopeFacts.hostDirectoryBrowse,
      sessionWriter: runnerBase.sessionWriter,
      interaction: runnerBase.interaction,
      catalog: runnerBase.catalog,
      config: runnerBase.config,
      hostFile: runnerBase.hostFile,
      webAccess: runnerBase.webAccess,
      acpAccess: runnerBase.acpAccess,
      hostShellCompletion: { pathLiteralDialect: 'bash', complete: async () => ({ kind: 'unavailable' as const, reason: 'test Host unavailable' }) },
    },
    session: {
      ensureSession: () => runnerBase.ensureSession(),
      withWriter: async (_scope: unknown, task: () => unknown) => task(),
      switchSession: async () => undefined,
      forkSession: async () => ({ kind: 'committed' as const, value: undefined }) as never,
      isNavigationCurrent: () => false,
      transitionTo: runnerBase.transitionTo,
    },
    status: {
      forceContextMeasurementResult: () => ({ value: undefined, observation: 'unavailable' as const }),
      sessionCwd: () => '/tmp',
      refresh: () => {},
      updateWelcomeCard: () => {},
      subscribeSessionScopeInvalidation: () => () => {},
    },
    settings: {
      applyFooterSettings: () => {},
      setDisplayPreset: () => ({ applied: true }) as never,
    },
    model: {
      selected: runnerBase.selected,
      currentDefault: () => undefined,
      setPending: () => {},
    } as never,
    viewer: { enterView: async () => {} },
    ...(options.subagentModel === undefined ? {} : {
      viewedSubagent: () => {
        const viewed = viewerRuntime?.read()
        if (viewed === undefined) return undefined
        return {
          parentSessionId: viewed.parentSessionId,
          childSessionId: viewed.id,
          mode: viewed.mode,
          access: viewed.access,
          viewerGeneration: app.getViewerGeneration(),
        }
      },
      selectSubagentModel: async (request: SubagentSelectModelRequest) => {
        selectRequests.push(request)
        const result = await options.subagentModel!.select(request)
        if (result.outcome.kind === 'committed') childModel = result.outcome.value
        refreshChildStatus()
        return result
      },
    }),
    drafts: {
      images: undefined as never,
      files: { pin: () => {}, unpin: () => {}, clearUnpinned: () => {}, attach: () => {} } as never,
    },
    extensions: { current: () => undefined, recordError: () => {}, clearError: () => {} },
    pluginManager: { page: () => undefined },
    client: { runCopyCommand: undefined as never, copyEnv: undefined as never },
    submission: { beginClientWrite: () => () => {}, settleQueueRecalls: () => {} },
    promptState: {
      progressUpdates: { mode: 'milestones' },
      responseStyle: { style: 'default' },
      gitAttribution: { mode: 'off' },
    },
    tuiSettings: tuiSettings as never,
    displayState: { preset: 'full' } as never,
    agents: runnerBase.agents,
    imageLimits: runnerBase.imageLimits,
    openRewindPicker: () => {},
    requestExit: () => {},
    exit: () => {},
  } as never)
  // buildRunner + register install the REAL /model command (the same members
  // bootstrap.ts wires: openModelPicker comes from registerTuiCommands). A
  // composition that never registers keeps the footer entry inert — exactly
  // the production `modelPickerAvailable() === false` fact.
  if (options.withCommandRegistration !== false) {
    command.buildRunner(runnerBase)
    command.register()
    assert.equal(command.modelPickerAvailable(), true, 'the real /model registration is live')
  }

  // The footer status: rich model + workspace through the surface's real
  // commitStatus (StatusPatch + legacy facts), exactly like the composition
  // root's own commits; the task badge comes from the TaskRuntime refresh
  // above (setTaskSummary → the app's own activity projection).
  if (options.draft !== undefined) app.setDraft(options.draft)
  surface.commitStatus(
    options.childSubject === true
      ? {
        view: { subject: { kind: 'subagent', id: 'child-1', mode: 'continuable' } },
        composition: { model: { provider: 'deepseek', id: 'deepseek-v4-flash', displayName: 'deepseek-v4-flash' } },
      }
      : {},
    {
      model: 'deepseek/deepseek-v4-flash',
      cwd: '/home/xmoon/project/dsh-pi-tui',
      branch: 'feat/footer-click',
      turns: 12,
      steps: 34,
      usage: { tokens: { input: 1200, output: 3400, cacheRead: 0, cacheWrite: 0 }, performance: { llmMs: 0 }, turns: 12, steps: 34 },
    },
    undefined,
  )
  app.setFullscreen(true)
  await vt.waitForRender()
  await vt.waitForRender()
  // Count the real handler's reads by wrapping the catalog's loadDirectory
  // (the command's own read owner) AFTER registration — late binding means
  // the handler calls the same member every time.
  const catalog = runnerBase.catalog as { models: { loadDirectory: (signal?: AbortSignal) => Promise<unknown> } }
  const originalLoad = catalog.models.loadDirectory
  const reads: string[] = []
  catalog.models.loadDirectory = async (signal?: AbortSignal) => {
    reads.push('loadDirectory')
    return originalLoad.call(catalog.models, signal)
  }
  let browserOpens = 0
  const originalBrowser = app.openTaskBrowser
  app.openTaskBrowser = function (...args: Parameters<TuiApp['openTaskBrowser']>) {
    browserOpens += 1
    return originalBrowser.apply(this, args)
  }
  return {
    vt,
    app,
    modelOpens: () => openCount,
    browserOpens: () => browserOpens,
    commitStatus: (patch: Record<string, unknown>) => { surface.commitStatus(patch as never, {}, undefined) },
    loads: () => [...reads],
    /** Whether the REAL `/model` registration is live (the release path's
     * availability fact). */
    modelRegistered: () => command.modelPickerAvailable(),
    /** Revoke/restore the task runtime's session source between press and
     * release — openTasksBrowser's own admission declines. */
    revokeTaskSource: () => { taskSessionId.current = undefined },
    restoreTaskSource: () => { taskSessionId.current = 'sess-main' },
    bumpTaskCount: () => {
      roster.rows = [...roster.rows, { id: `j${roster.rows.length + 1}`, kind: 'bash', label: `job ${roster.rows.length + 1}`, status: 'running', startedAt: 1_000 }]
      surface.refreshTasks()
    },
    command,
    notices,
    tasksOpens,
    setCatalogCommands: (rows) => { catalogRows.rows = rows },
    viewer: viewerRuntime,
    selectRequests,
    selectionCalls,
    refreshChildStatus: () => refreshChildStatus(),
    dispose: () => {
      command.disposeCatalog()
      surface.dispose()
      restoreTerminal()
      void (ctx as unknown as { dispose?: () => unknown }).dispose?.()
    },
  }
}

test('a footer model click opens the real picker once, and close or abort never poisons the next click', async () => {
  const h = await startHarness()
  try {
    const cell = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(cell)
    const opened = () => screen(h.vt).includes('DeepSeek V4 Flash')
    const close = async () => {
      h.vt.sendInput('\x1b')
      await waitFor(() => !screen(h.vt).includes('Models'), h.vt)
    }
    click(h.vt, cell.x, cell.row)
    await waitFor(opened, h.vt)
    assert.equal(h.modelOpens(), 1)
    assert.deepEqual(h.loads(), ['loadDirectory'])
    assert.equal(h.app.isFullscreen(), true)
    await close()
    click(h.vt, cell.x, cell.row)
    await waitFor(opened, h.vt)
    assert.equal(h.modelOpens(), 2, 'immediate reopen is not swallowed as a double click')
    await close()
    press(h.vt, cell.x, cell.row)
    release(h.vt, cell.x + 20, cell.row)
    assert.equal(h.modelOpens(), 2, 'mismatched release is inert')
    click(h.vt, cell.x, cell.row)
    await waitFor(opened, h.vt)
    assert.equal(h.modelOpens(), 3, 'the aborted gesture did not poison the next click')
    // Keep the blocked and recovered clicks within the same classification
    // interval without freezing render scheduling or sleeping it out.
    const blockedAt = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(blockedAt)
    try {
      click(h.vt, cell.x, cell.row)
    } finally {
      clock.mockRestore()
    }
    assert.equal(h.modelOpens(), 3, 'the modal owns the pointer')
    assert.equal(h.loads().length, 3, 'no second read behind the modal')
    await close()
    const restored = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.deepEqual(restored, cell)
    const freshClock = vi.spyOn(Date, 'now').mockReturnValue(blockedAt + 1)
    try {
      click(h.vt, restored!.x, restored!.row)
    } finally {
      freshClock.mockRestore()
    }
    await waitFor(opened, h.vt)
    assert.equal(h.modelOpens(), 4, 'a blocked background click cannot poison the fresh navigation')
    assert.equal(h.loads().length, 4, 'the new picker starts exactly one new read')
  } finally {
    h.dispose()
  }
})

test('an armed exit hint removes the compact Footer hits and restores them after natural expiry', async () => {
  // The compact Footer is ONE physical row that carries both model and
  // tasks. The transient instruction replaces that row, so no hit may
  // survive there: a click while armed never opens the picker, a press
  // begun before the arm cannot complete after it, and the untouched
  // natural expiry restores the original row and its real click.
  const h = await startHarness({ jobs: [] })
  try {
    // A short status keeps the compact preset on ONE physical row, so the
    // instruction replaces the row that carries the model/tasks hits.
    h.app.setStatus({
      model: 'deepseek/deepseek-v4-flash',
      cwd: '/p',
      branch: 'm',
      turns: 1,
      steps: 1,
      permission: 'workspace-write',
      contextTokens: 1000,
      contextWindow: 10000,
    })
    h.app.setFooterPreset('compact')
    await h.vt.waitForRender()
    const model = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(model, `the compact model placement must be painted:\n${screen(h.vt)}`)
    const beforeRows = h.app.footerRenderRowsForTest()
    assert.equal(beforeRows.length, 1, `the compact Footer must stay one physical row:\n${beforeRows.join('\n')}`)

    // A press begun before the arm must not complete after it.
    press(h.vt, model.x, model.row)
    h.vt.sendInput('\x04')
    await h.vt.waitForRender()
    release(h.vt, model.x, model.row)
    await h.vt.waitForRender()
    assert.equal(h.modelOpens(), 0, 'a pre-arm press must not complete against the armed frame')

    // Re-arm: the compact row is gone and the saved cell is inert.
    h.vt.sendInput('\x04')
    await h.vt.waitForRender()
    const armedScreen = screen(h.vt)
    assert.ok(armedScreen.includes('Press Ctrl+D again to exit'), `the exit hint must be painted:\n${armedScreen}`)
    assert.ok(!armedScreen.includes('[deepseek/deepseek-v4-flash]'), 'the covered model placement must not be painted')
    assert.equal(h.app.footerRenderRowsForTest().length, beforeRows.length, 'the compact Footer height must stay one row')
    click(h.vt, model.x, model.row)
    await h.vt.waitForRender()
    assert.equal(h.modelOpens(), 0, 'the covered model cell is inert while the hint is armed')
    assert.ok(!screen(h.vt).includes('Models'), 'no picker opens from the covered cell')

    // Natural expiry WITHOUT any further mouse input: the original row
    // returns and the same cell opens the real picker.
    h.vt.sendInput('\x04')
    await h.vt.waitForRender()
    assert.ok(screen(h.vt).includes('Press Ctrl+D again to exit'), 'the hint must be re-armed for the natural-expiry probe')
    // Allow the production 3-second confirmation window to expire and repaint.
    await waitFor(() => !screen(h.vt).includes('Press Ctrl+D again to exit'), h.vt, 5_000)
    await h.vt.waitForRender()
    const restored = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(restored, `the compact model placement must return after natural expiry:\n${screen(h.vt)}`)
    click(h.vt, restored.x, restored.row)
    await h.vt.waitForRender()
    assert.equal(h.loads().length, 1, 'the restored model cell opens the real picker')
    assert.ok(screen(h.vt).includes('Models'), 'the picker is open after natural expiry')
  } finally {
    h.dispose()
  }
})

test('an armed exit hint leaves earlier Footer Model and Tasks targets clickable', async () => {
  // The default full Footer has the model/tasks hits on its FIRST row and
  // the stats row last. The hint replaces only the stats row, so the earlier
  // row stays painted with its hit map entries and REAL SGR clicks open the
  // same production sinks while the hint is armed.
  const h = await startHarness()
  try {
    const model = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(model, `the model placement must be painted:\n${screen(h.vt)}`)
    const beforeRows = h.app.footerRenderRowsForTest()
    h.vt.sendInput('\x04')
    await h.vt.waitForRender()
    assert.equal(h.app.footerRenderRowsForTest().length, beforeRows.length, 'the footer height must not change')
    assert.ok(screen(h.vt).includes('Press Ctrl+D again to exit'), 'the hint must be painted')

    // Model: a real press/release while armed opens the picker.
    const stillModel = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(stillModel, `the model row must still be painted:\n${screen(h.vt)}`)
    click(h.vt, stillModel.x, stillModel.row)
    await h.vt.waitForRender()
    assert.equal(h.loads().length, 1, 'the model hit opens the real picker while the hint is armed')
    assert.ok(screen(h.vt).includes('Models'), 'the real ModelPicker opened')
    h.vt.sendInput('\x1b')
    await h.vt.waitForRender()

    // Tasks: re-arm and click the still-visible tasks badge. Clear any
    // still-live confirmation from the picker journey first so Ctrl+D can
    // never be mistaken for its second press.
    h.app.clearExitConfirmation()
    await h.vt.waitForRender()
    h.vt.sendInput('\x04')
    await h.vt.waitForRender()
    assert.ok(screen(h.vt).includes('Press Ctrl+D again to exit'), 'the hint must be re-armed')
    const taskCell = cellOf(h.vt, 'task')
    assert.ok(taskCell, `the tasks placement must still be painted:\n${screen(h.vt)}`)
    click(h.vt, taskCell.x, taskCell.row)
    await h.vt.waitForRender()
    assert.equal(h.browserOpens(), 1, 'the tasks hit opens the Full Task Center while the hint is armed')
    assert.ok(screen(h.vt).includes('build the project'), 'the real Task Browser painted its row')
    assert.equal(h.app.taskQuickFocusedForTest(), false, 'the click never enters Task Quick')
  } finally {
    h.dispose()
  }
})

test('a footer press disarms an armed exit confirmation before a second Ctrl+D can confirm', async () => {
  // A mouse report is fresh input and must keep the old exit-window
  // semantics: pressing a live Footer target disarms the confirmation, so a
  // following Ctrl+D within the old 1.5s window can only re-arm — never
  // confirm from a different input channel.
  let exits = 0
  const h = await startHarness({ onExit: () => { exits += 1 } })
  try {
    const model = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(model, `the model placement must be painted:\n${screen(h.vt)}`)
    h.vt.sendInput('\x04')
    await h.vt.waitForRender()
    assert.ok(screen(h.vt).includes('Press Ctrl+D again to exit'), 'the exit hint must be armed')
    press(h.vt, model.x, model.row) // press only; the release comes after the key probe
    await h.vt.waitForRender()
    h.vt.sendInput('\x04')
    await h.vt.waitForRender()
    assert.equal(exits, 0, 'a mouse press must disarm the old confirmation; Ctrl+D only re-arms')
    assert.ok(screen(h.vt).includes('Press Ctrl+D again to exit'), 'the second Ctrl+D arms a fresh window')
    release(h.vt, model.x, model.row)
    await h.vt.waitForRender()
    assert.equal(h.modelOpens(), 0, 'the press retired by the key never opens the picker')
  } finally {
    h.dispose()
  }
})

test('an armed exit hint never rebases a stale footer press onto a changed composition', async () => {
  // The exit-clear successor is accepted ONLY for the exact same hit at the
  // same cells. Replacing the native Footer with a command surface between
  // paint and press has no model/tasks hits in the successor, so the stale
  // press stays inert.
  const h = await startHarness()
  try {
    const model = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(model, `the model placement must be painted:\n${screen(h.vt)}`)
    h.vt.sendInput('\x04')
    await h.vt.waitForRender()
    assert.ok(screen(h.vt).includes('Press Ctrl+D again to exit'), 'the exit hint must be armed')
    h.app.setFooterCommandRows(['command surface'])
    press(h.vt, model.x, model.row)
    release(h.vt, model.x, model.row)
    await h.vt.waitForRender()
    assert.equal(h.modelOpens(), 0, 'a stale hit absent from the successor projection never acts')
  } finally {
    h.dispose()
  }
})

test('an armed exit hint never exposes a successor hit on the covered row before repaint', async () => {
  // The armed frame paints only the model row; the instruction covers the
  // tasks row. The exit-clear successor contains a tasks hit there, but the
  // user never saw it. A press on that cell before the repaint must stay
  // inert until a real frame publishes it.
  const h = await startHarness()
  try {
    h.app.setFooterLayout({
      schemaVersion: 1,
      rows: [
        { left: [{ id: 'model' }], right: [] },
        { left: [{ id: 'tasks' }], right: [] },
      ],
    } as FooterLayoutV1)
    await h.vt.waitForRender()
    const model = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    const tasks = cellOf(h.vt, 'task')
    assert.ok(model, `the model row must be painted:\n${screen(h.vt)}`)
    assert.ok(tasks, `the tasks row must be painted before the arm:\n${screen(h.vt)}`)
    h.vt.sendInput('\x04')
    await h.vt.waitForRender()
    assert.ok(screen(h.vt).includes('Press Ctrl+D again to exit'), 'the hint must be armed')
    assert.ok(!screen(h.vt).includes('task'), 'the covered tasks row must not be painted')

    // Trigger the pointer rebase on the visible model hit, then immediately
    // press/release the covered tasks row before any repaint can publish it.
    press(h.vt, model.x, model.row)
    const pointerFrame = (h.app as unknown as {
      footerPaintedProjection?: { hits: readonly { id: string; row: number }[] }
    }).footerPaintedProjection
    assert.ok(pointerFrame !== undefined, 'the rebased pointer frame must exist')
    assert.ok(pointerFrame.hits.some(hit => hit.id === 'model'), 'the visible model hit survives the rebase')
    assert.ok(!pointerFrame.hits.some(hit => hit.id === 'tasks' && hit.row === tasks.row),
      'the instruction-covered tasks hit must not be published before a real repaint')
    press(h.vt, tasks.x, tasks.row)
    release(h.vt, tasks.x, tasks.row)
    await h.vt.waitForRender()
    assert.equal(h.browserOpens(), 0, 'the unpublished tasks hit must never open the browser')
  } finally {
    h.dispose()
  }
})

test('an armed exit hint never rebases a pre-existing stale footer recompose', async () => {
  // If the Footer was already recomposed after the armed frame was painted,
  // the press must stay fenced even when the same hit keeps the same cells:
  // only the successor produced BY this mouse's exit clear may be adopted.
  const h = await startHarness()
  try {
    const model = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(model, `the model placement must be painted:\n${screen(h.vt)}`)
    h.vt.sendInput('\x04')
    await h.vt.waitForRender()
    assert.ok(screen(h.vt).includes('Press Ctrl+D again to exit'), 'the hint must be armed')
    h.bumpTaskCount() // same-length task badge change; model hit geometry unchanged
    press(h.vt, model.x, model.row)
    release(h.vt, model.x, model.row)
    await h.vt.waitForRender()
    assert.equal(h.modelOpens(), 0, 'a pre-existing stale recompose must not be rebased into a click')
  } finally {
    h.dispose()
  }
})

test('model footer hits are inert for a child subject, an unregistered /model and a separator', async () => {
  const child = await startHarness({ childSubject: true })
  try {
    const childCell = cellOf(child.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(childCell, `the child footer still paints its model:\n${screen(child.vt)}`)
    click(child.vt, childCell.x, childCell.row)
    await child.vt.waitForRender()
    assert.equal(child.modelOpens(), 0, 'a child-subject model placement never opens the main picker')
    assert.ok(!screen(child.vt).includes('Models'), 'no picker on the child subject')
  } finally {
    child.dispose()
  }

  // Unregistered /model: the painted badge stays, but the composition never
  // installed the command, so footerModelAvailable is false and the release
  // path's registration re-check keeps it inert.
  const unregistered = await startHarness({ withCommandRegistration: false })
  try {
    assert.equal(unregistered.modelRegistered(), false, 'the composition installed no /model registration')
    const cell = cellOf(unregistered.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(cell, `the model badge still paints without the registration:\n${screen(unregistered.vt)}`)
    click(unregistered.vt, cell.x, cell.row)
    await unregistered.vt.waitForRender()
    assert.equal(unregistered.modelOpens(), 0, 'an unregistered /model stays inert')
    assert.ok(!screen(unregistered.vt).includes('Models'), 'no picker opened')
  } finally {
    unregistered.dispose()
  }

  const separator = await startHarness()
  try {
    const sepCell = cellOf(separator.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(sepCell)
    // Separator: the two spaces after the model placement.
    press(separator.vt, sepCell.x + 27, sepCell.row)
    release(separator.vt, sepCell.x + 27, sepCell.row)
    await separator.vt.waitForRender()
    assert.equal(separator.modelOpens(), 0, 'a separator cell is inert')
    // Mismatched release: press model, release on the tasks cell.
    press(separator.vt, sepCell.x, sepCell.row)
    release(separator.vt, sepCell.x + 31, sepCell.row)
    await separator.vt.waitForRender()
    assert.equal(separator.modelOpens(), 0, 'the release must be the pressed cell')
  } finally {
    separator.dispose()
  }
})

test('a footer press is dropped by a keyboard key, a changed composition, a resize and a box move; fresh clicks work', async () => {
  const h = await startHarness()
  try {
    const first = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(first)

    // A real key between press and release retires the press.
    press(h.vt, first.x, first.row)
    h.vt.sendInput('\x1b')
    release(h.vt, first.x, first.row)
    await h.vt.waitForRender()
    assert.equal(h.modelOpens(), 0, 'a keyboard key retires the pending footer press')

    // A repaint that changes the model text retires the old press.
    press(h.vt, first.x, first.row)
    h.app.setStatus({ model: 'deepseek/deepseek-v4-pro' })
    await h.vt.waitForRender()
    release(h.vt, first.x, first.row)
    await h.vt.waitForRender()
    assert.equal(h.modelOpens(), 0, 'a changed footer composition invalidates the old press')
    const fresh = cellOf(h.vt, '[deepseek/deepseek-v4-pro]')
    assert.ok(fresh, `the new model placement is painted:\n${screen(h.vt)}`)
    click(h.vt, fresh.x, fresh.row)
    await h.vt.waitForRender()
    assert.equal(h.loads().length, 1, 'a fresh press/release on the new frame opens the picker')
    // Close the picker (Esc) so later probes start from the base frame.
    h.vt.sendInput('\x1b')
    await h.vt.waitForRender()
  } finally {
    h.dispose()
  }

  // A box move (painted chrome growth between press and release): with the
  // bottom-anchored fullscreen layout a real box change moves the absolute
  // hit row whenever the hit is still painted, and drops the item otherwise —
  // the box fence and the absolute-hit fence retire the press together.
  // A box move between press and release (plan §9.1 stale frame): in the
  // tight layout (a 4-line draft fills the editor seat, so the todo panel's
  // rows push the footer) the todo growth moves the painted box (y 11→12,
  // height 2→1) and the placement with it. The stale release — on the NEW
  // cell of the SAME still-painted placement — is retired by the press-frame
  // fence (the pressed absolute row/revision no longer match); a naive
  // implementation with no fencing would accept it. The painted box itself
  // is a pure function of the terminal geometry and the composed line count,
  // so no separate box latch exists — see FooterPressGesture.
  const box = await startHarness({ rows: 13, draft: 'line one of a deliberately long draft\nline two\nline three\nline four' })
  try {
    box.app.setTodoSummary([
      { content: 'probe the box fence', status: 'in_progress' },
      { content: 'second item', status: 'pending' },
      { content: 'third item', status: 'pending' },
    ])
    await box.vt.waitForRender()
    const cell = cellOf(box.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(cell)
    press(box.vt, cell.x, cell.row)
    box.app.toggleTodoPanel()
    await box.vt.waitForRender()
    const moved = cellOf(box.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(moved, 'the placement is still painted in the tighter frame')
    assert.notEqual(moved.row, cell.row, `the box must actually move (before=${cell.row} after=${moved.row})`)
    // Release on the PRESSED cell (still a real same-cell click for the
    // fork, but the placement has moved off it): the press-frame fence must
    // retire the gesture — the current frame has no matching hit there.
    release(box.vt, cell.x, cell.row)
    await box.vt.waitForRender()
    assert.equal(box.modelOpens(), 0, 'a stale release after a painted-box move never acts')
  } finally {
    box.dispose()
  }

  const resized = await startHarness()
  try {
    const cell = cellOf(resized.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(cell)
    press(resized.vt, cell.x, cell.row)
    resized.vt.resize(90, 30)
    release(resized.vt, cell.x, cell.row)
    await resized.vt.waitForRender()
    assert.equal(resized.modelOpens(), 0, 'a resize between press and release never acts on a stale frame')
  } finally {
    resized.dispose()
  }
})

test('a same-geometry footer content change retires the release through the revision fence', async () => {
  const h = await startHarness()
  try {
    const cell = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(cell)
    press(h.vt, cell.x, cell.row)
    // 2 -> 3 tasks: the composed footer text CHANGES (the tasks badge) while
    // the model placement's painted cell span stays byte-identical (it sits
    // before the badge and the badge grows by one same-width character).
    h.bumpTaskCount()
    await h.vt.waitForRender()
    const after = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(after, 'the model placement is still painted')
    assert.deepEqual(after, cell, 'the model hit geometry must be unchanged — only the text/revision changed')
    // Release on the SAME cell the fork will synthesize as a click: only the
    // press-frame revision fence can retire it (the current-hit lookup still
    // matches the same geometry).
    release(h.vt, cell.x, cell.row)
    await h.vt.waitForRender()
    assert.equal(h.modelOpens(), 0, 'a changed composition retires the pending release even when the hit geometry is identical')
    // A fresh click on the still-valid placement acts. A different word of
    // the same placement: the fork treats a same-word repeat as a double-click
    // selection, not a disclosure click.
    click(h.vt, cell.x, cell.row)
    await h.vt.waitForRender()
    assert.equal(h.loads().length, 1, 'the fresh click on the unchanged placement opens the picker')
  } finally {
    h.dispose()
  }
})

test('the footer opens the Full Task Center and rechecks its source on release', async () => {
  const h = await startHarness()
  try {
    const cell = cellOf(h.vt, 'task')
    assert.ok(cell)
    const opened = () => screen(h.vt).includes('build the project')
    const close = async () => {
      h.vt.sendInput('\x1b')
      await waitFor(() => !opened(), h.vt)
    }
    click(h.vt, cell.x, cell.row)
    await waitFor(opened, h.vt)
    assert.equal(h.browserOpens(), 1)
    assert.equal(h.app.taskQuickFocusedForTest(), false)
    await close()
    click(h.vt, cell.x, cell.row)
    await waitFor(opened, h.vt)
    assert.equal(h.browserOpens(), 2, 'immediate reopen works')
    await close()
    press(h.vt, cell.x, cell.row)
    release(h.vt, cell.x + 4, cell.row)
    assert.equal(h.browserOpens(), 2, 'mismatched release is inert')
    click(h.vt, cell.x, cell.row)
    await waitFor(opened, h.vt)
    assert.equal(h.browserOpens(), 3, 'abort did not poison the next click')
    await close()
    press(h.vt, cell.x, cell.row)
    h.revokeTaskSource()
    release(h.vt, cell.x, cell.row)
    assert.equal(h.browserOpens(), 3, 'a revoked source cannot open the browser')
    h.restoreTaskSource()
    click(h.vt, cell.x, cell.row)
    await waitFor(opened, h.vt)
    assert.equal(h.browserOpens(), 4, 'a fresh click acts after source recovery')
  } finally {
    h.dispose()
  }
})

test('an approval seat and the passthrough search box block background footer clicks', async () => {
  const h = await startHarness()
  try {
    const cell = cellOf(h.vt, 'task')
    assert.ok(cell)
    const approval = h.app.showApprovalPrompt({ toolName: 'shell', reason: 'run the build' })
    await h.vt.waitForRender()
    assert.ok(screen(h.vt).includes('run the build'), 'approval owns the painted seat')
    click(h.vt, cell.x, cell.row)
    await h.vt.waitForRender()
    assert.equal(h.browserOpens(), 0, 'approval blocks the background footer')
    void approval.catch(() => {})
  } finally {
    h.dispose()
  }

  const search = await startHarness()
  try {
    const cell = cellOf(search.vt, 'task')
    assert.ok(cell)
    search.app.startTranscriptSearch()
    await search.vt.waitForRender()
    assert.equal(search.app.isSearching(), true, 'the search overlay is up')
    click(search.vt, cell.x, cell.row)
    await search.vt.waitForRender()
    assert.equal(search.browserOpens(), 0, 'search passthrough belongs to transcript inspection only')
  } finally {
    search.dispose()
  }
})

test('Save Location blocks Footer navigation until the seat is restored', async () => {
  const h = await startHarness({ jobs: [] })
  try {
    const model = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(model, 'the model placement is painted before Save Location')
    press(h.vt, model.x, model.row)
    const save = h.app.askSaveLocation(
      { title: 'Save session archive', filename: 'session-export.zip', initialDirectory: './' },
      {
        resolveDirectory: () => '/tmp',
        isDirectory: () => true,
        targetExists: () => false,
        complete: async () => null,
      },
    )
    // The new owner is committed synchronously, before its first paint.
    release(h.vt, model.x, model.row)
    assert.equal(h.modelOpens(), 0, 'a Save owner taking the seat retires the pending navigation')
    await h.vt.waitForRender()
    await h.vt.waitForRender()
    assert.ok(screen(h.vt).includes('session-export.zip'), 'Save Location owns the painted seat')
    const blocked = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(blocked, 'the model placement remains visible behind Save Location')
    click(h.vt, blocked.x, blocked.row)
    await h.vt.waitForRender()
    assert.equal(h.modelOpens(), 0, 'the painted Footer target cannot reach the model opener')
    assert.equal(h.loads().length, 0, 'no directory read ran behind Save Location')
    h.vt.sendInput('\x1b')
    assert.deepEqual(await save, { kind: 'cancelled' }, 'Esc cancels the real Save Location prompt')
    await h.vt.waitForRender()
    await h.vt.waitForRender()
    const restored = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(restored, 'the model target is painted after restoring the seat')
    click(h.vt, restored.x, restored.row)
    await h.vt.waitForRender()
    await h.vt.waitForRender()
    assert.equal(h.modelOpens(), 1, 'the fresh click opens exactly one picker')
    assert.equal(h.loads().length, 1, 'the registered command reads exactly once')
    assert.ok(screen(h.vt).includes('Models'), 'the picker is visible after recovery')
  } finally {
    h.dispose()
  }
})

test('a synchronous recompose retires the release before the next repaint', async () => {
  const h = await startHarness()
  try {
    const cell = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(cell)
    press(h.vt, cell.x, cell.row)
    // A SAME-GEOMETRY content change committed synchronously (store notify →
    // renderFooter): the pending projection advances but NO repaint happened
    // yet — the painted projection still carries the old frame.
    h.bumpTaskCount()
    release(h.vt, cell.x, cell.row)
    await h.vt.waitForRender()
    assert.equal(h.modelOpens(), 0, 'a pending recompose retires the release before any repaint')
    // After the repaint the same placement is still there: a fresh click
    // acts — the completed footer release consumed the fork's click history,
    // so the immediate next press is a plain single click, not a word
    // selection.
    click(h.vt, cell.x, cell.row)
    await h.vt.waitForRender()
    assert.equal(h.loads().length, 1, 'the fresh click after the repaint opens the picker')
  } finally {
    h.dispose()
  }

  const cmd = await startHarness()
  try {
    const cell = cellOf(cmd.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(cell)
    press(cmd.vt, cell.x, cell.row)
    // The whole-footer command surface replaces the native footer
    // synchronously; the release arrives before the repaint.
    cmd.app.setFooterCommandRows(['[deepseek/deepseek-v4-flash]  [2 tasks running]'])
    release(cmd.vt, cell.x, cell.row)
    await cmd.vt.waitForRender()
    const view = screen(cmd.vt)
    assert.equal(cmd.modelOpens(), 0, 'a command-mode switch retires the release before any repaint')
    assert.ok(!view.includes('Models'), 'no picker opened from the stale release')
  } finally {
    cmd.dispose()
  }
})

test('the fork-supported button=3 release completes a footer navigation exactly once', async () => {
  const h = await startHarness()
  try {
    const cell = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(cell)
    press(h.vt, cell.x, cell.row)
    release(h.vt, cell.x, cell.row)
    await h.vt.waitForRender()
    assert.ok(screen(h.vt).includes('Models'), 'the primary-button release opens the picker (control)')
    h.vt.sendInput('\x1b')
    await h.vt.waitForRender()
    assert.ok(!screen(h.vt).includes('Models'), 'Esc closed the picker')
    // Several terminals encode the release of the pressed button as button 3
    // — the fork's click synthesis accepts it, so the footer gesture must
    // complete (never retire) on it.
    press(h.vt, cell.x, cell.row)
    h.vt.sendInput(`\x1b[<3;${cell.x + 1};${cell.row + 1}m`)
    await h.vt.waitForRender()
    assert.ok(screen(h.vt).includes('Models'), 'the button=3 release opens the picker')
    h.vt.sendInput('\x1b')
    await h.vt.waitForRender()
    assert.ok(!screen(h.vt).includes('Models'), 'Esc closed the picker again')
    // A secondary-button PRESS is a different gesture: the gesture retires.
    press(h.vt, cell.x, cell.row)
    h.vt.sendInput(`\x1b[<2;${cell.x + 1};${cell.row + 1}M`)
    release(h.vt, cell.x, cell.row)
    await h.vt.waitForRender()
    assert.ok(!screen(h.vt).includes('Models'), 'a right-button press retires the pending gesture')
  } finally {
    h.dispose()
  }
})

test('a raw-captured key or wheel still retires the pending footer press', async () => {
  // The Unstable raw capture CONSUMES Esc before the Host key ladder: the
  // retirement must have happened EARLIER (handleInput, pre-raw-stage), or a
  // same-cell release after the captured key would still act.
  const esc = await startHarness({ rawCapture: 'esc' })
  try {
    const cell = cellOf(esc.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(cell)
    press(esc.vt, cell.x, cell.row)
    esc.vt.sendInput('\x1b') // consumed by the fake plugin capture
    release(esc.vt, cell.x, cell.row)
    await esc.vt.waitForRender()
    assert.equal(esc.modelOpens(), 0, 'a raw-captured key still retires the pending press')
  } finally {
    esc.dispose()
  }

  const wheel = await startHarness({ rawCapture: 'wheel' })
  try {
    const cell = cellOf(wheel.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(cell)
    press(wheel.vt, cell.x, cell.row)
    wheel.vt.sendInput('\x1b[<64;50;20M') // consumed by the fake plugin capture
    release(wheel.vt, cell.x, cell.row)
    await wheel.vt.waitForRender()
    assert.equal(wheel.modelOpens(), 0, 'a raw-captured wheel still retires the pending press')
  } finally {
    wheel.dispose()
  }
})

test('a custom layout places model in the RIGHT zone and the full chain still navigates', async () => {
  const h = await startHarness()
  try {
    // A CUSTOM layout whose model placement rides the right zone: the
    // composer provenance, the painted Text, the SGR click and the real
    // business entry must all hold off the default preset.
    h.app.setFooterLayout({
      schemaVersion: 1,
      rows: [{ left: [{ id: 'turns-steps' }], right: [{ id: 'model', format: 'plain' }, { id: 'tasks' }] }],
    } as FooterLayoutV1)
    await h.vt.waitForRender()
    const cell = cellOf(h.vt, 'deepseek/deepseek-v4-flash')
    assert.ok(cell, `the right-zone model placement must be painted:\n${screen(h.vt)}`)
    click(h.vt, cell.x, cell.row)
    await h.vt.waitForRender()
    assert.ok(screen(h.vt).includes('Models'), `the right-zone click opens the real picker:\n${screen(h.vt)}`)
    assert.deepEqual(h.loads(), ['loadDirectory'], 'the real command read owner ran once')
  } finally {
    h.dispose()
  }
})

test('the focused Task Quick band sits BELOW the footer and blocks footer clicks', async () => {
  const h = await startHarness()
  try {
    h.vt.sendInput('\x1b[B')
    await h.vt.waitForRender()
    assert.equal(h.app.taskQuickFocusedForTest(), true, `the production ↓ route enters Quick:\n${screen(h.vt)}`)
    const lines = rows(h.vt)
    const quickRow = lines.findIndex(line => line.startsWith('Task Quick'))
    assert.ok(quickRow > 0, `Quick paints its identity band:\n${screen(h.vt)}`)
    const cell = cellOf(h.vt, 'task')
    assert.ok(cell, `the footer badge is still painted above the band:\n${screen(h.vt)}`)
    assert.ok(cell.row < quickRow, 'the footer is painted ABOVE the Quick band (the real getPaintedBox row)')
    click(h.vt, cell.x, cell.row)
    await h.vt.waitForRender()
    assert.equal(h.browserOpens(), 0)
    assert.equal(h.app.taskQuickFocusedForTest(), true, 'the click does not steal Quick focus')
  } finally {
    h.dispose()
  }
})

// ── Mouse PR4: the Tasks UI entry obeys the LIVE Host-origin authority ──────
//
// The startup registration fact is not the whole answer: an Agent-scoped Host
// command installed LATER owns the name, and the typed `/tasks` line then runs
// the Host handler (`classifyCommandLine` prefers the genuine Host-origin
// claim). The status-line entry must follow that authority in the same window,
// or the mouse would be a second, TUI-only route.

test('the Tasks UI entry follows the LIVE Host-origin authority, not the startup registration fact', async () => {
  const h = await startHarness({ taskCenterCapability: true })
  try {
    assert.equal(h.command.tasksBrowserUiAvailable(), true,
      'a clean startup installs the real registered entry')
    const refresh = async (): Promise<string> => {
      const outcome = await h.command.refreshLiveCatalogById('sess-main')
      return outcome?.kind ?? 'none'
    }

    // 1. A genuine Host /tasks becomes the WINNER after startup.
    h.setCatalogCommands([{ name: 'tasks', description: 'a genuine Host command' }])
    assert.equal(await refresh(), 'applied', 'the Host catalog really committed')
    assert.equal(h.command.tasksBrowserUiAvailable(), false,
      'the entry loses the action while the Host owns /tasks')
    const admitted = h.tasksOpens.length
    h.command.openTasksBrowserUi()
    assert.equal(h.tasksOpens.length, admitted,
      'the TUI handler never runs for a Host-owned name')
    assert.ok(h.notices.some(text => text.includes('served by the Host')),
      `the refusal states the real owner: ${h.notices.join(' | ')}`)

    // 2. The registered ALIAS is covered by the same authority.
    h.setCatalogCommands([{ name: 'subagents', description: 'a genuine Host alias command' }])
    assert.equal(await refresh(), 'applied')
    assert.equal(h.command.tasksBrowserUiAvailable(), false,
      'a Host-owned /subagents alias disables the entry too')
    h.command.openTasksBrowserUi()
    assert.equal(h.tasksOpens.length, admitted, 'the alias takeover also refuses direct invocation')

    // 3. The Host withdraws: the SAME registered handler is reachable again.
    h.setCatalogCommands([])
    assert.equal(await refresh(), 'applied')
    assert.equal(h.command.tasksBrowserUiAvailable(), true,
      'the entry returns with the command authority')
    h.command.openTasksBrowserUi()
    await waitFor(() => h.tasksOpens.length === admitted + 1, h.vt)
    assert.equal(h.tasksOpens.length, admitted + 1,
      'the admitted call runs the registered /tasks opener exactly once')
  } finally {
    h.dispose()
  }
})

test('a continuable interactive child footer model click opens the picker; one-shot, nested, tasks and stale releases stay inert', async () => {
  let target: {
    readonly mode: 'one-shot' | 'continuable'
    readonly access: 'interactive-direct-child' | 'readonly-one-shot' | 'readonly-nested'
  } | undefined = { mode: 'continuable', access: 'interactive-direct-child' }
  const h = await startHarness({ childSubject: true, viewerTarget: () => target })
  try {
    h.app.setViewerMode({
      parentSessionId: 'sess-main',
      childSessionId: 'child-1',
      label: 'research',
      mode: 'continuable',
      activity: 'inactive',
    })
    await h.vt.waitForRender()
    await h.vt.waitForRender()
    const cell = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(cell, `the viewed child model is painted in the footer:\n${screen(h.vt)}`)
    const tasksHit = (h.app as unknown as {
      footerPaintedProjection?: { hits: readonly { id: string }[] }
    }).footerPaintedProjection?.hits.some(hit => hit.id === 'tasks')
    assert.equal(tasksHit, false, 'a child viewer footer never publishes a tasks hit')

    click(h.vt, cell.x, cell.row)
    await waitFor(() => screen(h.vt).includes('Models'), h.vt)
    assert.equal(h.modelOpens(), 1, 'the child footer model click entered the real child model command')
    h.vt.sendInput('\x1b')
    await waitFor(() => !screen(h.vt).includes('Models'), h.vt)

    // A viewer switch between press and release retires the footer gesture.
    press(h.vt, cell.x, cell.row)
    h.app.setViewerMode({
      parentSessionId: 'sess-main',
      childSessionId: 'child-2',
      label: 'other',
      mode: 'continuable',
      activity: 'inactive',
    })
    await h.vt.waitForRender()
    release(h.vt, cell.x, cell.row)
    await h.vt.waitForRender()
    assert.equal(h.modelOpens(), 1, 'the stale release never opens the replacement child picker')

    // One-shot and readonly-nested viewers keep the model footer inert.
    target = { mode: 'one-shot', access: 'readonly-one-shot' }
    h.app.setViewerMode({
      parentSessionId: 'sess-main',
      childSessionId: 'child-2',
      label: 'other',
      mode: 'one-shot',
      activity: 'inactive',
    })
    await h.vt.waitForRender()
    const oneShotCell = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(oneShotCell)
    click(h.vt, oneShotCell.x, oneShotCell.row)
    await h.vt.waitForRender()
    assert.equal(h.modelOpens(), 1, 'a one-shot viewer model cell is inert')

    target = { mode: 'continuable', access: 'readonly-nested' }
    h.app.setViewerMode({
      parentSessionId: 'sess-main',
      childSessionId: 'child-2',
      label: 'nested',
      mode: 'continuable',
      access: 'readonly-nested',
      activity: 'inactive',
    })
    await h.vt.waitForRender()
    const nestedCell = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(nestedCell)
    click(h.vt, nestedCell.x, nestedCell.row)
    await h.vt.waitForRender()
    assert.equal(h.modelOpens(), 1, 'a readonly-nested viewer model cell is inert')
  } finally {
    h.dispose()
  }
})

test('a schedule-only tasks badge click opens the Schedule workspace instead of the Task Center', async () => {
  let scheduleOpens = 0
  const h = await startHarness({
    jobs: [],
    scheduledTaskCount: 1,
    openScheduleWorkspace: () => { scheduleOpens += 1 },
    openScheduleWorkspaceAvailable: () => true,
  })
  try {
    const badge = cellOf(h.vt, '[1 scheduled]')
    assert.ok(badge, `the schedule-only tasks badge must be painted:\n${screen(h.vt)}`)
    assert.equal(h.app.isTasksActive(), false, 'a schedule-only badge does not arm Task Quick')
    assert.equal(screen(h.vt).includes('↓ view'), false)
    click(h.vt, badge.x, badge.row)
    await h.vt.waitForRender()
    assert.equal(scheduleOpens, 1)
    assert.equal(h.browserOpens(), 0)
  } finally {
    h.dispose()
  }
})

test('a mixed workflow tasks badge still opens the Task Center', async () => {
  let scheduleOpens = 0
  const h = await startHarness({
    scheduledTaskCount: 1,
    openScheduleWorkspace: () => { scheduleOpens += 1 },
    openScheduleWorkspaceAvailable: () => true,
  })
  try {
    const badge = cellOf(h.vt, '1sch')
    assert.ok(badge, `the mixed tasks badge must be painted:\n${screen(h.vt)}`)
    assert.ok(screen(h.vt).includes('1sch·↓'))
    click(h.vt, badge.x, badge.row)
    await h.vt.waitForRender()
    assert.equal(scheduleOpens, 0)
    assert.equal(h.browserOpens(), 1)
  } finally {
    h.dispose()
  }
})

test('a schedule-only tasks badge click is refused when the Schedule entry is unavailable', async () => {
  let scheduleOpens = 0
  const h = await startHarness({
    jobs: [],
    scheduledTaskCount: 1,
    openScheduleWorkspace: () => { scheduleOpens += 1 },
    openScheduleWorkspaceAvailable: () => false,
  })
  try {
    const badge = cellOf(h.vt, '[1 scheduled]')
    assert.ok(badge, `the schedule-only tasks badge must be painted:\n${screen(h.vt)}`)
    click(h.vt, badge.x, badge.row)
    await h.vt.waitForRender()
    assert.equal(scheduleOpens, 0)
    assert.equal(h.browserOpens(), 0)
  } finally {
    h.dispose()
  }
})

test('a real viewer footer /model click selects the child model, updates its footer/status, and leaves the parent untouched', async () => {
  const selected: SubagentSelectModelRequest[] = []
  const h = await startHarness({
    jobs: [],
    subagentModel: {
      childModel: { provider: 'deepseek', model: 'deepseek-v4-flash' },
      parentSelection: { provider: 'deepseek', model: 'deepseek-v4-flash' },
      directory: [
        { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
        { id: 'deepseek-v4-reasoner', name: 'DeepSeek V4 Reasoner' },
      ],
      select: (request) => {
        selected.push(request)
        return {
          ownership: 'current',
          outcome: { kind: 'committed', value: { provider: request.provider, model: request.model } },
        }
      },
    },
  })
  try {
    await h.viewer!.enterView('child-1', 'research', 'continuable', 'sess-main', 'inactive')
    await h.vt.waitForRender()
    await h.vt.waitForRender()
    await waitFor(() => screen(h.vt).includes('[deepseek/deepseek-v4-flash]'), h.vt)
    const status = (): StatusSnapshot => (h.app as unknown as {
      statusStore: { snapshot(): StatusSnapshot }
    }).statusStore.snapshot()
    assert.equal(status().view.subject.kind, 'subagent')
    assert.equal(status().composition.model?.id, 'deepseek-v4-flash')

    const cell = cellOf(h.vt, '[deepseek/deepseek-v4-flash]')
    assert.ok(cell, `the child footer model badge is painted:\n${screen(h.vt)}`)
    click(h.vt, cell.x, cell.row)
    await waitFor(() => screen(h.vt).includes('Models'), h.vt)
    assert.equal(h.modelOpens(), 1, 'the footer click entered the real /model command')
    await waitFor(() => screen(h.vt).includes('DeepSeek V4 Reasoner'), h.vt)
    h.vt.sendInput('\x1b[B')
    await h.vt.waitForRender()
    h.vt.sendInput('\r')
    await waitFor(() => screen(h.vt).includes('deepseek/deepseek-v4-reasoner'), h.vt)
    assert.deepEqual(selected, [{
      childSessionId: 'child-1',
      provider: 'deepseek',
      model: 'deepseek-v4-reasoner',
    }])
    assert.deepEqual(h.selectRequests, selected)
    assert.equal(h.selectionCalls.parent, 0, 'the parent Session selection is never read or written')
    assert.ok(h.selectionCalls.child > 0, 'the child projection hydrated the picker')
    const subject = status().view.subject
    assert.equal(subject.kind, 'subagent')
    if (subject.kind === 'subagent') assert.equal(subject.id, 'child-1')
    assert.equal(status().composition.model?.provider, 'deepseek')
    assert.equal(status().composition.model?.id, 'deepseek-v4-reasoner')
    assert.equal(screen(h.vt).includes('Models'), false, 'the picker closes after the committed child selection')
  } finally {
    h.dispose()
  }
})
