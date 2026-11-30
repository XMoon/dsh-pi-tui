/**
 * A3-3 behavior locks for the scope-bound writer admission and the submission
 * runtime's terminal settlement (plan §1.3/§4.3).
 *
 * 1. `SessionRuntime.withWriter(scope, task)` admits SYNCHRONOUSLY: the scope
 *    check and the barrier occupancy happen in the same call stack, so a
 *    transition started immediately after it returns must WAIT for the writer
 *    (the no-yield invariant). A writer arriving after a transition froze is
 *    refused with the barrier's own `TransitionInProgressError` (no retry); a
 *    STALE scope is refused with the dedicated `SessionScopeSupersededError`
 *    BEFORE the task body runs — never the two conflated.
 * 2. The submission runtime turns those two refusals into their DISTINCT
 *    terminal UX (draft restore + ack): a frozen transition restores the draft,
 *    a stale capture takes the stale path, and neither runs the prompt write.
 * 3. The queue-recall state commits on a committed transition and aborts on a
 *    failed one.
 * 4. A3-4: the SUBMISSION-domain writer sections (busy/steer, queue pull-back,
 *    HostCommandPort submission) enter through the submission runtime's
 *    `withWriter`, which delegates to `SessionRuntime.withWriter`; the runner
 *    delegates Writer admission to SessionRuntime, which alone calls the
 *    operation barrier's Writer and narrowly scoped Control entry points.
 * @module @xmoon76/dsh-pi-tui/writer-admission.test
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  bindSessionRuntime,
  type SessionRuntimeDeps,
} from '../../src/app/session/runtime.ts'
import type { SessionOwnershipCore } from '../../src/app/session/ownership-core.ts'
import { SessionScopeSupersededError, type LiveSessionScope } from '../../src/app/session/scope.ts'
import {
  bindSubmissionRuntime,
  deliverBusy,
  executeHostCommandSubmission,
  type HostCommandSubmissionDeps,
  type PromptAttemptHooks,
  type PromptSubmission,
  type SteerSubmissionDeps,
  type SubmissionRuntimeSurface,
} from '../../src/app/submission/runtime.ts'
import { acceptSubmitAck, freshSubmitAckState, settleSubmitAck } from '../../src/app/submission/ack.ts'
import { SessionOperationBarrier, TransitionInProgressError } from '../../src/app/session/operation-barrier.ts'
import { SESSION_WRITER_HELD_GUIDANCE } from '../../src/runtime/remote/write-failure.ts'
import { compositionSource } from '../support/composition-surface.ts'
import { productionSources } from '../support/owner-modules.ts'

const SCOPE = { sessionId: 's1' } as unknown as LiveSessionScope

function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

/** Bind the real session runtime over a bare barrier + a scope predicate. */
function bind(isScopeCurrent: (scope: LiveSessionScope) => boolean) {
  const barrier = new SessionOperationBarrier()
  const runtime = bindSessionRuntime(
    { barrier } as unknown as SessionOwnershipCore,
    { isScopeCurrent } as unknown as SessionRuntimeDeps,
  )
  return { runtime, barrier }
}

test('withWriter admits synchronously: a transition started right after must wait', async () => {
  const { runtime, barrier } = bind(() => true)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let writerInside = false
  const pending = runtime.withWriter(SCOPE, async () => {
    writerInside = true
    await gate
  })
  // The writer is occupied BEFORE the returned promise is awaited — the
  // no-yield admission. A transition started now must wait for it to drain.
  assert.equal(barrier.activeWriters, 1, 'the writer must be occupied synchronously at admission')
  let transitionDone = false
  const transition = barrier.runTransition(async () => { transitionDone = true })
  await flush()
  assert.equal(writerInside, true)
  assert.equal(transitionDone, false, 'the transition must wait for the admitted writer')
  release()
  await pending
  await transition
  assert.equal(transitionDone, true)
})

test('withWriter arriving after a transition froze keeps TransitionInProgressError (no retry)', async () => {
  const { runtime, barrier } = bind(() => true)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  // Freeze the barrier SYNCHRONOUSLY (runTransition flips `frozen` before its
  // first await) and hold the transition open.
  const transition = barrier.runTransition(async () => { await gate })
  let taskRan = false
  await assert.rejects(
    runtime.withWriter(SCOPE, () => { taskRan = true }),
    (error: unknown) => error instanceof TransitionInProgressError,
  )
  assert.equal(taskRan, false, 'a frozen transition must refuse BEFORE the task body')
  release()
  await transition
})

test('withWriter on a stale scope rejects SessionScopeSupersededError and runs NO task body', async () => {
  // The scope predicate answers stale: the captured owner is gone. This is a
  // DIFFERENT signal from a frozen transition and must never be reported as one.
  const { runtime, barrier } = bind(() => false)
  let taskRan = false
  await assert.rejects(
    runtime.withWriter(SCOPE, () => { taskRan = true }),
    (error: unknown) => error instanceof SessionScopeSupersededError
      && !(error instanceof TransitionInProgressError),
  )
  assert.equal(taskRan, false, 'a stale scope must not run the task body')
  assert.equal(barrier.activeWriters, 0, 'a stale admission must not occupy the writer')
})

/** A full recording surface; overrides flip individual behaviors. */
function recordingSurface(overrides: Partial<SubmissionRuntimeSurface>): {
  surface: SubmissionRuntimeSurface
  calls: string[]
} {
  const calls: string[] = []
  const never = (): never => { throw new Error('unexpected surface call') }
  const surface: SubmissionRuntimeSurface = {
    withWriter: async (_scope, task) => task(),
    withPromptAdmission: async (_scope, _line, task) => task(),
    isDisposed: () => false,
    isScopeCurrent: () => true,
    mergeDraftIntoEditor: () => { calls.push("merge"); return true },
    restoreStaleDraftIntoEditor: () => { calls.push("restoreStale"); return "merged-verbatim" },
    consumeDraftAttachments: () => { calls.push('consume') },
    markDispatch: () => { calls.push('dispatch') },
    beginLocalSubmission: () => { calls.push('echo') },
    settleLocalSubmission: () => { calls.push('settleLocal') },
    settleSubmitAck: (reason) => { calls.push(`ack:${reason}`) },
    notify: (message, kind) => { calls.push(`notify:${kind}:${message}`) },
    refuseByTransitionFence: () => { calls.push('fence') },
    prepareMessage: never,
    prompt: never,
    ...overrides,
  }
  return { surface, calls }
}

const SUBMISSION: PromptSubmission = {
  text: 'hello',
  scope: SCOPE,
  requestId: 'request-1',
  ackToken: 7,
  generation: 3,
  echoInstalled: true,
}

test('a frozen transition refuses the prompt write, restores the draft and settles its ack', async () => {
  const { surface, calls } = recordingSurface({
    withWriter: () => Promise.reject(new TransitionInProgressError()),
    withPromptAdmission: () => { throw new Error('the admission must never run') },
  })
  const runtime = bindSubmissionRuntime({ surface })
  await runtime.submitPrompt(SUBMISSION)
  assert.deepEqual(calls, [
    'settleLocal',
    'ack:submit refused by transition fence',
    'fence',
  ], 'the fence refusal settles the echo/ack and restores the draft — never a prompt write')
})

test('a stale scope refused at admission takes the distinct stale path and runs no write', async () => {
  const { surface, calls } = recordingSurface({
    withWriter: () => Promise.reject(new SessionScopeSupersededError()),
    withPromptAdmission: () => { throw new Error('the admission must never run') },
  })
  const runtime = bindSubmissionRuntime({ surface })
  await runtime.submitPrompt(SUBMISSION)
  // PR3-B §7.3 (F2): the stale settle routes through the STALE restore
  // member (which a switch-dropping renderer may suppress); the recording
  // fake keeps the PiTui contract (merged-verbatim ⇒ the retry notice).
  assert.deepEqual(calls, [
    'restoreStale',
    'settleLocal',
    'ack:submit stale',
    `notify:error:the session changed while sending — try again`,
  ], 'a stale capture takes the stale path — never the transition refusal')
})

test('a proven prompt rejection settles structurally inside the writer — restore, ack code, guidance, no throw', async () => {
  // The ordinary prompt must consume `WriteOutcome.rejected` at the submission
  // settlement owner instead of throwing its message: the reserved-submit
  // wrapper then never performs its generic restore and `runOwned.onError`
  // never emits a generic "submission failed" notice.
  const { surface, calls } = recordingSurface({
    prepareMessage: async () => undefined,
    prompt: async () => ({
      kind: 'rejected' as const,
      error: {
        code: 'session/writer-held',
        message: SESSION_WRITER_HELD_GUIDANCE,
        details: { sessionId: 's1' },
      },
    }),
  })
  const runtime = bindSubmissionRuntime({ surface })
  await runtime.submitPrompt(SUBMISSION)
  assert.deepEqual(calls, [
    'dispatch',
    'merge',
    'settleLocal',
    'ack:session write rejected: session/writer-held',
    `notify:error:${SESSION_WRITER_HELD_GUIDANCE}`,
  ], 'the rejection restores intent, settles echo + code-bearing ack, shows the guidance and returns')
  assert.ok(calls.every(call => call !== 'consume'),
    'a refused write never consumes the referenced drafts')
  assert.ok(calls.every(call => !call.includes('try again') && !call.includes('submission failed')),
    'a proven pre-commit refusal is never reported as a stale retry or a generic failure')
})

