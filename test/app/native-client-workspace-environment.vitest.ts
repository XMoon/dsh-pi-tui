import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { posix, win32 } from 'node:path'
import { test } from 'vitest'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  NativeReadFailure,
  NativeReadResult,
  NativeWorkspaceEnvironmentResource,
} from '../../src/app/remote-process/native-client.ts'
import {
  checkNativeWorkspaceEnvironmentResources,
  updateNativeWorkspaceEnvironment,
  workspaceCreateResultOf,
  type NativeWorkspaceCheckReadAdmission,
  type NativeWorkspaceEnvironmentCheckDeps,
  type NativeWorkspaceEnvironmentCheckOutcome,
  type NativeWorkspaceEnvironmentUpdateSource,
} from '../../src/app/remote-process/native-client-workspace.ts'
import {
  remoteFailureCode,
  remoteFailureMessage,
} from '../../src/runtime/remote/write-failure.ts'
import { isRemoteBusinessRefusalCode } from '../../src/runtime/write-outcome.ts'

const RESOURCES: readonly NativeWorkspaceEnvironmentResource[] = [
  { kind: 'dir', path: '/host/a' },
  { kind: 'dir', path: '/host/extra' },
]

function invalidInputError(): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.equal((error as { readonly code?: unknown }).code, 'NATIVE_CLIENT_INVALID_INPUT')
    return true
  }
}

function updateSource(
  overrides: Partial<NativeWorkspaceEnvironmentUpdateSource> = {},
): NativeWorkspaceEnvironmentUpdateSource {
  return {
    closed: false,
    lifetime: { signal: new AbortController().signal },
    generation: { getSnapshot: () => ({ id: 1 }) },
    isValidWorkspacePath: path => posix.isAbsolute(path),
    updateEnvironment: async () => ({
      ok: true,
      value: {
        environment: {
          environmentId: 'env-a',
          resources: [{ kind: 'dir', path: '/host/a' }],
        },
      },
    }),
    ...overrides,
  }
}

interface CheckHarness {
  readonly deps: NativeWorkspaceEnvironmentCheckDeps
  readonly requests: Array<{ readonly resources: readonly NativeWorkspaceEnvironmentResource[] }>
  readonly releases: () => number
  readonly lastAdmission: () => NativeWorkspaceCheckReadAdmission | undefined
  readonly replaceGeneration: (next: object | undefined) => void
  readonly close: () => void
}

