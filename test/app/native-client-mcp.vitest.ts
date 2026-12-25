import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  NativeReadFailure,
  NativeReadResult,
} from '../../src/app/remote-process/native-client.ts'
import {
  listMcpServers,
  mcpProbeResultOf,
  mcpServerRosterOf,
  mcpServerStatusOf,
  mcpServerViewOf,
  probeMcpServer,
  restartMcpServer,
  sanitizeMcpDiagnostic,
  type NativeMcpManagerNamespace,
  type NativeMcpProbeDeps,
  type NativeMcpProbeOutcome,
  type NativeMcpProbeReadAdmission,
  type NativeMcpSource,
  type NativeMcpWatchHandle,
} from '../../src/app/remote-process/native-client-mcp.ts'
import { remoteFailureCode, remoteFailureMessage } from '../../src/runtime/remote/write-failure.ts'
import { isRemoteBusinessRefusalCode } from '../../src/runtime/write-outcome.ts'

const CONNECTED = { state: 'connected', toolCount: 1, connectedAt: 10 }

function view(name: string, status: unknown = CONNECTED, configured = true): Record<string, unknown> {
  return { name, configured, status }
}

function remoteFailure(error: unknown): RemoteResult<unknown> {
  return { ok: false, error } as unknown as RemoteResult<unknown>
}

function invalidInput(error: unknown): boolean {
  assert.equal((error as { readonly code?: unknown }).code, 'NATIVE_CLIENT_INVALID_INPUT')
  return true
}

/* ------------------------------------------------------------------------- *
 * Diagnostic redaction.
 * ------------------------------------------------------------------------- */

test('sanitizeMcpDiagnostic redacts credential shapes and bounds the text to 300 chars', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['Authorization: Bearer bearer-value', 'bearer-value'],
    ['Authorization: Basic basic-auth-value', 'basic-auth-value'],
    ['request failed: Bearer header-token-value', 'header-token-value'],
    ['proxy said Basic proxy-basic-value', 'proxy-basic-value'],
    ['api_key=api-key-value', 'api-key-value'],
    ['API-KEY: dashed-key-value', 'dashed-key-value'],
    ['fetch https://alice:userinfo-value@example.test/mcp failed', 'userinfo-value'],
    ['{"token":"json-token-value"}', 'json-token-value'],
    ['{"access_token": "access-token-value", "refresh_token":"refresh-token-value"}', 'access-token-value'],
    ['client_secret=client-secret-value', 'client-secret-value'],
    ['password: password-value', 'password-value'],
    ['passwd=passwd-value', 'passwd-value'],
    ['x-api-key: x-api-key-value', 'x-api-key-value'],
    ['Cookie: session=cookie-value; other=second-value', 'cookie-value'],
    ['credentials=credentials-value', 'credentials-value'],
  ]
  for (const [text, secret] of cases) {
    const sanitized = sanitizeMcpDiagnostic(text)
    assert.equal(sanitized.includes(secret), false, `secret leaked from ${text}: ${sanitized}`)
    assert.ok(sanitized.includes('[REDACTED]'), `expected a redaction marker for ${text}`)
    assert.ok(sanitized.length <= 300)
  }
  const ordinary = sanitizeMcpDiagnostic('connection refused by the Host MCP server')
  assert.equal(ordinary, 'connection refused by the Host MCP server')

  const long = `prefix ${'x'.repeat(420)}`
  const bounded = sanitizeMcpDiagnostic(long)
  assert.equal(bounded.length, 300)
  assert.ok(bounded.endsWith('...'))
})

test('sanitizeMcpDiagnostic stays linear on a huge whitespace-free diagnostic token', () => {
  const started = performance.now()
  const sanitized = sanitizeMcpDiagnostic('x'.repeat(64 * 1024))
  const elapsed = performance.now() - started
  assert.ok(elapsed < 250, `sanitizer took ${elapsed}ms on a 64 KiB token`)
  assert.equal(sanitized.length, 300)
})

/* ------------------------------------------------------------------------- *
 * Detached DTO validation.
 * ------------------------------------------------------------------------- */

test('mcpServerStatusOf detaches every official status variant and sanitizes its diagnostics', () => {
  const diagnostics = 'Bearer status-secret api_key=status-key'
  const statuses = [
    { state: 'disabled' },
    { state: 'closed', result: { closeConfirmed: true, cleanupError: diagnostics } },
    { state: 'waiting-credentials', lastError: diagnostics },
    { state: 'waiting-authorization', reason: 'missing', lastError: diagnostics },
    { state: 'connecting', attempt: 0 },
    { state: 'connected', toolCount: 2, connectedAt: 3 },
    { state: 'reconnecting', attempt: 1, maxAttempts: 2, nextRetryAtMs: 4, lastError: diagnostics },
    { state: 'failed', reason: 'load', lastError: diagnostics },
    { state: 'failed', reason: 'cleanup', result: { closeConfirmed: false, cleanupError: diagnostics } },
    { state: 'failed', reason: 'gave-up', lastError: diagnostics },
    { state: 'failed', reason: 'reconnect-disabled' },
    { state: 'failed', reason: 'unclosed-generation' },
  ]
  for (const status of statuses) {
    const detached = mcpServerStatusOf(status)
    const expected = structuredClone(status) as {
      lastError?: string
      result?: { cleanupError?: string }
    }
    if (typeof expected.lastError === 'string') expected.lastError = 'Bearer [REDACTED] api_key=[REDACTED]'
    if (typeof expected.result?.cleanupError === 'string') {
      expected.result.cleanupError = 'Bearer [REDACTED] api_key=[REDACTED]'
    }
    assert.deepEqual(detached, expected)
    assert.notEqual(detached, status)
    assert.equal(JSON.stringify(detached).includes('status-secret'), false)
    assert.equal(JSON.stringify(detached).includes('status-key'), false)
  }
  for (const reason of ['missing', 'expired', 'binding', 'rejected', 'scope']) {
    assert.equal(mcpServerStatusOf({ state: 'waiting-authorization', reason, lastError: 'x' }).state, 'waiting-authorization')
  }
})

