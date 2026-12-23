import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vitest'
import { createStatusRuntime, type StatusRuntimeDeps } from '../../src/app/surface/status-runtime.ts'
import { createSideCommands } from '../../src/tui/commands/side.ts'
import { createModelCommands, type ModelCommandDeps } from '../../src/tui/commands/models.ts'
import type { ModelDirectoryDto, ModelSelectionDto } from '../../src/runtime/catalog-port.ts'
import type { OperationResult } from '../../src/runtime/write-outcome.ts'
import type { ModelPickerDirectory, ModelPickerRequest, ModelPresentation } from '../../src/app/command/model-presentation.ts'
import type { TuiCommandRunner } from '../../src/commands.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { emptyStatusSnapshot, type StatusPatch, type StatusSnapshot } from '../../src/domain/status/types.ts'
import { StatusStore } from '../../src/domain/status/store.ts'
import { StatsFolder } from '../../src/domain/status/stats.ts'
import type { SessionStatusProjection } from '../../src/runtime/session-reader-port.ts'
import { renderViewerSubjectBar } from '../../src/tui/presentation/viewer-subject-bar.ts'
import type { DisplaySubjectPresentation } from '../../src/tui-app.ts'
import { createExitIntentFacts, createRemoteSideExitFacts, type ExitIntentSideSnapshot } from '../../src/app/bootstrap/exit-facts.ts'
import { bindSideExitRetirement, createExitIntentCoordinator } from '../../src/app/bootstrap/exit-intent.ts'
import { createSplitClientInteractionDelivery } from '../../src/app/remote-process/client-interaction-delivery.ts'

function sideStats(): StatsFolder {
  const stats = new StatsFolder()
  stats.hydrate([
    { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } },
    { type: 'step/end', seq: 1, time: 1, data: { turn: 1, step: 0 } },
  ] as never)
  return stats
}

test('StatusRuntime derives Side view/composition/access/workspace/usage independently from its own session facts', () => {
  const store = new StatusStore(emptyStatusSnapshot())
  const patches: Array<{ patch: StatusPatch; presentation: DisplaySubjectPresentation | undefined }> = []
  const policyReads: string[] = []
  const sessionStatuses = new Map<string, SessionStatusProjection>([
    ['main-1', {
      sessionId: 'main-1',
      title: 'Main title',
      cwd: '/main',
      model: { provider: 'main-provider', model: 'main-model' },
      permission: 'read-only',
      context: { contextWindow: 200_000 },
    }],
    ['side-1', {
      sessionId: 'side-1',
      title: 'Side title',
      cwd: '/side/project',
      model: { provider: 'side-provider', model: 'side-model', reasoningEffort: 'high' },
      permission: 'workspace-write',
      context: { contextWindow: 100_000 },
      todos: [{ content: 'side todo', status: 'in_progress' }],
      usage: { uncachedInputTokens: 120, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 0 } as never,
    }],
  ])
  let sideRead: {
    id: string
    parentSessionId: string
    activity: 'idle' | 'running'
    compactionPhase: 'idle' | 'summarizing' | 'applying'
    mainActivity: 'idle' | 'running' | 'waiting'
    mainRunningElapsedMs?: number
    queuedCount: number
    cwd: string
    folder: never
    window: never
    stats: StatsFolder
  } | undefined = {
    id: 'side-1',
    parentSessionId: 'main-1',
    activity: 'running' as const,
    compactionPhase: 'applying' as const,
    mainActivity: 'waiting' as const,
    mainRunningElapsedMs: 34_000,
    queuedCount: 2,
    cwd: '/side/project',
    folder: {} as never,
    window: {} as never,
    stats: sideStats(),
  }
  const runtime = createStatusRuntime({
    surface: {
      app: {} as never,
      status: { snapshot: () => store.snapshot() },
      display: {
        setWelcomeCard: () => {},
        setWelcomeIdle: () => {},
        setWelcomeWorkspace: () => {},
      },
      commitStatus: (patch: StatusPatch, _legacy: unknown, presentation: DisplaySubjectPresentation | undefined) => {
        patches.push({ patch, presentation })
        store.update(patch)
      },
    } as never,
    updateTerminalTitle: () => {},
    isCleanedUp: () => false,
    liveAgent: () => undefined,
    generation: () => 1,
    currentSessionId: () => 'main-1',
    measureContext: () => undefined,
    sessionStatus: (sessionId: string) => sessionStatuses.get(sessionId),
    model: {
      selection: () => undefined,
      currentOf: () => undefined,
      defaultSelection: () => undefined,
      marker: () => undefined,
      preset: () => undefined,
    },
    host: () => ({
      permissionPresets: undefined,
      sandboxPolicy: undefined,
      approval: undefined,
      planMode: undefined,
      sessionProjections: undefined,
    }),
    remote: { plan: () => undefined },
    presentation: { mainStats: () => sideStats() },
    viewer: { read: () => undefined },
    side: { read: () => sideRead },
    policyObservation: {
      readSnapshot: (sessionId: string) => { policyReads.push(sessionId); return { kind: 'unavailable' } },
      subscribe: () => () => {},
    },
    diag: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, dispose: () => {} },
    clientCwd: '/client',
  } as unknown as StatusRuntimeDeps)

  runtime.refresh()
  const snapshot = store.snapshot()
  assert.deepEqual(snapshot.view.subject, {
    kind: 'side',
    id: 'side-1',
    parentSessionId: 'main-1',
    title: 'Side title',
    activity: 'running',
    mainActivity: 'waiting',
    mainRunningElapsedMs: 34_000,
    queuedCount: 2,
    applyingCompaction: true,
  })
  assert.equal(snapshot.composition.model?.provider, 'side-provider')
  assert.equal(snapshot.composition.model?.reasoningEffort, 'high')
  assert.equal(snapshot.access.permissionPreset?.id, 'workspace-write')
  assert.equal(snapshot.workspace.cwd, '/side/project')
  const last = patches.at(-1)
  assert.equal(last?.presentation?.sessionId, 'side-1')
  assert.equal(last?.presentation?.title, 'Side title')
  assert.equal(last?.presentation?.todos.length, 1)
  assert.equal(policyReads.at(-1), 'side-1', 'the policy observation is keyed to the Side session id')
  const bar = renderViewerSubjectBar({ snapshot, width: 100 })
  assert.ok(bar.includes('Side'))
  assert.ok(bar.includes('Side title'))
  assert.ok(bar.includes('Main: ‣ Waiting'))

  // Leave the Side: the next refresh returns to Main even if the Side status
  // still exists in the Host cache.
  sideRead = undefined
  runtime.refresh()
  assert.equal(store.snapshot().view.subject.kind, 'main')
  assert.equal(store.snapshot().composition.model?.provider, 'main-provider')
})

