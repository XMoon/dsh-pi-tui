/**
 * P4-B Fullscreen Worktree Dock + managed overlay geometry/pointer regression.
 *
 * The mounted path is the real TuiApp + TuiAltScreen + VirtualTerminal + real
 * DockWorktree + real WorktreePanel + real WorktreeController over a narrow
 * WorktreePort stand-in (the Host boundary input); every pointer step is a
 * REAL SGR press/release/wheel sequence delivered to the terminal.
 *
 * @module @xmoon76/dsh-pi-tui/app/worktree-fullscreen-mouse.test
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { TuiApp } from '../../src/tui-app.ts'
import { DockWorktree } from '../../src/tui/worktree/dock-worktree.ts'
import { worktreeOverlayGeometry } from '../../src/tui/worktree/worktree-panel.ts'
import { WorktreeController, WORKTREE_UI_MODULE } from '../../src/app/worktree/controller.ts'
import type { PluginManagerPort } from '../../src/runtime/plugin-manager-port.ts'
import type {
  WorktreeActionOutcome,
  WorktreeBases,
  WorktreeCleanup,
  WorktreeFollowHandle,
  WorktreePort,
  WorktreeReadOutcome,
  WorktreeUiState,
} from '../../src/runtime/worktree-port.ts'
import type { LiveSessionScope } from '../../src/app/session/scope.ts'
import { TranscriptFolder } from '../../src/transcript.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const strip = (text: string): string => stripTerminalSequences(text)

function baseWorktree(overrides: Partial<WorktreeUiState['worktree']> = {}): WorktreeUiState['worktree'] {
  return {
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
    ...overrides,
  }
}

function stateOf(overrides: {
  readonly worktree?: Partial<WorktreeUiState['worktree']>
  readonly checkout?: WorktreeUiState['checkout']
} = {}): WorktreeUiState {
  const worktree = baseWorktree(overrides.worktree)
  return {
    directory: '/repo',
    checkout: overrides.checkout ?? { state: 'ready', checkout: { branch: 'main', commit: 'abc1234' } },
    worktree,
  }
}

const BASES: WorktreeBases = {
  current: { ref: 'refs/heads/main', name: 'main' },
  defaults: [{ ref: 'refs/remotes/origin/main', name: 'origin/main', remote: 'origin' }],
  local: [
    { ref: 'refs/heads/work-a', name: 'work-a' },
    { ref: 'refs/heads/work-b', name: 'work-b' },
  ],
  remotes: [{ name: 'origin', repository: 'owner/repo', branches: [{ ref: 'refs/remotes/origin/topic', name: 'origin/topic' }] }],
}

class FakeFollow implements WorktreeFollowHandle {
  private readonly queue: WorktreeUiState[]
  private waiters: Array<() => void> = []
  private disposed = false
  private readonly signal: AbortSignal | undefined
  constructor(initial: WorktreeUiState, signal?: AbortSignal) {
    this.queue = [initial]
    this.signal = signal
    signal?.addEventListener('abort', () => { this.dispose() }, { once: true })
  }
  push(state: WorktreeUiState): void {
    if (this.disposed) return
    this.queue.push(state)
    this.wake()
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.wake()
  }
  private wake(): void {
    const waiters = this.waiters.splice(0)
    for (const wake of waiters) wake()
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<WorktreeUiState> {
    for (;;) {
      const next = this.queue.shift()
      if (next !== undefined) {
        yield next
        continue
      }
      if (this.disposed || this.signal?.aborted === true) return
      await new Promise<void>(resolve => { this.waiters.push(resolve) })
    }
  }
}

class FakeWorktreePort implements WorktreePort {
  availableFlag = true
  follows: FakeFollow[] = []
  calls: Array<{ readonly method: string; readonly args: readonly unknown[] }> = []
  initialState: WorktreeUiState
  constructor(initialState: WorktreeUiState) {
    this.initialState = initialState
  }
  available(): boolean { return this.availableFlag }
  follow(_sessionId: string, signal?: AbortSignal): WorktreeFollowHandle {
    const follow = new FakeFollow(this.initialState, signal)
    this.follows.push(follow)
    return follow
  }
  async revisit(): Promise<WorktreeReadOutcome<WorktreeUiState | null>> {
    this.calls.push({ method: 'revisit', args: [] })
    return { kind: 'ok', value: null }
  }
  async worktreeBases(sessionId: string, query: string): Promise<WorktreeReadOutcome<WorktreeBases>> {
    this.calls.push({ method: 'worktreeBases', args: [sessionId, query] })
    return { kind: 'ok', value: BASES }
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
    return { kind: 'ok', value: null }
  }
  dispose(): void {
    for (const follow of this.follows) follow.dispose()
  }
}

interface HarnessOptions {
  readonly columns?: number
  readonly rows?: number
  readonly initialState?: WorktreeUiState
  readonly imagePreview?: DraftImageStore
}

interface WorktreeHarness {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly controller: WorktreeController
  readonly port: FakeWorktreePort
  readonly flags: { viewing: boolean; side: boolean; bindingOpen: boolean }
  readonly errors: Array<{ readonly label: string; readonly error: unknown }>
  readonly notifications: Array<{ readonly message: string; readonly level: string }>
  readonly pushState: (state: WorktreeUiState, options?: { readonly render?: boolean }) => Promise<void>
  readonly switchSession: (sessionId: string) => void
  readonly waitFor: (predicate: () => boolean, label?: string) => Promise<void>
  readonly rows: () => string[]
  readonly cell: (needle: string) => { readonly row: number; readonly x: number }
  readonly click: (at: { readonly row: number; readonly x: number }) => void
  readonly press: (at: { readonly row: number; readonly x: number }) => void
  readonly release: (at: { readonly row: number; readonly x: number }) => void
  readonly notifyViewing: () => void
  readonly notifySide: () => void
}

async function startHarness(options: HarnessOptions = {}): Promise<WorktreeHarness> {
  const vt = new VirtualTerminal(options.columns ?? 100, options.rows ?? 30)
  const initial = options.initialState ?? stateOf()
  const port = new FakeWorktreePort(initial)
  const flags = { viewing: false, side: false, bindingOpen: true }
  const errors: Array<{ readonly label: string; readonly error: unknown }> = []
  const notifications: Array<{ readonly message: string; readonly level: string }> = []
  const pluginListeners = new Set<() => void>()
  const generationListeners = new Set<() => void>()
  const viewerListeners = new Set<() => void>()
  const sideListeners = new Set<() => void>()
  const ownershipListeners = new Set<() => void>()
  const generation = { current: { id: 1 } as object }
  let mainSessionId = 'main-1'
  let token = { session: mainSessionId }
  let scope = { sessionId: mainSessionId } as unknown as LiveSessionScope
  const bindingListeners = new Set<() => void>()
  const pluginRows = [{
    entryId: 'worktree-ui',
    moduleName: WORKTREE_UI_MODULE,
    enabled: true,
    fiberPhase: 'active',
  }]
  const pluginManager = {
    snapshot: async () => ({
      bundles: [],
      plugins: pluginRows,
      registries: { registry: null, fallbackRegistries: [], resolved: null },
      exemptions: [],
      exemptionWarnings: [],
    }),
    readPluginRows: async () => pluginRows,
    subscribeInvalidation: (listener: () => void) => {
      pluginListeners.add(listener)
      return () => { pluginListeners.delete(listener) }
    },
  } as unknown as PluginManagerPort
  let controller: WorktreeController | undefined
  const appOptions: ConstructorParameters<typeof TuiApp>[2] = options.imagePreview === undefined
    ? {}
    : {
        draftImagePreviewSource: { values: () => options.imagePreview!.values() },
        draftImagePreviewLiveDraft: read => options.imagePreview!.setLiveDraftTextSource(read),
        draftImagePreviewReserve: text => options.imagePreview!.pinReferenced(text),
        draftImagePreviewUndo: {
          registerUndoOwner: (owner, retireDraftImage) => options.imagePreview!.registerUndoOwner(owner, retireDraftImage),
          releaseUndoForOwner: owner => options.imagePreview!.releaseUndoForOwner(owner),
          reconcileUndoOwner: (owner, placeholders) => options.imagePreview!.reconcileUndoOwner(owner, placeholders),
        },
        imageTheme: { fallbackColor: text => text },
      }
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onOpenWorktree: () => { controller?.openEntry() },
  }, appOptions)
  controller = new WorktreeController({
    port,
    pluginManager,
    connectionGeneration: {
      getSnapshot: () => generation.current,
      subscribe: (listener) => {
        generationListeners.add(listener)
        return () => { generationListeners.delete(listener) }
      },
    },
    captureMainSessionId: () => mainSessionId,
    observeMainBinding: (_sessionId, listener) => {
      bindingListeners.add(listener)
      listener()
      return () => { bindingListeners.delete(listener) }
    },
    isMainBindingOpen: () => flags.bindingOpen,
    captureScope: () => scope,
    isScopeCurrent: () => true,
    captureTransportToken: () => token,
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
  app.attachWorktreeController(controller)
  app.start()
  startedApps.add(app)
  app.setFullscreen(true)
  await vt.waitForRender()
  const rows = (): string[] => vt.getViewport().map(strip)
  const waitFor = async (predicate: () => boolean, label = 'condition'): Promise<void> => {
    const deadline = Date.now() + 4000
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}:\n${rows().join('\n')}`)
      await vt.waitForRender()
      if (!predicate()) await new Promise(resolve => setTimeout(resolve, 4))
    }
  }
  await waitFor(() => rows().some(line => line.includes('New Worktree')), 'the Worktree Dock row')
  const cell = (needle: string): { row: number; x: number } => {
    const lines = rows()
    for (let row = lines.length - 1; row >= 0; row -= 1) {
      const index = lines[row]!.indexOf(needle)
      if (index >= 0) return { row, x: index }
    }
    throw new Error(`${needle} is not painted:\n${lines.join('\n')}`)
  }
  const press = (at: { row: number; x: number }): void => {
    vt.sendInput(`\x1b[<0;${at.x + 1};${at.row + 1}M`)
  }
  const release = (at: { row: number; x: number }): void => {
    vt.sendInput(`\x1b[<0;${at.x + 1};${at.row + 1}m`)
  }
  const click = (at: { row: number; x: number }): void => {
    press(at)
    release(at)
  }
  const notify = (listeners: Set<() => void>): void => {
    for (const listener of [...listeners]) listener()
  }
  return {
    vt,
    app,
    controller,
    port,
    flags,
    errors,
    notifications,
    pushState: async (state, pushOptions = {}) => {
      const follow = port.follows.at(-1)
      assert.ok(follow !== undefined, 'a live follow handle exists')
      follow.push(state)
      await new Promise(resolve => setTimeout(resolve, 0))
      if (pushOptions.render !== false) await vt.waitForRender()
    },
    switchSession: (sessionId) => {
      mainSessionId = sessionId
      token = { session: sessionId }
      scope = { sessionId } as unknown as LiveSessionScope
      notify(ownershipListeners)
    },
    waitFor,
    rows,
    cell,
    click,
    press,
    release,
    notifyViewing: () => notify(viewerListeners),
    notifySide: () => notify(sideListeners),
  }
}

test('a fullscreen Dock click opens the real Worktree overlay and the pointer journey requests the worktree', async () => {
  const h = await startHarness()
  const dockAction = h.cell('New Worktree [Alt+G]')
  h.click({ row: dockAction.row, x: dockAction.x + 2 })
  await h.waitFor(() => h.rows().some(line => line.includes('Enable Worktree')), 'the Setup overlay')
  assert.equal(h.controller.isOverlayOpen(), true)
  const debugApp = h.app as unknown as {
    readonly dockOverlays: { worktreePanelForTest(): { readonly focused: boolean } | undefined }
    readonly overlayBroker: { hasFocusedOverlay(): boolean }
  }
  assert.equal(debugApp.dockOverlays.worktreePanelForTest()?.focused, true, 'the mounted Worktree panel owns physical focus')
  assert.equal(debugApp.overlayBroker.hasFocusedOverlay(), true, 'the Worktree overlay owns logical focus')

  const baseRow = h.cell('Base main')
  h.click({ row: baseRow.row, x: baseRow.x + 1 })
  await h.waitFor(() => h.rows().some(line => line.includes('Local branches')), 'the Base subpage')
  const branch = h.cell('work-b')
  h.click({ row: branch.row, x: branch.x + 1 })
  await h.waitFor(() => h.rows().some(line => line.includes('Base work-b')), 'the selected base in Setup')
  const nameRow = h.cell('Name Automatic')
  h.click({ row: nameRow.row, x: nameRow.x + 1 })
  await h.waitFor(() => h.rows().some(line => line.includes('Apply [Enter]')), 'the Name subpage')
  h.vt.sendInput('feat/demo')
  await h.waitFor(() => h.rows().some(line => line.includes('feat/demo')), 'the typed name input')
  const apply = h.cell('Apply [Enter]')
  h.click({ row: apply.row, x: apply.x + 1 })
  await h.waitFor(() => h.rows().some(line => line.includes('Name feat/demo')), 'the local name draft')
  const enable = h.cell('Enable Worktree')
  h.click({ row: enable.row, x: enable.x + 1 })
  await h.waitFor(() => !h.controller.isOverlayOpen() && !h.rows().some(line => line.includes('Enable Worktree')),
    'the accepted request auto-closes the overlay')
  assert.deepEqual(h.port.calls.find(call => call.method === 'requestWorktree')?.args,
    ['main-1', 'refs/heads/work-b', 'feat/demo'])

  await h.pushState(stateOf({ worktree: { request: { from: 'refs/heads/work-b', name: 'feat/demo' } } }))
  await h.waitFor(() => h.rows().some(line => line.includes('Worktree Requested · work-b')), 'the Requested Dock row')
  assert.deepEqual(h.errors, [])
})

test('Change name & retry keeps its Name subpage visible across a follow update and runs request then retry', async () => {
  const waitingFailure = stateOf({
    worktree: {
      editable: true,
      request: { from: 'refs/heads/main', name: 'p4b-collision' },
      waiting: 'creation',
      failure: {
        branch: 'p4b-collision',
        from: null,
        fetch: false,
        phase: 'prepare',
        message: 'worktree branch already exists: p4b-collision',
        exists: true,
      },
    },
  })
  const h = await startHarness()
  await h.pushState(waitingFailure)
  await h.waitFor(() => h.rows().some(line => line.includes('Worktree · Failed')), 'Failed Dock state')
  const manage = h.cell('Manage')
  h.click({ row: manage.row, x: manage.x + 1 })
  await h.waitFor(() => h.rows().some(line => line.includes('Change name & retry')), 'Failed overlay page')
  const change = h.cell('Change name & retry')
  h.click({ row: change.row, x: change.x + 2 })
  await h.waitFor(() => h.rows().some(line => line.includes('Apply [Enter]')), 'rename-retry Name subpage')
  assert.ok(h.rows().some(line => line.includes('p4b-collision')), 'Name input is prefilled with the failed request name')
  // A follow frame for the same failed state must not reset the rename-retry page.
  await h.pushState(waitingFailure)
  assert.ok(h.rows().some(line => line.includes('Apply [Enter]')), 'follow update keeps the Name subpage')
  assert.ok(h.rows().some(line => line.includes('p4b-collision')), 'follow update keeps the prefilled name')
  const apply = h.cell('Apply [Enter]')
  h.click({ row: apply.row, x: apply.x + 2 })
  await h.waitFor(() => h.port.calls.some(call => call.method === 'retryWorktree'), 'rename-retry calls Host retry')
  const actionCalls = h.port.calls.filter(call => call.method === 'requestWorktree' || call.method === 'retryWorktree')
  assert.deepEqual(actionCalls.map(call => call.method), ['requestWorktree', 'retryWorktree'])
  assert.deepEqual(actionCalls[0]!.args, ['main-1', 'refs/heads/main', 'p4b-collision'])
  assert.deepEqual(actionCalls[1]!.args, ['main-1', true])
  assert.deepEqual(h.errors, [])
})

test('clicking inside Name and Base search inputs positions their caret at the clicked column', async () => {
  const waitingFailure = stateOf({
    worktree: {
      editable: true,
      request: { from: 'refs/heads/main', name: 'p4b-collision' },
      waiting: 'creation',
      failure: {
        branch: 'p4b-collision',
        from: null,
        fetch: false,
        phase: 'prepare',
        message: 'worktree branch already exists: p4b-collision',
        exists: true,
      },
    },
  })
  const h = await startHarness()
  await h.pushState(waitingFailure)
  await h.waitFor(() => h.rows().some(line => line.includes('Worktree · Failed')), 'Failed Dock state')
  const manage = h.cell('Manage')
  h.click({ row: manage.row, x: manage.x + 1 })
  await h.waitFor(() => h.rows().some(line => line.includes('Change name & retry')), 'Failed overlay page')
  const change = h.cell('Change name & retry')
  h.click({ row: change.row, x: change.x + 2 })
  await h.waitFor(() => h.rows().some(line => line.includes('Apply [Enter]')), 'rename-retry Name subpage')
  const nameText = h.cell('p4b-collision')
  h.click({ row: nameText.row, x: nameText.x + 3 })
  h.vt.sendInput('X')
  await h.waitFor(() => h.rows().some(line => line.includes('p4bX-collision')),
    'Name click placed the caret after p4b before typing')
  assert.deepEqual(h.errors, [])
  disposeStartedApps()

  const baseHarness = await startHarness()
  const dock = baseHarness.cell('New Worktree [Alt+G]')
  baseHarness.click({ row: dock.row, x: dock.x + 2 })
  await baseHarness.waitFor(() => baseHarness.rows().some(line => line.includes('Base main')), 'Setup overlay')
  const baseRow = baseHarness.cell('Base main')
  baseHarness.click({ row: baseRow.row, x: baseRow.x + 2 })
  await baseHarness.waitFor(() => baseHarness.rows().some(line => line.includes('Search: ')), 'Base search page')
  baseHarness.vt.sendInput('work')
  await baseHarness.waitFor(() => baseHarness.rows().some(line => line.includes('Search: work')), 'Base query typed')
  const query = baseHarness.cell('work')
  baseHarness.click({ row: query.row, x: query.x + 2 })
  baseHarness.vt.sendInput('X')
  await baseHarness.waitFor(() => baseHarness.rows().some(line => line.includes('Search: woXrk')),
    'Base search click placed the caret between wo and rk')
  assert.deepEqual(baseHarness.errors, [])
  disposeStartedApps()
})

test('short terminals keep the Worktree primary action painted and reject hidden row activation', async () => {
  const waitingFailure = stateOf({
    worktree: {
      editable: true,
      request: { from: 'refs/heads/main', name: 'p4b-collision' },
      waiting: 'creation',
      failure: {
        branch: 'p4b-collision',
        from: null,
        fetch: false,
        phase: 'prepare',
        message: 'worktree branch already exists: p4b-collision',
        exists: true,
      },
    },
  })
  for (const rows of [8, 7, 6, 5] as const) {
    const h = await startHarness({ columns: 72, rows })
    const dock = h.cell('New Worktree [Alt+G]')
    h.click({ row: dock.row, x: dock.x + 2 })
    await h.waitFor(() => h.rows().some(line => line.includes('Enable Worktree')), `rows=${rows}: Enable Worktree painted`)
    const frame = h.rows()
    assert.ok(frame.some(line => line.includes('╰')), `rows=${rows}: overlay frame bottom border stays visible`)
    if (rows >= 6) {
      assert.ok(frame.some(line => line.includes('Esc close')), `rows=${rows}: Esc close action stays painted`)
    }
    h.vt.sendInput('\r')
    await h.waitFor(() => h.port.calls.some(call => call.method === 'requestWorktree'),
      `rows=${rows}: Enter activates the painted primary action`)
    assert.deepEqual(h.errors, [])
    disposeStartedApps()
  }

  const failed = await startHarness({ columns: 72, rows: 8 })
  await failed.pushState(waitingFailure)
  await failed.waitFor(() => failed.rows().some(line => line.includes('Worktree · Failed')), 'short Failed Dock')
  const manage = failed.cell('Manage')
  failed.click({ row: manage.row, x: manage.x + 1 })
  await failed.waitFor(() => failed.rows().some(line => line.includes('Change name & retry')), 'short Failed overlay')
  assert.equal(failed.rows().some(line => line.trim().startsWith('Close') || line.includes('  Close ')), false,
    'the fourth action row is not painted at rows=8')
  for (let step = 0; step < 5; step += 1) failed.vt.sendInput('\x1b[B')
  await failed.vt.waitForRender()
  failed.vt.sendInput('\r')
  await failed.waitFor(() => failed.port.calls.some(call => call.method === 'cancelWorktree'),
    'arrow selection stops on the painted Continue without Worktree row, not hidden Close')
  assert.deepEqual(failed.errors, [])
  disposeStartedApps()

  const blockedState = stateOf({
    worktree: {
      editable: true,
      request: { from: 'refs/heads/main', name: null },
      blocker: 'outside-writable-root',
    },
  })
  const blocked = await startHarness({ columns: 72, rows: 6 })
  await blocked.pushState(blockedState)
  await blocked.waitFor(() => blocked.rows().some(line => line.includes('Worktree Requested')), 'blocked Requested Dock')
  const requested = blocked.cell('[Alt+G]')
  blocked.click({ row: requested.row, x: requested.x + 1 })
  await blocked.waitFor(() => blocked.rows().some(line => line.includes('Disable Worktree')), 'blocked Setup overlay')
  assert.equal(blocked.rows().some(line => line.includes('Close') && !line.includes('Esc close')), false,
    'the secondary Close row is not painted at rows=6')
  for (let step = 0; step < 4; step += 1) blocked.vt.sendInput('\x1b[B')
  await blocked.vt.waitForRender()
  blocked.vt.sendInput('\r')
  await blocked.waitFor(() => blocked.port.calls.some(call => call.method === 'cancelWorktree'),
    'hidden Close never steals Enter from the painted Disable Worktree action')
  assert.deepEqual(blocked.errors, [])
  disposeStartedApps()

  const missingState = stateOf({
    worktree: {
      editable: false,
      request: { from: 'refs/heads/main', name: 'p4b-missing' },
      created: {
        path: '/repo/.agents/worktrees/p4b-missing',
        branch: 'p4b-missing',
        from: 'refs/heads/main',
        baseCommit: 'abc1234',
        repositoryRoot: '/repo',
      },
      missing: { branchExists: true },
      waiting: 'restoration',
    },
  })
  const missing = await startHarness({ columns: 72, rows: 7 })
  await missing.pushState(missingState)
  await missing.waitFor(() => missing.rows().some(line => line.includes('Worktree · Missing')), 'short Missing Dock')
  const missingManage = missing.cell('Manage')
  missing.click({ row: missingManage.row, x: missingManage.x + 1 })
  await missing.waitFor(() => missing.rows().some(line => line.includes('Restore Worktree')), 'short Missing overlay')
  assert.ok(missing.rows().some(line => line.includes('Continue in Project')),
    'the painted second recovery action remains available')
  assert.equal(missing.rows().some(line => line.includes('  Close ')), false,
    'the third action row is not painted at rows=7')
  for (let step = 0; step < 5; step += 1) missing.vt.sendInput('\x1b[B')
  await missing.vt.waitForRender()
  missing.vt.sendInput('\r')
  await missing.waitFor(() => missing.port.calls.some(call => call.method === 'continueInProject'),
    'arrow selection stops on the painted Continue in Project row, not hidden Close')
  assert.deepEqual(missing.errors, [])
  disposeStartedApps()
})

test('a height-only resize drops and restores the Worktree Dock waiting subtitle', async () => {
  const waiting = stateOf({
    worktree: {
      editable: true,
      request: { from: 'refs/heads/main', name: null },
      waiting: 'creation',
    },
  })
  const h = await startHarness({ columns: 100, rows: 20 })
  await h.pushState(waiting)
  await h.waitFor(() => h.rows().some(line => line.includes('Message waiting for worktree')),
    'waiting subtitle painted at rows=20')
  h.vt.resize(100, 10)
  await h.waitFor(() => h.rows().some(line => line.includes('Worktree · Waiting'))
    && !h.rows().some(line => line.includes('Message waiting for worktree')), 'height-only shrink drops subtitle')
  h.vt.resize(100, 20)
  await h.waitFor(() => h.rows().some(line => line.includes('Message waiting for worktree')),
    'height-only grow restores subtitle')
  assert.deepEqual(h.errors, [])
})

test('Host action rejections keep their error notice visible on Name, Setup and Missing pages', async () => {
  const waitingFailure = stateOf({
    worktree: {
      editable: true,
      request: { from: 'refs/heads/main', name: 'p4b-collision' },
      waiting: 'creation',
      failure: {
        branch: 'p4b-collision',
        from: null,
        fetch: false,
        phase: 'prepare',
        message: 'worktree branch already exists: p4b-collision',
        exists: true,
      },
    },
  })
  const invalidName = 'worktree name must be a valid Git branch name'
  const rejectedName: WorktreeActionOutcome = {
    kind: 'rejected',
    code: 'worktreeUi/invalid-name',
    message: invalidName,
  }
  for (const rows of [20, 8] as const) {
    const h = await startHarness({ columns: 100, rows })
    await h.pushState(waitingFailure)
    await h.waitFor(() => h.rows().some(line => line.includes('Worktree · Failed')), `rows=${rows}: Failed Dock`)
    const manage = h.cell('Manage')
    h.click({ row: manage.row, x: manage.x + 1 })
    await h.waitFor(() => h.rows().some(line => line.includes('Change name & retry')), `rows=${rows}: Failed page`)
    const change = h.cell('Change name & retry')
    h.click({ row: change.row, x: change.x + 2 })
    await h.waitFor(() => h.rows().some(line => line.includes('Apply [Enter]')), `rows=${rows}: Name page`)
    h.port.requestWorktree = async (sessionId, from, name) => {
      h.port.calls.push({ method: 'requestWorktree', args: [sessionId, from, name] })
      return rejectedName
    }
    h.vt.sendInput('\r')
    await h.waitFor(() => h.rows().some(line => line.includes(invalidName)),
      `rows=${rows}: rejected rename notice painted on Name page`)
    assert.ok(h.rows().some(line => line.includes('Apply [Enter]')),
      `rows=${rows}: the Name page remains open for correction`)
    h.vt.sendInput('X')
    await h.waitFor(() => h.rows().some(line => line.includes('p4b-collisionX')),
      `rows=${rows}: Name input stays editable after the rejection notice`)
    assert.deepEqual(h.errors, [])
    disposeStartedApps()
  }

  const applyRejected = await startHarness({ columns: 100, rows: 10 })
  await applyRejected.pushState(stateOf({
    worktree: { editable: true, request: { from: 'refs/heads/main', name: null } },
  }))
  await applyRejected.waitFor(() => applyRejected.rows().some(line => line.includes('Worktree Requested')),
    'Setup rejection: Requested Dock')
  const requestedAction = applyRejected.cell('[Alt+G]')
  applyRejected.click({ row: requestedAction.row, x: requestedAction.x + 1 })
  await applyRejected.waitFor(() => applyRejected.rows().some(line => line.includes('Disable Worktree')),
    'Setup rejection: overlay opened')
  const nameRow = applyRejected.cell('Name Automatic')
  applyRejected.click({ row: nameRow.row, x: nameRow.x + 2 })
  await applyRejected.waitFor(() => applyRejected.rows().some(line => line.includes('Apply [Enter]')),
    'Setup rejection: Name page')
  applyRejected.vt.sendInput('p4b-draft')
  await applyRejected.waitFor(() => applyRejected.rows().some(line => line.includes('p4b-draft')),
    'Setup rejection: draft name typed')
  const applyName = applyRejected.cell('Apply [Enter]')
  applyRejected.click({ row: applyName.row, x: applyName.x + 2 })
  await applyRejected.waitFor(() => applyRejected.rows().some(line => line.includes('Apply changes')),
    'Setup rejection: dirty Setup shows Apply changes')
  applyRejected.port.requestWorktree = async (sessionId, from, name) => {
    applyRejected.port.calls.push({ method: 'requestWorktree', args: [sessionId, from, name] })
    return { kind: 'rejected', code: 'worktreeUi/invalid-name', message: invalidName }
  }
  const applyChanges = applyRejected.cell('Apply changes')
  applyRejected.click({ row: applyChanges.row, x: applyChanges.x + 2 })
  await applyRejected.waitFor(() => applyRejected.rows().some(line => line.includes(invalidName)),
    'rows=10: rejected Apply changes notice painted on Setup')
  assert.ok(applyRejected.rows().some(line => line.includes('Apply changes')),
    'rows=10: Setup remains on the rejected draft for correction')
  assert.deepEqual(applyRejected.errors, [])
  disposeStartedApps()

  const missingRejected = await startHarness({ columns: 100, rows: 10 })
  await missingRejected.pushState(stateOf({
    worktree: {
      editable: false,
      request: { from: 'refs/heads/main', name: 'p4b-missing' },
      created: {
        path: '/repo/.agents/worktrees/p4b-missing',
        branch: 'p4b-missing',
        from: 'refs/heads/main',
        baseCommit: 'abc1234',
        repositoryRoot: '/repo',
      },
      missing: { branchExists: true },
      waiting: 'restoration',
    },
  }))
  await missingRejected.waitFor(() => missingRejected.rows().some(line => line.includes('Worktree · Missing')),
    'Missing rejection: Missing Dock')
  const missingManage = missingRejected.cell('Manage')
  missingRejected.click({ row: missingManage.row, x: missingManage.x + 1 })
  await missingRejected.waitFor(() => missingRejected.rows().some(line => line.includes('Restore Worktree')),
    'Missing rejection: overlay opened')
  missingRejected.port.restoreWorktree = async (sessionId) => {
    missingRejected.port.calls.push({ method: 'restoreWorktree', args: [sessionId] })
    return { kind: 'rejected', code: 'worktreeUi/restore-failed', message: 'worktree restore was refused' }
  }
  const restore = missingRejected.cell('Restore Worktree')
  missingRejected.click({ row: restore.row, x: restore.x + 2 })
  await missingRejected.waitFor(() => missingRejected.rows().some(line => line.includes('worktree restore was refused')),
    'rows=10: rejected Restore Worktree notice painted on Missing page')
  assert.ok(missingRejected.rows().some(line => line.includes('Restore Worktree')),
    'rows=10: Missing page stays open with the recovery action')
  assert.deepEqual(missingRejected.errors, [])
  disposeStartedApps()
})

test('a stale Worktree Dock press is refused after a model update, and scroll-only repaint keeps the valid span', async () => {
  const h = await startHarness()
  const action = h.cell('New Worktree [Alt+G]')
  h.press({ row: action.row, x: action.x + 2 })
  // Change the Dock model synchronously (New -> Requested): the old press
  // token is retired even before the next physical paint.
  const follow = h.port.follows.at(-1)!
  const requested = stateOf({ worktree: { request: { from: 'refs/heads/main', name: null } } })
  follow.push(requested)
  await h.waitFor(() => h.controller.dockPresentation().title.startsWith('Worktree Requested'), 'the requested model')
  h.release({ row: action.row, x: action.x + 2 })
  await h.vt.waitForRender()
  assert.equal(h.controller.isOverlayOpen(), false, 'the stale New Worktree click must not open the overlay')

  // Scroll-only transcript repaint preserves the committed Dock span.
  const folder = new TranscriptFolder()
  const events: unknown[] = []
  let seq = 0
  for (let turn = 1; turn <= 14; turn += 1) {
    events.push({ type: 'turn/start', seq: seq++, time: turn * 10, data: { turn } })
    events.push({
      type: 'user/message', seq: seq++, time: turn * 10 + 1,
      data: { content: [{ type: 'text', text: `prompt ${turn}` }], source: { kind: 'user' } },
    })
    events.push({
      type: 'assistant/message', seq: seq++, time: turn * 10 + 2,
      data: {
        turn, step: 0,
        message: { id: `m${turn}`, role: 'assistant', content: [{ type: 'text', text: `answer ${turn}\n\nsecond line ${turn}` }], source: { kind: 'assistant' } },
      },
    })
    events.push({ type: 'turn/end', seq: seq++, time: turn * 10 + 3, data: { turn, reason: { kind: 'completed' } } })
  }
  folder.apply(events as never[])
  h.app.setTranscript(folder.messages())
  await h.vt.waitForRender()
  const before = h.app.fullscreenScrollForTest()!.scrollTop
  h.vt.sendInput('\x1b[<64;11;6M')
  await h.waitFor(() => h.app.fullscreenScrollForTest()!.scrollTop !== before, 'wheel scroll')
  const requestedAction = h.cell('[Alt+G]')
  h.click({ row: requestedAction.row, x: requestedAction.x + 1 })
  await h.waitFor(() => h.controller.isOverlayOpen(), 'the Dock span survives the scroll-only repaint')
  h.vt.sendInput('\x1b')
  await h.waitFor(() => !h.controller.isOverlayOpen(), 'Esc closes the overlay')

  // Withdraw the Dock model, press before the model change, then release the
  // same cell after the scroll-only repaint: the withdrawn model never revives.
  await h.pushState(stateOf())
  await h.waitFor(() => h.rows().some(line => line.includes('New Worktree [Alt+G]')))
  const visible = h.cell('New Worktree [Alt+G]')
  h.press({ row: visible.row, x: visible.x + 1 })
  await h.pushState(stateOf({
    worktree: {
      editable: false,
      created: { path: '/repo/.wt/main', branch: 'main', from: null, baseCommit: 'abc1234', repositoryRoot: '/repo' },
    },
  }))
  await h.waitFor(() => !h.rows().some(line => line.includes('Worktree')), 'the Dock withdraws')
  h.vt.sendInput('\x1b[<64;11;6M')
  await h.vt.waitForRender()
  h.release({ row: visible.row, x: visible.x + 1 })
  await h.vt.waitForRender()
  assert.equal(h.controller.isOverlayOpen(), false)
  assert.deepEqual(h.errors, [])
})

test('a keybinding remap updates the Dock caption and invalidates the old press token; an unbind drops the hint', async () => {
  const h = await startHarness()
  const oldCell = h.cell('New Worktree [Alt+G]')
  h.press({ row: oldCell.row, x: oldCell.x + 2 })
  h.app.applyUserKeybindings({ 'app.worktree.open': 'alt+w' }, () => {})
  await h.waitFor(() => h.rows().some(line => line.includes('New Worktree [Alt+W]')), 'the remapped caption')
  h.release({ row: oldCell.row, x: oldCell.x + 2 })
  await h.vt.waitForRender()
  assert.equal(h.controller.isOverlayOpen(), false, 'the pre-remap press token is stale')
  const remapped = h.cell('New Worktree [Alt+W]')
  h.click({ row: remapped.row, x: remapped.x + 5 })
  await h.waitFor(() => h.controller.isOverlayOpen(), 'the remapped action opens')
  h.vt.sendInput('\x1b')
  await h.waitFor(() => !h.controller.isOverlayOpen())

  h.app.applyUserKeybindings({ 'app.worktree.open': false }, () => {})
  await h.waitFor(() => h.rows().some(line => line.includes('New Worktree')) && !h.rows().some(line => line.includes('[Alt+W]')),
    'the unbound caption omits the key hint')
  h.vt.sendInput('\x1bg')
  await h.vt.waitForRender()
  assert.equal(h.controller.isOverlayOpen(), false, 'the unbound chord is inert')
  const unbound = h.cell('New Worktree')
  h.click({ row: unbound.row, x: unbound.x + 2 })
  await h.waitFor(() => h.controller.isOverlayOpen(), 'the whole unbound New Worktree action remains clickable')
  assert.deepEqual(h.errors, [])
})

test('at 44 cols with a short terminal and image preview, Dock height transitions stay in bounds and clip exact spans', async () => {
  const previewStore = new DraftImageStore()
  const h = await startHarness({ columns: 44, rows: 20, imagePreview: previewStore })
  const image = previewStore.add({ bytes: new Uint8Array(33), mediaType: 'image/png', width: 80, height: 40, name: 'shot.png' })
  h.app.setDraft(`${image.placeholder} compare`)
  await h.vt.waitForRender()
  const previewRows = (h.app as unknown as { draftImagePreviewMaxRows(width: number): number }).draftImagePreviewMaxRows(44)
  assert.ok(previewRows > 0, 'the image preview band has a real grant')

  const assertInBounds = (label: string): void => {
    const painted = h.rows()
    assert.equal(painted.length, 20, `${label}: the short terminal keeps its fixed row count`)
    for (const line of painted) {
      assert.ok(visibleWidth(line) <= 44, `${label}: overflowed 44 cols: ${JSON.stringify(line)}`)
    }
  }
  assertInBounds('initial')
  const longRef = 'refs/heads/feature/a-very-long-worktree-branch-name-that-must-elide'
  await h.pushState(stateOf({ worktree: { request: { from: longRef, name: null } } }))
  await h.waitFor(() => h.rows().some(line => line.includes('Worktree Requested')), 'the requested narrow row')
  assertInBounds('requested')
  const row = h.cell('Worktree Requested')
  h.click({ row: row.row, x: 2 })
  await h.vt.waitForRender()
  assert.equal(h.controller.isOverlayOpen(), false, 'the truncated title region is inert')
  const hint = h.cell('[Alt+G]')
  h.click({ row: hint.row, x: hint.x + 1 })
  await h.waitFor(() => h.controller.isOverlayOpen(), 'the exact narrow action span still opens')
  assertInBounds('overlay')
  h.vt.sendInput('\x1b')
  await h.waitFor(() => !h.controller.isOverlayOpen())

  await h.pushState(stateOf({
    worktree: {
      request: { from: longRef, name: null },
      creation: { phase: 'prepare', branch: 'feat/long', from: longRef, fetch: false, held: true },
    },
  }))
  await h.waitFor(() => h.rows().some(line => line.includes('Worktree · Preparing')), 'the creation row')
  assertInBounds('creation')
  await h.pushState(stateOf({
    worktree: {
      request: { from: longRef, name: null },
      waiting: 'creation',
      failure: { branch: 'feat/long', from: longRef, fetch: false, phase: 'prepare', message: 'branch already exists', exists: true },
    },
  }))
  await h.waitFor(() => h.rows().some(line => line.includes('Worktree · Failed')), 'the failed two-row state')
  assertInBounds('failed')
  assert.ok(h.rows().some(line => line.includes('Message waiting for worktree')))
  assert.deepEqual(h.errors, [])
})

test('competing modal, workspace lease, viewer and Side refuse Dock and shortcut entry', async () => {
  const h = await startHarness()
  const picker = {
    render: () => ['Model picker'],
    invalidate: () => {},
    setMaxRows: () => {},
  }
  const closePicker = h.app.openModelPicker(picker as never)
  await h.vt.waitForRender()
  assert.equal(h.controller.isOverlayOpen(), false)
  h.vt.sendInput('\x1bg')
  await h.vt.waitForRender()
  const dock = h.cell('New Worktree')
  h.click({ row: dock.row, x: dock.x + 1 })
  await h.vt.waitForRender()
  assert.equal(h.controller.isOverlayOpen(), false, 'a capturing modal blocks the Dock click and shortcut')
  closePicker()
  await h.vt.waitForRender()

  // Workspace lease: opening the image workspace closes a live Worktree
  // overlay and the lease refuses Dock/shortcut entry.
  const folder = new TranscriptFolder()
  folder.apply([{
    type: 'turn/start', seq: 1, time: 1, data: { turn: 1 },
  }, {
    type: 'user/message', seq: 2, time: 2,
    data: {
      content: [{ type: 'text', text: 'pic' }, {
        type: 'image',
        attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 33, width: 80, height: 40, name: 'shot.png' },
      }],
      source: { kind: 'user' },
    },
  }, { type: 'turn/end', seq: 3, time: 3, data: { turn: 1, reason: { kind: 'completed' } } }] as never[])
  h.app.setTranscript(folder.messages())
  await h.vt.waitForRender()
  const openDock = h.cell('New Worktree')
  h.click({ row: openDock.row, x: openDock.x + 5 })
  await h.waitFor(() => h.controller.isOverlayOpen())
  h.app.openTranscriptImagePicker()
  await h.vt.waitForRender()
  assert.equal(h.controller.isOverlayOpen(), false, 'entering the workspace lease tears down the Worktree overlay')
  h.vt.sendInput('\x1bg')
  await h.vt.waitForRender()
  assert.equal(h.controller.isOverlayOpen(), false)
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()

  // Viewer and Side both withdraw the Main-only Dock and refuse entry.
  h.flags.viewing = true
  h.notifyViewing()
  await h.waitFor(() => !h.rows().some(line => line.includes('New Worktree')), 'viewer hides the Dock')
  h.vt.sendInput('\x1bg')
  await h.vt.waitForRender()
  assert.equal(h.controller.isOverlayOpen(), false, 'viewer refuses the shortcut')
  h.flags.viewing = false
  h.notifyViewing()
  await h.waitFor(() => h.rows().some(line => line.includes('New Worktree')))
  h.flags.side = true
  h.notifySide()
  await h.waitFor(() => !h.rows().some(line => line.includes('New Worktree')), 'Side hides the Dock')
  h.vt.sendInput('\x1bg')
  await h.vt.waitForRender()
  assert.equal(h.controller.isOverlayOpen(), false, 'Side refuses the shortcut')
  assert.deepEqual(h.errors, [])
})

test('an untouched Setup draft requests the current branch while a detached HEAD stays explicit', async () => {
  const h = await startHarness()
  const dock = h.cell('New Worktree [Alt+G]')
  h.click({ row: dock.row, x: dock.x + 2 })
  await h.waitFor(() => h.rows().some(line => line.includes('Base main'))
    && h.rows().some(line => line.includes('Enable Worktree')), 'Setup defaults to the current branch')
  h.vt.sendInput('\r')
  await h.waitFor(() => h.port.calls.some(call => call.method === 'requestWorktree'), 'untouched draft submits')
  assert.deepEqual(h.port.calls.find(call => call.method === 'requestWorktree')?.args,
    ['main-1', 'refs/heads/main', null])
  await h.pushState(stateOf({ worktree: { request: { from: 'refs/heads/main', name: null } } }))
  await h.waitFor(() => h.rows().some(line => line.includes('Worktree Requested · main')),
    'the Requested Dock labels the current branch base')
  assert.deepEqual(h.errors, [])
  disposeStartedApps()

  const detached = await startHarness()
  detached.port.worktreeBases = async () => {
    detached.port.calls.push({ method: 'worktreeBases', args: [] })
    return { kind: 'ok', value: { ...BASES, current: null } }
  }
  const detachedDock = detached.cell('New Worktree [Alt+G]')
  detached.click({ row: detachedDock.row, x: detachedDock.x + 2 })
  await detached.waitFor(() => detached.rows().some(line => line.includes('Base HEAD')),
    'detached Setup keeps the explicit null base')
  detached.vt.sendInput('\r')
  await detached.waitFor(() => detached.port.calls.some(call => call.method === 'requestWorktree'),
    'detached untouched draft submits')
  assert.deepEqual(detached.port.calls.find(call => call.method === 'requestWorktree')?.args,
    ['main-1', null, null])
  assert.deepEqual(detached.errors, [])
  disposeStartedApps()
})

test('a lost follow still reports rejected, unavailable, denied and indeterminate action outcomes', async () => {
  const outcomes: Array<
    | { readonly kind: 'rejected'; readonly code: string; readonly message: string }
    | { readonly kind: 'unavailable'; readonly message: string }
    | { readonly kind: 'denied'; readonly message: string }
    | { readonly kind: 'indeterminate'; readonly code: string; readonly message: string }
  > = [
    { kind: 'rejected', code: 'worktreeUi/refused', message: 'request was rejected' },
    { kind: 'unavailable', message: 'request unavailable' },
    { kind: 'denied', message: 'request denied' },
    { kind: 'indeterminate', code: 'gateway/internal', message: 'request result unknown' },
  ]
  for (const outcome of outcomes) {
    const h = await startHarness()
    const dock = h.cell('New Worktree [Alt+G]')
    h.click({ row: dock.row, x: dock.x + 2 })
    await h.waitFor(() => h.rows().some(line => line.includes('Enable Worktree')), 'Setup overlay')
    let resolveAction: ((outcome: WorktreeActionOutcome) => void) | undefined
    h.port.requestWorktree = async (sessionId, from, name) => {
      h.port.calls.push({ method: 'requestWorktree', args: [sessionId, from, name] })
      return await new Promise<WorktreeActionOutcome>(resolve => { resolveAction = resolve })
    }
    h.vt.sendInput('\r')
    await h.waitFor(() => resolveAction !== undefined, 'request action dispatched')
    h.port.follows.at(-1)!.dispose()
    await h.waitFor(() => !h.controller.isOverlayOpen(), 'follow loss closes the overlay')
    resolveAction!(outcome)
    await h.waitFor(() => h.notifications.some(entry =>
      entry.message === outcome.message && entry.level === 'error'), `${outcome.kind} outcome notified`)
    assert.equal(h.port.calls.filter(call => call.method === 'requestWorktree').length, 1)
    assert.deepEqual(h.errors, [])
    disposeStartedApps()
  }
})

test('rename-retry notifies when the follow is lost before or during its second step', async () => {
  const waitingFailure = stateOf({
    worktree: {
      editable: true,
      request: { from: 'refs/heads/main', name: 'p4b-collision' },
      waiting: 'creation',
      failure: {
        branch: 'p4b-collision',
        from: null,
        fetch: false,
        phase: 'prepare',
        message: 'worktree branch already exists: p4b-collision',
        exists: true,
      },
    },
  })
  const openRenamePage = async (h: WorktreeHarness): Promise<void> => {
    await h.pushState(waitingFailure)
    await h.waitFor(() => h.rows().some(line => line.includes('Worktree · Failed')), 'Failed Dock')
    const manage = h.cell('Manage')
    h.click({ row: manage.row, x: manage.x + 1 })
    await h.waitFor(() => h.rows().some(line => line.includes('Change name & retry')), 'Failed page')
    const change = h.cell('Change name & retry')
    h.click({ row: change.row, x: change.x + 2 })
    await h.waitFor(() => h.rows().some(line => line.includes('Apply [Enter]')), 'rename-retry Name page')
  }

  const first = await startHarness()
  await openRenamePage(first)
  let resolveRequest: ((outcome: WorktreeActionOutcome) => void) | undefined
  let retryCalls = 0
  first.port.requestWorktree = async (sessionId, from, name) => {
    first.port.calls.push({ method: 'requestWorktree', args: [sessionId, from, name] })
    return await new Promise<WorktreeActionOutcome>(resolve => { resolveRequest = resolve })
  }
  first.port.retryWorktree = async (sessionId, fetch) => {
    retryCalls += 1
    first.port.calls.push({ method: 'retryWorktree', args: [sessionId, fetch] })
    return { kind: 'committed' }
  }
  first.vt.sendInput('\r')
  await first.waitFor(() => resolveRequest !== undefined, 'rename request dispatched')
  first.port.follows.at(-1)!.dispose()
  await first.waitFor(() => !first.controller.isOverlayOpen(), 'follow loss closes rename Name page')
  resolveRequest!({ kind: 'committed' })
  await first.waitFor(() => first.notifications.some(entry =>
    entry.message === 'The Worktree request was updated, but the retry did not complete because the Session changed.'
    && entry.level === 'error'), 'partial rename-retry commit notified')
  assert.equal(retryCalls, 0, 'the second step is fenced after follow loss')
  assert.deepEqual(first.errors, [])
  disposeStartedApps()

  const second = await startHarness()
  await openRenamePage(second)
  let resolveRetry: ((outcome: WorktreeActionOutcome) => void) | undefined
  second.port.requestWorktree = async (sessionId, from, name) => {
    second.port.calls.push({ method: 'requestWorktree', args: [sessionId, from, name] })
    return { kind: 'committed' }
  }
  second.port.retryWorktree = async (sessionId, fetch) => {
    second.port.calls.push({ method: 'retryWorktree', args: [sessionId, fetch] })
    return await new Promise<WorktreeActionOutcome>(resolve => { resolveRetry = resolve })
  }
  second.vt.sendInput('\r')
  await second.waitFor(() => resolveRetry !== undefined, 'rename retry dispatched')
  second.port.follows.at(-1)!.dispose()
  await second.waitFor(() => !second.controller.isOverlayOpen(), 'follow loss closes rename overlay')
  resolveRetry!({ kind: 'indeterminate', code: 'gateway/internal', message: 'retry reply lost' })
  await second.waitFor(() => second.notifications.some(entry =>
    entry.message === 'The Worktree request was updated, but the retry did not complete: retry reply lost'
    && entry.level === 'error'), 'indeterminate rename retry notified')
  assert.deepEqual(second.errors, [])
  disposeStartedApps()
})

test('a pending action on Session A does not freeze Session B or settle against B', async () => {
  const h = await startHarness()
  const dock = h.cell('New Worktree [Alt+G]')
  h.click({ row: dock.row, x: dock.x + 2 })
  await h.waitFor(() => h.rows().some(line => line.includes('Enable Worktree')), 'A Setup')
  const pending = new Map<string, (outcome: WorktreeActionOutcome) => void>()
  h.port.requestWorktree = async (sessionId, from, name) => {
    h.port.calls.push({ method: 'requestWorktree', args: [sessionId, from, name] })
    return await new Promise<WorktreeActionOutcome>(resolve => { pending.set(sessionId, resolve) })
  }
  h.vt.sendInput('\r')
  await h.waitFor(() => pending.has('main-1'), 'A request pending')
  h.switchSession('main-2')
  await h.waitFor(() => !h.controller.isOverlayOpen()
    && h.controller.dockPresentation().title === 'New Worktree', 'B follow replaces A and closes A overlay')
  await h.vt.waitForRender()
  h.vt.sendInput('\x1bg')
  await h.waitFor(() => h.rows().some(line => line.includes('Enable Worktree')), 'B Setup opens while A pending')
  h.vt.sendInput('\r')
  await h.waitFor(() => pending.has('main-2'), 'B request is not blocked by A pending')
  assert.equal(h.controller.panelView()?.pending, true, 'B owns its own pending state')
  pending.get('main-1')!({ kind: 'indeterminate', code: 'gateway/internal', message: 'A late outcome' })
  await Promise.resolve()
  await h.vt.waitForRender()
  assert.equal(h.controller.panelView()?.pending, true, 'A late settlement does not clear B pending')
  assert.equal(h.notifications.some(entry => entry.message.includes('A late outcome')), false,
    'A late outcome on another Session does not notify on B')
  pending.get('main-2')!({ kind: 'committed' })
  await h.waitFor(() => !h.controller.isOverlayOpen(), 'B request settles and closes B overlay')
  assert.deepEqual(h.errors, [])
})

test('stopped creation survives a creation transition frame and is not inherited by Session B', async () => {
  const h = await startHarness()
  const creating = stateOf({
    worktree: {
      editable: true,
      request: { from: 'refs/heads/main', name: null },
      creation: { phase: 'prepare', branch: 'wt-main', from: 'refs/heads/main', fetch: false, held: true },
      waiting: 'creation',
    },
  })
  await h.pushState(creating)
  await h.waitFor(() => h.rows().some(line => line.includes('Worktree · Preparing')), 'Preparing Dock')
  const manage = h.cell('Manage')
  h.click({ row: manage.row, x: manage.x + 1 })
  await h.waitFor(() => h.rows().some(line => line.includes('Stop Creation')), 'Progress page offers Stop Creation')
  const stop = h.cell('Stop Creation')
  h.click({ row: stop.row, x: stop.x + 2 })
  await h.waitFor(() => h.port.calls.some(call => call.method === 'stopCreation'), 'stopCreation dispatched')
  await h.waitFor(() => h.controller.panelView()?.pending === false, 'stopCreation settled')
  h.vt.sendInput('\x1b')
  await h.waitFor(() => !h.controller.isOverlayOpen(), 'Progress overlay closed')
  await h.pushState(stateOf({
    worktree: {
      editable: true,
      request: { from: 'refs/heads/main', name: null },
      creation: { phase: 'prepare', branch: 'wt-main', from: 'refs/heads/main', fetch: false, held: false },
      waiting: 'creation',
    },
  }))
  await h.waitFor(() => h.rows().some(line => line.includes('Worktree · Preparing')),
    'transition frame still carries creation')
  const waiting = stateOf({
    worktree: {
      editable: true,
      request: { from: 'refs/heads/main', name: null },
      waiting: 'creation',
    },
  })
  await h.pushState(waiting)
  await h.waitFor(() => h.rows().some(line => line.includes('Worktree · Stopped')),
    'Stopped marker survives the creation transition frame')
  h.switchSession('main-2')
  await h.waitFor(() => h.controller.dockPresentation().title === 'New Worktree', 'B follow starts fresh')
  await h.pushState(waiting)
  await h.waitFor(() => h.rows().some(line => line.includes('Worktree · Waiting')),
    'B shows Waiting rather than A Stopped')
  assert.equal(h.rows().some(line => line.includes('Worktree · Stopped')), false)
  assert.deepEqual(h.errors, [])
})

test('a requested Worktree keeps Disable Worktree with a blocker or unavailable bases', async () => {
  const blocked = await startHarness()
  await blocked.pushState(stateOf({
    worktree: { editable: true, request: { from: 'refs/heads/main', name: null }, blocker: 'not-git' },
  }))
  await blocked.waitFor(() => blocked.rows().some(line => line.includes('Worktree Requested')), 'blocked Requested Dock')
  const blockedAction = blocked.cell('[Alt+G]')
  blocked.click({ row: blockedAction.row, x: blockedAction.x + 1 })
  await blocked.waitFor(() => blocked.rows().some(line => line.includes('Disable Worktree')), 'blocked Setup offers Disable')
  assert.equal(blocked.port.calls.some(call => call.method === 'worktreeBases'), false,
    'blocked Setup skips base reads')
  const disableBlocked = blocked.cell('Disable Worktree')
  blocked.click({ row: disableBlocked.row, x: disableBlocked.x + 2 })
  await blocked.waitFor(() => blocked.port.calls.some(call => call.method === 'cancelWorktree'),
    'blocked Disable invokes cancel')
  await blocked.waitFor(() => !blocked.controller.isOverlayOpen(), 'blocked Disable closes overlay')
  assert.deepEqual(blocked.errors, [])
  disposeStartedApps()

  const bases = await startHarness()
  await bases.pushState(stateOf({ worktree: { editable: true, request: { from: 'refs/heads/main', name: null } } }))
  await bases.waitFor(() => bases.rows().some(line => line.includes('Worktree Requested')), 'Requested Dock')
  let resolveBases: ((outcome: WorktreeReadOutcome<WorktreeBases>) => void) | undefined
  bases.port.worktreeBases = async () => {
    bases.port.calls.push({ method: 'worktreeBases', args: [] })
    return await new Promise<WorktreeReadOutcome<WorktreeBases>>(resolve => { resolveBases = resolve })
  }
  const requested = bases.cell('[Alt+G]')
  bases.click({ row: requested.row, x: requested.x + 1 })
  await bases.waitFor(() => bases.rows().some(line => line.includes('Loading base branches'))
    && bases.rows().some(line => line.includes('Disable Worktree')), 'loading Setup keeps Disable Worktree')
  resolveBases!({ kind: 'failed', message: 'base listing failed' })
  await bases.waitFor(() => bases.rows().some(line => line.includes('Base branches unavailable: base listing failed'))
    && bases.rows().some(line => line.includes('Disable Worktree')), 'failed Setup keeps Disable Worktree')
  assert.ok(bases.rows().some(line => line.includes('Retry read')), 'failed Setup also offers Retry read')
  const disableFailed = bases.cell('Disable Worktree')
  bases.click({ row: disableFailed.row, x: disableFailed.x + 2 })
  await bases.waitFor(() => bases.port.calls.some(call => call.method === 'cancelWorktree'),
    'failed-bases Disable invokes cancel')
  assert.deepEqual(bases.errors, [])
  disposeStartedApps()
})

test('an open Worktree overlay closes when the followed Session becomes read-only', async () => {
  const h = await startHarness()
  const dock = h.cell('New Worktree [Alt+G]')
  h.click({ row: dock.row, x: dock.x + 2 })
  await h.waitFor(() => h.rows().some(line => line.includes('Enable Worktree')), 'Setup overlay')
  await h.pushState(stateOf({
    worktree: { editable: true, request: null, blocker: 'read-only' },
  }))
  await h.waitFor(() => !h.controller.isOverlayOpen()
    && !h.rows().some(line => line.includes('Enable Worktree')), 'read-only follow closes the overlay')
  assert.equal(h.controller.dockPresentation().visible, false)
  assert.deepEqual(h.errors, [])
})

test('cancelled base reads are retryable and a skipped Setup read reloads after the blocker clears', async () => {
  const h = await startHarness()
  let setupReads = 0
  h.port.worktreeBases = async () => {
    h.port.calls.push({ method: 'worktreeBases', args: [] })
    setupReads += 1
    return setupReads === 1 ? { kind: 'cancelled' } : { kind: 'ok', value: BASES }
  }
  const dock = h.cell('New Worktree [Alt+G]')
  h.click({ row: dock.row, x: dock.x + 2 })
  await h.waitFor(() => h.rows().some(line =>
    line.includes('Base branches unavailable: Base branch read was cancelled')), 'cancelled Setup bases failure')
  assert.ok(h.rows().some(line => line.includes('Retry read')), 'cancelled Setup read offers Retry read')
  const retry = h.cell('Retry read')
  h.click({ row: retry.row, x: retry.x + 2 })
  await h.waitFor(() => h.rows().some(line => line.includes('Base main'))
    && h.rows().some(line => line.includes('Enable Worktree')), 'Setup retry recovers')

  let baseBehaviour: 'ok' | 'cancel' = 'ok'
  h.port.worktreeBases = async (sessionId, query) => {
    h.port.calls.push({ method: 'worktreeBases', args: [sessionId, query] })
    return baseBehaviour === 'cancel' ? { kind: 'cancelled' } : { kind: 'ok', value: BASES }
  }
  const baseRow = h.cell('Base main')
  h.click({ row: baseRow.row, x: baseRow.x + 2 })
  await h.waitFor(() => h.controller.panelView()?.page === 'bases'
    && h.controller.panelView()?.baseLoading === false
    && h.rows().some(line => line.includes('work-a')), 'Base subpage loaded')
  baseBehaviour = 'cancel'
  h.vt.sendInput('work')
  await h.waitFor(() => h.controller.panelView()?.baseQuery === 'work'
    && h.controller.panelView()?.baseLoading === false
    && h.rows().some(line => line.includes('Base branches unavailable: Base branch read was cancelled')),
    'cancelled Base search failure')
  assert.ok(h.rows().some(line => line.includes('Retry read')), 'cancelled Base search offers Retry read')
  baseBehaviour = 'ok'
  const baseRetry = h.cell('Retry read')
  h.click({ row: baseRetry.row, x: baseRetry.x + 2 })
  await h.waitFor(() => h.controller.panelView()?.baseLoading === false
    && h.controller.panelView()?.baseError === undefined
    && h.rows().some(line => line.includes('work-a')), 'Base search retry recovers')
  h.vt.sendInput('\x1b')
  await h.waitFor(() => h.controller.panelView()?.page === 'setup'
    && h.rows().some(line => line.includes('Base main'))
    && h.rows().some(line => line.includes('Enable Worktree')), 'Back to Setup remains usable')

  let resolvePendingBase: ((outcome: WorktreeReadOutcome<WorktreeBases>) => void) | undefined
  h.port.worktreeBases = async (sessionId, query) => {
    h.port.calls.push({ method: 'worktreeBases', args: [sessionId, query] })
    return await new Promise<WorktreeReadOutcome<WorktreeBases>>(resolve => { resolvePendingBase = resolve })
  }
  const baseAgain = h.cell('Base main')
  h.click({ row: baseAgain.row, x: baseAgain.x + 2 })
  await h.waitFor(() => h.controller.panelView()?.page === 'bases'
    && resolvePendingBase !== undefined, 'Base page pending read')
  h.vt.sendInput('\x1b')
  await h.waitFor(() => h.controller.panelView()?.page === 'setup'
    && h.rows().some(line => line.includes('Enable Worktree')),
    'returning from a pending Base read keeps Setup usable')
  resolvePendingBase!({ kind: 'ok', value: BASES })
  assert.deepEqual(h.errors, [])
  disposeStartedApps()

  const auto = await startHarness()
  await auto.pushState(stateOf({
    worktree: { editable: true, request: { from: 'refs/heads/main', name: null }, blocker: 'not-git' },
  }))
  await auto.waitFor(() => auto.rows().some(line => line.includes('Worktree Requested')), 'blocked Requested Dock')
  const autoAction = auto.cell('[Alt+G]')
  auto.click({ row: autoAction.row, x: autoAction.x + 1 })
  await auto.waitFor(() => auto.rows().some(line => line.includes('Disable Worktree')),
    'blocked Setup opened without base reads')
  assert.equal(auto.port.calls.some(call => call.method === 'worktreeBases'), false)
  await auto.pushState(stateOf({ worktree: { editable: true, request: { from: 'refs/heads/main', name: null } } }))
  await auto.waitFor(() => auto.controller.panelView()?.basesState === 'ready'
    && auto.rows().some(line => line.includes('Base main')), 'clearing the blocker reloads Setup bases')
  assert.equal(auto.port.calls.some(call => call.method === 'worktreeBases'), true)
  assert.deepEqual(auto.errors, [])
  disposeStartedApps()
})

test('resizing the fullscreen terminal rebinds the open Worktree overlay frame', async () => {
  const h = await startHarness({ columns: 44, rows: 10 })
  const dock = h.cell('New Worktree [Alt+G]')
  h.click({ row: dock.row, x: dock.x + 2 })
  const assertGeometry = async (columns: number, rows: number, label: string): Promise<void> => {
    const geometry = worktreeOverlayGeometry(columns, rows)
    await h.waitFor(() => {
      const lines = h.rows()
      const bottom = lines.find(line => line.includes('╰'))
      if (bottom === undefined) return false
      const start = bottom.indexOf('╰')
      const end = bottom.indexOf('╯', start)
      return lines.some(line => line.includes('Enable Worktree'))
        && lines.some(line => line.includes('Esc close'))
        && end - start + 1 === geometry.width
    }, `${label}: overlay frame width ${geometry.width} and Esc action bar`)
  }
  await assertGeometry(44, 10, 'initial 44x10')
  h.vt.resize(100, 30)
  await assertGeometry(100, 30, 'resize 44x10 to 100x30')
  h.vt.resize(68, 20)
  await assertGeometry(68, 20, 'resize 100x30 to 68x20')
  assert.deepEqual(h.errors, [])
})

test('disposing an attached WorktreeController requests no presentation render', async () => {
  const h = await startHarness()
  const original = h.app.requestRender
  let renders = 0
  h.app.requestRender = function patchedRequestRender(this: TuiApp): void {
    renders += 1
    original.call(this)
  }
  try {
    h.controller.dispose()
    assert.equal(renders, 0, 'controller disposal must not retire or repaint the presentation')
  } finally {
    h.app.requestRender = original
  }
  assert.deepEqual(h.errors, [])
})

test('a same-size fullscreen re-entry rejects the retired screen Dock paint until repaint', async () => {
  const h = await startHarness()
  const stale = h.cell('New Worktree [Alt+G]')
  h.app.setFullscreen(false)
  h.app.setFullscreen(true)
  h.press({ row: stale.row, x: stale.x + 2 })
  h.release({ row: stale.row, x: stale.x + 2 })
  await h.vt.waitForRender()
  assert.equal(h.controller.isOverlayOpen(), false, 'pre-repaint press is rejected after same-size re-entry')
  const fresh = h.cell('New Worktree [Alt+G]')
  h.click({ row: fresh.row, x: fresh.x + 2 })
  await h.waitFor(() => h.controller.isOverlayOpen(), 'fresh fullscreen Dock paint accepts the click')
  assert.deepEqual(h.errors, [])
})

test('Base search cursor movement repaints even when the query is unchanged', async () => {
  const h = await startHarness()
  const dock = h.cell('New Worktree [Alt+G]')
  h.click({ row: dock.row, x: dock.x + 2 })
  await h.waitFor(() => h.rows().some(line => line.includes('Base main')), 'Setup overlay')
  const baseRow = h.cell('Base main')
  h.click({ row: baseRow.row, x: baseRow.x + 2 })
  await h.waitFor(() => h.controller.panelView()?.page === 'bases'
    && h.controller.panelView()?.baseLoading === false, 'Base subpage loaded')
  h.vt.sendInput('work')
  await h.waitFor(() => h.controller.panelView()?.baseQuery === 'work'
    && h.controller.panelView()?.baseLoading === false
    && h.rows().some(line => line.includes('Search: work')), 'Base query settled')
  const original = h.app.requestRender
  let renders = 0
  h.app.requestRender = function patchedRequestRender(this: TuiApp): void {
    renders += 1
    original.call(this)
  }
  try {
    h.vt.sendInput('\x1b[D')
    await h.waitFor(() => renders > 0, 'Left cursor movement requests a repaint with unchanged query')
    assert.ok(h.rows().some(line => line.includes('Search: work')), 'the query value is unchanged')
  } finally {
    h.app.requestRender = original
  }
  assert.deepEqual(h.errors, [])
})

test('DockWorktree pure layout clips to the terminal columns and emits no span when the action cannot be painted', () => {
  const dock = new DockWorktree({ requestRender: () => {} })
  dock.setModel({ visible: true, title: 'Worktree Requested · refs/heads/main', action: 'requested', hint: 'Alt+G' })
  const wide = dock.layout(44)
  assert.equal(wide.lines.length, 1)
  assert.ok(visibleWidth(wide.lines[0]!) <= 44)
  assert.ok(wide.actionSpan !== undefined)
  assert.equal(wide.actionSpan.endCol <= 44, true)
  const tiny = dock.layout(4)
  assert.ok(visibleWidth(tiny.lines[0]!) <= 4)
  assert.equal(tiny.actionSpan, undefined, 'an action that cannot be fully painted has no hit span')
})
