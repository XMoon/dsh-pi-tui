/**
 * The BOUND session runtime (A2 plan §1.1 phase 3): the session layer's session
 * orchestration. It owns the RETIREMENT COORDINATION (§4.1), the ORDINARY
 * TRANSITION/switch (§4A), the FORK ADOPTION (§4B), the FIRST-SESSION COMMIT
 * (§4C), the STARTUP-RESUME PUBLICATION (§4D) and the COMMAND SETTLEMENT (§3.5).
 * The read authority is the ownership core (`app/session/ownership-core.ts`),
 * which the runner may consult directly.
 *
 * Every backend or Host operation arrives as a consumer-owned port
 * (`SessionOwnerAccess`, `SessionOwnerRetirement`) or a runner-supplied surface
 * hook, so this module never sees an `Agent`, an `AgentHandle` or a Direct
 * module.
 * @module @xmoon76/dsh-pi-tui/app/session/runtime
 */

import type { Diag } from '../../runtime/process/diagnostics.ts'
import { observeSettled } from '../../runtime/process/tasks.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import type { WriteOutcome } from '../../runtime/session-writer-port.ts'
import type { OperationOwnership, WriteError } from '../../runtime/write-outcome.ts'
import {
  LifecycleError,
  clientOwnerOf,
  requireCreated,
  requireOpened,
  WorkspaceSelectionError,
  type ForkOutcome,
  type ResolvedWorkspaceSelection,
  type SessionHandle,
  type SessionLifecycle,
  type WorkspaceSelectionIntent,
} from '../../runtime/session-lifecycle-port.ts'
import { createWorkspaceNextIntentOwner, type WorkspaceNextIntentCapture, type WorkspaceNextIntentOwner } from './workspace-next-intent.ts'
import { isRewindIdentityCurrent, type RewindNavigationIdentity } from './navigation-identity.ts'
import { publishFirstSessionOwner, runFirstSessionCommit, runForkCommit, runOrdinaryCommit, runResumeCommit } from './commit-order.ts'
import type {
  SessionOwnerAccess,
  SessionOwnerRetirement,
  SessionRetirementFailure,
  SessionRetirementReport,
} from './owner-access.ts'
import type { SessionOwnershipCore } from './ownership-core.ts'
import { SessionScopeSupersededError, type LiveSessionScope, type SessionScope } from './scope.ts'
import { SessionArchivedAdmissionError, sessionArchivedAdmissionNotice } from './archive-admission.ts'
import type { SessionOwnerRef } from './subject.ts'
import {
  runTransitionTo,
  SessionNavigationStopError,
  type NavigationAdmission,
  type NavigationIntent,
  type NavigationStopFailure,
  type TransitionOutcome,
  type TransitionSteps,
} from './transition.ts'

/** Operation-local evidence sink for the post-publication readiness seams.
 * The runtime owns the transition; the runner reports only what its real
 * hydrate/catalog seams actually settled. Nothing here polls or retries. */
export interface SessionReadinessSink {
  notReady(reason: string): void
}

/** The runner-supplied surface operations the runtime drives. */
export interface SessionRuntimeSurface {
  /** ALL user-facing retirement reporting stays with the runner (it owns the
   *  terminal writer); the runtime calls this ONCE with the MERGED report
   *  (current owner + every parked owner). */
  warnRetirement(report: SessionRetirementReport): void
  /** The coordinator-level warning: the gate/barrier guard skipped a retirement
   *  that would have raced an active transition (no backend phase ran). */
  warnRetirementSkipped(reason: string): void
  /** Whether the surface is already disposed (`cleanedUp`). */
  isSurfaceDisposed(): boolean
  /** The opening-session journal (opaque token; the runner owns the journal). */
  beginOpening(sessionId: string): unknown
  clearOpening(token: unknown): void
  // The commit seams the ordinary transition drives.
  settlePendingQueueRecalls(committed: boolean): void
  settleLocalSubmitAck(reason: string): void
  resetSubmitLatency(): void
  setCompletionOwner(identity: string | undefined): void
  // Post-commit surface work. These receive the opaque owner; the runner
  // resolves its own Direct attachment inside the provider.
  initLiveSession(owner: SessionOwnerRef, readiness?: SessionReadinessSink): Promise<void>
  refreshLiveCatalog(owner: SessionOwnerRef, readiness?: SessionReadinessSink): Promise<void>
  /** Report a committed switch (the runner logs it and adds its own Direct
   *  session detail). */
  reportSwitch(from: string | undefined, to: SessionOwnerRef): void
  /** Drop the unpinned per-session drafts after a committed switch/fork. */
  clearUnpinnedDrafts(): void
  /**
   * PR3-B §7.3 (the B2 external-review F1): drop the ACTIVE editor draft at
   * a COMMITTED cross-owner switch. Called ONLY at the two sites that have
   * already proven the publication (the ordinary switch's and the fork
   * adoption's post-commit phases) — never at the generation reset (an
   * invalidation signal the first-session creation and a pre-publication
   * failure also produce) and never for a same-session resume. The surface
   * implementation routes to the display seam (the PiTui adapter keeps its
   * own retention contract).
   */
  dropOutgoingActiveDraft(): void
  /**
   * PR3-B B3 (external review P2-B): withdraw the REPLACED subject's live
   * interaction presentation at the SAME synchronous publication commit. The
   * commit section is state-only and must not throw, so the implementation
   * performs no Host read and routes any renderer frame failure to that
   * renderer's fatal sink. Called immediately after `setCurrentOwner`, before any
   * post-commit await.
   */
  withdrawReplacedPresentation(): void
  /** Commit the empty sessionless presentation after a live->none publication. */
  commitSessionlessPresentation?(): void
  /**
   * Bind the Split Client's ONE recall root to the owner this commit section is
   * publishing (or creating), together with the authenticated carrier identity.
   * Unlike {@link beginInputHistoryScope} this is an APPLICATION-level binding
   * (state only, no renderer call), so it also runs at the pre-mount startup
   * resume seam where the surface does not exist yet. On Direct the injected
   * root is absent and this is a no-op.
   * @param owner - the published Session's id, or undefined for a sessionless start.
   */
  bindInputRecallScope(owner: string | undefined): void
  /**
   * Open the editor-recall scope of the owner this commit section is about to
   * publish (or create): the owner's hydration reseeds ↕ recall from its
   * session-scoped JSONL rows, while a submission accepted in the
   * publication→hydration gap has its own append ordered behind the transition
   * (the submit FIFO turn and `ensureSession()`), so the row can land after
   * that read. The seam starts the scope-bound temporary submissions so the
   * reseed reconciles them instead of dropping them, drops the previous
   * owner's entries with them, and ADOPTS the sessionless pool's entries for
   * the first Session. State-only and synchronous: called INSIDE the commit
   * section, right after `setCurrentOwner`, before any post-commit await.
   * @param owner - the published Session's id, or undefined when the archive
   *   posture publishes live→none.
   */
  beginInputHistoryScope(owner: string | undefined): void
  /**
   * Phase 3B / B3-B: physically close a mounted History editor-seat tenant whose
   * captured Session scope is no longer current. Called at the SAME synchronous
   * publication commit, right after `beginInputHistoryScope`, and from the
   * ownership core's generation-reset hook. The implementation is state-only and
   * non-throwing: it never lets a UI cleanup failure roll back or mask the
   * already-published Session.
   */
  retireStaleHistorySeat(): void
  /** The same synchronous publication seam's Model-picker half: retire a
   *  mounted PiTui `/model` panel whose captured subject is no longer current.
   *  Presentation only, non-throwing, no write cancellation. */
  retireStaleModelPicker(): void
  /** Report a failed switch (the runner owns the logger + diagnostics). */
  reportSwitchFailure(sessionId: string, message: string): void
  /**
   * The committed child's post-commit durability checkpoint failed: the
   * switch DID commit (never report a failed transition), but the new
   * session's persisted boundary could not be confirmed. The runner turns
   * this into a clear error notice + diagnostic with the session id.
   */
  warnCommittedDurability(sessionId: string, error: string): void
  // First-session (deferred creation) runner operations.
  /** Build the launch composition for the first session. */
  launchComposition(): Promise<{ failure?: string; composition: { agentPreset?: string } }>
  /** Record a first-session failure for the next resume notice. */
  setResumeFailure(failure: string): void
  /** Drop the previous first-session attempt's pending failure notice. */
  clearResumeFailure(): void
  /** Show the EXISTING Workspace Browser for an unselected sessionless start
   *  (at most once per mounted surface; a cancelled picker leaves the surface
   *  unselected). */
  promptWorkspaceSelection?(): void
  /** Report a failed first-session create (the runner logs + records it). */
  reportFirstSessionCreateFailure(message: string): void
  /** Show (and clear) the pending resume notice. */
  notifyResumeFailure(): void
  /** Quiesce every sessionless `/model` default write before the create. */
  awaitPendingDefaultWrite(signal: AbortSignal): Promise<void>
  /** Generate the first session's id (the runner owns the Host id type). */
  newSessionId(): string
  /** The current opening-journal token (opaque to the session layer). */
  initialWorkspaceIntent?(): WorkspaceSelectionIntent
   currentOpening(): unknown
  /** Reset the whole opening journal (the first-session finally). */
  resetOpening(): void
}

export interface SessionRuntimeDeps {
  /** The opaque owner mapping (backend-side). */
  readonly owners: SessionOwnerAccess
  /** The owner retirement port (backend-side implementation). */
  readonly retirement: SessionOwnerRetirement
  /** The session lifecycle port (open/create/fork). */
  readonly lifecycle: SessionLifecycle
  /** The Client-local intent for the next Session create. */
  readonly workspaceNextIntent?: WorkspaceNextIntentOwner
  /** M6-1/F5-B: re-observe the Client-local AUTO launch-cwd equivalence. The
   *  preflight calls it BEFORE the Host `workspace.create` and again before the
   *  returned id is adopted; `undefined` means there is no auto proposal, so a
   *  one-shot `auto` intent fails closed. */
  readonly autoWorkspaceRevalidate?: (signal?: AbortSignal) => Promise<boolean>
  /** Legacy structural caller input; production composition supplies workspaceNextIntent. */
  initialWorkspaceIntent?(): WorkspaceSelectionIntent
  /** The runner lifecycle abort signal (the quiesces observe it). */
  readonly lifecycleSignal: AbortSignal
  readonly surface: SessionRuntimeSurface
  /** Synchronous scope-currentness read (the runner's scope authority). */
  isScopeCurrent(scope: SessionScope): boolean
  /** The ONE Client-local archive fact for a write admission (SB-3): `current`
   *  admits, `archived`/`unknown` refuse the new intent. It is read in the SAME
   *  synchronous stack as the scope check and the barrier occupancy, and it is
   *  never re-read after dispatch. The composition always supplies it; a
   *  sessionless surface never reaches `withWriter`. */
  archiveEligibility(sessionId: string): 'current' | 'archived' | 'unknown'
  /** ONE synchronous scope capture over the same authority (a navigation
   *  intent pins the owner/generation it is leaving BEFORE its first await). */
  captureScope(): SessionScope
  /** ONE synchronous live-scope capture over the same authority (used inside
   *  the synchronous publication commit seam to pin the exact committed owner
   *  before any post-commit await). */
  captureLiveScope?(): LiveSessionScope | undefined
  /** Whether a recorded Remote Connection generation token is still the
   *  current transport generation. */
  isConnectionGenerationCurrent?(connectionGeneration: unknown): boolean
  /** Diagnostics; the runtime logs per-owner retirement failures and disposes
   *  the sink at the end of the exit retirement (its last consumer). */
  readonly diag: Diag
}

/** Who triggered a Remote first-owner workspace activation. */
export type FirstSessionActivationTrigger = 'launch' | 'use' | 'input'

/** Authoritative settlement of ONE Remote first-owner activation attempt. */
export type FirstSessionActivationSettlement =
  | {
    readonly kind: 'ready'
    readonly scope: LiveSessionScope
    readonly joinedByInput?: boolean
  }
  | {
    readonly kind: 'committed-not-ready'
    readonly scope: LiveSessionScope
    readonly message: string
    readonly joinedByInput?: boolean
  }
  | {
    readonly kind: 'refused'
    readonly message: string
    readonly error: unknown
    readonly recoverableWorkspace: boolean
    readonly joinedByInput?: boolean
  }
  | {
    readonly kind: 'published-error'
    readonly sessionId: string
    readonly message: string
    readonly error: unknown
    readonly joinedByInput?: boolean
  }
  | {
    readonly kind: 'unknown'
    readonly message: string
    readonly error: unknown
    readonly joinedByInput?: boolean
  }
  | {
    readonly kind: 'superseded'
    readonly reason: 'navigation' | 'workspace-changed' | 'owner-present' | 'connection-changed' | 'lifecycle-aborted'
  }

/** Handle to one synchronously registered Remote first-owner activation attempt. */
export interface FirstSessionActivationAttempt {
  readonly promise: Promise<FirstSessionActivationSettlement>
  readonly trigger: FirstSessionActivationTrigger
  readonly targetRevision: number | undefined
}

/**
 * The outcome of one fork navigation. Structurally a `CommandResult` (the
 * command layer renders it), but defined here so `app/session` never imports
 * the Host command package.
 */
/**
 * PR5 v2 §3C (plan-owner amendment): the machine-readable reason of one
 * fork error. REASON controls the user-facing wording; the separate
 * `notificationNavigation` controls currentness — never the error text.
 */
export type SessionForkErrorReason =
  | 'navigation-changed-before-dispatch'
  | 'archive-refused'
  | 'host-refused'
  | 'adoption-failed'
  | 'fork-failed'
export type SessionForkOutcome =
  | { readonly kind: 'success'; readonly text?: string; readonly adoptedNavigation?: RewindNavigationIdentity }
  | {
    readonly kind: 'error'
    readonly text: string
    readonly reason: SessionForkErrorReason
    /**
     * The notification fence of THIS error — the navigation identity the
     * failure was determined against:
     * - pre-admission stale-picker detection: the LIVE identity observed
     *   at detection (`before` — A→B→A lands on A/N+2);
     * - every post-admission failure (host refusal, adoption, lifecycle):
     *   THIS fork's ADMISSION identity (`expected`) — the failure happened
     *   inside this operation's claim, and the picker-open identity was
     *   already invalidated by the claim's own bump (the d529d464 defect:
     *   it made every admitted error settlement compare against a
     *   necessarily-stale snapshot).
     * The presentation publishes only while this identity is current.
     */
    readonly notificationNavigation: RewindNavigationIdentity
  }
/* PR5 v2 §3C: `adoptedNavigation` (above) is the POST-ADOPTION navigation
 * identity minted by THIS runtime at the adoption commit (the only layer
 * allowed to mint it). The final visible settlement ("rewound to turn N")
 * may notify only while this identity is still current — a successful
 * rewind's OWN adoption is not external supersession, but a LATER external
 * navigation (A→B→A included) must suppress the stale toast. */

/** The narrow entries the runner consumes. */
/**
 * SB-4C: the UI-safe settlement of one publication-only SELECTED fork. The
 * Direct ownership handle is deliberately stripped here: the runner keeps it
 * in the existing parked-owner pool, and the caller only ever receives the
 * published identity (or the real Host refusal/unknown). This is a projection
 * of {@link ForkOutcome}; it is not a second settlement taxonomy.
 */
