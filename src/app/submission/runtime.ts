/**
 * The BOUND submission runtime (A3 plan §4.1/§4.3/§10.3): the submission
 * domain's own application owner.
 *
 * It owns three things:
 *
 * 1. the PLAIN-PROMPT write orchestration — the fixed order
 *    `writer admission → capability admission → prepare message → semantic
 *    write → durable settlement → draft consume/restore` (`plan §10.3`),
 *    entered through `SessionRuntime.withWriter` so the writer-first /
 *    transition-first contract and the per-Agent image admission window are
 *    unchanged;
 * 2. the SUBMISSION-domain writer sections — busy delivery / steer, the queue
 *    pull-back removals and the HostCommandPort submission enter the operation
 *    barrier through {@link SubmissionRuntime.withWriter} (the M3
 *    `session/writer-held` insertion point), which delegates to
 *    `SessionRuntime.withWriter`;
 * 3. the deferred QUEUE-RECALL state (`deferQueueRecall` /
 *    `settleQueueRecalls`), which the session runtime only decides WHEN to
 *    settle through `SessionRuntimeSurface.settlePendingQueueRecalls`.
 *
 * The TUI surface (editor, notify, submit ack, pending-input echo, Client-local
 * draft stores) stays in the runner as narrow hooks — this module decides the
 * ORDER, the runner performs the operation. It never sees a Direct module, a
 * Host Agent or a raw `ctx.*` service.
 * @module @xmoon76/dsh-pi-tui/app/submission/runtime
 */

import { randomUUID } from 'node:crypto'
import { cancellationError, isCancellation, runOwned } from '../../runtime/process/tasks.ts'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { runReservedSubmit } from './submit-flow.ts'
import { TransitionInProgressError } from '../session/operation-barrier.ts'
import { formatShellSubmitText, submitShellResult } from './shell-context.ts'
import type { PreparedMessage, SessionWriter, WriteOutcome } from '../../runtime/session-writer-port.ts'
import type { PendingInputReader, PendingInputSnapshot } from '../../runtime/pending-input-reader-port.ts'
import type { HostCommandOutcome } from '../../runtime/host-command-port.ts'
import type { PreparedCommandAttachments } from './command-attachments.ts'
import {
  hasParkedSteering,
  mergeDraft,
  PARKED_STEERING_NOTICE,
  steerAll,
  steerHasPayload,
  type SteerSubjectLike,
} from './steer.ts'
import { SessionScopeSupersededError, type LiveSessionScope } from '../session/scope.ts'
import {
  SessionArchivedAdmissionError,
  sessionArchivedAdmissionNotice,
} from '../session/archive-admission.ts'

/** One accepted queue pull-back whose local representation waits on a transition. */
export interface PendingQueueRecall {
  /** The transition committed: keep the pulled-back queue removal. */
  commit(): void
  /** The transition failed: restore the recalled text and release its drafts. */
  abort(): void
}

/** One plain-prompt submission the runtime must write. */
export interface PromptSubmission {
  readonly text: string
  /** The atomically-captured live scope: writer admission + currentness fence. */
  readonly scope: LiveSessionScope
  /** The gesture's request identity (the local submission echo). */
  readonly requestId: string
  /** The gesture's submit-ack epoch token. */
  readonly ackToken: number
  /** The generation captured with the submission identity (echo bookkeeping). */
  readonly generation: number
  /** Whether the caller already installed the local echo synchronously. */
  readonly echoInstalled: boolean
  /**
   * PR3-B §7.3 (F2): the ownership SUBJECT the submission pinned (the
   * stale-restore policy's owner-replacement discriminator). Optional for
   * direct/unit callers; the production caller always supplies it.
   */
  readonly staleSubject?: unknown
}

/**
 * PR2: the composer-submission attempt hooks one plain-prompt write settles.
 * Mutually exclusive and one-way: once one fires for an attempt, later fires
 * are ignored. `onAccepted` proves the HOST accepted the message (the writer's
 * acceptance callback — never the prompt Promise alone); `onRejected` is a
 * proven PRE-acceptance refusal; `onUnknown` is an indeterminate outcome. A
 * stale/disposed write settles nothing — the attempt owner retires it.
 */
/** The local settlement wrapper one `submitPrompt` call builds around the
 *  caller's hooks: exactly-one terminal transition, never a second one. */
export interface PromptAttemptSettlement {
  hasSettled(): boolean
  isAccepted(): boolean
  /** The optional argument is the official transport request identity. */
  accepted(officialRequestId?: string): void
  rejected(): void
  unknown(): void
}

export interface PromptAttemptHooks {
  /** The Host acceptance latch: fires exactly once, before the committed
   *  draft/attachment consumption. The optional argument is the OFFICIAL
   *  transport request identity when the backend has one. */
  onAccepted(officialRequestId?: string): void
  /** A proven pre-acceptance refusal: the draft stays editable. */
  onRejected(): void
  /** An indeterminate outcome: the draft stays, with an uncertainty notice. */
  onUnknown(): void
}

/**
 * M6 PR-C C3: the outcome of the per-Turn presence ACK prerequisite, awaited
 * BEFORE this Client admits its own new Turn.
 */
export type PromptViewAck =
  /** The current view is Host-ACKed for the exact committed Session. */
  | { readonly kind: 'confirmed' }
  /** A definite Host refusal: the prompt must not be sent. */
  | { readonly kind: 'refused' }
  /** No ACK evidence (lost answer, stale transport): the prompt must not be
   *  sent and is never replayed automatically. */
  | { readonly kind: 'unconfirmed' }

/** The runner-supplied TUI operations the runtime drives. */
export interface SubmissionRuntimeSurface {
  /** `SessionRuntime.withWriter`: the scope-bound writer admission. */
  withWriter<T>(scope: LiveSessionScope, task: () => Promise<T> | T): Promise<T>
  /** The owner-resolved per-Agent prompt/image admission window (reads the
   *  CURRENT Direct attachment inside the held writer section). */
  withPromptAdmission<T>(scope: LiveSessionScope, line: string, task: () => Promise<T>): Promise<T>
  /** M6 PR-C C3: the Split-Client presence prerequisite — await the Host ACK
   *  of the CURRENT session view before this Client admits its own new Turn.
   *  Absent on the Direct branch (the local fold needs no wire ACK). */
  ackPromptView?(): Promise<PromptViewAck>
  /** Whether the surface is already disposed (`cleanedUp`). */
  isDisposed(): boolean
  /** The scope authority's synchronous currentness read (the ORIGINAL fence). */
  isScopeCurrent(scope: LiveSessionScope): boolean
  /**
   * PR2: whether the CURRENT composer is held by a sending submission
   * attempt (the draft never left the editor). Every restore/merge site of a
   * HELD submission's text must then be a no-op — the original draft is
   * still the live document, and merging would duplicate it. Absent for
   * compositions without the PR2 admission (no hold can exist there).
   */
  composerHoldActive?(): boolean
  /**
   * PR2/F3: restore one submission's draft through the owner-aware sink. A
   * restore owned by the LIVE hold needs no write (the draft never left);
   * a restore owned by ANOTHER attempt is deferred until that hold settles
   * and never rewrites its frozen record.
   */
  restoreSubmissionDraft?(text: string, ownerRequestId?: string, originSubject?: unknown): void
  /** PR2/F3: whether the live hold belongs to `requestId` (never a global
   *  "a hold exists" fact). */
  ownsComposerHold?(requestId: string): boolean
  /** Merge `text` into the editor, returning whether it came back VERBATIM. */
  mergeDraftIntoEditor(text: string): boolean
  /**
   * PR3-B §7.3 (the B2 external-review F2): restore a STALE submission's
   * text — called ONLY by sites that have already detected the submission's
   * scope/owner was superseded. `capturedSubject` is the subject the
   * submission pinned; the implementation suppresses the merge ONLY when
   * the owner it pinned was genuinely REPLACED by a different one (the
   * ownership authority's opaque-ref comparison — a same-owner generation
   * invalidation is not a replacement) on a renderer that dropped the
   * outgoing draft at the committed switch (TSP). Every other stale shape
   * (a failed switch kept the owner; a same-session rollover; a retaining
   * renderer) merges exactly like the ordinary restore.
   */
  restoreStaleDraftIntoEditor(text: string, capturedSubject?: unknown, ownerRequestId?: string): 'merged-verbatim' | 'merged' | 'dropped'
  /** Consume ONLY the image/file drafts referenced by one committed write. */
  consumeDraftAttachments(text: string): void
  /** Start the latency dispatch mark for one session. */
  markDispatch(sessionId: string): void
  /** Publish one local submission echo (the runner owns its placement). */
  beginLocalSubmission(input: {
    readonly requestId: string
    readonly text: string
    readonly scope: LiveSessionScope
    readonly generation: number
    readonly ackToken: number
  }): void
  /** Remove one local submission echo on a known terminal exit. */
  settleLocalSubmission(requestId: string): void
  /** Settle the local submit-ack row for one gesture token. */
  settleSubmitAck(reason: string, options: { readonly token: number; readonly terminal: true }): void
  notify(message: string, kind: 'error'): void
  /** The transition write fence refusal (restore the draft + notify). */
  refuseByTransitionFence(text: string): void
  /** Prepare the outgoing message (image/file admission + canonicalization). */
  prepareMessage(text: string, requestId: string): Promise<PreparedMessage>
  /** The semantic session write. PR2: the optional acceptance callback is
   *  fired by the transport when the HOST accepted the message (Direct:
   *  synchronously after the Inbox insertion; Remote: the official
   *  `beginSubmission.onAccept`). The write RESULT is never acceptance
   *  authority: a committed outcome that did not fire the callback leaves a
   *  held attempt unaccepted (settled unknown with the draft retained). */
  prompt(
    sessionId: string,
    message: PreparedMessage,
    options?: { readonly onAccepted?: (officialRequestId?: string) => void },
  ): Promise<WriteOutcome>
}

export interface SubmissionRuntimeDeps {
  readonly surface: SubmissionRuntimeSurface
}

export interface SubmissionRuntime {
  /** Park one confirmed queue pull-back until its transition settles. */
  deferQueueRecall(recall: PendingQueueRecall): void
  /** SB-3: whether a confirmed queue pull-back is still parked (unsettled
   *  content the current archive posture must not silently discard). */
  hasPendingQueueRecall(): boolean
  /** Settle every parked recall: commit keeps the removal, abort restores it. */
  settleQueueRecalls(committed: boolean): void
  /**
   * One scope-bound submission writer section (the M3 `session/writer-held`
   * insertion point): busy delivery / steer, the queue pull-back removals and
   * the HostCommandPort submission enter the operation barrier HERE, not
   * through the raw barrier. It delegates to `SessionRuntime.withWriter`, so a
   * stale scope is refused with `SessionScopeSupersededError` and a frozen
   * transition with `TransitionInProgressError` — the writer-first contract is
   * unchanged. `app/submission` never reads `transitionGate.busy`: the gate has
   * exactly ONE production reader, the attachment-intake UX fence in the
   * command layer, and `SessionRuntime.withWriter` is the sole writer-admission
   * authority.
   */
  withWriter<T>(scope: LiveSessionScope, task: () => Promise<T> | T): Promise<T>
  /**
   * Run one plain-prompt write through the writer barrier. The caller owns the
   * reserved-submit pin/release/restore wrapper; this method owns the ordered
   * write and its terminal ack/echo settlement.
   *
   * PR2 `attempt`: the composer submission attempt this write belongs to. The
   * runtime settles it at the write's own boundaries: the writer's Host
   * acceptance callback fires `onAccepted` (exactly once, before the committed
   * consumption), a proven pre-acceptance rejection fires `onRejected`, an
   * indeterminate outcome fires `onUnknown`, and a stale/disposed exit retires
   * it without touching the renderer. The callbacks are idempotent; the
   * attempt, not the runtime, owns the composer lock.
   */
  submitPrompt(
    submission: PromptSubmission,
    options?: {
      readonly releaseReservation?: () => void
      readonly attempt?: PromptAttemptHooks
    },
  ): Promise<void>
  /**
   * M4 PR4: open ONE accepted business-write lifetime and return its release.
   * The increment happens in the caller's SYNCHRONOUS acceptance stack; the
   * release belongs to the write's existing terminal settlement. A gesture
   * that never reaches its terminal leaves the lifetime open on purpose — the
   * Client must not report an unsettled write as safe.
   */
  beginClientWrite(): () => void
  /**
   * M4 PR4: whether any accepted business write is still unsettled. Read
   * synchronously by the Client reload safety gate; never cached.
   */
  hasUnsettledClientWrite(): boolean
  /**
   * Observe the REAL terminal settlement of every accepted business write.
   * The archived-current posture re-proves its Remote detach on this edge;
   * ABSENT means the composition cannot report it.
   */
  onClientWriteSettled?(listener: () => void): () => void
}

