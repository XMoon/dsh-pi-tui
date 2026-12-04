/** SB-4B: the Direct selected-title adapter's exact borrow/refusal taxonomy. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DirectSelectedSessionTitle } from '../../../src/runtime/direct/selected-session-title-direct.ts'
import type { SelectedSessionTitleAdmission } from '../../../src/runtime/selected-session-title-port.ts'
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
  const adapter = new DirectSelectedSessionTitle({
    titles: title,
    borrowedAgentFor: id => agents.get(id),
    liveAgentFor: id => agents.get(id),
    liveSessionFor: id => agents.get(id)?.session,
    exactTitleFor: () => ({ title: null }),
    archiveEligibility: options.archive ?? (() => 'current'),
  })
  return { adapter, agents, calls, title }
}

function editable(admission: SelectedSessionTitleAdmission): Extract<SelectedSessionTitleAdmission, { kind: 'editable' }> {
  assert.equal(admission.kind, 'editable', JSON.stringify(admission))
  if (admission.kind !== 'editable') assert.fail('admission is not editable')
  return admission
}

test('Direct current and exact parked borrows re-prove the admitted witness and call the sink once', async () => {
  const a: Agent = { session: { id: 'a' } }
  const b: Agent = { session: { id: 'b' } }
  const h = harness({ agents: new Map([['a', a], ['b', b]]) })
  const aAuthority = editable(h.adapter.admitCurrent('a')).authority
  const bAdmission = editable(h.adapter.admitNonCurrent({ sessionId: 'b', formatStatus: 'current' }))
  assert.deepEqual(await h.adapter.renameCurrent('a', ' current ', aAuthority),
    { kind: 'committed', title: ' current ', seq: 3 })
  assert.deepEqual(await h.adapter.renameNonCurrent(
    { sessionId: 'b', title: 'parked', formatStatus: 'current' }, bAdmission.authority,
  ), { kind: 'committed', title: 'parked', seq: 3 })
  assert.deepEqual(h.calls.map(call => call.session), [a.session, b.session], 'the exact Agent/Session receivers are used')
})

test('Direct cold/migration/admission failures never dispatch', async () => {
  const a: Agent = { session: { id: 'a' } }
  const h = harness({ agents: new Map([['a', a]]) })
  assert.deepEqual(h.adapter.admitNonCurrent({ sessionId: 'cold', formatStatus: 'current' }),
    { kind: 'open-required', message: 'Open this session before renaming (Direct mode)' })
  assert.deepEqual(h.adapter.admitNonCurrent({ sessionId: 'migrating', formatStatus: 'migration-required' }),
    { kind: 'unavailable', message: 'Open this session to complete migration before renaming' })
  assert.deepEqual(h.adapter.admitCurrent('cold'),
    { kind: 'unavailable', message: 'Session title unavailable' })
  const bAuth = editable(h.adapter.admitNonCurrent({ sessionId: 'a', formatStatus: 'current' })).authority
  assert.deepEqual(await h.adapter.renameNonCurrent({
    sessionId: 'a', title: 'x', formatStatus: 'current', signal: AbortSignal.abort(),
  }, bAuth), { kind: 'stale' })
  assert.deepEqual(h.calls, [], 'no cold/migration/cancelled target reaches the title sink')

  const mismatched = harness({ agents: new Map([['a', a]]) })
  const oldAuthority = editable(mismatched.adapter.admitCurrent('a')).authority
  mismatched.agents.set('a', { session: { id: 'a' } })
  assert.deepEqual(await mismatched.adapter.renameCurrent('a', 'x', oldAuthority), { kind: 'stale' })

  let archive: 'current' | 'archived' | 'unknown' = 'current'
  const archived = harness({ agents: new Map([['a', a]]), archive: () => archive })
  const archivedAuthority = editable(archived.adapter.admitCurrent('a')).authority
  archive = 'archived'
  assert.deepEqual(await archived.adapter.renameCurrent('a', 'x', archivedAuthority),
    { kind: 'refused', code: 'session/archived', message: 'Archived sessions cannot be renamed' })
  archive = 'unknown'
  assert.deepEqual(await archived.adapter.renameCurrent('a', 'x', archivedAuthority),
    { kind: 'unavailable', message: 'Session archive state is unavailable' })
})

test('Direct typed title-invalid is a refusal; another post-dispatch throw is indeterminate', async () => {
  const a: Agent = { session: { id: 'a' } }
  const invalid = harness({
    agents: new Map([['a', a]]),
    title: { rename: () => { throw new SessionTitleInvalidError('empty') } },
  })
  const invalidAuthority = editable(invalid.adapter.admitCurrent('a')).authority
  assert.deepEqual(await invalid.adapter.renameCurrent('a', ' ', invalidAuthority),
    { kind: 'refused', code: 'session/title-invalid', message: 'empty' })

  const failure = harness({
    agents: new Map([['a', a]]),
    title: { rename: () => { throw new Error('append failed') } },
  })
  const failureAuthority = editable(failure.adapter.admitCurrent('a')).authority
  assert.deepEqual(await failure.adapter.renameCurrent('a', 'x', failureAuthority),
    { kind: 'indeterminate', message: 'title write failed after dispatch: append failed' })

  const absent = new DirectSelectedSessionTitle({
    titles: undefined,
    borrowedAgentFor: () => a,
    liveAgentFor: () => a,
    liveSessionFor: () => a.session,
    exactTitleFor: () => ({ title: null }),
    archiveEligibility: () => 'current',
  })
  assert.deepEqual(absent.admitCurrent('a'),
    { kind: 'unavailable', message: 'Renaming is unavailable: this deployment mounts no session-title service' })
})

test('Direct refuses at the final cut when the live edit admission is gone', async () => {
  const a: Agent = { session: { id: 'a' } }
  const b: Agent = { session: { id: 'b' } }
  const h = harness({ agents: new Map([['a', a], ['b', b]]) })
  const currentAuthority = editable(h.adapter.admitCurrent('a')).authority
  assert.deepEqual(await h.adapter.renameCurrent('a', 'must not write', currentAuthority, () => false),
    { kind: 'stale' })
  const parkedAdmission = editable(h.adapter.admitNonCurrent({ sessionId: 'b', formatStatus: 'current' }))
  assert.deepEqual(await h.adapter.renameNonCurrent({
    sessionId: 'b', title: 'must not write', formatStatus: 'current', canDispatch: () => false,
  }, parkedAdmission.authority), { kind: 'stale' })
  assert.deepEqual(h.calls, [], 'a lost live seat reaches no official title sink')
})
