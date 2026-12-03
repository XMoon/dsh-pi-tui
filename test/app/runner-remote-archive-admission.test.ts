/**
 * SB-3 archive admission on the REAL Remote runner: the startup `--preset`
 * write gated by the ONE root archive fact, and the archived-current posture
 * over the real `TuiApp` composer and exact-reference retirement port.
 *
 * Evidence level: headless application integration over the official Host +
 * Client wire. It is not a physical terminal check.
 * @module @xmoon76/dsh-pi-tui/runner-remote-archive-admission.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { Config as TuiConfigSchema } from '../../src/index.ts'
import { createInputMemoryRecall } from '../../src/client/history/memory-recall.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { applyRunnerWithRuntime } from '../../src/app/bootstrap.ts'
import type { RemoteApplicationOverride } from '../../src/app/application-runtime.ts'
import { createRemoteApplicationRuntime } from '../support/m3-inprocess/application-runtime.ts'
import { createRemoteApplicationHostFixture, waitFor } from '../support/remote-application-fixture.ts'
import { ownTransportTeardown } from '../support/transport-teardown-ownership.ts'
import { installVirtualProcessTerminal } from '../support/runner-harness.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

type HostFixture = Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>
type RemoteAggregate = Awaited<ReturnType<typeof createRemoteApplicationRuntime>>

interface RetirementCall {
  readonly sessionId: string
  readonly mode: string
}

function instrumentRunner(life: TestLifecycle): {
  readonly apps: TuiApp[]
  readonly notices: string[]
  readonly retirements: RetirementCall[]
} {
  const apps: TuiApp[] = []
  const notices: string[] = []
  const retirements: RetirementCall[] = []
  const originalStart = TuiApp.prototype.start
  TuiApp.prototype.start = function patchedStart(this: TuiApp) {
    apps.push(this)
    return originalStart.call(this)
  }
  const originalNotify = TuiApp.prototype.notify
  TuiApp.prototype.notify = function patchedNotify(this: TuiApp, text: string, kind?: 'info' | 'error') {
    notices.push(text)
    return originalNotify.call(this, text, kind)
  }
  life.defer(() => {
    TuiApp.prototype.start = originalStart
    TuiApp.prototype.notify = originalNotify
  })
  return { apps, notices, retirements }
}

async function mountRunner(
  life: TestLifecycle,
  host: HostFixture,
  presetId: string,
  resumeSessionId: string,
  apps: TuiApp[],
  retirements: RetirementCall[],
  options: {
    readonly launchPresetId?: string
    readonly workspaceArchive?: unknown
    readonly beforeMount?: (aggregate: RemoteAggregate) => void
  } = {},
): Promise<void> {
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = host.workRoot
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const aggregate: RemoteAggregate = await createRemoteApplicationRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
    clientUiStartup: { sessionId: resumeSessionId },
  })
  const ownership = ownTransportTeardown(aggregate.selected)
  life.defer(ownership.runFallback)
  options.beforeMount?.(aggregate)
  // Observe the REAL retirement port the runner consumes: the archived detach
  // calls it only after its gate/barrier commit.
  const owners = aggregate.selected.owners
  const originalRetire = aggregate.selected.retirement.retire.bind(aggregate.selected.retirement)
  aggregate.selected.retirement.retire = async (owner, mode) => {
    retirements.push({ sessionId: owners.sessionId(owner), mode })
    return originalRetire(owner, mode)
  }
  host.ctx.provide('appExit', () => {})
  const { TUI_STARTUP_SERVICE } = await import('../../src/startup.ts')
  host.ctx.provide(TUI_STARTUP_SERVICE, {
    sessionId: resumeSessionId,
    shippedPresetRoot: host.workRoot,
    ...options.launchPresetId === undefined ? {} : { presetId: options.launchPresetId },
  })
  const override: RemoteApplicationOverride = {
    selected: aggregate.selected,
    presentation: aggregate.presentation,
    extensionService: aggregate.clientUi.extensionService,
    inputRecall: createInputMemoryRecall(),
    ...options.workspaceArchive === undefined ? {} : { workspaceArchive: options.workspaceArchive as never },
  }
  const fiber = host.ctx.plugin(pluginCtx => {
    applyRunnerWithRuntime(
      pluginCtx,
      TuiConfigSchema({ fullscreen: 'off', sessionId: resumeSessionId } as never),
      override,
    )
  })
  life.defer(async () => { await fiber.dispose() })
  await fiber
  await waitFor('the Remote runner paints', () => apps.length === 1 && apps[0]!.getDraft() !== undefined, 20_000)
}

test('a non-empty draft keeps the archived Remote current owner and its disposal re-drives ONE detach', async (t) => {
  const life = testLifecycle(t)
  const vt = new VirtualTerminal(110, 32)
  life.defer(installVirtualProcessTerminal(vt))
  const { apps, notices, retirements } = instrumentRunner(life)
  const presetId = 'sb3-archive-posture-preset'
  const host = await createRemoteApplicationHostFixture(life, presetId)
  const sessionId = 'sb3-archive-posture-a'
  await host.harness.create(SessionId(sessionId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  await mountRunner(life, host, presetId, sessionId, apps, retirements)
  const app = apps[0]!
  await waitFor('the resumed Session paints', () => vt.getViewport().join('').length > 0, 20_000)
  app.setDraft('keep this draft')
  assert.equal(app.getDraft(), 'keep this draft')

  const registry = host.ctx.get('workspaceRegistry') as {
    archiveSession(id: string, options?: { readonly stopActivity?: boolean }): Promise<void>
  }
  await registry.archiveSession(sessionId, { stopActivity: false })
  // The ordinary Remote clear does NOT wait for the PiTUI main draft. The
  // draft stays editable in the sessionless composer; no archive posture
  // notice/hold is painted.
  await waitFor('the ordinary archived clear', () => retirements.length === 1, 20_000)
  assert.deepEqual(retirements[0], { sessionId, mode: 'transition' },
    'the ONE release names the exact captured Session through the detach-client retirement')
  assert.equal(app.getDraft(), 'keep this draft', 'the PiTUI main draft remains editable in sessionless state')
  assert.ok(!notices.includes('Archived · resolve draft'), 'the ordinary clear paints no archive posture notice')
  // The Host keeps the Session and its Agent: a Client detach never stops it.
  assert.ok(host.ctx.sessions.get(SessionId(sessionId)) !== undefined,
    'the Host Session survives the Client detach')
  assert.equal(retirements.filter(entry => entry.sessionId === sessionId).length, 1,
    'the exact reference is released exactly once')
})

test('an idle archived Remote current owner publishes live->none through ONE exact detach', async (t) => {
  const life = testLifecycle(t)
  const vt = new VirtualTerminal(110, 32)
  life.defer(installVirtualProcessTerminal(vt))
  const { apps, retirements } = instrumentRunner(life)
  const presetId = 'sb3-archive-posture-empty-preset'
  const host = await createRemoteApplicationHostFixture(life, presetId)
  const sessionId = 'sb3-archive-posture-empty'
  await host.harness.create(SessionId(sessionId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  await mountRunner(life, host, presetId, sessionId, apps, retirements)
  assert.equal(apps[0]!.getDraft(), '', 'precondition: the composer carries no unresolved content')

  const registry = host.ctx.get('workspaceRegistry') as {
    archiveSession(id: string, options?: { readonly stopActivity?: boolean }): Promise<void>
  }
  await registry.archiveSession(sessionId, { stopActivity: false })
  await waitFor('the exact detach', () => retirements.length === 1, 20_000)
  assert.deepEqual(retirements[0], { sessionId, mode: 'transition' },
    'the live->none publication releases the exact Client reference once through the detach-client retirement')
  assert.ok(host.ctx.sessions.get(SessionId(sessionId)) !== undefined,
    'the Host Session is never stopped or destroyed by the Client detach')
  assert.equal(retirements.length, 1, 'no second release and no retry')
})

/** A controlled root archive fact: the startup admission reads it directly. */
function archiveObservation(state: () => 'current' | 'archived' | 'unknown'): unknown {
  return {
    archiveState: () => state(),
    whenReady: () => Promise.resolve(),
    revision: () => 0,
    subscribe: () => () => {},
    snapshot: () => ({
      items: [],
      archivedSessionIds: new Set<string>(),
      pinnedSessionIds: [],
      revision: 0,
      generation: undefined,
      state: 'ready',
    }),
    currentGeneration: () => undefined,
    start: () => {},
    dispose: () => {},
  }
}

