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
import { WorktreeController, WORKTREE_UI_MODULE, worktreeBranchLabel } from '../../src/app/worktree/controller.ts'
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
import type { InspectorInvalidation } from '../../src/runtime/session-workspace-facts-port.ts'
import type { SessionContentSearchFrame, SessionSummary } from '../../src/runtime/session-reader-port.ts'
import type {
  WorktreeActionOutcome,
  WorktreeBases,
  WorktreeCleanup,
  WorktreeFollowHandle,
  WorktreePort,
  WorktreeReadOutcome,
  WorktreeUiState,
} from '../../src/runtime/worktree-port.ts'
import type { PluginManagerPort } from '../../src/runtime/plugin-manager-port.ts'
import { RemotePluginManagerPort, type RemotePluginManagerSource } from '../../src/runtime/remote/plugin-manager-remote.ts'
import type { BundleInfo, PluginEntryId, PluginInfo } from '@deepseek-ai/dsh-plugin-manager'
import type { LiveSessionScope } from '../../src/app/session/scope.ts'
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

const WORKTREE_UI_STATE: WorktreeUiState = {
  directory: '/repo',
  checkout: { state: 'ready', checkout: { branch: 'main', commit: 'abc1234' } },
  worktree: {
    editable: true,
    namePrefix: 'wt-',
    request: null,
    created: null,
    creation: null,
    failure: null,
    missing: null,
    restoration: null,
    waiting: null,
    blocker: null,
  },
}

const WORKTREE_BASES: WorktreeBases = {
  current: { ref: 'refs/heads/main', name: 'main' },
  defaults: [],
  local: [],
  remotes: [],
}

class PresentationFollow implements WorktreeFollowHandle {
  private disposed = false
  private wake: (() => void) | undefined

  constructor(
    private readonly initialState: WorktreeUiState,
    signal?: AbortSignal,
  ) {
    signal?.addEventListener('abort', () => { this.dispose() }, { once: true })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<WorktreeUiState> {
    if (this.disposed) return
    yield this.initialState
    while (!this.disposed) {
      await new Promise<void>((resolve) => { this.wake = resolve })
    }
  }
}

class PresentationWorktreePort implements WorktreePort {
  readonly calls: Array<{ readonly method: string; readonly args: readonly unknown[] }> = []
  private readonly follows: PresentationFollow[] = []
  private availableFlag = true

