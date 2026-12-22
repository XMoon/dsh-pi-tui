import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { parseCommand, type CommandDefinition, type CommandResult } from '@deepseek-ai/dsh-commands'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import {
  createSubmissionController,
  type SubmissionControllerDeps,
  type SubmissionAgentLike,
} from '../../src/app/submission/controller.ts'
import type { SubmissionComposerPort } from '../../src/app/submission/composer-port.ts'
import {
  createClientCommandRegistry,
  type ClientCommandRegistry,
} from '../../src/app/command/client-command-registry.ts'
import { createSessionOwnershipCore } from '../../src/app/session/ownership-core.ts'
import { createSessionScopeAuthority } from '../../src/app/session/scope.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { DraftFileStore } from '../../src/client/media/attachment/file-draft.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import type { RegisterTuiCommand } from '../../src/commands.ts'
import { createSideCommands, LOCKED_SIDE_SCOPE_MESSAGE } from '../../src/tui/commands/side.ts'
import { registerActionCardsCommand } from '../../src/tui/commands/action-cards.ts'
import { registerScheduleCommand } from '../../src/tui/commands/schedule.ts'
import { mapSideCommandResult, SIDE_PLUGIN_INSTALL_MESSAGE } from '../../src/app/surface/side-surface-runtime.ts'
import { mountTspRenderer } from '../../src/tui/tsp/session.ts'
import { ScriptedTern, openSession } from '../support/tern-tsp-live-mount-fixture.ts'
import { waitUntil } from '../support/tsp-runner-harness.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeStartedApps() })

type AgentLike = SubmissionAgentLike

interface Notice {
  readonly text: string
  readonly kind: 'info' | 'error'
}

function deferred<T>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

class MinimalComposer implements SubmissionComposerPort {
  text = ''
  readonly notices: Notice[] = []
  getDraft(): string { return this.text }
  getAllLiveDrafts(): readonly string[] { return this.text === '' ? [] : [this.text] }
  setDraft(text: string): void { this.text = text }
  setEditorText(text: string): void { this.text = text }
  insertIntoEditor(text: string): void { this.text += text }
  notify(text: string, kind: 'info' | 'error' = 'info'): void { this.notices.push({ text, kind }) }
  setSubmitPending(): void {}
}

function mountTuiApp(options: { readonly notifyDurationMs?: number } = {}): TuiApp {
  const app = new TuiApp(new VirtualTerminal(100, 24), { onSubmit: () => {}, onExit: () => {} }, {
    ...(options.notifyDurationMs === undefined ? {} : { notifyDurationMs: options.notifyDurationMs }),
  })
  app.start()
  startedApps.add(app)
  return app
}

