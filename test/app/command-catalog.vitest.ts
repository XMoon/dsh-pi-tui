/**
 * Headless tests for the command surface catalog layer (M1): synchronous
 * snapshot install (no async I/O before the first input), completion claims
 * (advertised names), Host-vs-Client command collisions, skill-wrapper
 * installation and transition, literal skill-gesture delivery, and the
 * advertised-miss dispatch decision.
 * @module @xmoon76/dsh-pi-tui/command-catalog.test
 */

import assert from 'node:assert/strict'
import { fakeAgentModel } from '../support/agent-model-double.ts'
import { unavailableAcpAccess, unavailableWebAccess, unavailableMcpServers } from '../support/web-access-fake.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { afterEach, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isIndeterminateSkillWrite, registerTuiCommands, type ClientReloadCommandResult, type InitialCommandCatalog, type TuiCommandRunner } from '../../src/commands.ts'
import { CLIENT_RELOAD_REFUSAL_NOTICES } from '../../src/tui/commands/utility.ts'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { LOCAL_COMMANDS, SESSIONLESS_COMMANDS, shouldConsumeAdvertisedMiss } from '../../src/index.ts'
import { classifyCommandLine } from '../../src/domain/command/policy.ts'
import type { SurfaceCatalogSnapshot, SurfaceCommandSummary } from '../../src/domain/catalog/surface.ts'
import type { WriteOutcome } from '../../src/runtime/session-writer-port.ts'
import { SessionOperationBarrier, TransitionInProgressError } from '../../src/app/session/operation-barrier.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { DraftFileStore } from '../../src/client/media/attachment/file-draft.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { sessionScopeFacts } from '../support/session-scope-facts.ts'
import { settingsDirectPageConfig } from '../support/settings-direct-page-stubs.ts'
import { unconfiguredPolicyObservation, unconfiguredSessionPolicyPort } from '../support/session-policy-fake.ts'
import { createCommandSurface, type CommandSurfaceDeps } from '../../src/app/command/surface.ts'
import type { ModelSelectionValue } from '../../src/domain/session/model-selection.ts'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

/** A minimal fake agent whose identity marks which session a refresh ran for.
 * Mirrors the real driver's wake semantics: steer/followup synchronously
 * flip status to 'running' (agent-loop's wakeDriver), so tests exercise the
 * same status transitions production sees. */
function fakeAgent(sessionId: string, delivered: { kind: 'steer' | 'followup' | 'inject'; text: string }[] = [], status: 'idle' | 'running' = 'idle'): Agent {
  const options = { provider: 'p', model: 'm' }
  const agent = {
    session: { id: sessionId, header: { cwd: '/ws' }, events: [] },
    options,
    // DSH 0.2.2: the Agent owns its model selection (`AgentModel`).
    model: fakeAgentModel(undefined, options),
    status,
  } as unknown as Agent & { status: 'idle' | 'running' }
  Object.assign(agent, {
    steer: (message: { content: { text: string }[] }) => {
      // wakeDriver semantics: a waking send moves an idle agent to running.
      agent.status = 'running'
      delivered.push({ kind: 'steer', text: message.content[0]?.text ?? '' })
    },
    followup: (message: { content: { text: string }[] }) => {
      agent.status = 'running'
      delivered.push({ kind: 'followup', text: message.content[0]?.text ?? '' })
    },
    inject: (message: { content: { text: string }[] }) => {
      // inject never wakes: status unchanged.
      delivered.push({ kind: 'inject', text: message.content[0]?.text ?? '' })
    },
  })
  return agent
}

