/**
 * M3-4 PR4 Step 6 permission qualification (supporting mapper/owner unit; no
 * L1–L6 level — the REAL Remote runner composition lives in the separate
 * `test/app/runner-remote-permission.vitest.ts`):
 *
 * The projection mapper:
 * - the permissions projection view ({currentValue}) maps onto the status
 *   DTO's permission field (well-formed only; foreign shapes read absent).
 *
 * The real status runtime (with controlled dependencies):
 * - cyclePermission over the PR4 authority: projection current → catalog
 *   next → exactly ONE semantic apply; applied does NOT install the value
 *   locally; a stale scope after the await repaints/notifies NOTHING for
 *   the replacement; unavailable surfaces truthfully; a rejected apply
 *   reports without retrying; authority cycle and select gestures never access
 *   Host services.
 *
 * @module @xmoon76/dsh-pi-tui/permission-cycle.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { detachedSessionStatus } from '../../src/runtime/session-status-projection.ts'
import { createStatusRuntime, type StatusRuntimeDeps } from '../../src/app/surface/status-runtime.ts'
import { displaySeamStub } from '../support/display-seam-stub.ts'

/* ──────────────────────── the projection mapper ──────────────────────── */

test('the permissions projection view maps onto the status DTO', () => {
  const status = detachedSessionStatus('s', {
    permissions: { currentValue: 'workspace-write' },
  }, undefined)
  assert.equal(status.permission, 'workspace-write')
})

test('a foreign/absent permissions view reads absent (never guessed)', () => {
  assert.equal(detachedSessionStatus('s', {}, undefined).permission, undefined)
  assert.equal(detachedSessionStatus('s', { permissions: null }, undefined).permission, undefined)
  assert.equal(detachedSessionStatus('s', { permissions: { currentValue: '' } }, undefined).permission, undefined)
  assert.equal(detachedSessionStatus('s', { permissions: { currentValue: 42 } }, undefined).permission, undefined)
})

/* ──────────────────── the cycle owner (§6.3) ─────────────────────────── */

/** A minimal surface double recording notifies. */
function harness(options: {
  readonly current?: string
  readonly withLiveAgent?: boolean
  readonly names?: readonly string[]
  /** The catalog read failed / never succeeded: the authority reports unknown. */
  readonly unknownCatalog?: boolean
  readonly outcome?: { kind: 'applied' } | { kind: 'unavailable'; cause: 'commands' | 'permission' } | { kind: 'indeterminate'; reason: string } | { kind: 'throw'; error: Error }
  readonly staleAfterApply?: boolean
  /** The transport token flips stale during the apply await (scope stays
   *  current — a same-id binding rollover WITHOUT a TUI owner commit). */
  readonly transportStaleAfterApply?: boolean
  /** The sync admission finds NO live scope (the sessionless surface). */
  readonly noScope?: boolean
  /** The authority's active Session identity (a Side id when a Side is displayed). */
  readonly targetSessionId?: string
}) {
  const applied: Array<{ sessionId: string; presetId: string }> = []
  /** The EXACT signal argument each apply received (undefined when the
   *  gesture owner supplies none). */
  const applySignals: Array<AbortSignal | undefined> = []
  const notices: Array<{ message: string; kind: 'info' | 'error' }> = []
  let scopeCurrent = true
  let hostAccesses = 0
  let transportCurrent = true
  const ctx = new Context()
  const deps = {
    // runOwned's mandatory diagnostics channel (the cycle is an OWNED
    // operation since PR4 §6.3).
    diag: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, dispose: () => {} },
    surface: {
      // The cycle's notices commit through the renderer-neutral display seam.
      display: displaySeamStub({
        notify: (message, kind) => { notices.push({ message, kind: kind ?? 'info' }) },
      }),
      status: { snapshot: () => ({}) },
      commitStatus: () => {},
    },
    isCleanedUp: () => false,
    liveAgent: () => options.withLiveAgent ? ({ session: { id: 'session-a' } }) as never : undefined,
    generation: () => 1,
    currentSessionId: () => 'session-a',
    measureContext: () => undefined,
    model: {
      selection: () => undefined,
      currentOf: () => undefined,
      marker: () => undefined,
      preset: () => undefined,
    },
    host: () => { hostAccesses += 1; return {} as never },
    presentation: { mainStats: () => ({ snapshot: () => ({}) }) as never },
    viewer: { read: () => undefined },
    clientCwd: '/ws',
    permissionCycle: {
      captureLiveScope: () => options.noScope === true
        ? undefined
        : ({ subject: {}, sessionId: options.targetSessionId ?? 'session-a', generation: 1 }) as never,
      isScopeCurrent: () => scopeCurrent,
      captureTransportToken: () => ({ token: 'transport-identity' }),
      isTransportTokenCurrent: () => transportCurrent,
      currentPermission: () => options.current,
      presetNames: () => options.unknownCatalog === true
        ? undefined
        : (options.names ?? ['read-only', 'workspace-write', 'danger-full-access']),
      apply: async (sessionId: string, presetId: string, signal?: AbortSignal) => {
        applied.push({ sessionId, presetId })
        applySignals.push(signal)
        if (options.staleAfterApply) scopeCurrent = false
        if (options.transportStaleAfterApply) transportCurrent = false
        const outcome = options.outcome
        if (outcome === undefined) return { kind: 'applied' as const }
        if (outcome.kind === 'throw') throw outcome.error
        return outcome
      },
    },
  } as unknown as StatusRuntimeDeps
  const runtime = createStatusRuntime(deps)
  return {
    runtime,
    applied,
    applySignals,
    notices,
    deps,
    ctx,
    get hostAccesses() { return hostAccesses },
  }
}

