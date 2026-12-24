import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { createSurfaceLifecycle } from '../../../src/app/bootstrap/lifecycle.ts'
import {
  createGatedCompanionRouter,
  type CompanionOpenRouter,
  type CompanionTargetSpec,
} from '../../../src/app/companion/open-router.ts'
import { createSessionHubTerminalAttach } from '../../../src/app/bootstrap/companion-terminal-host.ts'
import { companionPanelSurfaceOptions } from '../../../src/app/bootstrap/companion-panel-assembly.ts'
import { createDiag } from '../../../src/runtime/process/diagnostics.ts'
import type { RemoteCompanionPanelCapability } from '../../../src/app/application-runtime.ts'
import type { WebTerminalId } from '@deepseek-ai/dsh-api-terminal-controller/types'

const noop = (): void => {}

function lifecycleHarness(steps: string[]): ReturnType<typeof createSurfaceLifecycle> {
  let cleaned = false
  const surface = new Proxy({
    whenRendererReleased: () => Promise.resolve(),
    disposePluginManager: noop,
    disposeJobEvents: noop,
    disposeJobObservation: noop,
    disposeTaskBrowser: noop,
    dispose: () => { steps.push('surface') },
  }, { get: (target, key) => Reflect.get(target, key) ?? noop }) as never
  return createSurfaceLifecycle({
    diag: createDiag({ filePath: undefined, stderrLevel: 'off', sinks: [{ write: noop }] }),
    isCleanedUp: () => cleaned,
    markCleanedUp: () => { cleaned = true },
    surface,
    abortLifecycle: noop,
    disposeExitIntent: noop,
    disposeViewer: noop,
    clearDraftImages: noop,
    clearDraftFiles: noop,
    disposeCommandCatalog: noop,
    cancelDeferredStatus: noop,
    disposeFooterCommand: noop,
    disposeLocalShell: noop,
    disposePastedImageIntake: noop,
    disposeHerdrReporter: noop,
    disposeProgramResume: noop,
    disposeRemoteProgressGeneration: () => { steps.push('remote-progress') },
    disposeCompanionController: () => { steps.push('companion-controller') },
    retireOwnedSession: async () => ({}) as never,
    disposeSelectedTransport: async () => {},
    releaseDiagnosticScope: noop,
    abandonDiagnosticScope: noop,
    registerDisposal: noop,
    whenRendererAcquired: () => Promise.resolve(),
  })
}

test('surface lifecycle orders the companion controller disposal inside the surface release batch', async () => {
  const steps: string[] = []
  const lifecycle = lifecycleHarness(steps)
  await lifecycle.disposeSurface()
  assert.deepEqual(steps, ['remote-progress', 'companion-controller', 'surface'])
})