  available(): boolean {
    return this.availableFlag
  }
  follow(_sessionId: string, signal?: AbortSignal): WorktreeFollowHandle {
    this.calls.push({ method: 'follow', args: [] })
    const handle = new PresentationFollow(WORKTREE_UI_STATE, signal)
    this.follows.push(handle)
    return handle
  }
  async revisit(): Promise<WorktreeReadOutcome<WorktreeUiState | null>> {
    this.calls.push({ method: 'revisit', args: [] })
    return { kind: 'ok', value: null }
  }
  async worktreeBases(_sessionId: string, query: string): Promise<WorktreeReadOutcome<WorktreeBases>> {
    this.calls.push({ method: 'worktreeBases', args: [query] })
    return { kind: 'ok', value: WORKTREE_BASES }
  }
  async requestWorktree(sessionId: string, from: string | null, name: string | null): Promise<WorktreeActionOutcome> {
    this.calls.push({ method: 'requestWorktree', args: [sessionId, from, name] })
    return { kind: 'committed' }
  }
  async cancelWorktree(sessionId: string): Promise<WorktreeActionOutcome> {
    this.calls.push({ method: 'cancelWorktree', args: [sessionId] })
    return { kind: 'committed' }
  }
  async stopCreation(sessionId: string): Promise<WorktreeActionOutcome> {
    this.calls.push({ method: 'stopCreation', args: [sessionId] })
    return { kind: 'committed' }
  }
  async retryWorktree(sessionId: string, fetch: boolean): Promise<WorktreeActionOutcome> {
    this.calls.push({ method: 'retryWorktree', args: [sessionId, fetch] })
    return { kind: 'committed' }
  }
  async restoreWorktree(sessionId: string): Promise<WorktreeActionOutcome> {
    this.calls.push({ method: 'restoreWorktree', args: [sessionId] })
    return { kind: 'committed' }
  }
  async continueInProject(sessionId: string): Promise<WorktreeActionOutcome> {
    this.calls.push({ method: 'continueInProject', args: [sessionId] })
    return { kind: 'committed' }
  }
  async worktreeCleanup(): Promise<WorktreeReadOutcome<WorktreeCleanup | null>> {
    this.calls.push({ method: 'worktreeCleanup', args: [] })
    return { kind: 'ok', value: null }
  }
  dispose(): void {
    for (const follow of this.follows) follow.dispose()
  }
}

function mountWorktreePresentation(
  vt: VirtualTerminal,
  options: {
    readonly onSubmit?: (text: string) => void
    readonly onSubagentSubmit?: (request: { readonly text: string }) => void
    readonly pluginManager?: PluginManagerPort
  } = {},
): {
  readonly app: TuiApp
  readonly controller: WorktreeController
  readonly port: PresentationWorktreePort
  readonly registry: ClientCommandRegistry
  readonly notifications: Array<{ readonly message: string; readonly level: string }>
  readonly errors: Array<{ readonly label: string; readonly error: unknown }>
  readonly flags: { side: boolean; viewing: boolean }
  readonly setSide: (active: boolean) => void
  readonly setViewing: (active: boolean) => void
  readonly commandOpens: () => number
} {
  const port = new PresentationWorktreePort()
  const flags = { side: false, viewing: false }
  const notifications: Array<{ readonly message: string; readonly level: string }> = []
  const errors: Array<{ readonly label: string; readonly error: unknown }> = []
  const viewerListeners = new Set<() => void>()
  const sideListeners = new Set<() => void>()
  const ownershipListeners = new Set<() => void>()
  const generation = { id: 1 }
  const pluginRows = [{ entryId: 'worktree-ui', moduleName: WORKTREE_UI_MODULE, enabled: true, fiberPhase: 'active' }]
  const pluginManager = options.pluginManager ?? {
    snapshot: async () => ({
      bundles: [],
      plugins: pluginRows,
      registries: { registry: null, fallbackRegistries: [], resolved: null },
      exemptions: [],
      exemptionWarnings: [],
    }),
    readPluginRows: async () => pluginRows,
    subscribeInvalidation: () => () => {},
  } as unknown as PluginManagerPort
  const controller = new WorktreeController({
    port,
    pluginManager,
    connectionGeneration: {
      getSnapshot: () => generation,
      subscribe: () => () => {},
    },
    captureMainSessionId: () => 'main-1',
    observeMainBinding: (_sessionId, listener) => {
      listener()
      return () => {}
    },
    isMainBindingOpen: () => true,
    captureScope: () => ({ sessionId: 'main-1' }) as unknown as LiveSessionScope,
    isScopeCurrent: () => true,
    captureTransportToken: () => ({ session: 'main-1' }),
    isTransportTokenCurrent: () => true,
    isViewing: () => flags.viewing,
    isSideActive: () => flags.side,
    subscribeOwnership: (listener) => {
      ownershipListeners.add(listener)
      return () => { ownershipListeners.delete(listener) }
    },
    subscribeViewer: (listener) => {
      viewerListeners.add(listener)
      return () => { viewerListeners.delete(listener) }
    },
    subscribeSide: (listener) => {
      sideListeners.add(listener)
      return () => { sideListeners.delete(listener) }
    },
    withWriter: async (_scope, task) => await task(),
    withOrderedSessionWrite: async (_scope, task) => await task(),
    beginClientWrite: () => () => {},
    runOwned: (label, task) => {
      const pending = task()
      pending.catch((error: unknown) => { errors.push({ label, error }) })
    },
    notify: (message, level = 'info') => { notifications.push({ message, level }) },
    refreshCompletions: () => {},
    isCleanedUp: () => false,
  })
  const registry = createClientCommandRegistry(parseCommand)
  let opened = 0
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
      worktreeAvailable: () => controller.isAdvertisedAvailable(),
      openWorktree: () => {
        opened += 1
        return controller.openEntry()
      },
    },
  })
  const app = new TuiApp(vt, {
    onSubmit: (text) => { options.onSubmit?.(text) },
    onExit: () => {},
    onOpenWorktree: () => { controller.openEntry() },
    ...(options.onSubagentSubmit === undefined ? {} : { onSubagentSubmit: options.onSubagentSubmit }),
  })
  app.attachWorktreeController(controller)
  app.start()
  startedApps.add(app)
  const notify = (listeners: Set<() => void>): void => {
    for (const listener of [...listeners]) listener()
  }
  return {
    app,
    controller,
    port,
    registry,
    notifications,
    errors,
    flags,
    setSide: (active) => {
      flags.side = active
      notify(sideListeners)
    },
    setViewing: (active) => {
      flags.viewing = active
      notify(viewerListeners)
    },
    commandOpens: () => opened,
  }
}