test('mcpServerStatusOf rejects every unrecognized official status shape', () => {
  const invalid: unknown[] = [
    null,
    'connected',
    { state: 'mystery' },
    { state: 'connected' },
    { state: 'connected', toolCount: -1, connectedAt: 1 },
    { state: 'connected', toolCount: 1, connectedAt: Number.NaN },
    { state: 'connecting', attempt: -1 },
    { state: 'waiting-credentials' },
    { state: 'waiting-authorization', reason: 'unknown', lastError: 'x' },
    { state: 'waiting-authorization', reason: 'missing' },
    { state: 'reconnecting', attempt: 1, maxAttempts: 2, nextRetryAtMs: 4 },
    { state: 'failed', reason: 'load' },
    { state: 'failed', reason: 'cleanup', result: { closeConfirmed: 'yes' } },
    { state: 'failed', reason: 'cleanup' },
    { state: 'failed', reason: 'nope' },
    { state: 'failed', reason: 'gave-up', lastError: 7 },
    { state: 'closed', result: { closeConfirmed: true, cleanupError: 7 } },
    { state: 'closed' },
  ]
  for (const status of invalid) assert.throws(() => mcpServerStatusOf(status), TypeError)
})

test('a server view ignores the OAuth attempt and exposes only name, configured and status', () => {
  const raw = {
    name: 'oauth-server',
    configured: true,
    status: { state: 'waiting-authorization', reason: 'missing', lastError: 'Bearer view-secret' },
    authorization: { id: 'attempt-1', phase: 'waiting-browser', authorizationUrl: 'https://auth.example/authorize?x=1' },
  }
  const detached = mcpServerViewOf(raw)
  assert.deepEqual(Object.keys(detached), ['name', 'configured', 'status'])
  assert.equal('authorization' in detached, false)
  assert.equal('authorizationUrl' in detached, false)
  assert.equal(JSON.stringify(detached).includes('view-secret'), false)
  assert.equal(JSON.stringify(detached).includes('authorize'), false)

  // A malformed authorization field is deliberately never inspected.
  const malformed = mcpServerViewOf({ ...raw, authorization: { id: 7, phase: 'bogus' } })
  assert.deepEqual(malformed, detached)

  const roster = mcpServerRosterOf([raw])
  assert.equal(roster.length, 1)
  assert.notEqual(roster[0], raw)
  assert.equal(Object.isFrozen(roster), true)
  assert.throws(() => mcpServerRosterOf(null), TypeError)
  assert.throws(() => mcpServerRosterOf([raw, { name: 'broken' }]), TypeError)
})

test('mcpProbeResultOf preserves independent closure facts, stages and detached tool names', () => {
  const rawNames = ['alpha', 'beta']
  const success = mcpProbeResultOf({
    ok: true,
    serverInfo: { name: 'fixture', version: '1.2.3' },
    toolNames: rawNames,
    truncated: true,
    durationMs: 12,
    closeConfirmed: false,
    cleanupError: 'Bearer probe-secret',
  })
  assert.equal(success.ok, true)
  assert.equal(success.closeConfirmed, false)
  assert.equal(success.cleanupError, 'Bearer [REDACTED]')
  if (success.ok) {
    assert.deepEqual(success.toolNames, ['alpha', 'beta'])
    assert.notEqual(success.toolNames, rawNames)
    assert.deepEqual(success.serverInfo, { name: 'fixture', version: '1.2.3' })
  }
  rawNames.push('late')
  assert.deepEqual(success.ok ? success.toolNames : undefined, ['alpha', 'beta'])

  for (const stage of ['connect', 'list'] as const) {
    const failure = mcpProbeResultOf({
      ok: false,
      stage,
      message: 'api_key=probe-key-value',
      durationMs: 4,
      closeConfirmed: true,
    })
    assert.equal(failure.ok, false)
    assert.equal(failure.ok ? undefined : failure.stage, stage)
    assert.equal(failure.ok ? undefined : failure.message, 'api_key=[REDACTED]')
    assert.equal(failure.closeConfirmed, true)
  }
  assert.throws(() => mcpProbeResultOf({ ok: true, toolNames: ['a'], truncated: false, durationMs: 1 }), TypeError)
  assert.throws(() => mcpProbeResultOf({
    ok: false, stage: 'other', message: 'x', durationMs: 1, closeConfirmed: true,
  }), TypeError)
  assert.throws(() => mcpProbeResultOf(null), TypeError)
})

/* ------------------------------------------------------------------------- *
 * listMcpServers
 * ------------------------------------------------------------------------- */

