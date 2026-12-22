import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { createCommandSurface, type CommandSurfaceDeps } from '../../src/app/command/surface.ts'
import type { ModelSelectionValue } from '../../src/domain/session/model-selection.ts'
import type {
  ModelPickerDirectory,
  ModelPickerRequest,
  ModelPresentation,
} from '../../src/app/command/model-presentation.ts'
import type { SessionScope, SessionScopeAuthority, LiveSessionScope } from '../../src/app/session/scope.ts'
import { SessionScopeSupersededError } from '../../src/app/session/scope.ts'
import { SessionArchivedAdmissionError } from '../../src/app/session/archive-admission.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { DraftFileStore } from '../../src/client/media/attachment/file-draft.ts'
import { unavailableAcpAccess, unavailableWebAccess, unavailableMcpServers } from '../support/web-access-fake.ts'
import { settingsDirectPageConfig } from '../support/settings-direct-page-stubs.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { readImageFileUninjected, setImageReadForTest } from '../../src/client/media/image/intake.ts'
import { unavailableSessionAutoResumePort } from '../support/session-auto-resume-fake.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeStartedApps() })

type SurfaceDeps = CommandSurfaceDeps<ModelSelectionValue, never>

function composeSideSurface(options: {
  readonly initialSide?: boolean
  readonly noOwnership?: boolean
  readonly lockedCompanion?: boolean
  readonly modelPresentation?: ModelPresentation
} = {}) {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const ctx = new Context()
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  const imageStore = new DraftImageStore()
  const fileStore = new DraftFileStore()
  let sideActive = options.initialSide !== false
  const mainScope = { sessionId: 'main-1' } as SessionScope
  const mainLive = { sessionId: 'main-1' } as LiveSessionScope
  const initialSideScope = { sessionId: 'side-1' } as LiveSessionScope
  const initialSideRef = { sideSessionId: 'side-1', parentSessionId: 'main-1', viewerGeneration: 1 }
  let currentSideScope = initialSideScope
  let currentSideRef = initialSideRef
  const sideWriterScopes: string[] = []
  const mainWriterScopes: string[] = []
  const mainEnsureCalls: number[] = []
  const sidePrompts: Array<{ sessionId: string; message: unknown; mode: string }> = []
  const mainPrompts: Array<{ sessionId: string; message: unknown; mode: string }> = []
  const sidePrepares: Array<{ sessionId: string; text: string; requestId: string }> = []
  const mainPrepares: Array<{ text: string; requestId: string }> = []
  const permissionApplies: Array<{ sessionId: string; presetId: string }> = []
  const approvalApplies: Array<{ sessionId: string; value: string }> = []
  const presetSynchronizes: Array<{ sessionId: string; id: string }> = []
  const presetDefaults: string[] = []
  const renames: Array<{ sessionId: string; title: string }> = []
  const copied: string[] = []
  const tasksOpened: string[] = []
  const modelApplies: Array<{ sessionId: string; selection: unknown }> = []
  const terminalsOpened: number[] = []
  let deliveredSnapshot: unknown
  const mainAuthority: SessionScopeAuthority = {
    capture: () => mainScope,
    captureLive: () => mainLive,
    isCurrent: (scope) => scope === mainScope || scope === mainLive,
  }
  const sideAuthority: NonNullable<SurfaceDeps['sideScope']> = {
    isActive: () => sideActive,
    captureLive: () => sideActive ? currentSideScope : undefined,
    ownsScope: (scope) => scope === currentSideScope,
    isScopeCurrent: (scope) => sideActive && scope === currentSideScope,
    withScopeWriter: async <T,>(scope: SessionScope, task: () => Promise<T> | T): Promise<T> => {
      if (!sideActive || scope !== currentSideScope) throw new SessionScopeSupersededError()
      if (sideArchive !== 'current') throw new SessionArchivedAdmissionError(scope.sessionId!, sideArchive)
      sideWriterScopes.push(scope.sessionId ?? '')
      return await task()
    },
  }
  const policyObservation = {
    readSnapshot: (sessionId: string) => sessionId === 'side-1'
      ? {
          kind: 'ready',
          read: {
            kind: 'ready',
            approval: { state: 'ready', effective: 'ask' as const },
            sandbox: { state: 'ready', effective: 'workspace-write' as const },
          },
        }
      : { kind: 'unchecked' },
    subscribe: () => () => {},
    invalidate: () => {},
    refresh: async () => {},
  }
  let sideArchive: 'current' | 'archived' | 'unknown' = 'current'
  const archive = {
    archiveState: (sessionId: string) => sessionId === 'side-1'
      ? sideArchive
      : sessionId === 'main-1' ? 'current' as const : 'unknown' as const,
    subscribe: () => () => {},
  }
  const deps = {
    ctx,
    logError: () => {},
    diag,
    signal: new AbortController().signal,
    app: () => app,
    openTerminalsHub: () => {
      terminalsOpened.push(1)
      return { kind: 'success' as const }
    },
    notify: () => {},
    liveAgent: () => undefined,
    sessionScope: mainAuthority,
    sideScope: sideAuthority,
    activeSide: () => sideActive ? currentSideRef : undefined,
    withSideWriter: async (ref: typeof initialSideRef, task: () => unknown) => {
      if (!sideActive || ref.sideSessionId !== currentSideRef.sideSessionId) return undefined
      sideWriterScopes.push(ref.sideSessionId)
      return await task()
    },
    workspaceArchive: () => archive,
    archiveEligibility: (sessionId: string) => archive.archiveState(sessionId),
    lastSideAssistantText: (side: typeof initialSideRef) => side.sideSessionId === 'side-1'
      ? 'Side reply\n\n```action-card\n{"x":1}\n```\n'
      : undefined,
    prepareTransportMessage: async (text: string, requestId: string) => {
      mainPrepares.push({ text, requestId })
      return { role: 'user', id: `main:${text}`, content: [{ type: 'text', text }] }
    },
    prepareSideTransportMessage: async (sessionId: string, text: string, requestId: string) => {
      sidePrepares.push({ sessionId, text, requestId })
      return { role: 'user', id: `side:${sessionId}:${text}`, content: [{ type: 'text', text }] }
    },
    ownership: {
      generation: () => 1,
      currentSessionId: () => options.noOwnership === true ? undefined : 'main-1',
    },
    transition: { pending: () => false, run: async (task: () => Promise<unknown>) => task() },
    clientCommands: createClientCommandRegistry(parseCommand),
    direct: {
      sessionStats: async () => undefined,
      lastAssistantText: async () => undefined,
      promptAdmission: async (_agent: never, _hasImages: boolean, task: () => Promise<unknown>) => task(),
    },
    catalog: {
      skills: {
        listHumanSkills: async () => ({ skills: [{ name: 'alpha', description: 'Alpha skill' }], complete: true }),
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
      openTasksBrowser: (viewMode: string) => { tasksOpened.push(viewMode) },
      openScheduleWorkspace: () => ({ kind: 'success' }),
      composer: () => app,
      deliveredFilesSnapshot: () => deliveredSnapshot,
      installTspCommandCompletions: () => {},
      installTspInlineAttachmentStager: () => {},
      tspCommandPickerCapabilities: () => ({}),
    },
    backend: {
      kind: 'remote',
      sessionReader: { sessionStatus: () => undefined } as never,
      sessionWorkspaceFacts: {} as never,
      hostDirectoryBrowse: {} as never,
      sessionWriter: {
        prompt: async (sessionId: string, message: unknown, mode: string) => {
          const record = { sessionId, message, mode }
          if (sessionId === 'side-1') sidePrompts.push(record)
          else mainPrompts.push(record)
          return { kind: 'committed' as const, value: undefined }
        },
        updateQueue: async () => ({ kind: 'committed' as const, value: undefined }),
        cancel: async () => ({ kind: 'committed' as const, value: undefined }),
        rename: async (sessionId: string, title: string) => {
          renames.push({ sessionId, title })
          return { kind: 'committed' as const, value: { title } }
        },
        refreshTitle: async () => ({ kind: 'ok' as const, title: undefined }),
      } as never,
      interaction: {
        questions: {
          onRequest: () => true,
          subscribe: () => undefined,
          snapshot: () => undefined,
          claimTimedWait: async () => undefined,
          answerContinued: async () => 'not-continued' as const,
        },
        onApprovalRequest: () => {},
      } as never,
      catalog: {
        models: {
          available: () => true,
          loadDirectory: async () => ({ default: { provider: '', model: '' }, routableProviders: [], groups: [], failures: [] }),
          defaultSelection: () => undefined,
          sessionSelection: () => undefined,
          childSessionSelection: () => undefined,
          selectSessionModel: async (sessionId: string, selection: unknown) => {
            modelApplies.push({ sessionId, selection })
            return { ownership: 'current' as const, outcome: { kind: 'committed' as const, value: selection } }
          },
        },
        presets: {
          available: () => true,
          roster: async () => ({ presets: [], defaultId: undefined }),
          resolve: async () => ({}),
          defaultId: () => undefined,
          selectSessionPreset: async (sessionId: string) => {
            presetSynchronizes.push({ sessionId, id: 'selected' })
            return { ownership: 'current' as const, outcome: { kind: 'committed' as const, value: { preset: 'selected' } } }
          },
        },
        skills: {
          listHumanSkills: async () => ({ skills: [], complete: true }),
          onSkillsChange: () => () => {},
        },
      } as never,
      config: {
        ...settingsDirectPageConfig({ configReadiness: () => 'ready' as const, permissions: { presetNames: () => [], defaultPreset: () => undefined, approvalOverrideOf: () => undefined } }),
        permissions: {
          presetNames: () => ['read-only', 'workspace-write', 'danger-full-access'],
          applyPermissionPreset: async (sessionId: string, presetId: string) => {
            permissionApplies.push({ sessionId, presetId })
            return { kind: 'applied' as const }
          },
        },
        presetDefault: {
          available: () => true,
          get: () => undefined,
          set: async (id: string) => { presetDefaults.push(id) },
        },
      } as never,
      hostFile: {} as never,
      hostShellCompletion: {} as never,
      webAccess: unavailableWebAccess(),
      acpAccess: unavailableAcpAccess(),
      mcpServers: unavailableMcpServers(),
      sessionPolicy: {
        read: async () => ({ kind: 'ready', approval: 'ask', sandbox: 'workspace-write' }),
        setApproval: async (sessionId: string, value: string) => {
          approvalApplies.push({ sessionId, value })
          return { kind: 'applied' as const, sessionId }
        },
      } as never,
      sessionMarkdown: { read: async () => ({ kind: 'unavailable' }) } as never,
      sessionAutoResume: unavailableSessionAutoResumePort(),
      terminal: {} as never,
      pluginManager: { page: () => undefined } as never,
    } as never,
    session: {
      ensureSession: async () => { mainEnsureCalls.push(1) },
      withWriter: async <T,>(scope: LiveSessionScope, task: () => Promise<T> | T): Promise<T> => {
        mainWriterScopes.push(scope.sessionId ?? '')
        return await task()
      },
      switchSession: async () => undefined,
      forkSession: async () => ({ kind: 'committed', value: undefined }),
      isNavigationCurrent: () => false,
      transitionTo: async () => ({ ok: false, message: 'not exercised' }),
      workspaceNextIntent: undefined,
    } as never,
    status: {
      forceContextMeasurementResult: () => ({ value: undefined, observation: 'unavailable' }),
      sessionCwd: () => '/main',
      refresh: () => {},
      updateWelcomeCard: () => {},
      subscribeSessionScopeInvalidation: () => () => {},
      sessionPolicyGeneration: () => 1,
    },
    settings: { applyFooterSettings: () => {}, setDisplayPreset: () => ({ applied: true }) },
    model: {} as never,
    ...(options.modelPresentation === undefined ? {} : { modelPresentation: () => options.modelPresentation }),
    viewer: { enterView: async () => {}, isViewing: () => false },
    drafts: { images: imageStore, files: fileStore },
    extensions: { current: () => undefined, recordError: () => {}, clearError: () => {} },
    pluginManager: { page: () => undefined },
    client: {
      runCopyCommand: async () => ({ code: 0 }),
      copyEnv: { platform: 'linux', env: {}, exists: () => false, isTTY: () => true, writeOsc52: (text: string) => { copied.push(text) } },
    },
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
    policy: policyObservation,
    tuiSettings: undefined,
    displayState: { preset: 'full' } as never,
    agents: {} as never,
    imageLimits: () => undefined,
    openRewindPicker: () => {},
    requestExit: () => {},
    exit: () => {},
  } as unknown as SurfaceDeps
  // `runner.activeSide` reads app's Side mode in the real composition. Keep
  // the TuiApp mounted in the same Side slot for input-draft and generation
  // semantics (the commands below do not mutate the draft editor).
  if (sideActive) app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1' })
  const surface = createCommandSurface(deps)
  surface.attachRuntime()
  if (options.lockedCompanion === true) {
    surface.registerCompanionSide()
  } else {
    surface.register({ skills: { skills: [{ name: 'alpha', description: 'Alpha skill' }], complete: true } })
  }
  return {
    app,
    imageStore,
    fileStore,
    surface,
    runner: surface.runner(),
    deps,
    sideScope: initialSideScope,
    sideRef: initialSideRef,
    sidePrompts,
    mainPrompts,
    sidePrepares,
    mainPrepares,
    sideWriterScopes,
    mainWriterScopes,
    mainEnsureCalls,
    permissionApplies,
    approvalApplies,
    presetSynchronizes,
    presetDefaults,
    renames,
    copied,
    tasksOpened,
    modelApplies,
    terminalsOpened,
    setDeliveredSnapshot: (snapshot: unknown) => { deliveredSnapshot = snapshot },
    setSideActive: (active: boolean) => { sideActive = active },
    switchSide: (sideSessionId: string | undefined) => {
      if (sideSessionId === undefined) {
        sideActive = false
        return
      }
      sideActive = true
      currentSideScope = { sessionId: sideSessionId } as LiveSessionScope
      currentSideRef = { sideSessionId, parentSessionId: 'main-1', viewerGeneration: 1 }
    },
    setSideArchive: (state: 'current' | 'archived' | 'unknown') => { sideArchive = state },
    mainScope,
  }
}

function fakeModelPresentation(): {
  readonly presentation: ModelPresentation
  readonly requests: ModelPickerRequest[]
  readonly directories: ModelPickerDirectory[]
} {
  const requests: ModelPickerRequest[] = []
  const directories: ModelPickerDirectory[] = []
  return {
    presentation: {
      open: (request) => {
        requests.push(request)
        let disposed = false
        return {
          setLoading: () => {},
          setDirectory: (directory) => { directories.push(directory) },
          setLoadError: () => {},
          isDisposed: () => disposed,
          close: () => { disposed = true },
        }
      },
      notify: () => {},
    },
    requests,
    directories,
  }
}

type Handler = (invocation: { rawInput: string; commandId?: string; signal?: AbortSignal }) => Promise<{ kind: string; text?: string }>

function handler(runner: ReturnType<typeof composeSideSurface>['runner'], name: string): Handler {
  const definition = runner.clientCommands.get(name)
  assert.ok(definition?.handler !== undefined, `${name} must be registered on clientCommands`)
  return definition.handler as unknown as Handler
}

async function waitFor(predicate: () => boolean, label = 'condition'): Promise<void> {
  const deadline = Date.now() + 2000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function pngBytes(): Buffer {
  const bytes = Buffer.alloc(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0, 0, 0, 13], 8)
  bytes.set([0x49, 0x48, 0x44, 0x52], 12)
  bytes.writeUInt32BE(1, 16)
  bytes.writeUInt32BE(1, 20)
  return bytes
}

test('Side /skill and dynamic skill wrapper use the Side scope/writer/prepare target, never Main', async () => {
  const h = composeSideSurface()
  const skillResult = await handler(h.runner, 'skill')({ rawInput: 'alpha first', commandId: 'cmd-side-skill' })
  assert.equal(skillResult.kind, 'success', skillResult.text)
  assert.equal(h.sidePrompts.length, 1)
  assert.equal(h.sidePrompts[0]?.sessionId, 'side-1')
  assert.equal(h.sidePrompts[0]?.mode, 'queue')
  assert.equal((h.sidePrompts[0]?.message as { id?: string }).id, 'side:side-1:/alpha first')
  assert.deepEqual(h.sideWriterScopes, ['side-1'])
  assert.deepEqual(h.sidePrepares, [{ sessionId: 'side-1', text: '/alpha first', requestId: 'cmd-side-skill' }])
  assert.deepEqual(h.mainPrompts, [], 'Main sessionWriter.prompt must never receive the Side skill')
  assert.deepEqual(h.mainWriterScopes, [], 'Main session writer must never admit the Side skill')
  assert.deepEqual(h.mainPrepares, [], 'Main transport prep must never run for the Side skill')
  assert.deepEqual(h.mainEnsureCalls, [], 'Side skill never triggers Main first-session ensure')

  const wrapper = await handler(h.runner, 'alpha')({ rawInput: 'second', commandId: 'cmd-side-wrapper' })
  assert.equal(wrapper.kind, 'success', wrapper.text)
  assert.equal(h.sidePrompts.length, 2)
  assert.equal(h.sidePrompts[1]?.sessionId, 'side-1')
  assert.equal((h.sidePrompts[1]?.message as { id?: string }).id, 'side:side-1:/alpha second')
  assert.deepEqual(h.sideWriterScopes, ['side-1', 'side-1'])
  assert.deepEqual(h.mainPrompts, [])
  assert.equal(h.mainWriterScopes.length, 0)
})

test('Side /yolo and the Settings approval write target Side through its own writer; /preset is refused', async () => {
  const h = composeSideSurface()
  const yolo = await handler(h.runner, 'yolo')({ rawInput: '' })
  assert.equal(yolo.kind, 'success', yolo.text)
  assert.deepEqual(h.permissionApplies, [{ sessionId: 'side-1', presetId: 'danger-full-access' }])
  assert.deepEqual(h.sideWriterScopes, ['side-1'])
  assert.deepEqual(h.mainWriterScopes, [])

  const live = h.runner.captureLiveSessionScope()
  assert.equal(live?.sessionId, 'side-1', 'command scope capture resolves to the displayed Side')
  assert.equal(h.runner.isSessionScopeCurrent(live!), true)
  assert.equal(h.runner.isSessionScopeCurrent(h.mainScope), false,
    'a Main scope is stale while the Side is displayed')
  const approval = await h.runner.setSessionApprovalPolicy(live!, 'never')
  assert.equal(approval.ownership, 'current')
  assert.deepEqual(h.approvalApplies, [{ sessionId: 'side-1', value: 'never' }])
  assert.deepEqual(h.sideWriterScopes, ['side-1', 'side-1'])
  assert.deepEqual(h.mainWriterScopes, [])

  const preset = await handler(h.runner, 'preset')({ rawInput: 'default alpha' })
  assert.equal(preset.kind, 'error')
  assert.match(preset.text ?? '', /unavailable in a side conversation/)
  assert.deepEqual(h.presetDefaults, [], 'Side never writes the profile preset default')
  assert.deepEqual(h.presetSynchronizes, [], 'Side never switches a session preset')

  // After leaving the Side, the old Side scope is stale; the main scope is
  // current again and a main-scoped write uses the Main writer.
  h.setSideActive(false)
  assert.equal(h.runner.isSessionScopeCurrent(live!), false)
  assert.equal(h.runner.captureSessionScope(), h.mainScope)
  await assert.rejects(async () => { await h.runner.withWriter(live!, () => undefined) }, SessionScopeSupersededError)
  await h.runner.withWriter(h.mainScope as LiveSessionScope, () => {})
  assert.deepEqual(h.mainWriterScopes, ['main-1'])
})

test('Main /image finishing after Main -> Side -> Main never writes the Side or the restored Main draft', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('dsh-side-image-main-')
  const file = join(dir, 'shot.png')
  writeFileSync(file, pngBytes())
  const h = composeSideSurface({ initialSide: false })
  h.app.setEditorText('main draft ')
  let readEntered = false
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  setImageReadForTest(async (...args) => {
    readEntered = true
    await hold
    return readImageFileUninjected(...args)
  })
  life.defer(() => { release(); setImageReadForTest(undefined) })
  const result = await handler(h.runner, 'image')({ rawInput: file })
  assert.equal(result.kind, 'success', result.text)
  await waitFor(() => readEntered, 'image read start')
  h.switchSide('side-1')
  h.app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1' })
  assert.equal(h.app.getDraft(), '', 'entering Side starts from the Side draft slot')
  h.switchSide(undefined)
  h.app.setSideMode(undefined)
  release()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(h.app.getSideDraft('side-1'), '', 'the Side draft never receives the Main intake placeholder')
  assert.equal(h.app.mainDraft(), 'main draft ', 'the restored Main draft is never mutated after the view changed')
  assert.equal(h.app.getDraft(), 'main draft ')
  assert.equal(h.imageStore.size(), 0, 'a stale intake commits no image draft')
})