test('no live scope / empty catalog / single current preset dispatch NOTHING', async () => {
  const states = [
    harness({ noScope: true }),
    harness({ names: [] }),
    harness({ current: 'workspace-write', names: ['workspace-write'] }),
  ]
  for (const h of states) h.runtime.cyclePermission()
  await new Promise<void>(resolve => setImmediate(resolve))
  for (const h of states) {
    assert.deepEqual(h.applied, [], 'an unservable gesture never reaches the official /permission line')
    assert.deepEqual(h.notices, [], 'and it reports no fabricated outcome')
  }
})

test('an unknown permission catalog reports unavailable instead of treating it as an empty catalog', async () => {
  const h = harness({ unknownCatalog: true, current: 'workspace-write' })
  h.runtime.cyclePermission()
  h.runtime.selectPermission('workspace-write')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(h.applied, [], 'an unknown catalog never dispatches an apply')
  assert.equal(h.notices.length, 2)
  assert.ok(h.notices.every(notice => notice.kind === 'error' && /catalog could not be read/u.test(notice.message)),
    'the gesture reports the unreadable catalog instead of silently behaving like an empty one')
  assert.deepEqual(h.runtime.permissionOptions(), [], 'the menu offers no fabricated options')
})

test('the cycle computes next from the projection current and dispatches EXACTLY ONE apply', async () => {
  const h = harness({ current: 'read-only', withLiveAgent: true })
  const hostAccesses = h.hostAccesses
  h.runtime.cyclePermission()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.hostAccesses, hostAccesses, 'the authority gesture does not access Host services')
  assert.deepEqual(h.applied, [{ sessionId: 'session-a', presetId: 'workspace-write' }],
    'one semantic apply with the catalog-next preset')
  assert.deepEqual(h.applySignals, [undefined], 'the gesture never invents its own cancellation lifetime')
  assert.deepEqual(h.notices.map(notice => notice.message), ['permission: workspace-write'],
    'the notice is the gesture feedback')
})

test('a Side permission cycle applies the Side session id through the Side authority scope', async () => {
  const h = harness({ current: 'read-only', targetSessionId: 'side-1' })
  h.runtime.cyclePermission()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(h.applied, [{ sessionId: 'side-1', presetId: 'workspace-write' }])
  assert.deepEqual(h.notices.map(notice => notice.message), ['permission: workspace-write'])
})

test('the shared apply primitive still lets the cycle traverse a non-standard auto preset', async () => {
  const h = harness({ current: 'workspace-write', names: ['read-only', 'workspace-write', 'auto'] })
  h.runtime.cyclePermission()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(h.applied, [{ sessionId: 'session-a', presetId: 'auto' }],
    'the menu restriction must never narrow the Shift+Tab cycle catalog')
})

test('selectPermission accepts ONLY the three standard ids present in the live catalog', async () => {
  const valid = harness({ current: 'read-only', names: ['read-only', 'workspace-write', 'danger-full-access', 'auto'], withLiveAgent: true })
  const hostAccesses = valid.hostAccesses
  valid.runtime.selectPermission('workspace-write')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(valid.hostAccesses, hostAccesses, 'the authority gesture does not access Host services')
  assert.deepEqual(valid.applied, [{ sessionId: 'session-a', presetId: 'workspace-write' }])
  assert.deepEqual(valid.notices, [{ message: 'permission: workspace-write', kind: 'info' }])

  const missing = harness({ current: 'read-only', names: ['read-only', 'auto'] })
  missing.runtime.selectPermission('danger-full-access')
  const nonStandard = harness({ current: 'read-only', names: ['read-only', 'workspace-write', 'auto'] })
  nonStandard.runtime.selectPermission('auto')
  const alreadyCurrent = harness({ current: 'workspace-write', names: ['read-only', 'workspace-write', 'danger-full-access'] })
  alreadyCurrent.runtime.selectPermission('workspace-write')
  const noScope = harness({ current: 'read-only', noScope: true })
  noScope.runtime.selectPermission('workspace-write')
  await new Promise<void>(resolve => setImmediate(resolve))
  for (const h of [missing, nonStandard, alreadyCurrent, noScope]) {
    assert.deepEqual(h.applied, [], 'an invalid/missing/current/live-scope-less selection never dispatches')
    assert.deepEqual(h.notices, [], 'and it never fabricates a notice')
  }
})

