import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createSessionStartupHelpers } from '../../src/app/bootstrap/session-startup.ts'
import type { RemoteApplicationSources } from '../../src/app/application-runtime.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'

// The real event → Dock composition is covered by remote-activity-lifecycle.
// This narrow witness covers cache reads before the next owner/window hydrate.
function harness() {
  let sessionId = 's'
  let generation = 1
  let running: boolean | undefined
  let transport: object | undefined = {}
  const noop = () => {}
  const helpers = createSessionStartupHelpers({
    isRemote: true,
    pendingPresetId: () => undefined,
    launchPresetId: () => undefined,
    resolvePresetRoster: () => undefined,
    warn: noop,
    diag: { info: noop, warn: noop, error: noop, debug: noop, dispose: noop } as unknown as Diag,
    composeDirect: async () => { throw new Error('Remote never composes a Direct agent') },
    currentAgent: () => undefined,
    composedPresetRoster: () => undefined,
    recordedPresetOf: () => undefined,
    currentSessionId: () => sessionId,
    sessionPresetProjectionOf: () => undefined,
    sessionBlankOf: () => undefined,
    generation: () => generation,
    remoteSources: {
      sessionFacts: {
        captureTransportToken: () => transport,
        isTransportTokenCurrent: (_id: string, token: unknown) => transport !== undefined && token === transport,
        running: () => running,
      },
    } as unknown as RemoteApplicationSources,
  })
  return {
    helpers,
    setRunning: (next: boolean | undefined) => { running = next },
    setSession: (next: string) => { sessionId = next },
    bumpGeneration: () => { generation += 1 },
    replaceTransport: () => { transport = {} },
    loseTransport: () => { transport = undefined },
    seed: (fold: boolean, proven: boolean) => {
      helpers.seedWorkingFold({ generation, sessionId, transportToken: transport, fold, proven })
    },
  }
}

test('an unproven window reads the live running fact until a durable turn boundary establishes proof', () => {
  const h = harness()
  h.seed(true, false)
  h.setRunning(false)
  assert.equal(h.helpers.currentWorkingFromLog(), false)
  h.setRunning(true)
  assert.equal(h.helpers.currentWorkingFromLog(), true)
  h.setRunning(undefined)
  assert.equal(h.helpers.currentWorkingFromLog(), false)
  h.helpers.observeWorkingTurnBoundary('s', { type: 'turn/start' })
  assert.equal(h.helpers.currentWorkingFromLog(), true)
  h.helpers.observeWorkingTurnBoundary('s', { type: 'compaction/start' })
  assert.equal(h.helpers.currentWorkingFromLog(), true)
})

test('the working-fold cache never survives a replaced owner or transport, and missing transport cannot establish proof', () => {
  const h = harness()
  h.setRunning(false)
  h.seed(true, true)
  assert.equal(h.helpers.currentWorkingFromLog(), true)
  h.bumpGeneration()
  assert.equal(h.helpers.currentWorkingFromLog(), false)
  h.seed(true, true)
  h.setSession('next')
  assert.equal(h.helpers.currentWorkingFromLog(), false)
  h.helpers.observeWorkingTurnBoundary('s', { type: 'turn/start' })
  assert.equal(h.helpers.currentWorkingFromLog(), false)
  h.seed(true, true)
  h.replaceTransport()
  assert.equal(h.helpers.currentWorkingFromLog(), false)
  h.loseTransport()
  h.helpers.observeWorkingTurnBoundary('next', { type: 'turn/start' })
  assert.equal(h.helpers.currentWorkingFromLog(), false)
  h.replaceTransport()
  h.helpers.observeWorkingTurnBoundary('next', { type: 'turn/start' })
  assert.equal(h.helpers.currentWorkingFromLog(), true)
})