function diagLogOf(host: HostFixture): string {
  return readFileSync(join(host.workRoot, 'logs', `pi-tui-${process.pid}.log`), 'utf8')
}

test('an unknown root refuses the runner startup --preset with zero Host select', async (t) => {
  const life = testLifecycle(t)
  const vt = new VirtualTerminal(110, 32)
  life.defer(installVirtualProcessTerminal(vt))
  const { apps, retirements } = instrumentRunner(life)
  const presetId = 'sb3-r3b-preset'
  const host = await createRemoteApplicationHostFixture(life, presetId)
  const sessionId = 'sb3-r3b-resume'
  const presets = host.ctx.get('agentPresets') as unknown as {
    register(entry: { id: string; name: string; plugins: never[] }): unknown
    select(agent: unknown, id: string): Promise<unknown>
  }
  await presets.register({ id: 'alternate', name: 'Alternate', plugins: [] })
  const selects: string[] = []
  const originalSelect = presets.select.bind(presets)
  presets.select = async (agent: unknown, id: string) => {
    selects.push(id)
    return originalSelect(agent, id)
  }
  await host.harness.create(SessionId(sessionId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })

  await mountRunner(life, host, presetId, sessionId, apps, retirements, {
    launchPresetId: 'alternate',
    workspaceArchive: archiveObservation(() => 'unknown'),
  })
  await waitFor('the resumed owner is published', () => vt.getViewport().join('').length > 0, 20_000)
  assert.equal(apps.length, 1, 'the runner still mounts and publishes the resumed owner')
  assert.deepEqual(selects, [], 'an unknown root admits ZERO preset select dispatches')
  const log = diagLogOf(host)
  assert.match(log, /preset refused on remote resume by archive admission/u,
    'the real refusal warning names the startup admission')
  assert.match(log, /session=sb3-r3b-resume.*state=unknown|state=unknown.*session=sb3-r3b-resume/isu,
    'the warning keeps the REAL unknown state, never a fabricated archive')
  assert.equal(retirements.length, 0, 'a refused preset write never retires the published owner')
})

