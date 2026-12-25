import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { SessionForkRequest, SessionForkValue } from '@deepseek-ai/dsh-api-session-controller/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import {
  executeNativeForkSession,
  type NativeForkSessionSource,
} from '../../src/app/remote-process/native-client-fork.ts'

type ForkResponder = (request: SessionForkRequest) => Promise<RemoteResult<SessionForkValue>>

function okResult(sessionId: string): RemoteResult<SessionForkValue> {
  return { ok: true, value: { sessionId: sessionId as SessionForkValue['sessionId'] } }
}

function failureResult(code: string, message: string, details?: unknown): RemoteResult<SessionForkValue> {
  return {
    ok: false,
    error: { code, message, ...details === undefined ? {} : { details } },
  } as unknown as RemoteResult<SessionForkValue>
}

function forkSource(respond: ForkResponder) {
  const requests: SessionForkRequest[] = []
  const lifetime = new AbortController()
  const state: { closed: boolean; generation: object | undefined } = { closed: false, generation: { id: 1 } }
  const source: NativeForkSessionSource = {
    get closed() { return state.closed },
    lifetime,
    remote: { session: { fork: request => { requests.push(request); return respond(request) } } },
    generation: { getSnapshot: () => state.generation },
  }
  return { source, requests, lifetime, state }
}

function invalidInput(error: unknown): boolean {
  assert.equal((error as { readonly code?: unknown }).code, 'NATIVE_CLIENT_INVALID_INPUT')
  return true
}

test('invalid sourceSessionId and atSeq fail before admission and dispatch', async () => {
  const fx = forkSource(async () => okResult('session-child'))
  await assert.rejects(executeNativeForkSession(fx.source, ''), invalidInput)
  await assert.rejects(executeNativeForkSession(fx.source, '   '), invalidInput)
  for (const atSeq of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(executeNativeForkSession(fx.source, 'source-1', { atSeq }), invalidInput)
  }
  // Validation runs before the closed admission.
  fx.state.closed = true
  await assert.rejects(executeNativeForkSession(fx.source, ''), invalidInput)
  await assert.rejects(executeNativeForkSession(fx.source, 'source-1', { atSeq: -1 }), invalidInput)
  assert.equal(fx.requests.length, 0)
})

test('pre-dispatch admission returns closed, not-dispatched, unavailable and unsupported without dispatch', async () => {
  const aborted = new AbortController()
  aborted.abort()

  const closed = forkSource(async () => okResult('session-child'))
  closed.state.closed = true
  closed.state.generation = undefined
  delete (closed.source.remote.session as { fork?: unknown }).fork
  assert.deepEqual(await executeNativeForkSession(closed.source, 'source-1', { signal: aborted.signal }), {
    kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.',
  })
  assert.equal(closed.requests.length, 0)

  const preAborted = forkSource(async () => okResult('session-child'))
  preAborted.state.generation = undefined
  delete (preAborted.source.remote.session as { fork?: unknown }).fork
  assert.deepEqual(await executeNativeForkSession(preAborted.source, 'source-1', { signal: aborted.signal }), {
    kind: 'not-dispatched',
    code: 'NATIVE_FORK_NOT_DISPATCHED',
    message: 'The Session fork was cancelled before dispatch.',
  })
  assert.equal(preAborted.requests.length, 0)

  const disconnected = forkSource(async () => okResult('session-child'))
  disconnected.state.generation = undefined
  delete (disconnected.source.remote.session as { fork?: unknown }).fork
  assert.deepEqual(await executeNativeForkSession(disconnected.source, 'source-1'), {
    kind: 'unavailable',
    code: 'NATIVE_DISCONNECTED',
    message: 'No authenticated Host generation is current.',
  })
  assert.equal(disconnected.requests.length, 0)

  const missingMethod = forkSource(async () => okResult('session-child'))
  delete (missingMethod.source.remote.session as { fork?: unknown }).fork
  assert.deepEqual(await executeNativeForkSession(missingMethod.source, 'source-1'), {
    kind: 'unsupported',
    code: 'NATIVE_FORK_UNSUPPORTED',
    message: 'The Host session namespace does not expose fork.',
  })
  assert.equal(missingMethod.requests.length, 0)
})