test('/model in a Side uses the side writer/target, hides Team, and never touches Main pending/welcome state', async () => {
  const directory: ModelDirectoryDto = {
    default: { provider: 'main-provider', model: 'main-model' },
    routableProviders: ['side-provider'],
    groups: [{
      id: 'side-provider',
      name: 'Side Provider',
      models: [{ id: 'side-model', name: 'Side Model' }, { id: 'other-model', name: 'Other Model' }],
    }],
    failures: [],
  }
  const notices: Array<{ text: string; kind?: string }> = []
  const sideWriterCalls: Array<{ side: unknown; sessionId?: string }> = []
  const mainSelectCalls: unknown[] = []
  const pendingCalls: unknown[] = []
  let welcomeUpdates = 0
  let sideSelection: { provider: string; model: string; reasoningEffort?: string } = {
    provider: 'side-provider',
    model: 'side-model',
    reasoningEffort: 'high',
  }
  const sideRef = { sideSessionId: 'side-1', parentSessionId: 'main-1', viewerGeneration: 4 }
  let picker: ModelPickerDirectory | undefined
  let captured: ModelPickerRequest | undefined
  const runner = {
    signal: new AbortController().signal,
    currentSessionId: 'main-1',
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    catalog: {
      models: {
        available: () => true,
        loadDirectory: async () => directory,
        defaultSelection: () => ({ provider: 'main-provider', model: 'main-model' }),
        sessionSelection: (id: string) => id === 'side-1' ? sideSelection : { provider: 'main-provider', model: 'main-model' },
        childSessionSelection: () => undefined,
        selectSessionModel: async (...args: unknown[]) => {
          mainSelectCalls.push(args)
          const sessionId = args[0] as string
          const next = args[1] as { provider: string; model: string; reasoningEffort?: string }
          if (sessionId === 'side-1') {
            sideSelection = next
            return { ownership: 'current', outcome: { kind: 'committed' as const, value: { provider: next.provider, model: next.model, reasoningEffort: next.reasoningEffort } } }
          }
          return { ownership: 'current', outcome: { kind: 'committed' as const, value: { provider: 'main-provider', model: 'main-model' } } }
        },
      },
      presets: { available: () => false },
      skills: { available: () => false },
    },
    captureSessionScope: () => ({ sessionId: 'main-1' }) as never,
    captureLiveSessionScope: () => ({ sessionId: 'main-1' }) as never,
    isSessionScopeCurrent: () => true,
    withWriter: async (...args: unknown[]) => {
      mainSelectCalls.push(args)
      return await (args[1] as () => unknown)()
    },
    withSideWriter: async (side: unknown, task: () => unknown) => {
      sideWriterCalls.push({ side })
      return await task()
    },
    activeSide: () => sideRef,
    viewedSubagent: () => undefined,
    teamMode: {
      read: () => { throw new Error('Team must not be read for a Side') },
      subscribe: () => () => {},
      setEnabled: async () => ({ kind: 'refused', reason: 'must not run' }),
    },
    workspaceArchive: { archiveState: () => 'current' as const },
    refreshStatus: () => {},
    updateWelcomeCard: () => { welcomeUpdates += 1 },
    setModelSelectionPending: (...args: unknown[]) => { pendingCalls.push(args) },
    sessionTransitionPending: () => false,
    backendKind: 'remote' as const,
    config: {},
  }
  const presentation: ModelPresentation = {
    notify: (text, kind) => { notices.push({ text, kind }) },
    open: request => {
      captured = request
      return {
        setLoading: () => {},
        setDirectory: value => { picker = value },
        setLoadError: () => {},
        isDisposed: () => false,
        close: () => {},
      }
    },
  }
  const commands = createModelCommands({
    runner,
    app: {} as never,
    modelPresentation: presentation,
    registerOne: () => {},
    recordCommandDraftDisposition: () => {},
    notifyOutcome: (text: string, kind?: 'info' | 'error') => { notices.push({ text, kind }) },
  } as unknown as ModelCommandDeps)
  const opened = await commands.openModel('models')
  assert.deepEqual(opened, { kind: 'success' })
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(captured !== undefined)
  assert.equal(captured?.team, undefined, 'Side model picker has no Main Team control')
  assert.deepEqual(picker?.current, sideSelection)
  assert.deepEqual(picker?.current, sideSelection)
  const applied = await captured!.apply({ provider: 'side-provider', model: 'other-model', reasoningEffort: 'low' })
  assert.equal(applied, 'committed')
  assert.deepEqual(sideWriterCalls, [{ side: sideRef }])
  assert.equal(mainSelectCalls.length, 1)
  assert.deepEqual(mainSelectCalls[0], ['side-1', { provider: 'side-provider', model: 'other-model', reasoningEffort: 'low' }, runner.signal])
  assert.deepEqual(pendingCalls, [], 'Main pending model marker is never mutated')
  assert.equal(welcomeUpdates, 0, 'Main welcome card is never updated')
  assert.deepEqual(notices.filter(n => n.kind === 'error'), [])
})