test('Side A /image finishing after switching to Side B writes neither Side B nor Side A', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('dsh-side-image-switch-')
  const file = join(dir, 'shot.png')
  writeFileSync(file, pngBytes())
  const h = composeSideSurface()
  h.app.setEditorText('side a draft ')
  let readEntered = false
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  setImageReadForTest(async (...args) => {
    readEntered = true
    await hold
    return readImageFileUninjected(...args)
  })
  life.defer(() => { release(); setImageReadForTest(undefined) })
  const result = await handler(h.runner, 'image')({ rawInput: file })
  assert.equal(result.kind, 'success', result.text)
  await waitFor(() => readEntered, 'Side A image read start')
  h.app.setSideMode(undefined)
  h.switchSide('side-2')
  h.app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-2' })
  release()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(h.app.getSideDraft('side-2'), '', 'Side B draft must stay untouched')
  assert.equal(h.app.getSideDraft('side-1'), 'side a draft ', 'Side A draft stays at its pre-gesture content')
  assert.equal(h.imageStore.size(), 0, 'the stale Side A intake commits nothing')
})

test('Side rejects /fork and /rewind before capturing a Main scope or opening the rewind picker', async () => {
  const h = composeSideSurface()
  const fork = await handler(h.runner, 'fork')({ rawInput: '' })
  assert.equal(fork.kind, 'error')
  assert.match(fork.text ?? '', /unavailable in a side conversation/)
  const rewind = await handler(h.runner, 'rewind')({ rawInput: '' })
  assert.equal(rewind.kind, 'error')
  assert.match(rewind.text ?? '', /unavailable in a side conversation/)
  assert.deepEqual(h.mainWriterScopes, [])
  assert.deepEqual(h.sideWriterScopes, [])
})

