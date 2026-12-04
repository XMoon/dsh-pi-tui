/** SB-4B: the Direct selected-title adapter's exact borrow/refusal taxonomy. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DirectSelectedSessionTitle } from '../../../src/runtime/direct/selected-session-title-direct.ts'
import { SessionTitleInvalidError } from '@deepseek-ai/dsh-session-title'

type Agent = { readonly session: { readonly id: string } }

function harness(options: {
  readonly agents?: ReadonlyMap<string, Agent>
  readonly archive?: (id: string) => 'current' | 'archived' | 'unknown'
  readonly title?: { rename(session: unknown, title: string): { title: string; eventSeq: number } }
} = {}) {
  const agents = new Map(options.agents ?? [])
  const calls: Array<{ readonly session: unknown; readonly title: string }> = []
  const title = options.title ?? {
    rename(session: unknown, value: string) {
      calls.push({ session, title: value })
      return { title: value, eventSeq: 3 }
    },
  }
  const ctx = { get: (name: string) => name === 'sessionTitle' ? title : undefined }
  const adapter = new DirectSelectedSessionTitle({
    titles: title,
    borrowedAgentFor: id => agents.get(id),
    liveAgentFor: id => agents.get(id),
    liveSessionFor: id => agents.get(id)?.session,
    archiveEligibility: options.archive ?? (() => 'current'),
  })
  return { adapter, agents, calls, title }
}

test('Direct current and exact parked borrows call the official title sink once', async () => {
  const a: Agent = { session: { id: 'a' } }
  const b: Agent = { session: { id: 'b' } }
  const h = harness({ agents: new Map([['a', a], ['b', b]]) })
  assert.deepEqual(await h.adapter.renameCurrent('a', ' current '),
    { kind: 'committed', title: ' current ', seq: 3 })
  assert.deepEqual(await h.adapter.renameNonCurrent({ sessionId: 'b', title: 'parked', formatStatus: 'current' }),
    { kind: 'committed', title: 'parked', seq: 3 })
  assert.deepEqual(h.calls.map(call => call.session), [a.session, b.session], 'the exact Agent/Session receivers are used')
  assert.deepEqual(h.adapter.admitNonCurrent({ sessionId: 'b', formatStatus: 'current' }), { kind: 'editable' })
})

test('Direct cold, migration, archive and identity failures dispatch no title write', async () => {
  const a: Agent = { session: { id: 'a' } }
  const h = harness({ agents: new Map([['a', a]]) })
  assert.deepEqual(h.adapter.admitNonCurrent({ sessionId: 'cold', formatStatus: 'current' }),
    { kind: 'open-required', message: 'Open this session before renaming (Direct mode)' })
  assert.deepEqual(h.adapter.admitNonCurrent({ sessionId: 'migrating', formatStatus: 'migration-required' }),
    { kind: 'unavailable', message: 'Open this session to complete migration before renaming' })
  assert.deepEqual(await h.adapter.renameNonCurrent({ sessionId: 'cold', title: 'x', formatStatus: 'current' }),
    { kind: 'open-required', message: 'Open this session before renaming (Direct mode)' })
  assert.deepEqual(await h.adapter.renameNonCurrent({
    sessionId: 'a', title: 'x', formatStatus: 'current', signal: AbortSignal.abort(),
  }), { kind: 'stale' })
  assert.deepEqual(await h.adapter.renameNonCurrent({ sessionId: 'migrating', title: 'x', formatStatus: 'migration-required' }),
    { kind: 'refused', code: 'session/migration-required', message: 'Open this session to complete migration before renaming' })
  assert.deepEqual(h.calls, [], 'no cold/migration target reaches the title sink')

  const mismatched = new DirectSelectedSessionTitle({
    titles: { rename: () => ({ title: 'x', eventSeq: 1 }) },
    borrowedAgentFor: () => a,
    liveAgentFor: () => undefined,
    liveSessionFor: () => a.session,
    archiveEligibility: () => 'current',
  })
  assert.deepEqual(await mismatched.renameCurrent('a', 'x'), { kind: 'stale' })

  const archived = harness({ agents: new Map([['a', a]]), archive: () => 'archived' })
  assert.deepEqual(await archived.adapter.renameCurrent('a', 'x'),
    { kind: 'refused', code: 'session/archived', message: 'Archived sessions cannot be renamed' })
  const unknown = harness({ agents: new Map([['a', a]]), archive: () => 'unknown' })
  assert.deepEqual(await unknown.adapter.renameCurrent('a', 'x'),
    { kind: 'unavailable', message: 'Session archive state is unavailable' })
})

test('Direct typed title-invalid is a refusal; another post-dispatch throw is indeterminate', async () => {
  const a: Agent = { session: { id: 'a' } }
  const invalid = harness({
    agents: new Map([['a', a]]),
    title: { rename: () => { throw new SessionTitleInvalidError('empty') } },
  })
  assert.deepEqual(await invalid.adapter.renameCurrent('a', ' '),
    { kind: 'refused', code: 'session/title-invalid', message: 'empty' })

  const failure = harness({
    agents: new Map([['a', a]]),
    title: { rename: () => { throw new Error('append failed') } },
  })
  assert.deepEqual(await failure.adapter.renameCurrent('a', 'x'),
    { kind: 'indeterminate', message: 'title write failed after dispatch: append failed' })

  const absent = new DirectSelectedSessionTitle({
    titles: undefined,
    borrowedAgentFor: () => a,
    liveAgentFor: () => a,
    liveSessionFor: () => a.session,
    archiveEligibility: () => 'current',
  })
  assert.deepEqual(await absent.renameCurrent('a', 'x'),
    { kind: 'unavailable', message: 'Renaming is unavailable: this deployment mounts no session-title service' })
})
