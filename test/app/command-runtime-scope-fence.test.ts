/**
 * PR5 (plan §3.7) unit coverage: the async scope-bound command reads
 * (`currentSessionStats`, `lastAssistantText`) re-validate the ORIGINAL
 * session scope after the await — a read that began on session A must
 * settle as `SupersededReadError` when the visible owner became B, never
 * deliver A's figures/text to the command UI. Mirrors the pattern
 * `refreshSessionCatalog` already implements.
 * @module @xmoon76/dsh-pi-tui/command-runtime-scope-fence.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { bindCommandRuntime } from '../../src/app/command/runtime.ts'
import { SupersededReadError } from '../../src/runtime/read-error.ts'
import type { LiveSessionScope, SessionScopeAuthority } from '../../src/app/session/scope.ts'
import { unconfiguredPolicyObservation } from '../support/session-policy-fake.ts'

const SCOPE = { sessionId: 'session-a' } as unknown as LiveSessionScope

function harness(options: {
  /** Flip the scope currency DURING the read await (the stale window). */
  readonly staleDuringRead?: boolean
  readonly statsResult?: unknown
  readonly textResult?: unknown
  readonly lazySession?: boolean
  readonly failEnsure?: boolean
}) {
  let scopeCurrent = true
  let live: LiveSessionScope | undefined = options.lazySession ? undefined : SCOPE
  const calls: string[] = []
  const authority = {
    capture: () => ({ sessionId: 'session-a' }) as never,
    captureLive: () => live,
    isCurrent: () => scopeCurrent,
  } as unknown as SessionScopeAuthority
  const runtime = bindCommandRuntime({
    scope: authority,
    session: {
      ensureSession: async () => {
        await Promise.resolve()
        if (!options.failEnsure) live = SCOPE
        return live
      },
      withWriter: async <T>(_scope: unknown, task: () => T) => task(),
    } as never,
    skills: {
      resolveSkill: async (sessionId: string) => {
        calls.push(`skill:${sessionId}`)
        if (options.staleDuringRead) scopeCurrent = false
        return { kind: 'unavailable' }
      },
      listHumanSkills: async (sessionId: string) => {
        calls.push(`skills:${sessionId}`)
        if (options.staleDuringRead) scopeCurrent = false
        return undefined
      },
      hostLoadsSkillBody: (sessionId: string) => { calls.push(`host:${sessionId}`); return true },
    } as never,
    policy: unconfiguredPolicyObservation(),
    surface: {
      listScopedCommands: () => [],
      sessionRunning: (id: string) => { calls.push(`activity:${id}`); return false },
      sessionRouting: (id: string) => { calls.push(`routing:${id}`); return { provider: undefined, model: undefined, cwd: '/ws' } },
      approvalOverride: () => undefined,
      sessionStats: async (sessionId: string) => {
        calls.push(`stats:${sessionId}`)
        if (options.staleDuringRead === true) scopeCurrent = false
        await Promise.resolve()
        return options.statsResult
      },
      lastAssistantText: async (sessionId: string) => {
        calls.push(`text:${sessionId}`)
        if (options.staleDuringRead === true) scopeCurrent = false
        await Promise.resolve()
        return options.textResult
      },
      refreshLiveCatalog: async (id: string) => {
        calls.push(`refresh:${id}`)
        if (options.staleDuringRead) scopeCurrent = false
        return { kind: 'failed' as const, error: 'unused' }
      },
      refreshStandingCatalog: async () => ({ kind: 'failed' as const, error: 'unused' }),
      promptAdmission: async <T>(_id: string, _line: string, task: () => T) => task(),
    } as never,
  })
  return { runtime, calls, setScopeCurrent: (value: boolean) => { scopeCurrent = value } }
}

test('currentSessionStats re-checks the ORIGINAL scope after the await', async () => {
  const stale = harness({ staleDuringRead: true, statsResult: { turns: 99 } })
  await assert.rejects(
    stale.runtime.currentSessionStats(SCOPE),
    (error: unknown) => error instanceof SupersededReadError,
    'a stats read whose subject was replaced mid-flight settles as SupersededReadError')
  assert.deepEqual(stale.calls, ['stats:session-a'], 'the read was admitted once against the captured session')

  const live = harness({ statsResult: { turns: 3 } })
  const stats = await live.runtime.currentSessionStats(SCOPE)
  assert.deepEqual(stats, { turns: 3 }, 'a current-scope read returns the figures unchanged')
})

test('lastAssistantText re-checks the ORIGINAL scope after the await', async () => {
  const stale = harness({ staleDuringRead: true, textResult: 'old-session text' })
  await assert.rejects(
    stale.runtime.lastAssistantText(SCOPE),
    (error: unknown) => error instanceof SupersededReadError,
    'a /copy text read whose subject was replaced mid-flight never returns the old text')
  assert.deepEqual(stale.calls, ['text:session-a'])

  const live = harness({ textResult: 'current text' })
  assert.equal(await live.runtime.lastAssistantText(SCOPE), 'current text')
})

test('a scope that goes stale BEFORE dispatch never starts the read', async () => {
  const h = harness({ textResult: 'never' })
  h.setScopeCurrent(false)
  await assert.rejects(
    h.runtime.lastAssistantText(SCOPE),
    (error: unknown) => error instanceof SupersededReadError,
    'the pre-dispatch fence still applies')
  assert.deepEqual(h.calls, [], 'no read was dispatched')
})

test('lazy session capture is taken after session creation; failed creation refuses', async () => {
  assert.equal(await harness({ lazySession: true }).runtime.requireLiveSessionScope(), SCOPE)
  await assert.rejects(harness({ lazySession: true, failEnsure: true }).runtime.requireLiveSessionScope(), /session could not be created/)
})

test('all scoped command reads refuse stale identity before reaching their ports', async () => {
  const h = harness({})
  h.setScopeCurrent(false)
  const r = h.runtime
  for (const read of [
    () => r.resolveScopedSkill(SCOPE, 'skill'),
    () => r.listScopedSkills(SCOPE),
    () => r.hostLoadsSkillBody(SCOPE),
    () => r.currentSessionActivity(SCOPE),
    () => r.currentSessionRouting(SCOPE),
    () => r.currentSessionStats(SCOPE),
    () => r.lastAssistantText(SCOPE),
    () => r.refreshSessionCatalog(SCOPE, 'manual' as never),
  ]) await assert.rejects(async () => read(), SupersededReadError)
  assert.deepEqual(h.calls, [])
})

test('asynchronous skill and catalog results cannot cross to a replacement session', async () => {
  for (const [label, read] of [
    ['skill', (r: ReturnType<typeof harness>['runtime']) => r.resolveScopedSkill(SCOPE, 'skill')],
    ['skills', (r: ReturnType<typeof harness>['runtime']) => r.listScopedSkills(SCOPE)],
    ['refresh', (r: ReturnType<typeof harness>['runtime']) => r.refreshSessionCatalog(SCOPE, 'manual' as never)],
  ] as const) {
    const stale = harness({ staleDuringRead: true })
    await assert.rejects(read(stale.runtime), SupersededReadError)
    assert.deepEqual(stale.calls, [`${label}:session-a`])
    const live = harness({})
    await read(live.runtime)
    assert.deepEqual(live.calls, [`${label}:session-a`])
  }
})