function createHarness(composer: SubmissionComposerPort) {
  const notices: Notice[] = []
  const originalNotify = composer.notify
  composer.notify = function patchedNotify(this: SubmissionComposerPort, text: string, kind: 'info' | 'error' = 'info') {
    notices.push({ text, kind })
    return originalNotify.call(this, text, kind)
  }

  const registry: ClientCommandRegistry = createClientCommandRegistry(parseCommand)
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  const agentA: AgentLike = { status: 'idle', session: { id: 'main-1' }, options: {} }
  const agentB: AgentLike = { status: 'idle', session: { id: 'main-2' }, options: {} }
  let liveAgent: AgentLike = agentA
  const core = createSessionOwnershipCore({ isSurfaceDisposed: () => false, resetForGeneration: () => {} })
  core.setCurrentOwner(agentA as never, agentA.session.id)
  const scopeAuthority = createSessionScopeAuthority({
    current: () => ({
      sessionId: core.currentSessionId(),
      generation: core.generation(),
      subject: core.subject() as never,
    }),
    isSubjectCurrent: subject => core.isSubjectCurrent(subject as never),
  })
  const settled = new Set<Promise<unknown>>()
  const command = {
    wasAdvertisedClaim: () => false,
    hostClaimOf: () => undefined,
    hostOriginClaimOf: () => undefined,
    hostCatalogResolves: () => false,
    clientClaimsLine: (parsed: { name: string; rawInput?: string } | undefined) => registry.claimsLine(parsed),
    isSkillWrapperName: () => false,
    isSkillInvocation: () => false,
    withCommandDelivery: <T,>(_delivery: unknown, run: () => T): T => run(),
    takeCommandDraftDisposition: () => undefined,
    clientCommands: registry,
  }
  const deepInert: unknown = new Proxy(function inert(): void {}, {
    get: (_target, key) => (key === 'then' ? undefined : deepInert),
    apply: () => undefined,
  })
  const deps: Record<string, unknown> = {
    app: () => composer,
    diag,
    signal: new AbortController().signal,
    isCleanedUp: () => false,
    logError: () => {},
    liveAgent: () => liveAgent,
    ownership: {
      generation: () => core.generation(),
      captureSubject: () => core.captureSubject(),
      transitionPending: () => false,
      awaitTransitionSettled: async () => {},
      beginNavigationIntent: () => () => {},
      soleNavigationIntentPending: () => false,
    },
    scope: {
      captureLive: () => scopeAuthority.captureLive(),
      isCurrent: (scope: never) => scopeAuthority.isCurrent(scope),
      requireLive: () => {
        const scope = scopeAuthority.captureLive()
        if (scope === undefined) throw new Error('no live scope')
        return scope
      },
    },
    session: {
      ensureSession: async () => {},
      trackSettlementWork: (work: Promise<unknown>) => { settled.add(work) },
    },
    submissionRuntime: {
      withWriter: async (_scope: unknown, task: () => Promise<unknown>) => task(),
      submitPrompt: async () => {},
      deferQueueRecall: () => {},
      settleQueueRecalls: () => {},
      hasUnsettledClientWrite: () => false,
    },
    command,
    backend: {
      hostFile: deepInert,
      pendingInputReader: { snapshot: () => undefined },
      sessionWriter: deepInert,
      hostCommand: deepInert,
    },
    drafts: { images: new DraftImageStore(), files: new DraftFileStore() },
    direct: { withPromptAdmission: async (_agent: unknown, _hasImages: boolean, task: () => Promise<unknown>) => task() },
    requestExit: () => {},
    isPlanActive: () => false,
    viewer: { isViewing: () => false },
    artifacts: { start: () => {} },
    extensions: {
      findContribution: () => undefined,
      handlerFor: () => undefined,
      commandIdFor: () => undefined,
      recordHealthRef: () => undefined,
      recordError: () => {},
      clearError: () => {},
    },
    status: { sessionCwd: () => '/ws' },
    surface: { refreshPendingInput: () => {} },
    submissionPresentation: { snapshot: () => undefined },
    supportsLocalShellCards: true,
    supportsTuiBuiltinUi: true,
    retainsStaleDraftRestore: true,
    ownerWasReplaced: (subject: unknown) => core.subjectAuthority.ownerReplaced(subject as never),
    captureMatches: (subject: unknown) => core.isSubjectCurrent(subject as never),
    model: { selected: { get current() { return undefined } } },
    image: { attachments: () => undefined, llm: () => undefined },
    tuiSettings: undefined,
  }
  const controller = createSubmissionController(new Proxy(deps, {
    get: (target, key) => (key in target ? target[key as string] : deepInert),
  }) as unknown as SubmissionControllerDeps<AgentLike>)
  return {
    controller,
    registry,
    notices,
    composer,
    settled,
    restore: () => { composer.notify = originalNotify },
    switchOwner: () => {
      core.bumpGeneration()
      core.setCurrentOwner(agentB as never, agentB.session.id)
      liveAgent = agentB
    },
  }
}

function registerTuiCommand(registry: ClientCommandRegistry): RegisterTuiCommand {
  return (spec) => {
    registry.register({
      name: spec.name,
      description: spec.description,
      ...(spec.input === undefined ? {} : { input: spec.input }),
      handler: spec.handler as CommandDefinition['handler'],
    } as CommandDefinition)
  }
}

async function settleWorks(harness: ReturnType<typeof createHarness>): Promise<void> {
  await Promise.all([...harness.settled])
  await new Promise<void>(resolve => { setImmediate(resolve) })
}