test('/side list is informational and /side, /back/mains route through the side controller only', async () => {
  const registered = new Map<string, { handler: (inv: never) => unknown; aliases?: string[] }>()
  const calls: string[] = []
  const runner = {
    app: undefined as never,
    activeSide: () => undefined as { sideSessionId: string; parentSessionId: string; viewerGeneration: number } | undefined,
    sidechatControl: {
      openNewSide: async () => { calls.push('open'); return { kind: 'success' as const } },
      openNewSideWithPrompt: async (prompt: string) => { calls.push(`prompt:${prompt}`); return { kind: 'success' as const } },
      exitSideToMain: () => { calls.push('exit'); return { kind: 'success' as const } },
      quoteSideToMain: async () => { calls.push('quote'); return { kind: 'success' as const } },
      toggleSide: async () => { calls.push('toggle'); return { kind: 'success' as const } },
      openSideList: () => { calls.push('list'); return { kind: 'success' as const, text: 'listed' } },
    },
  }
  const registerTuiCommand = (def: { name: string; handler: (inv: never) => unknown; aliases?: string[] }) => {
    registered.set(def.name, def)
  }
  const commands = createSideCommands({
    runner: runner as unknown as Pick<TuiCommandRunner, 'activeSide' | 'sidechatControl' | 'app'>,
    registerTuiCommand: registerTuiCommand as never,
  })
  commands.registerSide()
  commands.registerBack()
  const invoke = (name: string, rawInput = '') => (registered.get(name)!.handler({ rawInput, commandId: 'x' } as never) as Promise<{ kind: string; text?: string }>)
  const listed = await invoke('side', 'list')
  assert.equal(listed.kind, 'success')
  assert.equal(listed.text, 'listed')
  assert.deepEqual(calls, ['list'], 'list routes through the Hub entry only and never forks or opens')
  calls.length = 0
  await invoke('side', '')
  await invoke('side', 'hello side')
  await invoke('side', 'quote')
  assert.deepEqual(calls, ['open', 'prompt:hello side', 'quote'])
  const back = await invoke('back')
  assert.equal(back.kind, 'success')
  assert.deepEqual(calls.at(-1), 'exit')
  assert.deepEqual(registered.get('back')?.aliases, ['main'])
  runner.activeSide = () => ({ sideSessionId: 'side-1', parentSessionId: 'main-1', viewerGeneration: 1 })
  const nested = await invoke('side', 'nested prompt')
  assert.equal(nested.kind, 'error')
  assert.match(nested.text ?? '', /cannot be nested/)
  const nestedQuote = await invoke('side', 'quote')
  assert.equal(nestedQuote.kind, 'success')
  assert.deepEqual(calls.at(-1), 'quote', 'quote is allowed while inside a Side')
})