/** A stub runner with a MUTABLE live agent (the test plays session state). */
function stubRunner(
  ctx: Context,
  app: TuiApp,
  state: {
    agent: Agent | undefined
    writerOutcome?: WriteOutcome
    writerCalls?: { kind: 'prompt'; mode?: 'queue' | 'steer'; messages?: readonly unknown[] }[]
  },
  diag: ReturnType<typeof createDiag> = createDiag({ filePath: undefined, stderrLevel: 'off' }),
  options: {
    transitionPending?: boolean
    busyEnter?: string
    generation?: () => number
    /** M4 PR4: the injected process-owned `/reload-client` capability. */
    requestClientReload?: () => ClientReloadCommandResult
    sidechatAvailable?: () => boolean
    sessionAutoResume?: import('../../src/runtime/session-auto-resume-port.ts').SessionAutoResumePort
    worktreeAvailable?: () => boolean
    openWorktree?: TuiCommandRunner['openWorktree']
  } = {},
): TuiCommandRunner {
  let displayPreset: 'focus' | 'compact' | 'full' = 'full'
  // The scope-bound skill facades delegate to this REAL catalog port (exactly
  // like the production provider).
  const catalog: TuiCommandRunner['catalog'] = {
    models: { available: () => false } as never,
    presets: { available: () => false } as never,
    skills: {
      standing: async () => ({ catalog: { skills: [], issues: [] } }),
      listHumanSkills: async () => {
        const skills = ctx.get('skills') as { list?: (agent: unknown) => Promise<readonly { name: string; description: string; invocation?: { userInvocable?: unknown } }[]> } | undefined
        if (skills?.list === undefined) return undefined
        const raw = await skills.list(state.agent)
        const visible = raw.filter(entry => entry.invocation?.userInvocable !== false)
        return { skills: visible.map(entry => ({ name: entry.name, description: entry.description })), issues: [] }
      },
      onSkillsChange: () => () => {},
    } as never,
  }
  return {
    beginClientWrite: () => () => {},
    ctx,
    app,
    deliveredFilesSnapshot: () => undefined,
    webAccess: unavailableWebAccess(),
    acpAccess: unavailableAcpAccess(),
    mcpServers: unavailableMcpServers(),
    diag,
    ...sessionScopeFacts(() => state.agent, () => options.generation?.() ?? 1, catalog.skills),
    ...(options.sessionAutoResume === undefined ? {} : { sessionAutoResume: options.sessionAutoResume }),
    ...(options.sidechatAvailable === undefined ? {} : { sidechatAvailable: options.sidechatAvailable }),
    ...(options.worktreeAvailable === undefined ? {} : { worktreeAvailable: options.worktreeAvailable }),
    ...(options.openWorktree === undefined ? {} : { openWorktree: options.openWorktree }),
    backendKind: 'remote',
    sessionPolicy: unconfiguredSessionPolicyPort(),
    sessionMarkdown: { read: async () => ({ kind: 'unavailable' }) },
    policy: unconfiguredPolicyObservation(),
    get currentSessionId() { return state.agent?.session.id },
    ensureSession: async () => {},
    get selected() { return { current: undefined, assembled: undefined, saveSelection: async () => {} } },
    tuiSettings: options.busyEnter === undefined
      ? undefined
      : {
          get: () => ({ busyEnter: options.busyEnter }),
          replace: async () => undefined,
        } as never,
    applyFooterSettings: () => {},
    // WS-2: `/new` pre-selects a Host Workspace before it enters the
    // transition; this stub runner never creates/opens a real Session.
    agents: {
      resolveWorkspace: async () => ({ workspaceId: 'workspace-test', path: '/workspace' }),
      create: async () => { throw new Error('the stub runner never creates a Session') },
      open: async () => { throw new Error('the stub runner never opens a Session') },
    } as never,
    sessionReader: {
      list: async () => [],
      searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
      projectionBatch: async () => new Map(), blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
    },
    catalog,
    config: settingsDirectPageConfig({ configReadiness: () => 'ready' as const, permissions: { presetNames: () => [], defaultPreset: () => undefined, approvalOverrideOf: () => undefined } }) as never,
    clientCommands: createClientCommandRegistry(parseCommand),
    hostFile: { listReferences: async () => ({ kind: 'unavailable' as const, reason: 'no workspace' }), canonicalizeMentions: async (_scope: unknown, text: string) => text },
    hostShellCompletion: { pathLiteralDialect: 'bash', complete: async () => ({ kind: 'ok', candidates: [] }) },
    interaction: {
      questions: {
        onRequest: () => true,
        subscribe: () => undefined,
        snapshot: () => undefined,
        claimTimedWait: async () => undefined,
        answerContinued: async () => 'not-continued' as const,
      },
      onApprovalRequest: () => {},
      },
    sessionWriter: {
      prompt: async (_sessionId: string, message: unknown, mode: 'queue' | 'steer') => {
        state.writerCalls?.push({ kind: 'prompt', mode, messages: [message] })
        const outcome = state.writerOutcome
        if (outcome !== undefined && outcome.kind !== 'committed') return outcome
        const target = state.agent as Agent & { followup(message: unknown): void; steer(message: unknown): void }
        if (mode === 'queue') target.followup(message)
        else target.steer(message)
        return outcome ?? { kind: 'committed' as const, value: undefined }
      },
      updateQueue: async (_sessionId: string, _messageId: string) => {
        const outcome = state.writerOutcome
        if (outcome !== undefined && outcome.kind !== 'committed') return outcome
        return outcome ?? { kind: 'committed' as const, value: undefined }
      },
      cancel: async () => ({ kind: 'committed' as const, value: undefined }),
      rename: async (_sessionId: string, title: string) => ({ kind: 'committed' as const, value: { title } }),
      refreshTitle: async () => ({ kind: 'ok' as const, title: undefined }),
    },
    cwd: '/ws',
    sessionCwd: () => '/ws',
    imageStore: new DraftImageStore(),
    copyToClipboard: async () => true,
    imageLimits: () => undefined,
    insertIntoEditor: () => {},
    prepareTransportMessage: async (text: string) => ({ role: 'user', id: `u:${text}`, content: [{ type: 'text', text }], source: { kind: 'user' } }) as never,
    signal: new AbortController().signal,
    switchSession: async () => undefined,
    transitionTo: async <T>(steps: {
      target?: { id: string; header?: { cwd?: string } }
      prepare?: () => Promise<void> | void
      create: () => Promise<T>
    }) => {
      await steps.prepare?.()
      return { ok: true, next: await steps.create() }
    },
    currentPreset: () => undefined,
    effectivePresetId: undefined,
    setModelSelectionPending: () => {},
    sessionBlank: () => undefined,
    refreshStatus: () => {},
    displayPreset: () => displayPreset,
    setDisplayPreset: (preset) => {
      if (displayPreset === preset) return { kind: 'unchanged', preset }
      displayPreset = preset
      return { kind: 'applied', preset }
    },
    setNotificationMode: () => {}, currentNotificationMode: () => 'unfocused', currentNotificationMethod: () => 'auto',
    setTerminalProgressMode: () => {}, setNotificationMethod: () => {},
    updateWelcomeCard: () => {},
    openJobView: () => {},
    openTasksBrowser: () => {}, openScheduleWorkspace: () => ({ kind: 'success' } as const), createPluginManagerPage: () => undefined,
    openRewindPicker: () => {},
    sessionTransitionPending: () => options.transitionPending ?? false,
    withSessionTransition: async <T>(task: () => T | Promise<T>) => task(),
    // The scope-bound writer admission IS the transition refusal now (A3-4):
    // a pending transition makes withWriter throw before the task runs.
    withWriter: async <T>(_scope: unknown, task: () => T | Promise<T>) => {
      if (options.transitionPending === true) throw new TransitionInProgressError()
      return task()
    },
    withPromptAdmission: async <T>(_agent: unknown, _line: string, task: () => T | Promise<T>) => task(),
    enterView: async () => {},
    requestExit: () => {},
    ...(options.requestClientReload === undefined ? {} : { requestClientReload: options.requestClientReload }),
    extensions: undefined,
    exit: () => {},
  }
}

function autoResumePort(initial: 'available' | 'unavailable'): {
  readonly port: import('../../src/runtime/session-auto-resume-port.ts').SessionAutoResumePort
  readonly listenerCount: () => number
  publish(availability: 'available' | 'unavailable'): void
} {
  let snapshot: import('../../src/runtime/session-auto-resume-port.ts').SessionAutoResumeSnapshot = initial === 'available'
    ? { availability: 'available', view: null }
    : { availability: 'unavailable' }
  const listeners = new Set<() => void>()
  const port = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    refresh: async () => snapshot,
    decide: async () => false,
    dispose: () => { listeners.clear() },
  }
  return {
    port,
    listenerCount: () => listeners.size,
    publish: (availability) => {
      snapshot = availability === 'available' ? { availability: 'available', view: null } : { availability: 'unavailable' }
      for (const listener of [...listeners]) listener()
    },
  }
}

