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
import { createDiag } from '../../../src/runtime/process/diagnostics.ts'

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
  assert.ok((source.match(/^\s*companionRouter,$/gmu) ?? []).length >= 2, 'surface and command receive the gated router')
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
  assert.match(source, /disposeCompanionController: \(\) => \{ companionController\?\.dispose\(\) \}/u)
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