const STALE_NOTICE =
  'the session changed while sending — try again'
const STALE_MERGED_NOTICE =
  'the draft changed while sending — review it before submitting again (the earlier text was preserved below)'
/** PR3-B §7.3 (F2): the switch authority dropped the outgoing draft. */
const STALE_DROPPED_NOTICE =
  'the session changed while sending — the draft was cleared by the switch'

export function bindSubmissionRuntime(deps: SubmissionRuntimeDeps): SubmissionRuntime {
  const surface = deps.surface
  // M4 PR4: the ONE business-write lifetime counter of this submission domain.
  // Every accepted write lifecycle adds here at its SYNCHRONOUS admission and
  // releases at its existing terminal settlement; the Client reload safety gate
  // reads the count (never a cached boolean, never the display ack row).
  let unsettledClientWrites = 0
  const clientWriteSettledListeners = new Set<() => void>()
  const beginClientWrite = (): (() => void) => {
    unsettledClientWrites += 1
    let released = false
    return () => {
      if (released) return
      released = true
      unsettledClientWrites -= 1
      for (const listener of [...clientWriteSettledListeners]) listener()
    }
  }
  const hasUnsettledClientWrite = (): boolean => unsettledClientWrites > 0
  const onClientWriteSettled = (listener: () => void): (() => void) => {
    clientWriteSettledListeners.add(listener)
    return () => { clientWriteSettledListeners.delete(listener) }
  }
  // Alt+Up may finish a queue mutation while a transition is waiting on the
  // same writer barrier. Keep its confirmed local representation until the
  // transition outcome is known: commit drops it, failure restores it.
  const pendingQueueRecalls: PendingQueueRecall[] = []

  const settleQueueRecalls = (committed: boolean): void => {
    const recalls = pendingQueueRecalls.splice(0)
    for (const recall of recalls) {
      if (committed) recall.commit()
      else recall.abort()
    }
  }

  /**
   * The submission-domain writer admission. It is a deliberate delegation to
   * the session runtime's `withWriter`: the barrier stays owned there, while
   * this module is the single caller-side insertion point a future Remote
   * `session/writer-held` recovery hangs off.
   */
  const withWriter = <T>(scope: LiveSessionScope, task: () => Promise<T> | T): Promise<T> =>
    surface.withWriter(scope, task)

  /** Restore the submission and settle its gesture as stale (the ORIGINAL branch). */
  const settleStaleSubmission = (submission: PromptSubmission, attempt?: PromptAttemptSettlement): void => {
    // PR3-B §7.3 (F2): a STALE restore may be suppressed — ONLY when the
    // owner the submission pinned was genuinely replaced AND the renderer
    // drops drafts at committed switches (the implementation decides). The
    // notice then reflects the REAL restore outcome, never a fabricated
    // "cleared by the switch" for a same-owner invalidation.
    // PR2: a HELD submission's draft never left the live editor — the restore
    // is a no-op (merging would duplicate the text), and the notice reflects
    // that the original draft is still the editable document.
    if (surface.ownsComposerHold?.(submission.requestId) === true) {
      surface.settleLocalSubmission(submission.requestId)
      surface.settleSubmitAck('submit stale', { token: submission.ackToken, terminal: true })
      surface.notify('the session changed while sending — the draft was kept in the editor', 'error')
      // F5: the stale attempt MUST reach an explicit terminal state — the
      // exact owner/generation policy above decided the restore, never this
      // settlement's release right.
      attempt?.rejected()
      return
    }
    if (surface.composerHoldActive?.() === true) {
      // F3/R6-1A: ANOTHER attempt owns the editor. This IS the stale-restore
      // class, so it goes through the SAME stale-policy authority with the
      // ORIGINATING subject — never the plain restore (which would queue the
      // receiver's current owner and could reseed a successor's document on a
      // switch-dropping renderer).
      const restored = surface.restoreStaleDraftIntoEditor(submission.text, submission.staleSubject, submission.requestId)
      surface.settleLocalSubmission(submission.requestId)
      surface.settleSubmitAck('submit stale', { token: submission.ackToken, terminal: true })
      surface.notify(restored === 'dropped'
        ? STALE_DROPPED_NOTICE
        : 'the session changed while sending — the draft will be restored after the current send settles', 'error')
      // F5: settle THIS attempt; the exact-hold hook cannot release another
      // attempt's composer hold.
      attempt?.rejected()
      return
    }
    const restored = surface.restoreStaleDraftIntoEditor(submission.text, submission.staleSubject, submission.requestId)
    surface.settleLocalSubmission(submission.requestId)
    surface.settleSubmitAck('submit stale', { token: submission.ackToken, terminal: true })
    surface.notify(restored === 'merged-verbatim' ? STALE_NOTICE
      : restored === 'merged' ? STALE_MERGED_NOTICE
        : STALE_DROPPED_NOTICE, 'error')
    // F5: explicit terminal state — the attempt must never stay 'sending'.
    attempt?.rejected()
  }

  /**
   * SB-3: settle ONE proven archive pre-dispatch refusal. The exact draft and
   * its staged media stay with the editor through the SAME owner-aware restore
   * the stale path uses; only the notice states the archive fact.
   */
  const settleArchiveRefusedSubmission = (
    submission: PromptSubmission,
    attempt: PromptAttemptSettlement | undefined,
    notice: string,
  ): void => {
    if (surface.ownsComposerHold?.(submission.requestId) === true) {
      surface.settleLocalSubmission(submission.requestId)
      surface.settleSubmitAck('submit refused by archive admission', { token: submission.ackToken, terminal: true })
      surface.notify(`${notice} — the draft was kept in the editor`, 'error')
      attempt?.rejected()
      return
    }
    if (surface.composerHoldActive?.() === true) {
      const restored = surface.restoreStaleDraftIntoEditor(submission.text, submission.staleSubject, submission.requestId)
      surface.settleLocalSubmission(submission.requestId)
      surface.settleSubmitAck('submit refused by archive admission', { token: submission.ackToken, terminal: true })
      surface.notify(restored === 'dropped'
        ? `${notice} — the draft could not be restored`
        : `${notice} — the draft will be restored after the current send settles`, 'error')
      attempt?.rejected()
      return
    }
    const restored = surface.restoreStaleDraftIntoEditor(submission.text, submission.staleSubject, submission.requestId)
    surface.settleLocalSubmission(submission.requestId)
    surface.settleSubmitAck('submit refused by archive admission', { token: submission.ackToken, terminal: true })
    surface.notify(restored === 'dropped'
      ? `${notice} — the draft could not be restored`
      : restored === 'merged'
        ? `${notice} — the draft was appended to the editor`
        : notice, 'error')
    attempt?.rejected()
  }

  /** PR2/F3: the owner-aware restore used by every runtime site. */
  const restoreDraft = (text: string, ownerRequestId?: string, originSubject?: unknown): void => {
    if (surface.restoreSubmissionDraft !== undefined) {
      surface.restoreSubmissionDraft(text, ownerRequestId, originSubject)
    } else if (surface.composerHoldActive?.() !== true) {
      surface.mergeDraftIntoEditor(text)
    }
  }

  const submitPrompt = async (
    submission: PromptSubmission,
    options?: {
      readonly releaseReservation?: () => void
      readonly attempt?: PromptAttemptHooks
    },
  ): Promise<void> => {
    // M4 PR4: this entry can be reached without the submit FIFO (e.g. the
    // command fallback), so it holds its OWN write lifetime from this
    // synchronous admission until the writer promise settles. The FIFO layer
    // keeps its own count; two layers may overlap, and each releases once.
    const endWrite = beginClientWrite()
    const { text, scope, requestId, ackToken } = submission
    let echoInstalled = submission.echoInstalled
    const sessionId = scope.sessionId
    // PR2: the attempt settle gate — exactly one of the three hooks fires.
    const attempt = options?.attempt === undefined ? undefined : (() => {
      const hooks = options.attempt
      let settled = false
      let accepted = false
      return {
        hasSettled: (): boolean => settled,
        isAccepted: (): boolean => accepted,
        accepted: (officialRequestId?: string): void => {
          if (settled) return
          settled = true
          accepted = true
          hooks.onAccepted(officialRequestId)
        },
        rejected: (): void => { if (settled) return; settled = true; hooks.onRejected() },
        unknown: (): void => { if (settled) return; settled = true; hooks.onUnknown() },
      }
    })()
    try {
      // M6 PR-C C3: the presence refusal settlement, shared by the admission
      // gate and the send-boundary re-check: the draft stays editable, the
      // ack/echo rows settle truthfully, and nothing is dispatched or replayed.
      const refuseForPresence = (ack: Exclude<PromptViewAck, { readonly kind: 'confirmed' }>): void => {
        restoreDraft(text, requestId, submission.staleSubject)
        surface.settleLocalSubmission(requestId)
        surface.settleSubmitAck(
          ack.kind === 'refused' ? 'session view refused' : 'session view unconfirmed',
          { token: ackToken, terminal: true },
        )
        surface.notify(
          ack.kind === 'refused'
            ? 'the Host refused this Client\'s session view — the prompt was not sent'
            : 'this Client\'s session view could not be confirmed — the prompt was not sent (do not retry automatically)',
          'error',
        )
        if (ack.kind === 'refused') attempt?.rejected()
        else attempt?.unknown()
      }
      // The WHOLE write (admission → capability → prepare → write → consume)
      // runs inside the operation barrier and, for an image-bearing draft,
      // inside the SAME per-Agent serialization window as a `/model` selection.
      await surface.withWriter(scope, async () => {
        // M6 PR-C C3: the presence prerequisite. This Client must hold a
        // Host-ACKed view of the exact committed Session before it starts its
        // own new Turn; a refused/unconfirmed presence refuses the submission
        // truthfully and NEVER replays it. The stale-restore policy of a
        // superseded scope stays the ordinary fence's business.
        if (surface.ackPromptView !== undefined) {
          const ack = await surface.ackPromptView()
          if (ack.kind !== 'confirmed') {
            refuseForPresence(ack)
            return
          }
        }
        return surface.withPromptAdmission(scope, text, async () => {
        // Install the local echo before the first async admission await when
        // the gesture did not already install it synchronously (a deferred
        // start, or a line the final catalog resolved as an ordinary prompt).
        if (!echoInstalled) {
          surface.beginLocalSubmission({ requestId, text, scope, generation: submission.generation, ackToken })
          echoInstalled = true
        }
        const message = await surface.prepareMessage(text, requestId)
        if (surface.isDisposed()) return
        // Re-check the captured scope identity AFTER the async admission (the
        // guard-window rule, AGENTS.md). This is the site's ORIGINAL fence
        // moment — it must not move to the writer admission.
        if (!surface.isScopeCurrent(scope)) {
          settleStaleSubmission(submission, attempt)
          return
        }
        // M6 PR-C C3: the presence currentness re-check AT the send boundary.
        // The async admission window (prepare, capability admission) may have
        // carried a display change or a transport rollover: the prompt may
        // only start its Turn on the CURRENT ACKed view. The fast path is
        // local (no wire call) while the committed view is still current.
        if (surface.ackPromptView !== undefined) {
          const ack = await surface.ackPromptView()
          if (ack.kind !== 'confirmed') {
            refuseForPresence(ack)
            return
          }
        }
        // T1 BEFORE the write call: a synchronously-emitted inbox/turn event
        // (Direct in-process) must never log ahead of dispatch.
        surface.markDispatch(sessionId)
      const outcome = await surface.prompt(sessionId, message, attempt === undefined ? undefined : { onAccepted: attempt.accepted })
        if (surface.isDisposed()) return
        if (outcome.kind !== 'committed') {
          if (outcome.kind === 'indeterminate') {
            if (surface.isDisposed()) return
            // PR2: an ALREADY-ACCEPTED prompt never turns its late execution
            // failure into a Composer problem (no restore, no "unsent" copy).
            // Its delivered attachments still transfer exactly once here:
            // the acceptance is the ownership handoff, the transport result
            // only decides what the UI says.
            if (attempt?.isAccepted() === true) {
              options?.releaseReservation?.()
              surface.consumeDraftAttachments(text)
              // The Host accepted this gesture before the transport outcome was
              // lost: the write's LOCAL terminal is still observable, so the
              // temporary submit ack must settle with THIS gesture's token. A
              // tokenless clear could retire a newer gesture's row, and leaving
              // it unsettled would hang `Submitting…`/`Queued…` forever.
              surface.settleSubmitAck('session write settled after Host acceptance', { token: ackToken, terminal: true })
              return
            }
            surface.settleLocalSubmission(requestId)
            surface.settleSubmitAck('session write result indeterminate', { token: ackToken, terminal: true })
            surface.notify('session write result is indeterminate — do not retry automatically', 'error')
            attempt?.unknown()
            return
          }
          if (outcome.kind === 'cancelled') {
            // PR2: an accepted prompt's cancellation is execution-level: the
            // committed draft stays gone and its attachments transfer exactly
            // once here (returning avoids the reserved-submit restore and the
            // catch path's second consume).
            if (attempt?.isAccepted() === true) {
              options?.releaseReservation?.()
              surface.consumeDraftAttachments(text)
              surface.settleLocalSubmission(requestId)
              surface.settleSubmitAck('session write cancelled after acceptance', { token: ackToken, terminal: true })
              return
            }
            throw cancellationError('session write cancelled')
          }
          if (outcome.kind === 'rejected') {
            // A PROVEN pre-commit refusal (e.g. `session/writer-held`): the
            // submission owner settles it HERE as a normal terminal return, so
            // the reserved-submit wrapper never performs its generic exception
            // restore and the structural code/details survive to the ack. The
            // refused outcome's own message is the user copy (the writer-held
            // guidance), never a generic "submission failed" wrapper.
            // PR2: an ALREADY-ACCEPTED prompt never turns its late execution
            // failure into a Composer problem (no restore, no reopen); its
            // delivered attachments still transfer exactly once.
            if (attempt?.isAccepted() === true) {
              options?.releaseReservation?.()
              surface.consumeDraftAttachments(text)
              surface.settleSubmitAck('session write settled after Host acceptance', { token: ackToken, terminal: true })
              return
            }
            // PR2/F3: the owner-aware restore — THIS attempt's held draft is
            // the live document (no-op), while another attempt's hold defers
            // this restore to that hold's settlement.
            restoreDraft(text, requestId, submission.staleSubject)
            surface.settleLocalSubmission(requestId)
            surface.settleSubmitAck(`session write rejected: ${outcome.error.code}`, { token: ackToken, terminal: true })
            surface.notify(outcome.error.message, 'error')
            // A pre-acceptance refusal is only a Composer rejection when the
            // acceptance latch never fired; an already-accepted prompt keeps
            // its accepted settlement (an early Remote acceptance wins over a
            // late error).
            attempt?.rejected()
            return
          }
          throw new Error(outcome.reason)
        }
        // PR2: a committed prompt with NO Host-acceptance callback is NOT an
        // acceptance. The writer's own result is never acceptance authority
        // (`submitted != accepted`), so the attempt settles as an unknown
        // outcome: the composer unlocks with its draft intact and the write's
        // terminal state stays the transport's business. Production writers
        // always fire the callback (Direct synchronously; Remote from the
        // official onAccept), so this only guards an adapter that ignored it.
        if (attempt !== undefined && !attempt.isAccepted()) {
          if (!attempt.hasSettled()) attempt.unknown()
          surface.settleLocalSubmission(requestId)
          surface.settleSubmitAck('session write committed without acceptance proof', { token: ackToken, terminal: true })
          surface.notify('the session write committed without Host acceptance proof — review the draft before retrying', 'error')
          return
        }
        // Consume ONLY the referenced drafts — a concurrent intake's newer
        // attachment survives. Release this gesture's reservation first so a
        // draft shared with another accepted submission is not retired under
        // that sibling; `consume` removes only genuinely unowned drafts.
        options?.releaseReservation?.()
        surface.consumeDraftAttachments(text)
        })
      })
    } catch (error) {
      if (surface.isDisposed()) return
      // PR2: once the Host accepted the prompt, a late execution/transport
      // error is NOT a submission failure — it must never reach the
      // reserved-submit restore (which would put the committed text back or
      // duplicate it). The accepted-terminal branches above already settled
      // the ack/echo/attachments where they could; here only the throw path
      // remains (e.g. a cancellation raised by the writer).
      if (attempt?.isAccepted() === true) {
        options?.releaseReservation?.()
        surface.consumeDraftAttachments(text)
        surface.settleSubmitAck('session write settled after Host acceptance', { token: ackToken, terminal: true })
        return
      }
      if (error instanceof TransitionInProgressError) {
        surface.settleLocalSubmission(requestId)
        surface.settleSubmitAck('submit refused by transition fence', { token: ackToken, terminal: true })
        // PR2: THIS attempt's held draft is still the live editor document —
        // the fence's restore would duplicate it; the hold settle unlocks the
        // editor and the refusal keeps its own user-visible notice. A hold that
        // belongs to ANOTHER attempt defers this restore to that settlement
        // (F3: the global "a hold exists" fact is not an ownership proof).
        if (surface.ownsComposerHold?.(requestId) === true) {
          surface.notify('a session transition is in progress — try again in a moment', 'error')
          attempt?.rejected()
        } else if (surface.composerHoldActive?.() === true) {
          // ANOTHER attempt owns the editor: defer this refusal's restore to
          // that hold's settlement instead of writing into its document.
          restoreDraft(text, requestId, submission.staleSubject)
          surface.notify('a session transition is in progress — try again in a moment', 'error')
          attempt?.rejected()
        } else {
          surface.refuseByTransitionFence(text)
          attempt?.rejected()
        }
        return
      }
      // SB-3: a proven archive refusal is a pre-dispatch refusal too: the
      // exact draft/media stay with the editor and the notice names the
      // archive fact (never a generic failure).
      if (error instanceof SessionArchivedAdmissionError) {
        settleArchiveRefusedSubmission(submission, attempt, sessionArchivedAdmissionNotice(error))
        return
      }
      // A stale capture is refused at the writer admission (BEFORE the task
      // body); it takes the SAME user-visible stale path as the post-prepare
      // fence above — never the frozen-transition refusal.
      if (error instanceof SessionScopeSupersededError) {
        settleStaleSubmission(submission, attempt)
        return
      }
      throw error
    } finally {
      endWrite()
    }
  }

  return {
    deferQueueRecall: (recall) => { pendingQueueRecalls.push(recall) },
    hasPendingQueueRecall: () => pendingQueueRecalls.length > 0,
    settleQueueRecalls,
    withWriter,
    submitPrompt,
    beginClientWrite,
    hasUnsettledClientWrite,
    onClientWriteSettled,
  }
}