test('the admitted prompt writer owns the settlement interval — a transition waits through rejection settlement', async () => {
  // DECISION D3: no post-dispatch currentness fence exists because the writer
  // barrier IS the currentness authority for that interval. Prove it with the
  // real `SessionRuntime.withWriter` + `SessionOperationBarrier`: EVERY
  // caller-side settlement step must run while the admitted writer still holds
  // the barrier (`activeWriters === 1`) and BEFORE the waiting transition runs.
  // A broken implementation that released the writer as soon as the prompt
  // outcome resolved and only then restored/acked/notified would fail here.
  const { runtime: sessionRuntime, barrier } = bind(() => true)
  let resolvePrompt!: (outcome: Awaited<ReturnType<SubmissionRuntimeSurface['prompt']>>) => void
  const promptGate = new Promise<Awaited<ReturnType<SubmissionRuntimeSurface['prompt']>>>(resolve => {
    resolvePrompt = resolve
  })
  let transitionDone = false
  /** One settlement step's ordering facts: writer occupancy + transition state. */
  const settlementFacts: string[] = []
  const fact = (label: string): string => `${label}|writers=${barrier.activeWriters}|transitionDone=${transitionDone}`
  const { surface, calls } = recordingSurface({
    withWriter: (scope, task) => sessionRuntime.withWriter(scope, task),
    prepareMessage: async () => undefined,
    prompt: () => promptGate,
    mergeDraftIntoEditor: () => { settlementFacts.push(fact('merge')); calls.push('merge'); return true },
    settleLocalSubmission: () => { settlementFacts.push(fact('settleLocal')); calls.push('settleLocal') },
    settleSubmitAck: (reason) => { settlementFacts.push(fact('ack')); calls.push(`ack:${reason}`) },
    notify: (message, kind) => { settlementFacts.push(fact('notify')); calls.push(`notify:${kind}:${message}`) },
  })
  const runtime = bindSubmissionRuntime({ surface })
  const pending = runtime.submitPrompt(SUBMISSION)
  await flush()
  assert.equal(barrier.activeWriters, 1, 'the prompt writer is admitted across the unresolved outcome')
  const transition = barrier.runTransition(async () => { transitionDone = true })
  await flush()
  assert.equal(transitionDone, false, 'a transition cannot replace the Session while the writer is held')
  resolvePrompt({
    kind: 'rejected',
    error: { code: 'session/writer-held', message: SESSION_WRITER_HELD_GUIDANCE, details: { sessionId: 's1' } },
  })
  await pending
  assert.deepEqual(calls.slice(-4), [
    'merge',
    'settleLocal',
    'ack:session write rejected: session/writer-held',
    `notify:error:${SESSION_WRITER_HELD_GUIDANCE}`,
  ], 'the caller-side settlement completed before the writer released')
  assert.deepEqual(settlementFacts, [
    'merge|writers=1|transitionDone=false',
    'settleLocal|writers=1|transitionDone=false',
    'ack|writers=1|transitionDone=false',
    'notify|writers=1|transitionDone=false',
  ], 'every settlement step ran inside the held writer, before the waiting transition could run')
  await transition
  assert.equal(transitionDone, true, 'the transition may complete only after the settlement finished')
  assert.equal(barrier.activeWriters, 0)
})

test('negative control: an indeterminate prompt result never restores the draft', async () => {
  const { surface, calls } = recordingSurface({
    prepareMessage: async () => undefined,
    prompt: async () => ({
      kind: 'indeterminate' as const,
      error: { code: 'session/write-indeterminate', message: 'the transport failed after dispatch' },
    }),
  })
  const runtime = bindSubmissionRuntime({ surface })
  await runtime.submitPrompt(SUBMISSION)
  assert.deepEqual(calls, [
    'dispatch',
    'settleLocal',
    'ack:session write result indeterminate',
    'notify:error:session write result is indeterminate — do not retry automatically',
  ], 'an unproven post-dispatch result is not restored and not reclassified as a rejection')
})

// ── an ACCEPTED attempt's late terminal settle ────────────────────────────
//
// Regression: Issue #731 — the obsolete T35 `indeterminate` oracle and the
// accepted-terminal submit-ack gap. The plan's AC mapping lives in the PR
// body, not in these titles (docs/guides/testing.md §7 rule 1).
//
// Once the Host accepted the prompt, a late transport failure is an EXECUTION
// problem, not a Composer problem: the draft never comes back, nothing is
// re-sent, and the gesture's temporary submit ack must still reach its own
// tokenized terminal (it can otherwise hang as `Submitting…`/`Queued…`).
// These cases drive the REAL `bindSubmissionRuntime` and fire the acceptance
// through the write's own `onAccepted` callback, never a preset boolean.

interface AckSettle {
  readonly reason: string
  readonly token: number
  readonly terminal: true
}

/** One attempt's hook log: the composer owner sees at most one settlement. */
function attemptRecorder(): { hooks: PromptAttemptHooks; settled: string[] } {
  const settled: string[] = []
  return {
    settled,
    hooks: {
      onAccepted: () => { settled.push('accepted') },
      onRejected: () => { settled.push('rejected') },
      onUnknown: () => { settled.push('unknown') },
    },
  }
}

/** A recording surface whose prompt callback fires the REAL acceptance first. */
function acceptedOutcomeSurface(
  outcome: 'indeterminate' | 'rejected' | 'throw' | 'cancelled' | 'committed',
): {
  surface: SubmissionRuntimeSurface
  calls: string[]
  ackSettles: AckSettle[]
} {
  const ackSettles: AckSettle[] = []
  const { surface, calls } = recordingSurface({
    prepareMessage: async () => undefined,
    prompt: async (_sessionId, _message, options) => {
      options?.onAccepted?.()
      if (outcome === 'throw') throw new Error('writer exploded after acceptance')
      if (outcome === 'indeterminate') {
        return { kind: 'indeterminate' as const, error: { code: 'session/write-indeterminate', message: 'ACK dropped' } }
      }
      if (outcome === 'rejected') {
        return { kind: 'rejected' as const, error: { code: 'session/agent-busy', message: 'busy' } }
      }
      if (outcome === 'cancelled') return { kind: 'cancelled' as const }
      return { kind: 'committed' as const, value: undefined }
    },
    settleSubmitAck: (reason, options) => {
      ackSettles.push({ reason, token: options.token, terminal: options.terminal })
    },
  })
  return { surface, calls, ackSettles }
}

test('early Host acceptance + indeterminate settles this gesture\'s ACK once with no restore or replay', async () => {
  const { surface, calls, ackSettles } = acceptedOutcomeSurface('indeterminate')
  const { hooks, settled } = attemptRecorder()
  let releases = 0
  const runtime = bindSubmissionRuntime({ surface })
  await runtime.submitPrompt(SUBMISSION, { attempt: hooks, releaseReservation: () => { releases += 1 } })
  assert.deepEqual(settled, ['accepted'], 'the acceptance latch is the ONE attempt settlement')
  assert.deepEqual(calls, [
    'dispatch',
    'consume',
  ], 'the accepted gesture consumes once and settles only the temporary ACK — no echo removal, restore or uncertainty notice')
  assert.deepEqual(ackSettles, [{
    reason: 'session write settled after Host acceptance',
    token: SUBMISSION.ackToken,
    terminal: true,
  }], 'the terminal settle carries the ORIGINAL gesture token, never a tokenless clear')
  assert.equal(releases, 1, 'the reservation releases exactly once')
})

test('accepted + late rejected settles the ACK with the gesture token and no restore or notice', async () => {
  const { surface, calls, ackSettles } = acceptedOutcomeSurface('rejected')
  const { hooks, settled } = attemptRecorder()
  const runtime = bindSubmissionRuntime({ surface })
  await runtime.submitPrompt(SUBMISSION, { attempt: hooks, releaseReservation: () => {} })
  assert.deepEqual(settled, ['accepted'], 'an early acceptance wins over the late error')
  assert.deepEqual(calls, [
    'dispatch',
    'consume',
  ], 'the accepted refusal keeps the committed draft gone and shows no refusal notice')
  assert.deepEqual(ackSettles.map(settle => [settle.token, settle.terminal]),
    [[SUBMISSION.ackToken, true]], 'the tokenized terminal ack survives the late refusal')
})

test('accepted + writer throw settles the ACK with the gesture token and no restore or notice', async () => {
  const { surface, calls, ackSettles } = acceptedOutcomeSurface('throw')
  const { hooks, settled } = attemptRecorder()
  const runtime = bindSubmissionRuntime({ surface })
  await runtime.submitPrompt(SUBMISSION, { attempt: hooks, releaseReservation: () => {} })
  assert.deepEqual(settled, ['accepted'], 'the accepted attempt is not re-settled as rejected by the throw')
  assert.deepEqual(calls, [
    'dispatch',
    'consume',
  ], 'the throw path settles only the temporary ACK — the reserved-submit restore never runs')
  assert.deepEqual(ackSettles.map(settle => [settle.token, settle.terminal]),
    [[SUBMISSION.ackToken, true]], 'the catch path owns the same tokenized terminal settle')
})

