/**
 * Runner-level tests for the interactive subagent viewer's human prompt
 * delivery seam (subagent-viewer-submit.ts, plan §17; DSH 0.1.5-rc.1):
 * validation, the official `ctx.subagents.prompt(...)` call, requestId
 * minting, and error classification — with pure dependency injection, no
 * TUI surface.
 * @module @xmoon76/dsh-pi-tui/subagent-viewer-submit.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  classifySubagentPromptError,
  classifySubagentPromptSettlement,
} from '../../src/runtime/subagent-outcome.ts'
import {
  resolveSubagentSettleTarget,
  subagentPromptDisposition,
  viewerCanonicalizeScope,
  type SubagentSettleViewerState,
} from '../../src/app/surface/viewer-submission.ts'
import {
  submitSubagentPrompt,
  type SubagentPromptService,
  type SubagentViewerSubmitDeps,
} from '../../src/runtime/direct/subagent-direct.ts'
import type {
  SubagentPromptContentPart,
  SubagentViewerSubmitRequest,
} from '../../src/runtime/subagent-port.ts'

const request: SubagentViewerSubmitRequest = {
  parentSessionId: 'session-parent',
  childSessionId: 'session-child',
  delivery: 'queue',
  content: [{ type: 'text', text: 'focus on cancellation races' }],
}

function deps(overrides: Partial<SubagentViewerSubmitDeps> = {}): SubagentViewerSubmitDeps {
  return {
    subagents: () => undefined,
    makeSignal: () => new AbortController().signal,
    mintRequestId: () => `request-${Math.random()}`,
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
      calls.push({
        requestId: payload.requestId,
        childSessionId: payload.childSessionId,
        delivery: payload.delivery,
        content: payload.content,
        clientTimeZone: payload.clientTimeZone,
        signal,
      })
      return { messageId: `inbox-${payload.childSessionId}-1` }
    },
  }
}

test('delivers through the official prompt call with the official request vocabulary', async () => {
  const calls: RecordedCall[] = []
  const signal = new AbortController().signal
  const outcome = await submitSubagentPrompt(request, deps({
    subagents: () => service(calls),
    makeSignal: () => signal,
    mintRequestId: () => 'minted-request-id',
  }))
  assert.equal(outcome.kind, 'ok')
  if (outcome.kind === 'ok') assert.equal(outcome.messageId, 'inbox-session-child-1')
  assert.equal(calls.length, 1, 'prompt called exactly once')
  assert.equal(calls[0]!.requestId, 'minted-request-id', 'the caller-minted id is persisted on the call')
  assert.equal(calls[0]!.childSessionId, 'session-child')
  assert.equal('parentSessionId' in calls[0]!, false,
    'the viewer parent relation never crosses the rc.2 official request boundary')
  assert.equal('mode' in calls[0]!, false, 'the rc.1 continuable discriminator no longer exists on the wire')
  assert.equal(calls[0]!.delivery, 'queue', 'viewer prompts are distinct FIFO continuation turns')
  assert.deepEqual(calls[0]!.content, request.content)
  assert.equal(calls[0]!.signal, signal, 'the caller-owned signal is forwarded to the official call')
})





test('classifies the official RemoteError vocabulary into the stable reason set', () => {
  const cases: Array<[string, string]> = [
    ['subagent/parent-unavailable', 'parent-unavailable'],
    ['subagent/not-resumable', 'stale-child'],
    ['subagent/not-found', 'stale-child'],
    ['subagent/catalog-diagnostic', 'stale-child'],
    ['subagent/unauthorized', 'unauthorized'],
    ['subagent/delivery-unavailable', 'unavailable'],
    ['subagent/projections-unavailable', 'unavailable'],
    ['gateway/cancelled', 'cancelled'],
    ['subagent/invalid-time-zone', 'error'],
    ['subagent/attachment-invalid', 'error'],
    ['gateway/bad-request', 'error'],
    ['gateway/internal', 'error'],
  ]
  for (const [code, kind] of cases) {
    const reason = classifySubagentPromptError(makeError(code))
    assert.equal(reason.kind, kind, `code ${code}`)
  }
})

test('classifies cancellation before inbox acceptance as cancelled (message never owned by the child)', () => {
  const reason = classifySubagentPromptError(Object.assign(new Error('aborted'), { name: 'AbortError' }))
  assert.deepEqual(reason, { kind: 'cancelled' })
})

test('the OLD SubagentError vocabulary is NOT interpreted anymore', () => {
  // The current DSH contract replaced the internal NOT_RESUMABLE/DRAINING/…
  // codes with the RemoteError vocabulary; reading the old codes again would silently
  // misclassify a future Host failure — they must fall through to `error`.
  for (const code of ['NOT_RESUMABLE', 'UNAUTHORIZED', 'PARENT_UNAVAILABLE', 'DRAINING', 'ACTIVATION_CLOSING']) {
    const reason = classifySubagentPromptError(makeError(code))
    assert.equal(reason.kind, 'error', `legacy code ${code} must not be classified`)
  }
})


test('an unexpected throw after dispatch is indeterminate, never a false "not sent"', async () => {
  const outcome = await submitSubagentPrompt(request, deps({
    subagents: () => ({
      prompt: async () => { throw new Error('boom') },
    }),
  }))
  assert.deepEqual(outcome, { kind: 'indeterminate', message: 'boom' })
})

test('a gateway/internal carrier failure after dispatch is indeterminate, not rejected', async () => {
  const outcome = await submitSubagentPrompt(request, deps({
    subagents: () => ({
      prompt: async () => { throw makeError('gateway/internal') },
    }),
  }))
  assert.equal(outcome.kind, 'indeterminate')
  assert.equal(outcome.kind === 'indeterminate' ? outcome.message : undefined, 'remote error: gateway/internal')
})

test('subagentPromptDisposition never restores an indeterminate delivery', () => {
  assert.deepEqual(subagentPromptDisposition({ kind: 'ok', messageId: 'm' }), { kind: 'sent' })
  assert.deepEqual(subagentPromptDisposition({ kind: 'indeterminate', message: 'carrier reset' }), { kind: 'uncertain' })
  assert.deepEqual(subagentPromptDisposition({ kind: 'rejected', reason: { kind: 'cancelled' } }), { kind: 'cancelled' })
  assert.deepEqual(
    subagentPromptDisposition({ kind: 'rejected', reason: { kind: 'parent-unavailable' } }),
    { kind: 'rejected', reason: { kind: 'parent-unavailable' } },
  )
})

test('a structured admission refusal settles rejected, never indeterminate', () => {
  const cases: Array<[string, string]> = [
    ['subagent/not-found', 'stale-child'],
    ['subagent/catalog-diagnostic', 'stale-child'],
    ['subagent/projections-unavailable', 'unavailable'],
    ['subagent/attachment-invalid', 'error'],
    ['subagent/invalid-time-zone', 'error'],
    ['gateway/bad-request', 'error'],
  ]
  for (const [code, kind] of cases) {
    const settlement = classifySubagentPromptSettlement(makeError(code))
    assert.equal(settlement.kind, 'rejected', `code ${code} must be a proven refusal`)
    if (settlement.kind === 'rejected') assert.equal(settlement.reason.kind, kind, `code ${code}`)
  }
})

test('gateway/internal, post-invocation/unknown gateway, or code-less failures settle indeterminate', () => {
  assert.equal(classifySubagentPromptSettlement(makeError('gateway/internal')).kind, 'indeterminate')
  assert.equal(classifySubagentPromptSettlement(new Error('boom')).kind, 'indeterminate')
})

test('gateway pre-invocation refusals are rejected, post-invocation stays indeterminate', () => {
  // Pinned Gateway raises these strictly before the business method runs.
  assert.equal(classifySubagentPromptSettlement(makeError('gateway/invocation-unavailable')).kind, 'rejected')
  assert.equal(classifySubagentPromptSettlement(makeError('gateway/service-unavailable')).kind, 'rejected')
  // `gateway/result-invalid` is raised after the method returned, and an
  // unknown future gateway code is never assumed to be a refusal.
  assert.equal(classifySubagentPromptSettlement(makeError('gateway/result-invalid')).kind, 'indeterminate')
  assert.equal(classifySubagentPromptSettlement(makeError('gateway/unknown-future-code')).kind, 'indeterminate')
})

test('a pre-dispatch canonicalization failure is rejected, never indeterminate', async () => {
  const outcome = await submitSubagentPrompt(request, deps({
    subagents: () => service([]),
    canonicalizeText: () => { throw new Error('mention expansion failed') },
  }))
  assert.deepEqual(outcome, { kind: 'rejected', reason: { kind: 'error', message: 'mention expansion failed' } })
})

test('a pre-dispatch request-identity mint failure is rejected, never indeterminate', async () => {
  const outcome = await submitSubagentPrompt(request, deps({
    subagents: () => service([]),
    mintRequestId: () => { throw new Error('mint failed') },
  }))
  assert.deepEqual(outcome, { kind: 'rejected', reason: { kind: 'error', message: 'mint failed' } })
})


test('a cancelled follow-up samples no zone', async () => {
  const calls: RecordedCall[] = []
  const controller = new AbortController()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let samples = 0
  const pending = submitSubagentPrompt(request, deps({
    subagents: () => service(calls),
    makeSignal: () => controller.signal,
    canonicalizeText: async text => { entered.resolve(); await release.promise; return text },
    clientTimeZone: () => { samples += 1; return 'Europe/Paris' },
  }))
  await entered.promise
  controller.abort()
  release.resolve()
  const outcome = await pending
  assert.deepEqual(outcome, { kind: 'rejected', reason: { kind: 'cancelled' } })
  assert.equal(samples, 0, 'a stale send never samples the request zone')
  assert.equal(calls.length, 0)
})


function makeError(code: string): Error {
  return Object.assign(new Error(`remote error: ${code}`), { code })
}

// ── settle target resolution (plan §12: the current/stale split) ──────────

const settleView = (overrides: Partial<SubagentSettleViewerState> = {}): SubagentSettleViewerState => ({
  viewingChildId: 'session-child',
  viewingLabel: 'research',
  viewingParentSessionId: 'session-parent',
  viewerGenerationAtSend: 3,
  viewerGenerationNow: 3,
  liveParentSessionId: 'session-parent',
  ...overrides,
})

test('a settle is CURRENT only while the SAME viewer session is unchanged', () => {
  assert.deepEqual(resolveSubagentSettleTarget(request, settleView()),
    { kind: 'current', label: 'research' })
})

test('a close → REOPEN of the SAME child is STALE (the generation moved)', () => {
  // The exact round-2 scenario: the viewer was closed and reopened for the
  // same child id while the send was in flight — the new viewer session
  // must not be touched by the old send's settle.
  assert.deepEqual(resolveSubagentSettleTarget(request, settleView({
    viewerGenerationNow: 5,
  })), { kind: 'stale' })
})

test('a child switch is STALE even when the new child is the same id via another parent', () => {
  assert.deepEqual(resolveSubagentSettleTarget(request, settleView({
    viewingChildId: 'session-other',
  })), { kind: 'stale' })
  assert.deepEqual(resolveSubagentSettleTarget(request, settleView({
    viewingParentSessionId: 'session-other-parent',
  })), { kind: 'stale' })
})

test('a parent session switch at settle time is STALE', () => {
  assert.deepEqual(resolveSubagentSettleTarget(request, settleView({
    liveParentSessionId: 'session-other',
  })), { kind: 'stale' })
  assert.deepEqual(resolveSubagentSettleTarget(request, settleView({
    liveParentSessionId: undefined,
  })), { kind: 'stale' })
})

test('a closed viewer (no viewing child) is STALE', () => {
  assert.deepEqual(resolveSubagentSettleTarget(request, settleView({
    viewingChildId: undefined,
    viewingLabel: undefined,
    viewingParentSessionId: undefined,
  })), { kind: 'stale' })
})

test('review: the canonicalize scope is the VIEWED CHILD Session, never the parent and never a cwd', () => {
  // The child may have been born in another workspace: the seam addresses the
  // CHILD's Session identity when known; an unknown cold child falls back to
  // the live parent Session. No Client cwd is ever promoted to a Host scope.
  assert.deepEqual(
    viewerCanonicalizeScope('session-child', 'session-parent'),
    { kind: 'session', sessionId: 'session-child' },
    'a known child Session is the scope (parent identity is irrelevant)',
  )
  assert.deepEqual(
    viewerCanonicalizeScope(undefined, 'session-parent'),
    { kind: 'session', sessionId: 'session-parent' },
    'an unknown cold-child identity falls back to the live parent',
  )
  assert.deepEqual(
    viewerCanonicalizeScope(undefined, undefined),
    { kind: 'session', sessionId: '' },
    'a sessionless fallback stays fail-closed',
  )
})

test('image parts are forwarded VERBATIM (the Host admits them; the TUI never rewrites them)', async () => {
  // The DTO mirrors the official PromptContentPart vocabulary: an image
  // part rides through untouched — no canonicalization, no rewriting —
  // while a text part in the same prompt still canonicalizes.
  const calls: RecordedCall[] = []
  const outcome = await submitSubagentPrompt(
    {
      parentSessionId: request.parentSessionId,
      childSessionId: request.childSessionId,
      delivery: 'queue',
      content: [
        { type: 'text', text: 'review @src/foo.ts' },
        { type: 'image', mediaType: 'image/png', data: 'aGVsbG8=', name: 'shot.png' },
      ],
    },
    deps({
      subagents: () => service(calls),
      canonicalizeText: (text) => text.replace('@src/foo.ts', '@/home/xmoon/project/src/foo.ts'),
    }),
  )
  assert.equal(outcome.kind, 'ok')
  assert.deepEqual(calls[0]!.content, [
    { type: 'text', text: 'review @/home/xmoon/project/src/foo.ts' },
    { type: 'image', mediaType: 'image/png', data: 'aGVsbG8=', name: 'shot.png' },
  ], 'text canonicalizes, the image part is forwarded verbatim')
})