// ── The submission-facing application entrypoints (A3-4 fix round) ─────────
//
// Each entrypoint owns the `WriteOutcome` classification and the
// draft/queue/card settlement for one submission domain. The runner keeps the
// TUI operations as narrow hooks (editor/card/notify/ack/session-writer); this
// module decides the ORDER and the terminal settlement, and is therefore the
// single place a future `session/writer-held` recovery is added. The helpers
// (`app/submission/steer.ts`, `src/shell-context.ts`) keep their own write bodies.

/**
 * One completed `!` context run's submission (kimi parity). The runner owns the
 * shell card; this entrypoint owns the session write, its ack settlement and
 * the settled-card dismissal.
 */
export interface ShellSubmitDeps {
  readonly command: string
  readonly result: string
  readonly scope: LiveSessionScope
  readonly isDisposed: () => boolean
  readonly isScopeCurrent: (scope: LiveSessionScope) => boolean
  readonly terminalAck: (reason: string) => void
  /** Remove ONLY this run's local card after the Session write committed. */
  readonly removeCommittedShellCard: () => void
  /** Keep the card and record WHY its result did not reach the Session. */
  readonly onSubmissionFailure: (failure: { readonly kind: 'not-submitted' | 'uncertain'; readonly reason: string }) => void
  readonly notify: (message: string, kind: 'info' | 'error') => void
  readonly markDispatch: (sessionId: string) => void
  readonly writerSection: <T>(scope: LiveSessionScope, task: () => Promise<T>) => Promise<T>
  readonly writer: { prompt(sessionId: string, message: unknown, mode?: 'queue' | 'steer'): Promise<WriteOutcome> }
  readonly prepareMessage?: (scope: LiveSessionScope, text: string) => Promise<unknown>
  readonly createMessage: (text: string) => unknown
  readonly diag: Diag
  readonly onSettled: () => void
}

export function submitShell(deps: ShellSubmitDeps): void {
  if (deps.isDisposed()) {
    deps.onSettled()
    return
  }
  // The writer's own rejection/unknown message is the best durable reason for
  // the retained card; capture it from the one notify sink that already
  // reports it (the same text the transient notice paints).
  let failureReason: string | undefined
  const reportFailure = (kind: 'not-submitted' | 'uncertain', fallback: string): void => {
    if (deps.isDisposed()) return
    deps.onSubmissionFailure({ kind, reason: failureReason ?? fallback })
  }
  if (!deps.isScopeCurrent(deps.scope)) {
    deps.terminalAck('shell submit skipped after a session switch')
    const message = 'the session changed while the command ran — the output was not submitted'
    deps.notify(message, 'error')
    failureReason = message
    reportFailure('not-submitted', message)
    deps.onSettled()
    return
  }
  const submitted = formatShellSubmitText(deps.command, deps.result)
  deps.markDispatch(deps.scope.sessionId)
  runOwned('shell submit', () => submitShellResult({
    scope: deps.scope,
    isScopeCurrent: deps.isScopeCurrent,
    notify: (message, kind) => {
      // The transition fence and the superseded-scope refusal are INFO
      // notices (`shell-context.ts`), yet they are the real reason the result
      // was not written. The retained card must keep whichever notice this
      // submission produced, regardless of its display kind.
      failureReason = message
      if (deps.isDisposed()) return
      deps.notify(message, kind)
    },
    staleNotice: () => 'the session changed while the submission was being checked — the output was not submitted',
    fence: () => deps.isDisposed(),
    writerSection: deps.writerSection,
    fenceNotice: () => 'a session transition is in progress — the output stays on the card; re-run ! after it settles',
    writer: deps.writer,
    ...(deps.prepareMessage === undefined ? {} : { prepareMessage: deps.prepareMessage }),
    createMessage: text => deps.createMessage(text),
    onSubmitted: () => {
      if (deps.isDisposed()) return
      deps.removeCommittedShellCard()
    },
  }, submitted), {
    diag: deps.diag,
    sessionId: () => deps.scope.sessionId,
    onResult: outcome => {
      deps.onSettled()
      if (deps.isDisposed()) return
      if (outcome !== 'ok') {
        deps.terminalAck(`shell submit ${outcome}`)
        reportFailure(
          outcome === 'indeterminate' ? 'uncertain' : 'not-submitted',
          outcome === 'indeterminate'
            ? 'shell session write result is indeterminate — do not retry automatically'
            : 'the shell result was not written to the session',
        )
      }
    },
    onCancel: () => {
      deps.onSettled()
      if (deps.isDisposed()) return
      deps.terminalAck('shell submit cancelled')
      reportFailure('not-submitted', 'the shell submission was cancelled')
    },
    onError: error => {
      deps.onSettled()
      if (deps.isDisposed()) return
      deps.terminalAck('shell submit failure')
      const message = `shell submit failed: ${safeErrorMessage(error)}`
      deps.notify(message, 'error')
      failureReason = message
      reportFailure('not-submitted', message)
    },
  })
}

// ── Queue pull-back (Alt+Up) ───────────────────────────────────────────────

/** One pullable queue content block. Structurally the Direct `ContentBlock`
 * union; the runner projects it so this module never imports the Host type. */
export type PullableQueueBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly attachment: unknown }
  | { readonly type: 'file'; readonly attachment: unknown }

/** One pullable queued occurrence (the runner's semantic queue projection).
 * `content` stays structural: the runner projects the Host content blocks.
 * `rpcId` is the occurrence's exact request identity when it has one: the
 * recall's committed removal retires that local echo by identity. */