test('accepted + cancelled keeps its existing echo + ACK settlement', async () => {
  const { surface, calls, ackSettles } = acceptedOutcomeSurface('cancelled')
  const { hooks, settled } = attemptRecorder()
  const runtime = bindSubmissionRuntime({ surface })
  await runtime.submitPrompt(SUBMISSION, { attempt: hooks })
  assert.deepEqual(settled, ['accepted'], 'the acceptance latch already settled the attempt')
  assert.deepEqual(calls, [
    'dispatch',
    'consume',
    'settleLocal',
  ], 'the cancelled-after-acceptance exit keeps its dedicated local echo + ACK settlement')
  assert.deepEqual(ackSettles.map(settle => [settle.token, settle.terminal]),
    [[SUBMISSION.ackToken, true]], 'the existing cancelled settle stays tokenized')
})

test('accepted + committed settles no temporary ACK inside the runtime', async () => {
  // The normal committed path rides the official inbox/user-message/turn-start
  // bridge; an unconditional early ACK settle here would change that feedback
  // timing even though this issue proves nothing wrong with it.
  const { surface, calls, ackSettles } = acceptedOutcomeSurface('committed')
  const { hooks, settled } = attemptRecorder()
  const runtime = bindSubmissionRuntime({ surface })
  await runtime.submitPrompt(SUBMISSION, { attempt: hooks, releaseReservation: () => {} })
  assert.deepEqual(settled, ['accepted'])
  assert.deepEqual(calls, ['dispatch', 'consume'], 'the committed path consumes once and leaves the ACK to its existing event bridge')
  assert.deepEqual(ackSettles, [], 'no unconditional ACK settle was added to the committed path')
})

test('an old gesture\'s accepted+indeterminate settle never clears the newer pending ack row', async () => {
  // The real SubmitAckState + the runtime wiring: gesture A is accepted, then
  // B supersedes its epoch while A's write is still in flight. A's late
  // terminal settle must carry A's token, so the state machine ignores it.
  const ack = freshSubmitAckState()
  const tokenA = acceptSubmitAck(ack, { detail: 'submit', now: 1_000 })
  const tokenB = acceptSubmitAck(ack, { detail: 'queued', now: 1_100 })
  assert.equal(ack.epoch, tokenB)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const settles: number[] = []
  const { surface } = recordingSurface({
    prepareMessage: async () => undefined,
    prompt: async (_sessionId, _message, options) => {
      options?.onAccepted?.()
      await gate
      return { kind: 'indeterminate' as const, error: { code: 'session/write-indeterminate', message: 'ACK dropped' } }
    },
    settleSubmitAck: (reason, options) => {
      settles.push(options.token)
      settleSubmitAck(ack, { now: 2_000, token: options.token })
    },
  })
  const { hooks } = attemptRecorder()
  const runtime = bindSubmissionRuntime({ surface })
  const pending = runtime.submitPrompt({ ...SUBMISSION, ackToken: tokenA }, { attempt: hooks })
  await flush()
  release()
  await pending
  assert.deepEqual(settles, [tokenA], 'the late terminal settle names the ORIGINAL gesture token')
  assert.equal(ack.detail, 'queued', 'the newer gesture still owns the pending row')
})

test('unaccepted + indeterminate keeps the draft, notifies and settles with the token', async () => {
  const ackSettles: AckSettle[] = []
  const { surface, calls } = recordingSurface({
    prepareMessage: async () => undefined,
    prompt: async () => ({ kind: 'indeterminate' as const, error: { code: 'session/write-indeterminate', message: 'carrier lost' } }),
    settleSubmitAck: (reason, options) => {
      ackSettles.push({ reason, token: options.token, terminal: options.terminal })
    },
  })
  const { hooks, settled } = attemptRecorder()
  const runtime = bindSubmissionRuntime({ surface })
  await runtime.submitPrompt(SUBMISSION, { attempt: hooks })
  assert.deepEqual(settled, ['unknown'], 'no acceptance proof means the attempt settles unknown')
  assert.deepEqual(calls, [
    'dispatch',
    'settleLocal',
    'notify:error:session write result is indeterminate — do not retry automatically',
  ], 'the unaccepted result keeps the draft/echo path and its explicit uncertainty notice')
  assert.deepEqual(ackSettles, [{
    reason: 'session write result indeterminate',
    token: SUBMISSION.ackToken,
    terminal: true,
  }], 'the unaccepted path keeps its existing tokenized terminal ACK')
  assert.ok(!calls.includes('consume'), 'an unproven result consumes no attachment')
})

test('negative control: an unsupported prompt result keeps its generic failure path', async () => {
  const { surface } = recordingSurface({
    prepareMessage: async () => undefined,
    prompt: async () => ({ kind: 'unsupported' as const, reason: 'prompt is not supported here' }),
  })
  const runtime = bindSubmissionRuntime({ surface })
  await assert.rejects(runtime.submitPrompt(SUBMISSION), /prompt is not supported here/,
    'only a proven rejection is settled locally; any other outcome still fails fast')
})

test('a committed transition settles the queue recall; a failed one restores it', () => {
  const { surface } = recordingSurface({})
  const runtime = bindSubmissionRuntime({ surface })
  const log: string[] = []
  runtime.deferQueueRecall({ commit: () => log.push('commit'), abort: () => log.push('abort') })
  runtime.settleQueueRecalls(true)
  assert.deepEqual(log, ['commit'])
  runtime.deferQueueRecall({ commit: () => log.push('commit-2'), abort: () => log.push('abort-2') })
  runtime.settleQueueRecalls(false)
  assert.deepEqual(log, ['commit', 'abort-2'])
  // Settling with nothing parked is a no-op (a preflight failure still settles).
  runtime.settleQueueRecalls(false)
  assert.deepEqual(log, ['commit', 'abort-2'])
})

test('app/submission owns the submission domain only: no Direct module, no Host Agent', () => {
  const source = readFileSync(new URL('../../src/app/submission/runtime.ts', import.meta.url), 'utf8')
  for (const forbidden of [
    '@deepseek-ai/dsh-agent',
    '@deepseek-ai/dsh-session',
    'app/direct/',
    'runtime/direct/',
  ]) {
    assert.equal(source.includes(forbidden), false, `app/submission must not reach ${forbidden}`)
  }
})

