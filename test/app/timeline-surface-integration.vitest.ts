/**
 * Mounted Timeline surface integration: real TuiApp + real builtin
 * SurfaceHost + real TimelineController/overlay panel + real submission host
 * command hook. Covers dock/Ctrl+T/click, Todo coexistence/modal protection,
 * dynamic withdrawal and official /timeline command behavior.
 * @module @xmoon76/dsh-pi-tui/app/timeline-surface-integration.vitest
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { Text } from '@xmoon76/pi-tui'
import { TuiApp } from '../../src/tui-app.ts'
import { apply as applyExtensionHost } from '../../src/extensions.ts'
import { apply as applyBuiltins } from '../../src/builtins.ts'
import { SurfaceHost } from '../../src/extension/internal/surface-host.ts'
import { TUI_STARTUP_SERVICE } from '../../src/startup.ts'
import { TimelineController } from '../../src/app/timeline/controller.ts'
import type { TimelinePort, TimelineSettingsConfig } from '../../src/runtime/timeline/port.ts'
import type { TimelineReadOutcome, TimelineSettingsSnapshot, TimelineViewSnapshot } from '../../src/domain/timeline/types.ts'
import type { PluginManagerPort } from '../../src/runtime/plugin-manager-port.ts'
import type { LiveSessionScope } from '../../src/app/session/scope.ts'
import { loadTimelineHeadless } from '../../src/runtime/timeline/loader.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { waitFor } from '../support/remote-application-fixture.ts'
import { SessionOperationBarrier } from '../../src/app/session/operation-barrier.ts'
import { createSessionScopeAuthority } from '../../src/app/session/scope.ts'
import { createSessionSubjectAuthority, type SessionOwnerRef } from '../../src/app/session/subject.ts'
import { bindSessionRuntime, type SessionRuntimeDeps } from '../../src/app/session/runtime.ts'
import {
  executeHostCommandSubmission,
  type HostCommandSubmissionDeps,
} from '../../src/app/submission/runtime.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeStartedApps() })

const NOW = Date.now()

function releaseView(title: string, activeTree = true): TimelineViewSnapshot {
  return {
    trees: activeTree
      ? [{
          id: 'tree-1', title, description: '', createdAt: NOW,
          tasks: [{
            id: 'task-1', parent: null, title: 'Task one', description: '', status: 'active',
            done: [1, 2], timeShare: 1, remaining: null, mode: 'serial', note: '', details: '',
            priority: null, createdAt: NOW, updatedAt: NOW, history: [],
          }],
        }]
      : [],
    annotations: [],
    activeTreeId: activeTree ? 'tree-1' : null,
    reports: [],
    error: null,
  }
}

class FakeSettings implements TimelineSettingsConfig {
  snapshot: TimelineSettingsSnapshot = {
    available: false, progressDecimals: 2, segmentedProgress: true, reportsEnabled: true,
  }
  private readonly listeners = new Set<() => void>()
  read(): TimelineSettingsSnapshot { return this.snapshot }
  async refresh(): Promise<void> {}
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  update(patch: Partial<TimelineSettingsSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of [...this.listeners]) listener()
  }
}

class FakePort implements TimelinePort {
  readonly settings = new FakeSettings()
  availableFlag = false
  readImpl: () => Promise<TimelineReadOutcome> = async () => ({ kind: 'absent' })
  available(): boolean { return this.availableFlag }
  hasFaceSnapshot(): boolean { return false }
  subscribeFaceInvalidation(): () => void { return () => {} }
  async readFreshView(_sessionId: string, signal: AbortSignal): Promise<TimelineReadOutcome> {
    if (signal.aborted) return { kind: 'cancelled' }
    return await this.readImpl()
  }
  async executeAction(): Promise<never> { throw new Error('not used in surface test') }
  dispose(): void {}
}

async function mountTree(ctx: Context): Promise<void> {
  await ctx.plugin(Loader)
  await ctx.plugin((c) => { c.provide(TUI_STARTUP_SERVICE, {}) })
  await ctx.plugin(applyExtensionHost)
  await ctx.plugin(applyBuiltins)
}

async function settleRender(app: TuiApp, vt: VirtualTerminal): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  app.requestRender(true)
  await new Promise<void>(resolve => process.nextTick(resolve))
  await vt.flush()
}

interface Fixture {
  readonly ctx: Context
  readonly app: TuiApp
  readonly vt: VirtualTerminal
  readonly host: SurfaceHost
  readonly service: { detachSurface(id?: string): void }
  readonly port: FakePort
  readonly controller: TimelineController
  readonly owned: Promise<void>[]
}

async function attachFixture(
  width = 100,
  height = 24,
  options: { readonly copySelection?: (text: string) => Promise<boolean> } = {},
): Promise<Fixture> {
  await loadTimelineHeadless()
  const ctx = new Context()
  await mountTree(ctx)
  const service = ctx.get('piTuiExtensions') as unknown as {
    _ledger(): import('../../src/extension/internal/ledger.ts').ExtensionLedger
    attachSurface(
      bridge: { subscribe(listener: (state: unknown) => void): () => void },
      capabilities: ReadonlySet<string>,
      surfaceId: string,
      requestRender?: (force?: boolean) => void,
    ): void
    detachSurface(id?: string): void
  }
  const vt = new VirtualTerminal(width, height)
  let app!: TuiApp
  const host = new SurfaceHost(service._ledger(), () => app.requestRender())
  app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, {
    extensionHost: host,
    ...(options.copySelection === undefined ? {} : { copySelection: options.copySelection }),
  })
  app.start()
  startedApps.add(app)
  await settleRender(app, vt)
  host.attach({ header: new Text('', 0, 0), dock: new Text('', 0, 0), footer: new Text('', 0, 0) }, {
    surfaceId: host.surfaceId, generation: 1, width, height, fullscreen: false,
    focusedSeat: 'editor', themeId: 'dark', themeRevision: 0,
  })
  service.attachSurface(
    { subscribe: listener => host.subscribeState(listener as never) },
    host.capabilitiesOf() as ReadonlySet<string>,
    host.surfaceId,
    force => app.requestRender(force),
  )
  app.refreshChrome()
  await settleRender(app, vt)

  const port = new FakePort()
  const owned: Promise<void>[] = []
  let scopeCurrent = true
  const generation = { id: 1 }
  const controller = new TimelineController({
    port,
    pluginManager: {
      subscribeInvalidation: () => () => {},
    } as unknown as PluginManagerPort,
    connectionGeneration: { getSnapshot: () => generation, subscribe: () => () => {} },
    resolveSubject: () => ({ kind: 'main', sessionId: 'main-1', lockedCompanion: false }),
    observeMainBinding: () => () => {},
    captureTransportToken: sessionId => ({ sessionId }),
    isTransportTokenCurrent: (sessionId, token) => (token as { sessionId?: string } | undefined)?.sessionId === sessionId,
    captureScope: () => ({ sessionId: 'main-1' } as LiveSessionScope),
    isScopeCurrent: () => scopeCurrent,
    subscribeOwnership: () => () => {},
    subscribeViewer: () => () => {},
    subscribeSide: () => () => {},
    withWriter: async (_scope, task) => await task(),
    runOwned: (_label, task) => { owned.push(task().catch(() => {})) },
    notify: (message, kind) => { app.notify(message, kind) },
    isCleanedUp: () => false,
  })
  app.attachTimelineController(controller)
  await settleRender(app, vt)
  return { ctx, app, vt, host, service, port, controller, owned }
}

async function disposeFixture(fixture: Fixture | undefined): Promise<void> {
  if (fixture === undefined) return
  fixture.controller.dispose()
  fixture.app.dispose()
  fixture.service.detachSurface(fixture.host.surfaceId)
  for (const runtime of [...fixture.ctx.registry.values()]) {
    for (const fiber of runtime.fibers) await Promise.resolve(fiber.dispose())
  }
  startedApps.delete(fixture.app)
}

async function clickTimelineDock(fixture: Fixture): Promise<void> {
  const lines = fixture.vt.getViewport()
  const row = lines.findIndex(line => line.includes('Timeline') && line.includes('Release Plan'))
  assert.ok(row >= 0, `Timeline dock row missing:\n${lines.join('\n')}`)
  const x = lines[row]!.indexOf('Timeline') + 3
  fixture.vt.sendInput(`\x1b[<0;${x + 1};${row + 1}M`)
  fixture.vt.sendInput(`\x1b[<0;${x + 1};${row + 1}m`)
}

test('mounted Timeline owns the single dock, closes inline Todo, guards modals and restores Todo on withdrawal', async () => {
  let fixture: Fixture | undefined
  try {
    fixture = await attachFixture()
    const { app, vt, host, port, controller } = fixture
    app.setTodoSummary([{ content: 'saved todo', status: 'in_progress' }])
    await settleRender(app, vt)
    let view = vt.getViewport().join('\n')
    assert.match(view, /☑\s+1 active · saved todo/u)

    assert.equal(app.toggleTodoPanel(), true)
    await settleRender(app, vt)
    assert.equal(app.isTodoPanelVisible(), true)

    port.readImpl = async () => ({ kind: 'ready', view: releaseView('Release Plan') })
    port.availableFlag = true
    port.settings.update({ available: true })
    await waitFor('timeline active tree', () => controller.hasActiveTree())
    await settleRender(app, vt)
    assert.equal(app.isTodoPanelVisible(), false, 'active Timeline synchronously closes the inline Todo panel')
    assert.equal(host.state().activity.todoSummary, '', 'builtin Todo summary is suppressed while Timeline owns the dock')
    view = vt.getViewport().join('\n')
    assert.match(view, /Timeline\s+50\.00%\s+/u)
    assert.match(view, /Release Plan/u)
    assert.ok(!view.includes('☑'), `Todo dock summary must be suppressed:\n${view}`)

    // Ctrl+T opens the managed overlay and closes it again.
    vt.sendInput('\x14')
    await waitFor('Ctrl+T opens Timeline overlay', () => controller.isOverlayOpen())
    await settleRender(app, vt)
    view = vt.getViewport().join('\n')
    assert.match(view, /\[Tasks\]/u)
    assert.match(view, /Task one/u)
    vt.sendInput('\x14')
    await waitFor('Ctrl+T closes Timeline overlay', () => !controller.isOverlayOpen())
    await settleRender(app, vt)

    // Fullscreen dock click uses the same entry.
    app.setFullscreen(true)
    await settleRender(app, vt)
    await clickTimelineDock(fixture)
    await waitFor('dock click opens Timeline overlay', () => controller.isOverlayOpen())
    await settleRender(app, vt)
    assert.match(vt.getViewport().join('\n'), /\[Tasks\]/u)
    vt.sendInput('\x1b')
    await waitFor('Esc closes Timeline overlay', () => !controller.isOverlayOpen())
    await settleRender(app, vt)

    // Question modal keeps input ownership: clicking the Timeline dock is rejected.
    const answer = app.askQuestions([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }])
    const cancelled = assert.rejects(answer, /cancelled/)
    await settleRender(app, vt)
    assert.match(vt.getViewport().join('\n'), /Proceed\?/u)
    await clickTimelineDock(fixture)
    await settleRender(app, vt)
    assert.equal(controller.isOverlayOpen(), false, 'Timeline never pierces Question modal ownership')
    assert.equal(app.isTodoPanelVisible(), false)
    vt.sendInput('\x1b')
    await cancelled

    // Dynamic withdrawal with zero session events restores the Todo dock but
    // never auto-reopens the previous inline Todo panel.
    port.readImpl = async () => ({ kind: 'absent' })
    port.availableFlag = false
    port.settings.update({ available: false })
    await waitFor('timeline withdrawal', () => !controller.hasActiveTree() && !controller.isOverlayOpen())
    await settleRender(app, vt)
    view = vt.getViewport().join('\n')
    assert.ok(!view.includes('Timeline  '), `Timeline dock must withdraw:\n${view}`)
    assert.match(view, /☑\s+1 active · saved todo/u)
    assert.ok(host.state().activity.todoSummary?.includes('saved todo'))
    assert.equal(app.isTodoPanelVisible(), false, 'withdrawal never auto-reopens the old Todo panel')

    // Todo fallback behavior is untouched once Timeline is inactive.
    vt.sendInput('\x14')
    await settleRender(app, vt)
    assert.equal(app.isTodoPanelVisible(), true, 'Ctrl+T falls back to the inline Todo panel')
    vt.sendInput('\x14')
    await settleRender(app, vt)
    assert.equal(app.isTodoPanelVisible(), false)
  } finally {
    await disposeFixture(fixture)
  }
})

function bindCommandScope(sessionId: string) {
  const slot = { owner: {} as SessionOwnerRef, generation: 1 }
  const subject = createSessionSubjectAuthority(() => slot)
  const authority = createSessionScopeAuthority({
    current: () => ({ subject: subject.capture()!, sessionId, generation: slot.generation }),
    isSubjectCurrent: subject.isCurrent,
  })
  const scope = authority.captureLive()!
  const barrier = new SessionOperationBarrier()
  const runtime = bindSessionRuntime(
    { barrier } as never,
    { isScopeCurrent: authority.isCurrent, archiveEligibility: () => 'current' } as unknown as SessionRuntimeDeps,
  )
  return { runtime, scope, authority, replaceOwner: () => { slot.owner = {} as SessionOwnerRef; slot.generation += 1 } }
}

async function runHostCommand(options: {
  readonly fixture: Fixture
  readonly scope: LiveSessionScope
  readonly authority: ReturnType<typeof bindCommandScope>['authority']
  readonly runtime: ReturnType<typeof bindCommandScope>['runtime']
  readonly afterDispatch?: () => void
  readonly parsedName: string
  readonly resultKind: 'success' | 'error'
}): Promise<{ readonly hookCalls: string[]; readonly completed: Promise<void> }> {
  const completed = Promise.withResolvers<void>()
  const hookCalls: string[] = []
  const diag = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} }
  const deps = {
    isDisposed: () => false,
    notify: () => {},
    loggerError: () => {},
    readDraft: () => '',
    mergeDraftIntoEditor: () => true,
    restoreSubmissionDraft: () => {},
    consumeDraftAttachments: () => {},
    pinDraftAttachments: () => () => {},
    settleLocalSubmission: () => {},
    settleSubmitAck: () => {},
    notifySubmissionFailure: () => {},
    isScopeCurrent: options.authority.isCurrent,
    refuseByTransitionFence: () => {},
    lateAttachmentRefusal: () => undefined,
    isTuiOwnedCommand: () => false,
    commandPlaneOwnsLine: () => false,
    submittedHostClaim: () => undefined,
    commandSignal: () => new AbortController().signal,
    invokeCommandPlane: async () => {
      const result = await options.runtime.withWriter(options.scope, async () => ({
        kind: 'committed' as const,
        matched: true,
        execution: { commandId: 'cmd-timeline', result: { kind: options.resultKind } },
      }))
      options.afterDispatch?.()
      return result
    },
    trackSettlementWork: () => {},
    captureCommandHealthRef: () => undefined,
    clearCommandHealthError: () => {},
    recordCommandHealthError: () => {},
    readCommandDraftDisposition: () => undefined,
    shouldConsumeAdvertisedMiss: () => false,
    isIndeterminateSkillWrite: () => false,
    startArtifactSave: () => {},
    onHostCommandSucceeded: (name: string, targetScope: LiveSessionScope) => {
      hookCalls.push(name)
      if (name === 'timeline') options.fixture.controller.openFromCommand(targetScope)
    },
    submitPrompt: async () => {},
    commandSessionId: () => 'main-1',
    markTurnTransferred: () => {},
    diag,
  }
  executeHostCommandSubmission(deps as unknown as HostCommandSubmissionDeps, {
    text: options.parsedName === 'timeline' ? '/timeline' : '/export',
    toggled: options.parsedName === 'timeline' ? '/timeline' : '/export',
    scope: options.scope,
    submitRequestId: 'request-command',
    submitAckToken: 1,
    feedbackPrepared: false,
    wasAdvertisedAtSubmit: true,
    parsedName: options.parsedName,
    submitTurn: { wait: Promise.resolve(), release: () => { completed.resolve() } },
    preparedCommandAttachments: { segments: [] },
  })
  await completed.promise
  return { hookCalls, completed: Promise.resolve() }
}

test('official /timeline success opens even without a tree, Ctrl+T closes it, and failures/stale scopes do not open', async () => {
  let fixture: Fixture | undefined
  try {
    fixture = await attachFixture()
    const { app, vt, port, controller } = fixture
    port.readImpl = async () => ({ kind: 'ready', view: releaseView('Empty Plan', false) })
    port.availableFlag = true
    port.settings.update({ available: true })
    await waitFor('empty ready state', () => controller.overlayState().status === 'ready')
    await settleRender(app, vt)
    assert.equal(controller.hasActiveTree(), false)

    const bound = bindCommandScope('main-1')
    const success = await runHostCommand({
      fixture, scope: bound.scope, authority: bound.authority, runtime: bound.runtime,
      parsedName: 'timeline', resultKind: 'success',
    })
    assert.deepEqual(success.hookCalls, ['timeline'])
    await waitFor('command opens Timeline overlay with no active tree', () => controller.isOverlayOpen())
    await settleRender(app, vt)
    assert.match(vt.getViewport().join('\n'), /\[Tasks\]/u)
    assert.match(vt.getViewport().join('\n'), /Empty Plan|No tasks|The agent has not created/u)
    vt.sendInput('\x14')
    await waitFor('Ctrl+T closes command-opened overlay without a tree', () => !controller.isOverlayOpen())
    await settleRender(app, vt)

    // Failed official command does not open the overlay.
    const failedScope = bindCommandScope('main-1')
    const failed = await runHostCommand({
      fixture, scope: failedScope.scope, authority: failedScope.authority, runtime: failedScope.runtime,
      parsedName: 'timeline', resultKind: 'error',
    })
    assert.equal(failed.hookCalls.length, 0)
    assert.equal(controller.isOverlayOpen(), false)

    // A replaced subject before settlement drops the hook (stale scope).
    const staleScope = bindCommandScope('main-1')
    const stale = await runHostCommand({
      fixture, scope: staleScope.scope, authority: staleScope.authority, runtime: staleScope.runtime,
      afterDispatch: staleScope.replaceOwner, parsedName: 'timeline', resultKind: 'success',
    })
    assert.equal(stale.hookCalls.length, 0)
    assert.equal(controller.isOverlayOpen(), false, 'stale command scope never opens the overlay')

    // A different command name never drives the Timeline open hook.
    const exportScope = bindCommandScope('main-1')
    const exported = await runHostCommand({
      fixture, scope: exportScope.scope, authority: exportScope.authority, runtime: exportScope.runtime,
      parsedName: 'export', resultKind: 'success',
    })
    assert.deepEqual(exported.hookCalls, ['export'])
    assert.equal(controller.isOverlayOpen(), false)
  } finally {
    await disposeFixture(fixture)
  }
})

test('frozen receipt formatting follows progressDecimals and survives fullscreen logical copy', async () => {
  let fixture: Fixture | undefined
  try {
    const copied: string[] = []
    fixture = await attachFixture(100, 32, {
      copySelection: async (text) => {
        copied.push(text)
        return true
      },
    })
    const { app, vt, port } = fixture
    app.setTranscriptDetailExpanded(true)
    app.setTranscript([{
      kind: 'tool',
      turn: 0,
      name: 'timeline_tasks',
      args: '{"tasks":[]}',
      result: '{"raw":"RAW-ONLY-RESULT"}',
      status: 'ok',
      meta: {
        timeline: {
          version: 1,
          tree: 'tree-receipt',
          title: 'Receipt Plan',
          branch: 'main',
          at: NOW,
          previousAt: NOW - 125_000,
          before: 0.25,
          after: 0.625,
          total: 2,
          tasks: [{
            id: 'task-1',
            title: 'Task one',
            note: 'note one',
            status: 'active',
            before: 0.25,
            after: 0.625,
          }],
        },
      },
    } as never])
    await settleRender(app, vt)
    assert.match(vt.getViewport().join('\n'), /Receipt Plan · 25\.00% → 62\.50%/u)

    port.settings.update({ progressDecimals: 1 })
    await waitFor('receipt progressDecimals update', () =>
      vt.getViewport().join('\n').includes('Receipt Plan · 25.0% → 62.5%'))
    const updated = vt.getViewport().join('\n')
    assert.ok(!updated.includes('25.00% → 62.50%'), updated)
    assert.ok(!updated.includes('RAW-ONLY-RESULT'), updated)

    app.setFullscreen(true)
    await settleRender(app, vt)
    assert.ok(vt.getViewport().some(line => line.includes('active · Task one · 25.0% → 62.5% · note one')), vt.getViewport().join('\n'))
    vt.sendInput(`\x1b[<0;1;2M`)
    vt.sendInput(`\x1b[<32;${vt.columns - 1};${vt.rows - 5}M`)
    vt.sendInput(`\x1b[<0;${vt.columns - 1};${vt.rows - 5}m`)
    await waitFor('receipt logical copy', () => copied.length > 0)
    const text = copied[0] ?? ''
    assert.ok(text.includes('Receipt Plan'), text)
    assert.ok(text.includes('active · Task one · 25.0% → 62.5% · note one'), text)
    assert.ok(!text.includes('RAW-ONLY-RESULT'), text)
  } finally {
    await disposeFixture(fixture)
  }
})
