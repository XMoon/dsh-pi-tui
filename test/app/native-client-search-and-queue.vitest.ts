import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  SessionSearchFrame,
  SessionSearchStreamRequest,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type {
  NativeReadFailure,
} from '../../src/app/remote-process/native-client.ts'
import {
  buildNativeSessionSearchRequest,
  executeNativeSessionSearch,
  type NativeSessionSearchAdmission,
  type NativeSessionSearchDeps,
} from '../../src/app/remote-process/native-client-search.ts'
import {
  executeNativeResumeQueue,
  type NativeResumeQueueSource,
} from '../../src/app/remote-process/native-client-write-result.ts'
import { SESSION_WRITER_HELD_GUIDANCE } from '../../src/runtime/remote/write-failure.ts'

function invalidInputError(): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.equal((error as { readonly code?: unknown }).code, 'NATIVE_CLIENT_INVALID_INPUT')
    return true
  }
}

function frameStream(
  frames: readonly SessionSearchFrame[],
  onDispose?: () => void,
): AsyncIterable<SessionSearchFrame> & { dispose(): void } {
  return {
    async *[Symbol.asyncIterator]() {
      for (const frame of frames) yield frame
    },
    dispose: () => { onDispose?.() },
  }
}

function blockedStream(
  signal: AbortSignal,
  onStarted: () => void,
  onDispose: () => void,
): AsyncIterable<SessionSearchFrame> & { dispose(): void } {
  return {
    dispose: onDispose,
    async *[Symbol.asyncIterator]() {
      yield { type: 'matches', items: [] }
      onStarted()
      await new Promise<void>((_resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason)
          return
        }
        signal.addEventListener('abort', () => { reject(signal.reason) }, { once: true })
      })
      yield { type: 'done', available: true, complete: true, hasMore: false }
    },
  }
}

interface SearchHarness {
  readonly deps: NativeSessionSearchDeps
  readonly requests: SessionSearchStreamRequest[]
  readonly readFailures: Array<{ readonly error: unknown; readonly officialMessage: boolean }>
  readonly releases: () => number
  readonly lastAdmission: () => NativeSessionSearchAdmission | undefined
  readonly replaceGeneration: (next: object | undefined) => void
  readonly close: () => void
}

function searchHarness(options: {
  readonly searchStream?: (
    request: SessionSearchStreamRequest,
    signal: AbortSignal,
  ) => AsyncIterable<SessionSearchFrame> & { dispose(): void }
} = {}): SearchHarness {
  let generation: object | undefined = { id: 1 }
  let closed = false
  const lifetime = new AbortController()
  const activeAdmissions = new Map<NativeSessionSearchAdmission, AbortController>()
  const requests: SessionSearchStreamRequest[] = []
  const readFailures: Array<{ readonly error: unknown; readonly officialMessage: boolean }> = []
  let releaseCount = 0
  let lastAdmission: NativeSessionSearchAdmission | undefined

  const deps: NativeSessionSearchDeps = {
    readFailure(error, officialMessage) {
      readFailures.push({ error, officialMessage })
      const failure: NativeReadFailure = officialMessage
        ? { kind: 'unavailable', code: 'TEST_OFFICIAL_MESSAGE', message: 'official message path' }
        : { kind: 'unavailable', code: 'TEST_LOCAL_MESSAGE', message: 'local message path' }
      return failure
    },
    admitRootRead(signal) {
      if (closed) {
        return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
      }
      if (signal?.aborted === true) {
        return {
          kind: 'not-dispatched',
          code: 'NATIVE_READ_NOT_DISPATCHED',
          message: 'The read was cancelled before dispatch.',
        }
      }
      if (generation === undefined) {
        return {
          kind: 'unavailable',
          code: 'NATIVE_DISCONNECTED',
          message: 'No authenticated Host generation is current.',
        }
      }
      const invalidation = new AbortController()
      const captured = generation
      const combined = signal === undefined
        ? AbortSignal.any([lifetime.signal, invalidation.signal])
        : AbortSignal.any([lifetime.signal, signal, invalidation.signal])
      const admission: NativeSessionSearchAdmission = {
        generation: captured,
        signal: combined,
        callerAborted: () => signal?.aborted === true,
        release: () => {
          if (!activeAdmissions.delete(admission)) return
          releaseCount += 1
        },
      }
      activeAdmissions.set(admission, invalidation)
      lastAdmission = admission
      return admission
    },
    rootReadInterruption(admission) {
      if (closed) {
        return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
      }
      if (!Object.is(admission.generation, generation)) {
        return {
          kind: 'stale',
          code: 'NATIVE_GENERATION_STALE',
          message: 'The result belongs to a replaced Connection generation.',
        }
      }
      if (admission.callerAborted()) {
        return {
          kind: 'unavailable',
          code: 'NATIVE_READ_CANCELLED',
          message: 'The read was cancelled by the caller.',
        }
      }
      return undefined
    },
    searchStream(request, signal) {
      requests.push(request)
      if (options.searchStream !== undefined) return options.searchStream(request, signal)
      return frameStream([
        { type: 'done', available: true, complete: true, hasMore: false },
      ])
    },
  }

  return {
    deps,
    requests,
    readFailures,
    releases: () => releaseCount,
    lastAdmission: () => lastAdmission,
    replaceGeneration: (next) => {
      generation = next
      for (const invalidation of activeAdmissions.values()) {
        invalidation.abort(new Error('native-client: read generation changed'))
      }
    },
    close: () => {
      closed = true
      lifetime.abort(new Error('native-client: closed'))
      for (const invalidation of activeAdmissions.values()) {
        invalidation.abort(new Error('native-client: closed'))
      }
    },
  }
}