test('Side /title renames sideSessionId through the Side writer', async () => {
  const h = composeSideSurface()
  const result = await handler(h.runner, 'title')({ rawInput: 'Renamed Side' })
  assert.equal(result.kind, 'success', result.text)
  assert.deepEqual(h.renames, [{ sessionId: 'side-1', title: 'Renamed Side' }])
  assert.deepEqual(h.sideWriterScopes, ['side-1'])
  assert.deepEqual(h.mainWriterScopes, [])
})

test('a failed Side /skill restores only into its Side draft slot, never the Main draft', async () => {
  const h = composeSideSurface()
  h.app.setEditorText('side draft ')
  h.setSideArchive('archived')
  const result = await handler(h.runner, 'skill')({ rawInput: 'alpha failed', commandId: 'cmd-archived' })
  assert.equal(result.kind, 'error')
  assert.match(result.text ?? '', /archived/)
  assert.equal(h.app.getSideDraft('side-1'), 'side draft \n\n/alpha failed')
  assert.equal(h.app.mainDraft(), '', 'Main parked draft must never receive the Side skill line')
  assert.deepEqual(h.mainWriterScopes, [])
})

test('Side /copy reads the latest Side assistant text and strips action-card fences', async () => {
  const h = composeSideSurface()
  const result = await handler(h.runner, 'copy')({ rawInput: '' })
  assert.equal(result.kind, 'success', result.text)
  assert.deepEqual(h.copied, ['Side reply'])
  assert.deepEqual(h.mainWriterScopes, [])
})

