/**
 * The pure PI_IMAGE_PROTOCOL startup configuration contract.
 *
 * Every case injects its own environment object: the parser must never read
 * or mutate `process.env` implicitly, and must never cache one answer across
 * calls.
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { imageProtocolPreference } from '../../src/tui/graphics/image-protocol-preference.ts'

test('unset, empty and auto all normalize to auto', () => {
  assert.equal(imageProtocolPreference({}), 'auto')
  assert.equal(imageProtocolPreference({ PI_IMAGE_PROTOCOL: '' }), 'auto')
  assert.equal(imageProtocolPreference({ PI_IMAGE_PROTOCOL: 'auto' }), 'auto')
})

test('case and surrounding whitespace are normalized', () => {
  assert.equal(imageProtocolPreference({ PI_IMAGE_PROTOCOL: 'KiTtY' }), 'kitty')
  assert.equal(imageProtocolPreference({ PI_IMAGE_PROTOCOL: ' sixel ' }), 'sixel')
  assert.equal(imageProtocolPreference({ PI_IMAGE_PROTOCOL: '\tITERM2\n' }), 'iterm2')
  assert.equal(imageProtocolPreference({ PI_IMAGE_PROTOCOL: ' Auto ' }), 'auto')
})

test('none and 0 are the same hard off', () => {
  assert.equal(imageProtocolPreference({ PI_IMAGE_PROTOCOL: 'none' }), 'none')
  assert.equal(imageProtocolPreference({ PI_IMAGE_PROTOCOL: '0' }), 'none')
  assert.equal(imageProtocolPreference({ PI_IMAGE_PROTOCOL: ' NONE ' }), 'none')
})

test('an unsupported value names the configuration input and supported selections instead of falling back', () => {
  assert.throws(
    () => imageProtocolPreference({ PI_IMAGE_PROTOCOL: 'off' }),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /PI_IMAGE_PROTOCOL/u)
      assert.match(error.message, /\boff\b/u)
      for (const value of ['auto', 'kitty', 'sixel', 'iterm2', 'none', '0']) {
        assert.match(error.message, new RegExp(`\\b${value}\\b`, 'u'), `supported value ${value} is named`)
      }
      return true
    },
  )
})

test('independent startup inputs do not share a cached selection or mutate their environment', () => {
  const environment: NodeJS.ProcessEnv = { PI_IMAGE_PROTOCOL: 'sixel' }
  assert.equal(imageProtocolPreference(environment), 'sixel')
  assert.equal(imageProtocolPreference({ PI_IMAGE_PROTOCOL: 'kitty' }), 'kitty')
  assert.equal(imageProtocolPreference(environment), 'sixel')
  assert.deepEqual(environment, { PI_IMAGE_PROTOCOL: 'sixel' }, 'the parser never mutates its input')
})