export interface PullableQueueMessage {
  readonly id: string
  readonly content: readonly unknown[]
  readonly rpcId?: string
}

/** The runner-supplied operations the Alt+Up queue pull-back drives. */
export interface PullBackQueueDeps {
  readonly isDisposed: () => boolean
  /** The subagent viewer is read-only: a pull-back there would target the parent. */
  readonly isViewing: () => boolean
  /** The live Agent identity (structural). */
  readonly currentAgent: () => { readonly session: { readonly id: string } } | undefined
  /** Capture the owner subject token synchronously (identity fence). */
  readonly captureOwnerToken: () => unknown
  /** Whether a captured owner token is still the current owner. */
  readonly isOwnerTokenCurrent: (token: unknown) => boolean
  /** Capture the live session scope for the writer admission (throws if absent). */
  readonly requireLiveScope: () => LiveSessionScope
  /** The queued occurrences to pull back (`undefined` = no projection). */
  readonly readPullableQueue: (sessionId: string) => readonly PullableQueueMessage[] | undefined
  /** A transition is queued or already holds the barrier. */
  readonly isTransitionPending: () => boolean
  /** `SessionRuntime.withWriter`: the scope-bound writer admission. */
  readonly withWriter: <T>(scope: LiveSessionScope, task: () => Promise<T>) => Promise<T>
  /** The official single-item queue removal. */
  readonly updateQueue: (
    sessionId: string,
    messageId: string,
    operation: { readonly kind: 'remove' },
  ) => Promise<WriteOutcome>
  /** Park one confirmed recall until its transition settles. */
  readonly deferQueueRecall: (recall: PendingQueueRecall) => void
  /** Retire the local echo of one occurrence a COMMITTED recall removal
   *  removed. A removal only proves the occurrence left the inbox, so a
   *  genuine removal settles its exact identity here — the canceled splice
   *  itself is never treated as a business terminal. */
  readonly dismissLocalSubmission?: (rpcId: string) => void
  /** Stage one durable queued image as a recalled draft; returns its id + placeholder. */
  readonly stageRecalledImage: (attachment: unknown) => { readonly id: number; readonly placeholder: string }
  /** Drop one staged recalled draft. */
  readonly discardStagedDraft: (kind: 'image' | 'file', id: number) => void
  /** Pin the recalled drafts for the duration of the writer section. */
  readonly pinRecalledDrafts: (text: string) => () => void
  /** The semantic queue pull-back staging seams. */
  readonly readDraft: () => string
  readonly writeDraft: (text: string) => void
  readonly notify: (message: string, kind: 'info' | 'error') => void
  readonly refreshPendingInput: () => void
  readonly diag: Diag
  /**
   * M4 PR4: open the accepted business-write lifetime of the queue mutation
   * (`dequeue` is a real queue write). The release runs at this workflow's
   * EXISTING terminal callbacks, never on an arbitrary timer.
   */
  readonly beginClientWrite: () => () => void
}

/**
 * Alt+Up queue pull-back: refuse the WHOLE gesture when any queued occurrence
 * carries a durable generic FILE (no official Client can re-bind a stored
 * file's upload receipt, on either backend), then stage every remaining
 * occurrence as recalled drafts (durable image refs are reused), and remove
 * each occurrence FIFO through the semantic writer. The queue is spliced only
 * after the drafts are staged; a confirmed prefix is reflected only after
 * settlement. A waiting transition defers the local representation to
 * {@link PendingQueueRecall}.
 *
 * The FILE refusal reads the Host occurrence's RAW content, never the queue
 * pane's display text: a `📄` marker in a text block is ordinary text, and a
 * display projection can never decide what the Host really holds. It runs
 * before any draft is staged and before any occurrence is removed, so a
 * refused recall leaves the queue byte-for-byte unchanged.
 */
export function pullBackQueue(deps: PullBackQueueDeps): void {
  if (deps.isDisposed() || deps.isViewing()) return
  const queuedAgent = deps.currentAgent()
  if (queuedAgent === undefined) return
  const queuedSubject = deps.captureOwnerToken()
  // The scope-bound writer admission for the pull-back removals: ONE atomic
  // capture with the subject fence above.
  const queuedScope = deps.requireLiveScope()
  const queued = deps.readPullableQueue(queuedAgent.session.id)
  if (queued === undefined || queued.length === 0) return
  if (queued.some(message => message.content.some(raw => (raw as PullableQueueBlock).type === 'file'))) {
    deps.notify(
      'Cannot recall queued messages containing files. Use /queue to remove the file-bearing message, then press Alt+Up again.',
      'error',
    )
    return
  }
  // Multimodal queued messages (durable images) ARE pullable: each block
  // becomes a RECALLED draft. The queue is spliced ONLY after the drafts are
  // staged (a failure keeps the queue intact).
  let recalledText = ''
  const staged: { kind: 'image' | 'file'; id: number }[] = []
  const recalledEntries: { text: string; staged: { kind: 'image' | 'file'; id: number }[] }[] = []
  try {
    const lines: string[] = []
    for (const message of queued) {
      const messageStaged: { kind: 'image' | 'file'; id: number }[] = []
      const parts: string[] = []
      for (const raw of message.content) {
        const block = raw as PullableQueueBlock
        if (block.type === 'text') {
          parts.push(block.text)
        } else if (block.type === 'image') {
          const draft = deps.stageRecalledImage(block.attachment)
          staged.push({ kind: 'image', id: draft.id })
          messageStaged.push({ kind: 'image', id: draft.id })
          parts.push(draft.placeholder)
        }
      }
      const messageText = parts.join('')
      lines.push(messageText)
      recalledEntries.push({ text: messageText, staged: messageStaged })
    }
    recalledText = lines.join('\n\n')
  } catch (error) {
    // The recalled drafts could not be staged (capacity): roll back the drafts
    // staged so far and keep the queue fully intact — nothing removed, no
    // capacity leaked.
    for (const entry of staged) deps.discardStagedDraft(entry.kind, entry.id)
    deps.notify(safeErrorMessage(error), 'error')
    return
  }
  // Pin recalled refs before the first async boundary. The editor still lacks
  // these placeholders until the semantic queue removal commits, so an
  // attach-time prune must not delete them in the meantime.
  const releaseRecalled = deps.pinRecalledDrafts(recalledText)
  let draftApplied = false
  let settledRemovals = 0
  let failureKind: 'transition' | 'stale' | 'archive' | 'indeterminate' | 'cancelled' | undefined
  let archiveRefusalNotice: string | undefined
  const discardStaged = (from = 0): void => {
    for (const entry of recalledEntries.slice(from)) {
      for (const attachment of entry.staged) deps.discardStagedDraft(attachment.kind, attachment.id)
    }
  }
  let deferredToTransition = false
  const deferRecalledToTransition = (count: number): void => {
    discardStaged(count)
    const restoreText = recalledEntries.slice(0, count).map(entry => entry.text).join('\n\n')
    deps.deferQueueRecall({
      commit: () => {
        discardStaged()
        releaseRecalled()
      },
      abort: () => {
        if (deps.isDisposed() || !deps.isOwnerTokenCurrent(queuedSubject)) {
          discardStaged()
          releaseRecalled()
          return
        }
        if (restoreText !== '') {
          const current = deps.readDraft()
          deps.writeDraft(current === '' ? restoreText : `${restoreText}\n\n${current}`)
        }
        deps.refreshPendingInput()
        releaseRecalled()
      },
    })
    deferredToTransition = true
  }
  // Remove each pulled-back occurrence through the official single-item queue
  // mutation, FIFO admission keeps pending input behind it; confirmed removals
  // are reflected only after each settlement. The write enters through the
  // submission runtime's writer admission.
  // M4 PR4: this accepted queue mutation holds ONE business-write lifetime
  // until its existing terminal callbacks below; a Client reload must not
  // retire while the removal is still in flight.
  const endQueueWrite = deps.beginClientWrite()
  runOwned('queue pull-back', () => deps.withWriter(queuedScope, async () => {
    try {
      if (deps.isDisposed()) {
        for (const entry of staged) deps.discardStagedDraft(entry.kind, entry.id)
        return
      }
      if (!deps.isOwnerTokenCurrent(queuedSubject)) {
        discardStaged()
        deps.notify('the session changed while pulling messages back — try again', 'info')
        return
      }
      const outcomes: WriteOutcome[] = []
      for (const message of queued) {
        const next = await deps.updateQueue(
          queuedAgent.session.id,
          message.id,
          { kind: 'remove' },
        )
        outcomes.push(next)
        if (next.kind !== 'committed') break
        settledRemovals += 1
        // The committed removal is the ONLY business terminal for this
        // occurrence: retire its exact local echo now (a canceled splice alone
        // never proves a business cancel).
        if (message.rpcId !== undefined) deps.dismissLocalSubmission?.(message.rpcId)
      }
      const outcome = outcomes[outcomes.length - 1]!
      const confirmed = recalledEntries.slice(0, settledRemovals)
      // Final disposal may happen while the semantic removal is in flight.
      // Leave recalled refs owned by this dead workflow rather than touching
      // the disposed app; in particular, an indeterminate removal must never
      // discard the only local representation.
      if (deps.isDisposed()) return
      if (deps.isTransitionPending()) {
        const preserveCount = outcome.kind === 'committed' || outcome.kind === 'indeterminate'
          ? recalledEntries.length
          : settledRemovals
        deferRecalledToTransition(preserveCount)
        return
      }
      if (outcome.kind === 'committed') {
        const current = deps.readDraft()
        deps.writeDraft(recalledText === '' ? current : current === '' ? recalledText : `${recalledText}\n\n${current}`)
        draftApplied = true
        deps.refreshPendingInput()
        return
      }
      if (outcome.kind === 'indeterminate') {
        // Keep the staged recalled refs visible for manual review. The queue
        // state is unknown, so this must not silently discard the only local
        // representation or trigger an automatic retry.
        const current = deps.readDraft()
        deps.writeDraft(recalledText === '' ? current : current === '' ? recalledText : `${recalledText}\n\n${current}`)
        draftApplied = true
        deps.notify('queue pull-back result is indeterminate — do not retry automatically', 'error')
        return
      }
      // A known refusal means only the confirmed prefix was removed. Preserve
      // that prefix in the draft and release staged refs for rows that remain
      // in the queue; never pretend this was atomic.
      discardStaged(confirmed.length)
      const confirmedText = confirmed.map(entry => entry.text).join('\n\n')
      if (confirmedText !== '') {
        const current = deps.readDraft()
        deps.writeDraft(current === '' ? confirmedText : `${confirmedText}\n\n${current}`)
      }
      draftApplied = true
      if (outcome.kind === 'cancelled') throw cancellationError('queue pull-back cancelled')
      const failure = outcome.kind === 'rejected' ? outcome.error.message : outcome.reason
      deps.notify(`queue pull-back stopped after ${confirmed.length} message${confirmed.length === 1 ? '' : 's'}: ${failure}`, 'error')
      deps.refreshPendingInput()
    } catch (error) {
      // Preserve or discard local representations before releasing the writer
      // barrier. A waiting transition must not overtake this reconciliation
      // and prune/cross-session the recalled draft.
      if (deps.isDisposed()) {
        discardStaged()
        throw error
      }
      if (deps.isTransitionPending()) {
        if (!draftApplied) {
          deferRecalledToTransition(isCancellation(error) ? settledRemovals : recalledEntries.length)
        }
        failureKind = 'transition'
        throw error
      }
      if (draftApplied) throw error
      if (error instanceof TransitionInProgressError) {
        discardStaged()
        failureKind = 'transition'
        throw error
      }
      if (!deps.isOwnerTokenCurrent(queuedSubject)) {
        discardStaged()
        failureKind = 'stale'
        throw error
      }
      if (isCancellation(error)) {
        discardStaged(settledRemovals)
        const confirmedText = recalledEntries.slice(0, settledRemovals).map(entry => entry.text).join('\n\n')
        if (confirmedText !== '') {
          const current = deps.readDraft()
          deps.writeDraft(current === '' ? confirmedText : `${confirmedText}\n\n${current}`)
        }
        draftApplied = true
        failureKind = 'cancelled'
        throw error
      }
      const current = deps.readDraft()
      deps.writeDraft(recalledText === '' ? current : current === '' ? recalledText : `${recalledText}\n\n${current}`)
      draftApplied = true
      failureKind = 'indeterminate'
      throw error
    } finally {
      // Release the pin while the writer still owns the barrier. The outer
      // finally is idempotent and only covers pre-entry refusal.
      if (!deferredToTransition) releaseRecalled()
    }
  }).catch(error => {
    // A pre-entry refusal never enters the callback above, so its staged
    // representation is reconciled by this outer catch only. A frozen
    // transition and a superseded capture are DIFFERENT refusals: the stale
    // one must drop the staged attachments and report the stale notice,
    // never the transition one.
    if (error instanceof TransitionInProgressError) {
      discardStaged()
      failureKind = 'transition'
    } else if (error instanceof SessionArchivedAdmissionError) {
      discardStaged()
      failureKind = 'archive'
      archiveRefusalNotice = sessionArchivedAdmissionNotice(error)
    } else if (error instanceof SessionScopeSupersededError) {
      discardStaged()
      failureKind = 'stale'
    }
    throw error
  }).finally(() => {
    if (!deferredToTransition) releaseRecalled()
  }), {
    diag: deps.diag,
    sessionId: () => deps.currentAgent()?.session.id,
    onResult: () => { endQueueWrite() },
    onError: (_error) => {
      endQueueWrite()
      if (deps.isDisposed()) return
      if (failureKind === 'transition') {
        deps.notify('a session transition is in progress — try again in a moment', 'info')
        return
      }
      if (failureKind === 'archive') {
        deps.notify(archiveRefusalNotice ?? 'Session archived — resolve or unarchive', 'info')
        return
      }
      if (failureKind === 'stale') {
        deps.notify('the session changed while pulling messages back — try again', 'info')
        return
      }
      if (failureKind === 'indeterminate') {
        deps.notify('queue pull-back result is indeterminate — do not retry automatically', 'error')
        return
      }
      if (draftApplied || failureKind === 'cancelled') return
      deps.notify('queue pull-back result is indeterminate — do not retry automatically', 'error')
    },
    onCancel: () => {
      endQueueWrite()
      if (deps.isDisposed() || draftApplied || failureKind !== undefined) return
    },
  })
}

