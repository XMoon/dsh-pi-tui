import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { createSubmissionController, type SubmissionControllerDeps } from '../../src/app/submission/controller.ts'
import { bindSubmissionRuntime, type SubmissionRuntimeSurface } from '../../src/app/submission/runtime.ts'
import { preparePrompt } from '../../src/app/submission/prepared-prompt.ts'
import { mergeDraft } from '../../src/app/submission/steer.ts'
import { createSessionOwnershipCore } from '../../src/app/session/ownership-core.ts'
import { createSessionScopeAuthority, SessionScopeSupersededError, type LiveSessionScope } from '../../src/app/session/scope.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { DraftFileStore } from '../../src/client/media/attachment/file-draft.ts'
import { consumeDraftAttachments as consumeReferencedAttachments } from '../../src/client/media/draft-attachments.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import type { WriteOutcome } from '../../src/runtime/session-writer-port.ts'
import type { UserShellPresentationPlacement } from '../../src/app/submission/user-shell.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeStartedApps() })

function harness(options: { noMainAgent?: boolean } = {}) {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  app.setSideMode({ parentSessionId: 'main-1', sideSessionId: 'side-1' })
  app.setEditorText('')
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  const images = new DraftImageStore()
  const files = new DraftFileStore()
  const mainAgent = { status: 'idle', session: { id: 'main-1' }, options: {}, cancel: () => {} }
  const core = createSessionOwnershipCore({ isSurfaceDisposed: () => false, resetForGeneration: () => {} })
  core.setCurrentOwner({} as never, 'main-1')
  const scopeAuthority = createSessionScopeAuthority({
    current: () => ({ sessionId: 'main-1', generation: core.generation(), subject: core.subject() as never }),
    isSubjectCurrent: subject => core.isSubjectCurrent(subject),
  })
  const sideRef = { sideSessionId: 'side-1', parentSessionId: 'main-1', viewerGeneration: 1 }
  const sideSubject = {}
  const sideScope = { sessionId: 'side-1', subject: sideSubject } as unknown as LiveSessionScope
  let sideActive = true
  let sideActivity: 'idle' | 'running' = 'idle'
  let queueItems: Array<{ id: string; placement: 'queued'; content: readonly unknown[] }> = []
  const prompts: Array<{ source: string; sessionId: string; message: unknown; mode?: string }> = []
  const queueUpdates: Array<{ sessionId: string; id: string; operation: unknown }> = []
  const cancels: string[] = []
  const sideWriterScopes: string[] = []
  const mainWriterScopes: string[] = []
  const mainPrepareCalls: string[] = []
  const sidePrepareCalls: string[] = []
  const restores: Array<{ side: string; text: string }> = []
  const shellRuns: Array<{ text: string; placement: UserShellPresentationPlacement }> = []
  const shellInterrupts: number[] = []
  const notices: Array<{ text: string; kind?: string }> = []
  const hostCommands: Array<{ sessionId: string; line: string; attachments: readonly unknown[] }> = []
  const artifactsSaved: Array<{ name: string; sessionId: string }> = []
  const sideSurface = {
    activeSideRef: () => sideActive ? sideRef : undefined,
    isRefCurrent: (ref: typeof sideRef) => sideActive && ref === sideRef,
    captureLiveScope: () => sideActive ? sideScope : undefined,
    isScopeCurrent: (scope: LiveSessionScope) => sideActive && scope === sideScope,
    withSideWriter: async <T,>(ref: typeof sideRef, task: () => Promise<T> | T): Promise<T> => {
      if (!sideActive || ref !== sideRef) throw new SessionScopeSupersededError()
      sideWriterScopes.push(ref.sideSessionId)
      return await task()
    },
    withScopeWriter: async <T,>(scope: LiveSessionScope, task: () => Promise<T> | T): Promise<T> => {
      if (!sideActive || scope !== sideScope) throw new SessionScopeSupersededError()
      sideWriterScopes.push(scope.sessionId)
      return await task()
    },
    read: () => sideActive ? { activity: sideActivity } : undefined,
    captureOwnerToken: () => sideActive ? sideSubject : undefined,
    isOwnerTokenCurrent: (token: unknown) => sideActive && token === sideSubject,
    restoreDraft: (ref: typeof sideRef, text: string) => {
      restores.push({ side: ref.sideSessionId, text })
      return 'merged' as const
    },
    setDraft: (_ref: typeof sideRef, text: string) => { app.setEditorText(text) },
  }
  const runtimeSurface: SubmissionRuntimeSurface = {
    withWriter: async (_scope, task) => task(),
    withPromptAdmission: async (_scope, _line, task) => task(),
    isDisposed: () => false,
    isScopeCurrent: (scope: LiveSessionScope) => scopeAuthority.isCurrent(scope),
    isSideCurrent: side => sideSurface.isRefCurrent(side as typeof sideRef),
    mergeDraftIntoEditor: (text) => {
      const merged = mergeDraft(app.getDraft(), text)
      app.setEditorText(merged)
      return merged === text
    },
    restoreStaleDraftIntoEditor: (text) => {
      const merged = mergeDraft(app.getDraft(), text)
      app.setEditorText(merged)
      return merged === text ? 'merged-verbatim' : 'merged'
    },
    consumeDraftAttachments: (text) => { consumeReferencedAttachments(text, images, files) },
    markDispatch: () => {},
    prepareSubmissionFeedback: () => {},
    settleLocalSubmission: () => {},
    settleSubmitAck: () => {},
    notify: (message) => { notices.push({ text: message, kind: 'error' }) },
    refuseByTransitionFence: (text) => { app.setEditorText(mergeDraft(app.getDraft(), text)) },
    prepareMessage: async (text, requestId) => preparePrompt('main-1', text, { images, files }, requestId),
    prepareSideMessage: async (side, text, requestId) => {
      sidePrepareCalls.push(`${side.sideSessionId}:${text}`)
      return await preparePrompt(side.sideSessionId, text, { images, files }, requestId)
    },
    withSideWriter: (side, task) => sideSurface.withSideWriter(side as typeof sideRef, task),
    prompt: async (sessionId, message, options) => {
      prompts.push({ source: 'runtime', sessionId, message })
      options?.onAccepted?.('accepted-1')
      return { kind: 'committed', value: undefined }
    },
  }
  const submissionRuntime = bindSubmissionRuntime({ surface: runtimeSurface })
  const claimOf = (parsed: { name: string }) => parsed.name === 'compact'
    ? { claimed: true as const, attachments: false }
    : undefined
  const command = {
    wasAdvertisedClaim: () => false,
    hostClaimOf: claimOf,
    hostOriginClaimOf: claimOf,
    hostCatalogResolves: (name: string) => name === 'compact',
    clientClaimsLine: (parsed: { name: string } | undefined) =>
      parsed?.name === 'export' || parsed?.name === 'transcript',
    isSkillWrapperName: () => false,
    isSkillInvocation: () => false,
    withCommandDelivery: <T,>(_delivery: unknown, run: () => T): T => run(),
    takeCommandDraftDisposition: () => undefined,
    clientCommands: {
      get: () => undefined,
      execute: async ({ line }: { line: string }) => {
        const name = line.trim().replace(/^\//, '').split(/\s+/)[0] ?? ''
        return { commandId: `cmd-${name}`, result: { kind: 'success' as const, text: 'requested' } }
      },
    },
  }
  let controller: ReturnType<typeof createSubmissionController<typeof mainAgent>> | undefined
  const deps: SubmissionControllerDeps<typeof mainAgent> = {
    app: () => app,
    diag,
    signal: new AbortController().signal,
    isCleanedUp: () => false,
    logError: () => {},
    liveAgent: () => options.noMainAgent === true ? undefined : mainAgent,
    ownership: {
      generation: () => core.generation(),
      captureSubject: () => core.subject(),
      transitionPending: () => false,
      awaitTransitionSettled: async () => {},
      beginNavigationIntent: () => () => {},
      soleNavigationIntentPending: () => false,
    },
    scope: {
      captureLive: () => scopeAuthority.captureLive(),
      isCurrent: (scope: LiveSessionScope) => scopeAuthority.isCurrent(scope),
      requireLive: () => scopeAuthority.captureLive()!,
    },
    session: {
      ensureSession: async () => {},
      trackSettlementWork: () => {},
    },
    submissionRuntime,
    command: command as never,
    backend: {
      hostFile: { canonicalizeMentions: async (_scope: unknown, text: string) => text } as never,
      pendingInputReader: {
        snapshot: (sessionId: string) => sessionId === 'side-1'
          ? { running: sideActivity === 'running', items: queueItems }
          : { running: false, items: [] },
      },
      sessionWriter: {
        prompt: async (sessionId: string, message: unknown, mode: string, options?: { onAccepted?: (id?: string) => void }) => {
          prompts.push({ source: 'writer', sessionId, message, mode })
          options?.onAccepted?.('accepted-steer')
          return { kind: 'committed', value: undefined }
        },
        updateQueue: async (sessionId: string, id: string, operation: unknown) => {
          queueUpdates.push({ sessionId, id, operation })
          queueItems = queueItems.filter(item => item.id !== id)
          return { kind: 'committed', value: undefined }
        },
        cancel: async (sessionId: string) => {
          cancels.push(sessionId)
          return { kind: 'committed', value: undefined }
        },
      } as never,
      hostCommand: {
        execute: async (request: { sessionId: string; line: string; attachments: readonly unknown[] }) => {
          hostCommands.push(request)
          return { kind: 'committed' as const, matched: true }
        },
      } as never,
    },
    drafts: { images, files },
    status: { sessionCwd: () => '/side' },
    surface: { refreshPendingInput: () => {} },
    submissionPresentation: { snapshot: () => undefined },
    viewer: { isViewing: () => false },
    sideSurface: sideSurface as never,
    extensions: {
      findContribution: () => undefined,
      handlerFor: () => undefined,
      commandIdFor: () => 'cmd',
      recordHealthRef: () => ({ slot: 'command', id: 'x', owner: 'test' }) as never,
      recordError: () => {},
      clearError: () => {},
    },
    artifacts: { start: (name: 'export' | 'transcript', agent: { session: { id: string } }) => {
      artifactsSaved.push({ name, sessionId: agent.session.id })
    } },
    shell: {
      isAvailable: () => true,
      capturePlacement: () => app.captureLocalShellPlacement(),
      run: (text: string, _ackToken: number | undefined, _endWrite: () => void, placement: UserShellPresentationPlacement) => { shellRuns.push({ text, placement }) },
      interrupt: () => { shellInterrupts.push(1) },
      cancelRun: () => false,
    },
    supportsLocalShellCards: true,
    supportsTuiBuiltinUi: true,
    retainsStaleDraftRestore: true,
    model: { selected: { get current() { return undefined } } },
    image: { attachments: () => undefined as never, llm: () => undefined as never },
    tuiSettings: undefined,
    captureMatches: (subject: unknown) => core.isSubjectCurrent(subject as never),
    ownerWasReplaced: (subject: unknown) => core.subjectAuthority.ownerReplaced(subject as never),
    direct: { withPromptAdmission: async (_agent: unknown, _hasImages: boolean, task: () => Promise<unknown> | unknown) => task() },
    requestExit: () => {},
    isPlanActive: () => false,
    prepareTransport: async (text: string, requestId: string) => {
      mainPrepareCalls.push(text)
      return await preparePrompt('main-1', text, { images, files }, requestId)
    },
    prepareSideTransport: async (sideSessionId: string, text: string, requestId: string) => {
      sidePrepareCalls.push(`${sideSessionId}:${text}`)
      return await preparePrompt(sideSessionId, text, { images, files }, requestId)
    },
    pendingPastedPath: () => false,
    ensureSession: async () => {},
    activateFirstSession: () => { throw new Error('Side must not activate Main first session') },
    capturePendingFirstActivation: () => undefined,
    isFirstActivationPending: () => false,
    isFirstOwnerDegraded: () => false,
  } as unknown as SubmissionControllerDeps<typeof mainAgent>
  controller = createSubmissionController(deps)
  return {
    app,
    controller,
    prompts,
    queueUpdates,
    cancels,
    sideWriterScopes,
    mainWriterScopes,
    mainPrepareCalls,
    sidePrepareCalls,
    restores,
    shellRuns,
    shellInterrupts,
    hostCommands,
    artifactsSaved,
    setSideActivity: (activity: 'idle' | 'running') => { sideActivity = activity },
    setQueueItems: (items: typeof queueItems) => { queueItems = items },
    setSideActive: (active: boolean) => { sideActive = active },
  }
}

async function waitFor(predicate: () => boolean, label = 'condition'): Promise<void> {
  const deadline = Date.now() + 2000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

test('Side normal submit and busy steer target sideSessionId through the Side writer and Side preparation', async () => {
  const h = harness()
  h.controller.submit('hello side')
  await waitFor(() => h.prompts.length === 1, 'Side normal submit prompt')
  assert.equal(h.prompts[0]?.source, 'runtime')
  assert.equal(h.prompts[0]?.sessionId, 'side-1')
  assert.ok(h.sideWriterScopes.length >= 1 && h.sideWriterScopes.every(scope => scope === 'side-1'))
  assert.equal(h.sidePrepareCalls[0], 'side-1:hello side')
  assert.deepEqual(h.mainPrepareCalls, [], 'Side submission never prepares for Main')
  assert.deepEqual(h.mainWriterScopes, [])

  h.setSideActivity('running')
  h.controller.steer('steer side', { consumeDraft: false })
  await waitFor(() => h.prompts.length === 2, 'Side busy steer prompt')
  assert.equal(h.prompts[1]?.source, 'writer')
  assert.equal(h.prompts[1]?.sessionId, 'side-1')
  assert.equal(h.prompts[1]?.mode, 'steer')
  assert.ok(h.sideWriterScopes.every(scope => scope === 'side-1'))
  assert.ok(h.sideWriterScopes.length >= 2)
  assert.deepEqual(h.mainWriterScopes, [])
  assert.deepEqual(h.mainPrepareCalls, [])
})

test('Side submit succeeds without a main live agent (locked companion)', async () => {
  const h = harness({ noMainAgent: true })
  h.controller.submit('hello locked side')
  await waitFor(() => h.prompts.length === 1, 'locked companion Side submit prompt')
  assert.equal(h.prompts[0]?.sessionId, 'side-1')
  assert.equal(h.sidePrepareCalls[0], 'side-1:hello locked side')
  assert.ok(h.sideWriterScopes.length >= 1 && h.sideWriterScopes.every(scope => scope === 'side-1'))
  assert.deepEqual(h.mainPrepareCalls, [])
  assert.deepEqual(h.mainWriterScopes, [])
})

test('Side dequeue pulls the Side queue into the Side draft and writes the Side queue only', async () => {
  const h = harness()
  h.setQueueItems([{ id: 'q1', placement: 'queued', content: [{ type: 'text', text: 'queued side text' }] }])
  h.controller.dequeue()
  await waitFor(() => h.app.getDraft() === 'queued side text', 'Side queue recall draft')
  assert.deepEqual(h.queueUpdates, [{ sessionId: 'side-1', id: 'q1', operation: { kind: 'remove' } }])
  assert.deepEqual(h.sideWriterScopes, ['side-1'])
  assert.deepEqual(h.mainWriterScopes, [])
  assert.equal(h.app.getDraft(), 'queued side text')
  assert.equal(h.app.mainDraft(), '', 'Main parked draft is untouched')
})

test('Side ! shell captures its Side placement and interrupt routes to the local shell owner', async () => {
  const h = harness()
  h.controller.submit('!echo side')
  await waitFor(() => h.shellRuns.length === 1, 'Side local shell run')
  assert.equal(h.shellRuns[0]?.text, '!echo side')
  assert.equal(h.shellRuns[0]?.placement.sideSessionId, 'side-1')
  h.controller.abortLocalShell()
  assert.equal(h.shellInterrupts.length, 1)
  assert.equal(h.app.getSideDraft('side-1'), '')
})

test('Side /compact Host command dispatches sideSessionId under the Side writer', async () => {
  const h = harness()
  h.controller.submit('/compact')
  await waitFor(() => h.hostCommands.length === 1, 'Side Host /compact dispatch')
  assert.equal(h.hostCommands[0]?.sessionId, 'side-1')
  assert.equal(h.hostCommands[0]?.line, '/compact')
  assert.ok(h.sideWriterScopes.length >= 1 && h.sideWriterScopes.every(scope => scope === 'side-1'))
  assert.deepEqual(h.mainWriterScopes, [])
  assert.deepEqual(h.mainPrepareCalls, [])
})

test('Side /export and /transcript post-command saves capture the Side agent session', async () => {
  const h = harness()
  h.controller.submit('/export')
  await waitFor(() => h.artifactsSaved.length === 1, 'Side /export post-save hook')
  assert.deepEqual(h.artifactsSaved[0], { name: 'export', sessionId: 'side-1' })
  h.controller.submit('/transcript')
  await waitFor(() => h.artifactsSaved.length === 2, 'Side /transcript post-save hook')
  assert.deepEqual(h.artifactsSaved[1], { name: 'transcript', sessionId: 'side-1' })
  assert.deepEqual(h.mainWriterScopes, [])
})