test('locked companion /model and footer opener resolve the active Side subject without main ownership', async () => {
  const model = fakeModelPresentation()
  const h = composeSideSurface({
    noOwnership: true,
    lockedCompanion: true,
    modelPresentation: model.presentation,
  })
  assert.equal(h.runner.currentSessionId, 'side-1', 'the active Side is the command subject')
  assert.equal(h.surface.modelPickerAvailable(), true)
  const result = await handler(h.runner, 'model')({ rawInput: '' })
  assert.equal(result.kind, 'success', result.text)
  await waitFor(
    () => model.requests.length === 1 && model.directories.length === 1,
    'locked Side model picker hydrated',
  )
  assert.equal(model.requests[0]?.entry, 'models')
  const outcome = await model.requests[0]!.apply({ provider: 'provider-side', model: 'model-side' })
  assert.equal(outcome, 'committed')
  assert.deepEqual(h.modelApplies.at(-1), {
    sessionId: 'side-1',
    selection: { provider: 'provider-side', model: 'model-side' },
  })
  assert.ok(h.sideWriterScopes.includes('side-1'))
  assert.deepEqual(h.mainWriterScopes, [])
  h.surface.openModelPicker('models')
  await waitFor(() => model.requests.length === 2, 'locked Side footer model opener')
})

