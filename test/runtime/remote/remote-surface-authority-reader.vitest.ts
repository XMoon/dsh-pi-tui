import assert from 'node:assert/strict'
import { test } from 'vitest'
import { RemoteSurfaceAuthorityReader, type RemoteCommandDescriptor, type RemoteSurfaceAuthoritySource } from '../../../src/runtime/remote/surface-authority-remote.ts'
import type { RemoteReadResult } from '../../../src/runtime/remote/session-reader-remote.ts'
import { createObservableGenerationHarness } from '../../support/remote-generation.ts'

function harness(list: RemoteSurfaceAuthoritySource['commands']['list']) {
  const clock = createObservableGenerationHarness()
  const initial = { session: {} }
  let binding: typeof initial | undefined = initial
  const reader = new RemoteSurfaceAuthorityReader({
    commands: { list },
    skills: { list: async () => { assert.fail('the command reader must not read skills') } },
  }, clock.source, { binding: () => binding })
  return { reader, clock, replaceBinding: (value: typeof initial | undefined) => { binding = value } }
}

test('command metadata is detached from the official result and excludes private fields', async () => {
  const input = { hint: '[message]', attachments: true }
  const descriptors = [{
    definitionId: 'command-definition', name: 'plan', description: 'Enter plan mode', input, private: 'host-only',
  }, {
    definitionId: 'bare-definition', name: 'compact', description: 'Compact output',
  }]
  const h = harness(async id => {
    assert.equal(id, 'session-a')
    return { ok: true, value: descriptors }
  })
  const rows = await h.reader.readCommands('session-a')
  assert.deepEqual(rows, [
    { definitionId: 'command-definition', name: 'plan', description: 'Enter plan mode', input: { hint: '[message]', attachments: true } },
    { definitionId: 'bare-definition', name: 'compact', description: 'Compact output' },
  ])
  input.hint = 'changed'
  descriptors[0]!.description = 'changed'
  assert.equal(rows?.[0]?.input?.hint, '[message]')
  assert.equal(rows?.[0]?.description, 'Enter plan mode')
})

test('no Connection or retained binding means no command request', async () => {
  let reads = 0
  const h = harness(async () => { reads += 1; return { ok: true, value: [] } })
  h.clock.set(undefined)
  assert.equal(await h.reader.readCommands('session-a'), undefined)
  h.clock.set({ id: 2 })
  h.replaceBinding(undefined)
  assert.equal(await h.reader.readCommands('session-a'), undefined)
  assert.equal(reads, 0)
  h.replaceBinding({ session: {} })
  assert.deepEqual(await h.reader.readCommands('session-a'), [])
  assert.equal(reads, 1)
})

test('live business refusal and transport rejection are not empty catalogs', async () => {
  const rejected = harness(async () => ({ ok: false, error: { code: 'COMMANDS_DOWN', message: 'try later' } }))
  await assert.rejects(rejected.reader.readCommands('session-a'), /commands\/list failed: COMMANDS_DOWN: try later/u)
  const failure = new Error('commands promise failed')
  const transport = harness(async () => { throw failure })
  await assert.rejects(transport.reader.readCommands('session-a'), error => error === failure)
})

for (const replaced of ['generation', 'binding'] as const) {
  for (const outcome of ['success', 'failure'] as const) {
    test(`${replaced} replacement discards a stale command ${outcome}`, async () => {
      const gate = Promise.withResolvers<RemoteReadResult<readonly RemoteCommandDescriptor[]>>()
      let requested = false
      const h = harness(() => { requested = true; return gate.promise })
      const pending = h.reader.readCommands('session-a')
      assert.equal(requested, true)
      if (replaced === 'generation') h.clock.set({ id: 2 })
      else h.replaceBinding({ session: {} })
      gate.resolve(outcome === 'success'
        ? { ok: true, value: [{ name: 'late', description: 'late' }] }
        : { ok: false, error: new Error('stale') })
      assert.equal(await pending, undefined)
    })
  }
}

test('caller cancellation wins over the settled command failure', async () => {
  const controller = new AbortController()
  const gate = Promise.withResolvers<RemoteReadResult<readonly RemoteCommandDescriptor[]>>()
  const h = harness(() => gate.promise)
  const pending = h.reader.readCommands('session-a', controller.signal)
  const refusal = assert.rejects(pending, { name: 'AbortError' })
  controller.abort()
  gate.resolve({ ok: false, error: new Error('failed') })
  await refusal
})