test('the queue-recall state and the plain-submit write body live in app/submission', () => {
  const index = compositionSource()
  // The concrete state and its settle body moved out; only the WHEN seam
  // (`SessionRuntimeSurface.settlePendingQueueRecalls`) remains in the runner.
  assert.equal(index.includes('const pendingQueueRecalls'), false,
    'the pendingQueueRecalls state must live in app/submission')
  assert.equal(index.includes('pendingQueueRecalls.push'), false,
    'the settle body must live in app/submission')
  // The plain-prompt write orchestration (prepare → semantic write → consume)
  // is gone from the runner: the write sites delegate to the submission
  // runtime through `submitPrompt`. A5b-4 moved the sites into the submission
  // controller owner, so the lock follows the authority there. M3-4 PR4 §1.3
  // collapsed the former TWO sites into ONE: the command-dispatch window is
  // now always open (Direct through the in-process executor, Remote through
  // the Client registry + HostCommandPort), so the post-window "no commands
  // service" fallthrough became unreachable and was deleted; the single
  // remaining delegation is the command-submission fallback the runtime
  // drives for an agent-facing line.
  const controller = readFileSync(new URL('../../src/app/submission/controller.ts', import.meta.url), 'utf8')
  assert.equal((controller.match(/deps\.submissionRuntime\.submitPrompt\(/g) ?? []).length, 1,
    'the agent-facing write must delegate to the submission runtime through submitPrompt')
  // PR2: the ONE delegation also carries the composer-acceptance hooks (the
  // attempt settle), but it stays ONE call site — never a second write path.
  assert.equal((controller.match(/submitPrompt: \(submission, options\) => deps\.submissionRuntime\.submitPrompt\(/g) ?? []).length, 1,
    'the delegation is the command-submission fallback hook (never a second write path)')
})

// ── A3-4: the submission-domain writer sections (moved sites) ──────────────

/**
 * Bind the REAL submission runtime over the REAL session runtime + barrier, so
 * the moved-domain locks exercise the actual admission rather than a stub.
 */
function bindSubmissionOverSession(isScopeCurrent: (scope: LiveSessionScope) => boolean): {
  runtime: ReturnType<typeof bindSubmissionRuntime>
  barrier: SessionOperationBarrier
} {
  const { runtime: sessionRuntime, barrier } = bind(isScopeCurrent)
  const { surface } = recordingSurface({
    withWriter: (scope, task) => sessionRuntime.withWriter(scope, task),
  })
  return { runtime: bindSubmissionRuntime({ surface }), barrier }
}

/** Assert the writer-first contract for one moved submission domain: the
 * domain occupies the barrier BEFORE it yields, and a transition started
 * immediately after must wait for it to drain. */
test('moved domain (HostCommand submission): the submission runtime occupies the barrier before the execute yields', async () => {
  const { runtime, barrier } = bindSubmissionOverSession(() => true)
  let ran = false
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const pending = runtime.withWriter(SCOPE, async () => {
    ran = true
    await gate
  })
  assert.equal(barrier.activeWriters, 1, 'HostCommand submission: admission is synchronous')
  let transitionDone = false
  const transition = barrier.runTransition(async () => { transitionDone = true })
  await flush()
  assert.equal(ran, true)
  assert.equal(transitionDone, false, 'the transition waits for the HostCommand writer')
  release()
  await pending
  await transition
  assert.equal(transitionDone, true)
})

test('moved domain (queue pull-back): the submission runtime occupies the barrier before the removals yield', async () => {
  const { runtime, barrier } = bindSubmissionOverSession(() => true)
  let ran = false
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const pending = runtime.withWriter(SCOPE, async () => {
    ran = true
    await gate
  })
  assert.equal(barrier.activeWriters, 1, 'queue pull-back: admission is synchronous')
  let transitionDone = false
  const transition = barrier.runTransition(async () => { transitionDone = true })
  await flush()
  assert.equal(ran, true)
  assert.equal(transitionDone, false, 'the transition waits for the pull-back writer')
  release()
  await pending
  await transition
  assert.equal(transitionDone, true)
})

test('moved domain (busy delivery/steer): the submission runtime occupies the barrier before the steer yields', async () => {
  const { runtime, barrier } = bindSubmissionOverSession(() => true)
  let ran = false
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const pending = runtime.withWriter(SCOPE, async () => {
    ran = true
    await gate
  })
  assert.equal(barrier.activeWriters, 1, 'busy/steer: admission is synchronous')
  let transitionDone = false
  const transition = barrier.runTransition(async () => { transitionDone = true })
  await flush()
  assert.equal(ran, true)
  assert.equal(transitionDone, false, 'the transition waits for the steer writer')
  release()
  await pending
  await transition
  assert.equal(transitionDone, true)
})

test('the moved domains refuse a FROZEN transition before the task body', async () => {
  const { runtime, barrier } = bindSubmissionOverSession(() => true)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const transition = barrier.runTransition(async () => { await gate })
  for (const domain of ['HostCommand', 'pull-back', 'steer']) {
    let ran = false
    await assert.rejects(
      runtime.withWriter(SCOPE, () => { ran = true }),
      (error: unknown) => error instanceof TransitionInProgressError,
      `${domain}: a frozen transition must throw TransitionInProgressError`,
    )
    assert.equal(ran, false, `${domain}: a frozen transition runs NO task body`)
  }
  release()
  await transition
})

test('the moved domains refuse a STALE capture with SessionScopeSupersededError, never the transition error', async () => {
  const { runtime, barrier } = bindSubmissionOverSession(() => false)
  for (const domain of ['HostCommand', 'pull-back', 'steer']) {
    let ran = false
    await assert.rejects(
      runtime.withWriter(SCOPE, () => { ran = true }),
      (error: unknown) => error instanceof SessionScopeSupersededError
        && !(error instanceof TransitionInProgressError),
      `${domain}: a stale capture must reject with its own signal`,
    )
    assert.equal(ran, false, `${domain}: a stale capture runs NO task body`)
  }
  assert.equal(barrier.activeWriters, 0, 'a stale admission never occupies the writer')
})

// ── A3-4: static admission and authority guards ────────────────────────────

function span(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  assert.ok(from >= 0, `span start not found: ${start}`)
  const to = source.indexOf(end, from + start.length)
  assert.ok(to > from, `span end not found: ${end}`)
  return source.slice(from, to)
}

test('exit: sessionTransitionPending() is used ONLY by the two sanctioned UX fences', () => {
  const commands = readFileSync(new URL('../../src/commands.ts', import.meta.url), 'utf8')
  // TS1 moved the attachment-intake fence into the artifacts command owner.
  const artifacts = readFileSync(new URL('../../src/tui/commands/artifacts.ts', import.meta.url), 'utf8')
  const models = readFileSync(new URL('../../src/tui/commands/models.ts', import.meta.url), 'utf8')
  // The /skill semantic write enters through withWriter: no gate.busy re-check.
  const skill = span(commands, 'const loadSkill = async (', '\n  const replaceSkillCommands = ')
  assert.equal(skill.includes('sessionTransitionPending()'), false,
    'the /skill writer section must not pre-check the transition gate')
  // The only remaining uses are the attachment-intake UX fence (a draft-stage
  // gate, NOT a semantic session write). The fence lives in ONE shared intake
  // that BOTH the leading command and the inline completion route call, so the
  // span is the INTAKE FUNCTION ITSELF — never the route wrappers below it, or
  // an entry fence moved into a wrapper would keep every count intact while the
  // inline route lost it.
  const intake = span(
    artifacts,
    'export async function runAttachmentIntake(',
    '\nexport function createArtifactsCommands(',
  )
  assert.equal(intake.includes('const stageAttachmentCommand = ('), false,
    'the span must not reach the route wrappers')
  assert.equal(intake.includes('const inlineAttachmentStager ='), false,
    'the span must not reach the inline route stager')
  // The two checkpoints are asserted SEPARATELY, not by a total count: a count
  // alone is satisfied by deleting the entry check and duplicating the call
  // inside the helper, which leaves the intake starting IO while a transition
  // is already pending.
  const helperDeclAt = intake.indexOf('const stillCurrent = ')
  assert.ok(helperDeclAt > 0, 'the intake declares the post-read fence helper')
  const entryPrefix = intake.slice(0, helperDeclAt)
  const entryChecks = (entryPrefix.match(/runner\.sessionTransitionPending\(\)/g) ?? []).length
  assert.equal(entryChecks, 1,
    'the intake must refuse BEFORE any read when a transition is already pending')
  // Per-read coverage, checked as CONTROL FLOW inside the intake body:
  //   - a read call must be followed IMMEDIATELY by the currentness guard, i.e.
  //     the next nonblank, non-comment statement, so moving the guard after a
  //     store mutation fails;
  //   - the guard must delegate to the shared post-read fence, so an arbitrary
  //     `if (!x) return` cannot satisfy it.
  // TWO read CALLS cover THREE read paths: `stageImage` performs the one image
  // read and is reached by `/image` directly and by `/attach` when the probe
  // reports an image.
  const helperMatch = /const (\w+) = \(\): boolean => \{/.exec(intake)
  assert.ok(helperMatch !== null, 'the intake declares one post-read fence helper')
  const helperName = helperMatch[1]!
  const helperAt = helperMatch.index
  // The two re-checks must live in the helper's OWN BODY. A neighbourhood search
  // is not enough: moving the transition check out of the helper (but keeping it
  // nearby) leaves the guard call intact while the guard stops checking the
  // transition. So the arrow function's matched braces are resolved exactly.
  // The body starts at the `{` that closes the arrow signature — located by
  // SEARCHING forward from the match, never by arithmetic on the match length.
  const bodyStart = helperAt + helperMatch[0].length - 1
  assert.equal(intake[bodyStart], '{', 'the helper body must start at its opening brace')
  let depth = 0
  let bodyEnd = -1
  for (let index = bodyStart; index < intake.length; index += 1) {
    const char = intake[index]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) { bodyEnd = index + 1; break }
    }
  }
  assert.ok(bodyEnd > bodyStart, `the ${helperName}() body must be a balanced function body`)
  const helperBody = intake.slice(bodyStart, bodyEnd)
  assert.ok(/runner\.sessionTransitionPending\(\)/.test(helperBody),
    `the ${helperName}() body must itself re-check the transition gate`)
  assert.ok(/runner\.isSessionScopeCurrent\(/.test(helperBody),
    `the ${helperName}() body must itself re-check the session owner`)
  assert.ok(/target\.seatCurrent\(\)/.test(helperBody),
    `the ${helperName}() body must itself re-check the seat`)
  const reads = Array.from(intake.matchAll(/await (readImageFile|probeAttachment)\([^\n]*\)\n/g))
  assert.equal(reads.length, 2,
    'the intake performs exactly two reads: the shared image read and the probe')
  for (const read of reads) {
    const from = (read.index ?? 0) + read[0].length
    // The FIRST nonblank, non-comment line after the read.
    const nextStatement = intake.slice(from)
      .split('\n')
      .map(line => line.trim())
      .find(line => line !== '' && !line.startsWith('//') && !line.startsWith('/*') && !line.startsWith('*'))
    const guard = new RegExp(`^if \\(!${helperName}\\(\\)\\) return$`)
    assert.ok(nextStatement !== undefined && guard.test(nextStatement),
      `the read ${JSON.stringify(read[0].slice(0, 44))} must be followed immediately by !${helperName}(), got ${JSON.stringify(nextStatement)}`)
  }
  // The lock scans EVERY production source, not just commands.ts (A5b review
  // finding): deriving `all` from the same file as `fenced` made a second
  // caller in any other module invisible. Every occurrence across src/** must
  // be the three fence checks in the artifacts owner, the ONE interface
  // declaration in src/commands.ts, and the TWO model-command UI-admission
  // checks (opener + sessionless apply). Neither is a semantic writer re-check.
  const sites = productionSources().flatMap(({ rel, source }) =>
    Array.from(source.matchAll(/sessionTransitionPending\(\)/g), () => rel),
  )
  assert.deepEqual(
    sites,
    [
      'src/commands.ts',
      ...Array.from({ length: entryChecks + 1 }, () => 'src/tui/commands/artifacts.ts'),
      'src/tui/commands/models.ts',
      'src/tui/commands/models.ts',
    ],
    'the artifacts owner holds its entry+helper fences, models.ts holds the opener and sessionless-apply fences, and the only other site is the src/commands.ts interface declaration',
  )
  // The model command's two reads are UX ADMISSION, not a writer fence: the
  // opener one precedes any directory read/panel creation, and the apply one
  // precedes the write token. Assert their positions so a future edit cannot
  // silently turn either into a post-admission writer re-check.
  const openerAt = models.indexOf('runner.sessionTransitionPending()')
  const catalogAt = models.indexOf('const models = runner.catalog.models')
  assert.ok(openerAt > 0 && catalogAt > openerAt,
    'the model opener fence must precede the directory read')
  const applyAt = models.indexOf('const apply = async')
  const tokenAt = models.indexOf('const token = ++modelOperationToken', applyAt)
  const applyFenceAt = models.indexOf('runner.sessionTransitionPending()', openerAt + 1)
  assert.ok(applyAt > 0 && applyFenceAt > applyAt && applyFenceAt < tokenAt,
    'the sessionless apply fence must precede the operation token')
})

test('exit: SessionRuntime is the SOLE operation-barrier writer admission owner', () => {
  const offenders = productionSources()
    .filter(({ rel }) => rel !== 'src/app/session/runtime.ts')
    .filter(({ source }) => source.includes('.barrier.runWriter('))
    .map(({ rel }) => rel)
  assert.deepEqual(offenders, [],
    'only SessionRuntime.withWriter may call the operation barrier, across all production source extensions')
})

test('exit: SessionRuntime is the SOLE operation-barrier CONTROL admission owner', () => {
  // `runControl` is the ONE narrow Stop bypass around the transition freeze.
  // Only the session runtime may call it; a UI/submission module reaching the
  // barrier directly would turn it into a general writer bypass.
  const offenders = productionSources()
    .filter(({ rel }) => rel !== 'src/app/session/runtime.ts')
    .filter(({ source }) => source.includes('.barrier.runControl('))
    .map(({ rel }) => rel)
  assert.deepEqual(offenders, [],
    'only SessionRuntime.withControl/interrupt may call the barrier control hook, across all production source extensions')
})

test('no production fence carries the transition gate into an admitted writer', () => {
  // The transition gate may gate a writer that has NOT yet been admitted, but
  // once a writer holds the barrier the gate must WAIT for the whole writer.
  // Re-reading `gate.busy` inside an admitted writer's fence truncates it.
  const index = compositionSource()
  const runtime = readFileSync(new URL('../../src/app/submission/runtime.ts', import.meta.url), 'utf8')
  for (const [file, source] of [['the composition surface', index], ['../../src/app/submission/runtime.ts', runtime]] as const) {
    assert.equal(/fence:\s*\(\)\s*=>[^\n]*gate\.busy/u.test(source), false,
      `${file}: an admitted writer's fence must never read the transition gate`)
  }
  // The main steer and the shell submit share the SURFACE-lifetime-only fence
  // (after A3-4 they live in the submission runtime's deps hooks).
  assert.equal((runtime.match(/fence: \(\) => deps\.isDisposed\(\)/gu) ?? []).length, 2,
    'the main steer and the shell submit keep the surface-lifetime fence')
  // The child-viewer steer is a DIFFERENT ownership axis: the viewer
  // generation, never the session transition gate. A5b-5 moved the event
  // adapter into its owner, so the positive anchor follows it there.
  const eventsOwner = readFileSync(new URL('../../src/app/surface/application-events.ts', import.meta.url), 'utf8')
  assert.ok(eventsOwner.includes('fence: () => deps.lifecycle.isCleanedUp() || app.getViewerGeneration() !== childViewerGeneration,'),
    'the child-viewer steer keeps its own viewer-generation axis')
  // The pull-back's delayed-representation reconciliation still reads the
  // queued transition + the frozen barrier together. A5b-4 moved the pull-back
  // body into the submission controller owner, so the composition root now
  // supplies the narrow `transitionPending` capability the owner reads.
  assert.ok(index.includes('transitionPending: () => ownership.gate.pending || ownership.barrier.inTransition,'),
    'the pull-back transition reconciliation is untouched')
  // ...and the OWNER must actually CONSUME that capability at its pull-back
  // reconciliation: a root-only injection assertion would keep passing if the
  // owner stopped reading it (A5b-4 review finding).
  const controller = readFileSync(new URL('../../src/app/submission/controller.ts', import.meta.url), 'utf8')
  const pullBackAt = controller.indexOf('isTransitionPending: () => deps.ownership.transitionPending(),')
  assert.ok(pullBackAt > 0,
    'the submission controller must consume the injected transition-pending capability in its pull-back reconciliation')
})

test('the queue pull-back reconciles a STALE pre-entry refusal distinctly from a transition', () => {
  // DEFENSIVE branch: this path is currently synchronous from the scope capture
  // to the writer entry, so only a frozen transition can land in the outer catch
  // today. The stale branch exists because the two refusals are DIFFERENT signals
  // (plan §1.3): if a future refactor introduces an await in that window, a stale
  // capture must drop the staged refs and report the STALE notice — never leave
  // them behind while claiming a transition is in progress.
  // The pull-back orchestration now lives in `app/submission/runtime.ts`; the
  // runner keeps only the narrow hooks.
  const source = readFileSync(new URL('../../src/app/submission/runtime.ts', import.meta.url), 'utf8')
  const pullBack = source.slice(
    source.indexOf("runOwned('queue pull-back'"),
    source.indexOf("onError: (_error) => {", source.indexOf("runOwned('queue pull-back'")),
  )
  const outerCatch = pullBack.slice(pullBack.lastIndexOf('.catch(error => {'))
  assert.ok(outerCatch.includes('if (error instanceof TransitionInProgressError) {'),
    'the transition refusal keeps its branch')
  assert.ok(outerCatch.includes('} else if (error instanceof SessionScopeSupersededError) {'),
    'a stale pre-entry refusal has its OWN branch')
  const staleBranch = outerCatch.slice(outerCatch.indexOf('SessionScopeSupersededError'))
  assert.ok(staleBranch.includes('discardStaged()'),
    'a stale refusal discards the staged attachments')
  assert.ok(staleBranch.includes("failureKind = 'stale'"),
    'a stale refusal reports the stale kind')
  assert.ok(source.includes("if (failureKind === 'stale')"),
    'the stale kind has its own user notice')
  assert.ok(source.includes('the session changed while pulling messages back'),
    'the stale notice text is the session change, not a transition')
})

test('the transition gate has exactly TWO production readers, each with ONE admission role', () => {
  const runtime = readFileSync(new URL('../../src/app/submission/runtime.ts', import.meta.url), 'utf8')
  // The gate has exactly TWO production readers across ALL of `src/**` (not
  // just the composition surface), with DISTINCT responsibilities:
  //   1. the attachment-intake UX fence (`transition.pending`, consumed by
  //      `sessionTransitionPending`), and
  //   2. the M6-1 F8 session-policy READ-admission fence (`canStartRead`): a
  //      revocation repaint inside an owner-commit callback must not reach a
  //      Host projection read.
  // Reading only the composition surface made a second reader in an unlisted
  // module invisible. The HostCommand quick fence was removed;
  // `SessionRuntime.withWriter` remains the sole writer-admission authority —
  // neither reader grants or refuses a WRITE.
  const readers = productionSources()
    .flatMap(({ rel, source }) => Array.from(source.matchAll(/ownership\.gate\.busy/g), () => rel))
  assert.deepEqual(readers, ['src/app/bootstrap.ts', 'src/app/bootstrap.ts'],
    'the transition gate may be read only by the two sanctioned fences in src/app/bootstrap.ts')
  const bootstrap = readFileSync(new URL('../../src/app/bootstrap.ts', import.meta.url), 'utf8')
  assert.ok(bootstrap.includes('pending: () => ownership.gate.busy,'),
    'the attachment-intake UX fence keeps its gate read')
  assert.ok(bootstrap.includes('canStartRead: () => !ownership.gate.busy,'),
    'the F8 policy read-admission fence is the only OTHER gate read')
  assert.equal(runtime.includes('isTransitionBusy'), false,
    'app/submission must not read the transition gate')
  const command = runtime.slice(
    runtime.indexOf('export function executeHostCommandSubmission'),
    runtime.indexOf("runOwned('command execution'"),
  )
  assert.equal(command.includes('isTransitionBusy'), false,
    'the command dispatch no longer pre-checks the transition gate')
})

test('the HostCommand path maps a frozen transition to the proven-refusal settlement', async () => {
  const calls: string[] = []
  const diag = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} }
  const deps = {
    isDisposed: () => false,
    notify: (message: string, kind: string) => { calls.push(`notify:${kind}:${message}`) },
    loggerError: (message: string) => { calls.push(`log:${message}`) },
    readDraft: () => '',
    mergeDraftIntoEditor: () => true,
    restoreSubmissionDraft: () => { calls.push('restore') },
    consumeDraftAttachments: () => {},
    draftHasAttachments: () => false,
    pinDraftAttachments: () => () => {},
    settleLocalSubmission: () => { calls.push('settleLocal') },
    settleSubmitAck: (reason: string) => { calls.push(`ack:${reason}`) },
    notifySubmissionFailure: () => { calls.push('notifyFailure') },
    isScopeCurrent: () => true,
    refuseByTransitionFence: () => { calls.push('fence') },
    lateAttachmentRefusal: () => undefined,
    isTuiOwnedCommand: () => false,
    commandPlaneOwnsLine: () => false,
    submittedHostClaim: () => undefined,
    commandSignal: () => new AbortController().signal,
    invokeCommandPlane: async () => { throw new TransitionInProgressError() },
    beginCommandSettlement: () => {},
    abortCommandSettlement: () => {},
    settleCommandSettlement: () => {},
    trackSettlementWork: () => {},
    captureCommandHealthRef: () => 'health-ref',
    clearCommandHealthError: () => {},
    recordCommandHealthError: () => { calls.push('health') },
    readCommandDraftDisposition: () => undefined,
    shouldConsumeAdvertisedMiss: () => false,
    isIndeterminateSkillWrite: () => false,
    startArtifactSave: () => {},
    submitPrompt: async () => {},
    commandSessionId: () => 's1',
    markTurnTransferred: () => {},
    diag,
  }
  executeHostCommandSubmission(deps as unknown as HostCommandSubmissionDeps, {
    text: '/compact',
    toggled: '/compact',
    scope: SCOPE,
    submitRequestId: 'request-1',
    submitAckToken: 7,
    generation: 1,
    localEchoInstalled: false,
    wasAdvertisedAtSubmit: true,
    parsedName: 'compact',
    submitTurn: { wait: Promise.resolve(), release: () => {} },
    preparedCommandAttachments: { segments: [] },
  })
  await flush()
  await flush()
  assert.ok(calls.includes('fence'), 'the draft is restored via the transition refusal')
  assert.ok(calls.includes('ack:submit refused by transition fence'),
    'the ack settles as the proven pre-dispatch refusal')
  assert.ok(!calls.includes('health'),
    'a frozen transition is never recorded as a command-health error')
  assert.ok(!calls.some(call => call.startsWith('log:')),
    'the generic command-failure logger never runs')
  assert.ok(!calls.includes('notifyFailure'),
    'the generic submission-failure notice never runs')
})

