import assert from 'node:assert/strict'
import { test } from 'vitest'
import { formatBytes } from '../../src/domain/media/format.ts'

test('formatBytes renders human-readable sizes', () => {
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(1024), '1.0 KiB')
  assert.equal(formatBytes(262_144), '256.0 KiB')
  assert.equal(formatBytes(12_900_000), '12.3 MiB')
})
