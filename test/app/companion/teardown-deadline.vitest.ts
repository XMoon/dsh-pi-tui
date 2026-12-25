import assert from 'node:assert/strict'
import { test } from 'vitest'
import { isCompanionAbortCascade } from '../../../src/app/companion/teardown-deadline.ts'

function abortedSignal(): AbortSignal {
  const controller = new AbortController()
  controller.abort()
  return controller.signal
}

test('only a whole abort-only cause graph is classified as the companion abort cascade', () => {
  const signal = abortedSignal()
  assert.equal(isCompanionAbortCascade(signal.reason, [signal]), true)
  assert.equal(isCompanionAbortCascade(new Error('wrapped', { cause: signal.reason }), [signal]), true)
  assert.equal(
    isCompanionAbortCascade(
      new AggregateError([signal.reason, new DOMException('Aborted', 'AbortError')], 'aborted'),
      [signal],
    ),
    true,
  )
})

test('an AggregateError with any independent failure is not a companion abort cascade', () => {
  const signal = abortedSignal()
  const cleanup = new Error('contribution disposer failed')
  assert.equal(isCompanionAbortCascade(new AggregateError([signal.reason, cleanup], 'aborted'), [signal]), false)
  assert.equal(
    isCompanionAbortCascade(
      new Error('remote client runtime: aborted before initial readiness', {
        cause: new AggregateError([signal.reason, cleanup], 'aborted'),
      }),
      [signal],
    ),
    false,
  )
  assert.equal(
    isCompanionAbortCascade(Object.assign(new AggregateError([signal.reason], 'aborted'), { cause: cleanup }), [signal]),
    false,
  )
  assert.equal(isCompanionAbortCascade(new AggregateError([], 'empty'), [signal]), false)
})

test('cleanupFailed, hostile accessors, cycles and oversized graphs fail closed', () => {
  const signal = abortedSignal()
  assert.equal(
    isCompanionAbortCascade(
      Object.assign(new Error('aborted'), { name: 'AbortError', cleanupFailed: true }),
      [signal],
    ),
    false,
  )
  const hostileCause = new Error('hostile cause')
  Object.defineProperty(hostileCause, 'cause', { get() { throw new Error('hostile getter') } })
  assert.equal(isCompanionAbortCascade(hostileCause, [signal]), false)
  const hostileCleanup = new Error('hostile cleanup')
  Object.defineProperty(hostileCleanup, 'cleanupFailed', { get() { throw new Error('hostile getter') } })
  assert.equal(isCompanionAbortCascade(hostileCleanup, [signal]), false)

  const cyclic = new Error('cyclic') as Error & { cause?: unknown }
  cyclic.cause = cyclic
  assert.equal(isCompanionAbortCascade(cyclic, [signal]), false)

  let deep: unknown = signal.reason
  for (let index = 0; index < 40; index += 1) deep = new Error(`wrap ${index}`, { cause: deep })
  assert.equal(isCompanionAbortCascade(deep, [signal]), false)
})