test('bootstrap constructs the companion controller synchronously only from companionLaunch and gates the live TSP state', () => {
  const source = readFileSync(join(process.cwd(), 'src/app/bootstrap.ts'), 'utf8')
  const guard = 'if (startupSettlement?.companionLaunch !== undefined) {'
  const guardAt = source.indexOf(guard)
  assert.ok(guardAt >= 0, 'bootstrap has the companionLaunch construction guard')
  const createAt = source.indexOf('createCompanionPaneController({', guardAt)
  assert.ok(createAt > guardAt, 'bootstrap constructs the companion controller inside that guard')
  assert.equal(/\bawait\b/u.test(source.slice(guardAt, createAt)), false, 'controller construction is synchronous')
  assert.match(source, /const companionRouter = createGatedCompanionRouter\(\(\) => companionController, \(\) => tspRendererActive\)/u)
  assert.match(source, /\.\.\.companionPanelSurfaceOptions\(override, companionMode\),/u,
    'the mounted surface receives the companion panel relay through the main-state-only admission helper')
  assert.equal((source.match(/^\s*companionRouter,$/gmu) ?? []).length, 2,
    'the surface and the locked Side controller receive the gated router')
  const commandAt = source.indexOf('createCommandSurface<ModelSelection, SessionId, Agent>({')
  assert.ok(commandAt >= 0)
  const commandBlock = source.slice(commandAt, commandAt + 600)
  assert.equal(commandBlock.includes('companionRouter'), false, 'command surface no longer receives the companion router')
  assert.match(commandBlock, /openTerminalsHub: \(\) => surface\.openSessionHub\('terminals'\)/u)
  const hubAt = source.indexOf('surface.attachSessionHub({')
  assert.ok(hubAt >= 0)
  const hubBlock = source.slice(hubAt, hubAt + 3000)
  assert.match(source, /const activeParentSessionId = \(\): string \| undefined =>\s*sideSurfaceRef\?\.activeSideRef\(\)\?\.parentSessionId \?\? ownership\.currentSessionId\(\)/u)
  assert.match(hubBlock, /terminal: backend\.terminal,/u)
  assert.match(hubBlock, /canSplitRight: \(\) => companionRouter\.canSplitRight\('terminal'\),/u)
  const attachAt = hubBlock.indexOf('attachTerminal: createSessionHubTerminalAttach({')
  assert.ok(attachAt >= 0, 'attachSessionHub injects the shared terminal attach seam')
  const attachBlock = hubBlock.slice(attachAt, hubBlock.indexOf('router: companionRouter,', attachAt) + 40)
  assert.match(attachBlock, /activeParentSessionId,/u)
  assert.match(attachBlock, /runExclusive: run => surface\.app\.runExclusiveTerminal\(run\)/u)
  assert.match(attachBlock, /runAttach: \(sessionId, terminalId\) => runTerminalAttach\(\{[\s\S]*?port: backend\.terminal,[\s\S]*?sessionId,[\s\S]*?terminalId,/u)
  assert.match(attachBlock, /router: companionRouter,/u)
  assert.equal(attachBlock.includes('cwd:'), false, 'the terminal attach wiring never leaks a Host cwd')
  const readyAt = source.indexOf('startupSettlement?.surfaceReady()')
  const rendererAt = source.indexOf('const tspRenderer = rendererMount !== undefined', readyAt)
  const probeAt = source.indexOf("runDetached('companion host warm probe'", rendererAt)
  assert.ok(readyAt >= 0 && rendererAt > readyAt && probeAt > rendererAt, 'warmProbe sits after surfaceReady and the renderer decision')
  assert.match(
    source.slice(rendererAt, probeAt),
    /if \(!tspRenderer && companionController !== undefined\) \{/u,
    'TSP ownership and an absent controller skip the warm probe',
  )
  assert.match(source.slice(probeAt, probeAt + 200), /runDetached\('companion host warm probe', \(\) => controller\.warmProbe\(\), \{ diag \}\)/u)
})

test('the gated router disables split and delegates fullscreen when TSP owns the surface', async () => {
  let fallbacks = 0
  let controllerOpens = 0
  let blocked = false
  const controller: CompanionOpenRouter = {
    canSplitRight: () => true,
    open: async () => {
      controllerOpens += 1
      return { kind: 'opened-pane', host: 'fake', paneId: 'pane-1' }
    },
  }
  const router = createGatedCompanionRouter(() => controller, () => blocked)
  const spec: CompanionTargetSpec = {
    targetKey: 'job:session-1:job-1',
    panelId: 'job',
    slotClass: 'readonly-inspector',
    title: 'Job',
    payload: { kind: 'job', sessionId: 'session-1', jobId: 'job-1' },
    openFullscreen: async () => { fallbacks += 1 },
  }
  assert.equal(router.canSplitRight(), true)
  blocked = true
  assert.equal(router.canSplitRight(), false)
  const fallback = await router.open(spec)
  assert.equal(fallback.kind, 'opened-fullscreen')
  assert.equal(fallbacks, 1)
  assert.equal(controllerOpens, 0)
  blocked = false
  const split = await router.open(spec)
  assert.equal(split.kind, 'opened-pane')
  assert.equal(controllerOpens, 1)
})

test('companionPanelSurfaceOptions admits the relay only to a main-state surface with a mounted capability', () => {
  const capability = { marker: 'companion-panel-capability' } as unknown as RemoteCompanionPanelCapability
  assert.deepEqual(companionPanelSurfaceOptions({ companionPanel: capability }, false), {
    companionPanel: capability,
  })
  assert.deepEqual(companionPanelSurfaceOptions({ companionPanel: capability }, true), {})
  assert.deepEqual(companionPanelSurfaceOptions({}, false), {})
  assert.deepEqual(companionPanelSurfaceOptions({}, true), {})
})

test('terminal attach validates the parent at entry and before fullscreen fallback, routing via CompanionOpenRouter', async () => {
  let activeParent: string | undefined = 'session-1'
  let exclusiveCalls = 0
  let attachCalls = 0
  const opens: Array<{ readonly spec: CompanionTargetSpec; readonly options: unknown }> = []
  let routerOpen: CompanionOpenRouter['open'] = async (spec, options) => {
    opens.push({ spec, options })
    return { kind: 'opened-pane', host: 'tmux', paneId: '%1' }
  }
  const attach = createSessionHubTerminalAttach({
    activeParentSessionId: () => activeParent,
    runExclusive: async (run) => {
      exclusiveCalls += 1
      return { ok: true, value: await run() }
    },
    runAttach: async () => {
      attachCalls += 1
      return { reason: 'exited', info: undefined, error: 'fenced' }
    },
    router: {
      canSplitRight: () => true,
      open: (spec, options) => routerOpen(spec, options),
    },
  })
  const id = 'term-1' as WebTerminalId
  const split = await attach('session-1', id, { title: 'Build' })
  assert.deepEqual(split, { kind: 'pane', result: { kind: 'opened-pane', host: 'tmux', paneId: '%1' } })
  assert.equal(exclusiveCalls, 0)
  assert.equal(opens[0]!.spec.targetKey, 'terminal:session-1:term-1')
  assert.equal(opens[0]!.spec.slotClass, 'interactive')
  assert.equal(opens[0]!.spec.title, 'Build')
  assert.deepEqual(opens[0]!.spec.payload, { kind: 'terminal', sessionId: 'session-1', terminalId: id })
  assert.equal(Object.hasOwn(opens[0]!.spec, 'cwd'), false)
  assert.equal((opens[0]!.options as { readonly forceFullscreen?: boolean }).forceFullscreen, undefined)

  activeParent = 'session-2'
  const staleAtEntry = await attach('session-1', id)
  assert.deepEqual(staleAtEntry, { kind: 'pane', result: { kind: 'deduped-in-flight' } })
  assert.equal(opens.length, 1, 'stale entry never opens the router')
  assert.equal(exclusiveCalls, 0)

  activeParent = 'session-1'
  routerOpen = async (spec, options) => {
    opens.push({ spec, options })
    activeParent = 'session-2'
    await spec.openFullscreen()
    return { kind: 'opened-fullscreen', reason: 'split-failed' }
  }
  const staleFallback = await attach('session-1', id)
  assert.deepEqual(staleFallback, { kind: 'pane', result: { kind: 'deduped-in-flight' } })
  assert.equal(exclusiveCalls, 0, 'an async split fallback with a changed parent skips runExclusiveTerminal')
  assert.equal(attachCalls, 0)

  activeParent = 'session-1'
  routerOpen = async (spec, options) => {
    opens.push({ spec, options })
    await spec.openFullscreen()
    return { kind: 'opened-fullscreen', reason: 'forced' }
  }
  const fullscreen = await attach('session-1', id, { forceFullscreen: true, title: 'Build' })
  assert.equal(exclusiveCalls, 1)
  assert.equal(attachCalls, 1)
  assert.equal((opens.at(-1)!.options as { readonly forceFullscreen?: boolean }).forceFullscreen, true)
  assert.deepEqual(fullscreen, {
    kind: 'fullscreen',
    outcome: { ok: true, value: { reason: 'exited', error: 'fenced' } },
  })
})