test('buildNativeSessionSearchRequest defaults to include and forwards explicit options verbatim', () => {
  const defaults = buildNativeSessionSearchRequest('needle')
  assert.deepEqual(defaults, { query: 'needle', archived: 'include' })
  for (const key of ['expanded', 'seen', 'continuation']) {
    assert.equal(Object.hasOwn(defaults, key), false)
  }
  const seen = ['session-a', 'session-b']
  const explicit = buildNativeSessionSearchRequest('needle', {
    archived: 'only',
    expanded: true,
    seen,
    continuation: true,
  })
  seen.push('session-late')
  assert.deepEqual(explicit, {
    query: 'needle',
    archived: 'only',
    expanded: true,
    seen: ['session-a', 'session-b'],
    continuation: true,
  })
  assert.notEqual(explicit.seen, seen)
  for (const archived of ['exclude', 'include', 'only'] as const) {
    const omitted = buildNativeSessionSearchRequest('needle', {
      archived,
      expanded: false,
      seen: [],
      continuation: false,
    })
    assert.deepEqual(omitted, { query: 'needle', archived })
    for (const key of ['expanded', 'seen', 'continuation']) {
      assert.equal(Object.hasOwn(omitted, key), false)
    }
  }
})

test('buildNativeSessionSearchRequest rejects invalid queries, options, flags and seen ids', () => {
  for (const query of ['', '   ']) {
    assert.throws(() => buildNativeSessionSearchRequest(query), invalidInputError())
  }
  for (const options of [null, [], 'options', 1]) {
    assert.throws(
      () => buildNativeSessionSearchRequest('needle', options as never),
      invalidInputError(),
    )
  }
  assert.throws(
    () => buildNativeSessionSearchRequest('needle', { archived: 'all' as never }),
    invalidInputError(),
  )
  assert.throws(
    () => buildNativeSessionSearchRequest('needle', { expanded: 'yes' as never }),
    invalidInputError(),
  )
  assert.throws(
    () => buildNativeSessionSearchRequest('needle', { continuation: 1 as never }),
    invalidInputError(),
  )
  for (const seen of ['session-a', {}, [''], ['   '], ['session-a', 1], [null]]) {
    assert.throws(
      () => buildNativeSessionSearchRequest('needle', { seen: seen as never }),
      invalidInputError(),
    )
  }
})