function composeCompletionSurface(options: {
  readonly autoResume: ReturnType<typeof autoResumePort>
  readonly sidechatAvailable?: () => boolean
}) {
  const app = new TuiApp(new VirtualTerminal(80, 24), { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const ctx = new Context()
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  const scopeFacts = sessionScopeFacts(() => undefined, () => 0)
  const deps = {
    ctx,
    logError: () => {},
    diag,
    signal: new AbortController().signal,
    app: () => app,
    notify: () => {},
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
    catalog: {
      skills: {
        listHumanSkills: async () => ({ skills: [], complete: true }),
        onSkillsChange: () => () => {},
      },
    },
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
      sessionReader: {},
      sessionMarkdown: { read: async () => ({ kind: 'unavailable' }) },
      sessionWorkspaceFacts: {},
      hostDirectoryBrowse: {},
      sessionWriter: {},
      interaction: {},
      catalog: {
        skills: {
          listHumanSkills: async () => ({ skills: [], complete: true }),
          onSkillsChange: () => () => {},
        },
      },
      config: settingsDirectPageConfig({
        configReadiness: () => 'ready' as const,
        permissions: { presetNames: () => [], defaultPreset: () => undefined, approvalOverrideOf: () => undefined },
      }),
      hostFile: {},
      webAccess: unavailableWebAccess(),
      acpAccess: unavailableAcpAccess(),
      mcpServers: unavailableMcpServers(),
      hostShellCompletion: {},
      sessionAutoResume: options.autoResume.port,
      terminal: {},
      sessionPolicy: unconfiguredSessionPolicyPort(),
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
    model: {
      selected: { get current() { return undefined } },
      setPending: () => {},
    },
    viewer: { enterView: async () => {} },
    drafts: { images: new DraftImageStore(), files: new DraftFileStore() },
    extensions: { current: () => undefined, recordError: () => {}, clearError: () => {} },
    pluginManager: { page: () => undefined },
    client: { runCopyCommand: async () => ({ code: 0 }), copyEnv: {} },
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
    policy: unconfiguredPolicyObservation(),
    tuiSettings: undefined,
    displayState: { preset: 'full' } as never,
    agents: {} as never,
    imageLimits: () => undefined,
    openRewindPicker: () => {},
    requestExit: () => {},
    exit: () => {},
    ...(options.sidechatAvailable === undefined ? {} : { sidechatAvailable: options.sidechatAvailable }),
  } as unknown as CommandSurfaceDeps<ModelSelectionValue, never>
  const surface = createCommandSurface(deps)
  surface.attachRuntime()
  return { app, surface, autoResume: options.autoResume }
}

/** A fake skills service with scripted list/get and invocation policies. */
function fakeServices() {
  let listCalls = 0
  const skills = {
    listCalls: (): number => listCalls,
    list: async () => {
      listCalls += 1
      throw new Error('the skills list must not be fetched during a snapshot install')
    },
    get: async () => undefined,
  }
  return { skills }
}

/** A snapshot shaped like a Remote Host catalog read. */
function snapshotOf(options: {
  commands?: { name: string; description: string; input?: { hint: string; attachments?: boolean } }[]
  skills?: { name: string; description: string }[]
} = {}): SurfaceCatalogSnapshot {
  return Object.freeze({
    commands: Object.freeze((options.commands ?? []).map(command => Object.freeze({ ...command }))),
    scopedCommands: Object.freeze([]),
    skills: Object.freeze((options.skills ?? []).map(skill => Object.freeze({ ...skill }))),
    issues: Object.freeze([]),
  })
}

test('an initial snapshot installs Client skill wrappers and Host claims SYNCHRONOUSLY with zero catalog I/O', () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const services = fakeServices()
  ctx.provide('skills', services.skills as never)
  const state = { agent: undefined }
  const snapshot = snapshotOf({
    commands: [{ name: 'host-alpha', description: 'Host alpha' }],
    skills: [{ name: 'glab', description: 'GitLab CLI' }, { name: 'find-skills', description: 'Find skills' }],
  })
  const runner = stubRunner(ctx, app, state)
  const { wasAdvertised } = registerTuiCommands(runner, { snapshot })
  assert.equal(runner.clientCommands.get('glab')?.description, '[skill] GitLab CLI')
  assert.equal(runner.clientCommands.get('find-skills')?.description, '[skill] Find skills')
  assert.equal(services.skills.listCalls(), 0, 'no async catalog fetch may happen during a snapshot install')
  assert.equal(wasAdvertised('glab'), true, 'a skill wrapper is advertised')
  assert.equal(wasAdvertised('host-alpha'), true, 'a Host command is advertised')
  assert.equal(wasAdvertised('exit'), true, 'a TUI built-in is advertised')
  assert.equal(wasAdvertised('missing'), false, 'an unknown name is never advertised')
  app.stop()
})

test('clearing the catalog for the sessionless empty state removes live-only rows and a new snapshot installs fresh rows', () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  ctx.provide('skills', fakeServices().skills as never)
  const runner = stubRunner(ctx, app, { agent: fakeAgent('session-a') })
  const installed = registerTuiCommands(runner, {
    snapshot: snapshotOf({
      commands: [{ name: 'host-alpha', description: 'Host alpha' }],
      skills: [{ name: 'glab', description: 'GitLab CLI' }],
    }),
  })
  assert.ok(runner.clientCommands.get('glab') !== undefined)
  assert.equal(installed.wasAdvertised('host-alpha'), true)
  installed.clearCatalogForSessionless()
  assert.equal(runner.clientCommands.get('glab'), undefined, 'the old skill wrapper is disposed')
  assert.equal(installed.wasAdvertised('glab'), false, 'the old skill name is no longer advertised')
  assert.equal(installed.wasAdvertised('host-alpha'), false, 'the retired Host command row/claim is withdrawn')
  assert.equal(installed.hostCatalogResolves('host-alpha'), false)
  assert.equal(installed.hostOriginClaimOf({ name: 'host-alpha' }), undefined)
  assert.equal(installed.wasAdvertised('exit'), true, 'Client built-ins stay available in the empty state')
  installed.installSnapshot(snapshotOf({
    commands: [{ name: 'host-beta', description: 'Host beta' }],
    skills: [{ name: 'fresh-skill', description: 'Fresh live skill' }],
  }))
  assert.ok(runner.clientCommands.get('fresh-skill') !== undefined)
  assert.equal(runner.clientCommands.get('glab'), undefined)
  assert.equal(installed.wasAdvertised('host-beta'), true)
  assert.equal(installed.wasAdvertised('host-alpha'), false)
  assert.equal(installed.wasAdvertised('glab'), false)
  app.stop()
})