/** Flush microtasks/setImmediate rounds until `done` (a bounded drain). */
async function drainUntil(done: () => boolean): Promise<boolean> {
  for (let index = 0; index < 50; index += 1) {
    if (done()) return true
    await flush()
  }
  return done()
}

test('a session/writer-held steer rejection is settled by the submission owner', async () => {
  const calls: string[] = []
  const diag = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} }
  const agent = { session: { id: 's1' }, status: 'running' }
  const deps = {
    isDisposed: () => false,
    isViewing: () => false,
    currentAgent: () => agent,
    currentGeneration: () => 1,
    captureOwnerToken: () => 'owner',
    isOwnerTokenCurrent: () => true,
    readPendingInput: () => ({ running: true, items: [] }),
    draftHasAttachments: () => false,
    draftHasImages: () => false,
    clearSettledLocalMessages: () => {},
    mergeDraftIntoEditor: (text: string) => { calls.push(`merge:${text}`); return true },
    notify: (message: string, kind: string) => { calls.push(`notify:${kind}:${message}`) },
    acceptSubmitAck: () => 7,
    settleLocalSubmission: () => { calls.push('settleLocal') },
    settleSubmitAck: (reason: string) => { calls.push(`ack:${reason}`) },
    beginLocalSteerEcho: () => {},
    takeSubmitTurn: () => ({ wait: Promise.resolve(), release: () => {} }),
    pinDraftAttachments: () => () => {},
    persistAfterSession: async (resolve: () => Promise<string | undefined>, persist: (id: string | undefined) => void) => {
      const id = await resolve()
      if (id !== undefined) persist(id)
    },
    ensureSession: async () => {},
    withPromptAdmission: async (_agent: unknown, _hasImages: boolean, task: () => Promise<unknown>) => task(),
    prepareMessage: async () => ({}),
    markDispatch: () => {},
    restoreSubmissionDraft: (text: string) => { calls.push(`restore:${text}`) },
    notifySubmissionFailure: () => { calls.push('notifyFailure') },
    consumeDraftAttachments: () => { calls.push('consume') },
    writerSection: async (task: () => Promise<unknown>) => task(),
    pendingInputReader: { snapshot: () => ({ running: true, items: [] }) },
    writer: {
      prompt: async () => ({
        kind: 'rejected' as const,
        error: { code: 'session/writer-held', message: SESSION_WRITER_HELD_GUIDANCE },
      }),
      updateQueue: async () => ({ kind: 'committed' as const, value: undefined }),
    },
    diag,
  }
  deliverBusy(deps as unknown as SteerSubmissionDeps, { text: 'held draft' })
  assert.equal(await drainUntil(() => calls.some(call => call.startsWith('ack:'))), true,
    'the steer gesture must settle its ack')
  // PR2/F3: the owner-aware restore is the ONE restore seam — the runtime asks
  // it (which merges when no hold owns the editor) and never ALSO merges.
  assert.deepEqual(calls.filter(call => call.startsWith('restore:')), ['restore:held draft'],
    'the submission owner restores the draft exactly once')
  assert.equal(calls.some(call => call.startsWith('merge:')), false,
    'the helper never merges behind the owner (no double restore)')
  assert.ok(calls.some(call => call.includes(SESSION_WRITER_HELD_GUIDANCE)),
    'the writer-held guidance is surfaced')
  assert.ok(calls.some(call => call.startsWith('ack:steer rejected: session/writer-held')),
    'the owner reads the rejection code')
  assert.ok(calls.every(call => !call.includes('try again')),
    'a proven refusal never tells the user to try again')

})