// ── Ctrl+S steer / busy-Enter draft steer ──────────────────────────────────

/** The live steer agent identity (structural: session + activity). */
export interface SteerSubmissionAgent extends SteerSubjectLike {
  readonly status: string
}

/** The runner-supplied operations the steer sweep drives. */
export interface SteerSubmissionDeps {
  readonly isDisposed: () => boolean
  /** PR2: whether the live composer is held by a sending attempt (a held
   *  draft is still the live document — restores must not duplicate it). */
  readonly composerHeld?: () => boolean
  /** The subagent viewer is read-only: steering would target the parent. */
  readonly isViewing: () => boolean
  readonly currentAgent: () => SteerSubmissionAgent | undefined
  readonly currentGeneration: () => number
  readonly captureOwnerToken: () => unknown
  readonly isOwnerTokenCurrent: (token: unknown) => boolean
  readonly readPendingInput: (sessionId: string) => PendingInputSnapshot | undefined
  readonly draftHasAttachments: (text: string) => boolean
  readonly draftHasImages: (text: string) => boolean
  /** Merge the draft into the editor; returns whether it came back VERBATIM. */
  readonly mergeDraftIntoEditor: (text: string) => boolean
  /**
   * PR3-B §7.3 (F2): restore a STALE submission's text with its pinned
   * ownership SUBJECT (the owner-replacement discriminator; a same-owner
   * invalidation is not a replacement and still restores).
   */
  readonly restoreStaleDraftIntoEditor: (
    text: string,
    capturedSubject?: unknown,
    ownerRequestId?: string,
  ) => 'merged-verbatim' | 'merged' | 'dropped'
  readonly notify: (message: string, kind: 'info' | 'error') => void
  readonly acceptSubmitAck: () => number
  readonly settleLocalSubmission: (requestId: string) => void
  readonly settleSubmitAck: (reason: string, options: { readonly token: number; readonly terminal: true }) => void
  /** Install the local steer echo with the gesture-resolved delivery mode. */
  readonly beginLocalSteerEcho: (input: {
    readonly requestId: string
    readonly text: string
    readonly running: boolean
    readonly sessionId: string
    readonly generation: number
    readonly ackToken: number
  }) => void
  readonly takeSubmitTurn: () => { readonly wait: Promise<void>; readonly release: () => void }
  readonly pinDraftAttachments: (text: string) => () => void
  readonly persistAfterSession?: (
    resolveSession: () => Promise<string | undefined>,
    persist?: (sessionId: string | undefined) => void,
  ) => Promise<void>
  readonly ensureSession: () => Promise<void>
  readonly activateFirstSession?: (
    trigger: import('../session/runtime.ts').FirstSessionActivationTrigger,
  ) => import('../session/runtime.ts').FirstSessionActivationAttempt
  readonly capturePendingFirstActivation?: (
    options?: { readonly joinedByInput?: boolean },
  ) => import('../session/runtime.ts').FirstSessionActivationAttempt | undefined
  readonly isLiveScopeCurrent?: (scope: LiveSessionScope) => boolean
  readonly withPromptAdmission: <T>(
    agent: SteerSubmissionAgent,
    hasImages: boolean,
    task: () => Promise<T>,
  ) => Promise<T>
  /** M6 PR-C C3: the presence prerequisite (absent on the Direct branch) —
   *  awaited before the steer/queue admission so this Client never starts its
   *  own new Turn on an unACKed session view. */
  readonly ackPromptView?: () => Promise<PromptViewAck>
  readonly prepareMessage: (text: string, requestId: string) => Promise<PreparedMessage>
  readonly markDispatch: (sessionId: string) => void
  readonly restoreSubmissionDraft: (text: string, ownerRequestId?: string, originSubject?: unknown) => void
  readonly notifySubmissionFailure: (error: unknown) => void
  readonly consumeDraftAttachments: (text: string) => void
  readonly writerSection: <T>(task: () => Promise<T>) => Promise<T>
  readonly pendingInputReader: PendingInputReader
  readonly writer: Pick<SessionWriter, 'prompt' | 'updateQueue'>
  readonly diag: Diag
}

/** One steer gesture: the draft, whether it is the busy-Enter DRAFT-ONLY
 * gesture, and the call site's history-persist closure. */
export interface SteerSubmissionInput {
  readonly text: string
  readonly onlyDraft: boolean
  readonly persistHistory?: (sessionId: string | undefined) => void
  /** PR2: the composer submission attempt this draft-steer belongs to (the
   *  ordinary-prompt attempt opened by the renderer admission). Absent keeps
   *  the historical (pre-PR2) settlement. */
  readonly attempt?: PromptAttemptHooks
  /** PR2: registers an effect that must run at the Host ACCEPTANCE boundary
   *  (the history row write). Only meaningful with {@link attempt}. */
  readonly deferAccepted?: (effect: () => void) => void
  /** PR2: hands the minted submission identity to the attempt owner (the
   *  acceptance publishes THAT local echo). Only meaningful with
   *  {@link attempt}. */
  readonly onRequestIdentity?: (requestId: string) => void
}

/**
 * Ctrl+S steer-all sweep (`onlyDraft: false`) or the busy-Enter DRAFT-ONLY
 * steer (`onlyDraft: true`): the pre-flight payload gate, the shared FIFO
 * turn, the deferred-start persist, the image admission window, `steerAll`'s
 * occurrence sweep and its terminal ack/echo/consume settlement.
 */
export function steer(deps: SteerSubmissionDeps, input: Omit<SteerSubmissionInput, 'onlyDraft'>): void {
  steerSubmission(deps, { ...input, onlyDraft: false })
}

/** The busy-Enter gesture: steer the draft ONLY, never the queue. */
export function deliverBusy(deps: SteerSubmissionDeps, input: Omit<SteerSubmissionInput, 'onlyDraft'>): void {
  steerSubmission(deps, { ...input, onlyDraft: true })
}