test('executeNativeSessionSearch validates before admission and forwards detached search options', async () => {
  const harness = searchHarness()
  await assert.rejects(executeNativeSessionSearch(' ', undefined, harness.deps), invalidInputError())
  assert.equal(harness.requests.length, 0)
  const seen = ['session-a']
  const options = {
    archived: 'exclude' as const,
    expanded: true,
    seen,
    continuation: true,
  }
  const pending = executeNativeSessionSearch('needle', options, harness.deps)
  seen.push('session-late')
  const result = await pending
  assert.equal(result.kind, 'ok')
  assert.deepEqual(harness.requests, [{
    query: 'needle',
    archived: 'exclude',
    expanded: true,
    seen: ['session-a'],
    continuation: true,
  }])
  assert.equal(harness.releases(), 1)
})

test('executeNativeSessionSearch projects every progressState and omits it when absent', async () => {
  for (const state of ['indexing', 'settled', 'failed'] as const) {
    const harness = searchHarness({
      searchStream: () => frameStream([
        {
          type: 'matches',
          items: [{
            sessionId: 'session-a' as never,
            field: 'prompt',
            snippet: 'needle',
            highlights: [],
          }],
        },
        { type: 'done', available: true, complete: false, hasMore: true, progress: { state } },
      ]),
    })
    const result = await executeNativeSessionSearch('needle', undefined, harness.deps)
    assert.deepEqual(result, {
      kind: 'ok',
      value: {
        items: [{ sessionId: 'session-a', snippet: 'needle' }],
        hasMore: true,
        available: true,
        complete: false,
        progressState: state,
      },
    })
  }
  const absentHarness = searchHarness({
    searchStream: () => frameStream([
      { type: 'done', available: false, complete: true, hasMore: false },
    ]),
  })
  const absent = await executeNativeSessionSearch('needle', undefined, absentHarness.deps)
  assert.deepEqual(absent, {
    kind: 'ok',
    value: { items: [], hasMore: false, available: false, complete: true },
  })
  assert.equal(absent.kind === 'ok' ? Object.hasOwn(absent.value, 'progressState') : true, false)
})

test('executeNativeSessionSearch distinguishes local open failures, official stream failures and missing done', async () => {
  const openError = new Error('open failed locally')
  const openHarness = searchHarness({
    searchStream: () => { throw openError },
  })
  assert.deepEqual(await executeNativeSessionSearch('needle', undefined, openHarness.deps), {
    kind: 'unavailable',
    code: 'TEST_LOCAL_MESSAGE',
    message: 'local message path',
  })
  assert.equal(openHarness.readFailures.length, 1)
  assert.equal(openHarness.readFailures[0]?.error, openError)
  assert.equal(openHarness.readFailures[0]?.officialMessage, false)
  assert.equal(openHarness.releases(), 1)

  const streamError = new Error('stream failed officially')
  let streamErrorDisposals = 0
  const streamHarness = searchHarness({
    searchStream: () => ({
      dispose: () => { streamErrorDisposals += 1 },
      async *[Symbol.asyncIterator]() {
        yield { type: 'matches', items: [] }
        throw streamError
      },
    }),
  })
  assert.deepEqual(await executeNativeSessionSearch('needle', undefined, streamHarness.deps), {
    kind: 'unavailable',
    code: 'TEST_OFFICIAL_MESSAGE',
    message: 'official message path',
  })
  assert.equal(streamHarness.readFailures.length, 1)
  assert.equal(streamHarness.readFailures[0]?.error, streamError)
  assert.equal(streamHarness.readFailures[0]?.officialMessage, true)
  assert.equal(streamErrorDisposals, 1)
  assert.equal(streamHarness.releases(), 1)

  let missingDoneDisposals = 0
  const missingDoneHarness = searchHarness({
    searchStream: () => frameStream(
      [{ type: 'matches', items: [] }],
      () => { missingDoneDisposals += 1 },
    ),
  })
  assert.deepEqual(await executeNativeSessionSearch('needle', undefined, missingDoneHarness.deps), {
    kind: 'unavailable',
    code: 'TEST_OFFICIAL_MESSAGE',
    message: 'official message path',
  })
  assert.equal(missingDoneHarness.readFailures[0]?.officialMessage, true)
  assert.match(String((missingDoneHarness.readFailures[0]?.error as Error).message), /ended without done/u)
  assert.equal(missingDoneDisposals, 1)
  assert.equal(missingDoneHarness.releases(), 1)
})

