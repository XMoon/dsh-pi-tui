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
import type { SubagentViewerSubmitRequest } from '../../src/runtime/subagent-port.ts'

const request: SubagentViewerSubmitRequest = {
  parentSessionId: 'session-parent',
  childSessionId: 'session-child',
  delivery: 'queue',
  content: [{ type: 'text', text: 'focus on cancellation races' }],
}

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