test('exit facts union Main and Side running; a stale Side identity retires the exit choice', () => {
  const scope = { sessionId: 'main-1' } as never
  let sideRunning: boolean | undefined = true
  let sideCurrent = true
  const sideSnapshot: ExitIntentSideSnapshot = {
    ref: { sideSessionId: 'side-1', parentSessionId: 'main-1', viewerGeneration: 2 },
    running: sideRunning,
  }
  const facts = createExitIntentFacts({
    backend: () => 'daemon',
    scopes: {
      capture: () => scope,
      captureLive: () => scope,
      isCurrent: () => true,
    },
    admissionPending: () => false,
    shellRunning: () => false,
    remote: {
      running: () => false,
      captureTransportToken: () => 'token',
      isTransportTokenCurrent: () => true,
    },
    side: {
      capture: () => ({ ...sideSnapshot, running: sideRunning }),
      isCurrent: () => sideCurrent,
    },
  })
  assert.equal(facts.capture().activity, 'working', 'a running Side makes the joint exit state busy')
  assert.equal(facts.capture().side?.ref.sideSessionId, 'side-1')
  sideRunning = false
  assert.equal(facts.capture().activity, 'idle', 'both Main and Side idle is the only idle exit')
  sideRunning = undefined
  assert.equal(facts.capture().activity, 'unknown', 'an unobservable Side blocks a silent exit')
  sideRunning = false
  const captured = facts.capture()
  assert.equal(facts.isScopeCurrent(captured.scope, captured.transportToken, captured.side), true)
  sideCurrent = false
  assert.equal(facts.isScopeCurrent(captured.scope, captured.transportToken, captured.side), false,
    'a stale Side scope invalidates the captured exit choice')
})