function steerSubmission(deps: SteerSubmissionDeps, input: SteerSubmissionInput): void {
  const text = input.text
  const onlyDraft = input.onlyDraft
  const persistHistory = input.persistHistory
  // PR2: one settle gate for this gesture's attempt (exactly-one hook).
  let attemptSettled = false
  let attemptWasAccepted = false
  const attemptAccepted = (officialRequestId?: string): void => {
    if (attemptSettled || input.attempt === undefined) return
    attemptSettled = true
    attemptWasAccepted = true
    input.attempt.onAccepted(officialRequestId)
  }
  const attemptRejected = (): void => {
    if (attemptSettled || input.attempt === undefined) return
    attemptSettled = true
    input.attempt.onRejected()
  }
  const attemptUnknown = (): void => {
    if (attemptSettled || input.attempt === undefined) return
    attemptSettled = true
    input.attempt.onUnknown()
  }
  // The subagent viewer is read-only: steering would send to the PARENT
  // session. Refuse with a notice and restore the draft.
  if (deps.isViewing()) {
    // This gesture's own attempt owns the hold (if any): the unbound-hold
    // same-text rule keeps its live document intact.
    if (text.trim() !== '') deps.restoreSubmissionDraft(text)
    deps.notify('viewing a subagent — Esc returns before steering', 'info')
    attemptRejected()
    return
  }
  // The payload verdict is computed ONCE here on the SERIALIZED wire form and
  // passed to steerAll (app/submission/steer.ts never guesses shell/image semantics): `!` /
  // `!!` shell modes make a bare prefix a payload, attachment placeholders
  // make an empty-text draft a payload, whitespace alone is not.
  const draftHasPayload = text.trim() !== '' || deps.draftHasAttachments(text)
  // The empty-Ctrl+S gate: nothing to steer is a clean no-op BEFORE any
  // runOwned / ensureSession work — the deferred-start contract (an empty
  // Ctrl+S must never create the session).
  const pendingAgent = deps.currentAgent()
  const pendingForGate = pendingAgent === undefined
    ? undefined
    : deps.readPendingInput(pendingAgent.session.id)
  // An unavailable projection is not an empty queue. Let steerAll report that
  // stale read unless this is the draft-only policy, which never depends on
  // queue state.
  if (pendingForGate !== undefined || deps.currentAgent() === undefined || onlyDraft) {
    if (!steerHasPayload(draftHasPayload, {
      onlyDraft,
      queuedCount: pendingForGate === undefined
        ? 0
        : pendingForGate.items.filter(item => item.placement === 'queued').length,
      liveAgent: deps.currentAgent() !== undefined,
    })) {
      // A parked next-step steering occurrence is not a lost message — the
      // official contract leaves it in the inbox until the next wake — but an
      // empty Ctrl+S must not be a SILENT no-op: explain the official recovery.
      if (pendingForGate !== undefined && hasParkedSteering(pendingForGate)) {
        if (text !== '') deps.restoreSubmissionDraft(text)
        deps.notify(PARKED_STEERING_NOTICE, 'info')
      }
      attemptRejected()
      return
    }
  }
  // Local submit acknowledgement (plan D): the row appears NOW, before the
  // awaited prepare/admission work, so an accepted Ctrl+S is never a silent
  // editor clear.
  const steerAckToken = deps.acceptSubmitAck()
  // steerAll owns restoration for queue-level cancellation; keep the enclosing
  // submit flow from restoring that same draft a second time.
  let steerRestored = false
  // The proven pre-dispatch refusal's code, captured by the settlement seam
  // below so the ack reason names it — never a generic `steer stale`.
  let steerRejectionCode: string | undefined
  // Capture the session identity before the first awaited preparation or
  // deferred-start operation.
  let capturedActivation = deps.capturePendingFirstActivation?.({ joinedByInput: true })
  const submittedAgent = capturedActivation !== undefined ? undefined : deps.currentAgent()
  const submittedGeneration = deps.currentGeneration()
  const submittedSubject = deps.captureOwnerToken()
  let activatedScope: LiveSessionScope | undefined
  let activationSuperseded = false
  // The steered draft's correlation identity, minted before the first
  // asynchronous preparation await.
  const steerRequestId = randomUUID()
  // PR2: bind the gesture's echo identity to its attempt (the acceptance
  // publishes exactly this record).
  if (input.attempt !== undefined) input.onRequestIdentity?.(steerRequestId)
  // The delivery mode RESOLVED AT THE GESTURE for the draft prompt.
  let steerDelivery: 'queue' | 'steer' | undefined
  if ((draftHasPayload || onlyDraft) && submittedAgent !== undefined) {
    const running = submittedAgent.status === 'running'
    steerDelivery = running ? 'steer' : 'queue'
    if (draftHasPayload) {
      deps.beginLocalSteerEcho({
        requestId: steerRequestId,
        text,
        running,
        sessionId: submittedAgent.session.id,
        generation: submittedGeneration,
        ackToken: steerAckToken,
      })
    }
  }
  const submitTurn = deps.takeSubmitTurn()
  // An owned workflow: the send's outcome drives the draft restore and the
  // notices. Reserve the referenced drafts SYNCHRONOUSLY (same call stack that
  // left the editor): ensureSession() is async on a deferred start, and no
  // await may precede the reservation.
  runOwned('steer', () => runReservedSubmit({
    reserve: (t) => {
      try {
        const releasePin = deps.pinDraftAttachments(t)
        // RBS-2: bind/start the ONE Remote first-owner activation SYNCHRONOUSLY
        // at reservation admission, before `await submitTurn.wait`, so a queued
        // no-owner steer cannot later adopt a different Workspace or Connection.
        if (capturedActivation === undefined && submittedAgent === undefined && deps.activateFirstSession !== undefined) {
          capturedActivation = deps.activateFirstSession('input')
        }
        return () => {
          try {
            releasePin()
          } finally {
            submitTurn.release()
          }
        }
      } catch (error) {
        submitTurn.release()
        throw error
      }
    },
    run: async (_text, releaseReservation) => {
      await submitTurn.wait
      if (deps.isDisposed()) return
      // The deferred-start gate: the steered draft's history row is written
      // AFTER the session exists, with the FINAL session id. The Split Client
      // has no file writer, but its resolver still runs so session creation,
      // FIFO and owner-token ordering are identical.
      const resolveSession = async (): Promise<string | undefined> => {
        if (capturedActivation !== undefined) {
          const settled = await capturedActivation.promise
          if (deps.isDisposed()) return undefined
          if (settled.kind === 'ready') {
            activatedScope = settled.scope
            return settled.scope.sessionId
          }
          if (settled.kind === 'superseded') {
            if (settled.reason !== 'lifecycle-aborted') activationSuperseded = true
            return undefined
          }
          if (settled.kind === 'committed-not-ready') {
            throw new Error(settled.message)
          }
          throw settled.error instanceof Error ? settled.error : new Error(settled.message)
        }
        await deps.ensureSession()
        if (deps.isDisposed()) return undefined
        if (submittedAgent !== undefined && !deps.isOwnerTokenCurrent(submittedSubject)) return undefined
        return deps.currentAgent()?.session.id
      }
      const persist = (sessionId: string | undefined): void => {
        if (deps.isDisposed()) return
        if (submittedAgent !== undefined && !deps.isOwnerTokenCurrent(submittedSubject)) return
        // PR2: the accepted-history row completes at the Host acceptance,
        // never at the attempt's dispatch (a proven-unreceived prompt
        // leaves no "sent" row).
        if (input.attempt !== undefined && input.deferAccepted !== undefined) {
          input.deferAccepted(() => { persistHistory?.(sessionId) })
        } else {
          persistHistory?.(sessionId)
        }
      }
      if (deps.persistAfterSession === undefined) await resolveSession()
      else await deps.persistAfterSession(resolveSession, persist)
      if (deps.isDisposed()) return
      if (activationSuperseded
        || (activatedScope !== undefined && deps.isLiveScopeCurrent !== undefined && !deps.isLiveScopeCurrent(activatedScope))
        || (submittedAgent !== undefined && !deps.isOwnerTokenCurrent(submittedSubject))) {
        // PR3-B §7.3 (F2): the stale restore may be suppressed — only when
        // the pinned owner was genuinely REPLACED and the renderer drops
        // drafts at committed switches (the implementation decides; a
        // same-owner invalidation still restores).
        const restored = deps.restoreStaleDraftIntoEditor(text, submittedSubject, steerRequestId)
        deps.settleLocalSubmission(steerRequestId)
        deps.settleSubmitAck('steer stale', { token: steerAckToken, terminal: true })
        deps.notify(restored === 'merged-verbatim' ? 'the session changed while sending — try again'
          : restored === 'merged' ? 'the draft changed while sending — review it before submitting again (the earlier text was preserved below)'
            : 'the session changed while sending — the draft was cleared by the switch', 'error')
        attemptRejected()
        return
      }
      const steerAgent = deps.currentAgent()
      if (steerAgent === undefined) {
        // Nothing can be sent (degraded resolve after a successful creation):
        // the ack row must not outlive the submission.
        deps.settleLocalSubmission(steerRequestId)
        deps.settleSubmitAck('steer resolved without an agent', { token: steerAckToken, terminal: true })
        attemptRejected()
        return
      }
      const agentForSteer = submittedAgent ?? steerAgent
      const generationForSteer = submittedAgent === undefined ? deps.currentGeneration() : submittedGeneration
      const steerSubject = submittedAgent === undefined ? deps.captureOwnerToken() : submittedSubject
      // A deferred start now has its session identity: resolve the gesture's
      // delivery mode and install the local echo before the async admission.
      if (submittedAgent === undefined && (draftHasPayload || onlyDraft)) {
        const running = agentForSteer.status === 'running'
        steerDelivery = running ? 'steer' : 'queue'
        if (draftHasPayload) {
          deps.beginLocalSteerEcho({
            requestId: steerRequestId,
            text,
            running,
            sessionId: agentForSteer.session.id,
            generation: generationForSteer,
            ackToken: steerAckToken,
          })
        }
      }
      // The draft message is prepared BEFORE the send: admission is async I/O.
      // M6 PR-C C3: the presence prerequisite, ahead of the admission window —
      // a refused/unconfirmed session view refuses the steer/queue delivery
      // truthfully and NEVER replays it.
      // The presence refusal settlement, shared by the admission gate and the
      // send-boundary re-check: the draft stays editable, the ack/echo rows
      // settle truthfully, and nothing is dispatched or replayed.
      const refuseSteerForPresence = (ack: Exclude<PromptViewAck, { readonly kind: 'confirmed' }>): void => {
        deps.restoreSubmissionDraft(text, steerRequestId, steerSubject)
        steerRestored = true
        deps.settleLocalSubmission(steerRequestId)
        deps.settleSubmitAck(
          ack.kind === 'refused' ? 'steer session view refused' : 'steer session view unconfirmed',
          { token: steerAckToken, terminal: true },
        )
        deps.notify(
          ack.kind === 'refused'
            ? 'the Host refused this Client\'s session view — the message was not sent'
            : 'this Client\'s session view could not be confirmed — the message was not sent (do not retry automatically)',
          'error',
        )
        if (ack.kind === 'refused') attemptRejected()
        else attemptUnknown()
      }
      if (deps.ackPromptView !== undefined) {
        const ack = await deps.ackPromptView()
        if (ack.kind !== 'confirmed') {
          refuseSteerForPresence(ack)
          return
        }
      }
      const admission = await deps.withPromptAdmission(
        agentForSteer,
        deps.draftHasImages(text),
        async (): Promise<
          | { readonly kind: 'stale' }
          | { readonly kind: 'delivered'; readonly outcome: Awaited<ReturnType<typeof steerAll>> }
        > => {
          const prepared = await deps.prepareMessage(text, steerRequestId)
          if (deps.isDisposed()) return { kind: 'stale' }
          // Re-check the identity after async admission, before entering the
          // writer barrier.
          if (!deps.isOwnerTokenCurrent(steerSubject)) {
            // PR3-B §7.3 (F2): the stale restore may be suppressed — only
            // when the pinned owner was genuinely REPLACED and the renderer
            // drops drafts at committed switches.
            const restored = deps.restoreStaleDraftIntoEditor(text, steerSubject, steerRequestId)
            deps.settleLocalSubmission(steerRequestId)
            deps.settleSubmitAck('steer stale', { token: steerAckToken, terminal: true })
            deps.notify(restored === 'merged-verbatim' ? 'the session changed while sending — try again'
              : restored === 'merged' ? 'the draft changed while sending — review it before submitting again (the earlier text was preserved below)'
                : 'the session changed while sending — the draft was cleared by the switch', 'error')
            attemptRejected()
            return { kind: 'stale' }
          }
          // M6 PR-C C3: the presence currentness re-check AT the send
          // boundary — the async admission window may have carried a display
          // change or a transport rollover. The fast path is local while the
          // committed view is still current.
          if (deps.ackPromptView !== undefined) {
            const ack = await deps.ackPromptView()
            if (ack.kind !== 'confirmed') {
              refuseSteerForPresence(ack)
              return { kind: 'stale' }
            }
          }
          // T1 BEFORE the dispatch.
          deps.markDispatch(agentForSteer.session.id)
          let outcome: Awaited<ReturnType<typeof steerAll>>
          try {
          outcome = await steerAll({
            currentSubject: () => deps.isDisposed() ? undefined : agentForSteer,
            currentGeneration: () => generationForSteer,
            notify: (message, kind) => {
              if (deps.isDisposed()) return
              deps.notify(message, kind)
            },
            restoreDraft: (draft) => {
              if (deps.isDisposed()) return false
              // PR3-B §7.3 (F2): steerAll aborts stale for TWO shapes — a
              // same-owner generation bump (queue races; the restore MUST
              // happen) and a genuinely REPLACED owner (the TSP switch
              // authority dropped the outgoing draft; restoring would reseed
              // the new session's composer). Route BOTH through the stale
              // restore member with the pinned SUBJECT: it suppresses only
              // the replaced-owner shape on a switch-dropping renderer (the
              // ownership authority's opaque-ref comparison — never a raw
              // session-id match, which A→B→A would defeat).
              const restored = deps.restoreStaleDraftIntoEditor(draft, steerSubject, steerRequestId)
              steerRestored = true
              return restored === 'merged-verbatim'
            },
            // The admitted steer writer must never re-read the transition gate:
            // the writerSection holds the barrier, so a transition that arrives
            // while the sweep is in flight WAITS for the WHOLE writer.
            fence: () => deps.isDisposed(),
            writerSection: deps.writerSection,
            fenceNotice: () => 'a session transition is in progress — try again in a moment',
            // PROVEN pre-dispatch refusal (the M3 `session/writer-held`
            // insertion point): the submission owner restores the draft and
            // surfaces the refusal's OWN message/guidance — never "try again".
            onRejected: (error, steeredCount) => {
              if (deps.isDisposed()) return
              // PR2: an ALREADY-ACCEPTED draft must never come back into the
              // editor (the Host took it; the late refusal is execution-level).
              if (attemptWasAccepted) {
                steerRestored = true
                steerRejectionCode = error.code
                return
              }
              // PR2: a HELD draft is still the live document — the merge
              // would duplicate it; the attempt settle below unlocks it.
              deps.restoreSubmissionDraft(text, steerRequestId, steerSubject)
              steerRestored = true
              steerRejectionCode = error.code
              const steered = steeredCount > 0
                ? ` (${steeredCount} message${steeredCount === 1 ? '' : 's'} already steered)`
                : ''
              deps.notify(`${error.message}${steered}`, 'error')
            },
            createDraft: () => prepared,
            staleNotice: () => 'the queue or session changed while sending — try again',
            mergedNotice: () => 'the draft changed while sending — review it before submitting again (the earlier text was preserved below)',
            pendingInputReader: deps.pendingInputReader,
            writer: deps.writer,
            ...(input.attempt === undefined ? {} : { onDraftAccepted: attemptAccepted }),
          },
          text,
          onlyDraft
            ? { onlyDraft: true, draftHasPayload, draftDelivery: steerDelivery }
            : { draftHasPayload, draftDelivery: steerDelivery },
          )
          } catch (error) {
            // PR2: an ACCEPTED steer's late throw (cancellation) must not reach
            // the reserved-submit restore — the committed text is never put
            // back. The outer terminal sinks transfer the attachments.
            if (attemptWasAccepted) steerRestored = true
            throw error
          }
          return { kind: 'delivered', outcome }
        },
      )
      if (admission.kind === 'stale') return
      const outcome = admission.outcome
      if (deps.isDisposed()) return
      // Only a successful send consumes the drafts. Release THIS gesture's
      // reservation first: a draft shared with another accepted submission
      // must not be retired under that sibling (its failure still needs the
      // editor line to resolve). `consume` is pin-aware.
      if (outcome === 'ok') {
        // PR2: a committed steer with NO Host-acceptance callback is NOT an
        // acceptance — it must not transfer the drafts. The attempt settles
        // unknown and the draft/attachments stay live.
        if (input.attempt !== undefined && !attemptSettled) {
          attemptUnknown()
          deps.notify('the session write committed without Host acceptance proof — review the draft before retrying', 'error')
          return
        }
        releaseReservation()
        deps.consumeDraftAttachments(text)
      }
      // Only a NON-delivered steer settles the ack row here: 'ok' waits for the
      // authoritative inbox event.
      if (outcome !== 'ok') {
        deps.settleLocalSubmission(steerRequestId)
        deps.settleSubmitAck(
          steerRejectionCode === undefined ? `steer ${outcome}` : `steer rejected: ${steerRejectionCode}`,
          { token: steerAckToken, terminal: true },
        )
        if (attemptWasAccepted) {
          // PR2: the Host already accepted this draft (an early acceptance),
          // so a late transport result only ends the presentation — the
          // delivered attachments still transfer exactly once and nothing is
          // restored or replayed.
          releaseReservation()
          deps.consumeDraftAttachments(text)
          return
        }
        if (outcome === 'indeterminate') attemptUnknown()
        else attemptRejected()
      } else if (input.attempt !== undefined && !attemptSettled) {
        // PR2: a committed steer with NO Host-acceptance callback is NOT an
        // acceptance (the write result is never acceptance authority): the
        // attempt settles unknown and the draft stays editable.
        attemptUnknown()
        deps.notify('the session write committed without Host acceptance proof — review the draft before retrying', 'error')
        return
      }
    },
    restore: (t) => {
      // R6-1A/RFL018: this outer restore fires on a THROW after the flow's
      // awaits (e.g. the pre-dispatch ensureSession), so the owner may have
      // been replaced meanwhile. It is the STALE-restore class and goes
      // through the same policy authority with the gesture's OWN captured
      // subject — a plain origin-less restore would queue the receiver's
      // current owner and could reseed a successor's composer.
      if (!steerRestored) {
        deps.restoreStaleDraftIntoEditor(t, submittedSubject, steerRequestId)
      }
    },
  }, text), {
    diag: deps.diag,
    sessionId: () => deps.currentAgent()?.session.id,
    onError: (error) => {
      if (deps.isDisposed()) return
      deps.settleLocalSubmission(steerRequestId)
      deps.settleSubmitAck('failure', { token: steerAckToken, terminal: true })
      deps.notifySubmissionFailure(error)
      // PR2: an accepted draft's late failure still transfers its attachments
      // exactly once (the flow's reservation release already ran).
      if (attemptWasAccepted) deps.consumeDraftAttachments(text)
      attemptRejected()
    },
    onCancel: () => {
      if (deps.isDisposed()) return
      deps.settleLocalSubmission(steerRequestId)
      deps.settleSubmitAck('steer cancelled', { token: steerAckToken, terminal: true })
      if (attemptWasAccepted) deps.consumeDraftAttachments(text)
      attemptRejected()
    },
  })
}

