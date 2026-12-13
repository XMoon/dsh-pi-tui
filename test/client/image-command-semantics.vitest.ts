import assert from 'node:assert/strict'
import { test } from 'vitest'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { commandIsLocalForAttachments, commandRejectsImages, isLocalCommandLine, normalizeSkillInvocation, resolveSubmitDelivery } from '../../src/index.ts'

test('public image rejection distinguishes a live staged token from ordinary or literal input', () => {
  const store = new DraftImageStore()
  const image = store.add({ bytes: new Uint8Array([1]), mediaType: 'image/png', width: 800, height: 600 })
  const command = { name: 'settings' }
  const line = `/settings ${image.placeholder}`
  assert.equal(commandRejectsImages(command, line, store, true), true)
  assert.equal(commandRejectsImages(undefined, line, store, true), false)
  assert.equal(commandRejectsImages(command, line, store, false), false)
  assert.equal(commandRejectsImages(command, '/settings', store, true), false)
  store.remove(image.id)
  assert.equal(commandRejectsImages(command, line, store, true), false)
})

test('public local classification distinguishes Host authority, core controls and bare Client contributions', () => {
  const contribution = (name: string) => name === 'deploy'
  const wrapper = (name: string) => name === 'deploy'
  const bare = { name: 'deploy', rawInput: '' }
  const argued = { name: 'deploy', rawInput: ' explain' }
  assert.equal(commandIsLocalForAttachments(bare, undefined, contribution, false), true)
  assert.equal(commandIsLocalForAttachments(argued, undefined, contribution, false), false)
  assert.equal(commandIsLocalForAttachments(bare, wrapper, contribution, false), false)
  assert.equal(commandIsLocalForAttachments(bare, undefined, contribution, true), false)
  assert.equal(isLocalCommandLine('export', undefined, undefined, true), false)
  assert.equal(isLocalCommandLine('export', undefined, undefined, false), true)
  assert.equal(isLocalCommandLine('plain', wrapper, contribution, false), false)
  assert.equal(commandIsLocalForAttachments(undefined, wrapper, contribution, false), false)
  assert.equal(commandIsLocalForAttachments({ name: 'skill', rawInput: ' deploy' }, undefined, undefined, false), false)
  assert.equal(commandIsLocalForAttachments({ name: 'skill', rawInput: '' }, undefined, undefined, false), true)
})

test('public skill normalization preserves argument content and rejects non-invocation', () => {
  assert.equal(normalizeSkillInvocation('/skill grilling   spaced  args '), '/grilling spaced  args ')
  assert.equal(normalizeSkillInvocation('/skill matrix-cli'), '/matrix-cli')
  assert.equal(normalizeSkillInvocation('/skill'), undefined)
  assert.equal(normalizeSkillInvocation('/settings me'), undefined)
  assert.equal(normalizeSkillInvocation('plain prompt'), undefined)
})

test('public delivery helper separates local controls from agent-facing busy gestures', () => {
  const command = { name: 'export', rawInput: ' foo' }
  assert.equal(resolveSubmitDelivery(command, true, 'enter', 'steer', true), 'queue')
  assert.equal(resolveSubmitDelivery(command, true, 'enter', 'steer', false), 'steer')
  assert.equal(resolveSubmitDelivery(command, true, 'accelerated', 'steer', false), 'queue')
  assert.equal(resolveSubmitDelivery(command, true, 'accelerated', 'queue', false), 'steer')
  assert.equal(resolveSubmitDelivery({ name: 'status' }, true, 'enter', 'steer'), 'queue')
  assert.equal(resolveSubmitDelivery({ name: 'skill', rawInput: ' grilling' }, true, 'enter', 'steer', true), 'steer')
})
