/**
 * The Remote fresh authoritative Backend read and the exit-time Host-stop gate.
 *
 * F1 Path 3 (A14): the production `RemoteConfigPort.backendStartupPreference.readFresh()`
 * over the real mirror (fake official transport) forces a NEW official settings read
 * — never a stale snapshot or a previously-started in-flight refresh — so a concurrent
 * revert by another Client (with its notification still delayed) is observed before
 * any Host stop is authorized. The read result feeds the REAL Host-stop eligibility
 * decision (the production `hostStopEligible` shape).
 *
 * Evidence: real Remote config adapter + mirror freshness + the eligibility decision
 * (L5 composition). No PTY needed.
 * @module @xmoon76/dsh-pi-tui/remote-fresh-read.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'

import { RemoteConfigPort } from '../../src/runtime/remote/config-remote.ts'
import { createExitController } from '../../src/app/bootstrap/exit.ts'
import { createExitIntentCoordinator } from '../../src/app/bootstrap/exit-intent.ts'
import type { ExitChoiceModel, SurfaceExitChoiceSeam } from '../../src/app/surface/exit-choice.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { createObservableGenerationHarness } from '../support/remote-generation.ts'

interface FakeNamespace { ns: string; value: Record<string, unknown>; user?: Record<string, unknown>; revision: number }

function remotePort(seed: (state: {
  namespaces: Map<string, FakeNamespace>
  describeFailure: { code: string; message: string } | undefined
  describeCount: { n: number }
}) => void) {
  const generation = createObservableGenerationHarness({ id: 'gen-1' })
  const state = {
    namespaces: new Map<string, FakeNamespace>(),
    describeFailure: undefined as { code: string; message: string } | undefined,
    describeCount: { n: 0 },
  }
  seed(state)
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const wire: Record<string, unknown> = {}
  const remote = {
    settings: {
      describe: async () => {
        state.describeCount.n += 1
        if (state.describeFailure !== undefined) return { ok: false as const, error: state.describeFailure }
        return {
          ok: true as const,
          value: {
            writable: true, hasDocument: true,
            namespaces: [...state.namespaces.values()].map(e => ({ ns: e.ns, value: structuredClone(e.value), ...(e.user === undefined ? {} : { user: structuredClone(e.user) }), revision: e.revision })),
          },
        }
      },
      mutate: async () => ({ ok: true as const, value: {} }),
    },
    llm: { listConfigurableProviders: async () => ({ ok: true as const, value: [] }) },
    permissionPresets: { catalog: async () => ({ ok: true as const, value: { options: [] } }) },
    agentPresets: { list: async () => ({ ok: true as const, value: { presets: [] } }) },
    $on(this: unknown, event: string, listener: (...args: unknown[]) => void) {
      if (this !== wire) throw new TypeError('unbound event seat')
      let set = listeners.get(event)
      if (set === undefined) { set = new Set(); listeners.set(event, set) }
      set.add(listener)
      return () => { set!.delete(listener) }
    },
  }
  for (const [key, value] of Object.entries(remote)) Object.defineProperty(wire, key, { get: () => value, enumerable: false, configurable: false })
  const port = new RemoteConfigPort({ remote: wire as never, connection: { generation: generation.source } })
  return { port, state, generation }
}

/**
 * Drive the PRODUCTION exit-intent coordinator over the REAL Remote config port
 * and let its commit enter the REAL exit controller. This is the missing seam
 * between "the Remote fresh read refuses a stale stop" and "no admin stop ran":
 * every decision below is made by production code; only the official wire is a
 * fixture (the same one the tests above use).
 */