function worktreeRemotePort(): {
  readonly port: RemotePluginManagerPort
  readonly calls: string[]
  setRows(rows: PluginInfo[]): void
  emitChanged(): void
} {
  let rows: PluginInfo[] = [{
    entryId: 'worktree-ui' as PluginEntryId,
    moduleName: WORKTREE_UI_MODULE,
    enabled: true,
    fiberPhase: 'active',
    patchId: 'worktree-ui',
  }]
  const calls: string[] = []
  const changedListeners = new Set<() => void>()
  const ok = <T>(value: T): { readonly ok: true; readonly value: T } => ({ ok: true, value })
  const source = {
    pluginManager: {
      listBundles: async () => {
        calls.push('listBundles')
        return ok([] as BundleInfo[])
      },
      listPlugins: async () => {
        calls.push('listPlugins')
        return ok(rows)
      },
      registries: async () => {
        calls.push('registries')
        return ok({ registry: null, fallbackRegistries: [], resolved: null })
      },
      listVersionExemptions: async () => {
        calls.push('listVersionExemptions')
        return ok({ exemptions: {}, warnings: [] })
      },
    },
    $on: (event: string, listener: (...args: unknown[]) => void) => {
      if (event !== 'plugin-manager/changed') return () => {}
      const typed = listener as () => void
      changedListeners.add(typed)
      return () => { changedListeners.delete(typed) }
    },
  } as unknown as RemotePluginManagerSource
  const generationSnapshot = { id: 1 }
  const generation = { getSnapshot: () => generationSnapshot, subscribe: () => () => {} }
  return {
    port: new RemotePluginManagerPort(source, generation),
    calls,
    setRows: (next) => { rows = next },
    emitChanged: () => { for (const listener of [...changedListeners]) listener() },
  }
}

test('Worktree capability probes over the real Remote adapter read only plugin rows and withdraw on invalidation', { timeout: 30_000 }, async () => {
  const vt = new VirtualTerminal(80, 24)
  const remote = worktreeRemotePort()
  const h = mountWorktreePresentation(vt, { pluginManager: remote.port })
  await waitFor('the initial probe advertises Worktree from live plugin rows', () =>
    h.controller.isAdvertisedAvailable()
    && strip(vt.getViewport().join('\n')).includes('New Worktree [Alt+G]'), 20_000)
  assert.deepEqual(remote.calls, ['listPlugins'])
  assert.equal(h.controller.openEntry().kind, 'success')
  await waitFor('the Worktree overlay opens on the proven capability', () => h.controller.isOverlayOpen(), 20_000)

  remote.setRows([{
    entryId: 'worktree-ui' as PluginEntryId,
    moduleName: WORKTREE_UI_MODULE,
    enabled: false,
    fiberPhase: 'failed',
    patchId: 'worktree-ui',
  }])
  remote.emitChanged()
  await waitFor('an invalidation reprobes only plugin rows and withdraws the actionable overlay', () =>
    !h.controller.isAdvertisedAvailable() && !h.controller.isOverlayOpen(), 20_000)
  assert.deepEqual(remote.calls, ['listPlugins', 'listPlugins'],
    'each capability probe reads plugin rows only; no bundle, registry or exemption RPC runs')
  await waitFor('the withdrawn Dock row disappears from the painted frame', () =>
    !strip(vt.getViewport().join('\n')).includes('New Worktree [Alt+G]'), 20_000)
})

