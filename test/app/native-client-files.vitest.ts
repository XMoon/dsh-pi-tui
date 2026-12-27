import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import {
  directoryListingOf,
  listRootFiles,
  type NativeFileDirectoryListing,
  type NativeFileListReadAdmission,
  type NativeFileListReadDeps,
} from '../../src/app/remote-process/native-client-files.ts'
import type { NativeReadFailure } from '../../src/app/remote-process/native-client.ts'
import { isRemoteBusinessRefusalCode } from '../../src/runtime/write-outcome.ts'
import { remoteFailureCode, remoteFailureMessage } from '../../src/runtime/remote/write-failure.ts'

interface HarnessState {
  closed: boolean
  generation: object | undefined
  callerAborted: boolean
  target: NativeReadFailure | undefined
  hasList: boolean
  onAwait: (() => void) | undefined
  list: (sessionId: string, location: { readonly path: string; readonly hostId?: string }, signal: AbortSignal) => Promise<RemoteResult<unknown>>
}

const RAW_LISTING = {
  path: '',
  entries: [
    { name: 'docs', type: 'directory' },
    { name: 'report.md', type: 'file', size: 17 },
    { name: 'fifo', type: 'other' },
  ],
  truncated: false,
} as const

function listing(overrides: Partial<{ path: string; truncated: boolean }> = {}): Record<string, unknown> {
  return {
    ...RAW_LISTING,
    entries: RAW_LISTING.entries.map(entry => ({ ...entry })),
    ...overrides,
  }
}

function makeHarness(options: {
  closed?: boolean
  generation?: object | undefined
  target?: NativeReadFailure
  hasList?: boolean
  list?: HarnessState['list']
} = {}) {
  const state: HarnessState = {
    closed: options.closed ?? false,
    generation: 'generation' in options ? options.generation : {},
    callerAborted: false,
    target: options.target,
    hasList: options.hasList ?? true,
    onAwait: undefined,
    list: options.list ?? (async () => ({ ok: true, value: listing() })),
  }
  const calls = {
    admitted: 0,
    released: 0,
    list: [] as Array<{ readonly sessionId: string; readonly location: { readonly path: string; readonly hostId?: string }; readonly signal: AbortSignal }>,
  }
  const deps: NativeFileListReadDeps = {
    admitRootRead: signal => {
      calls.admitted += 1
      if (state.closed) {
        return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
      }
      if (signal?.aborted === true) {
        return { kind: 'not-dispatched', code: 'NATIVE_READ_NOT_DISPATCHED', message: 'The read was cancelled before dispatch.' }
      }
      if (state.generation === undefined) {
        return { kind: 'unavailable', code: 'NATIVE_DISCONNECTED', message: 'No authenticated Host generation is current.' }
      }
      const admission: NativeFileListReadAdmission = {
        generation: state.generation,
        signal: signal ?? new AbortController().signal,
        callerAborted: () => state.callerAborted,
        release: () => { calls.released += 1 },
      }
      return admission
    },
    rootResourceTarget: () => state.target,
    awaitRootRead: async (_admission, call) => {
      state.onAwait?.()
      return await call()
    },
    rootReadCandidate: (outcome, map) => {
      if ('kind' in outcome) return outcome
      if (!outcome.ok) {
        const code = remoteFailureCode(outcome.error)
        const failure = {
          code: code ?? 'NATIVE_READ_UNAVAILABLE',
          message: remoteFailureMessage(outcome.error),
        }
        return isRemoteBusinessRefusalCode(code)
          ? { kind: 'rejected', ...failure }
          : { kind: 'unavailable', ...failure }
      }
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
      if (state.closed) {
        return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
      }
      if (!Object.is(admission.generation, state.generation)) {
        return {
          kind: 'stale',
          code: 'NATIVE_GENERATION_STALE',
          message: 'The result belongs to a replaced Connection generation.',
        }
      }
      if (state.callerAborted) {
        return {
          kind: 'unavailable',
          code: 'NATIVE_READ_CANCELLED',
          message: 'The read was cancelled by the caller.',
        }
      }
      return candidate
    },
    hasList: () => state.hasList,
    list: async (sessionId, location, signal) => {
      calls.list.push({ sessionId, location, signal })
      return await state.list(sessionId, location, signal)
    },
  }
  return { state, calls, deps }
}

function isInvalidInput(error: unknown): boolean {
  return error instanceof Error && (error as Error & { code?: string }).code === 'NATIVE_CLIENT_INVALID_INPUT'
}