test('a known-current root applies the startup --preset through the Host once', async (t) => {
  const life = testLifecycle(t)
  const vt = new VirtualTerminal(110, 32)
  life.defer(installVirtualProcessTerminal(vt))
  const { apps, retirements } = instrumentRunner(life)
  const presetId = 'sb3-r3b-current-preset'
  const host = await createRemoteApplicationHostFixture(life, presetId)
  const sessionId = 'sb3-r3b-current-resume'
  const presets = host.ctx.get('agentPresets') as unknown as {
    register(entry: { id: string; name: string; plugins: never[] }): unknown
    select(agent: unknown, id: string): Promise<unknown>
  }
  await presets.register({ id: 'alternate', name: 'Alternate', plugins: [] })
  const selects: string[] = []
  const originalSelect = presets.select.bind(presets)
  presets.select = async (agent: unknown, id: string) => {
    selects.push(id)
    return originalSelect(agent, id)
  }
  await host.harness.create(SessionId(sessionId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })

  await mountRunner(life, host, presetId, sessionId, apps, retirements, {
    launchPresetId: 'alternate',
    workspaceArchive: archiveObservation(() => 'current'),
  })
  await waitFor('the startup preset select', () => selects.length === 1, 20_000)
  assert.deepEqual(selects, ['alternate'], 'the known-current control dispatches the requested preset exactly once')
  const log = diagLogOf(host)
  assert.match(log, /preset applied on remote resume/u,
    'the committed Host selection is the truthful positive result')
  assert.doesNotMatch(log, /preset refused on remote resume by archive admission/u)
  assert.equal(retirements.length, 0, 'a preset write never retires the owner')
})

