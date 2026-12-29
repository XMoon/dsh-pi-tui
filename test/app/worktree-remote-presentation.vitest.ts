/**
 * P4-B Remote Worktree presentation, command authority, ordered admission
 * and archived-cleanup observation.
 *
 * The first case uses the REAL runner-remote-presentation fixture (no
 * installed worktreeUi Host service or optional /remote package): Worktree
 * stays completely absent, `/worktree` is not advertised, and a bare
 * `/worktree` is refused locally before any Session is created.
 *
 * The ordered-write witness uses the real SubmissionController + real
 * SessionScopeAuthority; the archived cleanup case uses the real
 * SessionBrowserReadOwner + real WorkspaceArchiveObservation + the real
 * Inspector projection view builder.
 *
 * @module @xmoon76/dsh-pi-tui/app/worktree-remote-presentation.test
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { parseCommand, type CommandDefinition, type CommandResult } from '@deepseek-ai/dsh-commands'
import { TuiApp } from '../../src/tui-app.ts'
import { worktreeBranchLabel } from '../../src/app/worktree/controller.ts'
import { createSubmissionController, type SubmissionControllerDeps, type SubmissionAgentLike } from '../../src/app/submission/controller.ts'
import { createClientCommandRegistry, type ClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { createSessionOwnershipCore } from '../../src/app/session/ownership-core.ts'
import { createSessionScopeAuthority, SessionScopeSupersededError, type SessionScope } from '../../src/app/session/scope.ts'
import { createSessionBrowserReadOwner, type SessionBrowserWorktreeCleanupPort } from '../../src/app/command/session-browser-read.ts'
import type {
  SessionBrowserPanelHandle,
  SessionBrowserPresentation,
  SessionBrowserReadSnapshot,
} from '../../src/app/command/session-browser-presentation.ts'
import { SessionBrowserViewOwner } from '../../src/app/command/session-browser-view-owner.ts'
import { WorkspaceArchiveObservation } from '../../src/app/session/workspace-archive-observation.ts'
import type { SessionWorkspaceFactsPort, WorkspaceFactsFrame, WorkspaceFactsHandle } from '../../src/runtime/session-workspace-facts-port.ts'
import type { SessionInspectorSource, SessionInspectorReadResult, SessionWorkspaceFact } from '../../src/runtime/session-workspace-facts-port.ts'
import type { SessionContentSearchFrame, SessionSummary } from '../../src/runtime/session-reader-port.ts'
import type { WorktreeCleanup, WorktreeReadOutcome } from '../../src/runtime/worktree-port.ts'
import type { SessionInspectorData } from '../../src/runtime/session-inspector-projection.ts'
import { buildSessionInspectorView } from '../../src/tui/presentation/session-inspector-view.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { DraftFileStore } from '../../src/client/media/attachment/file-draft.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { waitFor } from '../support/remote-application-fixture.ts'
import {
  mountedEditor,
  mountRemoteRunner,
  patchHostSessionCreate,
} from '../support/runner-remote-presentation-fixture.ts'
import { waitUntil } from '../support/tsp-runner-harness.ts'
import { classifyCommandLine, IMMEDIATE_SESSIONLESS_COMMANDS, LOCAL_COMMANDS, READ_ONLY_LOCAL_COMMANDS, SESSIONLESS_COMMANDS } from '../../src/domain/command/policy.ts'
import { registerWorktreeCommand } from '../../src/tui/commands/worktree.ts'
import { tspBuiltinAvailability } from '../../src/app/command/tsp-capability.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const strip = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '')

test('ordinary Remote composition keeps Worktree absent and refuses bare /worktree before creating a Session', { timeout: 90_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = await mountRemoteRunner(life)
  try {
    const app = fixture.runnerApp() as unknown as { commandCompletionsForTest(): readonly { readonly name: string }[] }
    const editor = mountedEditor(fixture)
    assert.equal(app.commandCompletionsForTest().some(command => command.name === 'worktree'), false,
      '/worktree must not be advertised without the live Host capability')
    const before = strip(fixture.vt.getViewport().join('\n'))
    assert.equal(before.includes('Worktree'), false, 'no Worktree Dock row paints by default')

    let creates = 0
    patchHostSessionCreate(life, fixture.host, () => { creates += 1 })
    editor.setDraft('/worktree')
    editor.submitDraft()
    await waitFor('the local /worktree refusal notice', () =>
      strip(fixture.vt.getViewport().join('\n')).includes('Worktree is unavailable for the current session'), 20_000)
    assert.equal(creates, 0, 'bare /worktree must not create a Session')
    assert.equal(strip(fixture.vt.getViewport().join('\n')).includes('New Worktree'), false)
  } finally {
    await fixture.dispose()
  }
})

test('worktree command policy, classified facts, handler and TSP admission stay exact', () => {
  assert.equal(SESSIONLESS_COMMANDS.has('worktree'), true)
  assert.equal(LOCAL_COMMANDS.has('worktree'), true)
  assert.equal(READ_ONLY_LOCAL_COMMANDS.has('worktree'), true)
  assert.equal(IMMEDIATE_SESSIONLESS_COMMANDS.has('worktree'), false)
  assert.equal(worktreeBranchLabel(null), 'HEAD')
  assert.equal(worktreeBranchLabel('refs/heads/main'), 'main')
  assert.equal(worktreeBranchLabel('refs/remotes/origin/topic'), 'origin/topic')
  assert.equal(worktreeBranchLabel('legacy-short'), 'legacy-short')

  const registry: ClientCommandRegistry = createClientCommandRegistry(parseCommand)
  const calls: string[] = []
  let available = true
  registerWorktreeCommand({
    registerTuiCommand: (spec) => {
      registry.register({
        name: spec.name,
        description: spec.description,
        ...(spec.input === undefined ? {} : { input: spec.input }),
        handler: spec.handler as CommandDefinition['handler'],
      } as CommandDefinition)
    },
    runner: {
      worktreeAvailable: () => available,
      openWorktree: () => {
        calls.push('open')
        return { kind: 'success' }
      },
    },
  })
  assert.equal(registry.claimsLine({ name: 'worktree', rawInput: '' }), true)
  assert.equal(registry.claimsLine({ name: 'worktree', rawInput: 'extra' }), false)
  const command = registry.get('worktree')!
  assert.deepEqual(command.handler({ name: 'worktree', rawInput: '' } as never), { kind: 'success' })
  assert.deepEqual(calls, ['open'])
  available = false
  assert.deepEqual(command.handler({ name: 'worktree', rawInput: '' } as never), {
    kind: 'error',
    text: 'Worktree is unavailable for the current session',
  })
  assert.deepEqual(command.handler({ name: 'worktree', rawInput: ' extra' } as never), {
    kind: 'error',
    text: 'The /worktree command does not accept arguments.',
  })
  // Classifier fact checks; the real Client command registry composition with
  // a genuine Host /worktree claim and a same-name skill wrapper is covered in
  // command-catalog.vitest.ts.
  assert.equal(classifyCommandLine({
    hostOriginClaim: { claimed: true, attachments: false },
    tuiCommand: true,
    extensionCommand: false,
    skillInvocation: false,
  }).kind, 'host-command')
  // A same-name skill invocation stays a skill invocation, never /worktree.
  assert.equal(classifyCommandLine({
    hostOriginClaim: undefined,
    tuiCommand: false,
    extensionCommand: false,
    skillInvocation: true,
  }).kind, 'skill-invocation')
  // The TSP renderer has no native Worktree UI: its generic refusal applies.
  assert.deepEqual(tspBuiltinAvailability(
    { kind: 'client-command', source: 'tui' },
    'worktree',
    { modelPicker: true, sessionBrowser: true, taskCenter: true },
    '',
  ), { kind: 'unsupported' })
})

test('an interactive child viewer keeps literal /worktree as the child prompt with zero parent submit', async () => {
  const vt = new VirtualTerminal(80, 24)
  let parentSubmits = 0
  const childSubmits: string[] = []
  const app = new TuiApp(vt, {
    onSubmit: () => { parentSubmits += 1 },
    onExit: () => {},
    onSubagentSubmit: (request) => { childSubmits.push(request.text) },
  })
  app.start()
  startedApps.add(app)
  await vt.waitForRender()
  app.setViewerMode({
    parentSessionId: 'session-main',
    childSessionId: 'child-1',
    label: 'research',
    mode: 'continuable',
    activity: 'inactive',
  })
  vt.sendInput('/worktree')
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.deepEqual(childSubmits, ['/worktree'], 'the child receives the literal prompt')
  assert.equal(parentSubmits, 0, 'the parent submit path is never touched')
})

interface OrderedHarness {
  readonly controller: ReturnType<typeof createSubmissionController<SubmissionAgentLike>>
  readonly scope: () => ReturnType<ReturnType<typeof createSessionScopeAuthority>['captureLive']>
  readonly authority: ReturnType<typeof createSessionScopeAuthority>
  readonly core: ReturnType<typeof createSessionOwnershipCore>
  readonly notices: Array<{ readonly text: string; readonly kind: string }>
  readonly order: string[]
  readonly setPrepareTransport: (fn: (text: string) => Promise<unknown>) => void
  readonly composer: { text: string; notices: Array<{ readonly text: string; readonly kind: string }> }
}

function createOrderedHarness(): OrderedHarness {
  const order: string[] = []
  const notices: Array<{ readonly text: string; readonly kind: string }> = []
  const composer = {
    text: '',
    notices,
    getDraft: () => composer.text,
    getAllLiveDrafts: () => composer.text === '' ? [] : [composer.text],
    setDraft: (text: string) => { composer.text = text },
    setEditorText: (text: string) => { composer.text = text },
    insertIntoEditor: (text: string) => { composer.text += text },
    notify: (text: string, kind: 'info' | 'error' = 'info') => { notices.push({ text, kind }) },
    setSubmitPending: () => {},
  }
  const registry = createClientCommandRegistry(parseCommand)
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  const agent: SubmissionAgentLike = { status: 'idle', session: { id: 'main-1' }, options: {} }
  const core = createSessionOwnershipCore({ isSurfaceDisposed: () => false, resetForGeneration: () => {} })
  core.setCurrentOwner(agent as never, agent.session.id)
  const authority = createSessionScopeAuthority({
    current: () => ({
      sessionId: core.currentSessionId(),
      generation: core.generation(),
      subject: core.subject() as never,
    }),
    isSubjectCurrent: subject => core.isSubjectCurrent(subject as never),
  })
  let prepareTransport: (text: string) => Promise<unknown> = async () => ({ role: 'user', text: 'ok' })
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
    liveAgent: () => agent,
    ownership: {
      generation: () => core.generation(),
      captureSubject: () => core.captureSubject(),
      transitionPending: () => false,
      awaitTransitionSettled: async () => {},
      beginNavigationIntent: () => () => {},
      soleNavigationIntentPending: () => false,
    },
    scope: {
      captureLive: () => authority.captureLive(),
      isCurrent: (scope: never) => authority.isCurrent(scope),
      requireLive: () => {
        const scope = authority.captureLive()
        if (scope === undefined) throw new Error('no live scope')
        return scope
      },
    },
    session: {
      ensureSession: async () => {},
      trackSettlementWork: () => {},
    },
    submissionRuntime: {
      withWriter: async (_scope: unknown, task: () => Promise<unknown>) => await task(),
      submitPrompt: async () => {
        order.push('submit-dispatch')
      },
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
    prepareTransport: (text: string) => prepareTransport(text),
  }
  const controller = createSubmissionController(new Proxy(deps, {
    get: (target, key) => (key in target ? target[key as string] : deepInert),
  }) as unknown as SubmissionControllerDeps<SubmissionAgentLike>)
  return {
    controller,
    scope: () => authority.captureLive(),
    authority,
    core,
    notices,
    order,
    setPrepareTransport: fn => { prepareTransport = fn },
    composer,
  }
}

test('withOrderedSessionWrite reserves the FIFO turn synchronously, serializes a concurrent first submit, and releases on rejection/supersession', async () => {
  const h = createOrderedHarness()
  const scope = h.scope()
  assert.ok(scope !== undefined)
  let releaseOrdered!: () => void
  const orderedGate = new Promise<void>(resolve => { releaseOrdered = resolve })
  let entered!: () => void
  const orderedEntered = new Promise<void>(resolve => { entered = resolve })
  const ordered = h.controller.withOrderedSessionWrite(scope, async () => {
    h.order.push('ordered-start')
    entered()
    await orderedGate
    h.order.push('ordered-end')
    return 'ordered-done'
  })
  await orderedEntered
  h.composer.text = 'concurrent submit'
  h.controller.submit('concurrent submit')
  await Promise.resolve()
  await new Promise<void>(resolve => { setImmediate(resolve) })
  assert.equal(h.order.includes('submit-dispatch'), false,
    'the first submit must wait behind the reserved ordered turn')
  releaseOrdered()
  assert.equal(await ordered, 'ordered-done')
  await waitUntil('the queued submit starts after the ordered turn', () => h.order.includes('submit-dispatch'))
  assert.ok(h.order.indexOf('ordered-end') < h.order.indexOf('submit-dispatch'),
    'the ordered write settled before the concurrent submit dispatched')

  await assert.rejects(
    h.controller.withOrderedSessionWrite(scope, async () => { throw new Error('boom') }),
    /boom/u,
  )
  assert.equal(await h.controller.withOrderedSessionWrite(scope, async () => 'after-rejection'), 'after-rejection',
    'a rejected ordered write releases the FIFO tail cleanly')

  const stale = h.scope()!
  h.core.bumpGeneration()
  await assert.rejects(
    h.controller.withOrderedSessionWrite(stale, async () => 'never'),
    SessionScopeSupersededError,
  )
})

const CURRENT = 'session-current'
const ARCHIVED_B = 'session-archived-b'
const ARCHIVED_C = 'session-archived-c'
const WORKSPACE: SessionWorkspaceFact = {
  workspaceId: 'ws-a',
  path: '/ws',
  title: 'Workspace',
  sessionIds: [CURRENT, ARCHIVED_B, ARCHIVED_C],
}

interface ScriptedFacts {
  readonly port: SessionWorkspaceFactsPort
  readonly push: (frame: WorkspaceFactsFrame) => void
}

function scriptedWorkspaceFacts(): ScriptedFacts {
  let currentGeneration: object = {}
  let currentHandle: (WorkspaceFactsHandle & { push(frame: WorkspaceFactsFrame): void }) | undefined
  const makeHandle = (signal?: AbortSignal) => {
    const queue: WorkspaceFactsFrame[] = []
    let resolveNext: ((result: IteratorResult<WorkspaceFactsFrame>) => void) | undefined
    let ended = false
    const end = (): void => {
      if (ended) return
      ended = true
      queue.length = 0
      resolveNext?.({ done: true, value: undefined })
      resolveNext = undefined
    }
    const handle: WorkspaceFactsHandle & { push(frame: WorkspaceFactsFrame): void } = {
      push: (frame) => {
        if (ended) return
        if (resolveNext !== undefined) {
          const resolve = resolveNext
          resolveNext = undefined
          resolve({ done: false, value: frame })
        } else queue.push(frame)
      },
      isCurrent: () => !ended,
      dispose: end,
      async *[Symbol.asyncIterator](): AsyncIterator<WorkspaceFactsFrame> {
        while (!ended) {
          if (signal?.aborted === true) return
          const next = queue.shift()
          if (next !== undefined) { yield next; continue }
          const result = await new Promise<IteratorResult<WorkspaceFactsFrame>>(resolve => { resolveNext = resolve })
          if (ended || result.done === true) return
          yield result.value
        }
      },
    }
    return handle
  }
  const port: SessionWorkspaceFactsPort = {
    readActivity: async () => [],
    observeActivity: () => ({
      setRoster: () => {}, getSnapshot: () => ({ rosterRevision: 0, revision: 0, facts: [] }),
      subscribe: () => () => {}, dispose: () => {},
    }),
    followWorkspaces: (signal) => {
      currentHandle = makeHandle(signal)
      return currentHandle
    },
    observeConnectionGeneration: () => () => {},
    connectionGeneration: () => currentGeneration,
  }
  return {
    port,
    push: (frame) => {
      currentHandle?.push({ ...frame, transportGeneration: currentGeneration })
    },
  }
}

class InspectorProbe {
  readonly reads: Array<{ readonly sessionId: string; readonly resolve: (result: SessionInspectorReadResult) => void }> = []
  open(sessionId: string): SessionInspectorSource {
    return {
      read: (signal: AbortSignal) => new Promise<SessionInspectorReadResult>((resolve) => {
        if (signal.aborted) throw new Error('aborted inspector probe read')
        this.reads.push({ sessionId, resolve })
      }),
      dispose: () => {},
    }
  }
}

class CleanupProbe implements SessionBrowserWorktreeCleanupPort {
  availableFlag = true
  available(): boolean {
    return this.availableFlag
  }
  readonly reads: Array<{
    readonly sessionId: string
    readonly revision: number | null
    readonly resolve: (outcome: WorktreeReadOutcome<WorktreeCleanup | null>) => void
  }> = []
  private readonly listeners = new Set<() => void>()
  read(sessionId: string, revision: number | null): Promise<WorktreeReadOutcome<WorktreeCleanup | null>> {
    return new Promise((resolve) => {
      this.reads.push({ sessionId, revision, resolve })
    })
  }
  subscribeInvalidation(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  invalidate(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

test('archived Inspector cleanup observes the selected Session without blocking its exact read and discards stale waits on selection/unarchive', async (t) => {
  const facts = scriptedWorkspaceFacts()
  const inspector = new InspectorProbe()
  const cleanup = new CleanupProbe()
  const observationController = new AbortController()
  const diag = createDiag({ stderrLevel: 'off' })
  const observation = new WorkspaceArchiveObservation({ facts: facts.port, signal: observationController.signal, diag })
  observation.start()
  const view = new SessionBrowserViewOwner()
  view.setFilter('show')
  const snapshots: SessionBrowserReadSnapshot[] = []
  let request: import('../../src/app/command/session-browser-presentation.ts').SessionBrowserPanelRequest | undefined
  const presentation: SessionBrowserPresentation = {
    open: (openRequest) => {
      request = openRequest
      const handle: SessionBrowserPanelHandle = {
        isDisposed: () => false,
        setSnapshot: snapshot => { snapshots.push(snapshot) },
        close: () => {},
      }
      return handle
    },
    notify: () => {},
  }
  const factsPort: SessionWorkspaceFactsPort = {
    ...facts.port,
    openInspector: sessionId => inspector.open(sessionId),
  }
  const owner = createSessionBrowserReadOwner({
    reader: {
      list: async () => [
        { id: CURRENT, updatedAt: 1, createdAt: 1, cwd: '/ws', live: false },
        { id: ARCHIVED_B, updatedAt: 1, createdAt: 1, cwd: '/ws', live: false },
        { id: ARCHIVED_C, updatedAt: 1, createdAt: 1, cwd: '/ws', live: false },
      ] as SessionSummary[],
      projectionBatch: async () => new Map(),
      searchStream: async function* (): AsyncIterable<SessionContentSearchFrame> {
        yield { type: 'done', available: true, hasMore: false, complete: true } as SessionContentSearchFrame
      },
      blank: () => undefined,
      measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
    },
    presentation,
    captureSubject: () => ({
      subject: { currentSessionId: CURRENT, currentCwd: '/ws', isCurrent: () => true },
      scope: { sessionId: CURRENT } as unknown as SessionScope,
    }),
    diag,
    sessionId: () => CURRENT,
    sessionWorkspaceFacts: factsPort,
    workspaceArchive: observation,
    sessionBrowserView: view,
    worktreeCleanup: cleanup,
  })
  t.onTestFinished(() => {
    observationController.abort()
    owner.dispose()
    observation.dispose()
    diag.dispose()
  })
  owner.open()
  await waitUntil('the roster opens', () => snapshots.at(-1)?.rows.some(row => row.id === ARCHIVED_B) === true)
  facts.push({
    type: 'baseline',
    items: [WORKSPACE],
    archivedSessionIds: [ARCHIVED_B, ARCHIVED_C],
    pinnedSessionIds: [],
  })
  await waitUntil('archive facts settle', () => snapshots.at(-1)?.rows.find(row => row.id === ARCHIVED_B)?.archive === 'archived')

  // Select archived B: both the official Inspector read AND the independent
  // cleanup read start; the Inspector must not wait for the cleanup wait.
  request!.onInspectorSelection?.({ sessionId: ARCHIVED_B, origin: 'browse' })
  await waitUntil('Inspector and cleanup reads start', () => inspector.reads.length === 1 && cleanup.reads.length === 1)
  assert.equal(cleanup.reads[0]!.sessionId, ARCHIVED_B)
  assert.equal(cleanup.reads[0]!.revision, null)
  assert.equal(snapshots.at(-1)?.worktreeCleanup?.state, 'loading')
  inspector.reads[0]!.resolve({
    kind: 'ready',
    data: {
      sessionId: ARCHIVED_B,
      asOfSeq: 1,
      worktree: { branch: 'feature/b', from: 'refs/heads/main' },
    } satisfies SessionInspectorData,
  })
  await waitUntil('the exact Inspector read commits while cleanup is still loading', () =>
    snapshots.at(-1)?.inspector?.state === 'ready' && snapshots.at(-1)?.worktreeCleanup?.state === 'loading')

  // A scheduled cleanup starts ONE revision wait in a microtask.
  cleanup.reads[0]!.resolve({ kind: 'ok', value: { revision: 7, status: 'scheduled' } })
  await waitUntil('the scheduled cleanup state publishes before its revision wait settles', () =>
    snapshots.at(-1)?.worktreeCleanup?.state === 'ready'
    && snapshots.at(-1)?.worktreeCleanup?.status === 'scheduled')
  await waitUntil('the cleanup revision wait starts', () => cleanup.reads.length === 2)
  assert.deepEqual([cleanup.reads[1]!.sessionId, cleanup.reads[1]!.revision], [ARCHIVED_B, 7])

  // Selection change retires B's wait: B's late result must never paint over C.
  request!.onInspectorSelection?.({ sessionId: ARCHIVED_C, origin: 'browse' })
  await waitUntil('selection C starts its own Inspector and cleanup reads', () =>
    inspector.reads.length === 2
    && cleanup.reads.length === 3
    && cleanup.reads[2]!.sessionId === ARCHIVED_C)
  inspector.reads[1]!.resolve({
    kind: 'ready',
    data: { sessionId: ARCHIVED_C, asOfSeq: 2, worktree: { branch: 'feature/c', from: null } },
  })
  cleanup.reads[1]!.resolve({ kind: 'ok', value: { revision: 7, status: 'removed' } })
  await waitUntil('C exact cut commits', () => snapshots.at(-1)?.inspector?.sessionId === ARCHIVED_C)
  assert.notEqual(snapshots.at(-1)?.worktreeCleanup?.sessionId, ARCHIVED_B,
    'the stale B cleanup wait is discarded')
  cleanup.reads[2]!.resolve({ kind: 'ok', value: { revision: 8, status: 'retained' } })
  await waitUntil('C cleanup commits', () =>
    snapshots.at(-1)?.worktreeCleanup?.sessionId === ARCHIVED_C && snapshots.at(-1)?.worktreeCleanup?.status === 'retained')

  // Unarchive retires the observation and its wait.
  facts.push({ type: 'archived', archivedSessionIds: [ARCHIVED_B] })
  await waitUntil('unarchive clears the cleanup observation', () => snapshots.at(-1)?.worktreeCleanup === undefined)

  // Capability invalidation restarts an available archived observation; a
  // subsequent unavailability clears it.
  request!.onInspectorSelection?.({ sessionId: ARCHIVED_B, origin: 'browse' })
  await waitUntil('B Inspector and cleanup restart after selection', () =>
    inspector.reads.length === 3 && cleanup.reads.at(-1)?.sessionId === ARCHIVED_B)
  cleanup.invalidate()
  await waitUntil('capability invalidation starts a fresh read', () => cleanup.reads.length >= 5)
  cleanup.availableFlag = false
  cleanup.invalidate()
  await waitUntil('unavailable capability clears cleanup', () => snapshots.at(-1)?.worktreeCleanup === undefined)

  // PiTUI-only Inspector facts render Worktree/Base and archived cleanup;
  // the TSP/compact default never opts into those facts.
  const row = snapshots.at(-1)!.rows.find(entry => entry.id === ARCHIVED_B)!
  const data: SessionInspectorData = {
    sessionId: ARCHIVED_B,
    asOfSeq: 1,
    worktree: { branch: 'feature/b', from: null },
  }
  const piView = buildSessionInspectorView({
    row,
    fact: undefined,
    inspector: { sessionId: ARCHIVED_B, state: 'ready', data, refreshing: false },
    workspaces: [],
    workspaceBaselineProven: true,
    currentSessionId: CURRENT,
    showWorktree: true,
    worktreeCleanup: { sessionId: ARCHIVED_B, state: 'ready', status: 'removed' },
  })
  const workspaceFacts = piView.groups.find(group => group.id === 'workspace')!.facts
  assert.equal(workspaceFacts.find(entry => entry.label === 'Worktree')?.value, 'feature/b')
  assert.equal(workspaceFacts.find(entry => entry.label === 'Base')?.value, 'HEAD')
  assert.equal(workspaceFacts.find(entry => entry.label === 'Worktree cleanup')?.value, 'Removed')
  const tspView = buildSessionInspectorView({
    row,
    fact: undefined,
    inspector: { sessionId: ARCHIVED_B, state: 'ready', data, refreshing: false },
    workspaces: [],
    workspaceBaselineProven: true,
    currentSessionId: CURRENT,
  })
  assert.equal(tspView.groups.find(group => group.id === 'workspace')!.facts.some(entry => entry.label === 'Worktree'), false)
})