// ── HostCommandPort submission + agent-facing fallback ─────────────────────

/** One committed command execution as the runtime reads it (structural). */
export interface HostCommandExecutionLike {
  readonly commandId: string
  readonly result: { readonly kind: string }
}

/** The runner-supplied operations the HostCommand submission drives. */
export interface HostCommandSubmissionDeps {
  readonly isDisposed: () => boolean
  readonly notify: (message: string, kind: 'info' | 'error') => void
  readonly loggerError: (message: string) => void
  readonly readDraft: () => string
  readonly mergeDraftIntoEditor: (text: string) => boolean
  readonly restoreSubmissionDraft: (text: string, ownerRequestId?: string, originSubject?: unknown) => void
  readonly consumeDraftAttachments: (text: string) => void
  readonly pinDraftAttachments: (text: string) => () => void
  readonly settleLocalSubmission: (requestId: string) => void
  readonly settleSubmitAck: (reason: string, options: { readonly token: number; readonly terminal: true }) => void
  readonly notifySubmissionFailure: (error: unknown) => void
  readonly isScopeCurrent: (scope: LiveSessionScope) => boolean
  readonly refuseByTransitionFence: (text: string) => void
  /** The FINAL-catalog attachment refusal for this line (`undefined` = allowed). */
  readonly lateAttachmentRefusal: () => string | undefined
  readonly isTuiOwnedCommand: () => boolean
  readonly commandPlaneOwnsLine: () => boolean
  /** Begin the TUI navigation-intent section for ONE TUI-owned navigation
   *  command execution, AFTER the early refusal windows and against the final
   *  route facts. Returns the finish callback (settle owned recalls + release)
   *  or undefined when the name is not a TUI navigation command. */
  readonly beginNavigationIntent: (name: string | undefined) => (() => void) | undefined
  readonly submittedHostClaim: () => { readonly claimed: boolean; readonly attachments?: unknown } | undefined
  readonly commandSignal: () => AbortSignal
  /** The command-plane invocation (the runner wraps it in `withCommandDelivery`). */
  readonly invokeCommandPlane: (input: {
    readonly toggled: string
    readonly commandPlaneLine: boolean
    readonly tuiOwnedCommand: boolean
    /** The FINAL genuine Host claim declares `input.attachments: true`: the
     * Host route may stage the frozen file snapshot and encode the images. */
    readonly hostAttachmentsDeclared: boolean
    readonly preparedAttachments: PreparedCommandAttachments
    readonly signal: AbortSignal
  }) => Promise<HostCommandOutcome>
  readonly beginCommandSettlement: () => void
  readonly abortCommandSettlement: () => void
  readonly settleCommandSettlement: () => void
  readonly trackSettlementWork: (work: Promise<unknown>) => void
  readonly captureCommandHealthRef: () => unknown
  readonly clearCommandHealthError: (ref: unknown) => void
  readonly recordCommandHealthError: (ref: unknown, error: unknown) => void
  readonly readCommandDraftDisposition: (commandId?: string) => 'restored' | 'suppressed' | undefined
  readonly shouldConsumeAdvertisedMiss: (execution: HostCommandExecutionLike | undefined, planeAdvertised: boolean) => boolean
  readonly isIndeterminateSkillWrite: (error: unknown) => boolean
  readonly startArtifactSave: (name: 'export' | 'transcript') => void
  readonly submitPrompt: (
    submission: PromptSubmission,
    options?: { readonly releaseReservation?: () => void },
  ) => Promise<void>
  /**
   * PR2: the composer hold settlement for THIS gesture's dispatch. Called
   * with 'rejected' whenever the command route consumes the draft through its
   * own contract (a real execution, an advertised-miss consumption) or fails
   * before the ordinary write; the nested fallback prompt instead carries the
   * attempt hooks through `submitPrompt`'s options.
   */
  readonly settleComposerHold?: (outcome: 'rejected' | 'unknown') => void
  /**
   * PR2: the INVOCATION-TIME genuine Host contract claim for this line (the
   * same authority the routing used). A claimed line WILL run as a command, so
   * the composer must be handed over BEFORE the handler runs — the handler's
   * own restored-draft producer writes into the editor and must not hit the
   * hold fence.
   */
  readonly invocationHostClaim?: () => { readonly claimed: boolean } | undefined
  /** PR2: whether THIS plane invocation runs a TUI-owned command line (the
   *  local/skill route), known before the handler executes. */
  readonly commandPlaneLineWillExecute?: () => boolean
  /**
   * PR2: the line the FINAL catalog claims as a command takes over the
   * composer through the legacy pre-clear (the command's restore-on-failure
   * contract assumes an emptied editor); this is NOT a prompt acceptance —
   * no prompt history row, no ledger publication, no attachment transfer.
   */
  readonly handComposerHoldToLegacyCommand?: () => void
  readonly commandSessionId: () => string
  readonly markTurnTransferred: () => void
  readonly diag: Diag
}

/** The per-gesture context the HostCommand submission needs. */
export interface HostCommandSubmissionInput {
  readonly text: string
  readonly toggled: string
  readonly scope: LiveSessionScope
  readonly submitRequestId: string
  readonly submitAckToken: number
  readonly generation: number
  readonly localEchoInstalled: boolean
  readonly wasAdvertisedAtSubmit: boolean
  readonly parsedName: string | undefined
  readonly submitTurn: { readonly wait: Promise<void>; readonly release: () => void }
  /** The gesture's immutable command-attachment snapshot (frozen before the
   * first await; only the final genuine Host command branch consumes it). */
  readonly preparedCommandAttachments: PreparedCommandAttachments
  /** PR3-B §7.3 (F2): the ownership subject pinned at the gesture's admission
   *  (the fallback prompt's stale-restore discriminator). */
  readonly staleSubject?: unknown
}

/**
 * HostCommandPort submission + the agent-facing fallback: the command
 * invocation window, the `WriteOutcome` classification and the draft/ack/card
 * settlement. The runner supplies the command-plane hooks; this entrypoint
 * decides when the write is consumed, restored or falls back to a prompt.
 */