export type SelectedForkOutcome =
  | { readonly kind: 'forked'; readonly sessionId: string }
  | {
      readonly kind: 'published-with-error'
      readonly sessionId: string
      readonly error: WriteError
    }
  | { readonly kind: 'rejected'; readonly error: WriteError }
  | { readonly kind: 'indeterminate'; readonly error: WriteError }
  | { readonly kind: 'unavailable'; readonly message: string }

/** A selected-fork settlement paired with whether the caller's original view
 *  still owns the visible surface. The published identity stays a real fact on
 *  every axis. */
export interface SelectedForkResult {
  readonly ownership: OperationOwnership
  readonly outcome: SelectedForkOutcome
}

/** Strip the backend ownership handle from the semantic fork outcome. */
function projectSelectedForkOutcome(outcome: ForkOutcome): SelectedForkOutcome {
  switch (outcome.kind) {
    case 'forked':
      return { kind: 'forked', sessionId: outcome.handle.session.id }
    case 'published-with-error':
      return { kind: 'published-with-error', sessionId: outcome.sessionId, error: outcome.error }
    case 'rejected':
      return { kind: 'rejected', error: outcome.error }
    case 'indeterminate':
      return { kind: 'indeterminate', error: outcome.error }
    case 'unavailable':
      return { kind: 'unavailable', message: outcome.message }
  }
}

/** The SETTLED result of a tracked session switch. `matched`/accepted is not
 *  success: only `committed` means the target own the visible surface.
 *  `superseded` is a locally stale intent (definitely not applied);
 *  `indeterminate` is a Host-side open/commit whose local currentness was lost
 *  (the target may be active — never report it as "not executed"). */
export type SessionSwitchOutcome =
  | { readonly kind: 'committed'; readonly sessionId: string }
  | { readonly kind: 'already-current'; readonly message: string }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'superseded'; readonly message: string }
  | { readonly kind: 'indeterminate'; readonly message: string }
  | { readonly kind: 'cancelled' }

/** SB-3 Remote archive detach: the terminal answer of ONE live→none attempt. */
export type ArchiveDetachOutcome =
  | { readonly kind: 'detached'; readonly sessionId: string }
  /** The preconditions were not (or no longer) true; nothing was published. */
  | { readonly kind: 'skipped'; readonly reason: 'unsupported' | 'no-owner' | 'not-current' | 'not-archived' | 'superseded' | 'disposed' }
  /** The live→none publication committed but releasing its exact reference
   *  reported contained failures. */
  | { readonly kind: 'released-with-failures'; readonly sessionId: string; readonly failures: readonly SessionRetirementFailure[] }

export interface SessionRuntime {
  /**
   * Run one scope-bound TUI writer. The admission is a NO-YIELD section:
   * `isScopeCurrent(scope)` and the barrier occupancy happen in the SAME
   * synchronous call stack, so a transition started immediately after this
   * returns must wait for the writer. A stale scope is refused with
   * {@link SessionScopeSupersededError} (never the barrier's
   * `TransitionInProgressError`) BEFORE the task runs; a frozen transition
   * keeps the barrier's own refusal (no auto retry).
   */
  withWriter<T>(scope: LiveSessionScope, task: () => Promise<T> | T): Promise<T>
  /**
   * Run one CONTROL operation against the captured live scope: a user
   * interrupt or a selected subagent Stop. It is admitted while a navigation
   * transition holds the barrier (the writer drain does NOT block it) but
   * still refuses a stale scope synchronously, and it receives the EXACT
   * owner captured in the same no-yield section. It is not a writer bypass:
   * an admitted writer still drains before the transition commits, and this
   * section never increments the writer count.
   */
  withControl<T>(
    scope: LiveSessionScope,
    task: (owner: SessionOwnerRef) => Promise<T> | T,
  ): Promise<T>
  /**
   * Interrupt the captured session's current work through the control
   * admission, preserving its pending inbox. A stale capture or an aborted
   * runner is `cancelled` (confirmed not dispatched, never a generic error);
   * a backend refusal/unknown carrier result keeps its typed settlement.
   */
  interrupt(scope: LiveSessionScope): Promise<WriteOutcome<undefined>>
  /**
   * SB-3 Remote archive detach: when the current owner's archive fact is
   * `archived`, publish live→none through the SAME transition gate/barrier and
   * the fixed ordinary-commit order. Only a `detach-client` backend may do
   * this (Remote); Direct keeps its exact restricted owner and never calls it.
   * The exact owner reference is released once AFTER the commit, never with a
   * Host stop; the PiTUI draft stays in the sessionless composer.
   */
  detachArchivedCurrent(targetSessionId: string): Promise<ArchiveDetachOutcome>
  /** Run one ordinary session transition/switch (plan §4A). */
  transitionTo<T>(steps: TransitionSteps<T>): Promise<TransitionOutcome<T>>
  /**
   * Run ONE user-navigation transaction through the same transition gate and
   * barrier. The transition admission applies the backend's navigation
   * ownership BEFORE the admitted-writer drain: a `stop-and-quiesce` backend
   * stops the intent's captured generation exactly once (a stale capture or a
   * refused/unproven stop aborts before the body with
   * {@link SessionNavigationStopError}, and `admission.oldStopAccepted` records
   * the accepted stop so a later failure in `task` can state that the old Turn
   * is already stopped), while a `detach-client` backend dispatches no Host
   * stop, so `admission.oldStopAccepted` stays false and only the captured
   * scope's currentness is checked.
   */
  withNavigation<T>(intent: NavigationIntent, task: () => Promise<T> | T): Promise<T>
  /** Hand the TUI over to another persisted session (never throws). A scoped
   *  UI intent can supply its captured scope so a queued stale request is
   *  refused inside the transition gate before navigation side effects. */
  switchSession(sessionId: string, expectedScope?: SessionScope): Promise<string | undefined>
  /** The tracked settled switch outcome used by `/resume` (acceptance is not success). */
  switchSessionOutcome(sessionId: string, expectedScope?: SessionScope): Promise<SessionSwitchOutcome>
  /** Adopt one forked child inside the gate (plan §4B). Resolves to the
   * navigation identity captured INSIDE the publication commit (PR5 v2
   * §3C — the caller's final settlement consumes exactly this saved
   * value), or `undefined` when the child was not adopted. */
  adoptFork(
    handle: SessionHandle,
    expected: RewindNavigationIdentity,
    onAdopted?: () => void,
  ): Promise<RewindNavigationIdentity | undefined>
  /** Fork one source Session (capture → pin → Host fork → supersession fence →
   *  adopt/park). Never throws. */
  forkSession(
    sourceSessionId: string,
    atSeq?: number,
    onAdopted?: () => void,
    pickerIdentity?: RewindNavigationIdentity,
  ): Promise<SessionForkOutcome>
  /** SB-4C: fork one SELECTED source Session (publication only). It captures
   *  the visible navigation identity as a UI stale fence (never bumps/writes
   *  it), registers the existing `pendingForks` settlement, dispatches the
   *  selected lifecycle once, parks a published Direct child exactly once and
   *  never adopts, pins the source, clears drafts or touches navigation.
   *  `canDispatch` is the caller's exact view/seat/row admission and is
   *  re-read at the real Host create/fork invocation. Known semantic
   *  settlements are projected; a real pre-dispatch or internal failure
   *  propagates through the existing lifecycle failure observation. */
  forkSelectedSession(
    sourceSessionId: string,
    canDispatch: () => boolean,
  ): Promise<SelectedForkResult>
  /** Whether a captured fork/rewind identity still owns the visible surface. */
  isNavigationCurrent(expected: RewindNavigationIdentity): boolean
  /** Track one in-flight fork (the exit retirement drains them first). */
  trackFork(promise: Promise<unknown>): void
  hasPendingForks(): boolean
  /** Track one in-flight command settlement / nested submission. */
  trackSettlementWork(promise: Promise<unknown>): void
  /** Run the first-session commit (plan §4C). Returns whether the child
   *  committed (`false` = the lifecycle aborted during its quiesce). */
  commitFirstSession(handle: SessionHandle): Promise<boolean>
  /** Create the first session lazily (deferred session creation). */
  ensureSession(): Promise<void>
  /**
   * Remote-only (RBS-2): synchronously register or join the ONE first-owner
   * workspace activation transaction. Never starts a second concurrent
   * first-owner create; `use` with a newer workspace revision supersedes an
   * unpublished earlier attempt and queues behind it on the existing FIFO gate.
   */
  activateFirstSession(trigger: FirstSessionActivationTrigger): FirstSessionActivationAttempt
  /**
   * Remote-only (RBS-2): synchronously capture an already in-flight first-owner
   * activation attempt (including one whose owner was published in commit C and
   * is still awaiting hydrate/catalog readiness) without starting a new one.
   */
  capturePendingFirstActivation(options?: { readonly joinedByInput?: boolean }): FirstSessionActivationAttempt | undefined
  /** Whether a Remote first-owner activation attempt is currently in flight
   *  (pre-publish or post-publish pending readiness). */
  isFirstActivationPending(): boolean
  /** Synchronously revoke takeover authority of an in-flight first-owner
   *  activation before explicit navigation (`/new`, selected Resume) or a newer
   *  workspace choice. Never rolls back an already-published Host Session. */
  supersedeFirstActivation(reason: 'navigation' | 'workspace-changed'): void
  /** Record that the committed Remote owner's live hydration + ingress settled
   *  for that exact `(owner, generation, connectionGeneration)`, clearing
   *  degraded-first-owner blocking once live catalog is also applied on the
   *  same transport generation. */
  markLiveHydrateReady(owner: SessionOwnerRef, generation: number, connectionGeneration?: unknown): void
  /** Record that the committed Remote owner's live catalog applied for that
   *  exact `(owner, generation, connectionGeneration)`. */
  markLiveCatalogReady(owner: SessionOwnerRef, generation: number, connectionGeneration?: unknown): void
  /** Whether the current live owner committed degraded on first activation and
   *  has not yet confirmed readiness on the current transport generation. */
  isFirstOwnerDegraded(): boolean
  /** One sessionless Host preflight of the next-create directory proposal.
   *  Shared with the first create; never creates a Session. */
  preflightWorkspace(): Promise<void>
  /** Whether the Client-local AUTO launch-cwd evidence is current RIGHT NOW
   *  (fail-closed when this surface has no auto candidate). */
  isAutoWorkspaceCurrent(): Promise<boolean>
  /** Await an in-flight sessionless Host preflight without starting one. */
  awaitWorkspacePreflight(): Promise<void>
  /** Publish the startup-resume owner synchronously (plan §4D: publish →
   *  completion → pre-mount quiesce). Returns the quiesce promise only when the
   *  runner's hook produced one, so a sessionless startup stays synchronous. */
  publishResumedOwner(
    handle: SessionHandle | undefined,
    preMountQuiesce: (owner: SessionOwnerRef) => Promise<unknown> | undefined,
  ): Promise<unknown> | undefined
  /** SB-3: retire ONE owner acquired by an open that will never be published
   *  (the open operation's own archive cut refused it). Exactly one durable
   *  release/retire through the ordinary retirement owner. */
  releaseUnpublishedOwner(handle: SessionHandle): Promise<void>
  // retirement coordination (§4.1)
  retireOwnedSession(): Promise<SessionRetirementReport>
}