test('a new card-less Client command error reaches TuiApp notify once without a name allowlist', async () => {
  const app = mountTuiApp()
  const harness = createHarness(app)
  harness.registry.register({
    name: 'probe-fail',
    description: 'Probe failure',
    handler: () => ({ kind: 'error', text: 'probe failed' }),
  })
  harness.controller.submit('/probe-fail')
  await waitUntil('the command error notice', () => harness.notices.length === 1)
  assert.deepEqual(harness.notices, [{ text: 'probe failed', kind: 'error' }])
  harness.restore()
})

test('a self-notified exact error is delivered once and a later command still fails loud', async () => {
  const app = mountTuiApp()
  const harness = createHarness(app)
  harness.registry.register({
    name: 'self-notify',
    description: 'Self-notify failure',
    handler: () => {
      const result: CommandResult = { kind: 'error', text: 'already reported' }
      harness.composer.notify(result.text, 'error')
      return result
    },
  })
  harness.controller.submit('/self-notify')
  await waitUntil('the self-notified error', () => harness.notices.length === 1)
  await settleWorks(harness)
  assert.deepEqual(harness.notices, [{ text: 'already reported', kind: 'error' }])
  harness.controller.submit('/self-notify')
  await waitUntil('the second command error', () => harness.notices.length === 2)
  assert.equal(harness.notices.filter(notice => notice.text === 'already reported').length, 2)
  harness.restore()
})

test('background concurrent errors with the same text do not mask a card-less command error', async () => {
  const app = mountTuiApp()
  const harness = createHarness(app)
  const entered = deferred<void>()
  const release = deferred<CommandResult>()
  harness.registry.register({
    name: 'async-fail',
    description: 'Async failure',
    handler: async () => {
      entered.resolve()
      return await release.promise
    },
  })
  harness.controller.submit('/async-fail')
  await entered.promise
  harness.composer.notify('shared failure', 'error')
  release.resolve({ kind: 'error', text: 'shared failure' })
  await waitUntil('both error notices', () => harness.notices.length === 2)
  assert.deepEqual(harness.notices, [
    { text: 'shared failure', kind: 'error' },
    { text: 'shared failure', kind: 'error' },
  ])
  harness.restore()
})

test('a self-notified command stays deduplicated after overwrite, flood and auto-clear', async () => {
  const app = mountTuiApp({ notifyDurationMs: 1 })
  const harness = createHarness(app)
  const entered = deferred<void>()
  const release = deferred<CommandResult>()
  harness.registry.register({
    name: 'self-flood',
    description: 'Self-notify and flood',
    handler: async () => {
      const result: CommandResult = { kind: 'error', text: 'original refusal' }
      harness.composer.notify(result.text, 'error')
      for (let index = 0; index < 20; index += 1) {
        harness.composer.notify(`flood notice ${index}`, 'error')
      }
      entered.resolve()
      return await release.promise
    },
  })
  harness.controller.submit('/self-flood')
  await entered.promise
  await waitUntil('the transient notice auto-clear', () => app.notifyTextForTest() === '')
  release.resolve({ kind: 'error', text: 'original refusal' })
  await settleWorks(harness)
  assert.equal(harness.notices.filter(notice => notice.text === 'original refusal').length, 1)
  assert.equal(harness.notices.length, 21)
  harness.restore()
})

test('a warning and a later distinct returned error in one execution are both delivered', async () => {
  const app = mountTuiApp()
  const harness = createHarness(app)
  harness.registry.register({
    name: 'warning-then-error',
    description: 'Emits a warning then returns a different error',
    handler: async () => {
      harness.composer.notify('attach warning', 'error')
      await Promise.resolve().then(() => {
        harness.composer.notify('descendant warning', 'error')
      })
      return { kind: 'error', text: 'first prompt failed' }
    },
  })
  harness.controller.submit('/warning-then-error')
  await waitUntil('all distinct errors', () => harness.notices.length === 3)
  await settleWorks(harness)
  assert.deepEqual(harness.notices, [
    { text: 'attach warning', kind: 'error' },
    { text: 'descendant warning', kind: 'error' },
    { text: 'first prompt failed', kind: 'error' },
  ])
  harness.restore()
})