export function executeHostCommandSubmission(
  deps: HostCommandSubmissionDeps,
  input: HostCommandSubmissionInput,
): void {
  const { text, toggled, scope, submitRequestId, submitAckToken, generation, localEchoInstalled, submitTurn } = input
  // HANDSHAKE PIN: the outer task's pin releases when it returns, but the
  // nested fallback pin is only established inside onResult — acquire it HERE,
  // transfer it to the nested fallback, and release it on every other exit.
  const fallbackPin = deps.pinDraftAttachments(text)
  const lateRefusal = deps.lateAttachmentRefusal()
  if (lateRefusal !== undefined) {
    // The refusal itself is derived from THIS gesture's frozen snapshot (a
    // concurrent success may have consumed the shared live draft), so the
    // complete submitted line is always restored here — the editor must be
    // able to show and re-resolve what was refused.
    fallbackPin()
    deps.restoreSubmissionDraft(text, submitRequestId, input.staleSubject)
    deps.notify(lateRefusal, 'error')
    deps.settleLocalSubmission(submitRequestId)
    deps.settleSubmitAck('attachments refused by the command declaration', { token: submitAckToken, terminal: true })
    // PR2: the gesture is refused (the draft stays editable for the retry) —
    // a held composer must be unlocked or it would stay frozen forever.
    deps.settleComposerHold?.('rejected')
    return
  }
  // The session-transition write fence is the WRITER ADMISSION itself
  // (`SessionRuntime.withWriter`): the old pre-dispatch `transitionGate.busy`
  // quick refusal is gone, so a frozen transition surfaces as the barrier's own
  // `TransitionInProgressError` and is settled below as a proven pre-dispatch
  // refusal.
  deps.markTurnTransferred()
  // Assigned inside the runOwned factory (invocation-time capture) and read by
  // the settlement sinks below.
  let commandHealthRef: unknown
  let planeAdvertised = false
  // Finished by the ONE terminal sink (result, error or cancel), after the
  // command's settlement work (the deferred `/fork` source retirement included).
  let finishNavigationIntent: (() => void) | undefined
  runOwned('command execution', () => {
    commandHealthRef = deps.captureCommandHealthRef()
    const submittedClaim = deps.submittedHostClaim()
    // Only the FINAL genuine Host claim that DECLARES `input.attachments` may
    // carry a prepared wire. The composer policy already refused a
    // non-declaring invocation; this second read keeps the fact at the moment
    // of dispatch, and a non-invocation stages nothing at all.
    const hostAttachmentsDeclared = submittedClaim?.claimed === true && submittedClaim.attachments === true
    const commandPlaneLine = deps.commandPlaneOwnsLine()
    // PR2: hand a HELD composer over to the legacy command contract BEFORE the
    // handler runs when the line will certainly execute as a command (a TUI
    // route, or a genuine Host contract claim). This is what lets the
    // command's own restore-on-failure producer write its authoritative draft
    // into the editor; a plane-owned line with NO claim (an unknown slash
    // name) keeps its hold and falls back to the ordinary prompt.
    if ((commandPlaneLine && deps.commandPlaneLineWillExecute?.() === true)
      || (input.parsedName !== undefined && deps.invocationHostClaim?.()?.claimed === true)) {
      deps.handComposerHoldToLegacyCommand?.()
    }
    planeAdvertised = commandPlaneLine && input.wasAdvertisedAtSubmit
    const tuiOwnedCommand = deps.isTuiOwnedCommand()
    // The navigation intent starts HERE: after every early refusal window and
    // against the FINAL route facts, so a genuine Host-owned navigation name
    // (a Host `/new` winning over the TUI mirror) or a line the plane does not
    // own never registers a TUI navigation intent. A leaked intent would keep
    // `gate.pending` true forever.
    if (commandPlaneLine && tuiOwnedCommand) {
      finishNavigationIntent = deps.beginNavigationIntent(input.parsedName)
    }
    // The post-command-settlement window opens HERE.
    deps.beginCommandSettlement()
    let settled: Promise<HostCommandOutcome>
    try {
      settled = Promise.resolve(deps.invokeCommandPlane({
        toggled,
        commandPlaneLine,
        tuiOwnedCommand,
        hostAttachmentsDeclared,
        preparedAttachments: input.preparedCommandAttachments,
        signal: deps.commandSignal(),
      }))
    } catch (error) {
      // A SYNCHRONOUS throw means the handler never ran: close the window
      // synchronously and rethrow.
      deps.abortCommandSettlement()
      throw error
    }
    settled = settled.then(outcome => {
      return outcome
    }).finally(deps.settleCommandSettlement)
    deps.trackSettlementWork(settled)
    return settled
  }, {
    diag: deps.diag,
    sessionId: () => deps.commandSessionId(),
    onResult: (outcome) => {
      finishNavigationIntent?.()
      // PR5 (plan §3.8): the release/cleanup bookkeeping ALWAYS runs (leak
      // prevention), but a settlement whose ORIGINAL subject was replaced
      // makes no VISIBLE mutation — the Host may finish the old command and
      // the durable Host-side settlement completes, yet the replacement
      // surface must not receive the old draft restore/consume, ack rows,
      // notices, health repaints or artifact saves.
      const scopeCurrent = deps.isScopeCurrent(scope)
      if (deps.isDisposed() || !scopeCurrent) {
        fallbackPin()
        submitTurn.release()
        deps.settleComposerHold?.('rejected')
        return
      }
      if (outcome.kind !== 'committed') {
        // A known refusal did not settle a command: restore the complete
        // submitted line while the handoff pin is held. An indeterminate
        // result may have committed — never restore or retry automatically.
        if (outcome.kind !== 'indeterminate') deps.restoreSubmissionDraft(text, submitRequestId, input.staleSubject)
        fallbackPin()
        submitTurn.release()
        deps.settleComposerHold?.(outcome.kind === 'indeterminate' ? 'unknown' : 'rejected')
        if (outcome.kind === 'cancelled') {
          deps.settleLocalSubmission(submitRequestId)
          deps.settleSubmitAck('command execution cancelled', { token: submitAckToken, terminal: true })
          return
        }
        deps.settleLocalSubmission(submitRequestId)
        deps.settleSubmitAck(
          outcome.kind === 'indeterminate' ? 'command result indeterminate' : 'command execution refused',
          { token: submitAckToken, terminal: true },
        )
        if (outcome.kind === 'indeterminate') {
          deps.notify('command result is indeterminate — do not retry automatically', 'error')
          return
        }
        deps.notify(outcome.error.message, 'error')
        return
      }
      const execution = outcome.matched
        ? outcome.execution as unknown as HostCommandExecutionLike
        : undefined
      const draftDisposition = execution === undefined
        ? undefined
        : deps.readCommandDraftDisposition(execution.commandId)
      // PR2: a held ordinary admission whose line ACTUALLY ran as a command is
      // handed over to the command's legacy pre-clear contract. The command's
      // OWN draft disposition is authoritative: a `restored` disposition means
      // the handler already wrote the authoritative retry text, so the hold is
      // merely unlocked and that text is kept. A plane-owned line that matched
      // NOTHING (an unknown slash name) is an ordinary prompt and keeps its
      // hold for the acceptance handoff.
      if (execution !== undefined) {
        if (draftDisposition === 'restored') deps.settleComposerHold?.('rejected')
        else deps.handComposerHoldToLegacyCommand?.()
      }
      const resultKind = execution?.result.kind
      // The official settlement is exactly `success` or `error`. An illegal
      // kind must fail BEFORE any committed-success side effect (health clear,
      // local-echo/ack stand-down) so it can never be presented as a consumed
      // command; the terminal failure sinks then restore the submitted line.
      if (execution !== undefined && resultKind !== 'success' && resultKind !== 'error') {
        fallbackPin()
        submitTurn.release()
        deps.settleComposerHold?.('rejected')
        throw new Error(
          `command "${input.parsedName ?? '?'}" settled an unknown result kind "${String(resultKind)}"`,
        )
      }
      if (commandHealthRef !== undefined && execution !== undefined) {
        deps.clearCommandHealthError(commandHealthRef)
      }
      // A command that RAN owns its own feedback: the submit-ack row stands
      // down here — never before execute() resolved, so the fallback followup
      // keeps its pending row.
      if (execution !== undefined) {
        deps.settleLocalSubmission(submitRequestId)
        deps.settleSubmitAck('submit consumed by a command', { token: submitAckToken, terminal: true })
      }
      // An advertised command the real session's catalog lacks: consume the
      // slash input with an explicit error — never a plain model message. The
      // refusal is a DETERMINED non-execution (the plane owned the line and the
      // handler never ran), so it hands the COMPLETE submitted line back to the
      // editor, attachments or not: swallowing a plain-text line loses the
      // user's words with no recovery path (the editor is already cleared).
      // `restoreSubmissionDraft` merges, so a draft the user typed meanwhile
      // stays ABOVE the restored line (`mergeDraft` = current + blank line +
      // submitted), and the handoff pin is still held here — it is released on
      // the way out.
      if (deps.shouldConsumeAdvertisedMiss(execution, planeAdvertised)) {
        deps.restoreSubmissionDraft(text, submitRequestId, input.staleSubject)
        deps.notify(`/${input.parsedName ?? '?'} is not available in the created session`, 'error')
        deps.settleLocalSubmission(submitRequestId)
        deps.settleSubmitAck('submit consumed by an unadvertised command', { token: submitAckToken, terminal: true })
        deps.settleComposerHold?.('rejected')
        fallbackPin()
        submitTurn.release()
        return
      }
      // The fallback follow-up still targets the CAPTURED agent.
      if (execution === undefined) {
        if (deps.isScopeCurrent(scope)) {
          runOwned('image submit', () => {
            const task = runReservedSubmit({
              // TRANSFER the handoff reservation, never a second pin.
              reserve: () => fallbackPin,
              run: (_text, releaseReservation) => deps.submitPrompt({
                text,
                scope,
                requestId: submitRequestId,
                ackToken: submitAckToken,
                generation,
                echoInstalled: localEchoInstalled,
                staleSubject: input.staleSubject,
              }, { releaseReservation }),
              restore: (t) => deps.restoreSubmissionDraft(t, submitRequestId, input.staleSubject),
            }, text)
            // This nested submission starts one callback later, so teardown
            // must reach it explicitly.
            deps.trackSettlementWork(task)
            return task
          }, {
            diag: deps.diag,
            sessionId: () => deps.commandSessionId(),
            onResult: () => { submitTurn.release() },
            onError: (error) => {
              submitTurn.release()
              deps.settleLocalSubmission(submitRequestId)
              deps.settleSubmitAck('failure', { token: submitAckToken, terminal: true })
              deps.notifySubmissionFailure(error)
              deps.settleComposerHold?.('rejected')
            },
            onCancel: () => {
              submitTurn.release()
              deps.settleLocalSubmission(submitRequestId)
              deps.settleSubmitAck('submit cancelled', { token: submitAckToken, terminal: true })
              deps.settleComposerHold?.('rejected')
            },
          })
        } else {
          fallbackPin()
          submitTurn.release()
          const verbatim = deps.mergeDraftIntoEditor(text)
          deps.settleLocalSubmission(submitRequestId)
          deps.settleSubmitAck('submit stale', { token: submitAckToken, terminal: true })
          deps.settleComposerHold?.('rejected')
          deps.notify(verbatim
            ? 'the session changed while sending — try again'
            : 'the draft changed while sending — review it before submitting again (the earlier text was preserved below)', 'error')
        }
      } else {
        // Only the official handler SUCCESS consumes this gesture's drafts; an
        // error keeps them for correction. The illegal-kind case already threw
        // above, before this settlement block.
        if (resultKind === 'success') {
          // Release THIS gesture's handoff reservation BEFORE consumption:
          // a placeholder shared with another accepted submission is still
          // reserved by that sibling, and `consume` must not retire it (the
          // sibling may fail and restore the same line). The last consumer
          // removes it.
          fallbackPin()
          submitTurn.release()
          deps.consumeDraftAttachments(text)
          const commandName = input.parsedName
          if (commandName === 'export' || commandName === 'transcript') deps.startArtifactSave(commandName)
        } else {
          if (draftDisposition !== 'restored' && draftDisposition !== 'suppressed') {
            deps.restoreSubmissionDraft(text, submitRequestId, input.staleSubject)
          }
          fallbackPin()
          submitTurn.release()
        }
      }
    },
    onError: (error) => {
      finishNavigationIntent?.()
      fallbackPin()
      submitTurn.release()
      // PR5 (plan §3.8): cleanup above ALWAYS runs; a replaced subject's
      // failure notice/health repaint must not reach the replacement surface.
      if (deps.isDisposed() || !deps.isScopeCurrent(scope)) return
      // A frozen transition refused the writer admission BEFORE any command
      // dispatch: a PROVEN pre-dispatch refusal (nothing ran), never the generic
      // command-failure / command-health-error path. Restore the draft, settle
      // the ack and surface the transition notice.
      if (error instanceof SessionArchivedAdmissionError) {
        // SB-3: nothing was dispatched. The exact draft is restored like the
        // transition refusal, with the truthful archive notice.
        deps.restoreSubmissionDraft(text, submitRequestId, input.staleSubject)
        deps.settleLocalSubmission(submitRequestId)
        deps.settleSubmitAck('submit refused by archive admission', { token: submitAckToken, terminal: true })
        deps.settleComposerHold?.('rejected')
        deps.notify(sessionArchivedAdmissionNotice(error), 'error')
        return
      }
      if (error instanceof TransitionInProgressError) {
        deps.refuseByTransitionFence(text)
        deps.settleLocalSubmission(submitRequestId)
        deps.settleSubmitAck('submit refused by transition fence', { token: submitAckToken, terminal: true })
        deps.settleComposerHold?.('rejected')
        return
      }
      const indeterminateSkill = deps.isIndeterminateSkillWrite(error)
      const draftDisposition = deps.readCommandDraftDisposition()
      if (!indeterminateSkill && draftDisposition !== 'restored' && draftDisposition !== 'suppressed') {
        deps.restoreSubmissionDraft(text, submitRequestId, input.staleSubject)
      }
      deps.settleLocalSubmission(submitRequestId)
      deps.settleSubmitAck(
        indeterminateSkill ? 'skill write result indeterminate' : 'command execution failed',
        { token: submitAckToken, terminal: true },
      )
      deps.settleComposerHold?.(indeterminateSkill ? 'unknown' : 'rejected')
      if (indeterminateSkill) {
        deps.notify('skill write result is indeterminate — do not retry automatically', 'error')
        return
      }
      if (commandHealthRef !== undefined) deps.recordCommandHealthError(commandHealthRef, error)
      const message = safeErrorMessage(error)
      try {
        deps.loggerError(`tui-runner: command execution failed: ${message}`)
      } catch {
        // The cordis logger must not block the user notice.
      }
      deps.notify(message, 'error')
    },
    onCancel: () => {
      finishNavigationIntent?.()
      fallbackPin()
      submitTurn.release()
      // PR5 (plan §3.8): same rule as onError — no visible mutation on a
      // replaced subject.
      if (deps.isDisposed() || !deps.isScopeCurrent(scope)) return
      const draftDisposition = deps.readCommandDraftDisposition()
      if (draftDisposition !== 'restored' && draftDisposition !== 'suppressed') {
        deps.restoreSubmissionDraft(text, submitRequestId, input.staleSubject)
      }
      deps.settleLocalSubmission(submitRequestId)
      deps.settleSubmitAck('command execution cancelled', { token: submitAckToken, terminal: true })
      deps.settleComposerHold?.('rejected')
    },
  })
}