test('without a snapshot no skill wrappers install and claims cover only the Client registry', () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const services = fakeServices()
  ctx.provide('skills', services.skills as never)
  const runner = stubRunner(ctx, app, { agent: undefined })
  const { wasAdvertised } = registerTuiCommands(runner)
  assert.equal(runner.clientCommands.get('glab'), undefined,
    'no skill wrapper may install without a snapshot or a live session')
  assert.equal(runner.clientCommands.get('find-skills'), undefined)
  assert.equal(wasAdvertised('exit'), true)
  assert.equal(wasAdvertised('glab'), false)
  app.stop()
})

test('a Host command or Client built-in blocks a same-name skill wrapper', () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const services = fakeServices()
  ctx.provide('skills', services.skills as never)
  const snapshot = snapshotOf({
    commands: [{ name: 'host-cmd', description: 'Host command' }],
    skills: [
      { name: 'glab', description: 'GitLab CLI' },
      { name: 'host-cmd', description: 'a skill that collides with the Host' },
      { name: 'settings', description: 'a skill that collides with a Client built-in' },
      { name: 'worktree', description: 'a skill that collides with the Worktree built-in' },
    ],
  })
  let worktreeOpened = 0
  const runner = stubRunner(ctx, app, { agent: undefined }, undefined, {
    worktreeAvailable: () => true,
    openWorktree: () => {
      worktreeOpened += 1
      return { kind: 'success' }
    },
  })
  const { wasAdvertised } = registerTuiCommands(runner, { snapshot })
  assert.equal(runner.clientCommands.get('glab')?.description, '[skill] GitLab CLI')
  assert.equal(runner.clientCommands.get('host-cmd'), undefined)
  assert.notEqual(runner.clientCommands.get('settings')?.description, '[skill] a skill that collides with a Client built-in')
  assert.equal(runner.clientCommands.get('worktree')?.description, 'Manage Main Session worktree')
  assert.equal(runner.clientCommands.get('worktree')?.description?.startsWith('[skill]'), false)
  assert.equal(wasAdvertised('host-cmd'), true, 'the Host command stays advertised')
  assert.equal(wasAdvertised('worktree'), true, 'the available Worktree built-in stays advertised')
  assert.deepEqual(runner.clientCommands.get('worktree')!.handler({ name: 'worktree', rawInput: '' } as never),
    { kind: 'success' })
  assert.equal(worktreeOpened, 1, 'the real Worktree handler reaches the runner opener')
  app.stop()
})

test('the revalidating transition keeps skill names as literal revalidating handlers and hides old Host rows', async () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const delivered: { kind: 'steer' | 'followup' | 'inject'; text: string }[] = []
  const agent = fakeAgent('session-a', delivered)
  const runner = stubRunner(ctx, app, { agent })
  const { wasAdvertised, enterTransition } = registerTuiCommands(
    runner,
    { snapshot: snapshotOf({ commands: [{ name: 'host-alpha', description: 'Host alpha' }], skills: [{ name: 'glab', description: 'GitLab CLI' }] }) },
  )
  assert.equal(wasAdvertised('host-alpha'), true)
  // The target changes (composition → live agent): the transition fires.
  enterTransition()
  const wrapper = runner.clientCommands.get('glab')
  assert.ok(wrapper !== undefined, 'the skill NAME survives the transition')
  assert.match(wrapper!.description ?? '', /\[skill: revalidating\]/, 'the wrapper is marked revalidating')
  assert.equal(wasAdvertised('host-alpha'), false, 'old Host display rows clear during the target transition')
  assert.equal(wasAdvertised('glab'), true,
    'the transition wrapper stays advertised: submitting /glab resolves through the revalidating handler')
  const result = await (wrapper!.handler as (invocation: { rawInput: string }) => Promise<{ kind: string }>)({ rawInput: '' })
  assert.equal(result.kind, 'success')
  assert.equal(delivered.length, 1, 'the literal gesture reaches the Host loader as ONE prompt')
  assert.equal(delivered[0]?.kind, 'followup', 'the default queue delivery follows the gesture-resolved mode')
  assert.equal(delivered[0]?.text, '/glab', 'the original user line is forwarded verbatim')
  app.stop()
})

test('the explicit /skill path admits and commits inside the shared prompt-admission window', async () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const delivered: { kind: 'steer' | 'followup' | 'inject'; text: string }[] = []
  const agent = fakeAgent('session-a', delivered)
  const runner = stubRunner(ctx, app, { agent })
  const inside = { value: false }
  const prepareInside: boolean[] = []
  const writeInside: boolean[] = []
  const write = runner.sessionWriter.prompt
  runner.sessionWriter.prompt = async (...args) => { writeInside.push(inside.value); return write(...args) }
  const admissionLines: string[] = []
  const prepare = runner.prepareTransportMessage
  runner.prepareTransportMessage = async (text: string, requestId: string) => {
    prepareInside.push(inside.value)
    return prepare(text, requestId)
  }
  runner.withPromptAdmission = async <T>(_agent: unknown, line: string, task: () => Promise<T> | T): Promise<T> => {
    admissionLines.push(line)
    inside.value = true
    try {
      return await task()
    } finally {
      inside.value = false
    }
  }
  registerTuiCommands(runner)
  const skillDef = runner.clientCommands.get('skill')
  assert.ok(skillDef?.handler !== undefined)
  const result = await (skillDef!.handler as (invocation: { rawInput: string }) => Promise<{ kind: string }>)({ rawInput: 'glab @image.png' })
  assert.equal(result.kind, 'success')
  // The image capability check + attachment admission (`prepareDraftMessage`)
  // and the delivery commit must both run INSIDE the per-Agent window shared
  // with `/model` selection; running the admission outside it would let a
  // concurrent model switch change the model mid-admission.
  assert.deepEqual(prepareInside, [true], 'the skill admission runs inside the prompt-admission window')
  assert.deepEqual(admissionLines, ['/glab @image.png'], 'the whole invocation line reaches the window')
  assert.deepEqual(writeInside, [true], 'the literal skill prompt commits inside the admission window')
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0]?.text, '/glab @image.png')
  app.stop()
})