test('an earlier identical notice outside the execution window does not deduplicate a command error', async () => {
  const app = mountTuiApp()
  const harness = createHarness(app)
  harness.registry.register({
    name: 'probe-fail',
    description: 'Probe failure',
    handler: () => ({ kind: 'error', text: 'same failure' }),
  })
  harness.composer.notify('same failure', 'error')
  harness.controller.submit('/probe-fail')
  await waitUntil('two identical notices', () => harness.notices.length === 2)
  assert.deepEqual(harness.notices, [
    { text: 'same failure', kind: 'error' },
    { text: 'same failure', kind: 'error' },
  ])
  harness.restore()
})

test('a stale session scope suppresses a late card-less command error', async () => {
  const app = mountTuiApp()
  const harness = createHarness(app)
  const entered = deferred<void>()
  const release = deferred<CommandResult>()
  harness.registry.register({
    name: 'scope-fail',
    description: 'Scope failure',
    handler: async () => {
      entered.resolve()
      return await release.promise
    },
  })
  harness.controller.submit('/scope-fail')
  await entered.promise
  harness.switchOwner()
  release.resolve({ kind: 'error', text: 'stale failure' })
  await settleWorks(harness)
  assert.deepEqual(harness.notices, [])
  harness.restore()
})

test('a minimal composer still receives the returned error without extra interface members', async () => {
  const composer = new MinimalComposer()
  const harness = createHarness(composer)
  harness.registry.register({
    name: 'probe-fail',
    description: 'Probe failure',
    handler: () => ({ kind: 'error', text: 'minimal failure' }),
  })
  harness.controller.submit('/probe-fail')
  await waitUntil('the minimal composer notice', () => composer.notices.length === 1)
  assert.deepEqual(composer.notices, [{ text: 'minimal failure', kind: 'error' }])
  harness.restore()
})

test('real side and action-card command errors reach the TuiApp notice sink', async () => {
  const app = mountTuiApp()
  const harness = createHarness(app)
  const register = registerTuiCommand(harness.registry)
  createSideCommands({
    runner: {
      app,
      activeSide: () => undefined,
      sidechatControl: {
        openNewSide: async () => ({ kind: 'error', text: SIDE_PLUGIN_INSTALL_MESSAGE }),
        openNewSideWithPrompt: async () => ({ kind: 'error', text: SIDE_PLUGIN_INSTALL_MESSAGE }),
        exitSideToMain: () => ({ kind: 'success' }),
        quoteSideToMain: async () => ({ kind: 'error', text: '/side quote can only be used inside a side conversation.' }),
        toggleSide: async () => ({ kind: 'error', text: SIDE_PLUGIN_INSTALL_MESSAGE }),
        openSideList: () => ({ kind: 'error', text: SIDE_PLUGIN_INSTALL_MESSAGE }),
      },
    },
    registerTuiCommand: register,
  }).registerSide()
  registerActionCardsCommand({
    app,
    openPluginsWorkspace: () => ({ kind: 'success' }),
    registerTuiCommand: register,
  })
  harness.controller.submit('/side')
  await waitUntil('the side plugin message', () => harness.notices.length === 1)
  assert.deepEqual(harness.notices[0], { text: SIDE_PLUGIN_INSTALL_MESSAGE, kind: 'error' })
  harness.controller.submit('/card bad')
  await waitUntil('the card usage message', () => harness.notices.length === 2)
  assert.equal(harness.notices[1]?.kind, 'error')
  assert.match(harness.notices[1]?.text ?? '', /Unknown \/card subcommand "bad"/u)
  harness.restore()
})