test('dispatches exactly one official fork with allowMigration false and the optional atSeq', async () => {
  const fx = forkSource(async () => okResult('session-child'))
  assert.deepEqual(await executeNativeForkSession(fx.source, 'source-1'), {
    kind: 'committed',
    value: { sessionId: 'session-child' },
  })
  assert.deepEqual(await executeNativeForkSession(fx.source, 'source-1', { atSeq: 0 }), {
    kind: 'committed',
    value: { sessionId: 'session-child' },
  })
  assert.equal(fx.requests.length, 2)
  assert.deepEqual(fx.requests[0], { sessionId: 'source-1', allowMigration: false })
  assert.deepEqual(fx.requests[1], { sessionId: 'source-1', atSeq: 0, allowMigration: false })
  assert.equal('origin' in fx.requests[0]!, false)
})

test('a genuine receipt from a superseded generation stays a truthful receipt', async () => {
  let resolveCommitted!: (value: RemoteResult<SessionForkValue>) => void
  const committed = forkSource(() => new Promise(resolve => { resolveCommitted = resolve }))
  const pendingCommitted = executeNativeForkSession(committed.source, 'source-1')
  assert.equal(committed.requests.length, 1)
  committed.state.generation = { id: 2 }
  resolveCommitted(okResult('session-child'))
  assert.deepEqual(await pendingCommitted, { kind: 'committed', value: { sessionId: 'session-child' } })

  let resolvePublished!: (value: RemoteResult<SessionForkValue>) => void
  const published = forkSource(() => new Promise(resolve => { resolvePublished = resolve }))
  const pendingPublished = executeNativeForkSession(published.source, 'source-1')
  assert.equal(published.requests.length, 1)
  published.state.generation = { id: 2 }
  resolvePublished(failureResult('session/workspace-attach-failed', 'official attach error', {
    sessionId: 'session-child', workspaceId: 'workspace-1',
  }))
  assert.deepEqual(await pendingPublished, {
    kind: 'published-with-error',
    sessionId: 'session-child',
    workspaceId: 'workspace-1',
    code: 'session/workspace-attach-failed',
    message: 'official attach error',
  })
})

test('published-with-error requires the official partial error to carry a real sessionId', async () => {
  const withWorkspace = await executeNativeForkSession(
    forkSource(async () => failureResult('session/workspace-attach-failed', 'attach failed', {
      sessionId: 'session-child', workspaceId: 'workspace-1',
    })).source,
    'source-1',
  )
  assert.deepEqual(withWorkspace, {
    kind: 'published-with-error',
    sessionId: 'session-child',
    workspaceId: 'workspace-1',
    code: 'session/workspace-attach-failed',
    message: 'attach failed',
  })

  const withoutWorkspace = await executeNativeForkSession(
    forkSource(async () => failureResult('session/workspace-attach-failed', 'attach failed', {
      sessionId: 'session-child',
    })).source,
    'source-1',
  )
  assert.deepEqual(withoutWorkspace, {
    kind: 'published-with-error',
    sessionId: 'session-child',
    code: 'session/workspace-attach-failed',
    message: 'attach failed',
  })
  assert.equal('workspaceId' in withoutWorkspace, false)

  const emptyWorkspace = await executeNativeForkSession(
    forkSource(async () => failureResult('session/workspace-attach-failed', 'attach failed', {
      sessionId: 'session-child', workspaceId: '',
    })).source,
    'source-1',
  )
  assert.equal('workspaceId' in emptyWorkspace, false)

  for (const details of [undefined, {}, { sessionId: '' }, { sessionId: 1 }, [], 'not-a-record']) {
    const result = await executeNativeForkSession(
      forkSource(async () => failureResult('session/workspace-attach-failed', 'attach failed', details)).source,
      'source-1',
    )
    assert.deepEqual(result, {
      kind: 'unknown',
      code: 'session/workspace-attach-failed',
      message: 'attach failed',
    })
  }
})

test('only proven pre-effect refusal codes are rejected', async () => {
  for (const code of [
    'session/not-found',
    'session/migration-required',
    'session/fork-unavailable',
    'gateway/bad-request',
    'gateway/context-unavailable',
  ]) {
    const result = await executeNativeForkSession(
      forkSource(async () => failureResult(code, `${code} message`)).source,
      'source-1',
    )
    assert.deepEqual(result, { kind: 'rejected', code, message: `${code} message` })
  }
})