test('a steer gone stale across a REPLACED owner does not reseed a switch-dropping renderer', async () => {
  // The B2 external review's pollution path, at the REAL submission runtime
  // with the REAL ownership subject authority: the busy steer's prepare
  // awaits; the owner is REPLACED (a different owner ref publishes — what a
  // committed A→B switch does); the runtime settles the gesture stale. On a
  // renderer that DROPPED the outgoing draft at the switch AND the pinned
  // owner was genuinely replaced, the stale restore is SUPPRESSED — no
  // editor write, a truthful "cleared by the switch" notice.
  const calls: string[] = []
  const diag = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} }
  const agentA = { session: { id: 'session-a' }, status: 'running' }
  const subjectModule = await import('../../src/app/session/subject.ts')
  const { createSessionSubjectAuthority } = subjectModule
  type SessionOwnerRef = import('../../src/app/session/subject.ts').SessionOwnerRef
  type SessionSubject = import('../../src/app/session/subject.ts').SessionSubject
  const ownerA = {} as SessionOwnerRef
  const ownerB = {} as SessionOwnerRef
  const slot: { owner: SessionOwnerRef; generation: number } = { owner: ownerA, generation: 1 }
  const authority = createSessionSubjectAuthority(() => ({ owner: slot.owner, generation: slot.generation }))
  let staleRestores = 0
  let merges = 0
  const deps = {
    isDisposed: () => false,
    isViewing: () => false,
    currentAgent: () => agentA,
    currentGeneration: () => slot.generation,
    captureOwnerToken: () => authority.capture(),
    isOwnerTokenCurrent: (token: unknown) => authority.isCurrent(token as SessionSubject),
    readPendingInput: () => ({ running: true, items: [] }),
    draftHasAttachments: () => false,
    draftHasImages: () => false,
    clearSettledLocalMessages: () => {},
    mergeDraftIntoEditor: (text: string) => { merges += 1; calls.push(`merge:${text}`); return true },
    restoreStaleDraftIntoEditor: (text: string, subject: unknown) => {
      staleRestores += 1
      calls.push(`restoreStale:${text}`)
      if (!authority.ownerReplaced(subject as SessionSubject | undefined)) return 'merged-verbatim'
      return 'dropped' as const
    },
    notify: (message: string, kind: string) => { calls.push(`notify:${kind}:${message}`) },
    acceptSubmitAck: () => 11,
    settleLocalSubmission: () => { calls.push('settleLocal') },
    settleSubmitAck: (reason: string) => { calls.push(`ack:${reason}`) },
    beginLocalSteerEcho: () => {},
    takeSubmitTurn: () => ({ wait: Promise.resolve(), release: () => {} }),
    pinDraftAttachments: () => () => {},
    persistAfterSession: async (resolve: () => Promise<string | undefined>, persist: (id: string | undefined) => void) => {
      const id = await resolve()
      if (id !== undefined) persist(id)
    },
    ensureSession: async () => {},
    withPromptAdmission: async (_agent: unknown, _hasImages: boolean, task: () => Promise<unknown>) => task(),
    prepareMessage: async () => {
      slot.owner = ownerB
      slot.generation = 2
      return {}
    },
    markDispatch: () => { calls.push('dispatch') },
    restoreSubmissionDraft: (text: string) => { calls.push(`restore:${text}`) },
    notifySubmissionFailure: () => { calls.push('notifyFailure') },
    consumeDraftAttachments: () => { calls.push('consume') },
    writerSection: async (task: () => Promise<unknown>) => task(),
    pendingInputReader: { snapshot: () => ({ running: true, items: [] }) },
    writer: {
      prompt: async () => ({ kind: 'committed' as const, value: undefined }),
      updateQueue: async () => ({ kind: 'committed' as const, value: undefined }),
    },
    diag,
  }
  deliverBusy(deps as unknown as SteerSubmissionDeps, { text: 'pending from A' })
  assert.equal(await drainUntil(() => calls.some(call => call.startsWith('ack:'))), true,
    'the stale steer must settle its ack')
  assert.equal(staleRestores, 1, 'the stale settle consulted the real-authority restore exactly once')
  assert.equal(merges, 0, 'NO editor write happened — the old session\'s text never seeded the new composer')
  assert.ok(calls.some(call => call.startsWith('ack:steer stale')),
    'the gesture settled stale')
  assert.ok(calls.some(call => call.includes('cleared by the switch')),
    'the notice tells the user the draft was dropped by the switch (never a "preserved below" retry promise)')
  assert.deepEqual(calls.filter(call => call.startsWith('restore:')), [],
    'the enclosing flow never restores behind the owner')
})

