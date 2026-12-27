/**
 * L3 adapter contract tests for the Remote session-archive port
 * (`runtime/remote/session-archive-remote.ts`, M3-3B): the official
 * `GET /api/session.export` mapping through the composition-owned fetch —
 * the upstream filename, the live (never buffered) byte stream, the
 * absent-session vs unavailable-services distinction, real-failure
 * propagation and caller-abort propagation.
 * @module @xmoon76/dsh-pi-tui/remote-session-archive.test
 */

import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'vitest'
import { RemoteSessionArchive } from '../../../src/runtime/remote/session-archive-remote.ts'
import {
  RemoteSessionArchiveMutation,
  type RemoteWorkspaceArchiveNamespaceLike,
} from '../../../src/runtime/remote/session-archive-mutation-remote.ts'
import type {
  RemoteConnectionGeneration,
  RemoteConnectionGenerationSource,
  RemoteReadResult,
} from '../../../src/runtime/remote/session-reader-remote.ts'
import type { WorkspaceEnvironmentResource } from '../../../src/runtime/session-workspace-facts-port.ts'

interface Recorded {
  readonly url: string
  readonly init: RequestInit | undefined
}

function archive(response: (url: string, init: RequestInit | undefined) => Response | Promise<Response>): {
  readonly port: RemoteSessionArchive
  readonly calls: Recorded[]
} {
  const calls: Recorded[] = []
  const port = new RemoteSessionArchive({
    fetch: async (input, init) => {
      const url = String(input)
      calls.push({ url, init })
      return response(url, init)
    },
  })
  return { port, calls }
}

function bytesResponse(chunks: Uint8Array[], headers: Record<string, string> = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="dsh-session-s1.zip"', ...headers },
  })
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  const reader = stream.getReader()
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    chunks.push(next.value)
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

test('open maps a ready export to the upstream filename and the live stream', async () => {
  const response = bytesResponse([new Uint8Array([1, 2]), new Uint8Array([3])])
  const { port, calls } = archive(() => response)
  const result = await port.open('s1')
  assert.equal(result.kind, 'ready')
  assert.ok(result.kind === 'ready')
  assert.equal(result.artifact.filename, 'dsh-session-s1.zip')
  assert.equal(result.artifact.stream, response.body, 'the adapter returns the live HTTP stream without buffering')
  assert.deepEqual([...await readAll(result.artifact.stream)], [1, 2, 3])
  assert.equal(calls.length, 1, 'one GET is the single round trip')
  assert.match(calls[0]!.url, /^\/api\/session\.export\?sessionId=s1&includeDescendants=true$/u)
  assert.equal(calls[0]!.init?.method, 'GET')
})

test('open reports none for a missing root Session and unavailable for missing Host services', async () => {
  const missing = archive(() => new Response('session not found', { status: 404 }))
  assert.deepEqual(await missing.port.open('ghost'), { kind: 'none' })

  const unavailable = archive(() => new Response(
    'session log export is unavailable: missing session-query, session-persistence, or attachments service',
    { status: 500 },
  ))
  assert.deepEqual(await unavailable.port.open('s1'), { kind: 'unavailable' })
})

test('open rejects a real failure instead of collapsing it to none', async () => {
  const failed = archive(() => new Response('boom', { status: 503 }))
  await assert.rejects(() => failed.port.open('s1'), /HTTP 503/u)

  const transport = archive(() => { throw new Error('socket closed') })
  await assert.rejects(() => transport.port.open('s1'), /socket closed/u)

  const noFilename = archive(() => new Response(new Uint8Array([1]), { status: 200 }))
  await assert.rejects(() => noFilename.port.open('s1'), /no filename or no body/u)
})

