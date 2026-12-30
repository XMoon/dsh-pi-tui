import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { createCommandSurface, type CommandSurfaceDeps } from '../../src/app/command/surface.ts'
import { createSessionScopeAuthority } from '../../src/app/session/scope.ts'
import { createSessionSubjectAuthority, type SessionOwnerRef } from '../../src/app/session/subject.ts'
import type { ModelSelectionValue } from '../../src/domain/session/model-selection.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { SupersededReadError } from '../../src/runtime/read-error.ts'
import { unavailableSessionAutoResumePort } from '../support/session-auto-resume-fake.ts'
import { unconfiguredPolicyObservation } from '../support/session-policy-fake.ts'

type SurfaceDeps = CommandSurfaceDeps<ModelSelectionValue, never>

interface SideRef {
  readonly sideSessionId: string
  readonly parentSessionId: string
  readonly viewerGeneration: number
}

interface MainRead {
  readonly sessionId: string
  readonly signal: AbortSignal | undefined
  readonly offset: number | undefined
}

interface SideRead {
  readonly side: SideRef
  readonly offset: number | undefined
}

function composeCopySurface(options: {
  readonly readMain?: (input: { sessionId: string; signal?: AbortSignal; offset?: number }) => Promise<string | undefined> | string | undefined
  readonly readSide?: (side: SideRef, offset?: number) => string | undefined
} = {}) {
  const ctx = new Context()
  const copied: string[] = []
  const mainReads: MainRead[] = []
  const sideReads: SideRead[] = []
  const notifications: Array<{ readonly text: string; readonly kind: 'info' | 'error' | undefined }> = []
  let activeSide: SideRef | undefined
  let generation = 1
  let owner = {} as SessionOwnerRef
  const subjects = createSessionSubjectAuthority(() => ({ owner, generation }))
  const sessionScope = createSessionScopeAuthority({
    current: () => {
      const subject = subjects.capture()
      return subject === undefined
        ? { subject: undefined, sessionId: undefined, generation }
        : { subject, sessionId: 'main-1', generation }
    },
    isSubjectCurrent: subject => subjects.isCurrent(subject),
  })
  const deps = {
    ctx,
    logError: () => {},
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    signal: new AbortController().signal,
    app: () => undefined,
    notify: (text: string, kind?: 'info' | 'error') => { notifications.push({ text, kind }) },
    liveAgent: () => undefined,
    sessionScope,
    ownership: { generation: () => generation, currentSessionId: () => 'main-1' },
    transition: { pending: () => false, run: async (task: () => Promise<unknown> | unknown) => await task() },
    clientCommands: createClientCommandRegistry(parseCommand),
    direct: {
      sessionStats: async () => undefined,
      lastAssistantText: async (sessionId: string, signal?: AbortSignal, offset?: number) => {
        mainReads.push({ sessionId, signal, offset })
        return await options.readMain?.({ sessionId, signal, offset })
      },
      promptAdmission: async (_agent: never, _hasImages: boolean, task: () => Promise<unknown>) => await task(),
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
    policy: unconfiguredPolicyObservation(),
    activeSide: () => activeSide,
    lastSideAssistantText: (side: SideRef, offset?: number) => {
      sideReads.push({ side, offset })
      return options.readSide?.(side, offset)
    },
    surface: {
      setNotificationMode: () => {},
      setNotificationMethod: () => {},
      currentNotificationMode: () => 'focused',
      currentNotificationMethod: () => 'auto',
      setTerminalProgressMode: () => {},
      openJobView: () => {},
      openTasksBrowser: () => {},
      openScheduleWorkspace: () => ({ kind: 'success' as const }),
      composer: () => undefined,
      deliveredFilesSnapshot: () => undefined,
      installTspCommandCompletions: () => {},
      installTspInlineAttachmentStager: () => {},
      tspCommandPickerCapabilities: () => ({}),
    },
    backend: {
      kind: 'remote',
      sessionReader: {
        list: async () => [],
        searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
        projectionBatch: async () => new Map(),
        blank: () => undefined,
        measureContext: () => undefined,
        turnOutline: () => undefined,
        sessionStatus: () => undefined,
      } as never,
      sessionMarkdown: { read: async () => ({ kind: 'unavailable' }) } as never,
      sessionWorkspaceFacts: {} as never,
      sessionAutoResume: unavailableSessionAutoResumePort(),
      hostDirectoryBrowse: {} as never,
      sessionPolicy: {} as never,
      sessionWriter: {
        prompt: async () => ({ kind: 'committed' as const, value: undefined }),
        updateQueue: async () => ({ kind: 'committed' as const, value: undefined }),
        cancel: async () => ({ kind: 'committed' as const, value: undefined }),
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
      catalog: { models: { available: () => false } } as never,
      config: { configReadiness: () => 'ready' } as never,
      hostFile: {} as never,
      webAccess: undefined as never,
      acpAccess: undefined as never,
      mcpServers: undefined as never,
      hostShellCompletion: { pathLiteralDialect: 'bash', complete: async () => ({ kind: 'unavailable' as const, reason: 'test Host unavailable' }) },
    },
    session: {
      ensureSession: async () => {},
      withWriter: async (_scope: never, task: () => Promise<unknown>) => await task(),
      switchSession: async () => undefined,
      forkSession: async () => ({ kind: 'committed' as const, value: undefined }) as never,
      isNavigationCurrent: () => false,
      transitionTo: async (steps: { create: () => Promise<unknown> }) => ({ ok: true, next: await steps.create() }) as never,
    },
    status: {
      forceContextMeasurementResult: () => ({ value: undefined, observation: 'unavailable' as const }),
      sessionCwd: () => '/client',
      refresh: () => {},
      updateWelcomeCard: () => {},
      subscribeSessionScopeInvalidation: () => () => {},
    },
    settings: { applyFooterSettings: () => {}, setDisplayPreset: () => ({ applied: true }) as never },
    model: {
      selected: undefined,
      currentDefault: () => undefined,
      setPending: () => {},
    } as never,
    viewer: { enterView: async () => {} },
    drafts: {
      images: undefined as never,
      files: { pin: () => {}, unpin: () => {}, clearUnpinned: () => {}, attach: () => {} } as never,
    },
    extensions: { current: () => undefined, recordError: () => {}, clearError: () => {} },
    pluginManager: { page: () => undefined },
    client: {
      runCopyCommand: async () => ({ code: 0 }),
      copyEnv: {
        platform: 'linux',
        env: {},
        exists: () => false,
        isTTY: () => true,
        writeOsc52: (text: string) => { copied.push(text) },
      },
    },
    submission: { beginClientWrite: () => () => {}, prepareDeps: () => ({}) as never, settleQueueRecalls: () => {} },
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
  } as unknown as SurfaceDeps
  const surface = createCommandSurface(deps)
  surface.attachRuntime()
  surface.register()
  return {
    surface,
    copied,
    mainReads,
    sideReads,
    notifications,
    setActiveSide: (side: SideRef | undefined) => { activeSide = side },
    switchSession: () => {
      owner = {} as SessionOwnerRef
      generation += 1
    },
  }
}

async function executeCopy(
  surface: ReturnType<typeof composeCopySurface>['surface'],
  line: string,
): Promise<{ kind: string; text?: string } | undefined> {
  return (await surface.clientCommands.execute({ line, signal: new AbortController().signal }))?.result
}

test('/copy and /copy 1 copy the newest reply while /copy 2 and /copy 50 select older replies', async () => {
  const newest = 'newest reply'
  const second = 'second newest reply\n\n```action-card\n{"x":1}\n```\n'
  const h = composeCopySurface({
    readMain: ({ offset }) => {
      if (offset === 1) return newest
      if (offset === 2) return second
      if (offset === 50) return 'oldest selectable reply'
      return undefined
    },
  })

  assert.deepEqual(await executeCopy(h.surface, '/copy'), { kind: 'success', text: 'copied last assistant message' })
  assert.deepEqual(await executeCopy(h.surface, '/copy 1'), { kind: 'success', text: 'copied last assistant message' })
  assert.deepEqual(await executeCopy(h.surface, '/copy 2'), { kind: 'success', text: 'copied assistant message #2' })
  assert.deepEqual(await executeCopy(h.surface, '/copy 50'), { kind: 'success', text: 'copied assistant message #50' })

  assert.deepEqual(h.copied, [newest, newest, 'second newest reply', 'oldest selectable reply'])
  assert.deepEqual(h.mainReads.map(read => read.offset), [1, 1, 2, 50])
  assert.ok(h.mainReads.every(read => read.sessionId === 'main-1'))
  assert.ok(h.mainReads.every(read => read.signal instanceof AbortSignal), 'the command signal reaches the direct read')
  assert.deepEqual(h.notifications, [
    { text: 'copied last assistant message', kind: 'info' },
    { text: 'copied last assistant message', kind: 'info' },
    { text: 'copied assistant message #2', kind: 'info' },
    { text: 'copied assistant message #50', kind: 'info' },
  ])
})

test('/copy 2 in a side conversation copies the second-newest side reply and notifies the outcome', async () => {
  const side: SideRef = { sideSessionId: 'side-1', parentSessionId: 'main-1', viewerGeneration: 1 }
  const h = composeCopySurface({
    readSide: (_side, offset) => offset === 2 ? 'second side reply' : 'latest side reply',
  })
  h.setActiveSide(side)

  assert.deepEqual(await executeCopy(h.surface, '/copy 2'), { kind: 'success', text: 'copied assistant message #2' })
  assert.deepEqual(h.sideReads, [{ side, offset: 2 }])
  assert.deepEqual(h.mainReads, [])
  assert.deepEqual(h.copied, ['second side reply'])
  assert.deepEqual(h.notifications, [{ text: 'copied assistant message #2', kind: 'info' }])
})

test('invalid /copy arguments return the usage error before any session or clipboard read', async () => {
  const h = composeCopySurface()

  for (const arg of ['0', '-1', 'abc', '51', '1 2']) {
    assert.deepEqual(
      await executeCopy(h.surface, `/copy ${arg}`),
      { kind: 'error', text: 'Usage: /copy [n] (n must be an integer between 1 and 50)' },
      `/copy ${arg} is rejected`,
    )
  }
  assert.deepEqual(h.mainReads, [])
  assert.deepEqual(h.sideReads, [])
  assert.deepEqual(h.copied, [])
  assert.deepEqual(h.notifications, [])
})

test('/copy reports too few older replies without touching the clipboard or outcome notice', async () => {
  const h = composeCopySurface({
    readMain: ({ offset }) => offset === 1 || offset === 2 ? `reply ${offset}` : undefined,
  })

  assert.deepEqual(await executeCopy(h.surface, '/copy 3'), {
    kind: 'error',
    text: 'fewer than 3 assistant messages available',
  })
  assert.deepEqual(h.mainReads.map(read => read.offset), [3])
  assert.deepEqual(h.copied, [])
  assert.deepEqual(h.notifications, [])
})

test('/copy rejects when the session changes while the assistant read is pending', async () => {
  const entered = Promise.withResolvers<void>()
  const hold = Promise.withResolvers<void>()
  const h = composeCopySurface({
    readMain: async () => {
      entered.resolve()
      await hold.promise
      return 'stale reply'
    },
  })

  const execution = h.surface.clientCommands.execute({
    line: '/copy',
    signal: new AbortController().signal,
  })
  await entered.promise
  h.switchSession()
  hold.resolve()
  await assert.rejects(execution, SupersededReadError)
  assert.deepEqual(h.copied, [])
  assert.deepEqual(h.notifications, [])
})