test('interaction delivery binds the Side session provider and wakes a held forwarded question on subject change', async () => {
  let committed = 'main-1'
  let listener: (() => void) | undefined
  let questionListener: ((request: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const delivery = createSplitClientInteractionDelivery({
    remote: {
      $on(event: string, handler: never) {
        if (event === 'user-questions/request') questionListener = handler
        return () => {}
      },
    } as never,
    sessions: { scopeOf: (owner: unknown) => (owner as { sessionId?: string } | undefined)?.sessionId },
    generation: { getSnapshot: () => 1 as never, subscribe: () => () => {} },
    archiveEligibility: () => 'current',
  })
  delivery.bindCommittedSession(() => committed, (nextListener) => {
    listener = nextListener
    return () => {}
  })
  let presented = 0
  delivery.attachSurface(1, {
    onQuestion: async () => {
      presented += 1
      return { answers: [{ id: 'q1', selected: ['Proceed'] }] }
    },
    onApproval: async () => 'cancelled',
  })
  const lifetime = new AbortController()
  const pending = questionListener!.call({ sessionId: 'side-1' }, {
    sessionId: 'side-1', callId: 'c1', timed: false,
    questions: [{ id: 'q1', question: 'Proceed?', options: [{ label: 'Proceed' }] }],
    signal: lifetime.signal,
  }, async () => ({ answers: [] }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(presented, 0, 'a Side question is held while Main is the committed subject')
  committed = 'side-1'
  listener?.()
  const result = await pending as { answers: readonly unknown[] }
  assert.equal(presented, 1, 'the Side subject-change wake presents the held question')
  assert.equal(result.answers.length, 1)
  lifetime.abort()
  delivery.dispose()
})

test('Side subject changes retire an open Exit Choice; bootstrap binds after controller construction', () => {
  const scope = { sessionId: 'main-1' } as never
  let sideCurrent = true
  let opened = 0
  let closed = 0
  let commits = 0
  const facts = createExitIntentFacts({
    backend: () => 'daemon',
    scopes: { capture: () => scope, captureLive: () => scope, isCurrent: () => true },
    admissionPending: () => false,
    shellRunning: () => false,
    remote: {
      running: () => true,
      captureTransportToken: () => 'main-token',
      isTransportTokenCurrent: () => true,
    },
    side: createRemoteSideExitFacts({
      activeRef: () => ({ sideSessionId: 'side-1', parentSessionId: 'main-1', viewerGeneration: 2 }),
      running: () => true,
      captureTransportToken: () => 'side-token',
      isTransportTokenCurrent: () => sideCurrent,
    }),
  })
  const coordinator = createExitIntentCoordinator({
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    facts,
    commit: () => { commits += 1 },
    presenter: () => ({
      open: () => { opened += 1 },
      update: () => {},
      close: () => { closed += 1 },
    }),
    stopCurrentWork: async () => { throw new Error('Keep must not stop') },
  })
  coordinator.request('slash')
  assert.equal(opened, 1, 'the busy exit request opens the Exit Choice')
  let notifySubject: (() => void) | undefined
  const unsubscribe = bindSideExitRetirement({
    subscribeSubjectChange(listener) {
      notifySubject = listener
      return () => { notifySubject = undefined }
    },
  }, coordinator)
  assert.ok(notifySubject !== undefined, 'the Side subscription is live')
  sideCurrent = false
  notifySubject()
  assert.equal(closed, 1, 'a Side subject change retires the now-stale Exit Choice')
  assert.equal(commits, 0, 'retirement commits no exit')
  unsubscribe()
  assert.equal(notifySubject, undefined)
  coordinator.dispose()

  const bootstrapSource = readFileSync(new URL('../../src/app/bootstrap.ts', import.meta.url), 'utf8')
  const constructedAt = bootstrapSource.indexOf('sideSurfaceRef = createSideSurfaceController<SessionEvent>(')
  const subscribedAt = bootstrapSource.indexOf('bindSideExitRetirement(sideSurfaceRef, exitIntent)')
  assert.ok(constructedAt > 0, 'the Side controller construction is present')
  assert.ok(subscribedAt > constructedAt,
    'the Side exit-retirement subscription runs after sideSurfaceRef is assigned')
  assert.ok(bootstrapSource.includes(
    'hasLiveAgent: () => ownership.currentSessionId() !== undefined || viewer.read()?.id !== undefined || sideSurfaceRef?.activeSideSessionId() !== undefined',
  ), 'an active viewer or Side subject is live for event routing even without a main Session (locked companion)')
})

test('an unobservable Side running bit stays undefined and yields exit activity unknown', () => {
  let sideRunning: boolean | undefined = undefined
  const side = createRemoteSideExitFacts({
    activeRef: () => ({ sideSessionId: 'side-1', parentSessionId: 'main-1', viewerGeneration: 3 }),
    running: () => sideRunning,
    captureTransportToken: () => 'side-token',
    isTransportTokenCurrent: () => true,
  })
  assert.equal(side.capture()?.running, undefined,
    'the Remote side exit facts preserve an unobservable running bit (no cached idle fallback)')
  const facts = createExitIntentFacts({
    backend: () => 'daemon',
    scopes: {
      capture: () => ({ sessionId: 'main-1' }) as never,
      captureLive: () => ({ sessionId: 'main-1' }) as never,
      isCurrent: () => true,
    },
    admissionPending: () => false,
    shellRunning: () => false,
    remote: {
      running: () => false,
      captureTransportToken: () => 'main-token',
      isTransportTokenCurrent: () => true,
    },
    side,
  })
  assert.equal(facts.capture().activity, 'unknown',
    'unobservable Side running state refuses a silent idle exit')
  sideRunning = false
  assert.equal(facts.capture().activity, 'idle')
  sideRunning = true
  assert.equal(facts.capture().activity, 'working')
  const bootstrapSource = readFileSync(new URL('../../src/app/bootstrap.ts', import.meta.url), 'utf8')
  assert.ok(bootstrapSource.includes('side: createRemoteSideExitFacts({'),
    'bootstrap must construct the Side exit facts through the preserving adapter')
  assert.ok(!bootstrapSource.includes("?? (sideSurfaceRef?.read()?.activity === 'running')"),
    'the cached presentation activity must never replace an unobservable running bit')
})