function createGenerationStore(initial: object | undefined = { id: 1 }) {
  let current: object | undefined = initial
  const listeners = new Set<() => void>()
  return {
    get current() { return current },
    set(next: object | undefined) {
      current = next
      for (const listener of [...listeners]) listener()
    },
    source: {
      getSnapshot: () => current,
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    listeners,
  }
}

interface ListHarness {
  readonly source: NativeMcpSource
  readonly generation: ReturnType<typeof createGenerationStore>
  readonly lifetime: AbortController
  readonly signals: AbortSignal[]
  setClosed(value: boolean): void
  setManager(manager: NativeMcpManagerNamespace | undefined): void
}

function makeListHarness(
  watch?: (signal: AbortSignal) => NativeMcpWatchHandle,
  options: { readonly closed?: boolean } = {},
): ListHarness {
  const generation = createGenerationStore()
  const lifetime = new AbortController()
  const signals: AbortSignal[] = []
  let closed = options.closed ?? false
  let manager: NativeMcpManagerNamespace | undefined = watch === undefined
    ? undefined
    : {
        watch: signal => {
          signals.push(signal as AbortSignal)
          return watch(signal as AbortSignal)
        },
      }
  const source: NativeMcpSource = {
    get mcpManager() { return manager },
    generation: generation.source,
    lifetime: lifetime.signal,
    isClosed: () => closed,
  }
  return {
    source,
    generation,
    lifetime,
    signals,
    setClosed: value => { closed = value },
    setManager: next => { manager = next },
  }
}

function frameHandle(frame: unknown, counts: { yields: number; disposed: number }): NativeMcpWatchHandle {
  return {
    async *[Symbol.asyncIterator]() {
      counts.yields += 1
      yield frame
      counts.yields += 1
      throw new Error('listMcpServers consumed more than its first watch frame')
    },
    dispose() { counts.disposed += 1 },
  }
}

test('listMcpServers consumes only the first watch frame, detaches it and disposes once', async () => {
  const counts = { yields: 0, disposed: 0 }
  const raw = [
    {
      ...view('alpha'),
      authorization: { id: 'attempt-1', phase: 'waiting-browser', authorizationUrl: 'https://auth.example/secret' },
    },
    view('beta', { state: 'disabled' }, false),
  ]
  const h = makeListHarness(() => frameHandle(raw, counts))
  const result = await listMcpServers(h.source)
  assert.equal(result.kind, 'ok')
  if (result.kind !== 'ok') return
  assert.deepEqual(result.value, [
    { name: 'alpha', configured: true, status: CONNECTED },
    { name: 'beta', configured: false, status: { state: 'disabled' } },
  ])
  assert.equal(JSON.stringify(result.value).includes('authorization'), false)
  assert.equal(JSON.stringify(result.value).includes('auth.example'), false)
  assert.equal(counts.yields, 1)
  assert.equal(counts.disposed, 1)
  assert.equal(h.signals.length, 1)
  assert.equal(h.generation.listeners.size, 0)
  assert.equal(h.signals[0]?.aborted, false)

  const rawStatus = raw[0]!.status as Record<string, unknown>
  rawStatus.state = 'mutated'
  assert.equal(result.value[0]?.status.state, 'connected')
})

test('listMcpServers returns a successful empty roster only from an actual empty frame', async () => {
  const counts = { yields: 0, disposed: 0 }
  const h = makeListHarness(() => frameHandle([], counts))
  const result = await listMcpServers(h.source)
  assert.deepEqual(result, { kind: 'ok', value: [] })
  assert.equal(counts.disposed, 1)
})

test('listMcpServers never turns a stream that ends without a frame into an empty roster', async () => {
  let disposed = 0
  const h = makeListHarness(() => ({
    async *[Symbol.asyncIterator]() {},
    dispose: () => { disposed += 1 },
  }))
  const result = await listMcpServers(h.source)
  assert.equal(result.kind, 'unavailable')
  assert.equal(result.kind === 'unavailable' ? result.code : undefined, 'NATIVE_MCP_LIST_UNAVAILABLE')
  assert.equal(disposed, 1)
})

test('listMcpServers pre-dispatch outcomes never open the watch stream', async () => {
  const preAborted = new AbortController()
  preAborted.abort(new Error('pre-aborted'))

  const closed = makeListHarness(() => { throw new Error('must not be called') })
  closed.setClosed(true)
  assert.deepEqual(await listMcpServers(closed.source, { signal: preAborted.signal }), {
    kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.',
  })
  assert.equal(closed.signals.length, 0)

  const aborted = makeListHarness(() => { throw new Error('must not be called') })
  assert.deepEqual(await listMcpServers(aborted.source, { signal: preAborted.signal }), {
    kind: 'not-dispatched',
    code: 'NATIVE_READ_NOT_DISPATCHED',
    message: 'The read was cancelled before dispatch.',
  })
  assert.equal(aborted.signals.length, 0)

  const disconnected = makeListHarness(() => { throw new Error('must not be called') })
  disconnected.generation.set(undefined)
  assert.deepEqual(await listMcpServers(disconnected.source), {
    kind: 'unavailable',
    code: 'NATIVE_DISCONNECTED',
    message: 'No authenticated Host generation is current.',
  })
  assert.equal(disconnected.signals.length, 0)

  const missingWatch = makeListHarness()
  missingWatch.setManager({})
  const unsupported = await listMcpServers(missingWatch.source)
  assert.equal(unsupported.kind, 'unsupported')
  assert.equal(unsupported.kind === 'unsupported' ? unsupported.code : undefined, 'NATIVE_MCP_LIST_UNSUPPORTED')
})

test('listMcpServers maps gateway method availability failures to unsupported', async () => {
  for (const code of ['gateway/method-unavailable', 'gateway/invocation-unavailable']) {
    let disposed = 0
    const h = makeListHarness(() => ({
      async *[Symbol.asyncIterator]() {
        throw { code, message: `official ${code} Bearer list-secret` }
      },
      dispose: () => { disposed += 1 },
    }))
    const result = await listMcpServers(h.source)
    assert.equal(result.kind, 'unsupported')
    assert.equal(result.kind === 'unsupported' ? result.code : undefined, code)
    assert.equal(result.kind === 'unsupported' ? result.message.includes('list-secret') : true, false)
    assert.equal(disposed, 1)
  }
})

test('listMcpServers refuses a whole frame when any server entry or status is unrecognized', async () => {
  const cases: readonly unknown[] = [
    [null],
    [{ name: 'alpha' }],
    [view('alpha', { state: 'mystery' })],
    [view('alpha', { state: 'connected' })],
    [view('alpha', { state: 'connecting', attempt: -1 })],
    [view('alpha', { state: 'failed', reason: 'load' })],
    [view('alpha', { state: 'failed', reason: 'cleanup', result: { closeConfirmed: true, cleanupError: 1 } })],
    [view('alpha'), view('beta', { state: 'unknown' })],
    { name: 'alpha', configured: true, status: CONNECTED },
  ]
  for (const frame of cases) {
    const counts = { yields: 0, disposed: 0 }
    const h = makeListHarness(() => frameHandle(frame, counts))
    const result = await listMcpServers(h.source)
    assert.equal(result.kind, 'unavailable', JSON.stringify(frame))
    assert.equal(result.kind === 'unavailable' ? result.code : undefined, 'NATIVE_INVALID_RESPONSE')
    assert.equal(counts.disposed, 1)
  }
})

test('a generation change while listMcpServers waits aborts the stream and settles stale', async () => {
  let started!: () => void
  const startedPromise = new Promise<void>(resolve => { started = resolve })
  let disposed = 0
  const h = makeListHarness(signal => ({
    async *[Symbol.asyncIterator]() {
      started()
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      yield []
    },
    dispose: () => { disposed += 1 },
  }))
  const pending = listMcpServers(h.source)
  await startedPromise
  h.generation.set({ id: 2 })
  const result = await pending
  assert.equal(result.kind, 'stale')
  assert.equal(result.kind === 'stale' ? result.code : undefined, 'NATIVE_GENERATION_STALE')
  assert.equal(disposed, 1)
  assert.equal(h.generation.listeners.size, 0)
})

test('a caller abort after dispatch settles unavailable NATIVE_READ_CANCELLED', async () => {
  const controller = new AbortController()
  let started!: () => void
  const startedPromise = new Promise<void>(resolve => { started = resolve })
  let disposed = 0
  const h = makeListHarness(signal => ({
    async *[Symbol.asyncIterator]() {
      started()
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      yield []
    },
    dispose: () => { disposed += 1 },
  }))
  const pending = listMcpServers(h.source, { signal: controller.signal })
  await startedPromise
  controller.abort(new Error('caller cancelled the roster read'))
  const result = await pending
  assert.equal(result.kind, 'unavailable')
  assert.equal(result.kind === 'unavailable' ? result.code : undefined, 'NATIVE_READ_CANCELLED')
  assert.equal(disposed, 1)
})

test('close after a selected frame during async teardown wins over the candidate', async () => {
  let teardownStarted!: () => void
  const startedPromise = new Promise<void>(resolve => { teardownStarted = resolve })
  let releaseTeardown!: () => void
  const teardown = new Promise<void>(resolve => { releaseTeardown = resolve })
  let disposed = 0
  const h = makeListHarness(() => ({
    async *[Symbol.asyncIterator]() {
      try {
        yield [view('alpha')]
      } finally {
        teardownStarted()
        await teardown
      }
    },
    dispose: () => { disposed += 1 },
  }))
  const pending = listMcpServers(h.source)
  await startedPromise
  h.setClosed(true)
  h.lifetime.abort(new Error('native-client: closed'))
  releaseTeardown()
  const result = await pending
  assert.equal(result.kind, 'closed')
  assert.equal(disposed, 1)
  assert.equal(h.generation.listeners.size, 0)
})

test('generation replacement during async teardown wins over an already selected frame', async () => {
  let teardownStarted!: () => void
  const startedPromise = new Promise<void>(resolve => { teardownStarted = resolve })
  let releaseTeardown!: () => void
  const teardown = new Promise<void>(resolve => { releaseTeardown = resolve })
  let disposed = 0
  const h = makeListHarness(() => ({
    async *[Symbol.asyncIterator]() {
      try {
        yield [view('alpha')]
      } finally {
        teardownStarted()
        await teardown
      }
    },
    dispose: () => { disposed += 1 },
  }))
  const pending = listMcpServers(h.source)
  await startedPromise
  h.generation.set({ id: 2 })
  releaseTeardown()
  const result = await pending
  assert.equal(result.kind, 'stale')
  assert.equal(disposed, 1)
  assert.equal(h.generation.listeners.size, 0)
})

test('listMcpServers sanitizes diagnostic secrets across lastError, cleanupError and error messages', async () => {
  const secrets = [
    'Bearer bearer-value',
    'Basic basic-value',
    'api_key=api-key-value',
    'https://alice:userinfo-value@example.test/mcp',
    '{"token":"json-token-value"}',
  ]
  const lastError = secrets.join(' | ')
  const counts = { yields: 0, disposed: 0 }
  const h = makeListHarness(() => frameHandle([
    view('alpha', { state: 'waiting-credentials', lastError }),
    view('beta', { state: 'failed', reason: 'cleanup', result: { closeConfirmed: false, cleanupError: lastError } }),
  ], counts))
  const result = await listMcpServers(h.source)
  assert.equal(result.kind, 'ok')
  if (result.kind !== 'ok') return
  const serialized = JSON.stringify(result.value)
  for (const secret of ['bearer-value', 'basic-value', 'api-key-value', 'userinfo-value', 'json-token-value']) {
    assert.equal(serialized.includes(secret), false, `diagnostic secret leaked: ${secret}`)
  }
  const [alpha, beta] = result.value
  assert.ok(alpha !== undefined && beta !== undefined)
  assert.equal(alpha.status.state === 'waiting-credentials' ? alpha.status.lastError.length <= 300 : false, true)
  assert.equal(beta.status.state === 'failed' && beta.status.reason === 'cleanup' && beta.status.result.cleanupError?.length !== undefined, true)

  const failing = makeListHarness(() => ({
    async *[Symbol.asyncIterator]() {
      throw new Error(`MCP roster failed: ${lastError}`)
    },
    dispose: () => {},
  }))
  const failure = await listMcpServers(failing.source)
  assert.equal(failure.kind, 'unavailable')
  const message = failure.message
  for (const secret of ['bearer-value', 'basic-value', 'api-key-value', 'userinfo-value', 'json-token-value']) {
    assert.equal(message.includes(secret), false, `list failure message leaked: ${secret}`)
  }
  assert.ok(message.length <= 300)
})

/* ------------------------------------------------------------------------- *
 * probeMcpServer
 * ------------------------------------------------------------------------- */

function probeSuccess(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ok: true, toolNames: ['echo'], truncated: false, durationMs: 7, closeConfirmed: true, ...overrides }
}