test('locked companion /side failure is notified once through the command and settlement boundary', async () => {
  const app = mountTuiApp()
  const harness = createHarness(app)
  const register = registerTuiCommand(harness.registry)
  createSideCommands({
    runner: {
      app,
      activeSide: () => undefined,
      sidechatControl: {
        openNewSide: async () => ({ kind: 'success' }),
        openNewSideWithPrompt: async () => ({ kind: 'success' }),
        exitSideToMain: () => ({ kind: 'success' }),
        quoteSideToMain: async () => ({ kind: 'success' }),
        toggleSide: async () => ({ kind: 'success' }),
        openSideList: () => ({ kind: 'success' }),
      },
    },
    registerTuiCommand: register,
    lockedCompanion: true,
    notifyOutcome: (text, kind) => { harness.composer.notify(text, kind) },
  }).registerSide()
  harness.controller.submit('/side hello')
  await waitUntil('the locked companion refusal', () => harness.notices.length === 1)
  await settleWorks(harness)
  assert.deepEqual(harness.notices, [{ text: LOCKED_SIDE_SCOPE_MESSAGE, kind: 'error' }])
  harness.restore()
})

test('/schedule with arguments reaches its rejection through the real command registry route', async () => {
  const app = mountTuiApp()
  const harness = createHarness(app)
  registerScheduleCommand({
    openScheduleWorkspace: () => ({ kind: 'success' }),
    registerTuiCommand: registerTuiCommand(harness.registry),
  })
  harness.controller.submit('/schedule build')
  await waitUntil('the schedule argument rejection', () => harness.notices.length === 1)
  assert.deepEqual(harness.notices, [{ text: '/schedule does not take arguments.', kind: 'error' }])
  harness.restore()
})

test('side info results notify once only when the composition supplies the normal-mode notifier', () => {
  const info = { kind: 'info' as const, text: 'The main conversation is archived or unavailable — the side reply was copied to the clipboard.' }
  const normalNotices: string[] = []
  assert.deepEqual(mapSideCommandResult(info, text => { normalNotices.push(text) }), {
    kind: 'success',
    text: info.text,
  })
  assert.deepEqual(normalNotices, [info.text])

  assert.deepEqual(mapSideCommandResult(info), { kind: 'success', text: info.text })
  assert.deepEqual(mapSideCommandResult({ kind: 'error' }), {
    kind: 'error',
    text: 'Side conversation failed.',
  })
})

test('the TSP composer port provides the same fail-loud and execution-scoped dedup contract', async () => {
  const tern = new ScriptedTern()
  const session = await openSession(tern)
  const renderer = mountTspRenderer(session, {
    copyVisual: async () => false,
    requestExit: () => {},
    onFatal: error => { throw error },
  })
  try {
    const harness = createHarness(renderer.composer)
    harness.registry.register({
      name: 'tsp-probe-fail',
      description: 'TSP probe failure',
      handler: () => ({ kind: 'error', text: 'tsp failure' }),
    })
    harness.registry.register({
      name: 'tsp-self-notify',
      description: 'TSP self-notify failure',
      handler: () => {
        const result: CommandResult = { kind: 'error', text: 'tsp reported' }
        renderer.composer.notify(result.text, 'error')
        for (let index = 0; index < 20; index += 1) {
          renderer.composer.notify(`tsp flood notice ${index}`, 'error')
        }
        return result
      },
    })
    const entered = deferred<void>()
    const release = deferred<CommandResult>()
    harness.registry.register({
      name: 'tsp-async-fail',
      description: 'TSP async failure',
      handler: async () => {
        entered.resolve()
        return await release.promise
      },
    })
    harness.controller.submit('/tsp-probe-fail')
    await waitUntil('the TSP probe failure', () => harness.notices.length === 1)
    harness.controller.submit('/tsp-self-notify')
    await waitUntil('the TSP self-notify and floods', () => harness.notices.length === 22)
    await settleWorks(harness)
    assert.equal(harness.notices.filter(notice => notice.text === 'tsp reported').length, 1)
    assert.equal(harness.notices[0]?.text, 'tsp failure')

    harness.controller.submit('/tsp-async-fail')
    await entered.promise
    renderer.composer.notify('shared TSP failure', 'error')
    release.resolve({ kind: 'error', text: 'shared TSP failure' })
    await waitUntil('both shared TSP notices', () => harness.notices.length === 24)
    assert.deepEqual(harness.notices.slice(-2), [
      { text: 'shared TSP failure', kind: 'error' },
      { text: 'shared TSP failure', kind: 'error' },
    ])
    harness.restore()
  } finally {
    await renderer.dispose()
    await session.close()
  }
})
