import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  acquireCompanionViewReference,
  type RemoteRetainSource,
  type RemoteSessionOpenFacts,
  type RemoteSessionReferenceLike,
  type TuiSessionReferenceSource,
} from '../../../src/runtime/remote/session-reference.ts'

interface RetainCall {
  readonly target: string
  readonly options: {
    readonly source: TuiSessionReferenceSource
    readonly signal?: AbortSignal
  }
}

function fixture(binding: object, onRelease?: () => void) {
  const calls: RetainCall[] = []
  const source: RemoteRetainSource = {
    retain(target, options): RemoteSessionReferenceLike {
      calls.push({ target: String(target), options })
      options.signal?.throwIfAborted()
      return {
        sessionId: String(target),
        binding,
        ready: Promise.resolve(binding),
        release: () => { onRelease?.() },
      }
    },
  }
  return { source, calls }
}

test('a companion view retains the tuiCompanionView source with the default connection', () => {
  const binding = {
    session: {
      getSnapshot: (): RemoteSessionOpenFacts => ({ openState: 'open' }),
    },
  }
  const { source, calls } = fixture(binding)
  const reference = acquireCompanionViewReference(source, 'side-session')
  assert.equal(reference.sessionId, 'side-session')
  assert.equal(reference.bindingIdentity, binding)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.target, 'side-session')
  assert.deepEqual(calls[0]?.options, { source: 'tuiCompanionView' })
  assert.equal('connection' in (calls[0]?.options ?? {}), false)
  assert.equal('facets' in (calls[0]?.options ?? {}), false)
})

test('a companion view captures its binding once and reads the live open state', () => {
  let snapshot: RemoteSessionOpenFacts = { openState: 'open' }
  const binding = { session: { getSnapshot: () => snapshot } }
  const otherBinding = { session: { getSnapshot: () => ({ openState: 'error' as const, openError: 'other' }) } }
  let reads = 0
  let currentBinding = binding
  const { source } = fixture(binding)
  const originalRetain = source.retain
  source.retain = (target, options) => {
    const reference = originalRetain(target, options)
    return {
      ...reference,
      get binding() {
        reads += 1
        return currentBinding
      },
    }
  }
  const reference = acquireCompanionViewReference(source, 'side-session')
  currentBinding = otherBinding
  assert.equal(reads, 1, 'the binding is captured exactly once at acquisition')
  assert.equal(reference.bindingIdentity, binding)
  assert.equal(reference.openState().openState, 'open')
  snapshot = { openState: 'error', openError: 'history failed' }
  assert.equal(reference.openState().openState, 'error')
  assert.equal(reference.openState().openError, 'history failed')
  assert.equal(reads, 1, 'openState reads the captured binding, never a later lookup')
})

test('a companion view releases its reference idempotently', () => {
  let releases = 0
  const binding = { session: { getSnapshot: () => ({ openState: 'open' as const }) } }
  const { source, calls } = fixture(binding, () => { releases += 1 })
  const reference = acquireCompanionViewReference(source, 'side-session')
  reference.release()
  reference.release()
  assert.equal(calls.length, 1)
  assert.equal(releases, 1)
})

test('a companion view forwards a provided signal and rejects a pre-aborted one synchronously', () => {
  const binding = { session: { getSnapshot: () => ({ openState: 'open' as const }) } }
  const { source, calls } = fixture(binding)
  const controller = new AbortController()
  const reference = acquireCompanionViewReference(source, 'side-session', controller.signal)
  assert.equal(calls[0]?.options.signal, controller.signal)
  reference.release()

  const aborted = new AbortController()
  const reason = new Error('view cancelled')
  aborted.abort(reason)
  assert.throws(
    () => acquireCompanionViewReference(source, 'side-session', aborted.signal),
    error => error === reason,
  )
  assert.equal(calls.length, 2)
})

test('a companion view reports empty open facts when the binding exposes no snapshot', () => {
  const { source } = fixture({})
  const reference = acquireCompanionViewReference(source, 'side-session')
  assert.deepEqual(reference.openState(), {})
  reference.release()
})