test('open propagates caller abort before dispatch and through the stream', async () => {
  const preAborted = new AbortController()
  preAborted.abort(new Error('user cancelled the export'))
  const { port, calls } = archive(() => bytesResponse([new Uint8Array([1])]))
  await assert.rejects(() => port.open('s1', preAborted.signal), /user cancelled the export/u)
  assert.equal(calls.length, 0, 'an aborted open never dispatches')

  // A stream tied to the fetch signal must error on abort rather than
  // yielding a truncated-but-successful artifact.
  const abortMid = new AbortController()
  const streaming = archive((_url, init) => {
    const signal = init?.signal ?? undefined
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]))
        signal?.addEventListener('abort', () => { controller.error(new Error('export aborted')) }, { once: true })
      },
    })
    return new Response(stream, {
      status: 200,
      headers: { 'content-disposition': 'attachment; filename="dsh-session-s1.zip"' },
    })
  })
  const opened = await streaming.port.open('s1', abortMid.signal)
  assert.ok(opened.kind === 'ready')
  const reader = opened.artifact.stream.getReader()
  assert.deepEqual([...(await reader.read()).value ?? []], [1])
  abortMid.abort(new Error('export aborted'))
  await assert.rejects(() => reader.read(), /export aborted/u)
})

const ENV_A = 'env-a'
const ENV_RESOURCES: readonly WorkspaceEnvironmentResource[] = [
  { kind: 'dir', path: '/host/a' },
  { kind: 'dir', path: '/host/extra' },
]

function workspaceMutation(overrides: Partial<RemoteWorkspaceArchiveNamespaceLike> = {}): {
  readonly namespace: RemoteWorkspaceArchiveNamespaceLike
} {
  return {
    namespace: {
      archiveSession: async () => ({ ok: false, error: { code: 'workspace/unavailable', message: 'not scripted' } }),
      unarchiveSession: async () => ({ ok: false, error: { code: 'workspace/unavailable', message: 'not scripted' } }),
      pinSession: async () => ({ ok: false, error: { code: 'workspace/unavailable', message: 'not scripted' } }),
      unpinSession: async () => ({ ok: false, error: { code: 'workspace/unavailable', message: 'not scripted' } }),
      rename: async () => ({ ok: false, error: { code: 'workspace/unavailable', message: 'not scripted' } }),
      delete: async () => ({ ok: false, error: { code: 'workspace/unavailable', message: 'not scripted' } }),
      insertBefore: async () => ({ ok: false, error: { code: 'workspace/unavailable', message: 'not scripted' } }),
      ...overrides,
    },
  }
}

function mutationGeneration(): {
  readonly source: RemoteConnectionGenerationSource
  set(next: RemoteConnectionGeneration | undefined): void
} {
  let current: RemoteConnectionGeneration | undefined = { id: 'gen-1' }
  return {
    source: {
      getSnapshot: () => current,
      subscribe: () => () => {},
    },
    set: (next) => { current = next },
  }
}