test('an archived fact accepted after the open cut is reconciled once the posture owner is ready (no second frame)', async (t) => {
  const life = testLifecycle(t)
  const vt = new VirtualTerminal(110, 32)
  life.defer(installVirtualProcessTerminal(vt))
  const { apps, notices, retirements } = instrumentRunner(life)
  const presetId = 'sb3-window-preset'
  const host = await createRemoteApplicationHostFixture(life, presetId)
  const sessionId = 'sb3-window-resume'
  const presets = host.ctx.get('agentPresets') as unknown as {
    register(entry: { id: string; name: string; plugins: never[] }): unknown
    select(agent: unknown, id: string): Promise<unknown>
  }
  await presets.register({ id: 'alternate', name: 'Alternate', plugins: [] })
  const selects: string[] = []
  const originalSelect = presets.select.bind(presets)
  presets.select = async (agent: unknown, id: string) => {
    selects.push(id)
    return originalSelect(agent, id)
  }
  // The archive fact is current through the open cut and the admitted startup
  // preset write; it flips ONLY while the post-publication posture owner is
  // subscribing (the owner is already mounted, the subscription is not yet
  // installed). No archive frame is published, so only the immediate
  // reconciliation after install can react.
  let state: 'current' | 'archived' | 'unknown' = 'current'
  let flippedAtSubscribe = false
  const observation = {
    ...(archiveObservation(() => state) as Record<string, unknown>),
    subscribe: () => {
      flippedAtSubscribe = true
      state = 'archived'
      return () => {}
    },
  }
  await host.harness.create(SessionId(sessionId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })

  await mountRunner(life, host, presetId, sessionId, apps, retirements, {
    launchPresetId: 'alternate',
    workspaceArchive: observation,
  })
  assert.deepEqual(selects, ['alternate'], 'the startup write was admitted on the current fact before the posture owner subscribed')
  assert.equal(flippedAtSubscribe, true, 'the fact flipped at the post-publication subscribe, not before the open')
  await waitFor('the post-ready reconciliation detaches the archived owner', () => retirements.length === 1, 20_000)
  assert.deepEqual(retirements[0], { sessionId, mode: 'transition' },
    'the exact owner is released once by the initial reconciliation')
  assert.equal(notices.length, 0, 'the archived empty owner detaches instead of painting a stale posture')
  assert.ok(host.ctx.sessions.get(SessionId(sessionId)) !== undefined, 'the Host Session survives')
  assert.equal(apps.length, 1, 'the same mounted surface owns the publication and the detach')
})

test('an admitted held write keeps the owner restricted until its REAL settlement, then detaches once', async (t) => {
  const life = testLifecycle(t)
  const vt = new VirtualTerminal(110, 32)
  life.defer(installVirtualProcessTerminal(vt))
  const { apps, notices, retirements } = instrumentRunner(life)
  const presetId = 'sb3-held-write-preset'
  const host = await createRemoteApplicationHostFixture(life, presetId)
  const sessionId = 'sb3-held-write-a'
  await host.harness.create(SessionId(sessionId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  let promptCalls = 0
  let onAccepted: (() => void) | undefined
  let releasePrompt!: (outcome: { kind: 'committed'; value: undefined }) => void
  const heldPrompt = new Promise<{ kind: 'committed'; value: undefined }>(resolve => { releasePrompt = resolve })
  await mountRunner(life, host, presetId, sessionId, apps, retirements, {
    beforeMount: (aggregate) => {
      const writer = aggregate.selected.backend.sessionWriter as unknown as {
        prompt(...args: unknown[]): Promise<unknown>
      }
      writer.prompt = async (_sessionId: unknown, _message: unknown, _mode: unknown, options?: { onAccepted?: () => void }) => {
        promptCalls += 1
        onAccepted = options?.onAccepted
        return heldPrompt
      }
    },
  })
  // Cleanup MUST settle the held write BEFORE the runner fiber teardown: a
  // failed assertion here must never leave the runner awaiting an in-flight
  // submission (the later-deferred cleanup runs first).
  life.defer(() => {
    onAccepted?.()
    releasePrompt({ kind: 'committed', value: undefined })
  })
  const app = apps[0]!
  app.setDraft('held write text')
  app.submitDraft()
  await waitFor('the admitted write reaches the held Host dispatch', () => promptCalls === 1, 20_000)
  onAccepted?.()
  await waitFor('the accepted submission clears the draft', () => app.getDraft() === '', 20_000)

  const registry = host.ctx.get('workspaceRegistry') as {
    archiveSession(id: string, options?: { readonly stopActivity?: boolean }): Promise<void>
  }
  await registry.archiveSession(sessionId, { stopActivity: false })
  // The accepted write has entered the session writer barrier (the held Host
  // dispatch), so the ordinary clear must wait for its REAL settlement. This
  // is not the outer submission aggregate: the barrier task owns the wait.
  for (let turn = 0; turn < 5; turn += 1) await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(retirements.length, 0,
    'the barrier-held admitted write keeps the exact current owner')
  assert.equal(notices.filter(text => text === 'Archived · resolve').length, 0,
    'the ordinary clear paints no archive posture notice')
  releasePrompt({ kind: 'committed', value: undefined })
  await waitFor('the real settlement publishes the ordinary clear', () => retirements.length === 1, 20_000)
  assert.deepEqual(retirements[0], { sessionId, mode: 'transition' },
    'exactly ONE exact-reference release follows the real barrier settlement')
  await new Promise<void>(resolve => setTimeout(resolve, 20))
  assert.equal(retirements.length, 1, 'the later write settlement never duplicates the clear')
  assert.ok(host.ctx.sessions.get(SessionId(sessionId)) !== undefined, 'the Host Session survives the detach')
})