interface ProbeHarness {
  readonly state: {
    closed: boolean
    generation: object | undefined
    callerAborted: boolean
    hasProbe: boolean
    onAwait?: () => void
    probe: (name: string, signal: AbortSignal) => Promise<RemoteResult<unknown>>
  }
  readonly calls: {
    admitted: number
    released: number
    probes: Array<{ readonly name: string; readonly signal: AbortSignal }>
  }
  readonly deps: NativeMcpProbeDeps
}

function makeProbeHarness(options: {
  readonly closed?: boolean
  readonly hasProbe?: boolean
  readonly generation?: object | undefined
} = {}): ProbeHarness {
  const state: ProbeHarness['state'] = {
    closed: options.closed ?? false,
    generation: 'generation' in options ? options.generation : { id: 1 },
    callerAborted: false,
    hasProbe: options.hasProbe ?? true,
    onAwait: undefined,
    probe: async () => ({ ok: true, value: probeSuccess() }),
  }
  const calls: ProbeHarness['calls'] = { admitted: 0, released: 0, probes: [] }
  const failed = (error: unknown): NativeReadFailure => {
    const code = remoteFailureCode(error)
    const failure = {
      code: code !== undefined && (isRemoteBusinessRefusalCode(code) || code.startsWith('gateway/'))
        ? code
        : 'NATIVE_READ_UNAVAILABLE',
      message: remoteFailureMessage(error),
    }
    return isRemoteBusinessRefusalCode(code) ? { kind: 'rejected', ...failure } : { kind: 'unavailable', ...failure }
  }
  const deps: NativeMcpProbeDeps = {
    admitRootRead: signal => {
      calls.admitted += 1
      if (state.closed) return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
      if (signal?.aborted === true) {
        return { kind: 'not-dispatched', code: 'NATIVE_READ_NOT_DISPATCHED', message: 'The read was cancelled before dispatch.' }
      }
      if (state.generation === undefined) {
        return { kind: 'unavailable', code: 'NATIVE_DISCONNECTED', message: 'No authenticated Host generation is current.' }
      }
      const admission: NativeMcpProbeReadAdmission = {
        generation: state.generation,
        signal: signal ?? new AbortController().signal,
        callerAborted: () => state.callerAborted,
        release: () => { calls.released += 1 },
      }
      return admission
    },
    hasProbe: () => state.hasProbe,
    probe: (name, signal) => {
      calls.probes.push({ name, signal })
      state.onAwait?.()
      return state.probe(name, signal)
    },
    awaitRootRead: async (_admission, call) => {
      try {
        return await call()
      } catch (error) {
        return failed(error)
      }
    },
    rootReadCandidate: <T, U>(outcome: NativeMcpProbeOutcome<T>, map: (value: T) => U): NativeReadResult<U> => {
      if ('kind' in outcome) return outcome
      if (!outcome.ok) return failed(outcome.error)
      try {
        return { kind: 'ok', value: map(outcome.value) }
      } catch {
        return {
          kind: 'unavailable',
          code: 'NATIVE_INVALID_RESPONSE',
          message: 'The official service returned an unusable response.',
        }
      }
    },
    finalizeRootRead: (admission, candidate) => {
      if (state.closed) return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
      if (!Object.is(admission.generation, state.generation)) {
        return { kind: 'stale', code: 'NATIVE_GENERATION_STALE', message: 'The result belongs to a replaced Connection generation.' }
      }
      if (state.callerAborted) {
        return { kind: 'unavailable', code: 'NATIVE_READ_CANCELLED', message: 'The read was cancelled by the caller.' }
      }
      return candidate
    },
  }
  return { state, calls, deps }
}

