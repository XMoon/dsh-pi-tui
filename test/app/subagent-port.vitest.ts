/**
 * Adapter contract tests for the Direct subagent port
 * (runtime/direct/subagent-direct.ts, migration M1.2): the port is the
 * semantic boundary — the runner depends on `SubagentPort`, the Direct
 * adapter owns the `ctx` access and the requestId minting, and a Remote
 * adapter must satisfy the SAME contract in a later milestone. These tests
 * pin the contract with a fake Host context, so the two backends cannot
 * drift.
 * @module @xmoon76/dsh-pi-tui/subagent-port.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { DirectSubagentPort, type HostContextLike } from '../../src/runtime/direct/subagent-direct.ts'
import type { SubagentPromptService } from '../../src/runtime/direct/subagent-direct.ts'
import type { SubagentPromptContentPart, SubagentPromptContext } from '../../src/runtime/subagent-port.ts'

const request = {
  parentSessionId: 'session-parent',
  childSessionId: 'session-child',
  delivery: 'queue' as const,
  content: [{ type: 'text' as const, text: 'continue the plan' }],
}

function context(overrides: Partial<SubagentPromptContext> = {}): SubagentPromptContext {
  return {
    makeSignal: () => new AbortController().signal,
    clientTimeZone: () => 'Asia/Shanghai',
    ...overrides,
  }
}

interface RecordedCall {
  requestId: string
  childSessionId: string
  delivery: string
  content: readonly SubagentPromptContentPart[]
  clientTimeZone: string | undefined
  signal: AbortSignal
}

function service(calls: RecordedCall[]): SubagentPromptService {
  return {
    prompt: async (payload, signal) => {
      calls.push({ ...payload, clientTimeZone: payload.clientTimeZone, signal })
      return { messageId: `inbox-${payload.childSessionId}-1` }
    },
  }
}

function host(serviceValue: unknown, gets: string[] = []): HostContextLike {
  return {
    get(name: string): unknown {
      gets.push(name)
      return serviceValue
    },
  }
}

test('delivers through ctx.subagents.prompt with the official request shape and a minted requestId', async () => {
  const calls: RecordedCall[] = []
  const gets: string[] = []
  const port = new DirectSubagentPort(host(service(calls), gets))
  const signal = new AbortController().signal
  const outcome = await port.prompt(request, context({ makeSignal: () => signal }))
  assert.equal(outcome.kind, 'ok')
  if (outcome.kind === 'ok') assert.equal(outcome.messageId, 'inbox-session-child-1')
  assert.equal(calls.length, 1, 'prompt called exactly once')
  assert.equal(calls[0].childSessionId, 'session-child')
  assert.equal(calls[0].delivery, 'queue')
  assert.deepEqual(calls[0].content, request.content)
  assert.match(calls[0].requestId, /^[0-9a-f-]{36}$/u, 'the adapter mints a UUID identity before the call')
  assert.equal(calls[0]!.signal, signal)
  assert.equal('parentSessionId' in calls[0]!, false)
  assert.equal('mode' in calls[0]!, false)
  let samples = 0
  assert.equal((await port.prompt({ ...request, delivery: 'steer' }, context({
    clientTimeZone: () => { samples += 1; return 'Europe/Paris' },
  }))).kind, 'ok')
  assert.equal(samples, 1)
  assert.equal(calls[1]!.clientTimeZone, 'Europe/Paris')
  assert.equal(calls[1]!.delivery, 'steer')
  assert.notEqual(calls[0]!.requestId, calls[1]!.requestId)
  assert.deepEqual(gets, ['subagents', 'subagents'])
})



test('a zone that cannot be sampled is a pre-dispatch refusal, never a delivery', async () => {
  const calls: RecordedCall[] = []
  const port = new DirectSubagentPort(host(service(calls)))
  const outcome = await port.prompt(request, context({
    clientTimeZone: () => { throw new Error('the TUI process reports no time zone') },
  }))
  assert.deepEqual(outcome, {
    kind: 'rejected',
    reason: { kind: 'error', message: 'the TUI process reports no time zone' },
  })
  assert.equal(calls.length, 0, 'the child inbox never receives a prompt with no proven zone')
})

test('applies the caller canonicalization before delivery', async () => {
  const calls: RecordedCall[] = []
  const port = new DirectSubagentPort(host(service(calls)))
  const outcome = await port.prompt(
    { ...request, content: [{ type: 'text', text: 'check @src/foo.ts' }] },
    context({ canonicalizeText: (text) => text.replace('@src/foo.ts', '/abs/src/foo.ts') }),
  )
  assert.equal(outcome.kind, 'ok')
  const first = calls[0].content[0]
  assert.equal(first.type, 'text')
  if (first.type === 'text') assert.equal(first.text, 'check /abs/src/foo.ts')
})

test('serializes same-child prompts across delayed canonicalization', async () => {
  const calls: RecordedCall[] = []
  let releaseCanonical!: () => void
  const canonicalGate = new Promise<void>(resolve => { releaseCanonical = resolve })
  const canonicalized: string[] = []
  const port = new DirectSubagentPort(host(service(calls)))
  const canonicalizeText = async (text: string): Promise<string> => {
    canonicalized.push(text)
    if (text === 'A') await canonicalGate
    return text
  }

  const first = port.prompt({ ...request, content: [{ type: 'text', text: 'A' }] }, context({ canonicalizeText }))
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(canonicalized, ['A'], 'the first prompt must reach canonicalization before the second')

  const second = port.prompt({ ...request, content: [{ type: 'text', text: 'B' }] }, context({ canonicalizeText }))
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(canonicalized, ['A'], 'the second prompt must wait for the first canonicalization')
  assert.equal(calls.length, 0, 'neither prompt can deliver ahead of the delayed first turn')

  releaseCanonical()
  assert.deepEqual((await Promise.all([first, second])).map(outcome => outcome.kind), ['ok', 'ok'])
  assert.deepEqual(calls.map(call => call.content[0]), [
    { type: 'text', text: 'A' },
    { type: 'text', text: 'B' },
  ])
})


test('classifies an official subagent/unauthorized service error as unauthorized', async () => {
  const failing: SubagentPromptService = {
    prompt: async () => {
      const error = new Error('subagent does not belong to this parent') as Error & { code?: string }
      error.code = 'subagent/unauthorized'
      throw error
    },
  }
  const port = new DirectSubagentPort(host(failing))
  const outcome = await port.prompt(request, context())
  assert.deepEqual(outcome, { kind: 'rejected', reason: { kind: 'unauthorized' } })
})

test('reads the service lazily per call (session switches are observed at send time)', async () => {
  const gets: string[] = []
  let current: SubagentPromptService | undefined = service([])
  const port = new DirectSubagentPort({
    get(name: string): unknown {
      gets.push(name)
      return current
    },
  })
  const first = await port.prompt(request, context())
  assert.equal(first.kind, 'ok')
  current = undefined // the continuation runtime disappears between calls
  const second = await port.prompt(request, context())
  assert.deepEqual(second, { kind: 'rejected', reason: { kind: 'unavailable' } })
  assert.equal(gets.length, 2, 'ctx.get runs per call, never at construction')
})

test('interrupt classifies the uppercase UNAUTHORIZED authority code', async () => {
  const failing = {
    ...service([]),
    interrupt: () => {
      const error = new Error('parent rejected') as Error & { code?: string }
      error.code = 'UNAUTHORIZED'
      throw error
    },
  }
  const outcome = await new DirectSubagentPort(host(failing)).interrupt({
    parentSessionId: 'session-parent',
    childSessionId: 'session-child',
    mode: 'continuable',
  })
  assert.deepEqual(outcome, { kind: 'rejected', reason: { kind: 'unauthorized', message: 'parent rejected' } })
})

test('interrupt routes the exact child to the rc.2 user interrupt without a parent claim', async () => {
  const calls: Array<{ childSessionId: string; authority: unknown }> = []
  const port = new DirectSubagentPort(host({
    ...service([]),
    interrupt: (childSessionId: string, authority: unknown) => calls.push({ childSessionId, authority }),
  }))
  assert.deepEqual(await port.interrupt({
    parentSessionId: 'session-parent',
    childSessionId: 'session-child',
    mode: 'continuable',
  }), { kind: 'committed' })
  assert.deepEqual(calls, [{ childSessionId: 'session-child', authority: { kind: 'user' } }])
})

test('interrupt classifies an absent service and a known authority refusal', async () => {
  const absent = await new DirectSubagentPort(host(undefined)).interrupt({
    parentSessionId: 'session-parent', childSessionId: 'session-child', mode: 'continuable',
  })
  assert.equal(absent.kind, 'rejected')
  if (absent.kind === 'rejected') assert.equal(absent.reason.kind, 'unavailable')

  const failing = {
    ...service([]),
    interrupt: () => {
      const error = new Error('parent rejected') as Error & { code?: string }
      error.code = 'subagent/unauthorized'
      throw error
    },
  }
  const refused = await new DirectSubagentPort(host(failing)).interrupt({
    parentSessionId: 'session-parent', childSessionId: 'session-child', mode: 'continuable',
  })
  assert.equal(refused.kind, 'rejected')
  if (refused.kind === 'rejected') assert.equal(refused.reason.kind, 'unauthorized')
})

test('interrupt settles an unidentified failure as indeterminate, never a false stop', async () => {
  const failing = {
    ...service([]),
    interrupt: () => { throw new Error('carrier lost') },
  }
  const outcome = await new DirectSubagentPort(host(failing)).interrupt({
    parentSessionId: 'session-parent', childSessionId: 'session-child', mode: 'continuable',
  })
  assert.deepEqual(outcome, { kind: 'indeterminate', message: 'carrier lost' })
})

test('interrupt settles a missing addressed child as a rejected unavailable, not indeterminate', async () => {
  const failing = {
    ...service([]),
    interrupt: () => {
      const error = new Error('child is gone') as Error & { code?: string }
      error.code = 'subagent/not-resumable'
      throw error
    },
  }
  const outcome = await new DirectSubagentPort(host(failing)).interrupt({
    parentSessionId: 'session-parent', childSessionId: 'session-child', mode: 'continuable',
  })
  assert.equal(outcome.kind, 'rejected')
  if (outcome.kind === 'rejected') assert.equal(outcome.reason.kind, 'unavailable')
})
