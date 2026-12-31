/**
 * Contract tests for the D2.2 Remote subagent port: continuation prompts use the
 * rc.2 official `subagents.prompt` request (child address only, fresh pre-call
 * identity) and interruption uses `interruptByUser` on the exact child. The
 * viewer's parent relation stays a Client currentness fact and never appears on
 * the official request.
 * @module @xmoon76/dsh-pi-tui/remote-subagent-port.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  RemoteSubagentPort,
  type RemoteSubagentPromptRequest,
  type RemoteSubagentSource,
} from '../../../src/runtime/remote/subagent-remote.ts'
import type { SubagentPromptContext } from '../../../src/runtime/subagent-port.ts'

interface PromptCall {
  readonly request: RemoteSubagentPromptRequest
  readonly signal: AbortSignal | undefined
}

interface SelectModelCall {
  readonly request: {
    readonly childSessionId: string
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  }
  readonly signal: AbortSignal | undefined
}

interface Harness {
  readonly port: RemoteSubagentPort
  readonly promptCalls: PromptCall[]
  readonly interruptCalls: { child: string }[]
  readonly selectModelCalls: SelectModelCall[]
  setPromptResult(result: { ok: true; value: { messageId: unknown } } | { ok: false; error: unknown }): void
  setInterruptResult(result: { ok: true; value: { accepted: true } } | { ok: false; error: unknown }): void
  setSelectModelResult(result: { ok: true; value: { selected: unknown } } | { ok: false; error: unknown }): void
  setSelectModelHandler(handler: RemoteSubagentSource['selectModelByUser'] | undefined): void
  setGeneration(generation: { readonly id: number } | undefined): void
  setPromptThrows(error: unknown): void
}

function harness(
  archiveEligibility?: (sessionId: string) => import('../../../src/runtime/session-workspace-facts-port.ts').SessionArchiveEligibility,
  options: {
    readonly selectModelByUser?: RemoteSubagentSource['selectModelByUser']
    readonly omitArchiveEligibility?: boolean
  } = {},
): Harness {
  const promptCalls: PromptCall[] = []
  const interruptCalls: { child: string }[] = []
  const selectModelCalls: SelectModelCall[] = []
  let generation: { readonly id: number } | undefined = { id: 1 }
  let selectModelHandler = options.selectModelByUser
  let selectModelResult: { ok: true; value: { selected: unknown } } | { ok: false; error: unknown } = {
    ok: true,
    value: { selected: { provider: 'p', model: 'm' } },
  }
  let promptResult: { ok: true; value: { messageId: unknown } } | { ok: false; error: unknown } = {
    ok: true,
    value: { messageId: 'msg-1' },
  }
  let promptThrows: unknown
  let interruptResult: { ok: true; value: { accepted: true } } | { ok: false; error: unknown } = {
    ok: true,
    value: { accepted: true },
  }
  const source: RemoteSubagentSource = {
    prompt: async (request, signal) => {
      promptCalls.push({ request, signal })
      if (promptThrows !== undefined) throw promptThrows
      return promptResult
    },
    interruptByUser: async child => {
      interruptCalls.push({ child })
      return interruptResult
    },
    selectModelByUser: async (request, signal) => {
      selectModelCalls.push({ request, signal })
      if (selectModelHandler !== undefined) return await selectModelHandler(request, signal)
      return selectModelResult as Awaited<ReturnType<RemoteSubagentSource['selectModelByUser']>>
    },
  }
  const generationSource = {
    getSnapshot: () => generation,
    subscribe: () => () => {},
  }
  return {
    port: new RemoteSubagentPort(
      source,
      options.omitArchiveEligibility === true ? undefined : (archiveEligibility ?? (() => 'current')),
      generationSource,
    ),
    promptCalls,
    interruptCalls,
    selectModelCalls,
    setPromptResult: value => { promptResult = value },
    setInterruptResult: value => { interruptResult = value },
    setSelectModelResult: value => { selectModelResult = value },
    setSelectModelHandler: value => { selectModelHandler = value },
    setGeneration: value => { generation = value },
    setPromptThrows: value => { promptThrows = value },
  }
}

function context(overrides: Partial<SubagentPromptContext> = {}): SubagentPromptContext {
  return {
    makeSignal: () => new AbortController().signal,
    clientTimeZone: () => 'Asia/Shanghai',
    ...overrides,
  }
}


test('a continuation prompt carries only the rc.2 request vocabulary, never a parent claim', async () => {
  const h = harness()
  const outcome = await h.port.prompt(
    { parentSessionId: 'parent-1', childSessionId: 'child-1', delivery: 'queue', content: [{ type: 'text', text: 'hello' }] },
    context(),
  )
  assert.deepEqual(outcome, { kind: 'ok', messageId: 'msg-1' })
  assert.equal(h.promptCalls.length, 1)
  const request = h.promptCalls[0]!.request
  assert.equal(request.childSessionId, 'child-1')
  assert.equal(request.delivery, 'queue')
  assert.equal('parentSessionId' in request, false,
    'the viewer parent relation is Client currentness, not an official request field')
  assert.equal('mode' in request, false, 'the rc.1 continuable discriminator no longer exists on the wire')
})

test('an archived child or its real ancestor is rejected before the official prompt dispatch', async () => {
  for (const archived of ['parent-1', 'child-1']) {
    const h = harness(id => (id === archived ? 'archived' : 'current'))
    const outcome = await h.port.prompt(
      { parentSessionId: 'parent-1', childSessionId: 'child-1', delivery: 'queue', content: [{ type: 'text', text: 'hello' }] },
      context(),
    )
    assert.deepEqual(outcome, { kind: 'rejected', reason: { kind: 'archived', reason: 'archived' } }, `${archived} archived`)
    assert.deepEqual(h.promptCalls, [], 'nothing reaches the official child inbox')
  }
  const unknown = harness(() => 'unknown')
  assert.deepEqual(
    await unknown.port.prompt(
      { parentSessionId: 'parent-1', childSessionId: 'child-1', delivery: 'queue', content: [{ type: 'text', text: 'hello' }] },
      context(),
    ),
    { kind: 'rejected', reason: { kind: 'archived', reason: 'unknown' } },
    'an unprovable archive state fails closed too, carrying its REAL reason',
  )
  const current = harness(() => 'current')
  assert.equal((await current.port.prompt(
    { parentSessionId: 'parent-1', childSessionId: 'child-1', delivery: 'queue', content: [{ type: 'text', text: 'hello' }] },
    context(),
  )).kind, 'ok')
})

test('a missing archiveEligibility capability fails closed as unknown before prompt dispatch', async () => {
  const h = harness(undefined, { omitArchiveEligibility: true })
  const outcome = await h.port.prompt(
    { parentSessionId: 'parent-1', childSessionId: 'child-1', delivery: 'queue', content: [{ type: 'text', text: 'hello' }] },
    context(),
  )
  assert.deepEqual(outcome, { kind: 'rejected', reason: { kind: 'archived', reason: 'unknown' } })
  assert.deepEqual(h.promptCalls, [], 'a missing archive fact never reaches the official child inbox')
})

test('each human submit mints a fresh pre-call request identity', async () => {
  const h = harness()
  const request = { parentSessionId: 'parent-1', childSessionId: 'child-1', delivery: 'steer' as const, content: [{ type: 'text' as const, text: 'again' }] }
  await h.port.prompt(request, context())
  await h.port.prompt(request, context())
  assert.equal(h.promptCalls.length, 2)
  assert.notEqual(h.promptCalls[0]?.request.requestId, h.promptCalls[1]?.request.requestId)
  assert.equal(h.promptCalls[0]?.request.delivery, 'steer')
})

test('viewer text is canonicalized against the child scope before delivery', async () => {
  const h = harness()
  await h.port.prompt(
    { parentSessionId: 'p', childSessionId: 'c', delivery: 'queue', content: [{ type: 'text', text: '@src/foo.ts' }] },
    context({ canonicalizeText: text => `/child/root/${text}` }),
  )
  assert.deepEqual(h.promptCalls[0]?.request.content, [{ type: 'text', text: '/child/root/@src/foo.ts' }])
})

test('carries the Client-local request zone sampled once into the generated request', async () => {
  const h = harness()
  let samples = 0
  const outcome = await h.port.prompt(
    { parentSessionId: 'p', childSessionId: 'c', delivery: 'queue', content: [{ type: 'text', text: 'x' }] },
    context({ clientTimeZone: () => { samples += 1; return 'Europe/Paris' } }),
  )
  assert.equal(outcome.kind, 'ok')
  assert.equal(samples, 1, 'the zone is sampled exactly once per delivery')
  assert.equal(h.promptCalls[0]?.request.clientTimeZone, 'Europe/Paris',
    'the sampled zone rides the official generated subagents.prompt request')
})

test('a pre-call cancellation samples no zone and dispatches nothing', async () => {
  const h = harness()
  const controller = new AbortController()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let samples = 0
  const pending = h.port.prompt(
    { parentSessionId: 'p', childSessionId: 'c', delivery: 'queue', content: [{ type: 'text', text: 'x' }] },
    context({
      makeSignal: () => controller.signal,
      canonicalizeText: async text => { entered.resolve(); await release.promise; return text },
      clientTimeZone: () => { samples += 1; return 'Europe/Paris' },
    }),
  )
  await entered.promise
  controller.abort()
  release.resolve()
  const outcome = await pending
  assert.deepEqual(outcome, { kind: 'rejected', reason: { kind: 'cancelled' } })
  assert.equal(samples, 0, 'a cancelled send never samples the request zone')
  assert.equal(h.promptCalls.length, 0)
})

test('an unsamplable zone is a pre-dispatch refusal, never an indeterminate delivery', async () => {
  const h = harness()
  const outcome = await h.port.prompt(
    { parentSessionId: 'p', childSessionId: 'c', delivery: 'queue', content: [{ type: 'text', text: 'x' }] },
    context({ clientTimeZone: () => { throw new Error('the TUI process reports no time zone') } }),
  )
  assert.deepEqual(outcome, {
    kind: 'rejected',
    reason: { kind: 'error', message: 'the TUI process reports no time zone' },
  })
  assert.equal(h.promptCalls.length, 0, 'the generated Remote was never invoked')
})


test('a not-resumable child refusal is classified without a false sent state', async () => {
  const h = harness()
  h.setPromptResult({ ok: false, error: new RemoteError('subagent/not-resumable', 'gone', { childSessionId: 'c' as SessionId }) })
  const outcome = await h.port.prompt(
    { parentSessionId: 'p', childSessionId: 'c', delivery: 'queue', content: [{ type: 'text', text: 'x' }] },
    context(),
  )
  assert.deepEqual(outcome, { kind: 'rejected', reason: { kind: 'stale-child' } })
})


test('a deep descendant interrupt addresses its actual durable child id', async () => {
  const h = harness()
  assert.deepEqual(await h.port.interrupt({ parentSessionId: 'mid-parent', childSessionId: 'deep-child', mode: 'continuable' }), { kind: 'committed' })
  assert.deepEqual(h.interruptCalls, [{ child: 'deep-child' }])
})

test('an unauthorized interrupt is rejected and never reported as stopped', async () => {
  const h = harness()
  h.setInterruptResult({ ok: false, error: new RemoteError('subagent/unauthorized', 'not yours', { childSessionId: 'child-1' as SessionId }) })
  const outcome = await h.port.interrupt({ parentSessionId: 'p', childSessionId: 'child-1', mode: 'continuable' })
  assert.equal(outcome.kind, 'rejected')
  assert.equal(outcome.kind === 'rejected' ? outcome.reason.kind : undefined, 'unauthorized')
})


test('a plain wire interrupt failure keeps its human message, not [object Object]', async () => {
  const h = harness()
  h.setInterruptResult({ ok: false, error: { code: 'subagent/not-resumable', message: 'child is gone' } })
  const outcome = await h.port.interrupt({ parentSessionId: 'p', childSessionId: 'c', mode: 'continuable' })
  assert.equal(outcome.kind, 'rejected')
  assert.deepEqual(outcome.kind === 'rejected' ? outcome.reason : undefined, {
    kind: 'unavailable',
    message: 'child is gone',
  })
})

test('a plain wire prompt carrier failure is indeterminate with its human message preserved', async () => {
  const h = harness()
  h.setPromptResult({ ok: false, error: { code: 'gateway/internal', message: 'carrier reset' } })
  const outcome = await h.port.prompt(
    { parentSessionId: 'p', childSessionId: 'c', delivery: 'queue', content: [{ type: 'text', text: 'x' }] },
    context(),
  )
  // The child may already own the message; never a proven "not sent".
  assert.deepEqual(outcome, { kind: 'indeterminate', message: 'carrier reset' })
})

test('a pre-dispatch canonicalization failure is rejected, never indeterminate', async () => {
  const h = harness()
  const outcome = await h.port.prompt(
    { parentSessionId: 'p', childSessionId: 'c', delivery: 'queue', content: [{ type: 'text', text: '@a' }] },
    context({ canonicalizeText: () => { throw new Error('mention failed') } }),
  )
  assert.deepEqual(outcome, { kind: 'rejected', reason: { kind: 'error', message: 'mention failed' } })
  assert.equal(h.promptCalls.length, 0, 'prompt must not be called after a preparation failure')
})


test('a prompt assembly fault propagates instead of becoming indeterminate', async () => {
  const h = harness()
  h.setPromptThrows(new Error('assembly fault'))
  // The generated Remote resolves carrier failures into RemoteResult; only an
  // assembly/programming defect rejects, and that must stay visible.
  await assert.rejects(
    () => h.port.prompt(
      { parentSessionId: 'p', childSessionId: 'c', delivery: 'queue', content: [{ type: 'text', text: 'x' }] },
      context(),
    ),
    /assembly fault/,
  )
})

test('a carrier failure on interrupt is indeterminate and never a false stop', async () => {
  const h = harness()
  h.setInterruptResult({ ok: false, error: { code: 'gateway/internal', message: 'carrier reset' } })
  const outcome = await h.port.interrupt({ parentSessionId: 'p', childSessionId: 'c', mode: 'continuable' })
  assert.deepEqual(outcome, { kind: 'indeterminate', message: 'carrier reset' })
})

test('interrupt separates a pre-invocation gateway refusal from a post-invocation result failure', async () => {
  const h = harness()
  h.setInterruptResult({ ok: false, error: { code: 'gateway/invocation-unavailable', message: 'no active method' } })
  assert.deepEqual(
    await h.port.interrupt({ parentSessionId: 'p', childSessionId: 'c', mode: 'continuable' }),
    { kind: 'rejected', reason: { kind: 'error', message: 'no active method' } },
  )
  h.setInterruptResult({ ok: false, error: { code: 'gateway/result-invalid', message: 'bad result' } })
  assert.deepEqual(
    await h.port.interrupt({ parentSessionId: 'p', childSessionId: 'c', mode: 'continuable' }),
    { kind: 'indeterminate', message: 'bad result' },
  )
})

test('an unexpected prompt rejection keeps a proven domain refusal as rejected', async () => {
  const h = harness()
  h.setPromptResult({ ok: false, error: { code: 'subagent/delivery-unavailable', message: 'busy child' } })
  const outcome = await h.port.prompt(
    { parentSessionId: 'p', childSessionId: 'c', delivery: 'queue', content: [{ type: 'text', text: 'x' }] },
    context(),
  )
  assert.deepEqual(outcome, { kind: 'rejected', reason: { kind: 'unavailable' } })
})

test('selectModel dispatches the official selectModelByUser request and returns the normalized selection', async () => {
  const h = harness()
  const outcome = await h.port.selectModel({
    childSessionId: 'child-1',
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high',
  })
  assert.deepEqual(outcome, {
    ownership: 'current',
    outcome: { kind: 'committed', value: { provider: 'p', model: 'm' } },
  })
  assert.equal(h.selectModelCalls.length, 1)
  assert.deepEqual(h.selectModelCalls[0]!.request, {
    childSessionId: 'child-1',
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high',
  })
  const withoutEffort = await h.port.selectModel({ childSessionId: 'child-2', provider: 'p', model: 'm' })
  assert.equal(withoutEffort.outcome.kind, 'committed')
  assert.equal('reasoningEffort' in h.selectModelCalls[1]!.request, false)
})

test('selectModel keeps exact proven refusals rejected and everything else indeterminate', async () => {
  const rejected = [
    'gateway/bad-request',
    'subagent/not-resumable',
    'subagent/unauthorized',
    'subagent/model-unavailable',
    'subagent/model-selection-unavailable',
    'gateway/service-unavailable',
  ]
  for (const code of rejected) {
    const h = harness()
    h.setSelectModelResult({ ok: false, error: { code, message: `refused ${code}` } })
    const result = await h.port.selectModel({ childSessionId: 'child-1', provider: 'p', model: 'm' })
    assert.equal(result.ownership, 'current')
    assert.equal(result.outcome.kind, 'rejected', `${code} must be rejected`)
    if (result.outcome.kind === 'rejected') assert.equal(result.outcome.error.code, code)
  }
  const indeterminate = [
    'subagent/model-selection-unconfirmed',
    'gateway/cancelled',
    'gateway/internal',
    'gateway/result-invalid',
    'unexpected/code',
  ]
  for (const code of indeterminate) {
    const h = harness()
    h.setSelectModelResult({ ok: false, error: { code, message: `ambiguous ${code}` } })
    const result = await h.port.selectModel({ childSessionId: 'child-1', provider: 'p', model: 'm' })
    assert.equal(result.ownership, 'current')
    assert.equal(result.outcome.kind, 'indeterminate', `${code} must remain indeterminate`)
    if (result.outcome.kind === 'indeterminate') assert.equal(result.outcome.error.code, code)
  }

  const thrown = harness(undefined, {
    selectModelByUser: async () => { throw new Error('transport closed') },
  })
  const transport = await thrown.port.selectModel({ childSessionId: 'child-1', provider: 'p', model: 'm' })
  assert.equal(transport.outcome.kind, 'indeterminate')
  assert.match(transport.outcome.kind === 'indeterminate' ? transport.outcome.error.message : '', /transport closed/u)

  for (const selected of [
    { provider: '', model: 'm' },
    { provider: 'p', model: '' },
    { provider: 'p', model: 'm', reasoningEffort: null },
    { provider: 'p', model: 'm', reasoningEffort: '' },
    null,
  ]) {
    const malformed = harness()
    malformed.setSelectModelResult({ ok: true, value: { selected } })
    const result = await malformed.port.selectModel({ childSessionId: 'child-1', provider: 'p', model: 'm' })
    assert.equal(result.outcome.kind, 'indeterminate', 'a malformed success payload is never fabricated as committed')
    if (result.outcome.kind === 'indeterminate') assert.equal(result.outcome.error.code, 'subagent/model-result-invalid')
  }
})

test('selectModel refuses pre-dispatch abort/disconnect and fences per-child overlapping ownership', async () => {
  const aborted = harness()
  const controller = new AbortController()
  controller.abort()
  const cancelled = await aborted.port.selectModel(
    { childSessionId: 'child-1', provider: 'p', model: 'm' },
    controller.signal,
  )
  assert.deepEqual(cancelled, { ownership: 'current', outcome: { kind: 'cancelled' } })
  assert.equal(aborted.selectModelCalls.length, 0)

  const disconnected = harness()
  disconnected.setGeneration(undefined)
  const notSent = await disconnected.port.selectModel({ childSessionId: 'child-1', provider: 'p', model: 'm' })
  assert.deepEqual(notSent, { ownership: 'current', outcome: { kind: 'cancelled' } })
  assert.equal(disconnected.selectModelCalls.length, 0)

  const first = Promise.withResolvers<{ ok: true; value: { selected: { provider: string; model: string } } }>()
  const second = Promise.withResolvers<{ ok: true; value: { selected: { provider: string; model: string } } }>()
  let call = 0
  const h = harness(undefined, {
    selectModelByUser: async () => (++call === 1 ? first.promise : second.promise),
  })
  const p1 = h.port.selectModel({ childSessionId: 'child-A', provider: 'p', model: 'm1' })
  const p2 = h.port.selectModel({ childSessionId: 'child-A', provider: 'p', model: 'm2' })
  second.resolve({ ok: true, value: { selected: { provider: 'p', model: 'm2' } } })
  const r2 = await p2
  assert.equal(r2.ownership, 'current')
  assert.equal(r2.outcome.kind, 'committed')
  first.resolve({ ok: true, value: { selected: { provider: 'p', model: 'm1' } } })
  const r1 = await p1
  assert.equal(r1.ownership, 'superseded', 'an older same-child switch loses local ownership')
  assert.equal(r1.outcome.kind, 'committed', 'the committed settlement remains observable')
})

test('per-child model selection epochs leave a different child in flight current', async () => {
  interface SelectedResult { readonly ok: true; readonly value: { readonly selected: { readonly provider: string; readonly model: string } } }
  const firstA = Promise.withResolvers<SelectedResult>()
  const childB = Promise.withResolvers<SelectedResult>()
  const secondA = Promise.withResolvers<SelectedResult>()
  const pending = [firstA, childB, secondA]
  let call = 0
  const h = harness(undefined, {
    selectModelByUser: async () => await pending[call++]!.promise,
  })
  const a1 = h.port.selectModel({ childSessionId: 'child-A', provider: 'p', model: 'mA1' })
  const b = h.port.selectModel({ childSessionId: 'child-B', provider: 'p', model: 'mB' })
  const a2 = h.port.selectModel({ childSessionId: 'child-A', provider: 'p', model: 'mA2' })
  childB.resolve({ ok: true, value: { selected: { provider: 'p', model: 'mB' } } })
  const rb = await b
  assert.equal(rb.ownership, 'current', 'child B is not superseded by child A switches')
  assert.equal(rb.outcome.kind, 'committed')
  firstA.resolve({ ok: true, value: { selected: { provider: 'p', model: 'mA1' } } })
  const ra1 = await a1
  assert.equal(ra1.ownership, 'superseded', 'only the newer switch for child A supersedes A1')
  secondA.resolve({ ok: true, value: { selected: { provider: 'p', model: 'mA2' } } })
  const ra2 = await a2
  assert.equal(ra2.ownership, 'current')
  assert.equal(ra2.outcome.kind, 'committed')
})