test('listFiles validates a non-empty Session id and explicit Host path before admission', async () => {
  const harness = makeHarness()
  for (const [sessionId, input] of [
    ['', { path: '/host/workspace' }],
    ['   ', { path: '/host/workspace' }],
    ['session-1', { path: '' }],
    ['session-1', { path: '   ' }],
    ['session-1', null],
    ['session-1', undefined],
  ] as const) {
    await assert.rejects(listRootFiles(sessionId, input as never, harness.deps), isInvalidInput)
  }
  assert.equal(harness.calls.admitted, 0)
  assert.equal(harness.calls.list.length, 0)
})

test('a pre-aborted caller signal is not-dispatched without a remote list call', async () => {
  const harness = makeHarness()
  const abort = new AbortController()
  abort.abort(new Error('caller pre-abort'))
  const result = await listRootFiles('session-1', { path: '/host/workspace', signal: abort.signal }, harness.deps)
  assert.equal(result.kind, 'not-dispatched')
  assert.equal(result.kind === 'not-dispatched' ? result.code : undefined, 'NATIVE_READ_NOT_DISPATCHED')
  assert.equal(harness.calls.list.length, 0)
  assert.equal(harness.calls.released, 0)
})

test('a closed root stays closed and a disconnected root stays unavailable without dispatch', async () => {
  const closed = makeHarness({ closed: true, generation: undefined })
  const closedResult = await listRootFiles('session-1', { path: '/host/workspace' }, closed.deps)
  assert.equal(closedResult.kind, 'closed')
  assert.equal(closedResult.kind === 'closed' ? closedResult.code : undefined, 'NATIVE_CLIENT_CLOSED')

  const disconnected = makeHarness({ generation: undefined })
  const disconnectedResult = await listRootFiles('session-1', { path: '/host/workspace' }, disconnected.deps)
  assert.equal(disconnectedResult.kind, 'unavailable')
  assert.equal(disconnectedResult.kind === 'unavailable' ? disconnectedResult.code : undefined, 'NATIVE_DISCONNECTED')
  assert.equal(closed.calls.list.length + disconnected.calls.list.length, 0)
})

test('a known stale child is stale and never falls back to an ordinary Session read', async () => {
  const harness = makeHarness({
    target: { kind: 'stale', code: 'NATIVE_GENERATION_STALE', message: 'The child is expired.' },
  })
  const result = await listRootFiles('child-1', { path: '/host/workspace' }, harness.deps)
  assert.equal(result.kind, 'stale')
  assert.equal(harness.calls.list.length, 0)
  assert.equal(harness.calls.released, 1)
})

test('generation replacement during the read settles stale after the response maps', async () => {
  const harness = makeHarness()
  harness.state.onAwait = () => { harness.state.generation = {} }
  const result = await listRootFiles('session-1', { path: '/host/workspace' }, harness.deps)
  assert.equal(result.kind, 'stale')
  assert.equal(result.kind === 'stale' ? result.code : undefined, 'NATIVE_GENERATION_STALE')
  assert.equal(harness.calls.list.length, 1)
  assert.equal(harness.calls.released, 1)
})

test('a caller abort after dispatch settles unavailable NATIVE_READ_CANCELLED', async () => {
  const harness = makeHarness()
  harness.state.list = async () => {
    harness.state.callerAborted = true
    return { ok: true, value: listing() }
  }
  const result = await listRootFiles('session-1', { path: '/host/workspace' }, harness.deps)
  assert.equal(result.kind, 'unavailable')
  assert.equal(result.kind === 'unavailable' ? result.code : undefined, 'NATIVE_READ_CANCELLED')
  assert.equal(harness.calls.list.length, 1)
  assert.equal(harness.calls.released, 1)
})

test('a missing workspaceFiles.list method is unsupported and releases admission', async () => {
  const harness = makeHarness({ hasList: false })
  const result = await listRootFiles('session-1', { path: '/host/workspace' }, harness.deps)
  assert.equal(result.kind, 'unsupported')
  assert.equal(result.kind === 'unsupported' ? result.code : undefined, 'NATIVE_WORKSPACE_FILES_LIST_UNSUPPORTED')
  assert.equal(harness.calls.list.length, 0)
  assert.equal(harness.calls.released, 1)
})

test('gateway method/invocation availability failures stay unsupported with the official message', async () => {
  for (const code of ['gateway/method-unavailable', 'gateway/invocation-unavailable']) {
    const harness = makeHarness({
      list: async () => ({ ok: false, error: { code, message: `official ${code}` } } as never),
    })
    const result = await listRootFiles('session-1', { path: '/host/workspace' }, harness.deps)
    assert.equal(result.kind, 'unsupported')
    assert.equal(result.kind === 'unsupported' ? result.code : undefined, code)
    assert.equal(result.kind === 'unsupported' ? result.message : undefined, `official ${code}`)
    assert.equal(harness.calls.released, 1)
  }
})