test('the unavailable fork routes are unsupported with the official code and message', async () => {
  for (const code of ['gateway/method-unavailable', 'gateway/invocation-unavailable']) {
    const result = await executeNativeForkSession(
      forkSource(async () => failureResult(code, `${code} message`)).source,
      'source-1',
    )
    assert.deepEqual(result, { kind: 'unsupported', code, message: `${code} message` })
  }
})

test('indeterminate, internal, cancelled and unknown codes stay unknown', async () => {
  for (const code of [
    'gateway/internal',
    'gateway/cancelled',
    'gateway/result-invalid',
    'session/writer-held',
  ]) {
    const result = await executeNativeForkSession(
      forkSource(async () => failureResult(code, `${code} message`)).source,
      'source-1',
    )
    assert.deepEqual(result, { kind: 'unknown', code, message: `${code} message` })
  }
  const codeless = await executeNativeForkSession(
    forkSource(async () => failureResult('', 'opaque failure')).source,
    'source-1',
  )
  assert.deepEqual(codeless, { kind: 'unknown', code: 'NATIVE_FORK_UNKNOWN', message: 'opaque failure' })
})

test('a success without a non-empty official sessionId is unknown, never committed', async () => {
  for (const value of [{ sessionId: '' }, {}, { sessionId: 1 }, null, undefined]) {
    const result = await executeNativeForkSession(
      forkSource(async () => ({ ok: true, value } as unknown as RemoteResult<SessionForkValue>)).source,
      'source-1',
    )
    assert.deepEqual(result, {
      kind: 'unknown',
      code: 'NATIVE_INVALID_RESPONSE',
      message: 'The official Session fork returned an unusable identity.',
    })
  }
})

test('a thrown transport error stays unknown and preserves only an official code', async () => {
  const plain = await executeNativeForkSession(
    forkSource(async () => { throw new Error('transport closed') }).source,
    'source-1',
  )
  assert.deepEqual(plain, {
    kind: 'unknown',
    code: 'NATIVE_FORK_UNKNOWN',
    message: 'The Session fork outcome could not be determined.',
  })

  const coded = await executeNativeForkSession(
    forkSource(async () => { throw Object.assign(new Error('gateway unavailable'), { code: 'gateway/context-unavailable' }) }).source,
    'source-1',
  )
  assert.deepEqual(coded, {
    kind: 'unknown',
    code: 'gateway/context-unavailable',
    message: 'The Session fork outcome could not be determined.',
  })
})

test('post-dispatch caller abort or official cancellation is unknown and never retried', async () => {
  let settle!: (value: RemoteResult<SessionForkValue>) => void
  const fx = forkSource(() => new Promise(resolve => { settle = resolve }))
  const controller = new AbortController()
  const pending = executeNativeForkSession(fx.source, 'source-1', { signal: controller.signal })
  assert.equal(fx.requests.length, 1)
  controller.abort(new Error('caller cancelled'))
  assert.deepEqual(await pending, {
    kind: 'unknown',
    code: 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH',
    message: 'The official call was cancelled after it entered the dispatch path.',
  })
  settle(okResult('session-child'))
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(fx.requests.length, 1)

  const lifetime = forkSource(() => new Promise(() => {}))
  const pendingLifetime = executeNativeForkSession(lifetime.source, 'source-1')
  assert.equal(lifetime.requests.length, 1)
  lifetime.lifetime.abort(new Error('root closed'))
  assert.deepEqual(await pendingLifetime, {
    kind: 'unknown',
    code: 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH',
    message: 'The official call was cancelled after it entered the dispatch path.',
  })
  assert.equal(lifetime.requests.length, 1)

  const cancelled = await executeNativeForkSession(
    forkSource(async () => { throw Object.assign(new Error('cancelled'), { code: 'gateway/cancelled' }) }).source,
    'source-1',
  )
  assert.deepEqual(cancelled, {
    kind: 'unknown',
    code: 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH',
    message: 'The official call was cancelled after it entered the dispatch path.',
  })
})
