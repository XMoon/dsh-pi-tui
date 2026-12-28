/**
 * M3-4 PR4 L6 permission cycle (plan §7.4 scenario 12): the REAL Remote
 * composition with the official `dsh-permission-presets` service mounted —
 * the current value renders from the `permissions` projection, Shift+Tab
 * dispatches exactly one semantic permission apply through the wire
 * (ConfigPort → the official `/permission` command), and the PUSHED
 * projection repaints the new value (never an optimistic local install).
 *
 * PRODUCTION PREREQUISITES REPRODUCED: the real rc.2 Host services (the
 * PR2/PR4 fixture rows + the official permission-presets service over a
 * minimal confining shell double), the official Client/Gateway path, the
 * REAL runner composition root with the production serializer.
 *
 * TEST STAND-INS: the scripted LLM adapter + the shell sandboxMode double
 * (the service only reads the confine fact; no shell execution happens).
 *
 * @module @xmoon76/dsh-pi-tui/runner-remote-permission.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { Config as TuiConfigSchema } from '../../src/index.ts'
import { createInputMemoryRecall } from '../../src/client/history/memory-recall.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { applyRunnerWithRuntime } from '../../src/app/bootstrap.ts'
import type { RemoteApplicationOverride } from '../../src/app/application-runtime.ts'
import { createRemoteApplicationRuntime } from '../support/m3-inprocess/application-runtime.ts'
import { waitFor } from '../support/remote-application-fixture.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { symbols } from '@deepseek-ai/cordis'

process.env.NO_COLOR = ''
process.env.FORCE_COLOR = ''

class StubStreamingLlmAdapter extends LlmAdapter {
  override listModels(provider: string): Promise<Array<{ provider: string; id: string; name: string }>> {
    return Promise.resolve([{ provider, id: 'smoke', name: 'Smoke Model' }])
  }

  override async *stream(): AsyncGenerator<never> {}
}

test('Remote permission cycle — projection current, one semantic apply, pushed projection repaints', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr4-perm'
  const presetId = 'm3-4-pr4-preset'
  const { createRemoteApplicationHostFixture } = await import('../support/remote-application-fixture.ts')
  const host = await createRemoteApplicationHostFixture(life, presetId, {
    llmAdapter: new StubStreamingLlmAdapter(),
  })
  // The official permission-presets service: the real preset table, the real
  // `permissions` Session projection, the real `/permission` command. Its
  // shell inject reads only the confine fact (sandboxMode).
  host.ctx.provide('shell', { sandboxMode: 'workspace-write' } as never)
  const { PermissionPresetService } = await import('@deepseek-ai/dsh-permission-presets')
  await host.ctx.plugin(PermissionPresetService as never, undefined as never)
  // The approval service the preset switch writes through.
  const approval = await import('@deepseek-ai/dsh-user-approval')
  await host.ctx.plugin((approval as unknown as { default: new (ctx: never, config?: never) => unknown }).default as never, undefined as never)
  const turnOutline = await import('@deepseek-ai/dsh-session-turn-outline')
  await host.ctx.plugin(turnOutline)
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })

  const aggregate = await createRemoteApplicationRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
    // The runner receives the same startup facts (M3-6 PR1: the Client UI
    // subtree mounts under the exact detached sessionId/presetId copy).
    clientUiStartup: { sessionId: mainId },
  })
  life.defer(() => aggregate.selected.disposeTransport().catch(() => {}))

  const vt = new VirtualTerminal(110, 32)
  const restoreTerminal = await import('../support/runner-harness.ts').then(m => m.installVirtualProcessTerminal(vt))
  life.defer(restoreTerminal)

  const runnerCtx = host.ctx
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = host.workRoot
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })

  runnerCtx.provide('appExit', (code: number) => { void code })
  const { TUI_STARTUP_SERVICE } = await import('../../src/startup.ts')
  runnerCtx.provide(TUI_STARTUP_SERVICE, { sessionId: mainId, shippedPresetRoot: host.workRoot })
  const override: RemoteApplicationOverride = {
    selected: aggregate.selected,
    presentation: aggregate.presentation,
    extensionService: aggregate.clientUi.extensionService,
    inputRecall: createInputMemoryRecall(),
  }
  const apps: unknown[] = []
  const originalStart = TuiApp.prototype.start
  TuiApp.prototype.start = function patchedStart(this: unknown) {
    apps.push(this)
    return originalStart.call(this)
  }
  life.defer(() => { TuiApp.prototype.start = originalStart })
  const runnerFiber = runnerCtx.plugin(pluginCtx => {
    applyRunnerWithRuntime(pluginCtx, TuiConfigSchema({ fullscreen: 'off', sessionId: mainId } as never), override)
  })
  await runnerFiber
  life.defer(() => { runnerFiber.dispose() })
  await waitFor('remote runner mount', () => vt.getViewport().join('').length > 0, 20_000)

  const app = await (async () => {
    for (let i = 0; i < 600; i++) {
      const candidate = apps.at(-1) as unknown as {
        statusStore: { snapshot(): { access?: { permissionPreset?: { id?: string }; sandbox?: unknown; approval?: unknown } } }
      } | undefined
      if (candidate !== undefined && candidate.statusStore !== undefined) return candidate
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new Error('the mounted app never exposed the status store')
  })()

  // 1. The current value renders from the PROJECTION (the service pins the
  //    initial permission on session create; the pushed baseline carries it).
  const store = app as unknown as { statusStore: { subscribe(l: (s: unknown) => void): () => void; revision(): number } }
  const timeline: string[] = []
  const unsubscribe = store.statusStore.subscribe(snapshot => {
    timeline.push(`rev=${store.statusStore.revision()} access=${JSON.stringify((snapshot as { access?: unknown }).access)}`)
  })
  try {
    await waitFor('projection-backed preset rendered', () =>
      app.statusStore.snapshot().access?.permissionPreset?.id !== undefined, 20_000)
  } catch (error) {
    console.error('[perm-l6-timeline]\n' + timeline.join('\n'))
    throw error
  } finally {
    unsubscribe()
  }
  const before = app.statusStore.snapshot().access!.permissionPreset!.id!
  // M6-1 F8: the independent sandbox/approval facts now come from the ONE
  // session-policy observation over the private Host service — never a
  // preset-name inference and never the agentless sandbox default.
  const liveSession = host.ctx.sessions.get(SessionId(mainId))
  const sandboxPolicy = host.ctx.get('sandboxPolicy') as unknown as {
    resolve(request?: { session?: unknown }): { readonly mode: string }
  }
  const approvalService = host.ctx.get('approval') as unknown as {
    overrideOf(session: unknown): 'ask' | 'never' | undefined
    config?: { readonly policy?: 'ask' | 'never' }
  }
  await waitFor('the observed sandbox/approval facts render on Remote', () => {
    const access = app.statusStore.snapshot().access as
      | { sandbox?: { mode?: string }; approval?: { policy?: string } }
      | undefined
    return access?.sandbox?.mode !== undefined && access?.approval?.policy !== undefined
  }, 20_000)
  const accessAfterRead = app.statusStore.snapshot().access as {
    sandbox?: { mode?: string }
    approval?: { policy?: string }
  }
  assert.equal(accessAfterRead.sandbox?.mode, sandboxPolicy.resolve({ session: liveSession }).mode,
    'the Remote sandbox fact is the exact Session-scoped policy, never an agentless default')
  assert.equal(accessAfterRead.approval?.policy,
    approvalService.overrideOf(liveSession) ?? approvalService.config?.policy ?? 'ask',
    'the Remote approval fact is the official exact-Session effective policy')

  // 2. The REAL cycle action (the keybinding's production callback —
  //    exactly ONE semantic apply through the wire: ConfigPort → the
  //    official /permission command).
  const cycle = (app as unknown as { events: { onCyclePermission?: () => void } }).events.onCyclePermission
  assert.ok(cycle !== undefined, 'the mounted app exposes the production cycle action')
  cycle!()

  // 3. The PUSHED projection repaints the next value (never a local
  //    install — the store only sees projection-driven refreshes).
  await waitFor('the pushed projection repainted the next preset', () => {
    const current = app.statusStore.snapshot().access?.permissionPreset?.id
    return current !== undefined && current !== before
  }, 20_000)
  const after = app.statusStore.snapshot().access!.permissionPreset!.id!
  const names = [...(aggregate.selected.backend.config.permissions.presetNames() ?? [])]
  assert.equal(after, names[(names.indexOf(before) + 1) % names.length]!,
    'the cycle followed the ConfigPort catalog order')

  // 4. §7.4-12's "exactly one apply": the durable `command/run` rows of the
  //    official /permission executor (the authoritative once-only evidence,
  //    the same negative-fact probe the command-plane L6 uses — never a
  //    test-internal flag).
  await waitFor('the official /permission lifecycle rows landed', () => {
    const session = host.ctx.sessions.get(SessionId(mainId)) as unknown as {
      snapshotEvents(): Array<{ type: string; data: unknown }>
    }
    const kinds = session.snapshotEvents().map(event => event.type)
    return kinds.includes('command/run') && kinds.includes('command/done')
  }, 15_000)
  const permissionRuns = (host.ctx.sessions.get(SessionId(mainId)) as unknown as {
    snapshotEvents(): Array<{ type: string; data: unknown }>
  }).snapshotEvents().filter(event => event.type === 'command/run')
  assert.equal(permissionRuns.length, 1,
    'the cycle dispatched EXACTLY ONE official /permission command (no retry, no duplicate)')
})

test('stale permission: apply A → switch B before settle → NO B contamination', { timeout: 120_000 }, async (t) => {
  // The race the fences exist for: the /permission apply for A is still
  // executing when the surface switches to B. The stale gesture's notice
  // must NEVER surface on B's surface, and B's pushed projection value
  // must remain its OWN baseline (the write may have committed on A — that
  // is A's business, never B's footer).
  const life = testLifecycle({ after: t.onTestFinished })
  const sessionA = 'm3-4-pr4-perm-stale-a'
  const sessionB = 'm3-4-pr4-perm-stale-b'
  const presetId = 'm3-4-pr4-preset'
  const { createRemoteApplicationHostFixture } = await import('../support/remote-application-fixture.ts')
  const host = await createRemoteApplicationHostFixture(life, presetId, {
    llmAdapter: new StubStreamingLlmAdapter(),
  })
  host.ctx.provide('shell', { sandboxMode: 'workspace-write' } as never)
  const { PermissionPresetService } = await import('@deepseek-ai/dsh-permission-presets')
  await host.ctx.plugin(PermissionPresetService as never, undefined as never)
  const approval = await import('@deepseek-ai/dsh-user-approval')
  await host.ctx.plugin((approval as unknown as { default: new (ctx: never, config?: never) => unknown }).default as never, undefined as never)
  const turnOutline = await import('@deepseek-ai/dsh-session-turn-outline')
  await host.ctx.plugin(turnOutline)
  await host.harness.create(SessionId(sessionA), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  await host.harness.create(SessionId(sessionB), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })

  // HOLD the OFFICIAL /permission execution for A: the real executor is
  // wrapped (the original still runs inside), gated on a test promise. The
  // gate is installed BEFORE the runner mounts so the cycle's dispatch
  // hits it deterministically.
  let releasePermission: (() => void) | undefined
  const permissionGate = new Promise<void>(resolve => { releasePermission = resolve })
  const commands = host.ctx.get('commands') as {
    execute(agent: unknown, line: string, attachments?: readonly unknown[], signal?: AbortSignal): Promise<unknown>
  }
  const originalExecute = commands.execute.bind(commands)
  const gatedLines: string[] = []
  const gatedExecute: typeof commands.execute = async (agent, line, attachments, signal) => {
    if (line.includes('/permission') && gatedLines.length === 0) {
      gatedLines.push(line)
      await permissionGate
    }
    return originalExecute(agent, line, attachments, signal)
  }
  commands.execute = gatedExecute

  const aggregate = await createRemoteApplicationRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
    clientUiStartup: { sessionId: sessionA },
  })
  life.defer(() => aggregate.selected.disposeTransport().catch(() => {}))
  const permissions = aggregate.selected.backend.config.permissions as unknown as {
    applyPermissionPreset(sessionId: string, presetId: string, signal: AbortSignal): Promise<unknown>
  }
  const originalApply = permissions.applyPermissionPreset
  let applyOutcome: unknown
  permissions.applyPermissionPreset = async function (sessionId, presetId, signal) {
    const outcome = await originalApply.call(this, sessionId, presetId, signal)
    applyOutcome = outcome
    return outcome
  }

  const vt = new VirtualTerminal(110, 32)
  const restoreTerminal = await import('../support/runner-harness.ts').then(m => m.installVirtualProcessTerminal(vt))
  life.defer(restoreTerminal)

  const runnerCtx = host.ctx
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = host.workRoot
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })

  runnerCtx.provide('appExit', (code: number) => { void code })
  const { TUI_STARTUP_SERVICE } = await import('../../src/startup.ts')
  runnerCtx.provide(TUI_STARTUP_SERVICE, { sessionId: sessionA, shippedPresetRoot: host.workRoot })
  const override: RemoteApplicationOverride = {
    selected: aggregate.selected,
    presentation: aggregate.presentation,
    extensionService: aggregate.clientUi.extensionService,
    inputRecall: createInputMemoryRecall(),
  }
  const apps: unknown[] = []
  const originalStart = TuiApp.prototype.start
  TuiApp.prototype.start = function patchedStart(this: unknown) {
    apps.push(this)
    return originalStart.call(this)
  }
  life.defer(() => { TuiApp.prototype.start = originalStart })
  const runnerFiber = runnerCtx.plugin(pluginCtx => {
    applyRunnerWithRuntime(pluginCtx, TuiConfigSchema({ fullscreen: 'off', sessionId: sessionA } as never), override)
  })
  await runnerFiber
  life.defer(() => runnerFiber.dispose())
  await waitFor('remote runner mount', () => vt.getViewport().join('').length > 0, 20_000)

  const app = await (async () => {
    for (let i = 0; i < 600; i += 1) {
      const candidate = apps.at(-1) as unknown as {
        statusStore: { snapshot(): { access?: { permissionPreset?: { id?: string } } } }
      } | undefined
      if (candidate !== undefined && candidate.statusStore !== undefined) return candidate
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new Error('the mounted app never exposed the status store')
  })()
  await waitFor('A\'s projection preset rendered', () =>
    app.statusStore.snapshot().access?.permissionPreset?.id !== undefined, 20_000)
  const aPreset = app.statusStore.snapshot().access!.permissionPreset!.id!

  // Capture every notice B's surface could show (the contamination channel).
  const notices: string[] = []
  const originalNotify = (app as unknown as { notify(message: string, kind?: string): void }).notify.bind(app)
  ;(app as unknown as { notify(message: string, kind?: string): void }).notify = (message, kind) => {
    notices.push(message)
    originalNotify(message, kind)
  }

  // 1. The cycle gesture on A — the /permission execution now HOLDS. A
  //    failure past this point must still release the gate (the runOwned
  //    settlement waits on it during teardown).
  life.defer(() => releasePermission?.())
  const cycle = (app as unknown as { events: { onCyclePermission?: () => void } }).events.onCyclePermission
  assert.ok(cycle !== undefined)
  cycle!()
  await waitFor('the gated /permission dispatch started', () => gatedLines.length === 1, 10_000)

  // 2. SWITCH to B while A's apply is still in flight (the real /resume
  //    submit gesture through the mounted surface). A and B carry
  //    DISTINCT conversation rows, so the current subject is proven by the
  //    AUTHORITY the surface renders from: B's own rows visible AND A's
  //    rows retired — never by a predicate A already satisfies.
  const appendOf = (id: string) => host.ctx.sessions.get(SessionId(id)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  for (const [id, label] of [[sessionA, 'alpha-perm'] as const, [sessionB, 'beta-perm'] as const]) {
    const session = appendOf(id)
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', {
      id: `u-${label}`, role: 'user', content: [{ type: 'text', text: `${label} probe row` }], source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  }
  const mounted = app as unknown as { setDraft(text: string): void; submitDraft(): void }
  mounted.setDraft(`/resume ${sessionB}`)
  mounted.submitDraft()
  await waitFor('B is the committed current subject (B rows rendered, A rows retired)', () => {
    const view = vt.getViewport().join('')
    return view.includes('beta-perm probe row') && !view.includes('alpha-perm probe row')
  }, 20_000)
  await waitFor('B\'s projection preset rendered', () => {
    return app.statusStore.snapshot().access?.permissionPreset?.id !== undefined
  }, 20_000)
  const bPreset = app.statusStore.snapshot().access!.permissionPreset!.id!

  // 3. Release A's held apply: the write may commit on A, but B's surface
  //    must show NOTHING of it — no stale notice, no footer repaint.
  notices.length = 0
  releasePermission?.()
  await waitFor('A permission apply actually settles', () => applyOutcome !== undefined, 20_000)
  assert.deepEqual(applyOutcome, { kind: 'applied' }, 'A actually committed its permission write')
  await new Promise<void>(resolve => setImmediate(resolve))
  await vt.waitForRender()
  assert.deepEqual(notices, [],
    `the stale A gesture must notify NOTHING on B's surface: ${JSON.stringify(notices)}`)
  assert.equal(app.statusStore.snapshot().access?.permissionPreset?.id, bPreset,
    'B\'s footer keeps B\'s own projection value (A\'s committed switch never repaints B)')
  // A's write landed on A's session only (the official rows exist there,
  // and B's durable log carries no /permission row at all).
  await waitFor('A\'s official /permission rows landed', () => {
    const kinds = (host.ctx.sessions.get(SessionId(sessionA)) as unknown as {
      snapshotEvents(): Array<{ type: string }>
    }).snapshotEvents().map(event => event.type)
    return kinds.includes('command/run') && kinds.includes('command/done')
  }, 15_000)
  const bRows = (host.ctx.sessions.get(SessionId(sessionB)) as unknown as {
    snapshotEvents(): Array<{ type: string }>
  }).snapshotEvents().map(event => event.type)
  assert.equal(bRows.includes('command/run'), false,
    'B\'s durable log carries no /permission execution (zero contamination)')
  assert.notEqual(aPreset, undefined)
})

test('/yolo on a Remote live session reaches the semantic permission apply with NO Direct-Agent prerequisite', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr5-yolo'
  const presetId = 'm3-4-pr4-preset'
  const { createRemoteApplicationHostFixture } = await import('../support/remote-application-fixture.ts')
  const host = await createRemoteApplicationHostFixture(life, presetId, {
    llmAdapter: new StubStreamingLlmAdapter(),
  })
  host.ctx.provide('shell', { sandboxMode: 'workspace-write' } as never)
  const { PermissionPresetService } = await import('@deepseek-ai/dsh-permission-presets')
  await host.ctx.plugin(PermissionPresetService as never, undefined as never)
  const approval = await import('@deepseek-ai/dsh-user-approval')
  await host.ctx.plugin((approval as unknown as { default: new (ctx: never, config?: never) => unknown }).default as never, undefined as never)
  const turnOutline = await import('@deepseek-ai/dsh-session-turn-outline')
  await host.ctx.plugin(turnOutline)
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })

  const aggregate = await createRemoteApplicationRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
    clientUiStartup: { sessionId: mainId },
  })
  life.defer(() => aggregate.selected.disposeTransport().catch(() => {}))

  const vt = new VirtualTerminal(110, 32)
  const restoreTerminal = await import('../support/runner-harness.ts').then(m => m.installVirtualProcessTerminal(vt))
  life.defer(restoreTerminal)

  const runnerCtx = host.ctx
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = host.workRoot
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  runnerCtx.provide('appExit', (code: number) => { void code })
  const { TUI_STARTUP_SERVICE } = await import('../../src/startup.ts')
  runnerCtx.provide(TUI_STARTUP_SERVICE, { sessionId: mainId, shippedPresetRoot: host.workRoot })
  const override: RemoteApplicationOverride = {
    selected: aggregate.selected,
    presentation: aggregate.presentation,
    extensionService: aggregate.clientUi.extensionService,
    inputRecall: createInputMemoryRecall(),
  }
  const apps: unknown[] = []
  const originalStart = TuiApp.prototype.start
  TuiApp.prototype.start = function patchedStart(this: unknown) {
    apps.push(this)
    return originalStart.call(this)
  }
  life.defer(() => { TuiApp.prototype.start = originalStart })
  const runnerFiber = runnerCtx.plugin(pluginCtx => {
    applyRunnerWithRuntime(pluginCtx, TuiConfigSchema({ fullscreen: 'off', sessionId: mainId } as never), override)
  })
  await runnerFiber
  life.defer(() => { runnerFiber.dispose() })
  await waitFor('remote runner mount', () => vt.getViewport().join('').length > 0, 20_000)

  const app = await (async () => {
    for (let i = 0; i < 600; i += 1) {
      const candidate = apps.at(-1) as unknown as {
        statusStore: { snapshot(): { access?: { permissionPreset?: { id?: string } } } }
        setDraft(text: string): void
        submitDraft(request?: string): void
      } | undefined
      if (candidate !== undefined && candidate.statusStore !== undefined) return candidate
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new Error('the mounted app never exposed the status store')
  })()

  await waitFor('the baseline preset rendered', () =>
    app.statusStore.snapshot().access?.permissionPreset?.id !== undefined, 20_000)
  const before = app.statusStore.snapshot().access!.permissionPreset!.id!
  assert.notEqual(before, 'danger-full-access', 'the fixture starts OFF danger-full-access')

  // THE REAL COMMAND: /yolo submits through the mounted editor. No Direct
  // Agent exists on this branch — the removed `agentForLiveScope` gate was
  // the only Direct-object prerequisite in the path.
  const mountedApp = apps.at(-1) as TuiApp
  const notify = mountedApp.notify
  const acknowledgements: string[] = []
  mountedApp.notify = function (text, kind) {
    if (text === 'danger-full-access — approvals off') acknowledgements.push(text)
    notify.call(this, text, kind)
  }
  life.defer(() => { mountedApp.notify = notify })
  app.setDraft('/yolo')
  app.submitDraft()

  // The committed permission projection owns the display.
  await waitFor('the committed projection shows danger-full-access', () =>
    app.statusStore.snapshot().access?.permissionPreset?.id === 'danger-full-access', 20_000)

  await waitFor('confirmed /yolo acknowledgement is visible', () =>
    vt.getViewport().join(' ').replace(/\s+/gu, ' ').includes('danger-full-access — approvals off'), 20_000)

  // Exactly ONE official /permission execution (no retry, no duplicate) and
  // no OTHER Host command rows for the line.
  await waitFor('the official /permission lifecycle rows landed', () => {
    const session = host.ctx.sessions.get(SessionId(mainId)) as unknown as {
      snapshotEvents(): Array<{ type: string; data: unknown }>
    }
    return session.snapshotEvents().some(event => event.type === 'command/done')
  }, 15_000)
  const events = (host.ctx.sessions.get(SessionId(mainId)) as unknown as {
    snapshotEvents(): Array<{ type: string; data: unknown }>
  }).snapshotEvents()
  assert.equal(events.filter(event => event.type === 'command/run').length, 1,
    'exactly ONE official /permission command ran (never retried, never duplicated)')
  assert.deepEqual(acknowledgements, ['danger-full-access — approvals off'])
})

test('a real pending Remote Question survives reconnect — the same flow answers exactly once, no duplicate overlay, no answer replay', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-6-pr2-q'
  const presetId = 'm3-4-pr4-preset'
  const { createRemoteApplicationHostFixture } = await import('../support/remote-application-fixture.ts')
  const host = await createRemoteApplicationHostFixture(life, presetId, {
    llmAdapter: new StubStreamingLlmAdapter(),
  })
  // The live Agent the official userQuestions service scopes its waterfall to
  // (the same live-root identity the production ask path requires).
  const agent = await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })

  const aggregate = await createRemoteApplicationRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
    clientUiStartup: { sessionId: mainId },
  })
  life.defer(() => aggregate.selected.disposeTransport().catch(() => {}))

  const vt = new VirtualTerminal(110, 32)
  const restoreTerminal = await import('../support/runner-harness.ts').then(m => m.installVirtualProcessTerminal(vt))
  life.defer(restoreTerminal)

  const runnerCtx = host.ctx
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = host.workRoot
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  runnerCtx.provide('appExit', (code: number) => { void code })
  const { TUI_STARTUP_SERVICE } = await import('../../src/startup.ts')
  runnerCtx.provide(TUI_STARTUP_SERVICE, { sessionId: mainId, shippedPresetRoot: host.workRoot })
  const override: RemoteApplicationOverride = {
    selected: aggregate.selected,
    presentation: aggregate.presentation,
    extensionService: aggregate.clientUi.extensionService,
    inputRecall: createInputMemoryRecall(),
  }
  // `waitFor('remote runner mount')` only proves the terminal has painted; it
  // does NOT prove the interaction port has registered its question provider.
  // Observe the REAL registration result (the exact `attachInteraction` path)
  // before asking, so `service.ask()` can never race the provider's install.
  const questionsPort = aggregate.backendRuntime.semantics.interaction.questions as unknown as {
    onRequest(provider: unknown): boolean
  }
  const originalOnRequest = questionsPort.onRequest
  let questionProviderRegistered = false
  let questionRegistrationFailure: string | undefined
  questionsPort.onRequest = function patchedQuestionOnRequest(this: unknown, provider: unknown): boolean {
    const accepted = originalOnRequest.call(this, provider)
    if (accepted) questionProviderRegistered = true
    else if (!questionProviderRegistered) {
      questionRegistrationFailure = 'the question interaction port rejected the provider'
    }
    return accepted
  }
  life.defer(() => { questionsPort.onRequest = originalOnRequest })
  const apps: unknown[] = []
  const originalStart = TuiApp.prototype.start
  TuiApp.prototype.start = function patchedStart(this: unknown) {
    apps.push(this)
    return originalStart.call(this)
  }
  life.defer(() => { TuiApp.prototype.start = originalStart })
  const runnerFiber = runnerCtx.plugin(pluginCtx => {
    applyRunnerWithRuntime(pluginCtx, TuiConfigSchema({ fullscreen: 'off', sessionId: mainId } as never), override)
  })
  await runnerFiber
  life.defer(() => { runnerFiber.dispose() })
  await waitFor('remote runner mount', () => vt.getViewport().join('').length > 0, 20_000)
  await waitFor('the question provider is registered', () => {
    if (questionRegistrationFailure !== undefined) throw new Error(questionRegistrationFailure)
    return questionProviderRegistered
  }, 20_000)

  const app = await (async () => {
    for (let i = 0; i < 600; i += 1) {
      const candidate = apps.at(-1) as unknown as {
        overlayGraphState(): { handles: number }
      } | undefined
      if (candidate !== undefined && candidate.overlayGraphState !== undefined) return candidate as never
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new Error('the mounted app never exposed the overlay graph')
  })()
  const view = (): string => vt.getViewport().join('\n')

  // ── A REAL Host Question becomes pending: the official service's live
  // waterfall (the exact path a tool call takes), forwarded over the wire to
  // the mounted TUI's question surface.
  const service = host.ctx.get('userQuestions') as unknown as {
    ask(request: { questions: readonly unknown[]; agent: unknown }): Promise<{ answers: Array<{ id: string; selected: string[] }> }>
  }
  const questions = [{ id: 'q1', question: 'Proceed with the reconnect probe?', options: [{ label: 'yes' }, { label: 'no' }] }]
  const askSettled = service.ask({ questions, agent })
  let askOutcome: { kind: 'fulfilled'; value: unknown } | { kind: 'rejected'; reason: unknown } | undefined
  const outcomeKind = (): string | undefined => askOutcome?.kind
  askSettled.then(
    value => { askOutcome = { kind: 'fulfilled', value } },
    reason => { askOutcome = { kind: 'rejected', reason } },
  )
  const describeAskReason = (reason: unknown): string => {
    if (reason instanceof Error) {
      const code = (reason as { code?: unknown }).code
      return `${typeof code === 'string' ? `${code}: ` : ''}${reason.name}: ${reason.message}`
    }
    return String(reason)
  }
  const describeAskValue = (value: unknown): string => JSON.stringify(value) ?? String(value)
  try {
    await waitFor('the question surface is visible', () => {
      // The contract is that the question REMAINS pending until the mounted
      // user answers it. Any early settlement — rejection OR fulfillment — is
      // a real flow failure and must surface immediately, never as a 20s wait.
      if (askOutcome !== undefined) {
        const detail = askOutcome.kind === 'rejected'
          ? `rejected: ${describeAskReason(askOutcome.reason)}`
          : `fulfilled before the user answered: ${describeAskValue(askOutcome.value)}`
        throw new Error(`the Host ask settled before the question surface was answerable (${detail})`)
      }
      return view().includes('Proceed with the reconnect probe?')
    }, 20_000)
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}; providerRegistered=${String(questionProviderRegistered)}; session=${mainId}; viewport:\n${view()}`)
  }
  const handlesBefore = (app as unknown as { overlayGraphState(): { handles: number } }).overlayGraphState().handles

  // ── reconnect A -> B (the same official carrier the sibling suites use).
  const connection = aggregate.wire.client.connection as unknown as {
    generation: { getSnapshot(): { readonly id: number } | undefined }
    reconnect(): void
  }
  const generationBefore = connection.generation.getSnapshot()?.id
  connection.reconnect()
  await waitFor('a NEW DEFINED Connection generation is established', () => {
    const current = connection.generation.getSnapshot()?.id
    return current !== undefined && current !== generationBefore
  }, 20_000)

  // The SAME question flow remains mounted and answerable after B: exactly
  // one overlay (no duplicate question surface), the Host ask still pending
  // (no fabricated settlement, no error surfaced by the transport rollover).
  await vt.waitForRender()
  assert.equal(view().includes('Proceed with the reconnect probe?'), true,
    'the same question remains visible after the reconnect')
  assert.equal((app as unknown as { overlayGraphState(): { handles: number } }).overlayGraphState().handles, handlesBefore,
    'no duplicate question overlay was created by the reconnect')
  assert.equal(askOutcome, undefined,
    'the Host ask is still pending after the reconnect (no transport-driven settlement)')

  // ── Answer through the MOUNTED question flow (the real single-select key
  // + submit): exactly one answer reaches the Host.
  vt.sendInput('1')
  await waitFor('the review page rendered', () => view().includes('Review your answer before submit'), 10_000)
  vt.sendInput('\r')
  const settled = await askSettled
  assert.deepEqual(settled.answers, [{ id: 'q1', selected: ['yes'] }],
    'the mounted answer reached the official Host ask exactly as submitted')
  assert.equal(outcomeKind(), 'fulfilled',
    'the ask settled exactly once (fulfilled, never rejected by the reconnect)')
  await waitFor('the question overlay retired after the answer', () =>
    view().includes('Proceed with the reconnect probe?') === false, 10_000)
  // No answer replay: the settled ask produced exactly ONE fulfillment and
  // the overlay never re-armed.
  assert.equal((app as unknown as { overlayGraphState(): { handles: number } }).overlayGraphState().handles, 0,
    'the question surface fully retired after the single answer')

  // ── CUA system-input approval: fixed 2-option answer, no free text ──
  const systemInputPrompt = 'Allow the agent to directly control your keyboard and mouse?'
  const systemInputAsk = service.ask({
    agent,
    questions: [{
      id: 'cua-system-input',
      question: systemInputPrompt,
      detail: 'Once allowed, the agent can send keystrokes and move or click the mouse, which may interrupt what you are doing. This permission applies only to this session and expires when you close the session or restart DeepSeek Harness.',
      options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
      intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny' },
    }],
  })
  const normalizedView = (): string => view().replace(/\s+/gu, ' ')
  await waitFor('the system-input approval is visible', () => {
    const text = normalizedView()
    return text.includes(systemInputPrompt)
      && text.includes('Allow for this session')
      && text.includes('Deny')
  }, 20_000)
  assert.equal(normalizedView().includes('Type something.'), false,
    'fixed CUA system input offers no Other row')
  vt.sendInput('3')
  await vt.waitForRender()
  assert.ok(normalizedView().includes(systemInputPrompt),
    'an out-of-range digit stays on the fixed system-input question')
  assert.equal(view().includes('Review your answer before submit'), false,
    'an out-of-range digit does not advance')
  assert.equal(normalizedView().includes('Type your answer'), false,
    'no free-text editor exists for the fixed approval')
  vt.sendInput('2')
  await waitFor('the system-input review page rendered', () =>
    view().includes('Review your answer before submit'), 10_000)
  vt.sendInput('\r')
  const settledSystemInput = await systemInputAsk
  assert.deepEqual(settledSystemInput.answers, [{ id: 'cua-system-input', selected: ['Deny'] }],
    'the original system-input id and fixed Deny label reached the official Host ask')
  await waitFor('the system-input overlay retired after the answer', () =>
    normalizedView().includes(systemInputPrompt) === false, 10_000)
  assert.equal((app as unknown as { overlayGraphState(): { handles: number } }).overlayGraphState().handles, 0,
    'the system-input question surface fully retired')
})

test('a dispatched continued-answer settlement stays real across reconnect — classified from the Host result, never replayed', { timeout: 120_000 }, async (t) => {
  // The §16.3 write-settlement window the live-waterfall case cannot reach:
  // the answer is dispatched through `answerContinued()` on generation A,
  // the Connection reconnects while the settlement is in flight, and the
  // PROVEN Host settlement (`ok: true` — the reply was accepted and queued)
  // must be reported truthfully (never reinterpreted as a transport
  // supersession), with exactly one Host answer admission and no replay.
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-6-pr2-q2'
  const presetId = 'm3-4-pr4-preset'
  const { createRemoteApplicationHostFixture } = await import('../support/remote-application-fixture.ts')
  const host = await createRemoteApplicationHostFixture(life, presetId, {
    llmAdapter: new StubStreamingLlmAdapter(),
  })
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })

  // ── Seed a DURABLE continued question: request/header declares the timed
  // ask_user_question tool, the tool call carries the questions, and the
  // tool result is PENDING — the exact fold the official projection uses to
  // mark a call `continued`.
  const seed = host.ctx.sessions.get(SessionId(mainId)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  seed.append('request/header', {
    header: {
      config: { provider: 'smoke', model: 'smoke' },
      tools: [{ name: 'ask_user_question', description: 'ask', parameters: { type: 'object', properties: { timeout: { type: 'number' }, questions: { type: 'array' } } } }],
    },
  })
  seed.append('turn/start', { turn: 1 })
  seed.append('step/start', { turn: 1, step: 1 })
  seed.append('tool/call', {
    turn: 1, step: 1, callId: 'call-q2',
    name: 'ask_user_question',
    arguments: JSON.stringify({ questions: [{ id: 'q1', question: 'Ship the recovery?', options: [{ label: 'yes' }, { label: 'no' }] }], timeout: 30000 }),
  })
  seed.append('tool/result', {
    turn: 1, step: 1,
    message: {
      id: 'msg-q2-result', role: 'tool', toolCallId: 'call-q2',
      content: [{ type: 'text', text: JSON.stringify({ pending: true }) }],
      source: { kind: 'tool', callId: 'call-q2' },
    },
  }, { surfaceOp: 'append' })

  const aggregate = await createRemoteApplicationRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
    clientUiStartup: { sessionId: mainId },
  })
  life.defer(() => aggregate.selected.disposeTransport().catch(() => {}))

  // HOLD the wire-level answer settlement: the Host-side service has
  // accepted the reply by the time the promise resolves, but the Client
  // sees it only on release (the in-flight window the reconnect lands in).
  // The wrap lands on the UNWRAPPED Host service implementation (the Cordis
  // traceable proxy refuses `set`; the unwrap discipline is the one the
  // extension-service identity probes use). Holding the Host-side answer
  // holds the typert settlement the Client awaits — the write is dispatched
  // and the Host has accepted the reply before the gate opens.
  const { symbols } = await import('@deepseek-ai/cordis')
  const hostServiceProxy = host.ctx.get('userQuestions') as unknown as Record<symbol, unknown> & {
    answer(agent: unknown, callId: unknown, answer: unknown): boolean | Promise<boolean>
  }
  const hostService = (hostServiceProxy[symbols.original] ?? hostServiceProxy) as typeof hostServiceProxy
  let answerDispatches = 0
  let hostAccepted: boolean | undefined
  let releaseSettlement: (() => void) | undefined
  const settlementGate = new Promise<void>(resolve => { releaseSettlement = resolve })
  const originalAnswer = hostService.answer.bind(hostService)
  hostService.answer = async (agent: unknown, callId: unknown, answer: unknown): Promise<boolean> => {
    answerDispatches += 1
    // The Host-side admission runs to completion (the real service is
    // synchronous) and its OWN verdict is the settlement authority under
    // test — never the notice text. The gate holds only the WIRE settlement
    // the Client (and the adapter) await.
    const accepted = await originalAnswer(agent, callId, answer)
    hostAccepted = accepted
    await settlementGate
    return accepted
  }
  life.defer(() => releaseSettlement?.())

  // ONE-TO-ONE recorder over the PRODUCTION port instance the mounted
  // controller consumes: it observes the exact settlement VALUE the adapter
  // hands the consumer (and any throw), continuing the original path
  // unchanged. This is the witness that the adapter did not reclassify a
  // proven Host settlement — a wrapper at the Host service (or the notice
  // text) cannot see that, because both are independent of the adapter's own
  // classification.
  const productionQuestions = aggregate.backendRuntime.semantics.interaction.questions as unknown as {
    answerContinued(sessionId: string, callId: string, answer: unknown): Promise<'queued' | 'not-continued'>
  }
  const originalAnswerContinued = productionQuestions.answerContinued
  const settledOutcomes: Array<'queued' | 'not-continued' | { threw: string }> = []
  productionQuestions.answerContinued = async (
    sessionId: string, callId: string, answer: unknown,
  ): Promise<'queued' | 'not-continued'> => {
    try {
      // Unbound original + explicit receiver (never `.bind`): the prototype
      // method must run against the live instance.
      const outcome = await originalAnswerContinued.call(productionQuestions, sessionId, callId, answer)
      settledOutcomes.push(outcome)
      return outcome
    } catch (error) {
      settledOutcomes.push({ threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) })
      throw error
    }
  }
  life.defer(() => { productionQuestions.answerContinued = originalAnswerContinued })

  const vt = new VirtualTerminal(110, 32)
  const restoreTerminal = await import('../support/runner-harness.ts').then(m => m.installVirtualProcessTerminal(vt))
  life.defer(restoreTerminal)

  const runnerCtx = host.ctx
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = host.workRoot
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  runnerCtx.provide('appExit', (code: number) => { void code })
  const { TUI_STARTUP_SERVICE } = await import('../../src/startup.ts')
  runnerCtx.provide(TUI_STARTUP_SERVICE, { sessionId: mainId, shippedPresetRoot: host.workRoot })
  const override: RemoteApplicationOverride = {
    selected: aggregate.selected,
    presentation: aggregate.presentation,
    extensionService: aggregate.clientUi.extensionService,
    inputRecall: createInputMemoryRecall(),
  }
  const apps: unknown[] = []
  const originalStart = TuiApp.prototype.start
  TuiApp.prototype.start = function patchedStart(this: unknown) {
    apps.push(this)
    return originalStart.call(this)
  }
  life.defer(() => { TuiApp.prototype.start = originalStart })
  const runnerFiber = runnerCtx.plugin(pluginCtx => {
    applyRunnerWithRuntime(pluginCtx, TuiConfigSchema({ fullscreen: 'off', sessionId: mainId } as never), override)
  })
  await runnerFiber
  life.defer(() => { runnerFiber.dispose() })
  await waitFor('remote runner mount', () => vt.getViewport().join('').length > 0, 20_000)

  const app = await (async () => {
    for (let i = 0; i < 600; i += 1) {
      const candidate = apps.at(-1) as unknown as {
        notifyTextForTest(): string
      } | undefined
      if (candidate !== undefined && candidate.notifyTextForTest !== undefined) return candidate as never
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new Error('the mounted app never exposed the notice probe')
  })()
  const view = (): string => vt.getViewport().join('\n')
  const noticeHistory: string[] = []
  const realNotify = (app as unknown as { notify(text: string, kind?: 'error' | 'info'): void }).notify.bind(app)
  ;(app as unknown as { notify(text: string, kind?: 'error' | 'info'): void }).notify = (text, kind) => {
    noticeHistory.push(text)
    realNotify(text, kind)
  }
  const notices = (): string => (app as unknown as { notifyTextForTest(): string }).notifyTextForTest()

  // ── Open the continued question: the empty-editor ↓ affordance (active
  // question attention makes tasks active) → the attention row → Enter
  // reopens the SAME controller entry as a visible form.
  // The FULL Task Center (/tasks) is the proven Enter-opens-row surface the
  // job-viewer suite drives; the question attention row renders under
  // "Needs attention" with Enter wired to the controller's reopen.
  const submitLine = (line: string): void => {
    (app as unknown as { setDraft(text: string): void; submitDraft(): void }).setDraft(line)
    ;(app as unknown as { submitDraft(): void }).submitDraft()
  }
  submitLine('/tasks')
  await waitFor('the task browser listed the question row', () =>
    view().includes('Ship the recovery?'), 20_000)
  for (let step = 0; step <= 8; step += 1) {
    if (view().split('\n').some(line => line.includes('→') && line.includes('Ship the recovery?'))) break
    vt.sendInput('\x1b[B')
    await vt.waitForRender()
  }
  vt.sendInput('\r')
  try {
    await waitFor('the continued question form mounted', () =>
      view().includes('Ship the recovery?') && view().includes('yes'), 20_000)
  } catch (error) {
    console.error('[q2-dump] enter-press viewport:\n' + view())
    throw error
  }

  // ── Submit the answer on generation A: the write dispatches and its
  // settlement is HELD in flight.
  vt.sendInput('1')
  await waitFor('the review page rendered', () => view().includes('Review your answer before submit'), 10_000)
  vt.sendInput('\r')
  await waitFor('the answer write dispatched on generation A', () => answerDispatches === 1, 15_000)

  // ── reconnect A -> B while the settlement is in flight.
  const connection = aggregate.wire.client.connection as unknown as {
    generation: { getSnapshot(): { readonly id: number } | undefined }
    reconnect(): void
  }
  const generationBefore = connection.generation.getSnapshot()?.id
  connection.reconnect()
  await waitFor('a NEW DEFINED Connection generation is established', () => {
    const current = connection.generation.getSnapshot()?.id
    return current !== undefined && current !== generationBefore
  }, 20_000)

  // ── Release the proven settlement. The witnesses are ordered by authority
  // and NONE of them is the notice text: the notice is presentation, and the
  // ownership fence legitimately suppresses it once the projection retires
  // the entry.
  releaseSettlement?.()

  // WITNESS 1 — Host settlement authority: the reply was accepted exactly
  // once and never replayed. `hostAccepted` is the REAL Host service's own
  // verdict, captured before the wire settlement is released.
  await waitFor('the continued answer settles through the production port', () => settledOutcomes.length > 0, 20_000)
  assert.equal(answerDispatches, 1,
    'exactly one answer admission — the settlement was never retried or replayed across the reconnect')
  assert.equal(hostAccepted, true,
    'the Host itself accepted the reply: the proven settlement is real, never reinterpreted from the generation change')

  // WITNESS 2 — authoritative convergence: the entry retires through the
  // settlement / projection (the form is spent). The FORM (its option rows)
  // disappears; the question TEXT legitimately stays on screen as the
  // durable transcript card, so the witness is the interactive form.
  await waitFor('the question form retired after the truthful settlement', () =>
    view().includes('yes') === false, 10_000)

  // WITNESS 3 — adapter→controller settlement passthrough (the E1 witness):
  // the production port handed the consumer exactly ONE settlement and it was
  // the truthful 'queued' — never a transport supersession. Restoring the
  // post-dispatch generation re-check (the original E1 defect) makes this red,
  // because the recorded value becomes the thrown SupersededReadError. The
  // notice text is deliberately NOT asserted here: it is presentation, and
  // the ownership fence legitimately suppresses it once the projection has
  // retired the entry (that side is covered by the F3 negatives in
  // question-remote-lifecycle.vitest.ts).
  assert.deepEqual(settledOutcomes, ['queued'],
    `the controller observed exactly one truthful adapter settlement (no reclassification): ${JSON.stringify(settledOutcomes)}`)
})

test('a dispatched credential write stays real across reconnect — no reclassification, exactly one dispatch, no replay', { timeout: 120_000 }, async (t) => {
  // The /login handler writes through exactly this port
  // (`runner.config.credentials.setReference`). The shared fixture now mounts
  // the SAME writable provider the production base composition mounts
  // (`@deepseek-ai/dsh-credentials-local`), so this exercises the real chain:
  // official Remote → CredentialsController → real provider.
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-6-pr2-cred'
  const presetId = 'm3-4-pr4-preset'
  const { createRemoteApplicationHostFixture } = await import('../support/remote-application-fixture.ts')
  const host = await createRemoteApplicationHostFixture(life, presetId, {
    llmAdapter: new StubStreamingLlmAdapter(),
  })
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })

  const aggregate = await createRemoteApplicationRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
    clientUiStartup: { sessionId: mainId },
  })
  life.defer(() => aggregate.selected.disposeTransport().catch(() => {}))

  // Hold the Host-side write (the real provider's `set` is what the
  // CredentialsController calls) so the settlement is in flight while the
  // connection is replaced.
  const { symbols } = await import('@deepseek-ai/cordis')
  const providerProxy = host.ctx.get('credentials') as unknown as Record<symbol, unknown> & {
    set(ref: unknown, value: string): unknown
  }
  const providerImpl = (providerProxy[symbols.original] ?? providerProxy) as typeof providerProxy
  const originalSet = providerImpl.set
  let dispatches = 0
  let releaseSettlement: (() => void) | undefined
  const settlementGate = new Promise<void>(resolve => { releaseSettlement = resolve })
  providerImpl.set = async (ref: unknown, value: string) => {
    dispatches += 1
    const result = await originalSet.call(providerImpl, ref, value)
    await settlementGate
    return result
  }
  life.defer(() => { releaseSettlement?.(); providerImpl.set = originalSet })

  const credentials = aggregate.selected.backend.config.credentials
  const write = credentials.setReference('M3_6_PR2_KEY', 'sk-test-value')
  for (let i = 0; i < 400 && dispatches === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(dispatches, 1, 'the credential write reached the real provider exactly once')

  // reconnect A -> B while the settlement is in flight.
  const connection = aggregate.wire.client.connection as unknown as {
    generation: { getSnapshot(): { readonly id: number } | undefined }
    reconnect(): void
  }
  const generationBefore = connection.generation.getSnapshot()?.id
  connection.reconnect()
  await waitFor('a NEW DEFINED Connection generation is established', () => {
    const current = connection.generation.getSnapshot()?.id
    return current !== undefined && current !== generationBefore
  }, 20_000)

  releaseSettlement?.()
  await write
  assert.equal(dispatches, 1,
    'the settlement was reported as real and the write was never replayed across the reconnect')

  // The replacement generation reports the durable result from Host authority.
  assert.equal((await credentials.describeReference('M3_6_PR2_KEY')).configured, true,
    'the replacement generation converges on the stored credential')
})

test('a same-session-id transport rollover suppresses the stale permission notice and never retries', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'pr-a-perm-rollover'
  const presetId = 'm3-4-pr4-preset'
  const { createRemoteApplicationHostFixture } = await import('../support/remote-application-fixture.ts')
  const host = await createRemoteApplicationHostFixture(life, presetId, {
    llmAdapter: new StubStreamingLlmAdapter(),
  })
  host.ctx.provide('shell', { sandboxMode: 'workspace-write' } as never)
  const { PermissionPresetService } = await import('@deepseek-ai/dsh-permission-presets')
  await host.ctx.plugin(PermissionPresetService as never, undefined as never)
  const approval = await import('@deepseek-ai/dsh-user-approval')
  await host.ctx.plugin((approval as unknown as { default: new (ctx: never, config?: never) => unknown }).default as never, undefined as never)
  const turnOutline = await import('@deepseek-ai/dsh-session-turn-outline')
  await host.ctx.plugin(turnOutline)
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })

  const aggregate = await createRemoteApplicationRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
    clientUiStartup: { sessionId: mainId },
  })
  life.defer(() => aggregate.selected.disposeTransport().catch(() => {}))

  // Observe the COMPOSED permission port (the same instance the composition's
  // status owner calls): a one-to-one wrapper that returns the original
  // outcome unchanged. It lets the test wait for the apply's real settlement,
  // not for a timer.
  const remotePermissions = aggregate.selected.backend.config.permissions as unknown as {
    applyPermissionPreset(sessionId: string, presetId: string, signal: AbortSignal): Promise<unknown>
  }
  const originalRemoteApply = remotePermissions.applyPermissionPreset
  let remoteApplySettled: unknown
  remotePermissions.applyPermissionPreset = async function (sessionId, presetId, signal) {
    const outcome = await originalRemoteApply.call(this, sessionId, presetId, signal)
    remoteApplySettled = outcome
    return outcome
  }

  // Hold the OFFICIAL Client command RESULT after the Host command completed.
  // This makes the settlement order deterministic: the write is durably
  // committed, then the transport generation is replaced, then the old
  // gesture observes the result. The transport fence must suppress its notice;
  // the replacement connection's projection is the only repaint.
  const clientCommandsProxy = aggregate.wire.client.remote.commands
  const clientCommands = ((clientCommandsProxy as unknown as Record<symbol, unknown>)[symbols.original] ?? clientCommandsProxy) as unknown as {
    execute(sessionId: string, line: string, attachments: readonly unknown[], signal: AbortSignal): Promise<unknown>
  }
  const originalClientExecute = clientCommands.execute
  const executeDescriptor = Object.getOwnPropertyDescriptor(clientCommands, 'execute')
  let resultHeld = false
  let releaseResult: (() => void) | undefined
  const resultGate = new Promise<void>(resolve => { releaseResult = resolve })
  let signalResultHeld: (() => void) | undefined
  const resultHeldSignal = new Promise<void>(resolve => { signalResultHeld = resolve })
  Object.defineProperty(clientCommands, 'execute', {
    configurable: true,
    enumerable: true,
    value: async function (sessionId: string, line: string, attachments: readonly unknown[], signal: AbortSignal) {
      const result = await originalClientExecute.call(clientCommands, sessionId, line, attachments, signal)
      if (line.startsWith('/permission') && !resultHeld) {
        resultHeld = true
        signalResultHeld?.()
        await resultGate
      }
      return result
    },
  })
  life.defer(() => releaseResult?.())
  life.defer(() => {
    if (executeDescriptor !== undefined) Object.defineProperty(clientCommands, 'execute', executeDescriptor)
  })

  const vt = new VirtualTerminal(110, 32)
  const restoreTerminal = await import('../support/runner-harness.ts').then(m => m.installVirtualProcessTerminal(vt))
  life.defer(restoreTerminal)

  const runnerCtx = host.ctx
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = host.workRoot
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  runnerCtx.provide('appExit', (code: number) => { void code })
  const { TUI_STARTUP_SERVICE } = await import('../../src/startup.ts')
  runnerCtx.provide(TUI_STARTUP_SERVICE, { sessionId: mainId, shippedPresetRoot: host.workRoot })
  const override: RemoteApplicationOverride = {
    selected: aggregate.selected,
    presentation: aggregate.presentation,
    extensionService: aggregate.clientUi.extensionService,
    inputRecall: createInputMemoryRecall(),
  }
  const apps: unknown[] = []
  const originalStart = TuiApp.prototype.start
  TuiApp.prototype.start = function patchedStart(this: unknown) {
    apps.push(this)
    return originalStart.call(this)
  }
  life.defer(() => { TuiApp.prototype.start = originalStart })
  const runnerFiber = runnerCtx.plugin(pluginCtx => {
    applyRunnerWithRuntime(pluginCtx, TuiConfigSchema({ fullscreen: 'off', sessionId: mainId } as never), override)
  })
  await runnerFiber
  life.defer(() => runnerFiber.dispose())
  await waitFor('remote runner mount', () => vt.getViewport().join('').length > 0, 20_000)

  const app = await (async () => {
    for (let i = 0; i < 600; i += 1) {
      const candidate = apps.at(-1) as unknown as {
        statusStore: { snapshot(): { access?: { permissionPreset?: { id?: string } } } }
      } | undefined
      if (candidate !== undefined && candidate.statusStore !== undefined) return candidate
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new Error('the mounted app never exposed the status store')
  })()
  await waitFor('the baseline projection rendered', () =>
    app.statusStore.snapshot().access?.permissionPreset?.id !== undefined, 20_000)
  const before = app.statusStore.snapshot().access!.permissionPreset!.id!
  const names = [...(aggregate.selected.backend.config.permissions.presetNames() ?? [])]
  const next = names[(names.indexOf(before) + 1) % names.length]!
  assert.notEqual(next, before, 'the cycle has a real catalog successor')

  const notices: Array<{ text: string; kind: string }> = []
  const originalNotify = (app as unknown as { notify(text: string, kind?: string): void }).notify.bind(app)
  ;(app as unknown as { notify(text: string, kind?: string): void }).notify = (text, kind = 'info') => {
    notices.push({ text, kind })
    originalNotify(text, kind)
  }

  const cycle = (app as unknown as { events: { onCyclePermission?: () => void } }).events.onCyclePermission
  assert.ok(cycle !== undefined)
  cycle!()
  await waitFor('the Host committed and the Client result is held', () => resultHeld, 20_000)
  await waitFor('the held /permission committed on the Host', () => {
    const events = (host.ctx.sessions.get(SessionId(mainId)) as unknown as {
      snapshotEvents(): Array<{ type: string; data: unknown }>
    }).snapshotEvents()
    return events.some(event => event.type === 'permission/preset' && (event.data as { preset?: string }).preset === next)
      && events.filter(event => event.type === 'command/run').length === 1
      && events.filter(event => event.type === 'command/done').length === 1
  }, 20_000)

  // SAME session id, NEW transport generation. The old gesture cannot observe
  // the committed result on its old connection.
  const connection = aggregate.wire.client.connection as unknown as {
    generation: { getSnapshot(): { readonly id: number } | undefined }
    reconnect(): void
  }
  const generationBefore = connection.generation.getSnapshot()?.id
  connection.reconnect()
  await waitFor('connection generation replaced', () => {
    const id = connection.generation.getSnapshot()?.id
    return id !== undefined && id !== generationBefore
  }, 20_000)

  // Now release the ALREADY-COMMITTED result on the stale transport.
  releaseResult?.()
  await resultHeldSignal
  await waitFor('the stale apply settles with the committed result', () => remoteApplySettled !== undefined, 20_000)
  assert.deepEqual(remoteApplySettled, { kind: 'applied' },
    'the composed Remote permission port really settled the committed write')
  await waitFor('the replacement connection repaints the committed projection', () =>
    app.statusStore.snapshot().access?.permissionPreset?.id === next, 20_000)
  await new Promise<void>(resolve => setImmediate(resolve))
  await vt.waitForRender()
  // The cycle's own success/notice text does NOT contain the word
  // "permission" when the target is danger-full-access (it is the deliberate
  // `⚠ … — no approvals` warning). The stale gesture must emit NO notice at
  // all, so assert the whole recorder is empty.
  assert.deepEqual(notices, [],
    `the stale transport gesture must notify NOTHING on the replacement connection: ${JSON.stringify(notices)}`)
  const events = (host.ctx.sessions.get(SessionId(mainId)) as unknown as {
    snapshotEvents(): Array<{ type: string; data: unknown }>
  }).snapshotEvents()
  assert.equal(events.filter(event => event.type === 'command/run').length, 1,
    'exactly ONE official /permission dispatch — a rollover never retries')
  const presets = events.filter(event => event.type === 'permission/preset')
    .map(event => (event.data as { preset?: string }).preset)
  assert.deepEqual(presets, [before, next],
    'the Host committed the switch; the replacement connection reads the official projection')
})

test('a post-dispatch Remote failure stays indeterminate, notifies once and never retries', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'pr-a-perm-indeterminate'
  const presetId = 'm3-4-pr4-preset'
  const { createRemoteApplicationHostFixture } = await import('../support/remote-application-fixture.ts')
  const host = await createRemoteApplicationHostFixture(life, presetId, {
    llmAdapter: new StubStreamingLlmAdapter(),
  })
  host.ctx.provide('shell', { sandboxMode: 'workspace-write' } as never)
  const { PermissionPresetService } = await import('@deepseek-ai/dsh-permission-presets')
  await host.ctx.plugin(PermissionPresetService as never, undefined as never)
  const approval = await import('@deepseek-ai/dsh-user-approval')
  await host.ctx.plugin((approval as unknown as { default: new (ctx: never, config?: never) => unknown }).default as never, undefined as never)
  const turnOutline = await import('@deepseek-ai/dsh-session-turn-outline')
  await host.ctx.plugin(turnOutline)
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })

  const aggregate = await createRemoteApplicationRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
    clientUiStartup: { sessionId: mainId },
  })
  life.defer(() => aggregate.selected.disposeTransport().catch(() => {}))
  // The composed Remote permission adapter holds THIS official Client
  // commands object. Let the real Host command run, then replace only its
  // post-dispatch settlement with the gateway's indeterminate shape (the
  // same production seam the Remote job-viewer L6 uses).
  const clientCommandsProxy = aggregate.wire.client.remote.commands
  // The official services are Cordis traceable proxies: patch the unwrapped
  // implementation, which is the object the composed adapter actually calls.
  const clientCommands = ((clientCommandsProxy as unknown as Record<symbol, unknown>)[symbols.original] ?? clientCommandsProxy) as unknown as {
    execute(sessionId: string, line: string, attachments: readonly unknown[], signal: AbortSignal): Promise<unknown>
  }
  const originalClientExecute = clientCommands.execute
  const executeDescriptor = Object.getOwnPropertyDescriptor(clientCommands, 'execute')
  let permissionDispatches = 0
  Object.defineProperty(clientCommands, 'execute', {
    configurable: true,
    enumerable: true,
    value: async function (sessionId: string, line: string, attachments: readonly unknown[], signal: AbortSignal) {
      const result = await originalClientExecute.call(clientCommands, sessionId, line, attachments, signal)
      if (line.startsWith('/permission')) {
        permissionDispatches += 1
        if (permissionDispatches === 1) {
          return { ok: false, error: { code: 'gateway/internal', message: 'injected post-dispatch indeterminate result' } }
        }
      }
      return result
    },
  })
  life.defer(() => {
    if (executeDescriptor !== undefined) Object.defineProperty(clientCommands, 'execute', executeDescriptor)
  })

  const vt = new VirtualTerminal(110, 32)
  const restoreTerminal = await import('../support/runner-harness.ts').then(m => m.installVirtualProcessTerminal(vt))
  life.defer(restoreTerminal)

  const runnerCtx = host.ctx
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = host.workRoot
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  runnerCtx.provide('appExit', (code: number) => { void code })
  const { TUI_STARTUP_SERVICE } = await import('../../src/startup.ts')
  runnerCtx.provide(TUI_STARTUP_SERVICE, { sessionId: mainId, shippedPresetRoot: host.workRoot })
  const override: RemoteApplicationOverride = {
    selected: aggregate.selected,
    presentation: aggregate.presentation,
    extensionService: aggregate.clientUi.extensionService,
    inputRecall: createInputMemoryRecall(),
  }
  const apps: unknown[] = []
  const originalStart = TuiApp.prototype.start
  TuiApp.prototype.start = function patchedStart(this: unknown) {
    apps.push(this)
    return originalStart.call(this)
  }
  life.defer(() => { TuiApp.prototype.start = originalStart })
  const runnerFiber = runnerCtx.plugin(pluginCtx => {
    applyRunnerWithRuntime(pluginCtx, TuiConfigSchema({ fullscreen: 'off', sessionId: mainId } as never), override)
  })
  await runnerFiber
  life.defer(() => runnerFiber.dispose())
  await waitFor('remote runner mount', () => vt.getViewport().join('').length > 0, 20_000)

  const app = await (async () => {
    for (let i = 0; i < 600; i += 1) {
      const candidate = apps.at(-1) as unknown as {
        statusStore: { snapshot(): { access?: { permissionPreset?: { id?: string } } } }
        notify(text: string, kind?: string): void
      } | undefined
      if (candidate !== undefined && candidate.statusStore !== undefined) return candidate
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new Error('the mounted app never exposed the status store')
  })()
  await waitFor('the baseline projection rendered', () =>
    app.statusStore.snapshot().access?.permissionPreset?.id !== undefined, 20_000)
  const before = app.statusStore.snapshot().access!.permissionPreset!.id!
  const names = [...(aggregate.selected.backend.config.permissions.presetNames() ?? [])]
  const next = names[(names.indexOf(before) + 1) % names.length]!
  assert.notEqual(next, before, 'the cycle has a real catalog successor')

  const notices: Array<{ text: string; kind: string }> = []
  const originalNotify = app.notify.bind(app)
  app.notify = (text, kind = 'info') => {
    notices.push({ text, kind })
    originalNotify(text, kind)
  }

  const cycle = (app as unknown as { events: { onCyclePermission?: () => void } }).events.onCyclePermission
  assert.ok(cycle !== undefined)
  cycle!()

  await waitFor('the official projection repainted the committed value', () =>
    app.statusStore.snapshot().access?.permissionPreset?.id === next, 20_000)
  await waitFor('the indeterminate notice reached the surface', () =>
    notices.some(notice => notice.text.includes('dispatched') && notice.text.includes('unknown')), 20_000)
  const indeterminateNotice = notices.find(notice => notice.text.includes('dispatched') && notice.text.includes('unknown'))
  assert.equal(indeterminateNotice?.kind, 'error', 'the unknown settlement is an error-severity fact')
  assert.ok(!notices.some(notice => notice.text.includes('unavailable')),
    'a dispatched write is never downgraded to unavailable')
  assert.equal(permissionDispatches, 1, 'exactly ONE permission apply — indeterminate never retries')
  const events = (host.ctx.sessions.get(SessionId(mainId)) as unknown as {
    snapshotEvents(): Array<{ type: string; data: unknown }>
  }).snapshotEvents()
  assert.equal(events.filter(event => event.type === 'command/run').length, 1,
    'the Host executed exactly ONE official /permission command')
  assert.equal(events.filter(event => event.type === 'command/done').length, 1,
    'the official lifecycle is one run/done pair')
  const presets = events.filter(event => event.type === 'permission/preset')
    .map(event => (event.data as { preset?: string }).preset)
  assert.deepEqual(presets, [before, next],
    'the dispatched command really committed; the footer value is the official projection')
})
