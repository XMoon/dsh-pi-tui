/** Submission admission and terminal settlement at the actual runtime boundary. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  bindSessionRuntime,
  type SessionRuntimeDeps,
} from '../../src/app/session/runtime.ts'
import type { SessionOwnershipCore } from '../../src/app/session/ownership-core.ts'
import { createSessionScopeAuthority, type LiveSessionScope } from '../../src/app/session/scope.ts'
import { createSessionSubjectAuthority, type SessionOwnerRef, type SessionSubject } from '../../src/app/session/subject.ts'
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
import { SessionOperationBarrier } from '../../src/app/session/operation-barrier.ts'
import { SESSION_WRITER_HELD_GUIDANCE } from '../../src/runtime/remote/write-failure.ts'

const SCOPE = { sessionId: 's1' } as unknown as LiveSessionScope

/** Supply the backend owner slot; use the production identity and admission authorities. */
function bind() {
  const slot = { owner: {} as SessionOwnerRef, generation: 1 }
  const subject = createSessionSubjectAuthority(() => slot)
  const authority = createSessionScopeAuthority({
    current: () => ({ subject: subject.capture()!, sessionId: 's1', generation: slot.generation }),
    isSubjectCurrent: subject.isCurrent,
  })
  const scope = authority.captureLive()!
  const barrier = new SessionOperationBarrier()
  const runtime = bindSessionRuntime(
    { barrier } as unknown as SessionOwnershipCore,
    { isScopeCurrent: authority.isCurrent, archiveEligibility: () => 'current' } as unknown as SessionRuntimeDeps,
  )
  const replaceOwner = () => { slot.owner = {} as SessionOwnerRef; slot.generation += 1 }
  return { runtime, barrier, scope, authority, subject, slot, replaceOwner }
}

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
  const { runtime: sessionRuntime, barrier, scope } = bind()
  const held = Promise.withResolvers<void>()
  const transition = barrier.runTransition(() => held.promise)
  const { surface, calls } = recordingSurface({
    withWriter: sessionRuntime.withWriter,
    withPromptAdmission: () => { throw new Error('the admission must never run') },
  })
  const runtime = bindSubmissionRuntime({ surface })
  try {
    await runtime.submitPrompt({ ...SUBMISSION, scope })
    assert.deepEqual(calls, [
      'settleLocal',
      'ack:submit refused by transition fence',
      'fence',
    ])
    assert.equal(barrier.activeWriters, 0)
  } finally {
    held.resolve()
    await transition
  }
})

