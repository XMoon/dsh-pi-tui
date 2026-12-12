/**
 * Unit tests for the pure `GenerationCache` (D2.3 v2 §0.4).
 * @module @xmoon76/dsh-pi-tui/generation-cache.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { GenerationCache } from '../../src/runtime/remote/generation-cache.ts'

interface Value {
  default: string
  groups: string[]
}

const detach = (value: Value): Value => ({ default: value.default, groups: [...value.groups] })

test('shared snapshot ownership detaches input, survives a failed refresh and rejects another generation', () => {
  const cache = new GenerationCache<Value>(detach)
  const published: Value = { default: 'm-good', groups: ['g'] }
  assert.equal(cache.publish(cache.beginRead(), 1, published), true)
  published.groups.push('MUTATED')
  published.default = 'MUTATED'
  cache.beginRead() // a refresh failed before publication
  assert.deepEqual(cache.snapshot(1), { default: 'm-good', groups: ['g'] })
  assert.equal(cache.snapshot(2), undefined)
})

test('invalidation prevents an in-flight read from republishing a snapshot', () => {
  const cache = new GenerationCache<Value>(detach)
  cache.publish(cache.beginRead(), 1, { default: 'm1', groups: [] })
  const inflight = cache.beginRead()
  cache.invalidate()
  assert.equal(cache.publish(inflight, 1, { default: 'm1-again', groups: [] }), false)
  assert.equal(cache.snapshot(1), undefined)
})