test('probeMcpServer validates a non-empty name before admission', async () => {
  const h = makeProbeHarness()
  await assert.rejects(probeMcpServer('', undefined, h.deps), invalidInput)
  await assert.rejects(probeMcpServer('   ', undefined, h.deps), invalidInput)
  assert.equal(h.calls.admitted, 0)
  assert.equal(h.calls.probes.length, 0)
})

test('probeMcpServer pre-dispatch outcomes never call the Host probe', async () => {
  const preAborted = new AbortController()
  preAborted.abort(new Error('pre-aborted'))

  const closed = makeProbeHarness({ closed: true, generation: undefined, hasProbe: false })
  assert.deepEqual(await probeMcpServer('alpha', { signal: preAborted.signal }, closed.deps), {
    kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.',
  })

  const aborted = makeProbeHarness({ generation: undefined, hasProbe: false })
  assert.deepEqual(await probeMcpServer('alpha', { signal: preAborted.signal }, aborted.deps), {
    kind: 'not-dispatched',
    code: 'NATIVE_READ_NOT_DISPATCHED',
    message: 'The read was cancelled before dispatch.',
  })

  const disconnected = makeProbeHarness({ generation: undefined })
  assert.deepEqual(await probeMcpServer('alpha', undefined, disconnected.deps), {
    kind: 'unavailable',
    code: 'NATIVE_DISCONNECTED',
    message: 'No authenticated Host generation is current.',
  })

  const missing = makeProbeHarness({ hasProbe: false })
  const unsupported = await probeMcpServer('alpha', undefined, missing.deps)
  assert.equal(unsupported.kind, 'unsupported')
  assert.equal(unsupported.kind === 'unsupported' ? unsupported.code : undefined, 'NATIVE_MCP_PROBE_UNSUPPORTED')
  assert.equal(missing.calls.probes.length, 0)
  assert.equal(missing.calls.released, 1)
  assert.equal(
    closed.calls.released + aborted.calls.released + disconnected.calls.released + missing.calls.released,
    1,
    'only the admitted missing-method probe releases an admission',
  )
})

