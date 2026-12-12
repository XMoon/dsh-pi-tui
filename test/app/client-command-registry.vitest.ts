import assert from 'node:assert/strict'
import { test } from 'vitest'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'

test('register/lookup/list/dispose: Client-owned definitions live only in the registry', () => {
  const registry = createClientCommandRegistry(parseCommand)
  const dispose = registry.register({
    name: 'display',
    description: 'display preset',
    handler: () => ({ kind: 'success' as const }),
  })
  const disposeFirst = registry.register({ name: 'alpha', description: 'a', handler: () => ({ kind: 'success' as const }) })
  assert.equal(registry.get('display')?.description, 'display preset')
  assert.equal(registry.get('missing'), undefined)
  // Name-sorted list like the official registry's listing contract.
  assert.deepEqual(registry.list().map(definition => definition.name), ['alpha', 'display'])
  dispose()
  assert.equal(registry.get('display'), undefined, 'the disposer removes exactly its registration')
  // A re-registration under the same name replaces the previous definition.
  const second = { name: 'alpha', description: 'replaced', handler: () => ({ kind: 'success' as const }) } as const
  const disposeSecond = registry.register(second)
  disposeFirst()
  assert.equal(registry.get('alpha'), second, 'stale disposal does not retire the replacement')
  disposeSecond()
  assert.deepEqual(registry.list(), [])
})

test('execute: a Client handler runs in-process with a Client-minted correlation id', async () => {
  const registry = createClientCommandRegistry(parseCommand)
  const seen: { commandId: string; rawInput: string }[] = []
  registry.register({
    name: 'status',
    description: 'stats',
    // An argued line is an invocation only when the definition DECLARES an
    // input descriptor (the official `matchEnter` admission).
    input: { hint: 'stats' },
    handler: (invocation) => {
      seen.push({ commandId: invocation.commandId, rawInput: invocation.rawInput })
      return { kind: 'success', text: 'ok' }
    },
  })
  const execution = await registry.execute({ line: '/status extra', signal: new AbortController().signal })
  assert.ok(execution !== undefined)
  assert.equal(execution.result.kind, 'success')
  assert.equal((execution.result as { text?: string }).text, 'ok')
  assert.equal(seen.length, 1)
  assert.equal(seen[0]!.rawInput, ' extra', 'rawInput keeps the separator whitespace, like the official parse')
  assert.match(seen[0]!.commandId, /^cmd-client-/, 'the execution identity is Client-minted, never a Host command id')
  assert.equal(execution.commandId, seen[0]!.commandId, 'the returned pairing id matches the invocation')
})

test('claims and execution agree on bare, input-bearing and unmatched lines', async () => {
  const registry = createClientCommandRegistry(parseCommand)
  let runs = 0
  registry.register({
    name: 'model',
    description: 'switch model',
    // NO input descriptor: the bare token only.
    handler: () => { runs += 1; return { kind: 'success' as const } },
  })
  registry.register({
    name: 'preset',
    description: 'switch preset',
    input: { hint: '<preset>' },
    handler: () => { runs += 1; return { kind: 'success' as const } },
  })
  // Ownership: a registered definition claims the BARE token, and an argued
  // line only when it declares `input` (a name-set membership is NOT a claim).
  assert.equal(registry.claimsLine(parseCommand('/model')), true, 'a bare token is claimed')
  assert.equal(registry.claimsLine(parseCommand('/model foo')), false,
    'an argued line of a no-input definition is NOT claimed')
  assert.equal(registry.claimsLine(parseCommand('/preset foo')), true,
    'an argued line of an input-declaring definition IS claimed')
  assert.equal(registry.claimsLine(parseCommand('/absent')), false, 'an unregistered name is never claimed')
  assert.equal(registry.claimsLine(undefined), false)
  // SINK INVARIANT: execute() answers the SAME admission, so an argued line of
  // a no-input definition falls through instead of running a handler that
  // never claimed it.
  assert.equal(await registry.execute({ line: '/model foo', signal: new AbortController().signal }), undefined,
    'the sink refuses the unclaimed argued line')
  for (const line of ['plain text', '/absent']) {
    assert.equal(await registry.execute({ line, signal: new AbortController().signal }), undefined)
  }
  assert.equal(runs, 0, 'no handler may run for an unclaimed line')
  assert.ok(await registry.execute({ line: '/model', signal: new AbortController().signal }) !== undefined,
    'the claimed bare token still runs')
  assert.ok(await registry.execute({ line: '/preset foo', signal: new AbortController().signal }) !== undefined,
    'the claimed argued line still runs')
  assert.equal(runs, 2)
})

test('execute: a throwing handler rejects (the caller owns the failure settlement)', async () => {
  const registry = createClientCommandRegistry(parseCommand)
  registry.register({
    name: 'boom',
    description: 'throws',
    handler: () => { throw new Error('handler failed') },
  })
  await assert.rejects(
    () => registry.execute({ line: '/boom', signal: new AbortController().signal }),
    /handler failed/,
  )
})
