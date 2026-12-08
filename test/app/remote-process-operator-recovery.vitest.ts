/**
 * The two hard rules of the split Client's operator recovery.
 *
 * A 401 from the official unary carrier is an authentication rejection BEFORE
 * Host dispatch, so a replayable request may be retried once after the
 * Connection re-admitted a new operator. A forwarded-event RESULT may never be
 * retried: its payload names the stream (and Peer) that received the
 * invocation, and replaying it with the replacement operator reproduces the
 * exact "Remote event result belongs to another Peer" defect. A request body
 * this transport cannot replay is not re-sent either.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  abortReasonOf,
  sendWithOperatorRecovery,
} from '../../src/app/remote-process/local-transport.ts'

const ORIGIN = 'http://127.0.0.1:6553'

test('the cancellation reason is the signal reason, with a real fallback', () => {
  // A bare abort() still carries the platform AbortError as its reason.
  const controller = new AbortController()
  controller.abort()
  const bare = abortReasonOf(controller.signal, undefined)
  assert.ok(bare instanceof Error)
  assert.match(`${bare.name}:${bare.message}`, /Abort/iu)
  // The fallback is for a signal that carries no Error reason at all.
  const fallback = new Error('re-admit failed')
  assert.equal(abortReasonOf({ reason: undefined } as unknown as AbortSignal, fallback), fallback)
})

/** One fake carrier: answer 401 first, then the scripted follow-up. */
function fakeCarrier(answers: readonly Response[]): {
  readonly calls: Array<{ readonly input: string; readonly init: RequestInit | undefined }>
  readonly send: (input: string | URL, init?: RequestInit) => Promise<Response>
} {
  const calls: Array<{ readonly input: string; readonly init: RequestInit | undefined }> = []
  return {
    calls,
    send: async (input, init) => {
      calls.push({ input: String(input), init })
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)]
      return answer
    },
  }
}

const unauthorized = (): Response => new Response('unauthorized', { status: 401 })
const ok = (): Response => new Response('ok', { status: 200 })

test('a 401 that arrives after the caller cancelled is reported as cancellation', async () => {
  // The signal aborts while the HTTP promise is settling: the official rpc
  // caller throws on !ok before it re-checks the signal, so returning the 401
  // here would surface as an auth failure. No recovery is started either.
  const controller = new AbortController()
  const reason = new Error('caller cancelled while the 401 was settling')
  const recoverCalls: string[] = []
  const deps = {
    send: async () => { controller.abort(reason); return unauthorized() },
    recoverOperator: async () => { recoverCalls.push('recover') },
    origin: ORIGIN,
  }
  await assert.rejects(
    sendWithOperatorRecovery(deps, `${ORIGIN}/api/session/list`, {
      method: 'POST',
      body: '{}',
      signal: controller.signal,
    }),
    error => error === reason,
  )
  assert.deepEqual(recoverCalls, [])
})

test('a genuine re-admit failure still returns the original 401', async () => {
  const carrier = fakeCarrier([unauthorized()])
  const response = await sendWithOperatorRecovery({
    send: carrier.send,
    recoverOperator: async () => { throw new Error('generation never became ready') },
    origin: ORIGIN,
  }, `${ORIGIN}/api/session/list`, { method: 'POST', body: '{}' })
  assert.equal(response.status, 401)
  assert.equal(carrier.calls.length, 1)
})

test('replayable requests wait for re-admission and retry at most once', async () => {
  for (const [input, init, second] of [
    [`${ORIGIN}/api/session/list`, { method: 'POST', body: '{}' }, ok()],
    ['/api/session/list', { method: 'GET' }, unauthorized()],
  ] as const) {
    const carrier = fakeCarrier([unauthorized(), second])
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    let recoveries = 0
    const result = sendWithOperatorRecovery({
      send: carrier.send,
      recoverOperator: async () => { recoveries++; entered(); await gate },
      origin: ORIGIN,
    }, input, init)
    try {
      await started
      assert.equal(carrier.calls.length, 1)
    } finally {
      release()
      await result
    }
    assert.equal(await result, second)
    assert.deepEqual(carrier.calls, [{ input, init }, { input, init }])
    assert.equal(recoveries, 1)
  }
})

test('non-replayable uploads rebuild without re-sending their body', async () => {
  for (const body of [new FormData(), new ReadableStream()]) {
    const first = unauthorized()
    const carrier = fakeCarrier([first])
    let recoveries = 0
    const response = await sendWithOperatorRecovery({
      send: carrier.send,
      recoverOperator: async () => { recoveries++ },
      origin: ORIGIN,
    }, `${ORIGIN}/api/session/uploadFileBinary`, { method: 'POST', body })
    assert.equal(response, first)
    assert.equal(carrier.calls.length, 1)
    assert.equal(recoveries, 1)
  }
})

test('forwarded event results never rebuild or resend, including relative routes', async () => {
  for (const input of [`${ORIGIN}/api/$events/result`, 'api/$events/result']) {
    const first = unauthorized()
    const carrier = fakeCarrier([first])
    let recoveries = 0
    const response = await sendWithOperatorRecovery({
      send: carrier.send,
      recoverOperator: async () => { recoveries++ },
      origin: ORIGIN,
    }, input, { method: 'POST', body: '{}' })
    assert.equal(response, first)
    assert.equal(carrier.calls.length, 1)
    assert.equal(recoveries, 0)
  }
})

test('a caller already cancelled at the 401 starts no recovery', async () => {
  const controller = new AbortController()
  controller.abort()
  const carrier = fakeCarrier([unauthorized()])
  let recoveries = 0
  await assert.rejects(sendWithOperatorRecovery({
    send: carrier.send,
    recoverOperator: async () => { recoveries++ },
    origin: ORIGIN,
  }, '/api/session/list', { signal: controller.signal }), error => error === controller.signal.reason)
  assert.equal(carrier.calls.length, 1)
  assert.equal(recoveries, 0)
})

test('cancelling one caller while recovery is pending does not replay it or cancel the other caller', async () => {
  const controller = new AbortController()
  const reason = new Error('caller cancelled while recovery was pending')
  const first = fakeCarrier([unauthorized(), ok()])
  const other = fakeCarrier([unauthorized(), ok()])
  let release!: () => void
  let entered!: () => void
  const shared = new Promise<void>(resolve => { release = resolve })
  const bothWaiting = new Promise<void>(resolve => { entered = resolve })
  let waiters = 0
  const recoverOperator = async () => {
    if (++waiters === 2) entered()
    await shared
  }
  const cancelled = sendWithOperatorRecovery({ send: first.send, recoverOperator, origin: ORIGIN },
    '/api/session/list', { signal: controller.signal })
  const surviving = sendWithOperatorRecovery({ send: other.send, recoverOperator, origin: ORIGIN },
    '/api/session/list')
  try {
    await bothWaiting
    controller.abort(reason)
    await assert.rejects(cancelled, error => error === reason)
    assert.equal(first.calls.length, 1)
    assert.equal(other.calls.length, 1)
  } finally {
    release()
    await Promise.allSettled([cancelled, surviving])
  }
  assert.equal((await surviving).status, 200)
  assert.equal(first.calls.length, 1)
  assert.equal(other.calls.length, 2)
})
