import assert from 'node:assert/strict'
import { test } from 'vitest'
import { submitShell, type ShellSubmitDeps } from '../../src/app/submission/runtime.ts'
import { shellModeOf, shellCommandOf, localShellSandboxPreferenceOf } from '../../src/app/submission/shell-context.ts'
import { createSessionSubjectAuthority, type SessionOwnerRef } from '../../src/app/session/subject.ts'
import { createSessionScopeAuthority, SessionScopeSupersededError } from '../../src/app/session/scope.ts'
import { TransitionInProgressError } from '../../src/app/session/operation-barrier.ts'
import { SessionArchivedAdmissionError } from '../../src/app/session/archive-admission.ts'
import type { WriteOutcome } from '../../src/runtime/write-outcome.ts'

function fixture() {
  let generation = 1
  let sessionId = 'session-a'
  let owner = {} as SessionOwnerRef
  const subjects = createSessionSubjectAuthority(() => ({ owner, generation }))
  const scopes = createSessionScopeAuthority({
    current: () => ({ subject: subjects.capture()!, sessionId, generation }),
    isSubjectCurrent: subject => subjects.isCurrent(subject),
  })
  const scope = scopes.captureLive()!
  const writes: unknown[] = []
  const notices: { message: string; kind: string }[] = []
  const failures: { kind: string; reason: string }[] = []
  const acks: string[] = []
  const dispatched: string[] = []
  let removed = 0
  let settledCount = 0
  let outcome: WriteOutcome = { kind: 'committed', value: undefined }
  let resolve!: () => void
  const settled = new Promise<void>(done => { resolve = done })
  const deps: ShellSubmitDeps = {
    command: 'pwd',
    result: '/tmp\n[exit 0]',
    scope,
    isDisposed: () => false,
    isScopeCurrent: captured => scopes.isCurrent(captured),
    terminalAck: reason => { acks.push(reason) },
    removeCommittedShellCard: () => { removed += 1 },
    onSubmissionFailure: failure => { failures.push(failure) },
    notify: (message, kind) => { notices.push({ message, kind }) },
    markDispatch: id => { dispatched.push(id) },
    writerSection: async (captured, task) => {
      assert.equal(captured, scope)
      return task()
    },
    writer: { prompt: async (id, message, mode) => {
      writes.push({ id, message, mode })
      return outcome
    } },
    createMessage: text => ({ text }),
    diag: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
    onSettled: () => { settledCount += 1; resolve() },
  }
  return {
    deps, writes, notices, failures, acks, dispatched, settled,
    replaceOwner: () => { generation += 1; owner = {} as SessionOwnerRef; sessionId = 'session-b' },
    outcome: (value: WriteOutcome) => { outcome = value },
    removed: () => removed,
    settledCount: () => settledCount,
  }
}

test('shell prefixes distinguish context, local and ordinary input; the default policy is bypass', () => {
  for (const [text, mode, command] of [
    ['!  ls -la  ', 'context', 'ls -la'],
    ['!!ls', 'local', 'ls'],
    ['!!!ls', 'local', 'ls'],
    ['!', 'context', ''],
    ['!!   ', 'local', ''],
    ['ordinary', undefined, 'ordinary'],
  ] as const) {
    assert.equal(shellModeOf(text), mode)
    assert.equal(shellCommandOf(text), command)
  }
  assert.equal(localShellSandboxPreferenceOf(undefined), 'bypass')
  assert.equal(localShellSandboxPreferenceOf({ localShellSandbox: 'sandbox' }), 'sandbox')
  assert.equal(localShellSandboxPreferenceOf({ localShellSandbox: 'bypass' }), 'bypass')
})

test('a context result waits for writer admission, sends the captured identity and clears only after commit', async () => {
  const h = fixture()
  let enterAdmission!: () => void
  let releaseAdmission!: () => void
  let enterWrite!: () => void
  let releaseWrite!: () => void
  const admissionEntered = new Promise<void>(done => { enterAdmission = done })
  const admissionGate = new Promise<void>(done => { releaseAdmission = done })
  const writeEntered = new Promise<void>(done => { enterWrite = done })
  const writeGate = new Promise<void>(done => { releaseWrite = done })
  const deps: ShellSubmitDeps = {
    ...h.deps,
    writerSection: async (scope, task) => {
      assert.equal(scope, h.deps.scope)
      enterAdmission()
      await admissionGate
      return task()
    },
    writer: { prompt: async (...args) => {
      const outcome = await h.deps.writer.prompt(...args)
      enterWrite()
      await writeGate
      return outcome
    } },
    prepareMessage: async (scope, text) => ({ sessionId: scope.sessionId, segments: [{ type: 'text', text }] }),
    createMessage: () => { throw new Error('Remote preparation must not build a Direct message') },
  }
  submitShell(deps)
  try {
    await admissionEntered
    assert.deepEqual(h.writes, [])
    assert.equal(h.removed(), 0)
    assert.equal(h.settledCount(), 0)
    releaseAdmission()
    await writeEntered
    assert.equal(h.writes.length, 1)
    assert.equal(h.removed(), 0)
    assert.equal(h.settledCount(), 0)
  } finally {
    releaseAdmission()
    releaseWrite()
    await h.settled
  }
  assert.deepEqual(h.writes, [{
    id: 'session-a', mode: 'queue',
    message: { sessionId: 'session-a', segments: [{ type: 'text', text: '$ pwd\n/tmp\n[exit 0]' }] },
  }])
  assert.equal(h.removed(), 1)
  assert.equal(h.settledCount(), 1)
  assert.deepEqual(h.failures, [])
})

