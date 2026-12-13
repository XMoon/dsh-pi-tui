import assert from 'node:assert/strict'
import { test } from 'vitest'
import { bindCommandRuntime } from '../../src/app/command/runtime.ts'
import { SupersededReadError } from '../../src/runtime/read-error.ts'
import { createSessionScopeAuthority } from '../../src/app/session/scope.ts'
import { createSessionSubjectAuthority, type SessionOwnerRef } from '../../src/app/session/subject.ts'
import { unconfiguredPolicyObservation } from '../support/session-policy-fake.ts'

const SESSION = 'session-a'

function harness(options: { lazy?: boolean; failEnsure?: boolean } = {}) {
  let generation = 1
  let owner = options.lazy ? undefined : {} as SessionOwnerRef
  const subjects = createSessionSubjectAuthority(() => owner === undefined ? undefined : { owner, generation })
  const authority = createSessionScopeAuthority({
    current: () => {
      const subject = subjects.capture()
      return subject === undefined
        ? { subject: undefined, sessionId: undefined, generation }
        : { subject, sessionId: SESSION, generation }
    },
    isSubjectCurrent: subject => subjects.isCurrent(subject),
  })
  const replace = () => { owner = {} as SessionOwnerRef; generation += 1 }
  const calls: string[] = []
  const hold = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const read = async <T>(label: string, id: string, value: T): Promise<T> => {
    calls.push(`${label}:${id}`)
    entered.resolve()
    await hold.promise
    return value
  }
  const record = (label: string, id: string) => { calls.push(`${label}:${id}`) }
  const runtime = bindCommandRuntime({
    scope: authority,
    session: {
      ensureSession: async () => {
        if (owner === undefined && !options.failEnsure) replace()
      },
      withWriter: async <T>(_scope: unknown, task: () => T | Promise<T>): Promise<T> => await task(),
    },
    skills: {
      resolveSkill: (id: string) => read('skill', id, { kind: 'unavailable' }),
      listHumanSkills: (id: string) => read('skills', id, undefined),
      hostLoadsSkillBody: (id: string) => { record('host', id); return true },
    } as never,
    policy: unconfiguredPolicyObservation(),
    surface: {
      listScopedCommands: () => [],
      sessionRunning: (id: string) => { record('activity', id); return false },
      sessionRouting: (id: string) => { record('routing', id); return { provider: undefined, model: undefined, cwd: '/ws' } },
      sessionStats: (id: string) => read('stats', id, { turns: 3 }) as never,
      lastAssistantText: (id: string) => read('text', id, 'current text'),
      refreshLiveCatalog: (id: string) => read('refresh', id, { kind: 'failed' as const, error: 'fixture' }),
      refreshStandingCatalog: async () => ({ kind: 'failed' as const, error: 'unused' }),
      promptAdmission: async <T>(_id: string, _line: string, task: () => T | Promise<T>): Promise<T> => await task(),
    },
  })
  return { runtime, authority, replace, calls, entered, hold }
}

type Runtime = ReturnType<typeof bindCommandRuntime>
type Scope = NonNullable<ReturnType<Runtime['captureLiveSessionScope']>>

const reads = [
  ['stats', (r: Runtime, scope: Scope) => r.currentSessionStats(scope), { turns: 3 }],
  ['text', (r: Runtime, scope: Scope) => r.lastAssistantText(scope), 'current text'],
  ['skill', (r: Runtime, scope: Scope) => r.resolveScopedSkill(scope, 'skill'), { kind: 'unavailable' }],
  ['skills', (r: Runtime, scope: Scope) => r.listScopedSkills(scope), undefined],
  ['refresh', (r: Runtime, scope: Scope) => r.refreshSessionCatalog(scope, 'reload'), { kind: 'failed', error: 'fixture' }],
] as const

for (const [label, read, expected] of reads) {
  test(`${label} refuses a settled read from a replaced owner even under the same Session id`, async () => {
    const stale = harness()
    const captured = stale.runtime.captureLiveSessionScope()!
    const pending = read(stale.runtime, captured)
    const refused = assert.rejects(pending, SupersededReadError)
    await stale.entered.promise
    stale.replace()
    assert.equal(stale.runtime.captureLiveSessionScope()?.sessionId, captured.sessionId)
    stale.hold.resolve()
    await refused
    assert.deepEqual(stale.calls, [`${label}:${SESSION}`])

    const live = harness()
    const current = read(live.runtime, live.runtime.captureLiveSessionScope()!)
    await live.entered.promise
    live.hold.resolve()
    assert.deepEqual(await current, expected)
    assert.deepEqual(live.calls, [`${label}:${SESSION}`])
  })
}

test('stale scope refuses every scoped read before any port is reached', async () => {
  const h = harness()
  const scope = h.runtime.captureLiveSessionScope()!
  h.replace()
  const r = h.runtime
  for (const [, read] of reads) await assert.rejects(() => read(r, scope), SupersededReadError)
  for (const read of [
    () => r.hostLoadsSkillBody(scope),
    () => r.currentSessionActivity(scope),
    () => r.currentSessionRouting(scope),
  ]) assert.throws(read, SupersededReadError)
  assert.deepEqual(h.calls, [])
})

test('lazy capture follows actual session creation; no created owner means refusal', async () => {
  const live = harness({ lazy: true })
  assert.equal(live.runtime.captureLiveSessionScope(), undefined)
  const scope = await live.runtime.requireLiveSessionScope()
  assert.equal(scope.sessionId, SESSION)
  assert.equal(live.authority.isCurrent(scope), true)
  await assert.rejects(harness({ lazy: true, failEnsure: true }).runtime.requireLiveSessionScope(), /session could not be created/)
})