test('executeNativeSessionSearch refuses pre-aborted reads without opening a stream', async () => {
  const harness = searchHarness()
  const controller = new AbortController()
  controller.abort()
  assert.deepEqual(await executeNativeSessionSearch('needle', {
    signal: controller.signal,
  }, harness.deps), {
    kind: 'not-dispatched',
    code: 'NATIVE_READ_NOT_DISPATCHED',
    message: 'The read was cancelled before dispatch.',
  })
  assert.equal(harness.requests.length, 0)
  assert.equal(harness.releases(), 0)
})

test('executeNativeSessionSearch disposes mid-flight streams and applies closed > stale > cancelled precedence', async () => {
  let started!: () => void
  const startedPromise = new Promise<void>(resolve => { started = resolve })
  let disposes = 0
  let streamSignal: AbortSignal | undefined
  const abortHarness = searchHarness({
    searchStream: (_request, signal) => {
      streamSignal = signal
      return blockedStream(signal, started, () => { disposes += 1 })
    },
  })
  const abortController = new AbortController()
  const abortPending = executeNativeSessionSearch('needle', {
    signal: abortController.signal,
  }, abortHarness.deps)
  await startedPromise
  abortController.abort()
  assert.deepEqual(await abortPending, {
    kind: 'unavailable',
    code: 'NATIVE_READ_CANCELLED',
    message: 'The read was cancelled by the caller.',
  })
  assert.equal(streamSignal?.aborted, true)
  assert.equal(disposes, 1)
  assert.equal(abortHarness.releases(), 1)

  let staleStarted!: () => void
  const staleStartedPromise = new Promise<void>(resolve => { staleStarted = resolve })
  let staleDisposes = 0
  const staleHarness = searchHarness({
    searchStream: (_request, signal) => blockedStream(signal, staleStarted, () => { staleDisposes += 1 }),
  })
  const staleController = new AbortController()
  const stalePending = executeNativeSessionSearch('needle', {
    signal: staleController.signal,
  }, staleHarness.deps)
  await staleStartedPromise
  staleController.abort()
  staleHarness.replaceGeneration({ id: 2 })
  assert.deepEqual(await stalePending, {
    kind: 'stale',
    code: 'NATIVE_GENERATION_STALE',
    message: 'The result belongs to a replaced Connection generation.',
  })
  assert.equal(staleDisposes, 1)
  assert.equal(staleHarness.releases(), 1)

  let closedStarted!: () => void
  const closedStartedPromise = new Promise<void>(resolve => { closedStarted = resolve })
  let closedDisposes = 0
  const closedHarness = searchHarness({
    searchStream: (_request, signal) => blockedStream(signal, closedStarted, () => { closedDisposes += 1 }),
  })
  const closedController = new AbortController()
  const closedPending = executeNativeSessionSearch('needle', {
    signal: closedController.signal,
  }, closedHarness.deps)
  await closedStartedPromise
  closedController.abort()
  closedHarness.replaceGeneration({ id: 2 })
  closedHarness.close()
  assert.deepEqual(await closedPending, {
    kind: 'closed',
    code: 'NATIVE_CLIENT_CLOSED',
    message: 'The Native Client is closed.',
  })
  assert.equal(closedDisposes, 1)
  assert.equal(closedHarness.releases(), 1)
})

function resumeSource(
  resumeQueue?: () => Promise<RemoteResult<{ readonly accepted?: unknown }>>,
  signal: AbortSignal = new AbortController().signal,
): NativeResumeQueueSource {
  return {
    signal,
    ...(resumeQueue === undefined ? {} : { resumeQueue }),
  }
}

test('executeNativeResumeQueue accepts one official wake admission', async () => {
  assert.deepEqual(await executeNativeResumeQueue(resumeSource(async () => ({
    ok: true,
    value: { accepted: true },
  }))), {
    kind: 'accepted',
    value: undefined,
  })
})