test('/tasks stays a Side-local overlay opener and never writes Main', async () => {
  const h = composeSideSurface()
  const result = await handler(h.runner, 'tasks')({ rawInput: '' })
  assert.equal(result.kind, 'success', result.text)
  assert.deepEqual(h.tasksOpened, ['full'])
  assert.deepEqual(h.mainWriterScopes, [])
  assert.deepEqual(h.sideWriterScopes, [])
})

test('Side /deliverables and /terminals stay read/overlay routes and write no session', async () => {
  const h = composeSideSurface()
  const delivered: unknown[] = []
  h.setDeliveredSnapshot({ turns: [{ id: 't1' }] })
  ;(h.app as unknown as { openDeliveredFiles: (snapshot: unknown) => void }).openDeliveredFiles = snapshot => {
    delivered.push(snapshot)
  }
  assert.equal((await handler(h.runner, 'deliverables')({ rawInput: '' })).kind, 'success')
  assert.equal(delivered.length, 1)
  const openedBefore = h.terminalsOpened.length
  assert.equal((await handler(h.runner, 'terminals')({ rawInput: '' })).kind, 'success')
  assert.equal((await handler(h.runner, 'term')({ rawInput: '' })).kind, 'success')
  assert.equal(h.terminalsOpened.length, openedBefore + 2, '/terminals and /term both reach openTerminalsHub')
  assert.deepEqual(await handler(h.runner, 'term')({ rawInput: ' now' }), {
    kind: 'error',
    text: '/terminals does not take arguments.',
  })
  assert.equal(h.terminalsOpened.length, openedBefore + 2, 'argument refusal never opens the Hub')
  assert.deepEqual(h.mainWriterScopes, [])
  assert.deepEqual(h.sideWriterScopes, [])
})