test('a transition started after the skill writer entered waits for the skill to commit', async () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const delivered: { kind: 'steer' | 'followup' | 'inject'; text: string }[] = []
  const agent = fakeAgent('session-a', delivered)
  const runner = stubRunner(ctx, app, { agent })
  let transitionPending = false
  runner.sessionTransitionPending = () => transitionPending
  const barrier = new SessionOperationBarrier()
  const order: string[] = []
  const { promise: writerGate, resolve: releaseWriter } = Promise.withResolvers<void>()
  const { promise: writerEntered, resolve: markEntered } = Promise.withResolvers<void>()
  // Park AFTER the barrier counted this writer but BEFORE the skill task runs:
  // the pre-fix in-writer `sessionTransitionPending()` re-check runs at the very
  // start of the task, so it must observe the transition that starts now.
  runner.withWriter = (_scope, task) => barrier.runWriter('session-a', async () => {
    order.push('writer-entered')
    markEntered()
    await writerGate
    return task()
  })
  const prepare = runner.prepareTransportMessage
  runner.prepareTransportMessage = async (text: string, requestId: string) => {
    order.push('admission')
    return prepare(text, requestId)
  }
  const writer = runner.sessionWriter
  const originalPrompt = writer.prompt
  writer.prompt = async (sessionId, message, mode) => {
    order.push('commit')
    return originalPrompt(sessionId, message, mode)
  }
  registerTuiCommands(runner)
  const skillDef = runner.clientCommands.get('skill')
  assert.ok(skillDef?.handler !== undefined)
  const pending = (skillDef!.handler as (invocation: { rawInput: string }) => Promise<{ kind: string }>)({ rawInput: 'glab @image.png' })
  await writerEntered
  assert.deepEqual(order, ['writer-entered'], 'the parked writer has not run its admission yet')
  // A transition starts AFTER the writer entered: the barrier's writer-first
  // contract requires it to WAIT for this writer to drain — it must not cancel
  // an in-flight skill invocation. An in-writer re-check (the reviewed defect)
  // would read `true` here and abandon the skill.
  transitionPending = true
  const transition = barrier.runTransition(async () => { order.push('transition-body') })
  assert.ok(!order.includes('transition-body'), 'the later transition waits for the skill writer')
  assert.ok(!order.includes('commit'), 'the skill has not committed while parked')
  releaseWriter()
  const result = await pending
  await transition
  assert.equal(result.kind, 'success')
  assert.ok(order.indexOf('admission') < order.indexOf('commit'), 'admission finishes before the commit')
  assert.equal(order.filter(entry => entry === 'commit').length, 1, 'the literal skill prompt commits inside the writer')
  assert.equal(order.at(-1), 'transition-body', 'every skill commit happens before the later transition body')
  app.stop()
})

test('the advertised-miss dispatch decision consumes advertised misses and keeps the plain fallback', () => {
  assert.equal(shouldConsumeAdvertisedMiss(undefined, true), true,
    'an advertised command missing from the real session is consumed')
  assert.equal(shouldConsumeAdvertisedMiss(undefined, false), false,
    'an unadvertised miss keeps the existing plain-input fallback')
  assert.equal(shouldConsumeAdvertisedMiss({ result: { kind: 'success' } }, true), false,
    'a resolved command never consumes')
  assert.equal(shouldConsumeAdvertisedMiss({ result: { kind: 'error', text: 'x' } }, true), false,
    'an executed error is a command outcome, not a miss')
})

test('bare /skill returns the fixed usage error without catalog, picker or skill write; explicit args still load', async () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const delivered: { kind: 'steer' | 'followup' | 'inject'; text: string }[] = []
  const writerCalls: { kind: 'prompt'; mode?: 'queue' | 'steer'; messages?: readonly unknown[] }[] = []
  const agent = fakeAgent('session-a', delivered)
  const runner = stubRunner(ctx, app, { agent, writerCalls })
  let catalogReads = 0
  const originalListScopedSkills = runner.listScopedSkills
  runner.listScopedSkills = async (scope, signal) => {
    catalogReads += 1
    return originalListScopedSkills(scope, signal)
  }
  registerTuiCommands(runner)
  const skillDef = runner.clientCommands.get('skill')
  assert.ok(skillDef?.handler !== undefined)
  const handler = skillDef!.handler as (invocation: { rawInput: string }) => Promise<{ kind: string; text?: string }>
  for (const rawInput of ['', '   ', '\t\n']) {
    assert.deepEqual(await handler({ rawInput }), {
      kind: 'error',
      text: 'Usage: /skill <name> [args]. Type / to discover available skills.',
    })
  }
  assert.equal(catalogReads, 0, 'the bare usage branch never reads the skill catalog')
  assert.deepEqual(delivered, [], 'the bare usage branch never starts a Skill write')
  assert.deepEqual(writerCalls, [], 'no session writer was reached')
  const loaded = await handler({ rawInput: 'glab alpha beta' })
  assert.equal(loaded.kind, 'success')
  assert.equal(delivered.length, 1)
  assert.equal((delivered as { text?: string }[])[0]?.text, '/glab alpha beta', 'the explicit path forwards the normalized line and args')
  app.stop()
})

test('the skill wrapper forwards the literal /name line only (Host pre-step owns body injection)', async () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const delivered: { kind: 'steer' | 'followup' | 'inject'; text: string }[] = []
  const agent = fakeAgent('session-a', delivered)
  const runner = stubRunner(ctx, app, { agent })
  registerTuiCommands(runner, { snapshot: snapshotOf({
    skills: [{ name: 'glab', description: 'GitLab CLI' }],
  }) })
  const wrapper = runner.clientCommands.get('glab')
  assert.ok(wrapper?.handler !== undefined)
  const result = await (wrapper!.handler as (invocation: { rawInput: string }) => Promise<{ kind: string }>)({ rawInput: 'open issue 123' })
  assert.equal(result.kind, 'success')
  // The Host loader injects the body from the original literal line; the TUI
  // ships only that line through the semantic writer.
  assert.deepEqual(delivered, [{ kind: 'followup', text: '/glab open issue 123' }])
  app.stop()
})