test('updateWorkspaceEnvironment uses the single-argument generated method and returns the detached ACK environment', async () => {
  const calls: unknown[][] = []
  const { namespace } = workspaceMutation({
    updateEnvironment: async function (...args: unknown[]): Promise<RemoteReadResult<{ readonly environment: { readonly environmentId: string; readonly resources: readonly { readonly kind: string; readonly path: string }[] } }>> {
      calls.push(args)
      return { ok: true, value: { environment: { environmentId: ENV_A, resources: ENV_RESOURCES } } }
    },
  })
  const generation = mutationGeneration()
  const port = new RemoteSessionArchiveMutation(namespace, generation.source)
  assert.deepEqual(await port.updateWorkspaceEnvironment(ENV_A, ENV_RESOURCES), {
    kind: 'environment-updated',
    environment: { environmentId: ENV_A, resources: ENV_RESOURCES },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.length, 1, 'the generated updateEnvironment accepts ONE request object, never an AbortSignal')
  assert.deepEqual(calls[0]![0], { environmentId: ENV_A, resources: ENV_RESOURCES })
})

test('updateWorkspaceEnvironment maps both environment refusal codes to a definite refusal', async () => {
  for (const code of ['workspace/environment-not-found', 'workspace/environment-resources-invalid']) {
    const { namespace } = workspaceMutation({
      updateEnvironment: async () => ({ ok: false, error: { code, message: `refused ${code}` } }),
    })
    const port = new RemoteSessionArchiveMutation(namespace, mutationGeneration().source)
    assert.deepEqual(await port.updateWorkspaceEnvironment(ENV_A, ENV_RESOURCES), {
      kind: 'refused',
      code,
      message: `refused ${code}`,
    })
  }
})

test('updateWorkspaceEnvironment classifies a malformed ACK as indeterminate after dispatch', async () => {
  for (const value of [
    { environment: { environmentId: ENV_A, resources: [] } },
    { environment: null },
    null,
  ]) {
    const { namespace } = workspaceMutation({
      updateEnvironment: async () => ({ ok: true, value }) as never,
    })
    const port = new RemoteSessionArchiveMutation(namespace, mutationGeneration().source)
    const result = await port.updateWorkspaceEnvironment(ENV_A, ENV_RESOURCES)
    assert.equal(result.kind, 'indeterminate', 'an ACKed malformed write is never an uncaught throw or a refusal')
  }
})

test('updateWorkspaceEnvironment returns indeterminate without retrying when the generation changes mid-request', async () => {
  const generation = mutationGeneration()
  let calls = 0
  const { namespace } = workspaceMutation({
    updateEnvironment: async () => {
      calls += 1
      generation.set({ id: 'gen-2' })
      return { ok: true, value: { environment: { environmentId: ENV_A, resources: ENV_RESOURCES } } }
    },
  })
  const port = new RemoteSessionArchiveMutation(namespace, generation.source)
  const result = await port.updateWorkspaceEnvironment(ENV_A, ENV_RESOURCES)
  assert.equal(result.kind, 'indeterminate')
  assert.equal(calls, 1, 'the dispatched write is never retried')
})

test('updateWorkspaceEnvironment prechecks are definite refusals with zero RPC', async () => {
  const generation = mutationGeneration()
  let calls = 0
  const { namespace } = workspaceMutation({
    updateEnvironment: async () => {
      calls += 1
      return { ok: true, value: { environment: { environmentId: ENV_A, resources: ENV_RESOURCES } } }
    },
  })
  const port = new RemoteSessionArchiveMutation(namespace, generation.source)
  assert.deepEqual(await port.updateWorkspaceEnvironment('', ENV_RESOURCES), {
    kind: 'refused',
    code: 'gateway/bad-request',
    message: 'environment id is required',
  })
  assert.equal((await port.updateWorkspaceEnvironment(ENV_A, [])).kind, 'refused')
  assert.equal((await port.updateWorkspaceEnvironment(ENV_A, []) as { code?: string }).code, 'workspace/environment-resources-invalid')
  assert.equal(calls, 0)

  generation.set(undefined)
  assert.equal((await port.updateWorkspaceEnvironment(ENV_A, ENV_RESOURCES)).kind, 'refused')
  generation.set({ id: 'gen-1' })
  const withoutMethod = new RemoteSessionArchiveMutation(workspaceMutation().namespace, generation.source)
  const unavailable = await withoutMethod.updateWorkspaceEnvironment(ENV_A, ENV_RESOURCES)
  assert.equal(unavailable.kind, 'refused')
  assert.equal((unavailable as { code?: string }).code, 'gateway/invocation-unavailable')
  assert.equal(calls, 0, 'no precheck dispatches an RPC')
})

test('checkWorkspaceEnvironmentResources calls the single-argument generated probe and returns unavailable paths', async () => {
  const calls: unknown[][] = []
  const { namespace } = workspaceMutation({
    checkResources: async function (...args: unknown[]): Promise<RemoteReadResult<{ readonly unavailable: readonly WorkspaceEnvironmentResource[] }>> {
      calls.push(args)
      return { ok: true, value: { unavailable: [{ kind: 'dir', path: '/host/missing' }] } }
    },
  })
  const port = new RemoteSessionArchiveMutation(namespace, mutationGeneration().source)
  const controller = new AbortController()
  assert.deepEqual(await port.checkWorkspaceEnvironmentResources(ENV_RESOURCES, controller.signal), {
    kind: 'ok',
    unavailablePaths: ['/host/missing'],
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.length, 1, 'the generated checkResources accepts ONE request object, never an AbortSignal')
  assert.deepEqual(calls[0]![0], { resources: ENV_RESOURCES })
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'the abort listener is removed on settlement')
})

test('checkWorkspaceEnvironmentResources cancels client-side with zero RPC before dispatch and one-shot abort cleanup in flight', async () => {
  let calls = 0
  let release!: (result: RemoteReadResult<{ readonly unavailable: readonly WorkspaceEnvironmentResource[] }>) => void
  const { namespace } = workspaceMutation({
    checkResources: async () => {
      calls += 1
      return await new Promise((resolve) => { release = resolve })
    },
  })
  const port = new RemoteSessionArchiveMutation(namespace, mutationGeneration().source)
  const preAborted = new AbortController()
  preAborted.abort()
  assert.deepEqual(await port.checkWorkspaceEnvironmentResources(ENV_RESOURCES, preAborted.signal), {
    kind: 'unavailable',
    message: 'Workspace folder check cancelled',
  })
  assert.equal(calls, 0, 'a pre-aborted probe dispatches no Host RPC')

  const controller = new AbortController()
  const pending = port.checkWorkspaceEnvironmentResources(ENV_RESOURCES, controller.signal)
  await Promise.resolve()
  assert.equal(calls, 1)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1)
  controller.abort()
  assert.deepEqual(await pending, {
    kind: 'unavailable',
    message: 'Workspace folder check cancelled',
  })
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'the one-shot listener is removed')
  // The late Host rejection is absorbed by the .then error branch and never
  // surfaces as an unhandled rejection after the short-circuit.
  release({ ok: false, error: { code: 'gateway/internal', message: 'late' } })
  await new Promise<void>((resolve) => { setImmediate(resolve) })
})