test('the SAME-OWNER invalidated shape still restores (a failed switch kept the owner)', async () => {
  // The review's probe-887 shape: the generation was invalidated (a failed
  // switch bumped it) but the OWNER is unchanged — no committed replacement
  // happened, nothing cleared the draft, and a switch-dropping renderer must
  // NOT swallow the restore or claim "cleared by the switch". The pinned
  // owner's exact identity (not its session id) decides.
  const calls: string[] = []
  const diag = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} }
  const agentA = { session: { id: 'session-a' }, status: 'running' }
  const subjectModule = await import('../../src/app/session/subject.ts')
  const { createSessionSubjectAuthority } = subjectModule
  type SessionOwnerRef = import('../../src/app/session/subject.ts').SessionOwnerRef
  type SessionSubject = import('../../src/app/session/subject.ts').SessionSubject
  const ownerA = {} as SessionOwnerRef
  const slot: { owner: SessionOwnerRef; generation: number } = { owner: ownerA, generation: 1 }
  const authority = createSessionSubjectAuthority(() => ({ owner: slot.owner, generation: slot.generation }))
  let staleRestores = 0
  const deps = {
    isDisposed: () => false,
    isViewing: () => false,
    currentAgent: () => agentA,
    currentGeneration: () => slot.generation,
    captureOwnerToken: () => authority.capture(),
    isOwnerTokenCurrent: (token: unknown) => authority.isCurrent(token as SessionSubject),
    readPendingInput: () => ({ running: true, items: [] }),
    draftHasAttachments: () => false,
    draftHasImages: () => false,
    clearSettledLocalMessages: () => {},
    mergeDraftIntoEditor: (text: string) => { calls.push(`merge:${text}`); return true },
    restoreStaleDraftIntoEditor: (text: string, subject: unknown) => {
      staleRestores += 1
      calls.push(`restoreStale:${text}`)
      if (!authority.ownerReplaced(subject as SessionSubject | undefined)) {
        calls.push(`merge:${text}`)
        return 'merged-verbatim' as const
      }
      return 'dropped' as const
    },
    notify: (message: string, kind: string) => { calls.push(`notify:${kind}:${message}`) },
    acceptSubmitAck: () => 13,
    settleLocalSubmission: () => { calls.push('settleLocal') },
    settleSubmitAck: (reason: string) => { calls.push(`ack:${reason}`) },
    beginLocalSteerEcho: () => {},
    takeSubmitTurn: () => ({ wait: Promise.resolve(), release: () => {} }),
    pinDraftAttachments: () => () => {},
    persistAfterSession: async (resolve: () => Promise<string | undefined>, persist: (id: string | undefined) => void) => {
      const id = await resolve()
      if (id !== undefined) persist(id)
    },
    ensureSession: async () => {},
    withPromptAdmission: async (_agent: unknown, _hasImages: boolean, task: () => Promise<unknown>) => task(),
    prepareMessage: async () => {
      slot.generation = 2
      return {}
    },
    markDispatch: () => {},
    restoreSubmissionDraft: () => {},
    notifySubmissionFailure: () => {},
    consumeDraftAttachments: () => {},
    writerSection: async (task: () => Promise<unknown>) => task(),
    pendingInputReader: { snapshot: () => ({ running: true, items: [] }) },
    writer: {
      prompt: async () => ({ kind: 'committed' as const, value: undefined }),
      updateQueue: async () => ({ kind: 'committed' as const, value: undefined }),
    },
    diag,
  }
  deliverBusy(deps as unknown as SteerSubmissionDeps, { text: 'pending from A' })
  assert.equal(await drainUntil(() => calls.some(call => call.startsWith('ack:'))), true,
    'the stale steer must settle its ack')
  assert.equal(staleRestores, 1, 'the stale settle consulted the restore')
  assert.ok(calls.includes('restoreStale:pending from A'),
    'the same-owner stale RESTORED the draft — no committed switch happened, nothing cleared it')
  assert.ok(!calls.some(call => call.includes('cleared by the switch')),
    'never a fabricated "cleared by the switch" notice for a same-owner invalidation')
  assert.ok(calls.some(call => call.includes('try again')),
    'the notice promises the restored retry')
})

test('the SAME stale shape on a retaining renderer (PiTui) still restores the draft', async () => {
  // The PiTui half of the contract: the identical replaced-owner stale shape
  // merges the text back (steer.test.ts's restore family is the PiTui
  // editor's long-standing behavior). The renderer policy is the second
  // axis: even a genuinely replaced owner restores on a retaining renderer.
  const calls: string[] = []
  const diag = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} }
  const agentA = { session: { id: 'session-a' }, status: 'running' }
  const subjectModule = await import('../../src/app/session/subject.ts')
  const { createSessionSubjectAuthority } = subjectModule
  type SessionOwnerRef = import('../../src/app/session/subject.ts').SessionOwnerRef
  type SessionSubject = import('../../src/app/session/subject.ts').SessionSubject
  const ownerA = {} as SessionOwnerRef
  const ownerB = {} as SessionOwnerRef
  const slot: { owner: SessionOwnerRef; generation: number } = { owner: ownerA, generation: 1 }
  const authority = createSessionSubjectAuthority(() => ({ owner: slot.owner, generation: slot.generation }))
  const deps = {
    isDisposed: () => false,
    isViewing: () => false,
    currentAgent: () => agentA,
    currentGeneration: () => slot.generation,
    captureOwnerToken: () => authority.capture(),
    isOwnerTokenCurrent: (token: unknown) => authority.isCurrent(token as SessionSubject),
    readPendingInput: () => ({ running: true, items: [] }),
    draftHasAttachments: () => false,
    draftHasImages: () => false,
    clearSettledLocalMessages: () => {},
    mergeDraftIntoEditor: (text: string) => { calls.push(`merge:${text}`); return true },
    restoreStaleDraftIntoEditor: (text: string) => {
      calls.push(`restoreStale:${text}`)
      return 'merged-verbatim' as const
    },
    notify: (message: string, kind: string) => { calls.push(`notify:${kind}:${message}`) },
    acceptSubmitAck: () => 12,
    settleLocalSubmission: () => { calls.push('settleLocal') },
    settleSubmitAck: (reason: string) => { calls.push(`ack:${reason}`) },
    beginLocalSteerEcho: () => {},
    takeSubmitTurn: () => ({ wait: Promise.resolve(), release: () => {} }),
    pinDraftAttachments: () => () => {},
    persistAfterSession: async (resolve: () => Promise<string | undefined>, persist: (id: string | undefined) => void) => {
      const id = await resolve()
      if (id !== undefined) persist(id)
    },
    ensureSession: async () => {},
    withPromptAdmission: async (_agent: unknown, _hasImages: boolean, task: () => Promise<unknown>) => task(),
    prepareMessage: async () => {
      slot.owner = ownerB
      slot.generation = 2
      return {}
    },
    markDispatch: () => {},
    restoreSubmissionDraft: () => {},
    notifySubmissionFailure: () => {},
    consumeDraftAttachments: () => {},
    writerSection: async (task: () => Promise<unknown>) => task(),
    pendingInputReader: { snapshot: () => ({ running: true, items: [] }) },
    writer: {
      prompt: async () => ({ kind: 'committed' as const, value: undefined }),
      updateQueue: async () => ({ kind: 'committed' as const, value: undefined }),
    },
    diag,
  }
  deliverBusy(deps as unknown as SteerSubmissionDeps, { text: 'pending from A' })
  assert.equal(await drainUntil(() => calls.some(call => call.startsWith('ack:'))), true,
    'the stale steer must settle its ack')
  assert.ok(calls.some(call => call === 'restoreStale:pending from A'),
    'the retaining renderer received the restore')
  assert.ok(calls.some(call => call.includes('try again')),
    'the PiTui stale notice still promises the restored retry')
})