test('the /skill command normalizes a bare name to the /name line for the host gesture', async () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const delivered: { kind: 'steer' | 'followup' | 'inject'; text: string }[] = []
  const agent = fakeAgent('session-a', delivered)
  const runner = stubRunner(ctx, app, { agent })
  registerTuiCommands(runner)
  const skillDef = runner.clientCommands.get('skill')
  assert.ok(skillDef?.handler !== undefined)
  const result = await (skillDef!.handler as (invocation: { rawInput: string }) => Promise<{ kind: string }>)({ rawInput: ' glab ' })
  assert.equal(result.kind, 'success')
  assert.deepEqual(delivered, [{ kind: 'followup', text: '/glab' }])
  app.stop()
})

test('the skill wrapper preserves leading/multiple whitespace in args', async () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const delivered: { kind: 'steer' | 'followup' | 'inject'; text: string }[] = []
  const agent = fakeAgent('session-a', delivered)
  const runner = stubRunner(ctx, app, { agent })
  registerTuiCommands(runner, { snapshot: snapshotOf({
    skills: [{ name: 'glab', description: 'GitLab CLI' }],
  }) })
  const wrapper = runner.clientCommands.get('glab')
  assert.ok(wrapper?.handler !== undefined)
  const result = await (wrapper!.handler as (invocation: { rawInput: string }) => Promise<{ kind: string }>)({ rawInput: '   open   issue 123 ' })
  assert.equal(result.kind, 'success')
  assert.deepEqual(delivered, [{ kind: 'followup', text: '/glab open   issue 123 ' }])
  app.stop()
})

test('a cancelled semantic skill write propagates cancellation instead of a command error', async () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const agent = fakeAgent('session-a')
  const writerCalls: { kind: 'prompt'; mode?: 'queue' | 'steer'; messages?: readonly unknown[] }[] = []
  const runner = stubRunner(ctx, app, { agent, writerCalls, writerOutcome: { kind: 'cancelled' } })
  registerTuiCommands(runner, { snapshot: snapshotOf({ skills: [{ name: 'glab', description: 'GitLab CLI' }] }) })
  const wrapper = runner.clientCommands.get('glab')
  assert.ok(wrapper?.handler !== undefined)
  await assert.rejects(
    () => (wrapper!.handler as (invocation: { rawInput: string }) => Promise<unknown>)({ rawInput: '' }),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  )
  assert.equal(writerCalls.length, 1)
  app.stop()
})

test('an indeterminate semantic skill write is explicit and does not auto-retry', async () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const agent = fakeAgent('session-a')
  const writerCalls: { kind: 'prompt'; mode?: 'queue' | 'steer'; messages?: readonly unknown[] }[] = []
  const runner = stubRunner(ctx, app, { agent, writerCalls, writerOutcome: { kind: 'indeterminate', error: { code: 'transport/unknown', message: 'delivery state unknown' } } })
  registerTuiCommands(runner, { snapshot: snapshotOf({ skills: [{ name: 'glab', description: 'GitLab CLI' }] }) })
  const wrapper = runner.clientCommands.get('glab')
  assert.ok(wrapper?.handler !== undefined)
  await assert.rejects(
    () => (wrapper!.handler as (invocation: { rawInput: string }) => Promise<unknown>)({ rawInput: '' }),
    (error: unknown) => isIndeterminateSkillWrite(error),
  )
  assert.equal(writerCalls.length, 1, 'no retry after an indeterminate write')
  app.stop()
})

test('an indeterminate title write suppresses outer draft restoration', async () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const agent = fakeAgent('session-a')
  const runner = stubRunner(ctx, app, { agent })
  runner.sessionWriter.rename = async () => ({
    kind: 'indeterminate' as const,
    error: { code: 'transport/unknown', message: 'title result unknown' },
  })
  const registered = registerTuiCommands(runner)
  const title = runner.clientCommands.get('title')
  assert.ok(title?.handler !== undefined)

  const result = await (title.handler as (invocation: { rawInput: string; commandId: string }) => Promise<unknown>)({ rawInput: 'new title', commandId: 'cmd-title' })
  assert.deepEqual(result, {
    kind: 'error',
    text: 'session title result is indeterminate — do not retry automatically',
  })
  assert.equal(registered.takeCommandDraftDisposition('cmd-title'), 'suppressed')
  assert.equal(registered.takeCommandDraftDisposition('cmd-title'), undefined)
  // The normalized public result carries no private draft marker.
  app.stop()
})

test('a throwing skill write releases the image pin (review finding)', async () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const agent = fakeAgent('session-a')
  // A hostile/sync-throwing delivery: the invocation must still release its
  // pin so pruning and draft capacity are never blocked forever.
  const throwing = agent as unknown as { followup: () => void }
  const runner = stubRunner(ctx, app, { agent })
  const draft = runner.imageStore.add({ bytes: new Uint8Array([1]), mediaType: 'image/png', width: 1, height: 1 })
  throwing.followup = () => {
    assert.equal(runner.imageStore.isPinned(draft.id), true, 'the actual image lease is held at dispatch')
    throw new Error('followup failed')
  }
  registerTuiCommands(runner)
  const skillDef = runner.clientCommands.get('skill')
  assert.ok(skillDef?.handler !== undefined)
  await assert.rejects(
    () => (skillDef!.handler as (invocation: { rawInput: string }) => Promise<unknown>)({ rawInput: `glab ${draft.placeholder}` }),
    /followup failed/,
  )
  assert.equal(runner.imageStore.isPinned(draft.id), false, 'the pin releases even when the write throws')
  app.stop()
})

// ── review round 5: the transition fence refuses skill invocations ─────────

test('the transition fence refuses a skill invocation mid-transition (zero writes, line restored)', async () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const delivered: { kind: 'steer' | 'followup' | 'inject'; text: string }[] = []
  const agent = fakeAgent('session-a', delivered)
  const runner = stubRunner(ctx, app, { agent }, createDiag({ filePath: undefined, stderrLevel: 'off' }), { transitionPending: true })
  const registered = registerTuiCommands(
    runner,
    { snapshot: snapshotOf({ skills: [{ name: 'glab', description: 'GitLab CLI' }] }) },
  )
  const wrapper = runner.clientCommands.get('glab')
  assert.ok(wrapper?.handler !== undefined, 'the skill wrapper must be registered')
  const result = await (wrapper!.handler as (invocation: { rawInput: string; commandId: string }) => Promise<{ kind: string; text?: string }>)({ rawInput: 'fix the pipeline', commandId: 'cmd-transition' })
  assert.equal(result.kind, 'error')
  assert.match(result.text ?? '', /transition is in progress/, 'the refusal explains the retry')
  assert.equal(delivered.length, 0, 'the skill must never write the old agent during a transition')
  assert.ok(app.getDraft().includes('/glab fix'), 'the invocation line is restored to the editor')
  assert.equal(registered.takeCommandDraftDisposition('cmd-transition'), 'restored')
  app.stop()
})