test('the Direct result uses the same model-facing text through the ordinary queue writer', async () => {
  const h = fixture()
  submitShell(h.deps)
  await h.settled
  assert.deepEqual(h.writes, [{ id: 'session-a', mode: 'queue', message: { text: '$ pwd\n/tmp\n[exit 0]' } }])
  assert.equal(h.removed(), 1)
  assert.equal(h.settledCount(), 1)
})

test('a replacement before dispatch skips the writer and ends the gesture with its retained-card reason', async () => {
  const h = fixture()
  h.replaceOwner()
  submitShell(h.deps)
  await h.settled
  assert.deepEqual(h.dispatched, [])
  assert.deepEqual(h.writes, [])
  assert.equal(h.removed(), 0)
  assert.equal(h.acks.length, 1)
  assert.equal(h.failures[0]?.kind, 'not-submitted')
  assert.match(h.failures[0]!.reason, /session changed/u)
  assert.equal(h.notices[0]?.message, h.failures[0]?.reason)
})

test('a replacement during Remote preparation cannot write into either Session', async () => {
  const h = fixture()
  let prepareEntered!: () => void
  let release!: () => void
  const entered = new Promise<void>(done => { prepareEntered = done })
  const gate = new Promise<void>(done => { release = done })
  submitShell({
    ...h.deps,
    prepareMessage: async (scope, text) => {
      assert.equal(scope, h.deps.scope)
      prepareEntered()
      await gate
      return { text }
    },
  })
  await entered
  try {
    h.replaceOwner()
  } finally {
    release()
    await h.settled
  }
  assert.deepEqual(h.writes, [])
  assert.equal(h.removed(), 0)
  assert.equal(h.acks.length, 1)
  assert.equal(h.failures[0]?.kind, 'not-submitted')
  assert.match(h.failures[0]!.reason, /session changed/u)
})

test('typed pre-dispatch writer refusals preserve the reason on the card without invoking the writer', async () => {
  for (const [error, reason] of [
    [new TransitionInProgressError(), /transition is in progress/u],
    [new SessionScopeSupersededError(), /session changed/u],
    [new SessionArchivedAdmissionError('session-a', 'archived'), /Session archived/u],
    [new SessionArchivedAdmissionError('session-a', 'unknown'), /archive state is unknown/u],
  ] as const) {
    const h = fixture()
    submitShell({ ...h.deps, writerSection: async () => { throw error } })
    await h.settled
    assert.deepEqual(h.writes, [])
    assert.equal(h.removed(), 0)
    assert.equal(h.settledCount(), 1)
    assert.equal(h.acks.length, 1)
    assert.equal(h.notices[0]?.kind, 'info')
    assert.equal(h.failures[0]?.kind, 'not-submitted')
    assert.match(h.failures[0]!.reason, reason)
    assert.equal(h.failures[0]!.reason, h.notices[0]!.message)
  }
})

test('noncommitted writer outcomes retain the card, settle the gesture and never retry', async () => {
  for (const [outcome, kind, reason] of [
    [{ kind: 'cancelled' }, 'not-submitted', /cancelled/u],
    [{ kind: 'indeterminate', error: { code: 'transport/unknown', message: 'unknown' } }, 'uncertain', /do not retry automatically/u],
    [{ kind: 'rejected', error: { code: 'write/refused', message: 'refused by writer' } }, 'not-submitted', /refused by writer/u],
    [{ kind: 'unsupported', reason: 'unsupported by writer' }, 'not-submitted', /unsupported by writer/u],
  ] as const) {
    const h = fixture()
    h.outcome(outcome)
    submitShell(h.deps)
    await h.settled
    assert.equal(h.writes.length, 1)
    assert.equal(h.removed(), 0)
    assert.equal(h.settledCount(), 1)
    assert.equal(h.acks.length, 1)
    assert.equal(h.failures[0]?.kind, kind)
    assert.match(h.failures[0]!.reason, reason)
  }
})