test('an interactive child viewer keeps literal /worktree as the child prompt with zero Worktree RPC', async () => {
  const vt = new VirtualTerminal(80, 24)
  let parentSubmits = 0
  const childSubmits: string[] = []
  let harness: ReturnType<typeof mountWorktreePresentation> | undefined
  harness = mountWorktreePresentation(vt, {
    onSubmit: (text) => {
      parentSubmits += 1
      if (text.trim() === '/worktree') {
        harness?.registry.get('worktree')?.handler({ name: 'worktree', rawInput: '' } as never)
      }
    },
    onSubagentSubmit: (request) => { childSubmits.push(request.text) },
  })
  await waitFor('the real Worktree Dock paints over the real controller', () =>
    harness!.controller.isAdvertisedAvailable()
    && strip(vt.getViewport().join('\n')).includes('New Worktree [Alt+G]'), 20_000)
  assert.equal(harness.registry.get('worktree')?.description, 'Manage Main Session worktree')
  harness.app.setViewerMode({
    parentSessionId: 'session-main',
    childSessionId: 'child-1',
    label: 'research',
    mode: 'continuable',
    activity: 'inactive',
  })
  harness.setViewing(true)
  vt.sendInput('/worktree')
  await vt.waitForRender()
  vt.sendInput('\r')
  await vt.waitForRender()
  assert.deepEqual(childSubmits, ['/worktree'], 'the child receives the literal prompt')
  assert.equal(parentSubmits, 0, 'the parent submit path is never touched')
  assert.equal(harness.commandOpens(), 0, 'the real /worktree command is never invoked')
  assert.equal(harness.controller.isOverlayOpen(), false, 'no Worktree overlay opens during child input')
  const actionRpc = harness.port.calls.filter(call =>
    ['requestWorktree', 'cancelWorktree', 'stopCreation', 'retryWorktree', 'restoreWorktree', 'continueInProject']
      .includes(call.method))
  assert.deepEqual(actionRpc, [], 'interactive child input performs zero Worktree RPCs')
  assert.equal(harness.notifications.some(entry => entry.message.includes('Worktree is unavailable')), false)
  assert.deepEqual(harness.errors, [])
})