test('capability-truthful discovery copy is registered for the conditional commands', () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const runner = stubRunner(ctx, app, { agent: undefined })
  registerTuiCommands(runner)
  const descriptionOf = (name: string): string => {
    const def = runner.clientCommands.get(name)
    assert.ok(def?.description !== undefined, `/${name} must be registered with a description`)
    return def.description
  }
  // Each description stays truthful about the conditional capability it
  // advertises; the supported rename/switch/default subpaths stay discoverable
  // and the unsupported ones no longer over-promise.
  assert.equal(descriptionOf('model'),
    'Switch the model (and reasoning effort) for this session; before a session exists, change the default when supported')
  assert.equal(descriptionOf('title'),
    'Set the session title; without an argument, regenerate it from the conversation when supported (overwrites the current title)')
  assert.equal(descriptionOf('attach'),
    'Attach an image or file to the draft; generic-file delivery requires backend support (tab completes the path)')
  assert.equal(descriptionOf('transcript'),
    'Export this session as official Markdown')
  assert.equal(descriptionOf('login'),
    'Open Models to configure provider credentials or sign in to DeepSeek Account')
  assert.equal(descriptionOf('logout'),
    'Open Models to clear a stored provider credential or sign out of DeepSeek Account')
  app.stop()
})

test('the built-in command decomposition preserves the exact primary command set and shared aliases', () => {
  // TS1 moved the definitions into `src/tui/commands/**`: this lock proves the
  // decomposition neither lost nor added a command in the Client registry.
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const runner = stubRunner(ctx, app, { agent: undefined })
  registerTuiCommands(runner)
  const expected = [
    'exit', 'quit',
    'reload-client',
    'settings', 'status',
    'web',
    'acp',
    'footer', 'statusline',
    'display', 'focus',
    'sessions', 'resume',
    'skill', 'reload',
    'model',
    'new',
    'side', 'back', 'main',
    'tasks', 'subagents',
    'queue',
    'worktree',
    'schedule',
    'plugins',
    'yolo', 'preset',
    'search',
    'title', 'rename',
    'copy', 'attach', 'image', 'view-image', 'export', 'transcript', 'deliverables', 'card', 'auto-resume', 'terminals', 'term',
    'fork', 'rewind',
    'login', 'logout',
    'keybindings',
  ]
  assert.deepEqual(runner.clientCommands.list().map(definition => definition.name), [...expected].sort())
  // C5: `/status` is the real `/settings` alias, not a second handler.
  const settings = runner.clientCommands.get('settings')
  const status = runner.clientCommands.get('status')
  assert.ok(settings?.handler !== undefined && status?.handler !== undefined)
  assert.equal(status.handler, settings.handler, 'the alias and primary share ONE handler')
  assert.match(status.description ?? '', /alias of \/settings/u)
  assert.equal(LOCAL_COMMANDS.has('status'), true)
  assert.equal(SESSIONLESS_COMMANDS.has('status'), true, 'the alias executes before a session exists')
  // The alias definition has no `input` descriptor, so it claims the BARE
  // token only; an argued `/status x` is an ordinary submission and the
  // production classifier must not route it to the alias handler.
  assert.equal(runner.clientCommands.claimsLine({ name: 'status', rawInput: '' }), true)
  assert.equal(runner.clientCommands.claimsLine({ name: 'status', rawInput: 'x' }), false)
  const terminals = runner.clientCommands.get('terminals')
  const term = runner.clientCommands.get('term')
  assert.ok(terminals?.handler !== undefined && term?.handler !== undefined)
  assert.equal(term.handler, terminals.handler, '/term and /terminals share ONE handler')
  assert.match(term.description ?? '', /alias of \/terminals/u)
  assert.equal(LOCAL_COMMANDS.has('term'), true)
  assert.equal(SESSIONLESS_COMMANDS.has('term'), true, 'the alias executes before a session exists')
  app.stop()
})

test('`/reload-client` is a bare reserved sessionless Client command with fixed notices', () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const requests: ClientReloadCommandResult[] = []
  let next: ClientReloadCommandResult = { kind: 'accepted' }
  const runner = stubRunner(ctx, app, { agent: undefined }, undefined, {
    requestClientReload: () => {
      requests.push(next)
      return next
    },
  })
  registerTuiCommands(runner)

  // The LIVE Client registry owns the BARE token only (the official
  // `matchEnter` semantics): an argued line is an ordinary submission and can
  // never reach the reload handler.
  assert.equal(runner.clientCommands.claimsLine({ name: 'reload-client', rawInput: '' }), true)
  assert.equal(runner.clientCommands.claimsLine({ name: 'reload-client', rawInput: ' anything' }), false)
  // The policy sets keep the name reserved/plugin-proof and sessionless: the
  // reload must work before the first session and must never create one.
  assert.equal(LOCAL_COMMANDS.has('reload-client'), true)
  assert.equal(SESSIONLESS_COMMANDS.has('reload-client'), true)
  // The production classifier routes the bare line to the Client command
  // family (never the Host/ordinary-submission families).
  assert.deepEqual(
    classifyCommandLine({
      hostOriginClaim: undefined,
      tuiCommand: runner.clientCommands.claimsLine({ name: 'reload-client' }),
      extensionCommand: false,
      skillInvocation: false,
    }),
    { kind: 'client-command', source: 'tui' },
  )
  // The original `/reload` (catalog/settings refresh) stays a DISTINCT
  // command — the new process reload never replaced it.
  const reload = runner.clientCommands.get('reload')
  const reloadClient = runner.clientCommands.get('reload-client')
  assert.ok(reload?.handler !== undefined && reloadClient?.handler !== undefined)
  assert.notEqual(reload.handler, reloadClient.handler)

  const handler = reloadClient.handler as (invocation: { commandId: string }) => CommandResult
  // Accepted: ONE success result, no duplicate notice — the new surface is the
  // success evidence.
  assert.deepEqual(handler({ commandId: 'cmd-reload-client' }), { kind: 'success' })
  assert.equal(requests.length, 1)
  // Every refusal maps to its ONE fixed notice and still returns `error`.
  for (const [reason, text] of Object.entries(CLIENT_RELOAD_REFUSAL_NOTICES)) {
    next = { kind: 'refused', reason: reason as keyof typeof CLIENT_RELOAD_REFUSAL_NOTICES }
    assert.deepEqual(handler({ commandId: `cmd-${reason}` }), { kind: 'error', text },
      `/${reason} must report its fixed notice`)
  }
  assert.equal(requests.length, 1 + Object.keys(CLIENT_RELOAD_REFUSAL_NOTICES).length)
  app.stop()
})