function checkHarness(options: {
  readonly checkResources?: (
    request: { readonly resources: readonly NativeWorkspaceEnvironmentResource[] },
  ) => Promise<RemoteResult<unknown>>
  readonly hasCheckResources?: boolean
  readonly initialGeneration?: object | undefined
  readonly closed?: boolean
} = {}): CheckHarness {
  let generation = 'initialGeneration' in options ? options.initialGeneration : { id: 1 }
  let closed = options.closed === true
  const lifetime = new AbortController()
  const activeAdmissions = new Map<NativeWorkspaceCheckReadAdmission, AbortController>()
  const requests: Array<{ readonly resources: readonly NativeWorkspaceEnvironmentResource[] }> = []
  let releaseCount = 0
  let lastAdmission: NativeWorkspaceCheckReadAdmission | undefined

  const closedFailure = (): NativeReadFailure => ({
    kind: 'closed',
    code: 'NATIVE_CLIENT_CLOSED',
    message: 'The Native Client is closed.',
  })

  const failureOf = (error: unknown, officialMessage: boolean): NativeReadFailure => {
    const code = remoteFailureCode(error)
    const business = isRemoteBusinessRefusalCode(code)
    const failure = {
      code: code !== undefined && (business || code.startsWith('gateway/')) ? code : 'NATIVE_READ_UNAVAILABLE',
      message: officialMessage ? remoteFailureMessage(error) : 'The authoritative read is unavailable.',
    }
    return business ? { kind: 'rejected', ...failure } : { kind: 'unavailable', ...failure }
  }

  const deps: NativeWorkspaceEnvironmentCheckDeps = {
    admitRootRead(signal) {
      if (closed) return closedFailure()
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
      const admission: NativeWorkspaceCheckReadAdmission = {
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
    async awaitRootRead<T>(
      _admission: NativeWorkspaceCheckReadAdmission,
      call: () => Promise<RemoteResult<T>>,
    ): Promise<NativeWorkspaceEnvironmentCheckOutcome<T>> {
      try {
        return await call()
      } catch (error) {
        return failureOf(error, false)
      }
    },
    rootReadCandidate<T, U>(
      outcome: NativeWorkspaceEnvironmentCheckOutcome<T>,
      map: (value: T) => U,
    ): NativeReadResult<U> {
      if ('kind' in outcome) return outcome
      if (!outcome.ok) return failureOf(outcome.error, true)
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
    finalizeRootRead<T>(
      admission: NativeWorkspaceCheckReadAdmission,
      candidate: NativeReadResult<T>,
    ): NativeReadResult<T> {
      if (closed) return closedFailure()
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
      return candidate
    },
    hasCheckResources: () => options.hasCheckResources ?? true,
    checkResources(request) {
      requests.push(request)
      return options.checkResources === undefined
        ? Promise.resolve({ ok: true, value: { unavailable: [] } })
        : options.checkResources(request)
    },
  }

  return {
    deps,
    requests,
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

test('workspaceCreateResultOf maps the optional default environment id and omits it when absent', () => {
  const withEnvironment = workspaceCreateResultOf({
    created: true,
    workspace: {
      workspaceId: 'workspace-a',
      path: '/host/a',
      title: 'A',
      defaultEnvironmentId: 'env-a',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  })
  assert.deepEqual(withEnvironment, {
    workspace: {
      workspaceId: 'workspace-a',
      path: '/host/a',
      title: 'A',
      environmentId: 'env-a',
    },
    created: true,
  })
  const withoutEnvironment = workspaceCreateResultOf({
    created: false,
    workspace: {
      workspaceId: 'workspace-b',
      path: '/host/b',
      title: 'B',
    },
  })
  assert.deepEqual(withoutEnvironment, {
    workspace: {
      workspaceId: 'workspace-b',
      path: '/host/b',
      title: 'B',
    },
    created: false,
  })
  assert.equal(Object.hasOwn(withoutEnvironment.workspace, 'environmentId'), false)
})

test('workspaceCreateResultOf rejects malformed default environment ids and workspace rows', () => {
  for (const malformed of ['', 1, {}, null, []]) {
    assert.throws(() => workspaceCreateResultOf({
      created: true,
      workspace: {
        workspaceId: 'workspace-a',
        path: '/host/a',
        title: 'A',
        defaultEnvironmentId: malformed,
      },
    }), TypeError)
  }
  for (const malformed of [
    null,
    [],
    { created: true, workspace: null },
    { created: true, workspace: { workspaceId: '', path: '/host/a', title: 'A' } },
    { created: true, workspace: { workspaceId: 'workspace-a', path: '', title: 'A' } },
    { created: 'yes', workspace: { workspaceId: 'workspace-a', path: '/host/a', title: 'A' } },
  ]) {
    assert.throws(() => workspaceCreateResultOf(malformed), TypeError)
  }
})

test('updateNativeWorkspaceEnvironment commits a detached environment and survives generation rotation', async () => {
  let current: object | undefined = { id: 1 }
  let received: { readonly environmentId: string; readonly resources: readonly NativeWorkspaceEnvironmentResource[] } | undefined
  let release!: (result: RemoteResult<{ readonly environment: unknown }>) => void
  const controller = new AbortController()
  const source: NativeWorkspaceEnvironmentUpdateSource = {
    closed: false,
    lifetime: { signal: controller.signal },
    generation: { getSnapshot: () => current },
    isValidWorkspacePath: path => posix.isAbsolute(path),
    updateEnvironment: async (request) => {
      received = request
      return await new Promise(resolve => { release = resolve })
    },
  }
  const input: { kind: 'dir'; path: string }[] = [{ kind: 'dir', path: '/host/a' }]
  const pending = updateNativeWorkspaceEnvironment('env-a', input, source)
  input[0]!.path = '/mutated'
  input.push({ kind: 'dir', path: '/host/late' })
  current = { id: 2 }
  const wire = {
    environment: {
      environmentId: 'env-a',
      resources: [{ kind: 'dir', path: '/canonical/a' }],
    },
  }
  release({ ok: true, value: wire })
  const result = await pending
  assert.deepEqual(received, {
    environmentId: 'env-a',
    resources: [{ kind: 'dir', path: '/host/a' }],
  })
  assert.deepEqual(result, {
    kind: 'committed',
    value: {
      environmentId: 'env-a',
      resources: [{ kind: 'dir', path: '/canonical/a' }],
    },
  })
  wire.environment.resources[0]!.path = '/late-wire'
  wire.environment.environmentId = 'env-late'
  assert.deepEqual(result.kind === 'committed' ? result.value : undefined, {
    environmentId: 'env-a',
    resources: [{ kind: 'dir', path: '/canonical/a' }],
  })
  assert.ok(received !== undefined, 'the RPC receives the original synchronous snapshot')
})

test('updateNativeWorkspaceEnvironment enforces Local and Remote Host path rules before dispatch', async () => {
  const remoteWin32 = (path: string): boolean => {
    const root = win32.parse(path).root
    return win32.isAbsolute(path) && root !== '\\' && root !== '/'
  }
  let calls = 0
  const recording = (isValidWorkspacePath: (path: string) => boolean): NativeWorkspaceEnvironmentUpdateSource =>
    updateSource({
      isValidWorkspacePath,
      updateEnvironment: async (request) => {
        calls += 1
        return {
          ok: true,
          value: {
            environment: {
              environmentId: request.environmentId,
              resources: request.resources,
            },
          },
        }
      },
    })
  const local = recording(path => posix.isAbsolute(path))
  assert.equal((await updateNativeWorkspaceEnvironment('env-a', [
    { kind: 'dir', path: '/host/a' },
  ], local)).kind, 'committed')
  assert.equal((await updateNativeWorkspaceEnvironment('env-a', [
    { kind: 'dir', path: 'C:\\work\\a' },
  ], recording(remoteWin32))).kind, 'committed')
  assert.equal((await updateNativeWorkspaceEnvironment('env-a', [
    { kind: 'dir', path: '\\\\server\\share\\a' },
  ], recording(remoteWin32))).kind, 'committed')
  assert.equal(calls, 3)

  const beforeInvalid = calls
  const winSource = recording(remoteWin32)
  const localSource = recording(path => posix.isAbsolute(path))
  for (const bad of ['foo', '', '   ', '/host/a\0b']) {
    await assert.rejects(
      updateNativeWorkspaceEnvironment('env-a', [{ kind: 'dir', path: bad }], localSource),
      invalidInputError(),
    )
  }
  for (const bad of ['\\work', 'foo', '', 'C:\\work\0a']) {
    await assert.rejects(
      updateNativeWorkspaceEnvironment('env-a', [{ kind: 'dir', path: bad }], winSource),
      invalidInputError(),
    )
  }
  await assert.rejects(updateNativeWorkspaceEnvironment('env-a', [], localSource), invalidInputError())
  await assert.rejects(
    updateNativeWorkspaceEnvironment('env-a', [{ kind: 'file', path: '/host/a' } as never], localSource),
    invalidInputError(),
  )
  await assert.rejects(
    updateNativeWorkspaceEnvironment('   ', RESOURCES, localSource),
    invalidInputError(),
  )
  await assert.rejects(
    updateNativeWorkspaceEnvironment(1 as never, RESOURCES, localSource),
    invalidInputError(),
  )
  assert.equal(calls, beforeInvalid, 'invalid input dispatches zero RPC')
})

test('updateNativeWorkspaceEnvironment applies closed, disconnected, missing-method and gateway fences', async () => {
  let calls = 0
  const closing = updateSource({
    closed: true,
    updateEnvironment: async () => {
      calls += 1
      return { ok: true, value: { environment: null } }
    },
  })
  assert.deepEqual(await updateNativeWorkspaceEnvironment('env-a', RESOURCES, closing), {
    kind: 'closed',
    code: 'NATIVE_CLIENT_CLOSED',
    message: 'The Native Client is closed.',
  })
  const disconnected = updateSource({
    generation: { getSnapshot: () => undefined },
    updateEnvironment: async () => {
      calls += 1
      return { ok: true, value: { environment: null } }
    },
  })
  assert.deepEqual(await updateNativeWorkspaceEnvironment('env-a', RESOURCES, disconnected), {
    kind: 'unavailable',
    code: 'NATIVE_DISCONNECTED',
    message: 'No authenticated Host generation is current.',
  })
  assert.deepEqual(await updateNativeWorkspaceEnvironment('env-a', RESOURCES, updateSource({
    updateEnvironment: undefined,
  })), {
    kind: 'unsupported',
    code: 'NATIVE_WORKSPACE_ENVIRONMENT_UNSUPPORTED',
    message: 'The Host workspace namespace does not expose updateEnvironment.',
  })
  assert.equal(calls, 0, 'pre-dispatch fences dispatch zero RPC')
  for (const code of ['gateway/method-unavailable', 'gateway/invocation-unavailable']) {
    const result = await updateNativeWorkspaceEnvironment('env-a', RESOURCES, updateSource({
      updateEnvironment: async () => ({ ok: false, error: { code, message: `missing ${code}` } } as never),
    }))
    assert.deepEqual(result, { kind: 'unsupported', code, message: `missing ${code}` })
  }
})

test('updateNativeWorkspaceEnvironment rejects definite pre-effect refusals', async () => {
  for (const code of [
    'workspace/environment-not-found',
    'workspace/environment-resources-invalid',
    'workspace/invalid-path',
    'remote-access/denied',
    'gateway/bad-request',
    'gateway/arguments-invalid',
    'gateway/context-failed',
  ]) {
    const result = await updateNativeWorkspaceEnvironment('env-a', RESOURCES, updateSource({
      updateEnvironment: async () => ({ ok: false, error: { code, message: `refused ${code}` } } as never),
    }))
    assert.deepEqual(result, { kind: 'rejected', code, message: `refused ${code}` })
  }
})

test('updateNativeWorkspaceEnvironment keeps post-dispatch failures and malformed ACKs unknown', async () => {
  for (const [code, expectedCode] of [
    ['gateway/cancelled', 'gateway/cancelled'],
    ['gateway/internal', 'gateway/internal'],
    ['gateway/timeout', 'gateway/timeout'],
    ['gateway/result-invalid', 'gateway/result-invalid'],
    ['workspace/unknown-domain', 'workspace/unknown-domain'],
    [undefined, 'NATIVE_WORKSPACE_ENVIRONMENT_UNKNOWN'],
  ] as const) {
    const result = await updateNativeWorkspaceEnvironment('env-a', RESOURCES, updateSource({
      updateEnvironment: async () => ({
        ok: false,
        error: {
          ...(code === undefined ? {} : { code }),
          message: 'not proven refused',
        },
      } as never),
    }))
    assert.equal(result.kind, 'unknown')
    assert.equal(result.kind === 'unknown' ? result.code : undefined, expectedCode)
  }
  const thrown = await updateNativeWorkspaceEnvironment('env-a', RESOURCES, updateSource({
    updateEnvironment: async () => { throw new Error('carrier lost') },
  }))
  assert.deepEqual(thrown, {
    kind: 'unknown',
    code: 'NATIVE_WORKSPACE_ENVIRONMENT_UNKNOWN',
    message: 'The Workspace environment update outcome could not be determined.',
  })
  const thrownGateway = await updateNativeWorkspaceEnvironment('env-a', RESOURCES, updateSource({
    updateEnvironment: async () => {
      throw Object.assign(new Error('transport failed'), { code: 'gateway/internal' })
    },
  }))
  assert.equal(thrownGateway.kind, 'unknown')
  assert.equal(thrownGateway.kind === 'unknown' ? thrownGateway.code : undefined, 'gateway/internal')
  for (const value of [
    { environment: { environmentId: 'env-a', resources: [] } },
    { environment: { environmentId: 'env-a', resources: [{ kind: 'file', path: '/host/a' }] } },
    { environment: null },
    null,
    {},
  ]) {
    const result = await updateNativeWorkspaceEnvironment('env-a', RESOURCES, updateSource({
      updateEnvironment: async () => ({ ok: true, value }) as never,
    }))
    assert.deepEqual(result, {
      kind: 'unknown',
      code: 'NATIVE_INVALID_RESPONSE',
      message: 'The official Workspace environment update returned an unusable response.',
    })
  }
  const controller = new AbortController()
  let release!: (result: RemoteResult<{ readonly environment: unknown }>) => void
  const pending = updateNativeWorkspaceEnvironment('env-a', RESOURCES, updateSource({
    lifetime: { signal: controller.signal },
    updateEnvironment: async () => await new Promise(resolve => { release = resolve }),
  }))
  controller.abort(new Error('post-dispatch abort'))
  const aborted = await pending
  assert.deepEqual(aborted, {
    kind: 'unknown',
    code: 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH',
    message: 'The official call was cancelled after it entered the dispatch path.',
  })
  release({ ok: true, value: { environment: { environmentId: 'env-a', resources: RESOURCES } } })
  await new Promise<void>(resolve => { setImmediate(resolve) })
})

test('checkNativeWorkspaceEnvironmentResources dispatches empty and relative candidates and detaches results', async () => {
  let release!: (result: RemoteResult<unknown>) => void
  let calls = 0
  const argumentCounts: number[] = []
  let received: { readonly resources: readonly NativeWorkspaceEnvironmentResource[] } | undefined
  const harness = checkHarness({
    checkResources: async function (request) {
      calls += 1
      argumentCounts.push(arguments.length)
      received = request
      return await new Promise(resolve => { release = resolve })
    },
  })
  assert.equal(harness.deps.checkResources.length, 1)
  const input: { kind: 'dir'; path: string }[] = [{ kind: 'dir', path: '/host/a' }]
  const pending = checkNativeWorkspaceEnvironmentResources(input, undefined, harness.deps)
  input[0]!.path = '/mutated'
  input.push({ kind: 'dir', path: '/host/late' })
  const wire = [
    { kind: 'dir', path: '/host/missing-b' },
    { kind: 'dir', path: '/host/missing-a' },
  ]
  release({ ok: true, value: { unavailable: wire } })
  const result = await pending
  assert.deepEqual(received, { resources: [{ kind: 'dir', path: '/host/a' }] })
  assert.deepEqual(result, {
    kind: 'ok',
    value: {
      unavailable: [
        { kind: 'dir', path: '/host/missing-b' },
        { kind: 'dir', path: '/host/missing-a' },
      ],
    },
  })
  wire[0]!.path = '/late-wire'
  wire.reverse()
  assert.deepEqual(result.kind === 'ok' ? result.value : undefined, {
    unavailable: [
      { kind: 'dir', path: '/host/missing-b' },
      { kind: 'dir', path: '/host/missing-a' },
    ],
  })
  assert.equal(calls, 1)
  assert.deepEqual(argumentCounts, [1], 'the generated checkResources receives only its request object')
  assert.equal(harness.releases(), 1)

  const simple = checkHarness({
    checkResources: async request => ({
      ok: true,
      value: { unavailable: request.resources },
    }),
  })
  assert.deepEqual(await checkNativeWorkspaceEnvironmentResources([], undefined, simple.deps), {
    kind: 'ok',
    value: { unavailable: [] },
  })
  assert.deepEqual(await checkNativeWorkspaceEnvironmentResources([
    { kind: 'dir', path: '.' },
  ], undefined, simple.deps), {
    kind: 'ok',
    value: { unavailable: [{ kind: 'dir', path: '.' }] },
  })
  assert.deepEqual(simple.requests, [
    { resources: [] },
    { resources: [{ kind: 'dir', path: '.' }] },
  ])
  assert.equal(simple.releases(), 2)
})

test('checkNativeWorkspaceEnvironmentResources validates candidate resources before admission', async () => {
  const harness = checkHarness()
  for (const resources of [
    null,
    'not-an-array',
    {},
    [null],
    [{ kind: 'file', path: '/host/a' }],
    [{ kind: 'dir', path: '' }],
    [{ kind: 'dir', path: '   ' }],
    [{ kind: 'dir', path: '/host/a\0b' }],
  ]) {
    await assert.rejects(
      checkNativeWorkspaceEnvironmentResources(resources as never, undefined, harness.deps),
      invalidInputError(),
    )
  }
  assert.equal(harness.requests.length, 0, 'invalid candidate lists dispatch zero RPC')
  assert.equal(harness.releases(), 0, 'validation fails before admission')
})

test('checkNativeWorkspaceEnvironmentResources fences closed, disconnected, pre-aborted and missing methods without RPC', async () => {
  const closed = checkHarness({ closed: true })
  assert.deepEqual(await checkNativeWorkspaceEnvironmentResources(RESOURCES, undefined, closed.deps), {
    kind: 'closed',
    code: 'NATIVE_CLIENT_CLOSED',
    message: 'The Native Client is closed.',
  })
  const disconnected = checkHarness({ initialGeneration: undefined })
  assert.deepEqual(await checkNativeWorkspaceEnvironmentResources(RESOURCES, undefined, disconnected.deps), {
    kind: 'unavailable',
    code: 'NATIVE_DISCONNECTED',
    message: 'No authenticated Host generation is current.',
  })
  const preAborted = new AbortController()
  preAborted.abort()
  const aborted = checkHarness()
  assert.deepEqual(await checkNativeWorkspaceEnvironmentResources(RESOURCES, {
    signal: preAborted.signal,
  }, aborted.deps), {
    kind: 'not-dispatched',
    code: 'NATIVE_READ_NOT_DISPATCHED',
    message: 'The read was cancelled before dispatch.',
  })
  const missing = checkHarness({ hasCheckResources: false })
  assert.deepEqual(await checkNativeWorkspaceEnvironmentResources(RESOURCES, undefined, missing.deps), {
    kind: 'unsupported',
    code: 'NATIVE_WORKSPACE_ENVIRONMENT_CHECK_UNSUPPORTED',
    message: 'The Host workspace namespace does not expose checkResources.',
  })
  for (const harness of [closed, disconnected, aborted, missing]) {
    assert.equal(harness.requests.length, 0, 'pre-dispatch fences and missing methods dispatch zero RPC')
    if (harness === missing) assert.equal(harness.releases(), 1)
  }
})

test('checkNativeWorkspaceEnvironmentResources cancels in flight and cleans up one-shot listeners', async () => {
  let reject!: (error: unknown) => void
  const harness = checkHarness({
    checkResources: async () => await new Promise((_resolve, rejectOperation) => { reject = rejectOperation }),
  })
  const controller = new AbortController()
  const pending = checkNativeWorkspaceEnvironmentResources(RESOURCES, { signal: controller.signal }, harness.deps)
  assert.equal(harness.requests.length, 1)
  const admission = harness.lastAdmission()
  assert.ok(admission !== undefined)
  assert.equal(getEventListeners(admission.signal, 'abort').length, 1)
  controller.abort()
  assert.deepEqual(await pending, {
    kind: 'unavailable',
    code: 'NATIVE_READ_CANCELLED',
    message: 'The read was cancelled by the caller.',
  })
  assert.equal(getEventListeners(admission.signal, 'abort').length, 0)
  assert.equal(harness.releases(), 1)
  reject(new Error('late rejection'))
  await new Promise<void>(resolve => { setImmediate(resolve) })
})

test('checkNativeWorkspaceEnvironmentResources settles stale and gives close precedence over stale and cancellation', async () => {
  let reject!: (error: unknown) => void
  const staleHarness = checkHarness({
    checkResources: async () => await new Promise((_resolve, rejectOperation) => { reject = rejectOperation }),
  })
  const staleController = new AbortController()
  const stalePending = checkNativeWorkspaceEnvironmentResources(RESOURCES, {
    signal: staleController.signal,
  }, staleHarness.deps)
  staleController.abort()
  staleHarness.replaceGeneration({ id: 2 })
  assert.deepEqual(await stalePending, {
    kind: 'stale',
    code: 'NATIVE_GENERATION_STALE',
    message: 'The result belongs to a replaced Connection generation.',
  })
  assert.equal(staleHarness.releases(), 1)
  reject(new Error('late stale rejection'))
  await new Promise<void>(resolve => { setImmediate(resolve) })

  let rejectClosed!: (error: unknown) => void
  const closedHarness = checkHarness({
    checkResources: async () => await new Promise((_resolve, rejectOperation) => { rejectClosed = rejectOperation }),
  })
  const closeController = new AbortController()
  const closedPending = checkNativeWorkspaceEnvironmentResources(RESOURCES, {
    signal: closeController.signal,
  }, closedHarness.deps)
  closedHarness.replaceGeneration({ id: 2 })
  closeController.abort()
  closedHarness.close()
  assert.deepEqual(await closedPending, {
    kind: 'closed',
    code: 'NATIVE_CLIENT_CLOSED',
    message: 'The Native Client is closed.',
  })
  assert.equal(closedHarness.releases(), 1)
  rejectClosed(new Error('late closed rejection'))
  await new Promise<void>(resolve => { setImmediate(resolve) })
})

test('checkNativeWorkspaceEnvironmentResources maps gateway unavailability, access denial and malformed responses', async () => {
  for (const code of ['gateway/method-unavailable', 'gateway/invocation-unavailable']) {
    const harness = checkHarness({
      checkResources: async () => ({ ok: false, error: { code, message: `missing ${code}` } } as never),
    })
    assert.deepEqual(await checkNativeWorkspaceEnvironmentResources(RESOURCES, undefined, harness.deps), {
      kind: 'unsupported',
      code,
      message: `missing ${code}`,
    })
  }
  const denied = checkHarness({
    checkResources: async () => ({
      ok: false,
      error: { code: 'remote-access/denied', message: 'denied' },
    } as never),
  })
  assert.deepEqual(await checkNativeWorkspaceEnvironmentResources(RESOURCES, undefined, denied.deps), {
    kind: 'rejected',
    code: 'remote-access/denied',
    message: 'denied',
  })
  for (const value of [
    null,
    [],
    {},
    { unavailable: 'not-an-array' },
    { unavailable: [{ kind: 'file', path: '/host/a' }] },
    { unavailable: [{ kind: 'dir', path: '' }] },
  ]) {
    const malformed = checkHarness({
      checkResources: async () => ({ ok: true, value }),
    })
    assert.deepEqual(await checkNativeWorkspaceEnvironmentResources(RESOURCES, undefined, malformed.deps), {
      kind: 'unavailable',
      code: 'NATIVE_INVALID_RESPONSE',
      message: 'The official service returned an unusable response.',
    })
  }
})