export function bindSessionRuntime(core: SessionOwnershipCore, deps: SessionRuntimeDeps): SessionRuntime {
  let retirementPromise: Promise<SessionRetirementReport> | undefined

  /**
   * The scope-bound writer admission (A3 §1.3). The stale check and the
   * barrier occupancy run in the same synchronous stack: there is deliberately
   * NO await between them, so a writer that has already admitted CANNOT be
   * overtaken by a transition that starts right after this returns. A stale
   * scope rejects with its OWN signal before the task body runs.
   */
  const withWriter = <T>(scope: LiveSessionScope, task: () => Promise<T> | T): Promise<T> => {
    if (!deps.isScopeCurrent(scope)) return Promise.reject(new SessionScopeSupersededError())
    // The archive fact is read in the SAME synchronous stack as the scope check
    // and the barrier occupancy: a transition or an archive arriving right
    // after this writer returns must wait for it, and a stale archive view
    // refuses the intent BEFORE any dispatch.
    const archive = deps.archiveEligibility(scope.sessionId)
    if (archive !== 'current') {
      return Promise.reject(new SessionArchivedAdmissionError(scope.sessionId, archive))
    }
    return core.barrier.runWriter(scope.sessionId, async () => task())
  }

  /**
   * The scope-bound CONTROL admission (Busy Esc / subagent Stop). The scope
   * check, the EXACT owner capture and the barrier control section run in the
   * same synchronous stack, so a stale capture can never address a newer
   * owner and a transition that is about to publish one can never hand its
   * cancel to the wrong generation. Unlike {@link withWriter}, a frozen
   * transition does NOT refuse this section; unlike an ordinary writer, it
   * does not delay the transition's drain or its commit.
   */
  const withControl = <T>(
    scope: LiveSessionScope,
    task: (owner: SessionOwnerRef) => Promise<T> | T,
  ): Promise<T> => {
    if (!deps.isScopeCurrent(scope)) return Promise.reject(new SessionScopeSupersededError())
    const owner = core.owner()
    // `isScopeCurrent` already proved an owner-bearing capture; the guard
    // only narrows the type and is unreachable in production.
    if (owner === undefined) return Promise.reject(new SessionScopeSupersededError())
    return core.barrier.runControl(() => task(owner))
  }

  /**
   * Interrupt the captured live session's current work. The backend cancel is
   * addressed by the EXACT owner captured inside {@link withControl}; a stale
   * capture and an exiting runner are both `cancelled` (the request provably
   * never left the TUI) and therefore never surface as a spurious
   * `agent interrupt` ERROR.
   */
  const interrupt = (scope: LiveSessionScope): Promise<WriteOutcome<undefined>> => {
    if (deps.lifecycleSignal.aborted) return Promise.resolve({ kind: 'cancelled' })
    return withControl(scope, owner => deps.retirement.cancel(owner)).catch((error: unknown) => {
      if (error instanceof SessionScopeSupersededError) return { kind: 'cancelled' as const }
      throw error
    })
  }

  /**
   * The user-navigation admission. A `stop-and-quiesce` backend sends ONE
   * exact-owner stop here; a `detach-client` backend returns `nothing` after
   * the capture check and dispatches no Host call. It runs INSIDE the frozen
   * barrier: the scope check and the owner capture happen in the SAME
   * synchronous stack as the backend call (exactly like the control
   * admission), so a replacement published elsewhere can never receive this
   * navigation's stop. A still-current capture is the ONLY prerequisite:
   *
   * - `stopped` (backend `committed`) — the backend accepted the STOP REQUEST;
   *   only the transition's OLD-owner quiesce can prove the Turn stopped, and
   *   the failure wording distinguishes "requested, not yet confirmed" from
   *   "quiesced, cannot be resumed";
   * - `nothing` — the surface is sessionless (there is no old owner to stop),
   *   the runner is exiting (the transition is moot), or the backend's
   *   `navigationKind` is `detach-client` (leaving a Session only releases
   *   THIS Client's reference; the Host Turn keeps running and is never
   *   addressed by a navigation cancel);
   * - `failed` — ONLY a `committed` cancellation is permission to enter the
   *   next phase. A proven refusal (`rejected`), a confirmed pre-dispatch
   *   refusal (`cancelled`) and a dispatched-unproven stop (`indeterminate`)
   *   all abort navigation. A `cancelled` result means the exact generation
   *   could not be addressed, NOT that the Host has no running work; a Remote
   *   `whenIdleOrAbort` returning `'unobservable'` for a rolled/released
   *   binding is likewise not proof of idle, and is never reached on this
   *   path. An
   *   indeterminate stop is never retried.
   * A stale capture aborts FIRST: another navigation owns the surface, and
   * this intent must not stop the replacement's work.
   */
  const navigationStop = async (scope: SessionScope): Promise<
    | { readonly kind: 'nothing' }
    | { readonly kind: 'failed'; readonly failure: NavigationStopFailure }
  > => {
    if (deps.lifecycleSignal.aborted) return { kind: 'nothing' }
    if (!deps.isScopeCurrent(scope)) {
      return { kind: 'failed', failure: { settlement: 'stale', detail: '' } }
    }
    // Ordinary Client navigation detaches the Client view without stopping the
    // Host Turn.
    return { kind: 'nothing' }
  }

  /**
   * The barrier half of a navigation admission (the caller holds the gate):
   * freeze → scope currentness check → admitted writer drain → transition body.
   */
  const runNavigationTransition = <T>(intent: NavigationIntent, task: () => Promise<T> | T): Promise<T> =>
    core.barrier.runTransition(
      async () => task(),
      async () => {
        const stop = await navigationStop(intent.scope)
        if (stop.kind === 'failed') throw new SessionNavigationStopError(stop.failure)
        intent.admission.oldStopAccepted = false
      },
    )

  /**
   * Run one navigation task through the gate and ALWAYS close the
   * deferred-queue-recall window at its end. A queue pull-back admitted before
   * the freeze can finish during the stop, remove its occurrences and DEFER its
   * local restore to the pending transition — whose production predicate is
   * `gate.pending || barrier.inTransition`, so a QUEUED later task also keeps it
   * pending. The body's own settle restores it only when the body runs; a
   * refused admission, a stale scoped recheck and a stop failure never reach
   * that body.
   *
   * The settle is registered DIRECTLY on the gate task promise. The gate's own
   * `active=false` reaction was registered first, and the next queued task is
   * chained on the tail that reaction resolves — so this runs after the gate
   * cleared and BEFORE the next task starts. A writer that defers during this
   * task (including one that observed the still-queued next task) is caught
   * here; one that defers later is attributed to the NEXT navigation task, which
   * closes its own window the same way. The commit/body settlements already
   * performed make this a no-op on the ordinary success path.
   */
  const runNavigationGate = <T>(task: () => Promise<T> | T): Promise<T> =>
    core.gate.run(task).finally(() => deps.surface.settlePendingQueueRecalls(false))

  /**
   * Run ONE user-navigation transaction through the gate + barrier. The stop
   * and drain run BEFORE the body; the body then creates and commits exactly
   * like {@link transitionTo}.
   */
  const withNavigation = <T>(intent: NavigationIntent, task: () => Promise<T> | T): Promise<T> =>
    runNavigationGate(() => runNavigationTransition(intent, task))

  /** The ONE first-owner publication body shared by ordinary first-session
   *  creation and actual-id explicit New. The caller owns the later C-shape
   *  quiesce/bump/init ordering. */
  const publishFirstOwner = (childOwner: SessionOwnerRef, sessionId: string): string | undefined => {
    core.setCurrentOwner(childOwner, sessionId)
    deps.surface.bindInputRecallScope(sessionId)
    deps.surface.beginInputHistoryScope(sessionId)
    deps.surface.retireStaleHistorySeat()
    deps.surface.retireStaleModelPicker()
    return deps.owners.completionIdentity(childOwner)
  }

  /**
   * Run one ordinary session transition/switch: quiesce (only when the backend
   * owns the replaced owner's Host lifecycle) the old owner, run the caller's
   * preflight/create, commit the visible handle through the fixed order
   * (`runOrdinaryCommit`, plan §4A) and retire the old owner. The committed
   * child always stands: a post-commit failure is contained and reported as a
   * failed step. ONE deliberate exception: when the lifecycle aborts during the
   * post-commit child quiesce, the transition returns early — the surface init
   * and the switch report are skipped (the exiting runner's retirement takes
   * over) and the outcome stays successful.
   */
  const transitionTo = async <T>(steps: TransitionSteps<T>): Promise<TransitionOutcome<T>> => {
    core.bumpNavigationEpoch()
    const from = core.currentSessionId()
    const actualId = steps.target.id === undefined
    let opening = steps.target.id === undefined ? undefined : deps.surface.beginOpening(steps.target.id)
    let ownerReplaced = false
    // The OLD owner is captured at ADMISSION: the post-commit retirement must
    // retire exactly the owner this transition replaced.
    const oldOwner = core.owner()
    // The NEW owner this transaction commits, mapped ONCE in the synchronous
    // commit section: the post-commit phases reuse it instead of re-wrapping
    // the handle (each `fromHandle` of a Remote reference wrapper is an
    // ownership transfer, never a free re-read).
    let committedOwner: SessionOwnerRef | undefined
    // The owner metadata the post-publication phases may consume. Everything
    // throwable is snapshotted BEFORE `setCurrentOwner` (the sole commit
    // point); after the publication a transaction never re-resolves the owner
    // through `SessionOwnerAccess` — it only consumes these primitives.
    let committedSessionId: string | undefined
    // The exactly-once release of a NEW owner that was acquired but never
    // published, STARTED synchronously in the commit section and AWAITED
    // before this transition settles (so the gate/barrier it holds stay
    // closed until the released reference/lease is actually gone — never a
    // fire-and-forget retirement).
    let preCommitRelease: Promise<void> | undefined
    let transitionCommitted = false
    let postCommitFailed = false
    let committedScope: LiveSessionScope | undefined
    let hydrateReady = true
    let catalogReady = true
    const readinessFailures: string[] = []
    const hydrateReadinessSink: SessionReadinessSink = {
      notReady: (reason) => {
        hydrateReady = false
        readinessFailures.push(reason)
      },
    }
    const catalogReadinessSink: SessionReadinessSink = {
      notReady: (reason) => {
        catalogReady = false
        readinessFailures.push(reason)
      },
    }
    try {
      const outcome = await runTransitionTo<T>({
        quiesceOld: async () => {
          // Client navigation detaches the Client view without stopping or
          // waiting on the Host Turn; admitted Client writers already drained
          // in the barrier and the old Client reference is released after commit.
        },
        commit: (next) => {
          const nextHandle = next as SessionHandle
          const commitCurrent = (): boolean => !deps.lifecycleSignal.aborted
            && !deps.surface.isSurfaceDisposed()
            && (steps.isCommitCurrent?.() ?? true)
          if (actualId && !commitCurrent()) {
            clientOwnerOf(nextHandle)?.release()
            throw new LifecycleError('superseded', 'superseded',
              `Session "${nextHandle.session.id}" was created, but the local surface was superseded — do not retry creation`,
              nextHandle.session.id)
          }
          // Map the NEW owner ONCE. For actual-id New this happens only after
          // the original operation still owns the captured scope/lifetime.
          const nextOwner = deps.owners.fromHandle(next as SessionHandle)
          if (nextOwner === undefined) throw new Error('transition published a handle without an owned Session generation')
          // The FINAL synchronous target cut: the OPEN OPERATION's own
          // archive currentness read (owned by the adapter that admitted it) is
          // asked once, immediately before publication. A newer archived fact
          // or a replaced transport refuses here; a never-published acquired
          // owner is released exactly once.
          const acquiredArchiveCurrent = (next as SessionHandle).archiveCurrent
          if (steps.target.id !== undefined
            && acquiredArchiveCurrent !== undefined
            && !acquiredArchiveCurrent()) {
            if (nextOwner !== oldOwner) {
              // The backend's existing ownership policy on the EXACT resolved
              // owner: Direct parks it for a later claim, Remote retires its
              // registry entry exactly once. Never ordinary retirement on
              // Direct.
              preCommitRelease = releaseUnpublishedResolvedOwner(nextOwner).then(
                () => {},
                (error) => {
                  deps.diag.error('archived target pre-commit release failed', {
                    session: nextHandle.session.id,
                    error: safeErrorMessage(error),
                  })
                },
              )
            }
            throw new LifecycleError('unavailable', 'current',
              `session "${steps.target.id}" is archived or its archive state is unknown; it was not opened`,
              undefined, steps.target.id)
          }
          if (actualId && !commitCurrent()) {
            if (nextOwner === oldOwner) {
              // `fromHandle` transferred the wrapper to the still-current
              // owner. Its normal retirement/exit path owns that reference.
              throw new LifecycleError('superseded', 'superseded',
                `Session "${nextHandle.session.id}" was created, but the local surface was superseded — do not retry creation`,
                nextHandle.session.id)
            }
            preCommitRelease = deps.retirement.retire(nextOwner, 'transition').then(report => {
              for (const failure of report.failures) {
                deps.diag.error('pre-commit NEW owner release failed', {
                  session: nextHandle.session.id,
                  phase: failure.phase,
                  error: failure.error,
                })
              }
            })
            throw new LifecycleError('superseded', 'superseded',
              `Session "${nextHandle.session.id}" was created, but the local surface was superseded — do not retry creation`,
              nextHandle.session.id)
          }
          const nextSessionId = deps.owners.sessionId(nextOwner)
          committedOwner = nextOwner
          committedSessionId = nextSessionId
          if (oldOwner !== undefined && nextOwner === oldOwner) {
            // Exact-binding reuse is not a replacement. Actual-id New restores
            // deferred recalls; the existing fixed-target no-op keeps its
            // historical committed-away settlement.
            deps.surface.settlePendingQueueRecalls(!actualId)
            transitionCommitted = true
            committedScope = deps.captureLiveScope?.()
            steps.onPublished?.()
            return
          }
          ownerReplaced = oldOwner !== undefined
          try {
            if (actualId) opening = deps.surface.beginOpening(nextSessionId)
            if (actualId && oldOwner === undefined) {
              publishFirstSessionOwner({
                publishOwner: () => publishFirstOwner(nextOwner, nextSessionId),
                setCompletionOwner: deps.surface.setCompletionOwner,
              }, nextHandle)
              transitionCommitted = true
              blockedFirstSessionSettlement = undefined
              core.bumpGeneration()
              committedScope = deps.captureLiveScope?.()
              steps.onPublished?.()
              return
            }
            runOrdinaryCommit({
              isSurfaceDisposed: deps.surface.isSurfaceDisposed,
              settlePendingQueueRecalls: deps.surface.settlePendingQueueRecalls,
              settleLocalSubmitAck: deps.surface.settleLocalSubmitAck,
              resetSubmitLatency: deps.surface.resetSubmitLatency,
              bumpGeneration: core.bumpGeneration,
              publishOwner: () => {
                // Every owner-metadata lookup that can throw runs BEFORE the
                // publication; after `setCurrentOwner` the commit point is
                // seamless (plain assignments only), so `runOrdinaryCommit`'s
                // recall commit directly follows the true publication.
                const identity = deps.owners.completionIdentity(nextOwner)
                const sessionId = nextSessionId
                committedOwner = nextOwner
                committedSessionId = sessionId
                // PR3-B §7.3 (F1): the active-draft drop rides the
                // publication's SYNCHRONOUS commit block — after the
                // captured facts are resolved, inside the same seam as
                // `setCurrentOwner`, BEFORE the first await (retirement,
                // hydration, catalog) and therefore before any new-source
                // frame can lift the input fence: the outgoing text is gone
                // before the new session is editable, and no post-hydration
                // keystroke can be wiped by a late clear. The discriminator
                // is the OPAQUE OWNER REF (the same axis the stale-restore
                // policy reads): only a genuinely REPLACED owner drops —
                // aligned with `SessionSubjectAuthority.ownerReplaced`, so
                // a same-id re-publication and a same-owner generation bump
                // answer consistently on both surfaces. The first-session
                // creation publishes without an outgoing owner; a
                // pre-publication failure never reaches this seam.
                if (oldOwner !== undefined && oldOwner !== nextOwner) {
                  deps.surface.dropOutgoingActiveDraft()
                }
                core.setCurrentOwner(nextOwner, sessionId)
                // The recall ROOT binding follows the same synchronous
                // publication (before any renderer projection).
                deps.surface.bindInputRecallScope(sessionId)
                // The editor-recall scope follows the SAME synchronous
                // publication: the new owner's hydration reseeds ↕ recall
                // from its disk rows, and an input accepted before that
                // reseed must survive it (the owner is current here, so the
                // entry belongs to the new Session). State-only.
                deps.surface.beginInputHistoryScope(sessionId)
                // Phase 3B / B3-B: the old Session's History seat is logically
                // dead the instant the new owner is published; close its physical
                // tenant in the same synchronous commit, before the post-commit
                // awaits, so the new owner's first editable frame never paints a
                // stale History. State-only and non-throwing.
                deps.surface.retireStaleHistorySeat()
                // The same commit retires a stale PiTui /model panel whose
                // captured Session scope is gone (presentation only).
                deps.surface.retireStaleModelPicker()
                // External review P2-B: the new owner IS published here, so the
                // replaced subject's modal must already be out of the seat before
                // the post-commit awaits below (retirement, quiesce, hydration).
                if (oldOwner !== undefined && oldOwner !== nextOwner) {
                  deps.surface.withdrawReplacedPresentation()
                }
                // The publication is the transition's COMMIT POINT: only from
                // here on does the `finally` below stop restoring the queued
                // recalls (a pre-publication failure settles them aborted).
                transitionCommitted = true
                blockedFirstSessionSettlement = undefined
                committedScope = deps.captureLiveScope?.()
                steps.onPublished?.()
                return identity
              },
              setCompletionOwner: deps.surface.setCompletionOwner,
            }, next)
          } catch (error) {
            if (core.owner() !== nextOwner) {
              // PRE-publication failure: the NEW owner was acquired (its
              // reference retained) but never committed. Release it exactly
              // once; OLD stays current and the original failure propagates
              // unchanged. The release is awaited before the transition
              // settles (see the catch below), and the transition's `finally`
              // restores the queued recalls when this throw unwinds.
              preCommitRelease = deps.retirement.retire(nextOwner, 'transition').then(report => {
                for (const failure of report.failures) {
                  // No owner re-read here: the target id is the semantic id of
                  // this transaction, and the original failure may itself be a
                  // metadata throw — a re-read could reject this cleanup and
                  // mask the transition's real error.
                  deps.diag.error('pre-commit NEW owner release failed', {
                    session: nextSessionId,
                    phase: failure.phase,
                    error: failure.error,
                  })
                }
              })
              throw error
            } else {
              // POST-publication failure (a synchronous seam after the
              // publication): the child IS committed. Contain it as a failed
              // post-commit step and let the transition proceed to the OLD
              // retirement: the committed child stands, never a rollback
              // and never a skipped OLD release. The recalls were already
              // settled committed by the commit section.
              transitionCommitted = true
              postCommitFailed = true
              deps.diag.error('transition commit seam failed after publication (child committed)', {
                to: committedSessionId,
                error: safeErrorMessage(error),
              })
            }
          }
        },
      retireOld: async () => {
        const retired: string[] = []
        // The committed owner was mapped once in the commit section; a
        // successful commit always published one (the commit section fails
        // fast otherwise).
        const nextOwner = committedOwner
        if (nextOwner === undefined) throw new Error('committed transition child has no owned Session generation')
        if (nextOwner === oldOwner) {
          if (actualId) {
            try {
              await deps.surface.refreshLiveCatalog(nextOwner, catalogReadinessSink)
            } catch (error) {
              catalogReady = false
              postCommitFailed = true
              deps.diag.error('same-binding New catalog refresh failed', {
                to: committedSessionId,
                error: safeErrorMessage(error),
              })
            }
            if (readinessFailures.length > 0) {
              postCommitFailed = true
              deps.diag.error('same-binding New readiness not confirmed', {
                to: committedSessionId,
                failures: readinessFailures,
              })
            }
          }
          return
        }
        const firstActualOwner = actualId && oldOwner === undefined
        // Release the OLD Client reference after the synchronous commit.
        if (oldOwner !== undefined) {
          const report = await deps.retirement.retire(oldOwner, 'transition')
          for (const failure of report.failures) {
            retired.push(`old ${failure.phase}: ${failure.error}`)
          }
        }
        if (deps.lifecycleSignal.aborted) {
          retired.push('child quiesce aborted by lifecycle')
          if (retired.length > 0) {
            postCommitFailed = true
            deps.diag.error('transition retire failed (child committed)', {
              to: committedSessionId,
              failures: retired,
            })
          }
          return
        }
        try {
          await deps.surface.initLiveSession(nextOwner, hydrateReadinessSink)
        } catch (error) {
          hydrateReady = false
          retired.push(`surface rebuild: ${safeErrorMessage(error)}`)
        }
        // The new owner's catalog refresh is AWAITED before the switch is
        // reported: the old wrappers became revalidating transitions at the
        // target change, and the report must not precede the new catalog (a
        // failed attempt still returns a successful switch — the coordinator
        // warns and the transition commands keep re-validating).
        try {
          await deps.surface.refreshLiveCatalog(nextOwner, catalogReadinessSink)
        } catch (error) {
          catalogReady = false
          retired.push(`catalog refresh: ${safeErrorMessage(error)}`)
        }
        if (opening !== undefined) deps.surface.clearOpening(opening)
        if (readinessFailures.length > 0) {
          retired.push(...readinessFailures)
        }
        if (retired.length > 0) {
          postCommitFailed = true
          deps.diag.error('transition retire failed (child committed)', {
            to: committedSessionId,
            failures: retired,
          })
        }
        // The checkpoint failure (if any) was already diagnosed and notified at
        // the failure itself; the switch DID commit, so it is never reported as
        // a failed transition.
        if (!firstActualOwner) deps.surface.reportSwitch(from, nextOwner)
      },
      recordFailure: (phase, error) => {
        deps.diag.error(`transition ${phase} failed`, { from, error: safeErrorMessage(error) })
        if (transitionCommitted && phase === 'retire') postCommitFailed = true
        if (opening !== undefined) deps.surface.clearOpening(opening)
      },
      }, steps)
      return outcome.ok
        ? {
          ...outcome,
          ownerReplaced,
          degraded: postCommitFailed,
          ...(committedScope === undefined ? {} : { committedScope }),
          readiness: { hydrateReady, catalogReady, failures: readinessFailures },
        }
        : outcome
    } catch (error) {
      // The commit section started the exactly-once release of an acquired
      // but never-published NEW owner: AWAIT it before this transition
      // settles, so the transition gate/barrier it still holds stay closed
      // until the released reference/lease is actually gone. A concurrent
      // exit retirement or a same-session reopen is thereby serialized behind
      // the release instead of racing it.
      if (preCommitRelease !== undefined) await preCommitRelease
      throw error
    } finally {
      if (!transitionCommitted) deps.surface.settlePendingQueueRecalls(false)
      if (opening !== undefined) deps.surface.clearOpening(opening)
    }
  }

  /**
   * Hand the TUI over to another persisted session. Never throws: every failure
   * (unknown session, broken log, preset mount) returns an error string so the
   * caller's `.then(error => ...)` needs no rejection path. The whole switch
   * (open → commit) runs inside the session-transition gate, so it can never
   * interleave with another ordinary transition.
   *
   * A switch is a USER NAVIGATION: the barrier admission applies the backend's
   * navigation ownership before the admitted writers drain (a
   * `stop-and-quiesce` backend stops the captured OLD generation once, a
   * `detach-client` backend sends no Host stop and waits for no idle). A
   * SCOPED intent (the Session Browser's captured row) is fenced by that
   * capture: a stale one is a superseded navigation and settles silently. An
   * UNSCOPED intent (a picker selection made against the live surface)
   * captures its scope INSIDE the gate right before the freeze, so a queued
   * later selection still follows the FIFO and never inherits an older
   * generation. A refused or unproven stop keeps the CURRENT session live and
   * says why.
   */
  /** SB-3: the archive admission of ONE navigation target. It runs BEFORE the
   *  barrier's navigation stop, so a target the Client already proves
   *  archived/unknown never stops the current owner. A `detach-client` backend
   *  sends no Host stop and delegates an unknown view to the ONE lifecycle
   *  open's bounded authoritative proof. */
  const archiveNavigationRefusal = (targetSessionId: string): SessionSwitchOutcome | undefined => {
    const state = deps.archiveEligibility(targetSessionId)
    if (state !== 'archived') return undefined
    deps.surface.settlePendingQueueRecalls(false)
    return {
      kind: 'failed',
      message: `session "${targetSessionId}" is archived; unarchive it before opening`,
    }
  }
  const switchSessionOutcome = (sessionId: string, expectedScope?: SessionScope): Promise<SessionSwitchOutcome> => {
    /** The barrier half of this switch (the gate wrapper is added below). */
    const runLocked = (scope: SessionScope): Promise<SessionSwitchOutcome> => {
      const refused = archiveNavigationRefusal(sessionId)
      if (refused !== undefined) return Promise.resolve(refused)
      const intent: NavigationIntent = { scope, admission: { oldStopAccepted: false } }
      return runNavigationTransition(intent, async () => {
        try {
          return await switchSessionLockedOutcome(sessionId, intent.admission)
        } finally {
          // Preflight can fail before `transitionTo` is reached; settle any
          // recall that was waiting on this transition in that case.
          deps.surface.settlePendingQueueRecalls(false)
        }
      })
    }
    const mapStopFailure = (error: unknown): SessionSwitchOutcome => {
      if (!(error instanceof SessionNavigationStopError)) throw error
      // A stale capture is a locally superseded navigation: the surface
      // already moved, so the intent is definitely not applied here.
      if (error.settlement === 'stale') {
        return { kind: 'superseded', message: 'the session changed before this switch could start' }
      }
      return { kind: 'failed', message: `${error.message}; the session was not switched` }
    }
    /**
     * A switch INTO the session already current is a NO-OP: it replaces nothing,
     * so it must NOT stop the current owner's turn. Evaluated INSIDE the gate,
     * so a queued intent whose target became current in the meantime skips the
     * stop too — on BOTH the scoped and the unscoped admission.
     */
    const noOpSwitch = (): SessionSwitchOutcome | undefined => {
      if (core.currentSessionId() !== sessionId) return undefined
      deps.surface.settlePendingQueueRecalls(false)
      return { kind: 'already-current', message: 'already on this session' }
    }
    if (expectedScope === undefined) {
      core.bumpNavigationEpoch()
      return runNavigationGate((): SessionSwitchOutcome | Promise<SessionSwitchOutcome> => {
        const noOp = noOpSwitch()
        if (noOp !== undefined) return noOp
        // Capture the owner this queued selection is actually leaving WHEN ITS
        // TURN COMES: every earlier transition already settled, and the capture
        // and the barrier freeze still happen in the SAME synchronous stack.
        return runLocked(deps.captureScope())
      }).catch(mapStopFailure)
    }
    if (!deps.isScopeCurrent(expectedScope)) {
      return Promise.resolve<SessionSwitchOutcome>({ kind: 'superseded', message: 'the session changed before this switch could start' })
    }
    return runNavigationGate((): SessionSwitchOutcome | Promise<SessionSwitchOutcome> => {
      // A previous queued transition may have published a new owner while this
      // intent waited. Recheck before this request bumps navigation or opens B.
      if (!deps.isScopeCurrent(expectedScope)) {
        return { kind: 'superseded', message: 'the session changed before this switch could start' }
      }
      const noOp = noOpSwitch()
      if (noOp !== undefined) return noOp
      core.bumpNavigationEpoch()
      return runLocked(expectedScope)
    }).catch(mapStopFailure)
  }

  /** Compatibility projection for callers that only need the old error string
   *  (`undefined` = committed or a silent superseded intent). New navigation
   *  settlement code must use {@link switchSessionOutcome}. */
  const switchSession = async (sessionId: string, expectedScope?: SessionScope): Promise<string | undefined> => {
    const outcome = await switchSessionOutcome(sessionId, expectedScope)
    switch (outcome.kind) {
      case 'committed':
      case 'cancelled':
      case 'superseded':
        return undefined
      case 'already-current':
      case 'failed':
      case 'indeterminate':
        return outcome.message
    }
  }

  const switchSessionLockedOutcome = async (
    sessionId: string,
    admission: NavigationAdmission,
  ): Promise<SessionSwitchOutcome> => {
    // Every failure AFTER an ACCEPTED stop distinguishes the two proven
    // states: the old Turn is stopped and can never be resumed only once the
    // pre-commit quiesce completed; before that, the stop is merely requested.
    const stopNote = (quiesced: boolean): string => {
      if (!admission.oldStopAccepted) return ''
      return quiesced
        ? '; old turn stopped (cannot resume)'
        : '; turn stop requested (not yet confirmed)'
    }
    // Draft cleanup happens ONLY after the switch committed (the transaction
    // returned ok): a refused/failed switch keeps the CURRENT session and its
    // staged drafts intact — clearing up front would orphan the editor's
    // placeholders on every failed switch.
    let oldOwnerQuiesced = false
    try {
      if (deps.lifecycleSignal.aborted) return { kind: 'cancelled' }
      // The SAME admission applies again at this later synchronous cut: a
      // target archived between the pre-stop check and the body never reaches
      // an open. A stop that was already legally accepted keeps its truthful
      // phase note — the refusal never hides it.
      const refusedNow = archiveNavigationRefusal(sessionId)
      if (refusedNow !== undefined) {
        return refusedNow.kind === 'failed'
          ? { kind: 'failed', message: `${refusedNow.message}${stopNote(oldOwnerQuiesced)}` }
          : refusedNow
      }
      const result = await transitionTo({
        target: { id: sessionId },
        // The quiesce callback is the ONLY proof that the old Turn reached
        // idle; the failure note below distinguishes it from a stop request.
        onOldOwnerQuiesced: () => { oldOwnerQuiesced = true },
        // A rejected open leaves the target untouched: no pin, no retry — the
        // CURRENT session stays live and the user can retry the switch.
        create: async () => requireOpened(await deps.lifecycle.open({
          sessionId,
          signal: deps.lifecycleSignal,
        })),
      })
      if (!result.ok) {
        if (result.error instanceof LifecycleError) {
          deps.diag.warn('session switch did not own the surface', {
            settlement: result.error.settlement,
            ownership: result.error.ownership,
            publishedSessionId: result.error.publishedSessionId,
            requestedSessionId: result.error.requestedSessionId,
          })
          if (result.error.ownership === 'superseded') {
            // A superseded OPEN that already published/opened its target is
            // an INDETERMINATE switch, not a silent success and not a proven
            // non-execution: the Host may already have opened it.
            return result.error.publishedSessionId !== undefined
              ? {
                  kind: 'indeterminate',
                  message: `${result.message}${stopNote(oldOwnerQuiesced)} — do not retry automatically`,
                }
              : { kind: 'superseded', message: 'the session changed before this switch completed' }
          }
          if (result.error.settlement === 'indeterminate') {
            return { kind: 'indeterminate', message: `${result.message}${stopNote(oldOwnerQuiesced)} — do not retry automatically` }
          }
        }
        // The resume failed: the CURRENT session is still live. The full
        // official message (including its raw-log path) stays in the
        // diagnostic log; the NOTICE drops the path so the actionable refusal
        // plus the old-turn note fit a 44x20 viewport without scrolling the
        // current Session card away.
        deps.diag.warn('session switch refused', { sessionId, message: result.message })
        const displayMessage = result.message.replace(/\s+\(raw log: .*\)$/u, '')
        return { kind: 'failed', message: `${displayMessage}${stopNote(oldOwnerQuiesced)}` }
      }
      // The switch COMMITTED: staged drafts are per-session UI state — drop the
      // unpinned ones now (never durable attachments). In-flight submissions
      // keep their pinned drafts so a stale submission can still restore its
      // text with a live backing draft.
      deps.surface.clearUnpinnedDrafts()
      return { kind: 'committed', sessionId }
    } catch (error) {
      const message = safeErrorMessage(error)
      deps.surface.reportSwitchFailure(sessionId, message)
      // The CURRENT session is still live.
      return { kind: 'failed', message: `switch failed: ${message}${stopNote(oldOwnerQuiesced)}` }
    }
  }

  const pendingForks = new Set<Promise<unknown>>()
  // In-flight command settlements / nested submissions (reachable only from a
  // later callback, so the exit retirement waits for them explicitly).
  const pendingSettlementWork = new Set<Promise<unknown>>()

  /** Track one in-flight fork (the exit retirement drains them first). */
  const trackFork = (promise: Promise<unknown>): void => {
    pendingForks.add(promise)
    // `then(onSettled, onSettled)`: tracking must not add an unhandled rejection
    // branch next to the fork's own failure handling.
    observeSettled(promise, () => { pendingForks.delete(promise) })
  }

  const hasPendingForks = (): boolean => pendingForks.size > 0

  /** Track one in-flight command settlement / nested submission. */
  const trackSettlementWork = (promise: Promise<unknown>): void => {
    pendingSettlementWork.add(promise)
    // `then(onSettled, onSettled)`: tracking must not add an unhandled rejection
    // branch next to `runOwned`'s own failure handling.
    observeSettled(promise, () => { pendingSettlementWork.delete(promise) })
  }

  /** Whether a captured fork/rewind identity still owns the visible surface. */
  const isNavigationCurrent = (expected: RewindNavigationIdentity): boolean =>
    isRewindIdentityCurrent(core.captureNavigationIdentity(), expected)

  /**
   * Adopt one forked child inside the gate: re-check the navigation fence,
   * open/retain the publication-only child, commit through the fixed §4B order,
   * release the old Client reference and rebuild the child's surface.
   */
  const adoptFork = async (
    handle: SessionHandle,
    expected: RewindNavigationIdentity,
    onAdopted?: () => void,
    claimedEpoch?: number,
  ): Promise<RewindNavigationIdentity | undefined> => {
    let adopted = false
    let forkCommitted = false
    /** PR5 v2 §3C: the navigation identity captured SYNCHRONOUSLY inside
     *  the publication commit (undefined until the commit happens). */
    let committedNavigation: RewindNavigationIdentity | undefined
    try {
      await core.gate.run(() => core.barrier.runTransition(async () => {
        if (deps.surface.isSurfaceDisposed() || !isNavigationCurrent(expected)) {
          return
        }
        const oldOwner = core.owner()
        let commitHandle: SessionHandle = handle
        let nextOwner = deps.owners.fromHandle(handle)
        if (nextOwner === undefined) {
          // Publication-only child: retain the published identity through the
          // official open semantic. A failure here settles through the thrown
          // `LifecycleError` — the child stays published and the fork is never
          // redispatched.
          commitHandle = requireOpened(await deps.lifecycle.open({
            sessionId: handle.session.id,
            signal: deps.lifecycleSignal,
          }))
          nextOwner = deps.owners.fromHandle(commitHandle)
          if (nextOwner === undefined) {
            throw new Error(`forked session "${handle.session.id}" has no owned Session generation after adoption open`)
          }
          // SB-3: the adoption open's own final archive cut. The published
          // child identity stays; this Client never acquires/publishes it.
          if (commitHandle.archiveCurrent !== undefined && !commitHandle.archiveCurrent()) {
            await releaseUnpublishedResolvedOwner(nextOwner)
            return
          }
          // Re-check the fence AFTER the await: the navigation (or the runner
          // lifecycle) may have moved while the adoption retain was in flight.
          // Release the NEW owner exactly once and keep OLD current; the child
          // stays a published catalog identity.
          if (deps.surface.isSurfaceDisposed() || !isNavigationCurrent(expected)) {
            const report = await deps.retirement.retire(nextOwner, 'transition')
            for (const failure of report.failures) {
              deps.diag.error('fork adoption cleanup failed', { session: handle.session.id, phase: failure.phase, error: failure.error })
            }
            return
          }
        }
        // The fork-adoption commit ORDER is fixed by `runForkCommit` (plan §4B):
        // the generation reset runs BEFORE the child is published, exactly like
        // the ordinary transition. A pre-publication seam failure must release
        // the acquired child owner exactly once instead of leaking it; a
        // post-publication seam failure is CONTAINED (the committed child
        // stands — the same contract as the ordinary transition). The recall
        // restore for EVERY pre-publication exit is owned by the single
        // transaction-finally below, never by this catch. The sessionId
        // lookup joins the protected region: a throw from it must also take
        // the exactly-once release path for the open-retained child owner.
        let nextSessionId!: string
        let oldSessionId: string | undefined
        try {
          // The pre-publication metadata snapshot: everything throwable this
          // transaction still needs (the child's id, the source's id for the
          // post-commit retirement) resolves BEFORE the publication, so a
          // metadata failure is a pre-publication failure with an exactly-once
          // child release — never a committed child that cannot retire its
          // source.
          nextSessionId = deps.owners.sessionId(nextOwner)
          oldSessionId = oldOwner === undefined ? undefined : deps.owners.sessionId(oldOwner)
          runForkCommit({
            settlePendingQueueRecalls: deps.surface.settlePendingQueueRecalls,
            settleLocalSubmitAck: deps.surface.settleLocalSubmitAck,
            resetSubmitLatency: deps.surface.resetSubmitLatency,
            bumpGeneration: core.bumpGeneration,
            publishOwner: () => {
              // Every owner-metadata lookup that can throw runs BEFORE the
              // publication; after `setCurrentOwner` the commit point is
              // seamless (plain assignments only).
              const identity = deps.owners.completionIdentity(nextOwner)
              // PR3-B §7.3 (F1): the active-draft drop rides the SAME
              // synchronous publication commit as the ordinary switch —
              // before any post-commit await (source retirement, quiesce,
              // hydration, catalog), so the adopted child's first editable
              // frame never shows the source session's text and no
              // post-hydration keystroke is wiped. The discriminator is the
              // OPAQUE OWNER REF (the same axis as the ordinary seam and the
              // stale-restore policy): only a genuinely replaced owner drops.
              if (oldOwner !== undefined && oldOwner !== nextOwner) {
                deps.surface.dropOutgoingActiveDraft()
              }
              core.setCurrentOwner(nextOwner, nextSessionId)
              // The recall root binding follows the same synchronous commit.
              deps.surface.bindInputRecallScope(nextSessionId)
              // The editor-recall scope follows the same synchronous
              // publication (see the ordinary commit seam).
              deps.surface.beginInputHistoryScope(nextSessionId)
              // Phase 3B / B3-B: see the ordinary commit seam — retire a stale
              // History seat inside the same synchronous publication.
              deps.surface.retireStaleHistorySeat()
              // Same synchronous publication seam: retire a stale PiTui
              // /model panel (presentation only, no write cancellation).
              deps.surface.retireStaleModelPicker()
              // External review P2-B: same publication commit, same rule.
              if (oldOwner !== undefined && oldOwner !== nextOwner) {
                deps.surface.withdrawReplacedPresentation()
              }
              // PR5 v2 §3C (plan-owner amendment): the operation-owned
              // settlement identity composes the PUBLISHED CHILD session id
              // with the epoch THIS rewind claimed at its admission bump —
              // an immutable claim, never a re-read of the shared counter
              // (a concurrent external bump, e.g. a queued /resume's
              // synchronous pre-gate advance, must not get absorbed into
              // this operation's own identity) and never the picker-open
              // identity (this operation's own adoption legitimately
              // invalidates that one).
              committedNavigation = claimedEpoch === undefined
                ? { sessionId: nextSessionId, navigationEpoch: core.captureNavigationIdentity().navigationEpoch }
                : { sessionId: nextSessionId, navigationEpoch: claimedEpoch }
              forkCommitted = true
              return identity
            },
            setCompletionOwner: deps.surface.setCompletionOwner,
          }, commitHandle)
        } catch (error) {
          if (core.owner() !== nextOwner) {
            // PRE-publication failure: the child owner was retained through
            // adoption open but never committed: release it exactly once and
            // keep OLD current; the child stays a published catalog identity.
            const report = await deps.retirement.retire(nextOwner, 'transition')
            for (const failure of report.failures) {
              deps.diag.error('fork pre-commit owner release failed', { session: handle.session.id, phase: failure.phase, error: failure.error })
            }
            throw error
          } else {
            // POST-publication failure (a synchronous seam after the
            // publication): the child IS committed. Contain it as a failed
            // post-commit step and continue with the adoption (source
            // retirement + surface work): the committed child stands, never a
            // rollback, never a re-park.
            deps.diag.error('fork commit seam failed after publication (child committed)', {
              session: handle.session.id,
              error: safeErrorMessage(error),
            })
          }
        }
        adopted = true
        try {
          onAdopted?.()
        } catch (error) {
          deps.diag.error('fork adoption callback failed after child commit', { error: safeErrorMessage(error), session: nextSessionId })
        }
        if (oldOwner !== undefined && oldSessionId !== undefined) {
          const report = await deps.retirement.retire(oldOwner, 'transition')
          if (report.failures.length > 0) {
            deps.diag.error('fork old-owner retirement failed (child committed)', { from: oldSessionId, failures: report.failures })
          }
        }
        if (!deps.lifecycleSignal.aborted) {
          try {
            await deps.surface.initLiveSession(nextOwner)
          } catch (error) {
            deps.diag.error('fork child initialization failed after commit', { error: safeErrorMessage(error), session: nextSessionId })
          }
        }
        try {
          await deps.surface.refreshLiveCatalog(nextOwner)
        } catch (error) {
          deps.diag.error('fork child catalog refresh failed after commit', { error: safeErrorMessage(error), session: nextSessionId })
        }
      }))
    } catch (error) {
      if (!adopted) throw error
      deps.diag.error('fork post-commit handoff failed', { error: safeErrorMessage(error), session: handle.session.id })
    } finally {
      // The ONE recall-restore authority for every pre-publication fork exit:
      // the gate was held (a finishing writer may have deferred a queue recall
      // against it), so an un-committed adoption must restore those recalls —
      // whether it exited through the refused-navigation return, the adoption
      // open failure, the stale-after-retain cleanup, an invariant failure or
      // a pre-publication commit seam. A committed child keeps its committed
      // recalls (post-publication failures are contained, never restored).
      if (!forkCommitted) deps.surface.settlePendingQueueRecalls(false)
    }
    return adopted ? committedNavigation : undefined
  }

  /**
   * Fork one source Session: capture the navigation identity, claim the
   * operation epoch, pin the source for the whole fork, dispatch the Host fork,
   * apply the supersession fence to every outcome, then adopt or park the child.
   * Never throws.
   */
  const forkSession = async (
    sourceSessionId: string,
    atSeq?: number,
    onAdopted?: () => void,
    pickerIdentity?: RewindNavigationIdentity,
  ): Promise<SessionForkOutcome> => {
    // A rewind picker captures identity BEFORE its overlay can yield to a newer
    // navigation. Validate that capture against the live surface before claiming
    // a fresh operation epoch; A → B → A must not revive A's row.
    const before = core.captureNavigationIdentity()
    const pickerCurrent = pickerIdentity === undefined || isRewindIdentityCurrent(before, pickerIdentity)
    const expectedSessionId = pickerIdentity?.sessionId ?? before.sessionId
    // Reject an obsolete picker before consuming an epoch. A stale A picker must
    // not invalidate a newer legitimate A fork that already admitted.
    if (deps.surface.isSurfaceDisposed() || !pickerCurrent || expectedSessionId !== sourceSessionId) {
      return {
        kind: 'error' as const,
        text: 'the session changed before fork dispatch',
        reason: 'navigation-changed-before-dispatch' as const,
        notificationNavigation: before,
      }
    }
    // SB-3: a fork/rewind creates a NEW child Session — it is a new write
    // intent, not a read-only view. Read the ONE root archive fact in the SAME
    // synchronous stack as this identity admission and BEFORE claiming an
    // epoch, pinning the source or dispatching the Host fork: an archived or
    // unprovable source admits zero Host fork, child publication or owner
    // mutation. The notification fence is the identity still current now (the
    // claim's own epoch bump has not happened).
    const sourceArchive = deps.archiveEligibility(sourceSessionId)
    if (sourceArchive !== 'current') {
      return {
        kind: 'error' as const,
        text: sessionArchivedAdmissionNotice(new SessionArchivedAdmissionError(sourceSessionId, sourceArchive)),
        reason: 'archive-refused' as const,
        notificationNavigation: before,
      }
    }
    const claimedEpoch = core.bumpNavigationEpoch()
    const expected: RewindNavigationIdentity = {
      sessionId: expectedSessionId,
      navigationEpoch: claimedEpoch,
    }
    let settleFork!: () => void
    let forkedHandle: SessionHandle | undefined
    const pending = new Promise<void>(resolve => { settleFork = resolve })
    trackFork(pending)
    try {
      const result = await deps.lifecycle.fork({
        sourceSessionId,
        ...atSeq === undefined ? {} : { atSeq },
      })
      const outcome = result.outcome
      if (outcome.kind === 'unavailable') {
        if (result.ownership === 'superseded' || !isNavigationCurrent(expected)) return { kind: 'success' as const }
        return { kind: 'error' as const, text: outcome.message, reason: 'host-refused' as const, notificationNavigation: expected }
      }
      if (outcome.kind === 'rejected' || outcome.kind === 'indeterminate' || outcome.kind === 'published-with-error') {
        if (result.ownership === 'superseded' || !isNavigationCurrent(expected)) {
          return { kind: 'success' as const }
        }
        return { kind: 'error' as const, text: `${outcome.error.message} (${outcome.error.code})`, reason: 'host-refused' as const, notificationNavigation: expected }
      }
      if (result.ownership === 'superseded' || !isNavigationCurrent(expected)) {
        return { kind: 'success' as const, text: `forked as ${outcome.handle.session.id}; navigation stayed on the newer session` }
      }
      forkedHandle = outcome.handle
      const adoptedNavigation = await adoptFork(outcome.handle, expected, onAdopted, claimedEpoch)
      if (adoptedNavigation === undefined) {
        return { kind: 'success' as const, text: `forked as ${outcome.handle.session.id}` }
      }
      deps.surface.clearUnpinnedDrafts()
      return { kind: 'success' as const, text: `forked as ${outcome.handle.session.id}`, adoptedNavigation }
    } catch (error) {
      if (!isNavigationCurrent(expected)) return { kind: 'success' as const }
      if (forkedHandle !== undefined) {
        return {
          kind: 'error' as const,
          text: `forked as ${forkedHandle.session.id}, but adopting the child session failed: ${safeErrorMessage(error)}`,
          reason: 'adoption-failed' as const,
          notificationNavigation: expected,
        }
      }
      return { kind: 'error' as const, text: `fork failed: ${safeErrorMessage(error)}`, reason: 'fork-failed' as const, notificationNavigation: expected }
    } finally {
      settleFork()
    }
  }

  /**
   * SB-4C: fork one SELECTED source Session without touching navigation.
   *
   * The captured navigation identity is a UI stale fence only: A→B→A must not
   * revive an old row, and a newer page/seat makes the final admission false.
   * It never claims an epoch, pins the source, adopts, opens, stops or clears
   * drafts. The existing `pendingForks` ledger covers the settlement (teardown
   * drains it before current/parked owners), and the existing owner pool is the
   * only destination of a published Direct child.
   */
  const forkSelectedSession = async (
    sourceSessionId: string,
    canDispatch: () => boolean,
  ): Promise<SelectedForkResult> => {
    // UI stale fence only: capture the visible identity, never bump/write it.
    // The caller's predicate already carries the exact gesture/seat/row and the
    // live root archive fact; this runtime adds only what it owns (surface,
    // lifecycle and navigation currentness) and forwards ONE combined predicate
    // to the adapter's real dispatch cut. It never re-runs the same full
    // predicate itself.
    const expected = core.captureNavigationIdentity()
    const admitted = (): boolean => !deps.surface.isSurfaceDisposed()
      && !deps.lifecycleSignal.aborted
      && isNavigationCurrent(expected)
      && canDispatch()
    let settleFork!: () => void
    const pending = new Promise<void>(resolve => { settleFork = resolve })
    trackFork(pending)
    try {
      const result = await deps.lifecycle.fork({
        sourceSessionId,
        selected: { canDispatch: admitted },
      })
      const outcome = result.outcome
      return { ownership: result.ownership, outcome: projectSelectedForkOutcome(outcome) }
    } finally {
      settleFork()
    }
  }

  /**
   * Run the first-session commit (plan §4C: publish → completion → await the
   * child's idle → bump → init). Post-create initialization is best-effort: the
   * child is committed, so a failure is warned (never a fallback), the same
   * retire-warn-only semantics as every other transition.
   */
  const commitFirstSession = async (handle: SessionHandle): Promise<boolean> => {
    const childOwner = deps.owners.fromHandle(handle)
    if (childOwner === undefined) throw new Error('first-session create published a handle without an owned Session generation')
    return runFirstSessionCommit({
      publishOwner: () => publishFirstOwner(childOwner, deps.owners.sessionId(childOwner)),
      setCompletionOwner: deps.surface.setCompletionOwner,
      bumpGeneration: core.bumpGeneration,
      quiesceChild: async () => {
        try {
          return (await deps.retirement.whenIdleOrAbort(childOwner, deps.lifecycleSignal)) === true
        } catch (error) {
          deps.diag.warn('first session whenIdle failed', { error: safeErrorMessage(error) })
          return false
        }
      },
      initChild: async () => {
        try {
          await deps.surface.initLiveSession(childOwner)
        } catch (error) {
          deps.diag.warn('first session surface rebuild failed', { error: safeErrorMessage(error) })
        }
      },
    }, handle)
  }

  /**
   * Publish the startup-resume owner (plan §4D). The publication itself is
   * SYNCHRONOUS and transport-neutral: the injected `SessionOwnerAccess`
   * resolves the owner whether the resumed handle is Direct or Remote; the
   * runner's `preMountQuiesce` hook is consulted only once an owner exists —
   * a sessionless (deferred) startup therefore gains no microtask yield here.
   */
  /**
   * SB-3: dispose of ONE resolved owner acquired by an open that will never be
   * published, through the backend's EXISTING ownership policy: Direct parks
   * the owner for a later claim (never a cancel/dispose of a not-yet-current
   * owner), Remote runs its registry retirement (clear + release exactly once).
   */
  const releaseUnpublishedResolvedOwner = async (owner: SessionOwnerRef): Promise<void> => {
    const report = await deps.retirement.retire(owner, 'transition')
    for (const failure of report.failures) {
      deps.diag.error('unpublished owner registry retirement failed', {
        phase: failure.phase,
        error: failure.error,
      })
    }
  }
  const releaseUnpublishedOwner = async (handle: SessionHandle): Promise<void> => {
    const owner = deps.owners.fromHandle(handle)
    if (owner === undefined) return
    await releaseUnpublishedResolvedOwner(owner)
  }

  const publishResumedOwner = (
    handle: SessionHandle | undefined,
    preMountQuiesce: (owner: SessionOwnerRef) => Promise<unknown> | undefined,
  ): Promise<unknown> | undefined =>
    runResumeCommit({
      publishOwner: (owner) => {
        const resumed = owner as SessionHandle | undefined
        const nextOwner = resumed === undefined ? undefined : deps.owners.fromHandle(resumed)
        // Resume publishes before the renderer exists. Direct binds its
        // recall scope immediately after mount, before the detached cold read;
        // Remote binds the Client-root store here, before mount.
        core.setCurrentOwner(nextOwner, nextOwner === undefined ? undefined : deps.owners.sessionId(nextOwner))
        if (nextOwner !== undefined) blockedFirstSessionSettlement = undefined
        // The recall root binding must exist BEFORE the surface is mounted, so
        // the terminal-accepting hydration window starts in the resumed
        // owner's scope instead of the sessionless pool.
        deps.surface.bindInputRecallScope(nextOwner === undefined ? undefined : deps.owners.sessionId(nextOwner))
        // External review P2-B: a resume publishes a new owner too.
        if (nextOwner !== undefined) deps.surface.withdrawReplacedPresentation()
        return nextOwner === undefined ? undefined : deps.owners.completionIdentity(nextOwner)
      },
      setCompletionOwner: deps.surface.setCompletionOwner,
      preMountQuiesce: () => {
        const owner = core.owner()
        return owner === undefined ? undefined : preMountQuiesce(owner)
      },
    }, handle)
  const reportRetirement = (report: SessionRetirementReport): void => {
    if (report.failures.length > 0) deps.surface.warnRetirement(report)
    deps.diag.info('retire complete', { failures: report.failures.length })
  }

  const retireOwnedSession = (): Promise<SessionRetirementReport> => {
    if (retirementPromise !== undefined) return retirementPromise
    retirementPromise = (async (): Promise<SessionRetirementReport> => {
      const retire = async (): Promise<SessionRetirementReport> => {
        // Re-read the CURRENT owner INSIDE the gate (plan §4.1): a transition
        // committed while the shutdown waited must be the one retired.
        const owner = core.owner()
        if (owner === undefined) return { failures: [], durabilityFailure: undefined }
        const ownerSessionId = deps.owners.sessionId(owner)
        const report = await deps.retirement.retire(owner, 'shutdown')
        for (const failure of report.failures) {
          deps.diag.error('retire phase failed', {
            session: ownerSessionId,
            phase: failure.phase,
            error: failure.error,
          })
        }
        return report
      }
      try {
        // Serialize against an in-flight session transition: the gate queue is
        // FIFO, so this no-op task waits for a running transition to settle. The
        // barrier freezes TUI writers for the retirement's write boundary.
        let forks = [...pendingForks]
        while (forks.length > 0) {
          await Promise.allSettled(forks)
          forks = [...pendingForks]
        }
        let settlement = [...pendingSettlementWork]
        while (settlement.length > 0) {
          await Promise.allSettled(settlement)
          settlement = [...pendingSettlementWork]
        }
        return await core.gate.run(() => core.barrier.runTransition(async () => {
          const report = await retire()
          reportRetirement(report)
          return report
        }))
      } catch (error) {
        // Defensive: a reentrant gate/barrier means a transition is STILL active
        // — retiring now would race it. SKIP the retirement (the process is
        // exiting; the appExit watchdog bounds it) and report it as a
        // COORDINATOR failure: no backend retirement phase ran, so it must not
        // masquerade as one.
        const reason = safeErrorMessage(error)
        deps.diag.error('retire barrier failed', { error: reason })
        deps.surface.warnRetirementSkipped(reason)
        return { failures: [], durabilityFailure: undefined }
      } finally {
        deps.diag.dispose()
      }
    })()
    return retirementPromise
  }

  interface InFlightFirstSession {
    readonly promise: Promise<void>
    readonly activation?: {
      readonly trigger: FirstSessionActivationTrigger
      targetRevision: number | undefined
      readonly controller: AbortController
      readonly settlement: Promise<FirstSessionActivationSettlement>
      supersededReason?: 'navigation' | 'workspace-changed' | 'owner-present' | 'connection-changed' | 'lifecycle-aborted'
      published: boolean
      dispatched: boolean
      joinedByInput: boolean
    }
  }

  let creating: InFlightFirstSession | undefined
  // Per-(owner, generation) readiness record armed synchronously at commit C so
  // passive skills invalidation or live catalog/hydrate arrivals before
  // transitionTo returns are never lost, and proofs from different transport
  // generations are never mixed.
  let firstOwnerReadiness: {
    readonly owner: SessionOwnerRef
    readonly generation: number
    connectionGeneration: unknown
    hydrateReady: boolean
    catalogReady: boolean
    degraded: boolean
    message: string
  } | undefined
  let blockedFirstSessionSettlement: {
    readonly kind: 'unknown' | 'published-error'
    readonly sessionId?: string
    readonly message: string
    readonly error: unknown
  } | undefined

  const supportsRemoteActivation = (): boolean =>
    deps.lifecycle.captureWorkspaceNewConversation !== undefined

  const connectionGenerationCurrent = (connectionGeneration: unknown): boolean =>
    connectionGeneration !== undefined
    && (deps.isConnectionGenerationCurrent === undefined
      ? true
      : deps.isConnectionGenerationCurrent(connectionGeneration))

  const currentFirstOwnerReadiness = () => {
    if (firstOwnerReadiness === undefined) return undefined
    const owner = core.owner()
    if (owner === undefined || owner !== firstOwnerReadiness.owner || core.generation() !== firstOwnerReadiness.generation) {
      firstOwnerReadiness = undefined
      return undefined
    }
    return firstOwnerReadiness
  }

  const readinessConfirmedCurrent = (record: NonNullable<typeof firstOwnerReadiness>): boolean =>
    record.hydrateReady
    && record.catalogReady
    && connectionGenerationCurrent(record.connectionGeneration)

  const currentDegradedFirstOwner = () => {
    const record = currentFirstOwnerReadiness()
    if (record === undefined || !record.degraded) return undefined
    if (readinessConfirmedCurrent(record)) {
      firstOwnerReadiness = undefined
      return undefined
    }
    return record
  }

  const isFirstOwnerDegraded = (): boolean => currentDegradedFirstOwner() !== undefined

  const markLiveHydrateReady = (owner: SessionOwnerRef, generation: number, connectionGeneration?: unknown): void => {
    if (connectionGeneration === undefined) return
    const record = currentFirstOwnerReadiness()
    if (record === undefined || record.owner !== owner || record.generation !== generation) return
    if (record.connectionGeneration !== undefined && !Object.is(record.connectionGeneration, connectionGeneration)) {
      // Transport generation changed: a hydrate proof from the new transport
      // cannot be combined with a catalog proof from the old transport.
      record.catalogReady = false
    }
    record.connectionGeneration = connectionGeneration
    record.hydrateReady = true
    if (record.degraded && readinessConfirmedCurrent(record)) {
      firstOwnerReadiness = undefined
    }
  }

  const markLiveCatalogReady = (owner: SessionOwnerRef, generation: number, connectionGeneration?: unknown): void => {
    if (connectionGeneration === undefined) return
    const record = currentFirstOwnerReadiness()
    if (record === undefined || record.owner !== owner || record.generation !== generation) return
    if (record.connectionGeneration !== undefined && !Object.is(record.connectionGeneration, connectionGeneration)) {
      // Transport generation changed: a catalog proof from the new transport
      // cannot be combined with a hydrate proof from the old transport.
      record.hydrateReady = false
    }
    record.connectionGeneration = connectionGeneration
    record.catalogReady = true
    if (record.degraded && readinessConfirmedCurrent(record)) {
      firstOwnerReadiness = undefined
    }
  }

  const supersedeFirstActivation = (reason: 'navigation' | 'workspace-changed'): void => {
    // Do NOT clear `blockedFirstSessionSettlement` here: a navigation that is
    // later cancelled or fails must not unlock implicit retries. Explicit Use
    // or an actually committed owner publication clears the lock.
    const active = creating?.activation
    if (active === undefined) return
    if (active.supersededReason === undefined) {
      active.supersededReason = reason
    }
    // Never abort an already-published owner's post-commit init/catalog; only
    // pre-publication work is cancelled, while the superseded marker still
    // prevents any old joined input from targeting a successor owner.
    if (!active.published) {
      active.controller.abort()
    }
  }

  const isFirstActivationPending = (): boolean => creating?.activation !== undefined

  const capturePendingFirstActivation = (
    options?: { readonly joinedByInput?: boolean },
  ): FirstSessionActivationAttempt | undefined => {
    const active = creating?.activation
    if (active === undefined) return undefined
    if (options?.joinedByInput === true) active.joinedByInput = true
    return {
      promise: active.settlement,
      trigger: active.trigger,
      targetRevision: active.targetRevision,
    }
  }
  // Production supplies the runner-lifetime owner. A legacy structural caller
  // may still supply only `initialWorkspaceIntent`; its owner is created at the
  // first create attempt, so a sessionless mount that never creates (and never
  // provides the legacy intent) is still a valid composition.
  let nextIntentOwner = deps.workspaceNextIntent
  const intentOwner = (): WorkspaceNextIntentOwner => {
    if (nextIntentOwner !== undefined) return nextIntentOwner
    const intent = deps.initialWorkspaceIntent?.()
    if (intent?.kind !== 'host-path') throw new Error('legacy session runtime requires a host-path workspace intent')
    nextIntentOwner = createWorkspaceNextIntentOwner(intent.path)
    return nextIntentOwner
  }

  /**
   * Create the FIRST session lazily — the first user message triggers it
   * (deferred session creation). Opening the TUI with no `--session` carries zero
   * session side-effects: no agent, no log, no persistence. The creation is a
   * session transition too, so it runs inside the single-writer gate and can
   * never interleave with an ordinary transition already in flight.
   */
  interface WorkspacePreflightSlot {
    readonly promise: Promise<void>
    readonly fromRevision: number
    committedRevision?: number
  }
  let workspacePreflight: WorkspacePreflightSlot | undefined

  /**
   * Resolve the sessionless next-create proposal ONCE through the official Host
   * Workspace lifecycle so the Welcome can state a Host-confirmed directory and
   * the Browser can expand that destination. The first create awaits the same
   * promise, so one mount never dispatches two Host `create`s concurrently.
   */
  /** The Client-local AUTO evidence, re-observed now. A missing revalidation
   *  hook fails closed: an automatic proposal never rides an assumed proof. */
  const autoWorkspaceEvidenceCurrent = async (): Promise<boolean> =>
    deps.autoWorkspaceRevalidate === undefined ? false : await deps.autoWorkspaceRevalidate(deps.lifecycleSignal)

  /** After an async AUTO evidence re-observation the captured target must
   *  still be the CURRENT create intent and no Session owner may have
   *  appeared while the proof was awaited. */
  const assertAutoIntentStillCurrent = (captured: WorkspaceNextIntentCapture): void => {
    deps.lifecycleSignal.throwIfAborted()
    if (!captured.isCurrent() || core.owner() !== undefined) {
      throw new WorkspaceSelectionError('superseded', 'workspace selection changed before first session creation')
    }
  }

  /**
   * Start or join the ONE sessionless preflight. The single-flight promise is
   * published SYNCHRONOUSLY, before the first `await` (the auto proof): a
   * concurrent `awaitWorkspacePreflight()` or first-session create must observe
   * the in-flight work instead of silently starting a second Host resolution.
   */
  const preflightWorkspace = (): Promise<void> => {
    if (deps.workspaceNextIntent === undefined) return Promise.resolve()
    if (creating !== undefined || core.owner() !== undefined) return Promise.resolve()
    if (workspacePreflight !== undefined) return workspacePreflight.promise
    const owner = intentOwner()
    const snapshot = owner.snapshot()
    // Unselected is a real state: ZERO Host call (no registry read, no
    // workspace.create, no Session.create). The Welcome/Browser owns the next
    // user decision.
    if (snapshot.status === 'unselected' || snapshot.intent === undefined) return Promise.resolve()
    if (snapshot.status === 'confirmed' || snapshot.intent.kind !== 'host-path') return Promise.resolve()
    const slot: WorkspacePreflightSlot = {
      promise: undefined as unknown as Promise<void>,
      fromRevision: snapshot.revision,
    }
    const preflight = (async (): Promise<void> => {
      try {
        // The automatic Client launch-cwd candidate is re-proved BEFORE the
        // Host sees it; a revoked proof releases the candidate and stays
        // unselected — but ONLY while this operation still owns the captured
        // intent. A newer manual/launch choice or a Session owner that appeared
        // during the await must never be cleared by this late result.
        if (snapshot.provenance === 'auto' && !(await autoWorkspaceEvidenceCurrent())) {
          if (deps.lifecycleSignal.aborted) return
          if (core.owner() !== undefined || owner.snapshot().revision !== snapshot.revision) return
          owner.resetToLaunchCwd()
          deps.diag.warn('first session automatic workspace candidate was revoked', {})
          return
        }
        if (deps.lifecycleSignal.aborted) return
        if (core.owner() !== undefined || owner.snapshot().revision !== snapshot.revision) return
        const token = owner.beginPathVerification()
        try {
          const resolved = await deps.lifecycle.resolveWorkspace(token.intent, deps.lifecycleSignal)
          if (!token.isCurrent()) return
          // The Host may have accepted the proposal, but the LOCAL equivalence
          // proof is what authorizes ADOPTING it: a Host restart/mount-view change
          // during the create revokes the automatic candidate. The Host-side
          // registration (if any) stays with the official registry.
          if (snapshot.provenance === 'auto' && !(await autoWorkspaceEvidenceCurrent())) {
            if (!token.isCurrent() || deps.lifecycleSignal.aborted) return
            owner.resetToLaunchCwd()
            deps.diag.warn('first session automatic workspace candidate changed during resolution', {})
            return
          }
          if (!token.isCurrent() || deps.lifecycleSignal.aborted) return
          const committed = owner.commitVerifiedPath(token, resolved.workspaceId, resolved.path)
          if (committed !== undefined) slot.committedRevision = committed.revision
        } catch (error) {
          if (!token.isCurrent()) return
          const message = safeErrorMessage(error)
          owner.rejectPathVerification(token, message)
          deps.diag.warn('first session workspace preflight failed', { error: message })
        }
      } finally {
        // The single-flight slot is exclusively this operation's until it
        // settles: no later preflight can start while it is occupied.
        if (workspacePreflight === slot) workspacePreflight = undefined
      }
    })()
    ;(slot as { promise: Promise<void> }).promise = preflight
    workspacePreflight = slot
    return preflight
  }

  const awaitWorkspacePreflight = (): Promise<void> => workspacePreflight?.promise ?? Promise.resolve()

  const activateFirstSession = (trigger: FirstSessionActivationTrigger): FirstSessionActivationAttempt => {
    const initialSnapshot = deps.workspaceNextIntent?.snapshot()
    const currentRevision = initialSnapshot?.revision
    const admittedPreflight = currentRevision !== undefined && workspacePreflight?.fromRevision === currentRevision
      ? workspacePreflight
      : undefined
    // Capture connection generation SYNCHRONOUSLY at admission so an attempt
    // queued behind the gate/preflight cannot silently inherit a later transport.
    const admittedCapture = deps.lifecycle.captureWorkspaceNewConversation?.()
    // 1. Check in-flight activation FIRST (even if owner was just published in
    //    commit C and is still awaiting hydrate/catalog readiness).
    const active = creating?.activation
    if (active !== undefined) {
      if (trigger === 'use' && currentRevision !== active.targetRevision) {
        supersedeFirstActivation('workspace-changed')
      } else {
        if (trigger === 'input') active.joinedByInput = true
        return {
          promise: active.settlement,
          trigger: active.trigger,
          targetRevision: active.targetRevision,
        }
      }
    }
    // 2. If no activation is in flight and a live owner already exists, either
    //    report ready with its exact scope or refuse if THIS owner's first
    //    activation committed degraded and has not yet recovered.
    if (creating === undefined && core.owner() !== undefined) {
      const liveScope = deps.captureLiveScope?.()
      const degraded = currentDegradedFirstOwner()
      if (degraded !== undefined && liveScope !== undefined) {
        return {
          promise: Promise.resolve({
            kind: 'committed-not-ready',
            scope: liveScope,
            message: degraded.message,
            joinedByInput: trigger === 'input',
          }),
          trigger,
          targetRevision: currentRevision,
        }
      }
      if (liveScope !== undefined) {
        return {
          promise: Promise.resolve({ kind: 'ready', scope: liveScope }),
          trigger,
          targetRevision: currentRevision,
        }
      }
    }
    // 3. Explicit Use is allowed to start ONE fresh explicit confirmation
    //    without clearing the unresolved settlement lock up front: if Use fails
    //    before committing a real owner, the prior unresolved Host settlement
    //    still blocks implicit retries on ordinary submit.
    if (trigger !== 'use' && blockedFirstSessionSettlement !== undefined) {
      const blocked = blockedFirstSessionSettlement
      if (blocked.kind === 'published-error' && blocked.sessionId !== undefined) {
        return {
          promise: Promise.resolve({
            kind: 'published-error',
            sessionId: blocked.sessionId,
            message: blocked.message,
            error: blocked.error,
            joinedByInput: trigger === 'input',
          }),
          trigger,
          targetRevision: currentRevision,
        }
      }
      return {
        promise: Promise.resolve({
          kind: 'unknown',
          message: blocked.message,
          error: blocked.error,
          joinedByInput: trigger === 'input',
        }),
        trigger,
        targetRevision: currentRevision,
      }
    }

    const controller = new AbortController()
    const onLifecycleAbort = (): void => { controller.abort() }
    if (deps.lifecycleSignal.aborted) {
      controller.abort()
    } else {
      deps.lifecycleSignal.addEventListener('abort', onLifecycleAbort, { once: true })
    }

    const activationRecord: NonNullable<InFlightFirstSession['activation']> = {
      trigger,
      targetRevision: currentRevision,
      controller,
      settlement: undefined as unknown as Promise<FirstSessionActivationSettlement>,
      published: false,
      dispatched: false,
      joinedByInput: trigger === 'input',
    }

    const supersededReasonOf = (): 'navigation' | 'workspace-changed' | 'owner-present' | 'connection-changed' | 'lifecycle-aborted' | undefined => {
      if (deps.lifecycleSignal.aborted) return 'lifecycle-aborted'
      if (activationRecord.supersededReason !== undefined) return activationRecord.supersededReason
      if (controller.signal.aborted) return 'workspace-changed'
      if (!activationRecord.published && core.owner() !== undefined) return 'owner-present'
      return undefined
    }

    const runActivation = async (): Promise<FirstSessionActivationSettlement> => {
      try {
        const preReason = supersededReasonOf()
        if (preReason !== undefined) return { kind: 'superseded', reason: preReason }
        if (admittedCapture !== undefined && admittedCapture.isCurrent?.() === false) {
          return { kind: 'superseded', reason: 'connection-changed' }
        }
        deps.surface.clearResumeFailure()
        // Only await the EXACT preflight that was already in flight for THIS
        // admitted revision; never adopt an unrelated later preflight or intent.
        if (admittedPreflight !== undefined) {
          await admittedPreflight.promise
        }
        const afterPreflightReason = supersededReasonOf()
        if (afterPreflightReason !== undefined) return { kind: 'superseded', reason: afterPreflightReason }
        if (admittedCapture !== undefined && admittedCapture.isCurrent?.() === false) {
          return { kind: 'superseded', reason: 'connection-changed' }
        }

        let workspaceIntent = intentOwner().capture()
        if (workspaceIntent === undefined) {
          const message = 'Choose a Host workspace before starting a session'
          const error = new WorkspaceSelectionError('refused', message, 'workspace/not-selected')
          deps.surface.reportFirstSessionCreateFailure(message)
          return {
            kind: 'refused',
            message,
            error,
            recoverableWorkspace: true,
            joinedByInput: activationRecord.joinedByInput,
          }
        }
        // Admission currency applies to ALL triggers: ONLY the exact admitted
        // revision (or the exact revision committed by the admitted preflight)
        // is legal. Any other revision replacement supersedes this attempt.
        if (currentRevision !== undefined) {
          const legalConfirmedRevision = admittedPreflight?.committedRevision
          if (workspaceIntent.revision !== currentRevision
            && (legalConfirmedRevision === undefined || workspaceIntent.revision !== legalConfirmedRevision)) {
            return { kind: 'superseded', reason: 'workspace-changed' }
          }
          activationRecord.targetRevision = workspaceIntent.revision
        }

        // Never re-capture a later Connection when admission observed no live
        // Connection: a disconnected attempt refuses with zero create.
        const workspaceNewCapture = admittedCapture
        if (workspaceNewCapture === undefined) {
          const message = 'the remote connection is not connected'
          const error = new LifecycleError('rejected', 'current', message)
          deps.surface.reportFirstSessionCreateFailure(message)
          return {
            kind: 'refused',
            message,
            error,
            recoverableWorkspace: false,
            joinedByInput: activationRecord.joinedByInput,
          }
        }
        const captureCurrent = (): boolean => workspaceNewCapture.isCurrent?.() ?? true
        if (!captureCurrent()) return { kind: 'superseded', reason: 'connection-changed' }

        if (workspaceIntent.provenance === 'auto' && !(await autoWorkspaceEvidenceCurrent())) {
          const reason = supersededReasonOf()
          if (reason !== undefined) return { kind: 'superseded', reason }
          if (!workspaceIntent.isCurrent()) return { kind: 'superseded', reason: 'workspace-changed' }
          intentOwner().resetToLaunchCwd()
          const message = 'The verified local workspace changed before the first session — choose a Host workspace'
          const error = new WorkspaceSelectionError('refused', message, 'workspace/not-selected')
          deps.surface.reportFirstSessionCreateFailure(message)
          return {
            kind: 'refused',
            message,
            error,
            recoverableWorkspace: true,
            joinedByInput: activationRecord.joinedByInput,
          }
        }
        const afterAutoReason = supersededReasonOf()
        if (afterAutoReason !== undefined) return { kind: 'superseded', reason: afterAutoReason }
        if (!workspaceIntent.isCurrent()) return { kind: 'superseded', reason: 'workspace-changed' }
        if (!captureCurrent()) return { kind: 'superseded', reason: 'connection-changed' }

        // The verification token is minted BEFORE the real Host resolution so
        // a real Workspace removal that lands DURING the await is observed by
        // the owner; the late commit below keeps its original position and
        // confirms nothing early.
        const verifyToken = workspaceIntent.intent.kind === 'host-path'
          ? intentOwner().beginPathVerification()
          : undefined
        // ONE guard spans the resolve AND the launch phases: every superseded,
        // aborted or refused exit that never reached the commit must terminate
        // the verification it minted, so no live `verifying` state or
        // operation-local removal memory outlives its attempt.
        let workspace: ResolvedWorkspaceSelection
        let launched: Awaited<ReturnType<SessionRuntimeSurface['launchComposition']>>
        try {
          try {
            workspace = await deps.lifecycle.resolveWorkspace(workspaceIntent.intent, controller.signal, workspaceNewCapture)
          } catch (error) {
            const reason = supersededReasonOf()
            if (reason !== undefined) return { kind: 'superseded', reason }
            if (!workspaceIntent.isCurrent()) return { kind: 'superseded', reason: 'workspace-changed' }
            if (!captureCurrent()) return { kind: 'superseded', reason: 'connection-changed' }
            if (error instanceof WorkspaceSelectionError && error.kind === 'superseded') {
              return { kind: 'superseded', reason: 'workspace-changed' }
            }
            if (error instanceof LifecycleError && error.ownership === 'superseded') {
              return { kind: 'superseded', reason: 'connection-changed' }
            }
            const message = safeErrorMessage(error)
            intentOwner().rejectCreateResolution(workspaceIntent, message)
            // Keep the REAL failure reason visible; the finally below is then a
            // no-op because this token is no longer current.
            if (verifyToken !== undefined) intentOwner().rejectPathVerification(verifyToken, message)
            deps.surface.reportFirstSessionCreateFailure(message)
            return {
              kind: 'refused',
              message,
              error,
              recoverableWorkspace: error instanceof WorkspaceSelectionError && error.kind === 'refused',
              joinedByInput: activationRecord.joinedByInput,
            }
          }

          const afterResolveReason = supersededReasonOf()
          if (afterResolveReason !== undefined) return { kind: 'superseded', reason: afterResolveReason }
          if (!workspaceIntent.isCurrent()) return { kind: 'superseded', reason: 'workspace-changed' }
          if (!captureCurrent()) return { kind: 'superseded', reason: 'connection-changed' }

          launched = await deps.surface.launchComposition()
          const afterLaunchReason = supersededReasonOf()
          if (afterLaunchReason !== undefined) return { kind: 'superseded', reason: afterLaunchReason }
          if (!workspaceIntent.isCurrent()) return { kind: 'superseded', reason: 'workspace-changed' }
          if (!captureCurrent()) return { kind: 'superseded', reason: 'connection-changed' }
          if (launched.failure !== undefined) deps.surface.setResumeFailure(launched.failure)

          await deps.surface.awaitPendingDefaultWrite(controller.signal)
          const afterDefaultReason = supersededReasonOf()
          if (afterDefaultReason !== undefined) return { kind: 'superseded', reason: afterDefaultReason }
          if (!workspaceIntent.isCurrent()) return { kind: 'superseded', reason: 'workspace-changed' }
          if (!captureCurrent()) return { kind: 'superseded', reason: 'connection-changed' }

          if (workspaceIntent.provenance === 'auto' && !(await autoWorkspaceEvidenceCurrent())) {
            const reason = supersededReasonOf()
            if (reason !== undefined) return { kind: 'superseded', reason }
            if (!workspaceIntent.isCurrent()) return { kind: 'superseded', reason: 'workspace-changed' }
            intentOwner().resetToLaunchCwd()
            const message = 'The verified local workspace changed before the first session — choose a Host workspace'
            const error = new WorkspaceSelectionError('refused', message, 'workspace/not-selected')
            deps.surface.reportFirstSessionCreateFailure(message)
            return {
              kind: 'refused',
              message,
              error,
              recoverableWorkspace: true,
              joinedByInput: activationRecord.joinedByInput,
            }
          }
          const beforeCreateReason = supersededReasonOf()
          if (beforeCreateReason !== undefined) return { kind: 'superseded', reason: beforeCreateReason }
          if (!workspaceIntent.isCurrent()) return { kind: 'superseded', reason: 'workspace-changed' }
          if (!captureCurrent()) return { kind: 'superseded', reason: 'connection-changed' }
          // R2-F4: normal AUTO launch skips the separate preflight and resolves
          // directly here. Once both Host resolution and local AUTO evidence
          // succeed while still current, commit that verified Workspace into the
          // next-intent owner so a subsequent roster/create refusal preserves the
          // confirmed Workspace for one standing-catalog recovery without another
          // resolve RPC.
          if (verifyToken !== undefined) {
            const confirmed = intentOwner().commitVerifiedPath(verifyToken, workspace.workspaceId, workspace.path)
            if (confirmed === undefined) return { kind: 'superseded', reason: 'workspace-changed' }
            workspaceIntent = confirmed
            activationRecord.targetRevision = confirmed.revision
          }
        } finally {
          // A superseded/abandoned attempt that never reached its commit must
          // not leave a live verification behind; a committed (or replaced)
          // token is already stale and nothing happens.
          if (verifyToken !== undefined && verifyToken.isCurrent()) {
            intentOwner().rejectPathVerification(verifyToken, 'Workspace selection changed before the first session')
          }
        }

        let outcome: TransitionOutcome<SessionHandle>
        try {
          outcome = await transitionTo<SessionHandle>({
            target: { header: { cwd: workspace.path } },
            isCommitCurrent: () => supersededReasonOf() === undefined
              && workspaceIntent.isCurrent()
              && captureCurrent(),
            onPublished: () => {
              activationRecord.published = true
              const owner = core.owner()
              if (owner !== undefined) {
                // Arm readiness tracking AT commit C so any hydrate/catalog
                // proof that lands before transitionTo returns (including
                // passive skills/change or newer epoch) is recorded.
                firstOwnerReadiness = {
                  owner,
                  generation: core.generation(),
                  connectionGeneration: undefined,
                  hydrateReady: false,
                  catalogReady: false,
                  degraded: false,
                  message: '',
                }
              }
            },
            create: async () => {
              activationRecord.dispatched = true
              return requireCreated(await deps.lifecycle.create({
                workspaceId: workspace.workspaceId,
                agentPreset: launched.composition.agentPreset,
                capture: workspaceNewCapture,
                signal: controller.signal,
              }))
            },
          })
        } catch (error) {
          outcome = { ok: false, message: safeErrorMessage(error), error }
        }

        if (!outcome.ok) {
          const error = outcome.error
          const localSuperseded = (error instanceof LifecycleError && error.ownership === 'superseded')
            || supersededReasonOf() !== undefined
          // Preserve Host settlement facts BEFORE collapsing to local supersession:
          // ANY known publishedSessionId (both published-with-error and
          // created-then-superseded) must preserve its actual id instead of
          // degrading into generic unknown.
          if (error instanceof LifecycleError && error.publishedSessionId !== undefined) {
            const message = `Session "${error.publishedSessionId}" was created on the Host, but could not be attached locally (${safeErrorMessage(error)}) — use /resume ${error.publishedSessionId} to open it`
            if (core.owner() === undefined) {
              blockedFirstSessionSettlement = {
                kind: 'published-error',
                sessionId: error.publishedSessionId,
                message,
                error,
              }
            }
            if (localSuperseded) {
              deps.diag.warn('first session activation superseded after Host publication', {
                settlement: error.settlement,
                publishedSessionId: error.publishedSessionId,
              })
              return { kind: 'superseded', reason: supersededReasonOf() ?? 'connection-changed' }
            }
            deps.surface.reportFirstSessionCreateFailure(message)
            return {
              kind: 'published-error',
              sessionId: error.publishedSessionId,
              message,
              error,
              joinedByInput: activationRecord.joinedByInput,
            }
          }
          if ((error instanceof LifecycleError && error.settlement === 'indeterminate')
            || (activationRecord.dispatched && !(error instanceof LifecycleError && (error.settlement === 'rejected' || error.settlement === 'cancelled')))) {
            const message = `First session creation outcome is unconfirmed (${safeErrorMessage(error ?? outcome.message)}) — inspect /sessions or use /new before retrying`
            if (core.owner() === undefined) {
              blockedFirstSessionSettlement = {
                kind: 'unknown',
                message,
                error: error ?? new Error(outcome.message),
              }
            }
            if (localSuperseded) {
              deps.diag.warn('first session activation superseded with indeterminate Host settlement', {
                settlement: error instanceof LifecycleError ? error.settlement : 'indeterminate',
              })
              return { kind: 'superseded', reason: supersededReasonOf() ?? 'connection-changed' }
            }
            deps.surface.reportFirstSessionCreateFailure(message)
            return {
              kind: 'unknown',
              message,
              error: error ?? new Error(outcome.message),
              joinedByInput: activationRecord.joinedByInput,
            }
          }
          if (localSuperseded) {
            deps.diag.warn('first session activation superseded', {
              settlement: error instanceof LifecycleError ? error.settlement : 'pre-dispatch',
              publishedSessionId: error instanceof LifecycleError ? error.publishedSessionId : undefined,
              requestedSessionId: error instanceof LifecycleError ? error.requestedSessionId : undefined,
            })
            return { kind: 'superseded', reason: supersededReasonOf() ?? 'connection-changed' }
          }
          const message = safeErrorMessage(error ?? outcome.message)
          deps.surface.reportFirstSessionCreateFailure(message)
          return {
            kind: 'refused',
            message,
            error: error ?? new Error(outcome.message),
            recoverableWorkspace: error instanceof WorkspaceSelectionError && error.kind === 'refused',
            joinedByInput: activationRecord.joinedByInput,
          }
        }

        intentOwner().consumeAfterCommittedCreate(workspaceIntent)
        deps.surface.notifyResumeFailure()
        // Never fall back to a late scope sample: only the scope minted
        // synchronously at commit C belongs to this operation.
        const committedScope = outcome.committedScope
        if (committedScope === undefined) {
          const message = 'first-session activation committed without an observable scope'
          deps.surface.reportFirstSessionCreateFailure(message)
          return {
            kind: 'refused',
            message,
            error: new Error(message),
            recoverableWorkspace: false,
            joinedByInput: activationRecord.joinedByInput,
          }
        }
        // Single readiness authority (R2-F2): settle the still-current owner's
        // readiness from the ONE commit-C record BEFORE checking post-C
        // supersession. No OR/fallback with `outcome.readiness`: both hydrate
        // and catalog must have landed on the same current transport generation.
        // Settling before returning `superseded` ensures that if a competing
        // navigation later fails and leaves this owner live, it is not
        // misclassified as ready.
        const liveReadiness = currentFirstOwnerReadiness()
        const ownerStillMatches = liveReadiness !== undefined
          && liveReadiness.owner === core.owner()
          && liveReadiness.generation === core.generation()
        let readinessMessage: string | undefined
        if (ownerStillMatches) {
          if (readinessConfirmedCurrent(liveReadiness)) {
            firstOwnerReadiness = undefined
          } else {
            const details = outcome.readiness?.failures.join('; ')
            readinessMessage = details !== undefined && details !== ''
              ? `Session "${committedScope.sessionId}" is active, but not ready (${details}) — use /reload or /new`
              : `Session "${committedScope.sessionId}" is active, but surface readiness could not be confirmed — use /reload or /new`
            liveReadiness.degraded = true
            liveReadiness.message = readinessMessage
          }
        }
        // Post-C supersession (e.g. an explicit /new admitted while
        // hydrate/catalog were settling): never roll back the published owner,
        // but revoke this attempt's authority so old joined inputs cannot write.
        if (activationRecord.supersededReason !== undefined) {
          return { kind: 'superseded', reason: activationRecord.supersededReason }
        }
        if (!ownerStillMatches) {
          return { kind: 'superseded', reason: supersededReasonOf() ?? 'owner-present' }
        }
        if (readinessMessage !== undefined) {
          return {
            kind: 'committed-not-ready',
            scope: committedScope,
            message: readinessMessage,
            joinedByInput: activationRecord.joinedByInput,
          }
        }
        return {
          kind: 'ready',
          scope: committedScope,
          ...(activationRecord.joinedByInput ? { joinedByInput: true } : {}),
        }
      } catch (error) {
        const reason = supersededReasonOf()
        if (reason !== undefined) return { kind: 'superseded', reason }
        const message = safeErrorMessage(error)
        deps.surface.reportFirstSessionCreateFailure(message)
        return {
          kind: 'refused',
          message,
          error,
          recoverableWorkspace: error instanceof WorkspaceSelectionError && error.kind === 'refused',
          joinedByInput: activationRecord.joinedByInput,
        }
      }
    }

    const self: InFlightFirstSession = {
      promise: undefined as unknown as Promise<void>,
      activation: activationRecord,
    }
    const settlementPromise = core.gate.run(() => core.barrier.runTransition(runActivation)).finally(() => {
      deps.lifecycleSignal.removeEventListener('abort', onLifecycleAbort)
      if (creating === self) {
        creating = undefined
        deps.surface.resetOpening()
      }
    })
    ;(activationRecord as { settlement: Promise<FirstSessionActivationSettlement> }).settlement = settlementPromise
    ;(self as { promise: Promise<void> }).promise = settlementPromise.then(() => undefined, () => undefined)
    creating = self
    return {
      promise: settlementPromise,
      trigger,
      targetRevision: currentRevision,
    }
  }

  const ensureSession = async (): Promise<void> => {
    const attempt = activateFirstSession('input')
    const settled = await attempt.promise
    if (settled.kind === 'ready') return
    if (settled.kind === 'superseded') {
      if (settled.reason === 'lifecycle-aborted') return
      throw new WorkspaceSelectionError('superseded', 'workspace selection changed before first session creation')
    }
    if (settled.kind === 'committed-not-ready') {
      throw new Error(settled.message)
    }
    if (settled.kind === 'refused') {
      if (settled.recoverableWorkspace && settled.error instanceof WorkspaceSelectionError && settled.error.code === 'workspace/not-selected') {
        deps.surface.promptWorkspaceSelection?.()
      }
      throw settled.error
    }
    throw settled.error
  }
  /**
   * SB-3 live→none publication for an archived current owner.
   *
   * The gate/barrier admission freezes a concurrent transition and drains the
   * admitted writers. Every proof (exact owner, exact scope, archive fact and
   * the caller's unresolved-content read) happens synchronously immediately
   * before `runOrdinaryCommit`; there is no await between the last proof and
   * the publication. The retirement release runs AFTER the commit and never
   * waits for Host idle: it releases this Client's exact reference only.
   */
  const detachArchivedCurrent = async (
    targetSessionId: string,
  ): Promise<ArchiveDetachOutcome> => {
    if (deps.lifecycleSignal.aborted) return { kind: 'skipped', reason: 'superseded' }
    // Capture the EXACT owner/scope/generation at enqueue time. The archive
    // task for A must never re-target a later B that happens to be current
    // when the gate admits it.
    const capturedOwner = core.owner()
    const capturedSessionId = core.currentSessionId()
    const capturedGeneration = core.generation()
    const capturedScope = deps.captureScope()
    if (capturedOwner === undefined || capturedSessionId !== targetSessionId
      || capturedScope.sessionId !== targetSessionId || !deps.isScopeCurrent(capturedScope)) {
      return { kind: 'skipped', reason: 'not-current' }
    }
    let outcome: ArchiveDetachOutcome = { kind: 'skipped', reason: 'no-owner' }
    let retiredOwner: SessionOwnerRef | undefined
    let retiredSessionId: string | undefined
    /** The synchronous none publication committed: from here the exact owner
     *  release is an OBLIGATION that must survive any throwing renderer seam. */
    let publicationCommitted = false
    let commitError: unknown
    let releaseReport: SessionRetirementReport | undefined
    let releaseError: unknown
    try {
      await core.gate.run(async () => {
      try {
      // The CHEAP exact-capture cut at the gate head: a task that already lost
      // its owner/generation must never freeze the barrier or wait on a newer
      // owner's admitted writers.
      if (core.owner() !== capturedOwner || core.currentSessionId() !== targetSessionId
        || core.generation() !== capturedGeneration
        || !deps.isScopeCurrent(capturedScope)) {
        outcome = { kind: 'skipped', reason: 'superseded' }
        return
      }
      await core.barrier.runTransition(async () => {
      if (deps.surface.isSurfaceDisposed()) {
        outcome = { kind: 'skipped', reason: 'disposed' }
        return
      }
      const owner = core.owner()
      const sessionId = core.currentSessionId()
      if (owner === undefined || sessionId === undefined) {
        outcome = { kind: 'skipped', reason: 'no-owner' }
        return
      }
      if (owner !== capturedOwner || sessionId !== targetSessionId
        || core.generation() !== capturedGeneration) {
        outcome = { kind: 'skipped', reason: 'superseded' }
        return
      }
      const scope = deps.captureScope()
      if (scope.sessionId !== sessionId || !deps.isScopeCurrent(scope)
        || !deps.isScopeCurrent(capturedScope)) {
        outcome = { kind: 'skipped', reason: 'not-current' }
        return
      }
      if (deps.archiveEligibility(sessionId) !== 'archived') {
        outcome = { kind: 'skipped', reason: 'not-archived' }
        return
      }
      // The commit point re-proves every captured fact in the SAME synchronous
      // stack (no await after the barrier admission): a switch, a newer
      // generation or a revoked archive fact refuses before any publication.
      if (core.owner() !== owner
        || core.currentSessionId() !== sessionId
        || deps.captureScope().sessionId !== sessionId
        || !deps.isScopeCurrent(scope)
        || deps.archiveEligibility(sessionId) !== 'archived') {
        outcome = { kind: 'skipped', reason: 'superseded' }
        return
      }
      try {
        runOrdinaryCommit({
          isSurfaceDisposed: deps.surface.isSurfaceDisposed,
          settlePendingQueueRecalls: deps.surface.settlePendingQueueRecalls,
          settleLocalSubmitAck: deps.surface.settleLocalSubmitAck,
          resetSubmitLatency: deps.surface.resetSubmitLatency,
          bumpGeneration: core.bumpGeneration,
          publishOwner: () => {
            core.setCurrentOwner(undefined, undefined)
            // The publication point IS the release obligation: record it
            // before any renderer seam that may throw.
            publicationCommitted = true
            retiredOwner = owner
            retiredSessionId = sessionId
            deps.surface.dropOutgoingActiveDraft()
            deps.surface.bindInputRecallScope(undefined)
            deps.surface.beginInputHistoryScope(undefined)
            deps.surface.retireStaleHistorySeat()
            deps.surface.retireStaleModelPicker()
            return undefined
          },
          setCompletionOwner: deps.surface.setCompletionOwner,
        }, undefined)
      } catch (error) {
        // A PRE-publication seam leaves A exactly as it was. A POST-publication
        // seam does not roll the committed none back: contain it, settle the
        // recalls as committed (the splice is idempotent on the normal path),
        // and keep the release obligation recorded above.
        if (!publicationCommitted) throw error
        commitError = error
        deps.surface.settlePendingQueueRecalls(true)
        deps.diag.error('archive detach commit seam failed after publication', {
          session: sessionId,
          error: safeErrorMessage(error),
        })
      }
      if (!publicationCommitted) return
      // The publication is synchronous and committed; withdrawing the
      // presentation and committing the empty sessionless projection stay in
      // the same state-only section. Each failure is contained: the none
      // publication already stands and the exact release below still runs.
      try {
        deps.surface.withdrawReplacedPresentation()
      } catch (error) {
        commitError ??= error
        deps.diag.error('archive detach presentation withdrawal failed after publication', {
          session: sessionId,
          error: safeErrorMessage(error),
        })
      }
      try {
        deps.surface.commitSessionlessPresentation?.()
      } catch (error) {
        commitError ??= error
        deps.diag.error('archive detach sessionless presentation failed after publication', {
          session: sessionId,
          error: safeErrorMessage(error),
        })
      }
      outcome = { kind: 'detached', sessionId }
      })
      } finally {
        // The transaction-finally owns the ordinary recall settlement and the
        // exact A release, INSIDE the same gate workflow: a queued transition
        // never starts between the none commit and its reference release.
        if (!publicationCommitted) deps.surface.settlePendingQueueRecalls(false)
        if (publicationCommitted && retiredOwner !== undefined && retiredSessionId !== undefined) {
          try {
            releaseReport = await deps.retirement.retire(retiredOwner, 'transition')
          } catch (error) {
            releaseError = error
          }
        }
      }
      })
    } catch (error) {
      // A pre-publication/superseded exit (or a throwing gate/barrier seam):
      // keep the original failure. The finally above already settled recalls
      // aborted and released nothing.
      commitError = error
    }
    if (!publicationCommitted) {
      if (commitError !== undefined) throw commitError
      return outcome
    }
    // The exact owner release was joined in the gate finally above. Report a
    // commit failure and the release outcome together; never roll none back.
    if (commitError !== undefined) {
      for (const failure of releaseReport?.failures ?? []) {
        deps.diag.error('archived Session reference release failed (none committed)', {
          session: retiredSessionId,
          phase: failure.phase,
          error: failure.error,
        })
      }
      if (releaseError !== undefined) {
        deps.diag.error('archived Session reference release threw (none committed)', {
          session: retiredSessionId,
          error: safeErrorMessage(releaseError),
        })
      }
      throw commitError
    }
    if (releaseError !== undefined) throw releaseError
    if (retiredSessionId === undefined) throw new Error('archive detach committed none without a captured owner')
    if (releaseReport === undefined || releaseReport.failures.length === 0) return outcome
    return { kind: 'released-with-failures', sessionId: retiredSessionId, failures: releaseReport.failures }
  }

  return {
    withWriter,
    withControl,
    interrupt,
    detachArchivedCurrent,
    withNavigation,
    transitionTo,
    switchSession,
    switchSessionOutcome,
    adoptFork,
    forkSession,
    forkSelectedSession,
    isNavigationCurrent,
    trackFork,
    hasPendingForks,
    trackSettlementWork,
    commitFirstSession,
    ensureSession,
    activateFirstSession,
    capturePendingFirstActivation,
    isFirstActivationPending,
    supersedeFirstActivation,
    markLiveHydrateReady,
    markLiveCatalogReady,
    isFirstOwnerDegraded,
    preflightWorkspace,
    awaitWorkspacePreflight,
    isAutoWorkspaceCurrent: autoWorkspaceEvidenceCurrent,
    publishResumedOwner,
    releaseUnpublishedOwner,
    retireOwnedSession,
  }
}