test('Side and read-only viewer refuse bare /worktree locally without opening the overlay', async () => {
  const vt = new VirtualTerminal(80, 24)
  const h = mountWorktreePresentation(vt)
  await waitFor('the real Worktree Dock paints before refusal checks', () =>
    h.controller.isAdvertisedAvailable()
    && strip(vt.getViewport().join('\n')).includes('New Worktree [Alt+G]'), 20_000)
  const command = h.registry.get('worktree')!
  h.setSide(true)
  await waitFor('Side withdraws the Worktree Dock', () => !h.controller.isAdvertisedAvailable(), 5_000)
  assert.deepEqual(command.handler({ name: 'worktree', rawInput: '' } as never), {
    kind: 'error',
    text: 'Worktree is unavailable for the current session',
  }, 'bare /worktree is refused locally while Side is active')
  assert.equal(h.controller.isOverlayOpen(), false)
  h.setSide(false)
  await waitFor('leaving Side restores the Worktree Dock', () => h.controller.isAdvertisedAvailable(), 5_000)

  h.app.setViewerMode({
    parentSessionId: 'main-1',
    childSessionId: 'child-readonly',
    label: 'research',
    mode: 'one-shot',
    activity: 'inactive',
  })
  h.setViewing(true)
  await waitFor('read-only viewer withdraws the Worktree Dock', () => !h.controller.isAdvertisedAvailable(), 5_000)
  assert.deepEqual(command.handler({ name: 'worktree', rawInput: '' } as never), {
    kind: 'error',
    text: 'Worktree is unavailable for the current session',
  }, 'bare /worktree is refused locally in a read-only viewer')
  assert.equal(h.controller.isOverlayOpen(), false)
  assert.equal(h.port.calls.some(call => call.method === 'worktreeBases'), false,
    'refused bare /worktree performs no Worktree RPC')
  assert.deepEqual(h.errors, [])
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
  try {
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
  } finally {
    releaseOrdered()
    await ordered.catch(() => {})
  }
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
  private readonly invalidators = new Map<string, (reason: InspectorInvalidation) => void>()
  open(sessionId: string, onInvalidated: (reason: InspectorInvalidation) => void): SessionInspectorSource {
    this.invalidators.set(sessionId, onInvalidated)
    return {
      read: (signal: AbortSignal) => new Promise<SessionInspectorReadResult>((resolve, reject) => {
        if (signal.aborted) {
          reject(new Error('aborted inspector probe read'))
          return
        }
        this.reads.push({ sessionId, resolve })
        signal.addEventListener('abort', () => reject(new Error('aborted inspector probe read')), { once: true })
      }),
      dispose: () => {},
    }
  }
  invalidate(sessionId: string, reason: InspectorInvalidation = 'source-replaced'): void {
    this.invalidators.get(sessionId)?.(reason)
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
    openInspector: (sessionId, onInvalidated) => inspector.open(sessionId, onInvalidated),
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

  // Restoring the capability restarts the observation; source-replaced revokes
  // the in-flight cleanup wait and starts a fresh exact observation.
  cleanup.availableFlag = true
  cleanup.invalidate()
  await waitUntil('restoring capability starts a B cleanup read', () => cleanup.reads.length >= 6)
  cleanup.reads[5]!.resolve({ kind: 'ok', value: { revision: 11, status: 'scheduled' } })
  await waitUntil('the scheduled cleanup waits on revision 11', () =>
    cleanup.reads.length >= 7 && cleanup.reads[6]!.sessionId === ARCHIVED_B && cleanup.reads[6]!.revision === 11)
  inspector.invalidate(ARCHIVED_B, 'source-replaced')
  await waitUntil('source replacement starts a fresh cleanup observation', () =>
    cleanup.reads.length >= 8
    && cleanup.reads[7]!.sessionId === ARCHIVED_B
    && cleanup.reads[7]!.revision === null)
  cleanup.reads[6]!.resolve({ kind: 'ok', value: { revision: 11, status: 'removed' } })
  await new Promise<void>(resolve => { setImmediate(resolve) })
  assert.notEqual(snapshots.at(-1)?.worktreeCleanup?.status, 'removed',
    'the superseded revision wait never paints its late Removed result')
  assert.equal(snapshots.at(-1)?.worktreeCleanup?.state, 'loading')
  await waitUntil('source replacement restarts the exact Inspector read', () => inspector.reads.length >= 4)
  inspector.reads[3]!.resolve({
    kind: 'ready',
    data: { sessionId: ARCHIVED_B, asOfSeq: 3, worktree: { branch: 'feature/b', from: null } },
  })
  cleanup.reads[7]!.resolve({ kind: 'ok', value: { revision: 12, status: 'scheduled' } })
  await waitUntil('the fresh cleanup observation waits on revision 12', () =>
    cleanup.reads.length >= 9 && cleanup.reads[8]!.sessionId === ARCHIVED_B && cleanup.reads[8]!.revision === 12)
  assert.equal(snapshots.at(-1)?.worktreeCleanup?.status, 'scheduled')
  cleanup.reads[8]!.resolve({ kind: 'ok', value: { revision: 12, status: 'removed' } })
  await waitUntil('the fresh cleanup wait settles Removed', () =>
    snapshots.at(-1)?.worktreeCleanup?.status === 'removed')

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