test('`/reload-client` without a process capability is an explicit local refusal', () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const runner = stubRunner(ctx, app, { agent: undefined })
  registerTuiCommands(runner)
  const definition = runner.clientCommands.get('reload-client')
  assert.ok(definition?.handler !== undefined)
  const result = (definition.handler as (invocation: { commandId: string }) => CommandResult)({ commandId: 'cmd-no-process' })
  assert.deepEqual(result, {
    kind: 'error',
    text: 'Client reload is available only in the split Client.',
  }, 'the absent process capability answers the fixed unavailable refusal — no Host RPC, no model prompt, no restart')
  app.stop()
})

test('PiTui completions hide unavailable side and auto-resume without changing command ownership', () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const autoResume = autoResumePort('unavailable')
  const runner = stubRunner(ctx, app, { agent: undefined }, undefined, {
    sidechatAvailable: () => false,
    sessionAutoResume: autoResume.port,
    worktreeAvailable: () => false,
    openWorktree: () => ({ kind: 'success' }),
  })
  registerTuiCommands(runner)
  const names = app.commandCompletionsForTest().map(command => command.name)
  assert.equal(runner.clientCommands.get('side') !== undefined, true)
  assert.equal(runner.clientCommands.claimsLine({ name: 'side', rawInput: '' }), true)
  assert.equal(runner.clientCommands.get('auto-resume') !== undefined, true)
  assert.equal(runner.clientCommands.claimsLine({ name: 'auto-resume', rawInput: '' }), true)
  assert.equal(runner.clientCommands.get('worktree') !== undefined, true)
  assert.equal(runner.clientCommands.claimsLine({ name: 'worktree', rawInput: '' }), true)
  assert.equal(names.includes('side'), false)
  assert.equal(names.includes('auto-resume'), false)
  assert.equal(names.includes('worktree'), false)
  for (const name of ['back', 'main', 'terminals', 'term']) {
    assert.equal(names.includes(name), true, `/${name} stays visible`)
  }
  app.stop()
})

test('PiTui completions keep available optional commands', () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const available = stubRunner(ctx, app, { agent: undefined }, undefined, {
    sidechatAvailable: () => true,
    sessionAutoResume: autoResumePort('available').port,
    worktreeAvailable: () => true,
    openWorktree: () => ({ kind: 'success' }),
  })
  registerTuiCommands(available)
  const availableNames = app.commandCompletionsForTest().map(command => command.name)
  assert.equal(availableNames.includes('side'), true)
  assert.equal(availableNames.includes('auto-resume'), true)
  assert.equal(availableNames.includes('worktree'), true)
  app.stop()
})

test('PiTui completions keep a same-name genuine Host command', () => {
  const hostApp = new TuiApp(new VirtualTerminal(80, 24), { onSubmit: () => {}, onExit: () => {} })
  hostApp.start()
  startedApps.add(hostApp)
  const hostRunner = stubRunner(new Context(), hostApp, { agent: undefined }, undefined, {
    sidechatAvailable: () => false,
    sessionAutoResume: autoResumePort('unavailable').port,
    worktreeAvailable: () => false,
  })
  registerTuiCommands(hostRunner, {
    snapshot: snapshotOf({
      commands: [
        { name: 'side', description: 'Host side command' },
        { name: 'worktree', description: 'Host worktree command' },
      ],
      skills: [{ name: 'worktree', description: 'a skill that collides with the Host Worktree command' }],
    }),
  })
  const side = hostApp.commandCompletionsForTest().find(command => command.name === 'side')
  assert.ok(side, 'the genuine Host /side row must survive the optional-command filter')
  assert.equal(side.description, 'Host side command')
  const worktree = hostApp.commandCompletionsForTest().find(command => command.name === 'worktree')
  assert.ok(worktree, 'the genuine Host /worktree row must survive the optional-command filter')
  assert.equal(worktree.description, 'Host worktree command')
  assert.equal(hostRunner.clientCommands.get('worktree')?.description?.startsWith('[skill]'), false)
  hostApp.stop()
})

test('auto-resume completion refreshes on availability flips and stops after catalog disposal', () => {
  const autoResume = autoResumePort('unavailable')
  const { app, surface } = composeCompletionSurface({ autoResume })
  let setCalls = 0
  const originalSet = app.setCommandCompletions
  app.setCommandCompletions = function patchedSet(this: TuiApp, ...args: Parameters<TuiApp['setCommandCompletions']>) {
    setCalls += 1
    return originalSet.apply(this, args)
  }
  try {
    surface.register({ snapshot: snapshotOf() })
    const names = (): readonly string[] => app.commandCompletionsForTest().map(command => command.name)
    assert.equal(names().includes('auto-resume'), false)
    assert.equal(autoResume.listenerCount(), 1)

    const baseline = setCalls
    autoResume.publish('available')
    assert.equal(names().includes('auto-resume'), true)
    assert.equal(setCalls, baseline + 1, 'unavailable -> available refreshes completions once')
    autoResume.publish('available')
    assert.equal(setCalls, baseline + 1, 'an unchanged availability snapshot does not refresh')

    autoResume.publish('unavailable')
    assert.equal(names().includes('auto-resume'), false)
    assert.equal(setCalls, baseline + 2)

    surface.disposeCatalog()
    assert.equal(autoResume.listenerCount(), 0)
    const disposedCalls = setCalls
    autoResume.publish('available')
    assert.equal(setCalls, disposedCalls, 'a disposed catalog no longer reacts to availability')
    assert.equal(names().includes('auto-resume'), false)
  } finally {
    app.setCommandCompletions = originalSet
  }
})