test('probeMcpServer preserves independent closeConfirmed and cleanupError on a successful probe', async () => {
  const h = makeProbeHarness()
  h.state.probe = async () => ({
    ok: true,
    value: probeSuccess({ closeConfirmed: false, cleanupError: 'Bearer cleanup-secret' }),
  })
  const result = await probeMcpServer('alpha', undefined, h.deps)
  assert.equal(result.kind, 'ok')
  if (result.kind !== 'ok') return
  assert.equal(result.value.ok, true)
  assert.equal(result.value.closeConfirmed, false)
  assert.equal(result.value.cleanupError, 'Bearer [REDACTED]')
  assert.equal(result.value.ok ? result.value.toolNames[0] : undefined, 'echo')
  assert.equal(h.calls.probes.length, 1)
  assert.equal(h.calls.probes[0]?.name, 'alpha')
  assert.equal(h.calls.released, 1)
})

test('probeMcpServer preserves the connect and list failure stages', async () => {
  for (const stage of ['connect', 'list'] as const) {
    const h = makeProbeHarness()
    h.state.probe = async () => ({
      ok: true,
      value: {
        ok: false,
        stage,
        message: 'Bearer probe-message-secret',
        durationMs: 9,
        closeConfirmed: true,
      },
    })
    const result = await probeMcpServer('alpha', undefined, h.deps)
    assert.equal(result.kind, 'ok')
    if (result.kind !== 'ok') return
    assert.equal(result.value.ok, false)
    assert.equal(result.value.ok ? undefined : result.value.stage, stage)
    assert.equal(result.value.ok ? undefined : result.value.message, 'Bearer [REDACTED]')
    assert.equal(result.value.durationMs, 9)
    assert.equal(result.value.closeConfirmed, true)
    assert.equal(h.calls.released, 1)
  }
})

test('probeMcpServer maps gateway availability failures to unsupported and business refusals to rejected', async () => {
  for (const code of ['gateway/method-unavailable', 'gateway/invocation-unavailable']) {
    const h = makeProbeHarness()
    h.state.probe = async () => remoteFailure({ code, message: `refused ${code} Bearer probe-secret` })
    const result = await probeMcpServer('alpha', undefined, h.deps)
    assert.equal(result.kind, 'unsupported')
    assert.equal(result.kind === 'unsupported' ? result.code : undefined, code)
    assert.equal(result.kind === 'unsupported' ? result.message.includes('probe-secret') : true, false)
    assert.equal(h.calls.released, 1)
  }
  const thrown = makeProbeHarness()
  thrown.state.probe = async () => { throw { code: 'gateway/invocation-unavailable', message: 'unavailable' } }
  assert.equal((await probeMcpServer('alpha', undefined, thrown.deps)).kind, 'unsupported')

  const refused = makeProbeHarness()
  refused.state.probe = async () => remoteFailure({ code: 'mcp/unknown-server', message: 'unknown server "alpha"' })
  const refusal = await probeMcpServer('alpha', undefined, refused.deps)
  assert.equal(refusal.kind, 'rejected')
  assert.equal(refusal.kind === 'rejected' ? refusal.code : undefined, 'mcp/unknown-server')

  const transport = makeProbeHarness()
  transport.state.probe = async () => remoteFailure({ code: 'gateway/internal', message: 'broker died' })
  const unavailable = await probeMcpServer('alpha', undefined, transport.deps)
  assert.equal(unavailable.kind, 'unavailable')
  assert.equal(unavailable.kind === 'unavailable' ? unavailable.code : undefined, 'gateway/internal')
})

test('probeMcpServer settles stale after a generation change and cancels after a caller abort', async () => {
  const changed = makeProbeHarness()
  changed.state.onAwait = () => { changed.state.generation = { id: 2 } }
  const stale = await probeMcpServer('alpha', undefined, changed.deps)
  assert.equal(stale.kind, 'stale')
  assert.equal(changed.calls.released, 1)

  const aborted = makeProbeHarness()
  aborted.state.onAwait = () => { aborted.state.callerAborted = true }
  const cancelled = await probeMcpServer('alpha', undefined, aborted.deps)
  assert.equal(cancelled.kind, 'unavailable')
  assert.equal(cancelled.kind === 'unavailable' ? cancelled.code : undefined, 'NATIVE_READ_CANCELLED')
  assert.equal(aborted.calls.released, 1)
})