test('checkWorkspaceEnvironmentResources classifies generation loss, thrown dispatch, and access/capability errors honestly', async () => {
  const resources = ENV_RESOURCES
  const empty = new RemoteSessionArchiveMutation(workspaceMutation().namespace, mutationGeneration().source)
  assert.deepEqual(await empty.checkWorkspaceEnvironmentResources([]), { kind: 'ok', unavailablePaths: [] })

  const missing = new RemoteSessionArchiveMutation(workspaceMutation().namespace, mutationGeneration().source)
  assert.equal((await missing.checkWorkspaceEnvironmentResources(resources)).kind, 'unavailable')
  const noGeneration = mutationGeneration()
  noGeneration.set(undefined)
  const noConn = new RemoteSessionArchiveMutation(workspaceMutation({
    checkResources: async () => ({ ok: true, value: { unavailable: [] } }),
  }).namespace, noGeneration.source)
  assert.equal((await noConn.checkWorkspaceEnvironmentResources(resources)).kind, 'unavailable')

  for (const code of ['remote-access/denied', 'gateway/invocation-unavailable']) {
    const port = new RemoteSessionArchiveMutation(workspaceMutation({
      checkResources: async () => ({ ok: false, error: { code, message: `denied ${code}` } }),
    }).namespace, mutationGeneration().source)
    assert.deepEqual(await port.checkWorkspaceEnvironmentResources(resources), {
      kind: 'refused',
      code,
      message: `denied ${code}`,
    })
  }

  const otherFailure = new RemoteSessionArchiveMutation(workspaceMutation({
    checkResources: async () => ({ ok: false, error: { code: 'gateway/internal', message: 'internal' } }),
  }).namespace, mutationGeneration().source)
  assert.equal((await otherFailure.checkWorkspaceEnvironmentResources(resources)).kind, 'unavailable')

  const thrown = new RemoteSessionArchiveMutation(workspaceMutation({
    checkResources: async () => { throw new Error('carrier lost') },
  }).namespace, mutationGeneration().source)
  assert.deepEqual(await thrown.checkWorkspaceEnvironmentResources(resources), {
    kind: 'unavailable',
    message: 'carrier lost',
  })

  const generation = mutationGeneration()
  const raced = new RemoteSessionArchiveMutation(workspaceMutation({
    checkResources: async () => {
      generation.set({ id: 'gen-2' })
      return { ok: true, value: { unavailable: [] } }
    },
  }).namespace, generation.source)
  assert.equal((await raced.checkWorkspaceEnvironmentResources(resources)).kind, 'unavailable',
    'a settled probe on a replaced generation is never published as current')
})
