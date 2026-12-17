/**
 * SB-3 archive admission on the REAL Remote runner: the startup `--preset`
 * write gated by the ONE root archive fact, and the archived-current posture
 * over the real `TuiApp` composer and exact-reference retirement port.
 *
 * Evidence level: headless application integration over the official Host +
 * Client wire. It is not a physical terminal check.
 * @module @xmoon76/dsh-pi-tui/runner-remote-archive-admission.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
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
import { launchProof } from '../support/runner-remote-presentation-fixture.ts'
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
  resumeSessionId: string,
  apps: TuiApp[],
  retirements: RetirementCall[],
  options: {
    readonly launchPresetId?: string
    readonly workspaceArchive?: unknown
    readonly launchWorkspace?: Parameters<typeof applyRunnerWithRuntime>[4]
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
  // Observe the REAL retirement port the runner consumes: the archived detach
  // calls it only after its gate/barrier commit.
  const owners = aggregate.selected.owners
  const originalRetire = aggregate.selected.retirement.retire.bind(aggregate.selected.retirement)
  aggregate.selected.retirement.retire = async (owner, mode) => {
    const sessionId = owners.sessionId(owner)
    // Record only AFTER the real retirement settled: a call that pushed before
    // the backend phases would not prove the reference/lease is gone.
    const report = await originalRetire(owner, mode)
    retirements.push({ sessionId, mode })
    return report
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
      undefined,
      options.launchWorkspace,
    )
  })
  life.defer(async () => { await fiber.dispose() })
  await fiber
  await waitFor('the Remote runner paints', () => apps.length === 1 && apps[0]!.getDraft() !== undefined, 20_000)
}

test('a non-empty PiTUI draft survives the archived Remote current owner ordinary sessionless clear', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const vt = new VirtualTerminal(110, 32)
  life.defer(installVirtualProcessTerminal(vt))
  const { apps, notices, retirements } = instrumentRunner(life)
  const presetId = 'sb3-archive-posture-preset'
  const host = await createRemoteApplicationHostFixture(life, presetId)
  const sessionId = 'sb3-archive-posture-a'
  await host.harness.create(SessionId(sessionId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  await mountRunner(life, host, sessionId, apps, retirements)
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
  assert.deepEqual(retirements, [{ sessionId, mode: 'transition' }])
})

test('archiving the live Session clears its skill/Host catalog locally and a new blank Session installs its own', { timeout: 45_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const vt = new VirtualTerminal(110, 32)
  life.defer(installVirtualProcessTerminal(vt))
  const { apps, retirements } = instrumentRunner(life)
  const host = await createRemoteApplicationHostFixture(life, 'sb3-archive-catalog-preset')
  const skills = host.ctx.skills as unknown as {
    register(skill: Record<string, unknown>): () => void
  }
  const disposeOldSkill = skills.register({
    name: 'archive-old-skill',
    description: 'Old live skill',
    content: '# old',
    source: 'runtime',
    invocation: { userInvocable: true, modelInvocable: true },
  })
  const sessionId = 'sb3-archive-catalog-a'
  const oldAgent = await host.harness.create(
    SessionId(sessionId),
    { provider: 'smoke', model: 'smoke' } as never,
    { cwd: host.anchorDir },
  )
  const commandsService = host.ctx.get('commands') as unknown as {
    register(def: { name: string; description: string; handler: () => { kind: 'success'; text: string } }, scope?: unknown): () => void
  }
  const disposeOldCommand = commandsService.register({
    name: 'archive-old-command',
    description: 'Old live Host command',
    handler: () => ({ kind: 'success', text: 'old command' }),
  }, oldAgent)
  const piTuiSkills = host.ctx.reflect.get('piTuiSkills') as {
    standing?: (...args: never[]) => Promise<unknown>
  } | undefined
  let standingCalls = 0
  if (piTuiSkills?.standing !== undefined) {
    const originalStanding = piTuiSkills.standing.bind(piTuiSkills)
    piTuiSkills.standing = (...args: never[]) => {
      standingCalls += 1
      return originalStanding(...args)
    }
    life.defer(() => { piTuiSkills.standing = originalStanding })
  }
  await mountRunner(life, host, sessionId, apps, retirements, {
    launchWorkspace: launchProof(host.anchorDir),
  })
  const app = apps[0]!
  const names = (): readonly string[] => app.commandCompletionsForTest().map(command => command.name)
  await waitFor('the live catalog installed the old skill and Host command', () =>
    names().includes('archive-old-skill') && names().includes('archive-old-command'), 20_000)
  const standingBefore = standingCalls

  const registry = host.ctx.get('workspaceRegistry') as {
    archiveSession(id: string, options?: { readonly stopActivity?: boolean }): Promise<void>
  }
  await registry.archiveSession(sessionId, { stopActivity: false })
  await waitFor('the archived live catalog was cleared locally', () =>
    retirements.length === 1
    && !names().includes('archive-old-skill')
    && !names().includes('archive-old-command'), 20_000)
  assert.ok(names().includes('exit'), 'Client built-ins remain available in the empty state')
  assert.equal(standingCalls, standingBefore, 'the live→none transition issues no standing Host read')

  disposeOldSkill()
  disposeOldCommand()
  const disposeFreshSkill = skills.register({
    name: 'archive-fresh-skill',
    description: 'Fresh live skill',
    content: '# fresh',
    source: 'runtime',
    invocation: { userInvocable: true, modelInvocable: true },
  })
  commandsService.register({
    name: 'archive-fresh-command',
    description: 'Fresh live Host command',
    handler: () => ({ kind: 'success', text: 'fresh command' }),
  })
  const submitApp = app as unknown as { setDraft(text: string): void; submitDraft(): void }
  submitApp.setDraft('/new')
  submitApp.submitDraft()
  await waitFor('a new blank Session starts', () =>
    host.ctx.sessions.list().some(session => String(session.id) !== sessionId), 20_000)
  await waitFor('the new live catalog installs its own skill and Host command', () =>
    names().includes('archive-fresh-skill') && names().includes('archive-fresh-command'), 20_000)
  assert.equal(names().includes('archive-old-skill'), false, 'the old skill never returns')
  assert.equal(names().includes('archive-old-command'), false, 'the old Host command never returns')
  assert.equal(standingCalls, standingBefore, 'the new live Session refreshes its own live catalog, never standing')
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
  return readFileSync(join(host.workRoot, 'logs', 'pi-tui-runtime', 'client', `runtime-${process.pid}.log`), 'utf8')
}

test('an unknown root refuses the runner startup --preset with zero Host select', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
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

  await mountRunner(life, host, sessionId, apps, retirements, {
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

test('a known-current startup applies the Host preset once without a separate root wait', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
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

  let whenReadyCalls = 0
  const observation = {
    ...(archiveObservation(() => 'current') as Record<string, unknown>),
    whenReady: () => {
      whenReadyCalls += 1
      return new Promise<void>(() => {})
    },
  }
  await mountRunner(life, host, sessionId, apps, retirements, {
    launchPresetId: 'alternate',
    workspaceArchive: observation,
  })
  assert.equal(whenReadyCalls, 0, 'the Remote startup does not pre-wait before its lifecycle open')
  await waitFor('the startup preset select', () => selects.length === 1, 20_000)
  assert.deepEqual(selects, ['alternate'], 'the known-current control dispatches the requested preset exactly once')
  const log = diagLogOf(host)
  assert.match(log, /preset applied on remote resume/u,
    'the committed Host selection is the truthful positive result')
  assert.doesNotMatch(log, /preset refused on remote resume by archive admission/u)
  assert.equal(retirements.length, 0, 'a preset write never retires the owner')
})

test('an archived fact accepted after the open cut is reconciled once the posture owner is ready (no second frame)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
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
  // reconciliation after install can react. Earlier root subscribers (the
  // SB-5 next-create removal consumer, bound before the first preflight) see
  // the fact still current.
  let state: 'current' | 'archived' | 'unknown' = 'current'
  let flippedAtSubscribe = false
  const observation = {
    ...(archiveObservation(() => state) as Record<string, unknown>),
    subscribe: () => {
      if (selects.length === 0) return () => {}
      flippedAtSubscribe = true
      state = 'archived'
      return () => {}
    },
  }
  await host.harness.create(SessionId(sessionId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })

  await mountRunner(life, host, sessionId, apps, retirements, {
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