test('executeNativeResumeQueue reports missing and gateway-unavailable methods as unsupported', async () => {
  assert.deepEqual(await executeNativeResumeQueue(resumeSource()), {
    kind: 'unsupported',
    code: 'NATIVE_RESUME_QUEUE_UNSUPPORTED',
    message: 'The Host session handle does not expose resumeQueue.',
  })
  for (const code of ['gateway/method-unavailable', 'gateway/invocation-unavailable']) {
    assert.deepEqual(await executeNativeResumeQueue(resumeSource(async () => ({
      ok: false,
      error: { code, message: `missing ${code}` },
    } as never))), {
      kind: 'unsupported',
      code,
      message: `missing ${code}`,
    })
  }
})

test('executeNativeResumeQueue rejects definite pre-effect queue refusals', async () => {
  for (const [code, expectedMessage] of [
    ['session/subagent-owned', 'subagent owns this Session'],
    ['session/writer-held', SESSION_WRITER_HELD_GUIDANCE],
    ['session/not-found', 'missing Session'],
    ['gateway/bad-request', 'bad request'],
  ] as const) {
    const message = code === 'session/writer-held' ? 'internal writer diagnostic' : expectedMessage
    assert.deepEqual(await executeNativeResumeQueue(resumeSource(async () => ({
      ok: false,
      error: { code, message },
    } as never))), {
      kind: 'rejected',
      code,
      message: expectedMessage,
    })
  }
})

test('executeNativeResumeQueue keeps post-dispatch failures, transport throws and malformed ACKs unknown', async () => {
  for (const [code, expectedCode, expectedMessage] of [
    ['gateway/cancelled', 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH', 'The official call was cancelled after it entered the dispatch path.'],
    ['gateway/internal', 'gateway/internal', 'internal failure'],
    ['gateway/timeout', 'gateway/timeout', 'timed out'],
    ['gateway/result-invalid', 'gateway/result-invalid', 'invalid result'],
  ] as const) {
    assert.deepEqual(await executeNativeResumeQueue(resumeSource(async () => ({
      ok: false,
      error: { code, message: expectedMessage },
    } as never))), {
      kind: 'unknown',
      code: expectedCode,
      message: expectedMessage,
    })
  }
  assert.deepEqual(await executeNativeResumeQueue(resumeSource(async () => {
    throw new Error('transport lost')
  })), {
    kind: 'unknown',
    code: 'NATIVE_OPERATION_OUTCOME_UNKNOWN',
    message: 'The operation outcome could not be determined.',
  })
  assert.deepEqual(await executeNativeResumeQueue(resumeSource(async () => {
    throw Object.assign(new Error('transport timed out'), { code: 'gateway/timeout' })
  })), {
    kind: 'unknown',
    code: 'gateway/timeout',
    message: 'The operation outcome could not be determined.',
  })
  assert.deepEqual(await executeNativeResumeQueue(resumeSource(async () => {
    throw Object.assign(new Error('transport cancelled'), { code: 'gateway/cancelled' })
  })), {
    kind: 'unknown',
    code: 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH',
    message: 'The official call was cancelled after it entered the dispatch path.',
  })
  for (const value of [{ accepted: false }, {}, { accepted: 'yes' }, null]) {
    assert.deepEqual(await executeNativeResumeQueue(resumeSource(async () => ({
      ok: true,
      value: value as never,
    }))), {
      kind: 'unknown',
      code: 'NATIVE_INVALID_RESPONSE',
      message: 'The official service returned an unusable response.',
    })
  }
})

test('executeNativeResumeQueue treats post-dispatch abort as unknown and never retries', async () => {
  const controller = new AbortController()
  let calls = 0
  let release!: (result: RemoteResult<{ readonly accepted?: unknown }>) => void
  const pending = executeNativeResumeQueue(resumeSource(async () => {
    calls += 1
    return await new Promise(resolve => { release = resolve })
  }, controller.signal))
  controller.abort(new Error('caller abort'))
  assert.deepEqual(await pending, {
    kind: 'unknown',
    code: 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH',
    message: 'The official call was cancelled after it entered the dispatch path.',
  })
  assert.equal(calls, 1)
  release({ ok: true, value: { accepted: true } })
  await new Promise<void>(resolve => { setImmediate(resolve) })
})