test('official workspace refusals stay rejected business failures', async () => {
  for (const code of ['workspace-file/not-found', 'workspace-file/not-directory', 'workspace-file/outside-workspace']) {
    const harness = makeHarness({
      list: async () => ({ ok: false, error: { code, message: `refused ${code}` } } as never),
    })
    const result = await listRootFiles('session-1', { path: '/host/outside' }, harness.deps)
    assert.equal(result.kind, 'rejected')
    assert.equal(result.code, code)
    assert.equal(result.kind === 'rejected' ? result.message : undefined, `refused ${code}`)
    assert.equal(harness.calls.released, 1)
  }
})

test('a malformed official listing maps to unavailable NATIVE_INVALID_RESPONSE', async () => {
  const malformed: unknown[] = [
    { ...listing(), path: 1 },
    { ...listing(), truncated: 'no' },
    { ...listing(), entries: {} },
    { ...listing(), entries: [{ name: '', type: 'file' }] },
    { ...listing(), entries: [{ name: 'a', type: 'socket' }] },
    { ...listing(), entries: [{ name: 'a', type: 'file', size: -1 }] },
    { ...listing(), entries: [{ name: 'a', type: 'file', size: 1.5 }] },
  ]
  for (const value of malformed) {
    const harness = makeHarness({ list: async () => ({ ok: true, value }) })
    const result = await listRootFiles('session-1', { path: '/host/workspace' }, harness.deps)
    assert.equal(result.kind, 'unavailable')
    assert.equal(result.kind === 'unavailable' ? result.code : undefined, 'NATIVE_INVALID_RESPONSE')
    assert.equal(harness.calls.released, 1)
  }
})

test('a successful listing is detached from the official value and preserves Host order', async () => {
  const raw = listing({ path: 'docs' })
  const original = listing({ path: 'docs' })
  const harness = makeHarness({ list: async () => ({ ok: true, value: raw }) })
  const result = await listRootFiles('session-1', { path: '/host/workspace/docs' }, harness.deps)
  assert.equal(result.kind, 'ok')
  if (result.kind !== 'ok') return
  assert.deepEqual(result.value, original)
  assert.notEqual(result.value, raw)
  const rawEntries = (raw as { entries: Array<Record<string, unknown>> }).entries
  assert.notEqual(result.value.entries, rawEntries)
  assert.notEqual(result.value.entries[0], rawEntries[0])
  rawEntries[0]!.name = 'mutated'
  rawEntries.push({ name: 'added', type: 'other' })
  ;(raw as Record<string, unknown>).path = 'mutated-path'
  ;(raw as Record<string, unknown>).truncated = true
  assert.deepEqual(result.value, original)
  assert.equal(harness.calls.list[0]?.location.path, '/host/workspace/docs')
  assert.equal('hostId' in harness.calls.list[0]!.location, false)
})

test('mutating the input location after dispatch does not alter the dispatched Host location', async () => {
  const gate = Promise.withResolvers<RemoteResult<unknown>>()
  const harness = makeHarness({ list: () => gate.promise })
  const input: { path: string; hostId?: string } = { path: '/host/workspace/docs', hostId: 'host-a' }
  const pending = listRootFiles('session-1', input, harness.deps)
  input.path = 'mutated'
  input.hostId = 'mutated-host'
  gate.resolve({ ok: true, value: listing({ path: 'docs' }) })
  const result = await pending
  assert.equal(result.kind, 'ok')
  assert.equal(harness.calls.list.length, 1)
  assert.deepEqual(harness.calls.list[0]?.location, { path: '/host/workspace/docs', hostId: 'host-a' })
})

test('directoryListingOf validates the official shape and copies optional entry sizes', () => {
  const value = directoryListingOf(listing())
  const expected: NativeFileDirectoryListing = {
    path: '',
    entries: [
      { name: 'docs', type: 'directory' },
      { name: 'report.md', type: 'file', size: 17 },
      { name: 'fifo', type: 'other' },
    ],
    truncated: false,
  }
  assert.deepEqual(value, expected)
  assert.equal('size' in value.entries[0]!, false)
  assert.throws(() => directoryListingOf(null), TypeError)
  assert.throws(() => directoryListingOf({ ...listing(), entries: [{ name: 'a', type: 'file', size: Number.NaN }] }), TypeError)
})