test('probeMcpServer maps an unusable official result to unavailable NATIVE_INVALID_RESPONSE', async () => {
  const h = makeProbeHarness()
  h.state.probe = async () => ({ ok: true, value: { ok: true, toolNames: ['echo'] } })
  const result = await probeMcpServer('alpha', undefined, h.deps)
  assert.equal(result.kind, 'unavailable')
  assert.equal(result.kind === 'unavailable' ? result.code : undefined, 'NATIVE_INVALID_RESPONSE')
  assert.equal(h.calls.released, 1)
})

test('probeMcpServer sanitizes failure messages and cleanup diagnostics and bounds their length', async () => {
  const longMessage = `Bearer bearer-value api_key=api-key-value https://alice:userinfo-value@example.test ${'x'.repeat(400)}`
  const h = makeProbeHarness()
  h.state.probe = async () => ({
    ok: true,
    value: {
      ok: false,
      stage: 'connect',
      message: longMessage,
      durationMs: 2,
      closeConfirmed: false,
      cleanupError: longMessage,
    },
  })
  const result = await probeMcpServer('alpha', undefined, h.deps)
  assert.equal(result.kind, 'ok')
  if (result.kind !== 'ok') return
  const message = result.value.ok ? '' : result.value.message
  const cleanupError = result.value.cleanupError ?? ''
  for (const [label, text] of [['message', message], ['cleanupError', cleanupError]] as const) {
    for (const secret of ['bearer-value', 'api-key-value', 'userinfo-value']) {
      assert.equal(text.includes(secret), false, `${label} leaked ${secret}`)
    }
    assert.ok(text.length <= 300, `${label} is longer than 300 chars`)
    assert.ok(text.endsWith('...'))
  }

  const failing = makeProbeHarness()
  failing.state.probe = async () => { throw new Error(`probe transport failed: ${longMessage}`) }
  const failure = await probeMcpServer('alpha', undefined, failing.deps)
  assert.equal(failure.kind, 'unavailable')
  const failureMessage = failure.message
  assert.equal(failureMessage.includes('bearer-value'), false)
  assert.ok(failureMessage.length <= 300)
})

function remoteFailureVoid(error: unknown): RemoteResult<void> {
  return { ok: false, error } as unknown as RemoteResult<void>
}

/* ------------------------------------------------------------------------- *
 * restartMcpServer
 * ------------------------------------------------------------------------- */

interface RestartHarness {
  readonly source: NativeMcpSource
  readonly generation: ReturnType<typeof createGenerationStore>
  readonly lifetime: AbortController
  readonly calls: string[]
  setClosed(value: boolean): void
  setManager(manager: NativeMcpManagerNamespace | undefined): void
}

function makeRestartHarness(
  restart?: (name: string) => Promise<RemoteResult<void>>,
  options: { readonly closed?: boolean } = {},
): RestartHarness {
  const generation = createGenerationStore()
  const lifetime = new AbortController()
  const calls: string[] = []
  let closed = options.closed ?? false
  let manager: NativeMcpManagerNamespace | undefined = restart === undefined
    ? undefined
    : { restart: name => { calls.push(name); return restart(name) } }
  const source: NativeMcpSource = {
    get mcpManager() { return manager },
    generation: generation.source,
    lifetime: lifetime.signal,
    isClosed: () => closed,
  }
  return {
    source,
    generation,
    lifetime,
    calls,
    setClosed: value => { closed = value },
    setManager: next => { manager = next },
  }
}

test('restartMcpServer validates a non-empty name before admission', async () => {
  const h = makeRestartHarness(async () => ({ ok: true, value: undefined }))
  await assert.rejects(restartMcpServer('', undefined, h.source), invalidInput)
  await assert.rejects(restartMcpServer('   ', undefined, h.source), invalidInput)
  assert.equal(h.calls.length, 0)
})

test('restartMcpServer pre-dispatch outcomes dispatch nothing', async () => {
  const preAborted = new AbortController()
  preAborted.abort(new Error('pre-aborted'))

  const closed = makeRestartHarness(async () => ({ ok: true, value: undefined }), { closed: true })
  assert.deepEqual(await restartMcpServer('alpha', { signal: preAborted.signal }, closed.source), {
    kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.',
  })
  assert.equal(closed.calls.length, 0)

  const aborted = makeRestartHarness(async () => ({ ok: true, value: undefined }))
  assert.deepEqual(await restartMcpServer('alpha', { signal: preAborted.signal }, aborted.source), {
    kind: 'not-dispatched',
    code: 'NATIVE_MCP_RESTART_NOT_DISPATCHED',
    message: 'The MCP server restart was cancelled before dispatch.',
  })
  assert.equal(aborted.calls.length, 0)

  const disconnected = makeRestartHarness(async () => ({ ok: true, value: undefined }))
  disconnected.generation.set(undefined)
  assert.deepEqual(await restartMcpServer('alpha', undefined, disconnected.source), {
    kind: 'unavailable',
    code: 'NATIVE_DISCONNECTED',
    message: 'No authenticated Host generation is current.',
  })
  assert.equal(disconnected.calls.length, 0)

  const missing = makeRestartHarness()
  missing.setManager({})
  const unsupported = await restartMcpServer('alpha', undefined, missing.source)
  assert.equal(unsupported.kind, 'unsupported')
  assert.equal(unsupported.kind === 'unsupported' ? unsupported.code : undefined, 'NATIVE_MCP_RESTART_UNSUPPORTED')
})