test('a stale scope refused at admission takes the distinct stale path and runs no write', async () => {
  const { runtime: sessionRuntime, scope, replaceOwner, barrier } = bind()
  replaceOwner()
  const { surface, calls } = recordingSurface({
    withWriter: sessionRuntime.withWriter,
    withPromptAdmission: () => { throw new Error('the admission must never run') },
  })
  const runtime = bindSubmissionRuntime({ surface })
  await runtime.submitPrompt({ ...SUBMISSION, scope })
  assert.equal(barrier.activeWriters, 0)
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

test('the admitted prompt writer owns the settlement interval — a transition waits through rejection settlement', async () => {
  // DECISION D3: no post-dispatch currentness fence exists because the writer
  // barrier IS the currentness authority for that interval. Prove it with the
  // real `SessionRuntime.withWriter` + `SessionOperationBarrier`: EVERY
  // caller-side settlement step must run while the admitted writer still holds
  // the barrier (`activeWriters === 1`) and BEFORE the waiting transition runs.
  // A broken implementation that released the writer as soon as the prompt
  // outcome resolved and only then restored/acked/notified would fail here.
  const { runtime: sessionRuntime, barrier, scope } = bind()
  let resolvePrompt!: (outcome: Awaited<ReturnType<SubmissionRuntimeSurface['prompt']>>) => void
  const promptGate = new Promise<Awaited<ReturnType<SubmissionRuntimeSurface['prompt']>>>(resolve => {
    resolvePrompt = resolve
  })
  const entered = Promise.withResolvers<void>()
  let transitionDone = false
  /** One settlement step's ordering facts: writer occupancy + transition state. */
  const settlementFacts: string[] = []
  const fact = (label: string): string => `${label}|writers=${barrier.activeWriters}|transitionDone=${transitionDone}`
  const { surface, calls } = recordingSurface({
    withWriter: (scope, task) => sessionRuntime.withWriter(scope, task),
    prepareMessage: async () => undefined,
    prompt: () => { entered.resolve(); return promptGate },
    mergeDraftIntoEditor: () => { settlementFacts.push(fact('merge')); calls.push('merge'); return true },
    settleLocalSubmission: () => { settlementFacts.push(fact('settleLocal')); calls.push('settleLocal') },
    settleSubmitAck: (reason) => { settlementFacts.push(fact('ack')); calls.push(`ack:${reason}`) },
    notify: (message, kind) => { settlementFacts.push(fact('notify')); calls.push(`notify:${kind}:${message}`) },
  })
  const runtime = bindSubmissionRuntime({ surface })
  const pending = runtime.submitPrompt({ ...SUBMISSION, scope })
  assert.equal(barrier.activeWriters, 1, 'writer admission is synchronous')
  const transition = barrier.runTransition(async () => { transitionDone = true })
  await entered.promise
  assert.equal(barrier.inTransition, true)
  assert.equal(transitionDone, false, 'a transition cannot replace the Session while the writer is held')
  resolvePrompt({
    kind: 'rejected',
    error: { code: 'session/writer-held', message: SESSION_WRITER_HELD_GUIDANCE, details: { sessionId: 's1' } },
  })
  await pending
  assert.deepEqual(calls, [
    'dispatch',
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

for (const outcome of ['indeterminate', 'rejected', 'throw', 'cancelled', 'committed'] as const) {
  test(`accepted prompt + ${outcome} settles only its own terminal responsibilities`, async () => {
    const { surface, calls, ackSettles } = acceptedOutcomeSurface(outcome)
    const { hooks, settled } = attemptRecorder()
    let releases = 0
    const runtime = bindSubmissionRuntime({ surface })
    await runtime.submitPrompt(SUBMISSION, { attempt: hooks, releaseReservation: () => { releases += 1 } })
    assert.deepEqual(settled, ['accepted'])
    assert.equal(releases, 1)
    assert.deepEqual(calls, outcome === 'cancelled'
      ? ['dispatch', 'consume', 'settleLocal']
      : ['dispatch', 'consume'])
    if (outcome === 'committed') {
      // Durable event bridge owns successful completion, not the writer receipt.
      assert.deepEqual(ackSettles, [])
    } else {
      assert.deepEqual(ackSettles.map(settle => [settle.token, settle.terminal]), [[SUBMISSION.ackToken, true]])
      if (outcome !== 'cancelled') {
        assert.equal(ackSettles[0]?.reason, 'session write settled after Host acceptance')
      }
    }
  })
}

test('an old gesture\'s accepted+indeterminate settle never clears the newer pending ack row', async () => {
  // The real SubmitAckState + the runtime wiring: gesture A is accepted, then
  // B supersedes its epoch while A's write is still in flight. A's late
  // terminal settle must carry A's token, so the state machine ignores it.
  const ack = freshSubmitAckState()
  const tokenA = acceptSubmitAck(ack, { detail: 'submit', now: 1_000 })
  const accepted = Promise.withResolvers<void>()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const settles: number[] = []
  const { surface } = recordingSurface({
    prepareMessage: async () => undefined,
    prompt: async (_sessionId, _message, options) => {
      options?.onAccepted?.()
      accepted.resolve()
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
  await accepted.promise
  const tokenB = acceptSubmitAck(ack, { detail: 'queued', now: 1_100 })
  assert.equal(ack.epoch, tokenB)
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

for (const scenario of ['frozen', 'replaced', 'current'] as const) {
  test(`Host command terminal settlement: ${scenario} scope`, async () => {
    const { runtime, barrier, scope, authority, replaceOwner } = bind()
    const held = Promise.withResolvers<void>()
    const transition = scenario === 'frozen' ? barrier.runTransition(() => held.promise) : undefined
    const completed = Promise.withResolvers<void>()
    const calls: string[] = []
    const diag = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} }
    const deps = {
      isDisposed: () => false,
      notify: (message: string, kind: string) => { calls.push(`notify:${kind}:${message}`) },
      loggerError: (message: string) => { calls.push(`log:${message}`) },
      readDraft: () => '',
      mergeDraftIntoEditor: () => { calls.push('merge'); return true },
      restoreSubmissionDraft: () => { calls.push('restore') },
      consumeDraftAttachments: () => { calls.push('consume') },
      draftHasAttachments: () => false,
      pinDraftAttachments: () => () => { calls.push('pinRelease') },
      settleLocalSubmission: () => { calls.push('settleLocal') },
      settleSubmitAck: (reason: string) => { calls.push(`ack:${reason}`) },
      notifySubmissionFailure: () => { calls.push('notifyFailure') },
      isScopeCurrent: authority.isCurrent,
      refuseByTransitionFence: () => { calls.push('fence') },
      lateAttachmentRefusal: () => undefined,
      isTuiOwnedCommand: () => false,
      commandPlaneOwnsLine: () => false,
      submittedHostClaim: () => undefined,
      commandSignal: () => new AbortController().signal,
      invokeCommandPlane: async () => {
        const result = await runtime.withWriter(scope, async () => {
          calls.push('dispatch')
          return { kind: 'committed' as const, matched: true, execution: { commandId: 'export', result: { kind: 'success' as const } } }
        })
        if (scenario === 'replaced') replaceOwner()
        return result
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
      submitPrompt: async () => { calls.push('unexpected prompt') },
      commandSessionId: () => 's1',
      markTurnTransferred: () => {},
      diag,
    }
    try {
      executeHostCommandSubmission(deps as unknown as HostCommandSubmissionDeps, {
        text: '/export', toggled: '/export', scope,
        submitRequestId: 'request-command', submitAckToken: 9, generation: 1,
        localEchoInstalled: false, wasAdvertisedAtSubmit: true, parsedName: 'export',
        submitTurn: { wait: Promise.resolve(), release: () => { calls.push('turnRelease'); completed.resolve() } },
        preparedCommandAttachments: { segments: [] },
      })
      await completed.promise
      if (scenario === 'frozen') {
        assert.deepEqual(calls, ['pinRelease', 'turnRelease', 'fence', 'settleLocal', 'ack:submit refused by transition fence'])
      } else if (scenario === 'replaced') {
        assert.deepEqual(calls, ['dispatch', 'pinRelease', 'turnRelease'])
      } else {
        assert.deepEqual(calls, ['dispatch', 'health-clear', 'settleLocal', 'ack:submit consumed by a command', 'pinRelease', 'turnRelease', 'consume', 'artifactSave'])
      }
    } finally {
      held.resolve()
      await transition
    }
  })
}

for (const scenario of ['rejected', 'replaced-dropped', 'same-owner-merged', 'replaced-merged'] as const) {
  test(`busy steer settlement: ${scenario}`, async () => {
    const { subject, slot, replaceOwner } = bind()
    const calls: string[] = []
    const diag = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} }
    const agent = { session: { id: 's1' }, status: 'running' }
    const captured = subject.capture()!
    const completed = Promise.withResolvers<void>()
    let request: string | undefined
    const deps = {
      isDisposed: () => false,
      isViewing: () => false,
      currentAgent: () => agent,
      currentGeneration: () => slot.generation,
      captureOwnerToken: () => captured,
      isOwnerTokenCurrent: (token: unknown) => subject.isCurrent(token as SessionSubject),
      readPendingInput: () => ({ running: true, items: [] }),
      draftHasAttachments: () => false,
      draftHasImages: () => false,
      clearSettledLocalMessages: () => {},
      mergeDraftIntoEditor: (text: string) => { calls.push(`merge:${text}`); return true },
      restoreStaleDraftIntoEditor: (text: string, origin: unknown, owner: string) => {
        assert.equal(origin, captured)
        assert.equal(owner, request)
        assert.equal(subject.ownerReplaced(captured), scenario.startsWith('replaced'))
        calls.push(`stale:${text}`)
        // The real controller independently owns renderer retention policy.
        return scenario === 'replaced-dropped' ? 'dropped' : 'merged-verbatim'
      },
      notify: (message: string, kind: string) => { calls.push(`notify:${kind}:${message}`) },
      acceptSubmitAck: () => 7,
      settleLocalSubmission: (id: string) => { assert.equal(id, request); calls.push('settleLocal') },
      settleSubmitAck: (reason: string, options: { token: number; terminal: boolean }) => {
        assert.deepEqual(options, { token: 7, terminal: true })
        calls.push(`ack:${reason}`)
      },
      beginLocalSteerEcho: (echo: { requestId: string }) => { request = echo.requestId },
      takeSubmitTurn: () => ({ wait: Promise.resolve(), release: () => { completed.resolve() } }),
      pinDraftAttachments: () => () => {},
      ensureSession: async () => {},
      withPromptAdmission: async (_agent: unknown, _hasImages: boolean, task: () => Promise<unknown>) => task(),
      prepareMessage: async () => {
        if (scenario.startsWith('replaced')) replaceOwner()
        else if (scenario === 'same-owner-merged') slot.generation += 1
        return {}
      },
      markDispatch: () => { calls.push('dispatch') },
      restoreSubmissionDraft: (text: string) => { calls.push(`restore:${text}`) },
      notifySubmissionFailure: () => { calls.push('notifyFailure') },
      consumeDraftAttachments: () => { calls.push('consume') },
      writerSection: async (task: () => Promise<unknown>) => task(),
      pendingInputReader: { snapshot: () => ({ running: true, items: [] }) },
      writer: {
        prompt: async () => {
          calls.push('prompt')
          return { kind: 'rejected' as const, error: { code: 'session/writer-held', message: SESSION_WRITER_HELD_GUIDANCE } }
        },
        updateQueue: async () => { calls.push('queue'); return { kind: 'committed' as const, value: undefined } },
      },
      diag,
    }
    deliverBusy(deps as unknown as SteerSubmissionDeps, { text: 'held draft' })
    await completed.promise
    if (scenario === 'rejected') {
      assert.deepEqual(calls.filter(call => call.startsWith('restore:')), ['restore:held draft'])
      assert.ok(calls.includes('prompt'))
      assert.ok(calls.includes(`ack:steer rejected: session/writer-held`))
      assert.ok(calls.some(call => call.includes(SESSION_WRITER_HELD_GUIDANCE)))
      assert.ok(!calls.some(call => call.startsWith('merge:') || call.includes('try again') || call === 'queue' || call === 'consume'))
    } else {
      assert.deepEqual(calls, [
        'stale:held draft', 'settleLocal', 'ack:steer stale',
        scenario === 'replaced-dropped'
          ? 'notify:error:the session changed while sending — the draft was cleared by the switch'
          : 'notify:error:the session changed while sending — try again',
      ])
    }
  })
}

test('R6-1A: a stale exit behind ANOTHER attempt’s hold goes through the stale-policy authority', async () => {
  const calls: string[] = []
  const { scope, authority, replaceOwner } = bind()
  const staleSubject = scope.subject
  replaceOwner()
  const { surface } = recordingSurface({
    isDisposed: () => false,
    // The captured scope died BEFORE the write, while a DIFFERENT attempt owns
    // the composer hold.
    isScopeCurrent: () => authority.isCurrent(scope),
    prepareMessage: async () => undefined,
    composerHoldActive: () => true,
    ownsComposerHold: () => false,
    restoreSubmissionDraft: (_text, owner) => { calls.push(`plain:${String(owner)}`) },
    restoreStaleDraftIntoEditor: (text, subject, owner) => {
      assert.equal(subject, staleSubject)
      calls.push(`stale:${text}:${String(owner)}`)
      return 'merged-verbatim'
    },
  })
  const runtime = bindSubmissionRuntime({ surface })
  await runtime.submitPrompt({ ...SUBMISSION, scope, staleSubject })
  assert.deepEqual(calls, [
    'stale:hello:request-1',
  ], 'the foreign-hold stale exit carries the ORIGINATING subject and request through the stale policy — never the plain restore')
})