/* ── PR5 (plan §3.8): stale Host-command settlement makes no visible commit ── */

test('a command settlement whose subject was REPLACED performs cleanup only, never a visible mutation', async () => {
  // The §3.8 invariant: the Host may finish the old command and the durable
  // Host-side settlement completes, but once the captured SessionScope is no
  // longer current the old operation cannot mutate the replacement TUI
  // surface — no draft restore/consume, no ack rows, no notices, no health
  // repaint, no artifact save. The release bookkeeping (pin + submit turn)
  // MUST still run.
  const calls: string[] = []
  const diag = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} }
  let released = false
  let scopeCurrent = true
  const deps = {
    isDisposed: () => false,
    notify: (message: string, kind: string) => { calls.push(`notify:${kind}:${message}`) },
    loggerError: (message: string) => { calls.push(`log:${message}`) },
    readDraft: () => '',
    mergeDraftIntoEditor: () => true,
    restoreSubmissionDraft: () => { calls.push('restore') },
    consumeDraftAttachments: () => { calls.push('consume') },
    draftHasAttachments: () => false,
    pinDraftAttachments: () => () => { calls.push('fallbackPin') },
    settleLocalSubmission: () => { calls.push('settleLocal') },
    settleSubmitAck: (reason: string) => { calls.push(`ack:${reason}`) },
    notifySubmissionFailure: () => { calls.push('notifyFailure') },
    isScopeCurrent: () => scopeCurrent,
    refuseByTransitionFence: () => { calls.push('fence') },
    lateAttachmentRefusal: () => undefined,
    isTuiOwnedCommand: () => false,
    commandPlaneOwnsLine: () => false,
    submittedHostClaim: () => undefined,
    commandSignal: () => new AbortController().signal,
    // A HOST command that SUCCEEDS while held, then the subject is replaced
    // before the settlement runs (the /export artifact-save sink is the
    // strongly observable mutation the plan demands).
    invokeCommandPlane: async () => {
      scopeCurrent = false
      return { kind: 'committed' as const, matched: true, execution: { commandId: 'export', result: { kind: 'success' as const } } }
    },
    beginCommandSettlement: () => {},
    abortCommandSettlement: () => {},
    settleCommandSettlement: () => {},
    trackSettlementWork: () => {},
    captureCommandHealthRef: () => 'health-ref',
    clearCommandHealthError: () => { calls.push('health-clear') },
    recordCommandHealthError: () => { calls.push('health') },
    readCommandDraftDisposition: () => undefined,
    shouldConsumeAdvertisedMiss: () => false,
    isIndeterminateSkillWrite: () => false,
    startArtifactSave: () => { calls.push('artifactSave') },
    submitPrompt: async () => {},
    commandSessionId: () => 's1',
    markTurnTransferred: () => {},
    diag,
    // The submit turn's release is the leak-prevention bookkeeping.
    // (supplied via input.submitTurn below)
  }
  executeHostCommandSubmission(deps as unknown as HostCommandSubmissionDeps, {
    text: '/export',
    toggled: '/export',
    scope: SCOPE,
    submitRequestId: 'request-stale',
    submitAckToken: 9,
    generation: 1,
    localEchoInstalled: false,
    wasAdvertisedAtSubmit: true,
    parsedName: 'export',
    submitTurn: { wait: Promise.resolve(), release: () => { released = true; calls.push('turnRelease') } },
    preparedCommandAttachments: { segments: [] },
  })
  await drainUntil(() => calls.includes('fallbackPin'))
  assert.equal(released, true, 'the submit turn is ALWAYS released (leak prevention)')
  assert.ok(calls.includes('fallbackPin'), 'the fallback pin is ALWAYS released')
  // NO visible mutation of the replacement surface.
  assert.deepEqual(calls.filter(call =>
    call === 'restore' || call === 'consume' || call === 'settleLocal'
    || call.startsWith('ack:') || call.startsWith('notify') || call === 'health-clear'
    || call === 'health' || call === 'artifactSave' || call.startsWith('log:')), [],
    'a stale settlement performs no visible mutation (no restore/consume/ack/notice/health/artifact-save)')
})

test('positive control: a current-scope settlement performs the normal visible behavior', async () => {
  const calls: string[] = []
  const diag = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} }
  const deps = {
    isDisposed: () => false,
    notify: (message: string, kind: string) => { calls.push(`notify:${kind}:${message}`) },
    loggerError: (message: string) => { calls.push(`log:${message}`) },
    readDraft: () => '',
    mergeDraftIntoEditor: () => true,
    restoreSubmissionDraft: () => { calls.push('restore') },
    consumeDraftAttachments: () => { calls.push('consume') },
    draftHasAttachments: () => false,
    pinDraftAttachments: () => () => {},
    settleLocalSubmission: () => { calls.push('settleLocal') },
    settleSubmitAck: (reason: string) => { calls.push(`ack:${reason}`) },
    notifySubmissionFailure: () => { calls.push('notifyFailure') },
    isScopeCurrent: () => true,
    refuseByTransitionFence: () => { calls.push('fence') },
    lateAttachmentRefusal: () => undefined,
    isTuiOwnedCommand: () => false,
    commandPlaneOwnsLine: () => false,
    submittedHostClaim: () => undefined,
    commandSignal: () => new AbortController().signal,
    invokeCommandPlane: async () =>
      ({ kind: 'committed' as const, matched: true, execution: { commandId: 'export', result: { kind: 'success' as const } } }),
    beginCommandSettlement: () => {},
    abortCommandSettlement: () => {},
    settleCommandSettlement: () => {},
    trackSettlementWork: () => {},
    captureCommandHealthRef: () => 'health-ref',
    clearCommandHealthError: () => { calls.push('health-clear') },
    recordCommandHealthError: () => { calls.push('health') },
    readCommandDraftDisposition: () => undefined,
    shouldConsumeAdvertisedMiss: () => false,
    isIndeterminateSkillWrite: () => false,
    startArtifactSave: () => { calls.push('artifactSave') },
    submitPrompt: async () => {},
    commandSessionId: () => 's1',
    markTurnTransferred: () => {},
    diag,
  }
  executeHostCommandSubmission(deps as unknown as HostCommandSubmissionDeps, {
    text: '/export',
    toggled: '/export',
    scope: SCOPE,
    submitRequestId: 'request-live',
    submitAckToken: 10,
    generation: 1,
    localEchoInstalled: false,
    wasAdvertisedAtSubmit: true,
    parsedName: 'export',
    submitTurn: { wait: Promise.resolve(), release: () => {} },
    preparedCommandAttachments: { segments: [] },
  })
  await drainUntil(() => calls.includes('artifactSave'))
  assert.ok(calls.includes('artifactSave'), 'a current-scope /export success starts the artifact save')
  assert.ok(calls.includes('settleLocal') && calls.some(call => call.startsWith('ack:')),
    'a current-scope settlement settles its rows normally')
  assert.ok(calls.includes('consume'), 'a current-scope success consumes the draft attachments')
})

test('R6-1A: a stale exit behind ANOTHER attempt’s hold goes through the stale-policy authority', async () => {
  const calls: string[] = []
  const staleSubject = { owner: 'owner-a' }
  const { surface } = recordingSurface({
    isDisposed: () => false,
    // The captured scope died BEFORE the write, while a DIFFERENT attempt owns
    // the composer hold.
    isScopeCurrent: () => false,
    prepareMessage: async () => undefined,
    composerHoldActive: () => true,
    ownsComposerHold: () => false,
    restoreSubmissionDraft: (_text, owner) => { calls.push(`plain:${String(owner)}`) },
    restoreStaleDraftIntoEditor: (text, subject, owner) => {
      calls.push(`stale:${text}:${JSON.stringify(subject)}:${String(owner)}`)
      return 'merged-verbatim'
    },
  })
  const runtime = bindSubmissionRuntime({ surface })
  await runtime.submitPrompt({ ...SUBMISSION, staleSubject: staleSubject as never })
  assert.deepEqual(calls, [
    `stale:hello:${JSON.stringify(staleSubject)}:request-1`,
  ], 'the foreign-hold stale exit carries the ORIGINATING subject and request through the stale policy — never the plain restore')
})