test('permissionOptions returns a NEW readonly array of the live catalog', () => {
  const h = harness({ names: ['read-only', 'workspace-write', 'auto'] })
  const options = h.runtime.permissionOptions()
  assert.deepEqual(options, ['read-only', 'workspace-write', 'auto'])
  ;(options as string[]).push('mutated')
  assert.deepEqual(h.runtime.permissionOptions(), ['read-only', 'workspace-write', 'auto'],
    'the port table is never exposed by reference')
})

test('selectPermission keeps the same stale-scope/transport silence as the cycle', async () => {
  const staleScope = harness({ current: 'read-only', staleAfterApply: true })
  staleScope.runtime.selectPermission('workspace-write')
  const staleTransport = harness({ current: 'read-only', transportStaleAfterApply: true })
  staleTransport.runtime.selectPermission('workspace-write')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(staleScope.applied, [{ sessionId: 'session-a', presetId: 'workspace-write' }])
  assert.deepEqual(staleScope.notices, [], 'a stale scope never notifies the replacement session')
  assert.deepEqual(staleTransport.applied, [{ sessionId: 'session-a', presetId: 'workspace-write' }])
  assert.deepEqual(staleTransport.notices, [], 'a same-id transport rollover never notifies the replacement binding')
})

test('applied does NOT install the value locally no status repaint claims the commit', async () => {
  const h = harness({ current: 'read-only' })
  const commits: unknown[] = []
  ;(h.deps.surface as unknown as { commitStatus: (patch: unknown) => void }).commitStatus = (patch: unknown) => {
    commits.push(patch)
  }
  h.runtime.cyclePermission()
  await new Promise<void>(resolve => setImmediate(resolve))
  // The legacy Direct path repaints; the authority path must NOT have
  // committed an access patch carrying the next preset (the pushed
  // projection owns the repaint).
  const accessCommits = commits.filter(patch =>
    (patch as { access?: { permissionPreset?: { id?: string } } }).access?.permissionPreset?.id === 'workspace-write')
  assert.equal(accessCommits.length, 0,
    'no optimistic committed-preset repaint (§D7 — the projection repaints)')
})

test('a stale scope after the await notifies NOTHING (no replacement-session contamination)', async () => {
  const h = harness({ current: 'read-only', staleAfterApply: true })
  h.runtime.cyclePermission()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.applied.length, 1, 'the write WAS dispatched (may have committed on the old session)')
  assert.deepEqual(h.notices, [], 'a stale owner repaints/notifies nothing for the replacement (§15.6)')
})

test('a same-id transport rollover during the apply notifies NOTHING (the scope alone proves nothing)', async () => {
  // The binding was replaced under the SAME session id with no TUI owner
  // commit: the scope stays current, the transport token does not.
  const h = harness({ current: 'read-only', transportStaleAfterApply: true })
  h.runtime.cyclePermission()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.applied.length, 1, 'the write WAS dispatched (may have committed on the old binding)')
  assert.deepEqual(h.notices, [], 'a stale transport must not notify/repaint the replacement binding (§16)')
})

test('an indeterminate outcome reports the unknown settle truthfully (never as failure, never retried)', async () => {
  const h = harness({
    current: 'read-only',
    outcome: { kind: 'indeterminate', reason: 'the permission switch was dispatched but cancelled before its result arrived' },
  })
  h.runtime.cyclePermission()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.applied.length, 1, 'exactly one dispatch')
  assert.equal(h.notices.length, 1)
  assert.equal(h.notices[0]?.kind, 'error')
  assert.match(h.notices[0]!.message, /unknown/, 'the notice says the RESULT is unknown, not that the switch failed')
  assert.doesNotMatch(h.notices[0]!.message, /unavailable|failed/, 'an indeterminate settle is never masked as unavailable/failed')
})

test('an unavailable outcome surfaces truthfully (never a retry)', async () => {
  const h = harness({ current: 'read-only', outcome: { kind: 'unavailable', cause: 'permission' } })
  h.runtime.cyclePermission()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.applied.length, 1)
  assert.equal(h.notices[0]?.kind, 'error')
  assert.match(h.notices[0]!.message, /unavailable/)
})

test('a rejected apply reports the failure without retrying', async () => {
  const h = harness({ current: 'workspace-write', outcome: { kind: 'throw', error: new Error('wire exploded') } })
  h.runtime.cyclePermission()
  // The owned settlement defers through runOwned's promise chain.
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.applied.length, 1, 'exactly one dispatch — no automatic retry')
  assert.match(h.notices[0]?.message ?? '', /wire exploded/)
})

test('danger-full-access keeps its warning severity', async () => {
  const h = harness({ current: 'workspace-write' })
  h.runtime.cyclePermission()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(h.applied.map(entry => entry.presetId), ['danger-full-access'])
  assert.equal(h.notices[0]?.kind, 'error')
})

test('an unknown projection current cycles from the catalog start (never a guessed index)', async () => {
  const h = harness({ current: 'custom-unknown' })
  h.runtime.cyclePermission()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(h.applied.map(entry => entry.presetId), ['read-only'],
    'an unmatched current cycles to the first catalog option')
})