test('restartMcpServer accepts one settled Host intent even across a generation change and never retries', async () => {
  let resolveRestart!: (result: RemoteResult<void>) => void
  const waiting = new Promise<RemoteResult<void>>(resolve => { resolveRestart = resolve })
  const h = makeRestartHarness(() => waiting)
  const pending = restartMcpServer('alpha', undefined, h.source)
  assert.equal(h.calls.length, 1)
  h.generation.set({ id: 2 })
  resolveRestart({ ok: true, value: undefined })
  assert.deepEqual(await pending, { kind: 'accepted', value: undefined })
  assert.equal(h.calls.length, 1)
  assert.deepEqual(h.calls, ['alpha'])
})

test('restartMcpServer keeps proven refusals rejected and every unproven failure unknown without retry', async () => {
  const refused = makeRestartHarness(async () => remoteFailureVoid({
    code: 'mcp/cleanup-incomplete',
    message: 'cleanup for "alpha" is incomplete Bearer restart-secret',
  }))
  const rejection = await restartMcpServer('alpha', undefined, refused.source)
  assert.equal(rejection.kind, 'rejected')
  assert.equal(rejection.kind === 'rejected' ? rejection.code : undefined, 'mcp/cleanup-incomplete')
  assert.equal(rejection.kind === 'rejected' ? rejection.message.includes('restart-secret') : true, false)
  assert.equal(refused.calls.length, 1)

  for (const code of ['gateway/internal', 'gateway/cancelled', 'gateway/result-invalid', 'gateway/new-unknown']) {
    const h = makeRestartHarness(async () => remoteFailureVoid({ code, message: `failed ${code}` }))
    const result = await restartMcpServer('alpha', undefined, h.source)
    assert.equal(result.kind, 'unknown', code)
    assert.equal(result.kind === 'unknown' ? result.code : undefined, code)
    assert.equal(h.calls.length, 1, 'a non-accepted settlement is never retried')
  }
  const codeLess = makeRestartHarness(async () => remoteFailureVoid({ message: 'no code at all' }))
  const codeLessResult = await restartMcpServer('alpha', undefined, codeLess.source)
  assert.equal(codeLessResult.kind, 'unknown')
  assert.equal(codeLessResult.kind === 'unknown' ? codeLessResult.code : undefined, 'NATIVE_MCP_RESTART_UNKNOWN')
  assert.equal(codeLess.calls.length, 1)

  const unavailableMethod = makeRestartHarness(async () => remoteFailureVoid({
    code: 'gateway/method-unavailable', message: 'unavailable Bearer restart-secret',
  }))
  const unsupported = await restartMcpServer('alpha', undefined, unavailableMethod.source)
  assert.equal(unsupported.kind, 'unsupported')
  assert.equal(unsupported.kind === 'unsupported' ? unsupported.message.includes('restart-secret') : true, false)
  assert.equal(unavailableMethod.calls.length, 1)
})

test('restartMcpServer settles unknown when the post-dispatch wait is aborted or cancelled', async () => {
  const abortController = new AbortController()
  const h = makeRestartHarness(() => new Promise<RemoteResult<void>>(() => {}))
  const pending = restartMcpServer('alpha', { signal: abortController.signal }, h.source)
  assert.equal(h.calls.length, 1)
  abortController.abort(new Error('caller aborted after dispatch'))
  const result = await pending
  assert.equal(result.kind, 'unknown')
  assert.equal(result.kind === 'unknown' ? result.code : undefined, 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH')
  assert.equal(h.calls.length, 1)

  const cancelled = makeRestartHarness(async () => remoteFailureVoid({
    code: 'gateway/cancelled', message: 'the transport was cancelled',
  }))
  const outcome = await restartMcpServer('alpha', undefined, cancelled.source)
  assert.equal(outcome.kind, 'unknown')
  assert.equal(outcome.kind === 'unknown' ? outcome.code : undefined, 'gateway/cancelled')
  assert.equal(cancelled.calls.length, 1)

  const closed = makeRestartHarness(() => new Promise<RemoteResult<void>>(() => {}))
  const pendingClosed = restartMcpServer('alpha', undefined, closed.source)
  closed.setClosed(true)
  closed.lifetime.abort(new Error('native-client: closed'))
  const closedOutcome = await pendingClosed
  assert.equal(closedOutcome.kind, 'unknown')
  assert.equal(closedOutcome.kind === 'unknown' ? closedOutcome.code : undefined, 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH')
  assert.equal(closed.calls.length, 1)
})

test('restartMcpServer maps a transport throw to unknown with a sanitized message and exactly one call', async () => {
  const h = makeRestartHarness(async () => {
    throw Object.assign(new Error('restart transport failed Bearer throw-secret'), { code: 'gateway/internal' })
  })
  const result = await restartMcpServer('alpha', undefined, h.source)
  assert.equal(result.kind, 'unknown')
  assert.equal(result.kind === 'unknown' ? result.code : undefined, 'gateway/internal')
  assert.equal(result.kind === 'unknown' ? result.message.includes('throw-secret') : true, false)
  assert.equal(h.calls.length, 1)

  const plain = makeRestartHarness(async () => { throw new Error('plain transport failure') })
  const outcome = await restartMcpServer('alpha', undefined, plain.source)
  assert.equal(outcome.kind, 'unknown')
  assert.equal(outcome.kind === 'unknown' ? outcome.code : undefined, 'NATIVE_MCP_RESTART_UNKNOWN')
  assert.equal(plain.calls.length, 1)
})
