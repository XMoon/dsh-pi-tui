/** Remote selected-title admission and failure classification. Successful real binding ownership is covered by the Browser integration. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { RemoteSelectedSessionTitle } from '../../../src/runtime/remote/selected-session-title-remote.ts'
import type { SelectedSessionTitleAdmission } from '../../../src/runtime/selected-session-title-port.ts'
import { SESSION_WRITER_HELD_GUIDANCE } from '../../../src/runtime/remote/write-failure.ts'

type RenameResult = { readonly ok: boolean; readonly value?: { readonly title: string; readonly seq: number }; readonly error?: { readonly code?: string; readonly message?: string } }
type Binding = {
  readonly session: {
    getSnapshot(): { readonly openState?: string }
    rename(title: string): Promise<RenameResult>
  }
}
type Reference = {
  readonly sessionId: string
  readonly binding: Binding
  readonly ready: Promise<void>
  release(): void
}

function bindingFor(rename: (title: string) => Promise<RenameResult>, openState = 'open'): Binding {
  return { session: { getSnapshot: () => ({ openState }), rename } }
}

class FakeSessions {
  readonly bindings = new Map<string, Binding>()
  readonly formats: Record<string, { readonly formatStatus?: string }> = {}
  readonly retainCalls: string[] = []
  readonly renameCalls: string[] = []
  releaseCalls = 0
  onRetain: (() => void) | undefined
  onRelease: (() => void) | undefined

  readonly list = { getSnapshot: () => ({ byId: this.formats }) }

  binding(id: string): Binding | undefined { return this.bindings.get(id) }
  retain(id: string, _options: { readonly source: 'tuiOperation'; readonly signal?: AbortSignal }): Reference {
    this.retainCalls.push(id)
    this.onRetain?.()
    const existing = this.bindings.get(id)
    const binding = existing ?? bindingFor(async title => {
      this.renameCalls.push(id)
      return { ok: true, value: { title, seq: 1 } }
    })
    this.bindings.set(id, binding)
      return {
      sessionId: id,
      binding,
      ready: Promise.resolve(),
      release: () => {
        this.releaseCalls += 1
        this.onRelease?.()
      },
    }
  }
}

function harness(options: { readonly formats?: Record<string, { readonly formatStatus?: string }>; readonly bindings?: ReadonlyMap<string, Binding> } = {}) {
  const sessions = new FakeSessions()
  Object.assign(sessions.formats, options.formats ?? {})
  for (const [id, binding] of options.bindings ?? []) sessions.bindings.set(id, binding)
  const generation = { current: { id: 'g1' } as unknown }
  const adapter = new RemoteSelectedSessionTitle({
    sessions: sessions as never,
    generation: { getSnapshot: () => generation.current },
    archiveEligibility: () => 'current',
  })
  return { sessions, generation, adapter }
}

function editable(admission: SelectedSessionTitleAdmission): Extract<SelectedSessionTitleAdmission, { kind: 'editable' }> {
  assert.equal(admission.kind, 'editable', JSON.stringify(admission))
  if (admission.kind !== 'editable') assert.fail('admission is not editable')
  return admission
}

test('a current Session without a retained binding refuses admission', () => {
  const h = harness({ formats: { a: { formatStatus: 'current' } } })
  assert.equal(h.adapter.admitCurrent('a').kind, 'unavailable')
  assert.deepEqual(h.sessions.retainCalls, [])
})

test('Remote migration/unknown format refuse before retain, and abort/identity changes dispatch nothing', async () => {
  const migration = harness({ formats: { c: { formatStatus: 'migration-required' } } })
  assert.deepEqual(migration.adapter.admitNonCurrent({ sessionId: 'c', formatStatus: 'migration-required' }),
    { kind: 'unavailable', message: 'Open this session to complete migration before renaming' })
  assert.deepEqual(migration.sessions.retainCalls, [])

  const unknown = harness({ formats: {} })
  assert.deepEqual(unknown.adapter.admitNonCurrent({ sessionId: 'd', formatStatus: 'current' }),
    { kind: 'unavailable', message: 'Session format state is unknown' })
  assert.deepEqual(unknown.sessions.retainCalls, [])

  const aborted = harness({ formats: { e: { formatStatus: 'current' } } })
  const abortedAuthority = editable(aborted.adapter.admitNonCurrent({ sessionId: 'e', formatStatus: 'current' })).authority
  assert.deepEqual(await aborted.adapter.renameNonCurrent({
    sessionId: 'e', title: 'x', formatStatus: 'current', signal: AbortSignal.abort(),
  }, abortedAuthority), { kind: 'stale' })
  assert.deepEqual(aborted.sessions.retainCalls, [], 'an already-cancelled request never retains')

  const changed = harness({ formats: { e: { formatStatus: 'current' } } })
  const changedAuthority = editable(changed.adapter.admitNonCurrent({ sessionId: 'e', formatStatus: 'current' })).authority
  changed.sessions.onRetain = () => { changed.generation.current = { id: 'g2' } }
  assert.deepEqual(await changed.adapter.renameNonCurrent({ sessionId: 'e', title: 'x', formatStatus: 'current' }, changedAuthority),
    { kind: 'stale' })
  assert.deepEqual(changed.sessions.renameCalls, [], 'a generation change cannot dispatch through the retained reference')
  assert.equal(changed.sessions.releaseCalls, 1, 'the stale reference is still released exactly once')

  const appeared = harness({ formats: { a: { formatStatus: 'current' } } })
  const appearedAuthority = editable(appeared.adapter.admitNonCurrent({ sessionId: 'a', formatStatus: 'current' })).authority
  appeared.sessions.bindings.set('a', bindingFor(async title => ({ ok: true, value: { title, seq: 1 } })))
  assert.deepEqual(await appeared.adapter.renameNonCurrent({ sessionId: 'a', title: 'x', formatStatus: 'current' }, appearedAuthority),
    { kind: 'stale' })
  assert.deepEqual(appeared.sessions.retainCalls, [],
    'a binding that appeared after cold admission is never adopted')

  const replaced = harness({
    formats: { r: { formatStatus: 'current' } },
    bindings: new Map([['r', bindingFor(async title => ({ ok: true, value: { title, seq: 1 } }))]]),
  })
  const replacedAuthority = editable(replaced.adapter.admitNonCurrent({ sessionId: 'r', formatStatus: 'current' })).authority
  replaced.sessions.bindings.set('r', bindingFor(async title => ({ ok: true, value: { title, seq: 9 } })))
  assert.deepEqual(await replaced.adapter.renameNonCurrent({ sessionId: 'r', title: 'x', formatStatus: 'current' }, replacedAuthority),
    { kind: 'stale' })
  assert.deepEqual(replaced.sessions.retainCalls, [], 'a replaced bound identity is refused before retain')


})

test('Remote typed refusal, cancellation and non-current release failure preserve the outcome taxonomy', async () => {
  const invalid = harness({
    formats: { f: { formatStatus: 'current' } },
    bindings: new Map([['f', bindingFor(async () => ({ ok: false, error: { code: 'session/title-invalid', message: 'empty' } }))]]),
  })
  const invalidAuthority = editable(invalid.adapter.admitCurrent('f')).authority
  assert.deepEqual(await invalid.adapter.renameCurrent('f', ' ', invalidAuthority),
    { kind: 'refused', code: 'session/title-invalid', message: 'empty' })

  const cancelled = harness({ formats: { g: { formatStatus: 'current' } } })
  const cancelledBinding = bindingFor(async () => ({ ok: false, error: { code: 'gateway/cancelled' } }))
  cancelled.sessions.bindings.set('g', cancelledBinding)
  const cancelledAuthority = editable(cancelled.adapter.admitNonCurrent({ sessionId: 'g', formatStatus: 'current' })).authority
  assert.deepEqual(await cancelled.adapter.renameNonCurrent({ sessionId: 'g', title: 'x', formatStatus: 'current' }, cancelledAuthority),
    { kind: 'indeterminate', message: 'title outcome unknown: gateway/cancelled' })

  const writerHeld = harness({ formats: { w: { formatStatus: 'current' } } })
  writerHeld.sessions.bindings.set('w', bindingFor(async () => ({ ok: false, error: { code: 'session/writer-held' } })))
  const writerAuthority = editable(writerHeld.adapter.admitNonCurrent({ sessionId: 'w', formatStatus: 'current' })).authority
  const held = await writerHeld.adapter.renameNonCurrent({ sessionId: 'w', title: 'x', formatStatus: 'current' }, writerAuthority)
  assert.equal(held.kind, 'refused')
  assert.equal((held as { readonly message?: string }).message, SESSION_WRITER_HELD_GUIDANCE)

  const cleanup = harness({ formats: { h: { formatStatus: 'current' } } })
  const cleanupAuthority = editable(cleanup.adapter.admitNonCurrent({ sessionId: 'h', formatStatus: 'current' })).authority
  cleanup.sessions.onRelease = () => { throw new Error('release failed') }
  const outcome = await cleanup.adapter.renameNonCurrent({ sessionId: 'h', title: 'kept', formatStatus: 'current' }, cleanupAuthority)
  assert.equal(outcome.kind, 'committed-with-cleanup-issue')
  assert.equal((outcome as { readonly title?: string }).title, 'kept')
  assert.equal(cleanup.sessions.releaseCalls, 1)
  assert.deepEqual(cleanup.sessions.renameCalls, ['h'])
})
