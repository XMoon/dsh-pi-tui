/**
 * SB-3 archived-current posture on the REAL Remote runner: the ONE Client-root
 * archive observation, the real `TuiApp` composer and the real exact-reference
 * retirement port. A non-empty draft keeps the archived current owner; a real
 * draft disposal re-drives the SAME detach proof without a second registry
 * frame, releases the exact Client reference once and never stops the Host.
 *
 * Evidence level: headless application integration over the official Host +
 * Client wire. It is not a physical terminal check.
 * @module @xmoon76/dsh-pi-tui/runner-remote-archive-posture.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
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
    retirements.push({ sessionId: owners.sessionId(owner), mode })
    return originalRetire(owner, mode)
  }
  host.ctx.provide('appExit', () => {})
  const { TUI_STARTUP_SERVICE } = await import('../../src/startup.ts')
  host.ctx.provide(TUI_STARTUP_SERVICE, { sessionId: resumeSessionId, shippedPresetRoot: host.workRoot })
  const override: RemoteApplicationOverride = {
    selected: aggregate.selected,
    presentation: aggregate.presentation,
    extensionService: aggregate.clientUi.extensionService,
    inputRecall: createInputMemoryRecall(),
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
  await waitFor('the archived draft posture', () => notices.includes('Archived · resolve draft'), 20_000)
  assert.equal(retirements.length, 0,
    'the exact current owner is retained while the real composer still carries the draft')
  assert.equal(app.getDraft(), 'keep this draft', 'the draft is untouched by the archived posture')

  // The REAL draft-disposal edge re-proves the detach: no second archive frame
  // is injected.
  app.setDraft('')
  await waitFor('the exact archived detach', () => retirements.length === 1, 20_000)
  assert.deepEqual(retirements[0], { sessionId, mode: 'transition' },
    'the ONE release names the exact captured Session through the detach-client retirement')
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