async function driveHostStopThroughProduction(options: {
  readonly seed: Parameters<typeof remotePort>[0]
  readonly beforeStop: 'revert' | 'read-failure' | 'unchanged' | 'entry-failure'
}) {
  const { port, state } = remotePort(options.seed)
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off', sinks: [{ write: () => {} }] })
  const adminStops: string[] = []
  const exitCodes: number[] = []
  const commits: Array<{ workStopped: boolean; hostStopRequested?: boolean }> = []
  const models: ExitChoiceModel[] = []
  const confirm = Promise.withResolvers<ExitChoiceModel>()
  const exited = Promise.withResolvers<void>()
  const seam: SurfaceExitChoiceSeam = {
    open: model => { models.push(model); if (model.kind === 'daemon-host-stop' && model.phase === 'choose') confirm.resolve(model) },
    update: model => { models.push(model); if (model.kind === 'daemon-host-stop' && model.phase === 'choose') confirm.resolve(model) },
    close: () => {},
  }
  const { requestExit } = createExitController({
    diag,
    cleanup: () => {},
    hint: () => {},
    resumeHint: () => undefined,
    exit: code => { exitCodes.push(code); exited.resolve() },
    rendererReleased: () => 'released',
    adminStop: async () => {
      adminStops.push('stop')
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  // The production `hostStopEligible` shape from bootstrap.ts, over the REAL port.
  const coordinator = createExitIntentCoordinator({
    diag,
    facts: {
      currentBackend: () => 'daemon' as const,
      capture: () => ({ scope: { sessionId: undefined } as never, live: undefined, activity: 'idle' as const, shellRunning: false }),
      isScopeCurrent: () => true,
      hostStopIntentCurrent: () => true,
      hostStopReadinessCurrent: () => port.configReadiness() === 'ready',
      hostStopEligible: async () => {
        const fresh = await port.backendStartupPreference.readFresh()
        if (port.configReadiness() !== 'ready') return false
        return fresh?.backend === 'direct'
      },
    },
    commit: (options_) => {
      commits.push(options_)
      requestExit(options_.hostStopRequested === true ? { hostStopRequested: true } : undefined)
    },
    presenter: () => seam,
    stopCurrentWork: async () => ({ kind: 'stopped' }),
  })
  if (options.beforeStop === 'entry-failure') state.describeFailure = { code: 'settings/unavailable', message: 'boom' }
  coordinator.request('slash')
  if (options.beforeStop !== 'entry-failure') {
    const model = await confirm.promise
    assert.equal(port.backendStartupPreference.read()?.backend, 'direct')
    const describesBefore = state.describeCount.n
    if (options.beforeStop === 'revert') {
      const ns = state.namespaces.get('tui-startup')!
      ns.value = { backend: 'daemon' }
      ns.user = { backend: 'daemon' }
      ns.revision += 1
      assert.equal(port.backendStartupPreference.read()?.backend, 'direct', 'the delayed notification leaves a stale mirror')
    } else if (options.beforeStop === 'read-failure') {
      state.describeFailure = { code: 'settings/unavailable', message: 'boom' }
    }
    model.select('stop-host-and-exit')
    await exited.promise
    assert.ok(state.describeCount.n > describesBefore, 'acceptance forces a fresh authority read')
  } else {
    await exited.promise
  }
  coordinator.dispose()
  return { adminStops, exitCodes, commits, models, state }
}

test('the production Coordinator refuses the Stop on a fresh read that lost `direct`: ZERO admin stops', async () => {
  const run = await driveHostStopThroughProduction({
    seed: s => {
      s.namespaces.set('tui-startup', { ns: 'tui-startup', value: { backend: 'direct' }, user: { backend: 'direct' }, revision: 3 })
    },
    beforeStop: 'revert',
  })
  assert.ok(run.models.some(model => model.kind === 'daemon-host-stop'),
    'the confirm was offered while the read still said `direct`')
  assert.deepEqual(run.commits, [{ workStopped: false }],
    'the ACCEPT-time fresh read observed the revert, so the click commits a plain detach')
  assert.deepEqual(run.adminStops, [], 'the exit root ran NO admin stop')
  assert.deepEqual(run.exitCodes, [0], 'the Client exits as a plain detach')
})

test('the same connector runs exactly ONE admin stop when the fresh read still confirms `direct`', async () => {
  const run = await driveHostStopThroughProduction({
    seed: s => {
      s.namespaces.set('tui-startup', { ns: 'tui-startup', value: { backend: 'direct' }, user: { backend: 'direct' }, revision: 3 })
    },
    beforeStop: 'unchanged',
  })
  assert.ok(run.models.some(model => model.kind === 'daemon-host-stop'),
    'the fresh read confirms the conversion, so the confirm is offered')
  assert.deepEqual(run.commits, [{ workStopped: false, hostStopRequested: true }])
  assert.deepEqual(run.adminStops, ['stop'], 'exactly one admin stop')
  assert.deepEqual(run.exitCodes, [0], 'the control-plane verdict is the exit code')
})

for (const beforeStop of ['entry-failure', 'read-failure'] as const) {
  test(`an authoritative read failure (${beforeStop}) never executes an admin stop`, async () => {
    const run = await driveHostStopThroughProduction({
      seed: s => {
        s.namespaces.set('tui-startup', { ns: 'tui-startup', value: { backend: 'direct' }, revision: 3 })
      },
      beforeStop,
    })
    assert.equal(run.models.some(model => model.kind === 'daemon-host-stop' && model.phase === 'choose'), beforeStop === 'read-failure')
    assert.deepEqual(run.commits, [{ workStopped: false }])
    assert.deepEqual(run.adminStops, [])
    assert.deepEqual(run.exitCodes, [0])
  })
}
