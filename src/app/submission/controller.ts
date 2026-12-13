/**
 * SubmissionController (A5b-4, plan §A5b-4): the ONE owner of the user-input
 * workflow — the submit FIFO turn, the local submit acknowledgement + latency
 * timeline, the client-local submission echoes, the submission draft restore,
 * the session/command dispatch and the Alt+Up queue pull-back.
 *
 * Writer authority is UNCHANGED: the semantic write still enters through
 * `SubmissionRuntime` + `SessionRuntime.withWriter` + the Backend ports. This
 * file owns no barrier, transition gate or retry authority — it supplies the
 * semantic hooks the submission runtime drives.
 *
 * The command authority comes from the A5b-3 command owner (`deps.command`);
 * the raw Host command registry is a narrow injected plane. The module is
 * deliberately neutral: the exact Agent type is a generic parameter and every
 * Host/Cordis read arrives as a narrow capability.
 * @module @xmoon76/dsh-pi-tui/app/submission/controller
 */

import { randomUUID } from 'node:crypto'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { expandAttachmentPlaceholders } from '../../client/media/attachment/placeholder.ts'
import type { DraftFileStore } from '../../client/media/attachment/file-draft.ts'
import { formatBytes } from '../../domain/media/format.ts'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import { runOwned } from '../../runtime/process/tasks.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import { ImageInputError } from '../../domain/media/errors.ts'
import type { ImageAttachmentRefLike } from '../../domain/media/types.ts'
import type {
  FirstSessionActivationAttempt,
  FirstSessionActivationSettlement,
  FirstSessionActivationTrigger,
} from '../session/runtime.ts'
import { WorkspaceSelectionError } from '../../runtime/session-lifecycle-port.ts'
import { recoverableWorkspaceSelection } from '../session/workspace-selection-recovery.ts'
import { runReservedSubmit } from './submit-flow.ts'

import type { DraftImageStore } from '../../client/media/image/draft-store.ts'
import { consumeDraftAttachments, draftHasAttachments, draftHasImages, pinDraftAttachments } from '../../client/media/draft-attachments.ts'
import { prepareUserMessage, type DirectPrepareInputDeps } from './direct-message-preparation.ts'
import {
  serializeCommandAttachments,
  snapshotCommandAttachments,
  type PreparedCommandAttachments,
} from './command-attachments.ts'
import { clientTimeZone } from '../../client/time-zone.ts'
import { classifyCommandLine, IMMEDIATE_SESSIONLESS_COMMANDS, isBareCommandLine, isLocalCommandLine, isPlainExitPrompt, localCommandMayWrite, LOCAL_COMMANDS, SESSIONLESS_COMMANDS, SESSION_NAVIGATION_COMMANDS, shouldConsumeAdvertisedMiss, type CommandLineClassification } from '../../domain/command/policy.ts'
import { resolveSubmitDelivery } from './command-policy.ts'
import { isIndeterminateSkillWrite, type HostCommandClaim, type SubmitDelivery } from '../../commands.ts'
import { TUI_PRESET_COMMAND_DEFINITION_ID } from '../command/preset-presentation.ts'
import type { ClientCommandRegistry } from '../command/client-command-registry.ts'
import { TRANSCRIPT_SAVE_UNAVAILABLE_TEXT, TSP_B2A_RESULT_NOTICE_COMMANDS, tspBuiltinAvailability } from '../command/tsp-capability.ts'
import type { TuiLocalCommandHandler } from '../../extension/public-types.ts'
import { PendingSubmissions, type DirectPendingSubmissionEvent, type PendingSubmissionPlacement } from './pending-submission.ts'
import type { HostCommandExecution, HostCommandOutcome, HostCommandPort } from '../../runtime/host-command-port.ts'
import type { HostFilePort } from '../../runtime/host-file-port.ts'
import type { PendingInputReader } from '../../runtime/pending-input-reader-port.ts'
import type { SessionWriter } from '../../runtime/session-writer-port.ts'
import { shellCommandOf } from './shell-context.ts'
import type { UserShellPresentationPlacement } from './user-shell.ts'
import type { TuiSettingsDoc } from '../../runtime/config-port.ts'
import { freshSubmitAckState, acceptSubmitAck, settleSubmitAck, type SubmitAckState, type SubmitPendingDetail } from './ack.ts'
import { SubmitLatencyTracker, type SubmitLatencyPhase } from './latency.ts'
import { DirectSubmissionPresentation, type SubmissionPresentationSource } from './presentation.ts'
import { mergeDraft, refuseByTransitionFence } from './steer.ts'
import type { ComposerSubmitRequest } from '../../tui-app.ts'
import type { SubmissionComposerPort } from './composer-port.ts'
import { PASTE_PENDING_NOTICE } from '../surface/pasted-image-intake.ts'
import { SessionScopeSupersededError, type LiveSessionScope } from '../session/scope.ts'
import type { SessionSubject } from '../session/subject.ts'
import { deliverBusy, executeHostCommandSubmission, pullBackQueue, steer, type PendingQueueRecall, type PromptAttemptHooks, type PromptSubmission, type PromptViewAck, type SteerSubmissionAgent, type SteerSubmissionDeps } from '../submission/runtime.ts'

/** The minimal exact-Agent surface the submission path reads. */
export interface SubmissionAgentLike {
  readonly status: string
  readonly session: { readonly id: string }
  readonly options: { readonly provider?: string; readonly model?: string }
}

/** One local command invocation as the bridge handlers receive it. */
export type LocalCommandInvocation = Parameters<TuiLocalCommandHandler>[0]
/** One normalized local command handler (bridge or command-service). */
export type LocalCommandHandler = (invocation: LocalCommandInvocation) => ReturnType<TuiLocalCommandHandler>

/** The raw Host command-registry plane (the composition root maps the
 *  official service; this owner never imports it). Direct-only after PR4
 *  §1.3: a TUI-owned command line NEVER routes through the Host executor on
 *  the Remote branch — the Client registry owns that execution — so the
 *  plane is supplied ONLY where a real Direct Agent exists. */
export interface SubmissionCommandPlane<ExactAgent> {
  /** Whether the composition provides a command service at all. */
  available(): boolean
  /** Execute one TUI-owned command line in-process (Direct compatibility:
   *  the exact Direct Agent the line was captured against). */
  execute(agent: ExactAgent, line: string, attachments: readonly unknown[], signal: AbortSignal): Promise<HostCommandExecution | undefined>
  /** The command-service fallback handler for one local command name. */
  findHandler(name: string): LocalCommandHandler | undefined
}

/** The A5b-3 command authority seams the submission path consumes. */
export interface SubmissionCommandAuthority {
  wasAdvertisedClaim(name: string): boolean
  /** The ADVERTISED union claim view (completion/advertised-miss semantics).
   *  NOT a routing authority — routing uses {@link hostOriginClaimOf}. */
  hostClaimOf(parsed: { name: string; rawInput?: string }): HostCommandClaim | undefined
  /** PR5 v2 §1C-4: the GENUINE Host-origin line authority (this TUI's own
   *  Direct compatibility mirrors excluded; Client synthesis never
   *  overwrites it). Every routing decision consumes THIS. */
  hostOriginClaimOf(parsed: { name: string; rawInput?: string }): HostCommandClaim | undefined
  /** §D3 precedence: whether a GENUINE HOST-ORIGIN command resolves the
   *  name (the claim-set union also carries this surface's own Client
   *  registrations, so it cannot discriminate Host authority). */
  hostCatalogResolves(name: string): boolean
  /** §1C-6: the LIVE Client registry's exact-line claim — the ONLY TUI
   *  ownership source the classification may read (bare token, or an argued
   *  line when the definition declares an `input` descriptor). */
  clientClaimsLine(parsed: { name: string; rawInput?: string } | undefined): boolean
  isSkillWrapperName(name: string): boolean
  isSkillInvocation(parsed: { name: string } | undefined, text: string): boolean
  withCommandDelivery<T>(delivery: SubmitDelivery, run: () => T): T
  takeCommandDraftDisposition(commandId?: string): 'restored' | 'suppressed' | undefined
  /** The Client-owned command registry (PR4 §1.3): the TUI_BUILTIN route's
   *  execution owner on the Remote branch (Direct keeps the in-process
   *  command service for its unchanged dispatch surface). */
  clientCommands: ClientCommandRegistry
}

/** The narrow client command-bridge read surface. */
export interface SubmissionExtensionsDeps {
  findContribution(name: string): { readonly sessionless: boolean } | undefined
  handlerFor(name: string): TuiLocalCommandHandler | undefined
  commandIdFor(name: string): string | undefined
  recordHealthRef(slot: string, id: string): unknown
  recordError(ref: unknown, error: unknown): void
  clearError(ref: unknown): void
}

/** The narrow capabilities the submission controller consumes. */
export interface SubmissionControllerDeps<ExactAgent extends SubmissionAgentLike> {
  /**
   * The composer surface (editor draft/restore/insert, notices, the
   * submit-ack row and the settled-card clear). PR3-B §3.1: this is the
   * narrow `SubmissionComposerPort` — the PiTui branch injects the live
   * `TuiApp` (structurally compatible); a TSP renderer injects its own
   * composer. The submission owner never reads panel/chrome members.
   */
  readonly app: () => SubmissionComposerPort
  readonly diag: Diag
  /** The runner lifetime signal (a disposed gesture never restores/notifies). */
  readonly signal: AbortSignal
  readonly isCleanedUp: () => boolean
  /** The cordis logger sink (the composition root owns the try/catch). */
  readonly logError: (message: string) => void
  /** The exact live Agent of the current owner, or undefined. */
  readonly liveAgent: () => ExactAgent | undefined
  /** The ownership core (generation + subject fence + transition read). */
  readonly ownership: {
    generation(): number
    captureSubject(): SessionSubject | undefined
    /** A transition is queued or already holds the barrier (pull-back gate). */
    transitionPending(): boolean
    /** Resolve when no session transition is executing or queued. */
    awaitTransitionSettled(): Promise<void>
    /** Register an accepted navigation intent that is still in its pre-gate
     *  preflight (see `SessionTransitionGate.beginIntent`). The returned
     *  release is idempotent and runs at the command's terminal settlement. */
    beginNavigationIntent(): () => void
    /** Whether the ending intent is the ONLY pending pre-gate owner: one live
     *  intent, no executing/queued transition TASK and no barrier transition.
     *  Only then may its terminal settlement abort the shared recall list —
     *  otherwise a gated transition (or another intent) still owns it and its
     *  own settlement decides. */
    soleNavigationIntentPending(): boolean
  }
  /** The session-scope authority (live-scope capture + currentness fence). */
  readonly scope: {
    captureLive(): LiveSessionScope | undefined
    isCurrent(scope: LiveSessionScope): boolean
    requireLive(): LiveSessionScope
  }
  /** The bound session runtime seams the submission path drives. */
  readonly session: {
    ensureSession(): Promise<void>
    activateFirstSession?(trigger: FirstSessionActivationTrigger): FirstSessionActivationAttempt
    capturePendingFirstActivation?(options?: { readonly joinedByInput?: boolean }): FirstSessionActivationAttempt | undefined
    isFirstActivationPending?(): boolean
    isFirstOwnerDegraded?(): boolean
    beginCommandSettlement(): void
    abortCommandSettlement(): void
    settleCommandSettlement(): void
    trackSettlementWork(work: Promise<unknown>): void
  }
  /** The bound submission runtime (the SOLE writer/admission owner). */
  readonly submissionRuntime: {
    withWriter<T>(scope: LiveSessionScope, task: () => Promise<T> | T): Promise<T>
    submitPrompt(
      submission: PromptSubmission,
      options?: { readonly releaseReservation?: () => void },
    ): Promise<void>
    deferQueueRecall(recall: PendingQueueRecall): void
    /** Settle every parked queue recall (commit keeps the removal, abort
     *  restores the draft). */
    settleQueueRecalls(committed: boolean): void
    /** M4 PR4: the runtime's OWN accepted-write lifetime read (a write that
     *  bypasses this controller's FIFO still counts). */
    hasUnsettledClientWrite(): boolean
  }
  /** The A5b-3 command authority owner. */
  readonly command: SubmissionCommandAuthority
  /** The raw command-registry plane. */
  readonly commandPlane: SubmissionCommandPlane<ExactAgent>
  /** The selected backend kind (PR4 §1.3): 'direct' keeps the in-process
   *  command-service dispatch surface for TUI-owned lines; any other value
   *  routes them through the Client registry. */
  readonly backendKind: 'direct' | 'remote'
  /** The semantic backend port slices the submission path reads. */
  readonly backend: {
    readonly hostFile: HostFilePort
    readonly pendingInputReader: PendingInputReader
    readonly sessionWriter: SessionWriter
    readonly hostCommand: HostCommandPort
  }
  /**
   * The INJECTED submission-presentation source (M3-4 PR2): the official
   * `SessionSnapshot.pendingSubmissions` read on the Remote branch. Absent
   * on Direct — the controller then wires its own ledger (the unchanged
   * Direct optimistic identity).
   */
  readonly submissionPresentation?: SubmissionPresentationSource
  /** The per-TUI draft stores. */
  readonly drafts: {
    readonly images: DraftImageStore
    readonly files: DraftFileStore
  }
  /**
   * The ONE pasted-image delivery admission (read-only): true while `text`
   * still carries a terminal pasted image path whose attachment read is in
   * flight. The editor-side pre-clear gates refuse the normal gestures; this
   * is the final fail-closed check for a caller that bypassed them, BEFORE
   * any history/session/queue/writer work. Absent = no such entry.
   */
  readonly pendingPastedPath?: (text: string) => boolean
  /** The status owner seam (the history cwd read). */
  readonly status: { sessionCwd(): string }
  /** The mounted-surface pending-input refresh. */
  readonly surface: {
    refreshPendingInput(): void
    /** Open the same Browser only after the submission flow has restored a rejected first-session draft. */
    openWorkspaceChooserAfterRestore?(): void
    /** Open the Choose workspace Browser once after a `workspace/not-selected` draft restore. */
    promptWorkspaceSelection?(): void
  }
  /** The Direct-only file writer; absent on the Split Client (Feature History
   *  PR2-B), whose history lives in the Host accepted-history index. */
  readonly history?: {
    persist(record: { readonly text: string; readonly sessionId: string | undefined; readonly hasAttachments: boolean; readonly timestamp: number }): void
    persistAfterSession?(resolveSession: () => Promise<string | undefined>, persist?: (sessionId: string | undefined) => void): Promise<void>
  }
  /** The subagent viewer guard. */
  readonly viewer: { isViewing(): boolean }
  /** The client command-bridge read surface. */
  readonly extensions: SubmissionExtensionsDeps
  /** The client artifact-save owner. */
  readonly artifacts: { start(name: 'export' | 'transcript', agent: ExactAgent): void }
  /** The user-shell owner (the run/inspect seam). `endWrite` releases the
   *  gesture's accepted business-write lifetime at the shell owner's terminal
   *  settlement (M4 PR4). */
  readonly shell: {
    isAvailable(): boolean
    capturePlacement(): UserShellPresentationPlacement
    run(text: string, ackToken: number | undefined, endWrite: () => void, placement: UserShellPresentationPlacement): void
    interrupt(): void
    cancelRun(): boolean
  }
  /**
   * PR3-B B2 (§4 B2-5): whether this renderer presents the PiTui local-shell
   * progress CARDS. PiTui = true; the TSP renderer = false, which refuses
   * `!`/`!!` at the ORIGINAL shell-branch admission — BEFORE any
   * persistHistory / ensureSession / acceptLocalSubmitAck / shell.run, so a
   * refused shell line creates no Host process, no history row and no
   * Session. The refusal keeps the draft, exactly like the attachment
   * refusal beside it.
   */
  readonly supportsLocalShellCards: boolean
  /**
   * PR3-B B2-3: whether this renderer can present the PiTui UI that most
   * TUI-owned builtins are made of (panels/pickers). PiTui = true; the TSP
   * renderer = false, which refuses every TUI-origin builtin EXCEPT the
   * `/exit`//`quit` pair at the post-classification admission — a single
   * shared refusal, never a per-builtin ad-hoc message and never a naive
   * `/name` pre-parse ahead of the genuine Host claims.
   */
  readonly supportsTuiBuiltinUi: boolean
  /** The installed native Model presenter, including its terminal capability. */
  readonly supportsModelPickerUi?: () => boolean
  /** The installed native Preset presenter, including its terminal capability. */
  readonly supportsPresetPickerUi?: () => boolean
  /** PO-5E: the installed native ACP listener presenter (Split Client only). */
  readonly supportsAcpPickerUi?: () => boolean
  /** The installed native Session Browser presenter, including its capabilities. */
  readonly supportsSessionBrowserUi?: () => boolean
  /**
   * B3-A3: the mounted renderer's ONE Task Center capability
   * (`SurfaceDisplaySeam.supportsTaskCenter`). It admits the `/tasks` +
   * `/subagents` family ONLY; the winner still comes from the existing
   * classifier and the handler stays the unchanged registered one.
   */
  readonly supportsTaskCenterUi?: () => boolean
  /**
   * PR3-B §7.3 (F2): whether this renderer RETAINS a stale submission's
   * draft restore across a session switch. PiTui = true (steer.vitest.ts's
   * restore family is its contract); the TSP renderer = false (its
   * committed switch drops the outgoing active draft, so a late stale
   * restore is suppressed instead of reseeding the new session's composer).
   */
  readonly retainsStaleDraftRestore: boolean
  /** The live model-selection read (the outgoing message's provider/model). */
  readonly model: {
    readonly selected: { readonly current: { readonly provider: string; readonly model: string } | undefined }
  }
  /** The Direct submission services (read at construction, like the old site). */
  readonly image: {
    attachments(): DirectPrepareInputDeps['attachments']
    llm(): DirectPrepareInputDeps['llm']
  }
  /** The Direct TUI-settings facade (read live). */
  readonly tuiSettings: { get(): TuiSettingsDoc } | undefined
  /** The exact owner-subject currentness fence. */
  readonly captureMatches: (subject: SessionSubject | undefined) => boolean
  /**
   * PR3-B §7.3 (B2 F2): whether the OWNER a captured subject pinned has been
   * REPLACED by a different one (the ownership core's opaque-ref comparison —
   * never a session-id comparison). The stale-restore policy consults it:
   * only a genuinely replaced owner suppresses the restore on a
   * switch-dropping renderer; a same-owner generation invalidation still
   * restores.
   */
  readonly ownerWasReplaced: (subject: SessionSubject | undefined) => boolean
  /** The transport-forked prepare seam (M3-4 PR3 §10/§12): absent keeps the
   * Direct prepareUserMessage pipeline; a Remote selection injects the SAME
   * PreparedPrompt path the plain-prompt flow uses, so steer and prompt share
   * one preparation authority per transport (never a Direct UserMessage into
   * the Remote serializer). */
  readonly prepareTransport?: (text: string, requestId: string) => Promise<unknown>
  /** The owner-resolved per-Agent prompt admission window. */
  readonly direct: {
    withPromptAdmission<T>(agent: ExactAgent, hasImages: boolean, task: () => Promise<T>): Promise<T>
  }
  /** M6 PR-C C3: the Split-Client presence prerequisite (absent on Direct) —
   *  awaited before the steer/queue admission so this Client never starts its
   *  own new Turn on an unACKed session view. */
  readonly ackPromptView?: () => Promise<PromptViewAck>
  /** The ONE exit orchestration. */
  readonly requestExit: () => void
  /** Whether the captured agent has an active plan (the bare /plan toggle). */
  readonly isPlanActive: (agent: ExactAgent) => boolean
}

/** The submission controller as the rest of the application consumes it. */
export interface SubmissionController {
  /** Submit one user input end to end. */
  submit(text: string, request?: ComposerSubmitRequest, scopeToken?: number): void
  /**
   * PR2: the renderers' synchronous submit admission (see the implementation
   * doc). `'held'` has ALREADY started the dispatch — the caller must not
   * run its legacy submit path; `'legacy'` keeps the caller's own pre-clear
   * contract; `'refused'` is a silent no-op.
   */
  beginComposerSubmission(
    text: string,
    request?: ComposerSubmitRequest | 'steer',
    scopeToken?: number,
  ): 'held' | 'legacy' | 'refused'
  /** PR2: whether the live composer is held by a sending attempt (the
   *  renderers' input-lock read). */
  composerHoldActive(): boolean
  /** PR2/F3: whether the live hold belongs to `requestId` (an ownership
   *  proof, never a global "a hold exists" fact). */
  ownsComposerHold(requestId: string): boolean
  /** PR2/F3: the owner-aware draft restore — the live hold's own draft is
   *  left intact (or replaced only by the acceptance boundary) and another
   *  attempt's restore is replayed when that hold settles. */
  restoreSubmissionDraft(text: string, ownerRequestId?: string, originSubject?: unknown): void
  /** PR2/R5-1: replay a draft-restore obligation that could not be written
   *  while the renderer was stopped (called by the renderer once it presents
   *  again; a no-op when nothing is queued or a hold is live). */
  replayDeferredDraftRestores(): void
  /** PR2/RFL015: the owner-aware STALE restore (the shared two-fact stale
   *  policy + the same exact-owner fence; never rewrites a foreign hold). */
  restoreStaleDraftIntoEditor(
    text: string,
    capturedSubject?: unknown,
    ownerRequestId?: string,
  ): 'merged-verbatim' | 'merged' | 'dropped'
  /** Steer one draft into the running turn.
   *  `consumeDraft: true` makes THIS owner clear the editor after snapshotting
   *  the persist facts; the caller leaves it unset when it already consumed the
   *  draft (TuiApp's own Ctrl+S clears and notifies before calling `onSteer`,
   *  so a second clear here would notify/revision twice). */
  steer(text: string, options?: { readonly consumeDraft?: boolean }): void
  /** Alt+Up: pull every queued occurrence back into the editor draft. */
  dequeue(): void
  /** Abort the local shell and interrupt the live Agent (Esc / cancel). */
  abortLocalShell(): void
  /** Cancel only the active user Shell run; false preserves idle Esc semantics. */
  cancelLocalShellIfRunning(): boolean
  /**
   * The owner's writer SECTION for an external owner that already knows its
   * exact owner (the local shell / the subagent-delivery adapter): capture the
   * live scope at the SAME synchronous admission point and enter through the
   * submission runtime's writer, so the operation barrier keeps exactly ONE
   * admission owner. A stale capture refuses with `SessionScopeSupersededError`.
   */
  /** Exact SessionScope-bound writer admission used by Host `!` result submission. */
  withShellWriterSection<T>(scope: LiveSessionScope, task: () => Promise<T>): Promise<T>
  withWriterSection<T>(task: () => Promise<T>): Promise<T>
  /** Settle the local submit-ack row (token-scoped when given). */
  settleLocalSubmitAck(reason: string, options?: { token?: number; terminal?: boolean }): void
  /** Reset the submission latency timeline (a dead submission's baseline). */
  resetSubmitLatency(): void
  /** Drop every client-local submission echo (a session swap). */
  clearPending(): void
  /** Record one latency phase for the diagnostic channel. */
  markLatency(sessionId: string | undefined, phase: SubmitLatencyPhase): void
  /** Correlate one authoritative durable occurrence by request id. */
  observeDurable(rpcId: string): void
  /** The client-local presentation echoes for one session. */
  snapshotEchoes(sessionId: string | undefined): readonly import('./presentation.ts').SubmissionPresentationItem[] | undefined
  /** The image submission deps the command runner consumes. */
  prepareDeps(): DirectPrepareInputDeps
  /** Publish one local submission echo. The composition root resolves the
   *  exact Agent and reports the facts; the OWNER derives the placement. */
  beginLocalSubmission(input: {
    readonly requestId: string
    readonly text: string
    readonly mode: 'queue' | 'steer'
    readonly running: boolean
    readonly sessionId: string | undefined
    readonly generation: number
    readonly ackToken: number
  }): void
  /** Remove one local submission echo on a known terminal exit. */
  settleLocalSubmission(requestId: string | undefined): void
  /**
   * Fold ONE Direct Host event into the client-local pending-echo lifecycle
   * (PR1): the official Client receipt/index/seq terminal reconciliation,
   * mapped onto this ledger. Only the CURRENT live owner session/generation is
   * observed, and the method never touches the Remote submission source (the
   * official Client snapshot stays its single echo owner). Returns whether the
   * visible echo set changed, so the ONE surface router can refresh the shared
   * pending presentation. This is an internal seam between the composition
   * root and the submission owner — never a public port.
   */
  observeDirectHostEvent(event: DirectPendingSubmissionEvent, sessionId: string): boolean
  /** Start the latency dispatch mark for one session. */
  markDispatch(sessionId: string | undefined): void
  /** Prepare the outgoing message (image/file admission + canonicalization). */
  prepareMessage(text: string, requestId: string): Promise<unknown>
  /**
   * M4 PR4: whether an accepted business write of this Client is still
   * unsettled — a submitted prompt/Host command, a steer, a local shell run
   * (its context-mode output write included) or a queue mutation. A read of
   * the LIVE owner lifecycles, never a cached boolean and never the display
   * acknowledgement row. `/reload-client` itself is a local control command and
   * is deliberately NOT counted.
   */
  hasUnsettledClientWrite(): boolean
  /**
   * M4 PR4: begin ONE accepted Client-local semantic-work lifetime for an
   * owner OUTSIDE the submission FIFO — the command coordinator's detached
   * skill delivery and the rewind picker selection. Registration is
   * synchronous at the acceptance point; the returned release is idempotent
   * and MUST run at the operation's REAL settlement (success, refusal,
   * failure or cancellation), never at an intermediate read or handler
   * return. This is the SAME counter `hasUnsettledClientWrite()` reads:
   * no second tracker, busy flag or reload state machine is created.
   */
  beginClientWrite(): () => void
}

/** Create the submission/input controller (plan §A5b-4). */
export function createSubmissionController<ExactAgent extends SubmissionAgentLike>(
  deps: SubmissionControllerDeps<ExactAgent>,
): SubmissionController {
  /**
   * The busy/steer and shell-submit writer admission (A3-4, A5b-6): external
   * owners receive a writer SECTION, not the raw barrier. It captures the live
   * scope at the SAME synchronous admission point and enters through
   * `SubmissionRuntime.withWriter`, so the operation barrier has exactly ONE
   * admission owner and a stale capture refuses with
   * `SessionScopeSupersededError`.
   */
  const withShellWriterSection = <T>(scope: LiveSessionScope, task: () => Promise<T>): Promise<T> =>
    deps.submissionRuntime.withWriter(scope, task)
  const withWriterSection = <T>(task: () => Promise<T>): Promise<T> => {
    const scope = deps.scope.captureLive()
    if (scope === undefined) return Promise.reject(new SessionScopeSupersededError())
    return deps.submissionRuntime.withWriter(scope, task)
  }

  /** The display text of one client-local submission echo: the draft text
   * with its attachment placeholders expanded to compact markers, so an
   * attachment-only submission is never an empty pending row. The SAME
   * expansion decides the foldability fact: a submission carrying any
   * attachment marker is not text-only and must render in full. */
  
  const localEcho = (text: string): { text: string; foldableText: boolean } => {
    const parts: string[] = []
    let foldableText = true
    for (const segment of expandAttachmentPlaceholders(text, deps.drafts.images, deps.drafts.files)) {
      if (segment.type === 'text') parts.push(segment.text)
      else if (segment.type === 'image') {
        foldableText = false
        parts.push(`🖼️ ${segment.image.name ?? 'image'}`)
      } else {
        foldableText = false
        parts.push(`📄 ${segment.file.name} · ${formatBytes(segment.file.byteLength)}`)
      }
    }
    return { text: parts.join(' '), foldableText }
  }

  /**
   * The COMPOSER-side attachment policy for one parsed line (DSH web
   * parity): returns the refusal text, or undefined when the line may carry
   * the staged attachments.
   * - a TUI/core local command and a client contribution are UI controls —
   *   refused;
   * - an explicit `/skill <name> ...` invocation and a LIVE skill wrapper
   *   are agent-facing — loadSkill delivers them and their attachments to
   *   the model (never classified as a command);
   * - a line the HOST catalog CLAIMS accepts attachments ONLY when the
   *   claiming descriptor declares `input.attachments` (upstream refuses
   *   otherwise before dispatch). The claim is LINE-level: an argued line
   *   of an execute-kind command is no invocation at all (it falls back to
   *   the ordinary submission) and keeps its attachments;
   * - a declared command carries images as encoded data and files as
   *   official staged receipts (`HostCommandPort.stageFileReceipt`), issued
   *   inside the writer-admitted section against the ACTUAL Session.
   * The host executor re-enforces the declaration at admission.
   */
  const attachmentRefusal = (
    parsed: { name: string; rawInput?: string },
    // The attachment fact of THE SUBMITTED LINE: at submit time the live
    // draft stores are the authority; the deferred FINAL re-check uses the
    // gesture's frozen snapshot instead (a concurrent success may already
    // have consumed a shared live draft).
    hasAttachments: boolean,
    // The caller's classification of THIS LINE (PR5 v2 §1C-7): a Client
    // command (TUI or extension) refuses staged attachments; a genuine
    // Host command follows the HOST descriptor's own `attachments`
    // declaration carried by the classification; skills and ordinary
    // submissions are multimodal. Never re-derived from the advertised
    // union here (review R6-3: the union lets a same-name Client
    // descriptor overwrite the winning Host declaration).
    classification: CommandLineClassification,
  ): string | undefined => {
    if (!hasAttachments) return undefined
    // §1C-4/§3 (review R7-2): the classification is the ONLY input. A parallel
    // `isSkillInvocation` predicate must not outrank the Host precedence — an
    // argued `/skill <name>` whose name a GENUINE Host command owns (or a live
    // wrapper whose name a later scoped Host command owns) is a `host-command`
    // and follows the HOST descriptor's declaration. A real skill invocation
    // classifies as `skill-invocation` and falls through to the multimodal
    // return at the end, exactly as before.
    if (classification.kind === 'client-command') {
      return 'Attachments cannot be included in a user-shell command.'
    }
    if (classification.kind === 'host-command' && classification.attachments !== true) {
      return `/${parsed.name} does not accept attachments; remove them first`
    }
    return undefined
  }

  /** The official `beginSubmission` placement for one local echo. */
  const submissionPlacement = (mode: 'queue' | 'steer', running: boolean): PendingSubmissionPlacement =>
    running ? (mode === 'steer' ? 'steering' : 'queued') : 'transcript'

  /** Error sink for a failed session creation: restore the draft and
   * surface the reason instead of silently dropping the submission. The
   * classification diagnostics are owned by runOwned (label + session +
   * error); this sink only restores the editor and notifies the user.
   * (Cancellation never reaches here: runOwned routes it to onCancel.) */
  
  const failSubmission = (draft: string) => (error: unknown): void => {
    if (deps.signal.aborted) return
    // Correctness side effect FIRST: restore the draft (a legacy cleared
    // editor must get it back; a held PR2 composer keeps its document) — the
    // error text is best-effort afterwards, so a hostile value can never
    // prevent the user's input from coming back. (The classification
    // diagnostics are owned by runOwned.)
    // PR2/F3: the owner-aware restore keeps a held attempt's live document
    // intact and defers a restore that belongs to another attempt.
    restoreSubmissionDraft(draft)
    const message = safeErrorMessage(error)
    // Image intake/admission/capability failures are THEIR OWN actionable
    // errors ("Current model ... does not support image input") — wrapping
    // them in "could not start a session" misleads when a session already
    // exists (review finding).
    if (error instanceof ImageInputError) {
      deps.app().notify(message, 'error')
      return
    }
    try {
      deps.logError(`tui-runner: session creation failed: ${message}`)
    } catch {
      // The cordis logger must not block the notice.
    }
    deps.app().notify(`could not start a session: ${message}`, 'error')
  }

  /**
   * PR2/F3: restores that arrived while a DIFFERENT submission attempt held
   * the composer. They are replayed once that hold settles — the restoring
   * attempt's text is never dropped and the live hold's frozen snapshot is
   * never rewritten.
   */
  const deferredDraftRestores: Array<{
    readonly text: string
    /** R6-1: the ORIGINATING operation's captured subject (never the
     *  receiver's current owner). Replay must not re-decide retention with a
     *  stricter identity check: the originating policy already took that
     *  verdict at enqueue/retirement (a stale restore a dropping renderer
     *  refuses never reaches the queue). */
    readonly subject: SessionSubject | undefined
  }> = []
  /** R6-1B: the one policy read shared by the enqueue, the retirement filter
   *  and the replay: a replaced owner's draft is dropped ONLY on a renderer
   *  that drops stale drafts at the switch. */
  const deferredRestoreRetained = (subject: SessionSubject | undefined): boolean =>
    subject === undefined || deps.retainsStaleDraftRestore || !deps.ownerWasReplaced(subject)
  const flushDeferredDraftRestores = (): void => {
    if (deferredDraftRestores.length === 0 || composerHoldActive()) return
    // R5-1: the splice happens only for entries the renderer can actually
    // accept. A stopped surface refuses every write (the settlement was
    // LOGICAL-only there), so the obligation stays queued and is replayed
    // when the surface presents again — never silently consumed.
    if (deps.app().draftWriteAccepted?.() === false) return
    const pending = deferredDraftRestores.splice(0)
    for (const entry of pending) {
      deps.app().setEditorText?.(mergeDraft(deps.app().getDraft(), entry.text))
    }
  }
  /** Restore one submission's draft. `ownerRequestId` names the attempt that
   *  owns the restore: only THAT attempt may settle the live hold's record;
   *  any other attempt's restore is deferred to the hold's settlement. */
  const restoreSubmissionDraft = (
    draft: string,
    ownerRequestId?: string,
    originSubject?: SessionSubject,
  ): void => {
    if (deps.signal.aborted) return
    if (composerHold !== undefined && composerHold.phase === 'sending') {
      const own = ownerRequestId !== undefined && composerHold.submissionRequestId === ownerRequestId
      if (own) {
        // The attempt's own frozen document is the live authority. The same
        // text needs no restore; a DIFFERENT text belongs to the acceptance
        // boundary and is replayed after this hold settles.
        if (composerHold.text !== draft) {
          deferredDraftRestores.push({
            text: draft,
            subject: originSubject ?? composerHold.subject,
          })
        }
        return
      }
      if (composerHold.submissionRequestId === undefined
        && composerHold.text === draft
        && (composerHold.subject === undefined || deps.captureMatches(composerHold.subject))) {
        return
      }
      // ANOTHER attempt owns the editor: never mutate it (its renderer would
      // refuse the write) and never rewrite that hold's record.
      deferredDraftRestores.push({ text: draft, subject: originSubject })
      return
    }
    // R5-1: a renderer that would refuse the write (a stopped surface) must
    // not consume the obligation either — park it for the replay when the
    // surface presents again.
    if (deps.app().draftWriteAccepted?.() === false) {
      deferredDraftRestores.push({ text: draft, subject: originSubject })
      return
    }
    deps.app().setEditorText(mergeDraft(deps.app().getDraft(), draft))
  }

  // ── Local submit acknowledgement + latency timeline (app/submission/ack.ts /
  // app/submission/latency.ts) ── the immediate "Submitting…" / "Queued…" row
  // between the submit gesture and the FIRST authoritative DSH event,
  // and the T0-T5 phase timings for the diag channel. The window is real
  // even without any per-submit persistence check: session create, image
  // admission
  // and the host pre-step all delay `user/message`.
  
  const localSubmitAck: SubmitAckState = freshSubmitAckState()

  const submitLatencyTracker = new SubmitLatencyTracker({ sink: deps.diag })

  /**
   * Client-local submission echoes (D2.1 follow-up): the presentation-only
   * bridge between the submit gesture and the authoritative inbox/durable
   * occurrence. Keyed by the request id minted before the first async
   * preparation await and persisted on the Direct user-message source as
   * `rpcId`, so the handoff correlates by identity — never by text.
   */
  
  const pendingSubmissions = new PendingSubmissions()

  /**
   * The client-local presentation source the queue/transcript handoff reads
   * (D2.2 → M3-4 PR2): Direct wires the ledger above; a Remote selection
   * injects the official `SessionSnapshot.pendingSubmissions` source
   * (`RemoteSubmissionPresentation`) so the two optimistic identities never
   * run together. The pending-presentation join stays the ONE UI join.
   */
  const submissionPresentation: SubmissionPresentationSource = deps.submissionPresentation
    ?? new DirectSubmissionPresentation(pendingSubmissions)

  /**
   * Accept one submission: show the pending row NOW (Submit/Queued by
   * the agent's live status) and start the latency timeline. Returns
   * the gesture's EPOCH TOKEN: the enclosing workflow's terminal exits
   * (failure / stale / fence / cancel / command routing) must settle
   * with THIS token — the settle is ignored once a newer gesture has
   * superseded it, so an older submission dying late can never clear
   * the newer row (or reset its latency timeline).
   */
  
  const acceptLocalSubmitAck = (): number => {
    const detail: SubmitPendingDetail = deps.liveAgent()?.status === 'running' ? 'queued' : 'submit'
    const token = acceptSubmitAck(localSubmitAck, { detail, now: Date.now() })
    submitLatencyTracker.accept(deps.liveAgent()?.session.id)
    deps.app().setSubmitPending(detail)
    return token
   }

  /**
   * Settle the pending row: clears it when something is pending and
   * records the wait duration at debug level. Called from the
   * authoritative event branches, the failure sinks and the refusal
   * paths — idempotent everywhere.
   *
   * - TOKEN settles (`{ token }`): a submission's OWN terminal exit
   *   (failure / stale / fence / cancel / no-agent / command routing).
   *   Ignored when a newer gesture superseded the token — an older
   *   submission dying late must never clear the newer row nor reset
   *   its latency timeline.
   * - TOKENLESS settles: authoritative session events (coalescing) and
   *   the session-switch commit (the old row dies unconditionally).
   *
   * `terminal: true` additionally RESETS the latency timeline: a dead
   * submission's baseline must not be populated by unrelated later
   * events; the next real submission arms a fresh T0.
   */
  
  const settleLocalSubmitAck = (reason: string, options: { token?: number; terminal?: boolean } = {}): void => {
    if (deps.isCleanedUp()) return
    if (options.token !== undefined && options.token !== localSubmitAck.epoch) {
      deps.diag.debug('submit ack terminal settle superseded', { reason, token: options.token, current: localSubmitAck.epoch })
      return
    }
    const elapsed = settleSubmitAck(localSubmitAck, { now: Date.now() })
    if (options.terminal === true) submitLatencyTracker.reset()
    if (elapsed === undefined) return
    deps.diag.debug('submit ack settled', { reason, elapsed: `${elapsed}ms` })
    deps.app().setSubmitPending(undefined)
  }

  /**
   * Register one local submission echo and publish it immediately, so an
   * accepted submission is never visually silent between the submit gesture
   * and its authoritative occurrence.
   *
   * A RUNNING placement (queued/steering) settles this gesture's generic
   * working-row label: the echo now carries the accepted content, and the
   * generic `Queued…` label would both duplicate the pending row and
   * mislabel a running steer. An IDLE (transcript) placement keeps the
   * generic `Submitting…` bridge — it is the pre-session/first-event
   * feedback and the durable row replaces it.
   */
  
  const installLocalEcho = (
    requestId: string,
    text: string,
    placement: PendingSubmissionPlacement,
    sessionId: string | undefined,
    generation: number,
    ackToken: number,
  ): void => {
    const echo = localEcho(text)
    // PR2: a held attempt's draft is still the live document — its echo stays
    // hidden until the Host acceptance publishes it (no second "sent" object
    // pre-acceptance).
    const hidden = composerHold !== undefined && composerHold.phase === 'sending'
      && composerHold.submissionRequestId === requestId
    pendingSubmissions.begin({
      requestId,
      placement,
      text: echo.text,
      foldableText: echo.foldableText,
      createdAt: Date.now(),
      ...(sessionId === undefined ? {} : { sessionId }),
      generation,
      ...(hidden ? { hidden: true } : {}),
    })
    deps.surface.refreshPendingInput()
    if (placement !== 'transcript') settleLocalSubmitAck('local pending echo', { token: ackToken })
  }

  /** Remove one local submission echo on a known terminal exit. */
  
  const settleLocalSubmission = (requestId: string | undefined): void => {
    if (requestId === undefined) return
    pendingSubmissions.settle(requestId)
    deps.surface.refreshPendingInput()
  }

  /**
   * Fold one Direct Host event into the client-local pending-echo lifecycle.
   * The ownership generation is read from the ownership core AT OBSERVATION
   * TIME (never captured at submit): the ledger record already pins its own
   * submit-time generation, so a late event of an old subject can only match
   * records of that same generation and can never touch the current one. The
   * live-agent session check is the Direct currentness fence — a Remote
   * composition never installs this callback at all.
   */
  const observeDirectHostEvent = (event: DirectPendingSubmissionEvent, sessionId: string): boolean => {
    if (deps.liveAgent()?.session.id !== sessionId) return false
    return pendingSubmissions.observeDirectHostEvent({
      sessionId,
      generation: deps.ownership.generation(),
      event,
    })
  }

  /**
   * Notify one submission failure WITHOUT restoring (the task's catch
   * already restored; restoring twice would re-merge the draft). Image
   * intake/admission/capability failures are THEIR OWN actionable errors
   * ("Current model ... does not support image input") — wrapping them in
   * "could not start a session" misleads when a session already exists.
   * Diagnostics are owned by runOwned.
   */
  
  const notifySubmissionFailure = (error: unknown): void => {
    if (deps.signal.aborted) return
    // NOTE: the pending submit ack is settled by the CALLER with its own
    // gesture token (an untokenized settle here would let one
    // workflow's failure clear a newer gesture's row).
    const message = safeErrorMessage(error)
    if (error instanceof ImageInputError) {
      deps.app().notify(message, 'error')
      return
    }
    try {
      deps.logError(`tui-runner: submission failed: ${message}`)
    } catch {
      // The cordis logger must not block the notice.
    }
    // A followup/steer against an EXISTING session is not a session
    // creation failure — "could not start a session" would mislead
    // (review finding).
    const prefix = deps.liveAgent() === undefined ? 'could not start a session' : 'submission failed'
    deps.app().notify(`${prefix}: ${message}`, 'error')
  }

  /** The Direct submission surface (plan §13): the live attachment/llm
   * services + the CURRENT provider/model, re-read at submit time (the
   * TUI supports runtime model switching — never a startup snapshot). */
  
  const submitDeps: DirectPrepareInputDeps = {
    attachments: deps.image.attachments(),
    get fileStore() { return deps.drafts.files },
    signal: deps.signal,
    llm: deps.image.llm(),
    // The `@`-mention send seam (M1.10 → M3-3A official semantics): the
    // submitted text stays LITERAL — the Host's FILE_REFERENCE_PROMPT owns
    // relative-path resolution — and the seam routes through the port so a
    // future official carrier (if one ever exists) lands in one place.
    canonicalizeMentions: (text) => deps.backend.hostFile.canonicalizeMentions({ kind: 'session', sessionId: deps.liveAgent()?.session.id ?? '' }, text),
    currentModel: () => {
      // The AUTHORITATIVE model for the next step is the mutable
      // selection's `current` (/model writes it; prompt assembly reads
      // it) — never `agentNow().options`, which holds the agent's launch
      // configuration and does not move on /model (review finding 1).
      const current = deps.model.selected.current
      if (current !== undefined) return { provider: current.provider, model: current.model }
      // No selection assembled yet (pre-/model or a sessionless start):
      // fall back to the agent's launch options as the best known pair.
      const agent = deps.liveAgent()
      if (agent === undefined) return undefined
      // (Renamed local: `model` is the model-selection owner in this scope.)
      const { provider, model: launchModel } = agent.options
      return provider === undefined || launchModel === undefined ? undefined : { provider, model: launchModel }
    },
  }

  // Every accepted user submission takes one FIFO turn before async
  // preparation. A turn owns TWO releases that normally coincide: its ORDERING
  // slot (a later gesture may start) and its BUSINESS lifetime (the semantic
  // command/write path, the Host writer section and every settlement
  // obligation). Both are held until that path settles, so a later gesture
  // cannot overtake an earlier canonicalization.
  let submitSerialTail: Promise<void> = Promise.resolve()

  /**
   * The ONE transient ORDERING obligation of a still-unsettled official manual
   * `/compact`. It is NOT a "Host is compacting" cache: the real outcome stays
   * owned by the original Host command Promise, and the entry is created only
   * after the Direct adapter has proved — against the official command
   * service — that THIS invocation synchronously entered its compaction
   * transaction. The entry says only that the turn which proved entry still
   * owns an ordering slot the official command will close at its real terminal.
   */
  let officialCompactSettlement: {
    /** The FIFO turn whose ordering slot the official command still owns. */
    readonly owner: Promise<void>
    /** Resolves when that turn reaches its real terminal settlement. */
    readonly done: Promise<void>
    readonly finish: () => void
  } | undefined

  /**
   * M4 PR4: the accepted business-write lifetime counter of this controller.
   * Additions happen in the SYNCHRONOUS acceptance stack (the cleared composer
   * is already gone), releases at the workflow's EXISTING terminal settlement
   * (success, refusal, cancellation, indeterminate or reset). Local control
   * commands (`/reload-client` and its siblings) never count: they are not a
   * Host/user mutation and would otherwise make the reload refuse itself.
   * The read is `hasUnsettledClientWrite()` below; it is never cached by the
   * composition.
   */
  let unsettledClientWrites = 0
  const beginUnsettledClientWrite = (): (() => void) => {
    unsettledClientWrites += 1
    let released = false
    return () => {
      if (released) return
      released = true
      unsettledClientWrites -= 1
    }
  }

  /**
   * Take the ONE submit FIFO turn. `countsClientWrite` (default true) makes
   * this turn the accepted-write lifetime of the gesture: a local UI/control
   * command passes false, every user/Host mutation keeps it.
   *
   * `allowQueueDuringOfficialCompact` (default false) marks the ONE gesture
   * class allowed to use an already-open official-`/compact` ordering window:
   * an ordinary queued prompt. It still waits for its FIFO predecessor, so the
   * single queue order is unchanged; it merely does not wait for the official
   * command's BUSINESS settlement. Every other gesture keeps the default and
   * waits for that settlement after its predecessor opens, holding its own
   * FIFO position so nothing behind it can overtake.
   */
  const takeSubmitTurn = (
    countsClientWrite = true,
    allowQueueDuringOfficialCompact = false,
  ): {
    wait: Promise<void>
    release: () => void
    /** Direct-only: this turn's official `/compact` really entered maintenance. */
    openAfterOfficialCompactEntered: () => void
  } => {
    const previous = submitSerialTail
    let releaseTail!: () => void
    const turn = new Promise<void>(resolve => { releaseTail = resolve })
    submitSerialTail = turn
    if (countsClientWrite) unsettledClientWrites += 1
    let orderReleased = false
    let businessReleased = false
    const releaseOrdering = (): void => {
      if (orderReleased) return
      orderReleased = true
      releaseTail()
    }
    // An eligible ordinary queue only needs its predecessor's ordering release:
    // it IS the one gesture class allowed through an open maintenance window. A
    // non-qualifying turn must additionally wait for the official command that
    // owns the window — read when the PREDECESSOR opens ordering, never at
    // creation, because the compact may have entered after this turn was taken.
    // The direct `then` (not an async wrapper) adds the minimum one microtask.
    const wait = allowQueueDuringOfficialCompact
      ? previous
      : previous.then(() => officialCompactSettlement?.done)
    return {
      wait,
      openAfterOfficialCompactEntered: () => {
        // A closed window or an already-released ordering slot has nothing to
        // open; a second live window would silently drop the earlier owner's
        // obligation, so it fails loudly.
        if (businessReleased || orderReleased) return
        if (officialCompactSettlement !== undefined) {
          throw new Error('BUG: overlapping official compact FIFO windows')
        }
        const { promise: done, resolve: finish } = Promise.withResolvers<void>()
        // Commit the obligation BEFORE opening ordering: a reentrant observer of
        // the release must already see the gate.
        officialCompactSettlement = { owner: turn, done, finish }
        releaseOrdering()
      },
      release: () => {
        if (businessReleased) return
        businessReleased = true
        if (countsClientWrite) {
          unsettledClientWrites -= 1
            }
        // Only the original owner may close the window it opened.
        if (officialCompactSettlement?.owner === turn) {
          const settled = officialCompactSettlement
          officialCompactSettlement = undefined
          settled.finish()
        }
        releaseOrdering()
      },
    }
  }

  /** The session-backed dispatch: create the session lazily (the first
   * user input is the deferred trigger), then execute a registered slash
   * command or follow up.
   * @param delivery - the delivery mode the submit boundary resolved for
   *   this submission; bound for the command execution so a TUI-owned
   *   skill handler accepts it instead of re-deriving it. */
  
  /**
   * PR3-B §7.3 (B2 F2, round 10): the ONE stale-restore policy the
   * controller's own async exits share with the submission runtime's —
   * suppress ONLY when the OWNER the gesture's captured subject pinned was
   * genuinely REPLACED (the ownership core's opaque-ref authority) AND the
   * renderer drops drafts at committed switches (TSP). A same-owner
   * invalidation and every retaining renderer merge exactly like the
   * ordinary restore. Returns the REAL outcome so the notice follows it.
   *
   * This policy answers WHICH draft may land in the CURRENT editor; it never
   * answers whether this controller still owns one — that is the LIFETIME
   * fence below, and every async-reachable caller applies it first.
   *
   * PR2: while a submission attempt HOLDS the composer, the submitted text is
   * still the live document — every restore of THAT text is a no-op
   * ('merged-verbatim'), because merging would duplicate it.
   */
  /** R5-1/RFL017: the outcome a parked stale restore reports while the
   *  renderer is stopped (the notice follows the merge the replay will do —
   *  never a fabricated 'dropped'). */
  const mergedStaleOutcomeFor = (value: string): 'merged-verbatim' | 'merged' =>
    deps.app().getDraft() === '' ? 'merged-verbatim' : 'merged'

  const restoreStaleDraft = (
    value: string,
    capturedSubject: SessionSubject | undefined,
    ownerRequestId?: string,
  ): 'merged-verbatim' | 'merged' | 'dropped' => {
    // RFL014 (reopened): the stale-subject suppression is decided FIRST. A
    // restore captured for a REPLACED owner never reaches the successor's
    // composer, not even through the foreign-hold deferral — the queue entry
    // keeps the CAPTURED subject (never the receiver's current owner).
    if (!deps.retainsStaleDraftRestore && deps.ownerWasReplaced(capturedSubject)) {
      return 'dropped'
    }
    if (composerHold !== undefined && composerHold.phase === 'sending') {
      const own = ownerRequestId !== undefined && composerHold.submissionRequestId === ownerRequestId
      if (own) {
        // This attempt's own frozen document: the same text needs no restore;
        // a DIFFERENT text belongs to the acceptance boundary and is replayed
        // after this hold settles — never written into the frozen document and
        // never recorded as its text.
        if (composerHold.text !== value) {
          deferredDraftRestores.push({
            text: value,
            subject: capturedSubject,
          })
        }
        return 'merged-verbatim'
      }
      if (composerHold.submissionRequestId === undefined
        && composerHold.text === value
        && (composerHold.subject === undefined || deps.captureMatches(composerHold.subject))) {
        return 'merged-verbatim'
      }
      // ANOTHER attempt owns the editor (RFL015: this includes the stale
      // restore of a legacy command whose first ensureSession failed). Defer
      // the text to that hold's settlement, pinned to the CAPTURED subject;
      // never rewrite the live hold's record.
      deferredDraftRestores.push({ text: value, subject: capturedSubject })
      return 'merged-verbatim'
    }
    // R5-1/RFL017: a renderer that would refuse the write (a stopped surface)
    // must not consume the stale obligation either — park it (with the
    // CAPTURED subject) for the replay when the surface presents again. The
    // reported outcome stays the merge the writable renderer will produce.
    if (deps.app().draftWriteAccepted?.() === false) {
      deferredDraftRestores.push({ text: value, subject: capturedSubject })
      return mergedStaleOutcomeFor(value)
    }
    const merged = mergeDraft(deps.app().getDraft(), value)
    deps.app().setEditorText(merged)
    return merged === value ? 'merged-verbatim' : 'merged'
  }

  /**
   * PR3-B §7.3 (B2 round 11): the LIFETIME fence the controller's own
   * async-reachable restores apply before the shared stale policy — the
   * `signal.aborted` guard the ordinary `restoreSubmissionDraft` primitive
   * has always carried, restated for the async-reachable stale restores
   * (plus the equivalent cleaned-up read). A cancelled or disposed gesture
   * owns neither the editor nor a notice: `runOwned` routes that cancellation
   * to onCancel precisely so nothing is written or announced after the user
   * left the surface, and a retaining renderer (PiTui) never suppresses the
   * merge by itself — without the fence the old draft lands in a dead
   * composer.
   *
   * The submission runtime keeps its OWN lifetime authority (its
   * `isDisposed`, checked before each of its restores), so the policy hook it
   * borrows through the steer deps is not re-gated here; every restore the
   * CONTROLLER reaches after an await is.
   */
  const lifetimeOwnsSurface = (): boolean => !deps.signal.aborted && !deps.isCleanedUp()

  /**
   * End one navigation-intent section: a queue pull-back that settled while
   * the intent was pending deferred its draft restore to the transition. A
   * navigation whose PRE-GATE preflight refuses never enters
   * `withSessionTransition`, so its own settlement never runs; abort the
   * parked recalls HERE (the transition's commit/finally already emptied the
   * list on every gated path) or the recalled text and refs would stay
   * trapped while the queued occurrence is already gone. The recall restore
   * runs BEFORE the intent release so a submission waiting on the settled
   * surface observes the restored draft, never a half-settled one.
   */
  const settleNavigationIntent = (release: (() => void) | undefined): void => {
    // Only an ACTUAL intent may settle, and only when it is the LAST pending
    // pre-gate owner. Non-navigation commands (release undefined) and an
    // intent ending beside a gated transition/another intent must never drain
    // that owner's deferred recalls: the gated transition's commit/finally (or
    // the other intent's own terminal release) is the settlement authority.
    if (release === undefined) return
    if (deps.ownership.soleNavigationIntentPending()) deps.submissionRuntime.settleQueueRecalls(false)
    release()
  }

  const dispatchViaSession = (
    text: string,
    persistHistory: (sessionId: string | undefined) => void,
    delivery: SubmitDelivery,
    // PR2: the live composer submission attempt this dispatch was opened for.
    // Present ONLY when beginComposerSubmission admitted the line as an
    // ordinary prompt; the acceptance hooks ride into the plain-prompt write,
    // and the command routes settle the hold as not-accepted (their own draft
    // disposition contract takes over).
    activeHold?: {
      readonly accept: () => void
      readonly reject: () => void
      readonly markUnknown: () => void
      deferAccepted: (effect: () => void) => void
      handToLegacyCommand: () => void
    },
  ): void => {
    // Admission identity is captured synchronously, before this gesture
    // waits behind an earlier submit. A later session must never inherit
    // an old submission merely because the FIFO turn became available.
    // RBS-2: if a Remote first-owner activation is already in flight (even if
    // commit C just published the owner and hydrate/catalog are still pending),
    // join THAT exact attempt synchronously and never take the live fast path.
    let capturedActivation = deps.session.capturePendingFirstActivation?.({ joinedByInput: true })
    const submittedAgent = capturedActivation !== undefined ? undefined : deps.liveAgent()
    const submittedGeneration = deps.ownership.generation()
    const submittedSubject = deps.ownership.captureSubject()
    let activatedScope: LiveSessionScope | undefined
    let activationSuperseded = false
    let submitTurnTransferred = false
    // Local submit acknowledgement (plan D): the row appears NOW —
    // before any session create / admission / command work — because
    // this gesture owns no user-visible feedback until the first
    // authoritative event lands. The TOKEN arms every terminal exit of
    // THIS workflow: a newer gesture supersedes them.
    const submitAckToken = acceptLocalSubmitAck()
    // The local submission echo's correlation identity, minted BEFORE the
    // first asynchronous preparation/admission await. It is only persisted
    // (as the Direct user-message `source.rpcId`) when this line becomes an
    // ordinary human prompt — never for a Host command that consumes it.
    const submitRequestId = randomUUID()
    // PR2: bind the gesture's echo identity to its attempt. The acceptance
    // publishes THIS ledger record and runs the deferred history/consumption
    // effects; nothing before the Host acceptance touches them.
    if (activeHold !== undefined) {
      const hold = composerHold
      if (hold !== undefined && hold.phase === 'sending' && hold.text === text) {
        hold.submissionRequestId = submitRequestId
      }
    }
    const parsedAtSubmit = parseCommand(text)
    // The advertised NAME claim, captured BEFORE any session creation: a
    // refresh may have revoked it since (the completion generation the user
    // saw is the one that promised the command), and a probed command the
    // real session then lacks must be consumed with an explicit error —
    // never a plain model message. It is only consumed for a line the
    // command plane actually OWNS at invocation time (`planeAdvertised`).
    const wasAdvertisedAtSubmit = parsedAtSubmit !== undefined
      && deps.command.wasAdvertisedClaim(parsedAtSubmit.name) === true
    // The host catalog's view of the line at SUBMIT time, captured before any
    // session creation: a line it already knew to be a NON-invocation (an
    // argued line of an execute-kind command) stays one — no later catalog
    // change may turn it into an invocation except the final catalog
    // actually CLAIMING it.
    const submitOriginClaim = parsedAtSubmit === undefined ? undefined : deps.command.hostOriginClaimOf(parsedAtSubmit)
    // Whether this line is an ordinary agent-facing prompt (never a Host
    // command, a TUI-local control, or a skill invocation) at submit time.
    // Such a line installs its local echo SYNCHRONOUSLY, before the FIFO
    // turn and any admission await: a second queued submission must not be
    // textually invisible merely because an earlier one is still blocked in
    // canonicalization. A line the FINAL catalog only later claims as a
    // command is consumed through the command paths below, which settle the
    // echo.
    //
    // Skill invocations (`/skill <name> ...` and per-skill wrappers) are
    // EXCLUDED: their delivery is owned by the TUI skill handler, which
    // prepares and writes the message WITHOUT the submit request identity
    // (the correlation contract cannot be completed here), so a local echo
    // would neither dedupe against nor retire on their authoritative
    // occurrence. They keep their existing command feedback.
    const ordinaryPromptAtSubmit = parsedAtSubmit === undefined
      || (submitOriginClaim?.claimed !== true
        // §D3 line authority (round 4) + §1C-4 (review R7-1): the submit-time
        // echo gate reads the GENUINE Host-origin claim above and the SAME
        // NAME-authority primitive as the delivery gate below
        // (`isLocalCommandLine` with `hostCatalogResolves`, which answers the
        // origin map's NAME ownership): a genuine Host name is never a
        // TUI-local line, while a TUI built-in's own Client registration is
        // never Host territory.
        // `/export foo` is an ordinary submission and gets its immediate
        // echo like every prompt, instead of silently vanishing behind a
        // blocked FIFO turn. Skill invocations keep their own exclusion.
        // §1C-6 (whole-PR F4): the TUI term is the LIVE Client registry's
        // exact-line claim — the static name list never answers ownership.
        // §1C-4 keeps a genuine Host NAME out of the TUI family.
        && !(deps.command.hostCatalogResolves(parsedAtSubmit.name) === false
          && deps.command.clientClaimsLine(parsedAtSubmit))
        // §1C-5 (whole-PR F2): the skill exclusion applies only where the line
        // is NOT a genuine Host-origin name. A Host name that does not claim
        // this argued line is an ORDINARY submission, so a live wrapper
        // sharing its name must not deny it the immediate echo.
        && !(deps.command.isSkillInvocation(parsedAtSubmit, text)
          && deps.command.hostCatalogResolves(parsedAtSubmit.name) === false))
    // Install the echo NOW for a known ordinary prompt on an existing
    // session — before the FIFO turn and the asynchronous admission. A
    // deferred start installs after the session materializes, below.
    let localEchoInstalled = false
    if (ordinaryPromptAtSubmit && submittedAgent !== undefined && !deps.isCleanedUp()) {
      installLocalEcho(
        submitRequestId,
        text,
        submissionPlacement('queue', submittedAgent.status === 'running'),
        submittedAgent.session.id,
        submittedGeneration,
        submitAckToken,
      )
      localEchoInstalled = true
    }
    // The CLIENT-LOCAL eligibility of the submitted line, captured with the
    // routing decision (before any session creation): only a line whose
    // initial route was a LIVE client contribution keeps the client-local
    // attachment classification under the final authority. A contribution
    // claims the BARE token only (DSH `matchEnter`), and a contribution that
    // appears LATER never turns a generic line into a UI control — this route
    // never runs the new handler anyway, so the line is an ordinary
    // submission.
    const clientLocalAtSubmit = parsedAtSubmit !== undefined
      && isBareCommandLine(parsedAtSubmit)
      && deps.extensions.findContribution(parsedAtSubmit.name) !== undefined
    // Whether the command plane OWNS the submitted line, asked against the
    // LIVE catalog at INVOCATION time (after ensureSession: a deferred start
    // commits a session-scoped catalog the standing view could not see, and
    // the descriptor of a resolved name may differ there — in either
    // direction). The plane owns a TUI-owned route (a local command, or a
    // live skill wrapper whose `/name args` line the plane's own handler
    // turns into loadSkill) and every line the FINAL catalog CLAIMS. It does
    // NOT own an argued line of an execute-kind host command: upstream
    // `matchEnter` makes it an ordinary submission, and the host registry
    // resolves by NAME, so asking it would run the command anyway.
    // §D3 ORDER: the AUTHORITATIVE HOST CATALOG is consulted FIRST — a
    // resolved Host name owns the line even when a TUI built-in or a skill
    // wrapper shares it (e.g. the frozen rc.2 Web-only Host `/export`
    // colliding with the TUI's Client `/export`). §1C-4 (review R7-1): the
    // discriminator is the GENUINE Host-origin LINE claim — the effective
    // winner with this surface's mirrors excluded — never the advertised
    // union, which a same-name Client descriptor can overwrite (a genuine
    // Host leading-input `/export` next to the TUI's execute-kind Client
    // `/export` reads `claimed:false` from the union and would be wrongly
    // handed to the ordinary-submission route).
    // §1C-5 (whole-PR F1): the SUBMIT-TIME non-invocation is STICKY. A name the
    // genuine Host origin resolved but did NOT claim on this line was an
    // ordinary submission when it was submitted; a later catalog disappearance
    // (a deferred, session-scoped re-resolution, or a definition that went
    // away) must not hand it to a same-name static TUI route or a live skill
    // wrapper. Only a FINAL genuine claim may turn it back into a command.
    const effectiveOriginClaim = (parsed: { name: string; rawInput?: string } | undefined) => {
      if (parsed === undefined) return undefined
      const finalClaim = deps.command.hostOriginClaimOf(parsed)
      if (finalClaim?.claimed === true) return finalClaim
      return submitOriginClaim?.claimed === false ? submitOriginClaim : finalClaim
    }
    const commandPlaneOwnsLine = (): boolean => {
      if (parsedAtSubmit === undefined) return true
      const originClaim = effectiveOriginClaim(parsedAtSubmit)
      if (originClaim !== undefined) return originClaim.claimed !== false
      // §1C-5 NAMESPACE ORDER: a LIVE skill wrapper owns its own slash line
      // BEFORE the Client-registration terms — the wrapper's handler turns
      // `/name args` into loadSkill, and the wrapper's own Client registration
      // (an `execute`-shaped definition without `input`) must not disqualify it.
      if (deps.command.isSkillWrapperName(parsedAtSubmit.name) === true) return true
      // §1C-6 (whole-PR F4): a LIVE Client definition that does not claim THIS
      // line (an argued line of a definition without an `input` descriptor)
      // owns nothing — the line is an ordinary submission, exactly like the
      // argued line of an execute-kind Host command.
      if (deps.command.clientClaimsLine(parsedAtSubmit)) return true
      if (deps.command.clientCommands.get(parsedAtSubmit.name) !== undefined) return false
      // The final catalog resolves nothing at all: the plane decides (a
      // session-scoped command the standing view cannot see).
      return submitOriginClaim?.claimed !== false
    }
    // Assigned inside the runOwned factory (invocation-time capture).
    let commandHealthRef: { slot: string; id: string; owner: string } | undefined
    // The health ref is NOT captured here: the submit-time identity can
    // be stale after the async ensureSession phase below (an HMR
    // reload in between means the REAL invocation runs the NEW owner's
    // command). It is re-captured inside the runOwned factory,
    // immediately before execute() — see below (the review's P2).
    // Whether the submission reached the plane AS AN ADVERTISED COMMAND
    // INVOCATION: the submit-time advertised claim AND the plane's final
    // ownership of the line (resolved in the factory below). The
    // advertised-miss gate may consume only a line the plane actually
    // owned — an argued line of an execute-kind command is an ordinary
    // submission even when its name was advertised.
    let planeAdvertised = false
    // This gesture's immutable attachment source snapshot: frozen SYNCHRONOUSLY
    // in the reserve step below, before the first await (the deferred
    // `ensureSession()` may create the Session). Only the final genuine Host
    // command branch serializes it; every other route leaves the snapshot
    // unused and performs no upload.
    let preparedCommandAttachments!: PreparedCommandAttachments
    // An owned workflow: the chain's outcome drives the editor draft, the
    // notices and the queue — runOwned (AGENTS.md), never a bare void.
    // Reserve the referenced drafts SYNCHRONOUSLY, in the SAME call stack
    // that left the editor (review finding): sessionRuntime.ensureSession() on a
    // deferred start is async (create/compose/resume), and the editor is
    // already cleared — an attach-time prune during session creation must
    // not delete the images this submission is about to admit. No await
    // may precede the reservation.
    // The submit-flow core owns the ordering contract (reserve →
    // run → failure-restore-before-release → release), shared with the
    // integration tests — never hand-rolled per path.
    // The FIFO turn is taken HERE, after every synchronous admission step. A
    // throw before this point must not strand the tail (no turn was taken),
    // and no other submission can interleave during the synchronous setup
    // above, so the ordering contract is unchanged.
    // M4 PR4: the turn IS this gesture's accepted-write lifetime, except for a
    // LIVE Client-owned local control command (the `/reload-client` family):
    // it runs no Host/user mutation, and counting it would make a reload
    // refuse itself. A skill invocation stays agent-facing and counts.
    const localControlAtSubmit = parsedAtSubmit !== undefined
      && submitOriginClaim?.claimed !== true
      && !deps.command.isSkillInvocation(parsedAtSubmit, text)
      && (deps.command.clientClaimsLine(parsedAtSubmit)
        || (isBareCommandLine(parsedAtSubmit)
          && deps.command.isSkillWrapperName(parsedAtSubmit.name) !== true
          && deps.extensions.findContribution(parsedAtSubmit.name) !== undefined))
    const tag = `${text.slice(0, 14)}:${submitRequestId.slice(0, 8)}`
    // The ONE gesture class allowed to reach the Host while an official manual
    // `/compact` maintenance is still running: an ordinary queued prompt with
    // no slash line at all (and therefore no Host/TUI/skill command, no
    // sessionless control and no navigation). Any `/<name>` — including
    // `/compact extra` and deferred-catalog command names — and every steer
    // stay on the conservative default.
    const allowQueueDuringOfficialCompact =
      parsedAtSubmit === undefined && delivery === 'queue' && !localControlAtSubmit
    const submitTurn = takeSubmitTurn(!localControlAtSubmit, allowQueueDuringOfficialCompact)
    // The ONE operation-local outcome of this gesture's failure restore. It is
    // an admission fact for the recovery navigation below — never a second
    // draft, a saved copy or a replay queue.
    let restoredDraft: 'merged-verbatim' | 'merged' | 'dropped' | undefined
    runOwned('submit', () => runReservedSubmit({
      reserve: (t) => {
        try {
          const releasePin = pinDraftAttachments(t, deps.drafts.images, deps.drafts.files)
          try {
            preparedCommandAttachments = snapshotCommandAttachments(t, {
              images: deps.drafts.images,
              files: deps.drafts.files,
            })
          } catch (error) {
            // A failed snapshot must not strand the reservation it sits next
            // to: release the pin first, then the FIFO turn via the outer
            // catch.
            releasePin()
            throw error
          }
          // RBS-2: bind/start the ONE Remote first-owner activation SYNCHRONOUSLY
          // at reservation admission, before `await submitTurn.wait`, so a queued
          // no-owner submit cannot later adopt a different Workspace or Connection.
          if (capturedActivation === undefined && submittedAgent === undefined && deps.session.activateFirstSession !== undefined) {
            capturedActivation = deps.session.activateFirstSession('input')
          }
          return () => {
            try {
              releasePin()
            } finally {
              if (!submitTurnTransferred) submitTurn.release()
            }
          }
        } catch (error) {
          submitTurn.release()
          throw error
        }
      },
      run: async () => {
        await submitTurn.wait
        if (deps.isCleanedUp()) return
        // The deferred-start gate (history-persist.ts): the history row
        // is written AFTER the session exists, with the FINAL session
        // id — the first prompt of a deferred start creates the session
        // inside resolveSession, and a row written before creation would
        // carry no sessionId and vanish from the Ctrl+R `Current
        // session` scope. A resolution that REJECTS (session creation
        // failed) persists nothing — the submission never reached a
        // session; a resolution that resolves undefined (sessionless)
        // persists a row without a sessionId.
        const resolveSession = async (): Promise<string | undefined> => {
          if (submittedAgent !== undefined && !deps.captureMatches(submittedSubject)) {
            // The submitted Session A was replaced/cleared before this run
            // reached ensureSession: use the ORIGINAL stale restore/ack path,
            // never continue as a sessionless write under a successor.
            activationSuperseded = true
            return undefined
          }
          if (capturedActivation !== undefined) {
            const settled: FirstSessionActivationSettlement = await capturedActivation.promise
            if (deps.isCleanedUp()) return undefined
            if (settled.kind === 'ready') {
              activatedScope = settled.scope
              return settled.scope.sessionId
            }
            if (settled.kind === 'superseded') {
              if (settled.reason === 'lifecycle-aborted') return undefined
              activationSuperseded = true
              return undefined
            }
            if (settled.kind === 'committed-not-ready') {
              throw new Error(settled.message)
            }
            throw settled.error instanceof Error ? settled.error : new Error(settled.message)
          }
          // Local recovery / control sessionless commands (/reload, /resume,
          // /sessions, /new, /exit, /settings, ...) must still run when the
          // live owner is committed-but-degraded so the user can recover or
          // navigate out without being blocked by the degraded first-owner fence.
          if (submittedAgent !== undefined
            && parsedAtSubmit !== undefined
            && localControlAtSubmit
            && SESSIONLESS_COMMANDS.has(parsedAtSubmit.name)
            && parsedAtSubmit.name !== 'model'
            && parsedAtSubmit.name !== 'preset'
            && parsedAtSubmit.name !== 'queue') {
            return submittedAgent.session.id
          }
          await deps.session.ensureSession()
          if (deps.isCleanedUp()) return undefined
          return deps.liveAgent()?.session.id
        }
        const sessionId = await resolveSession()
        if (deps.isCleanedUp()) return
        // The FINAL outer cut: the exact subject and an accepted activation
        // scope are re-proved after the LAST await of resolveSession, before
        // history persistence or the no-agent early exit. A Session cleared in
        // the resolve-return -> continuation gap still takes the original
        // stale restore/ack/hold settlement instead of losing the text.
        if (submittedAgent !== undefined && !deps.captureMatches(submittedSubject)) {
          activationSuperseded = true
        }
        if (activatedScope !== undefined && !deps.scope.isCurrent(activatedScope)) {
          activationSuperseded = true
        }
        if (activationSuperseded) {
          if (!lifetimeOwnsSurface()) return
          const restored = restoreStaleDraft(text, submittedSubject, submitRequestId)
          settleLocalSubmission(submitRequestId)
          settleLocalSubmitAck('submit stale', { token: submitAckToken, terminal: true })
          activeHold?.reject()
          deps.app().notify(restored === 'merged-verbatim'
            ? 'the session changed while waiting for submission — try again'
            : restored === 'merged'
              ? 'the draft changed while waiting for submission — review it before submitting again (the earlier text was preserved below)'
              : 'the session changed while waiting for submission — the draft was cleared by the switch', 'error')
          return
        }
        if (deps.history !== undefined) {
          // PR2: the history row's completion boundary is the Host acceptance,
          // never the submission attempt: a proven-unreceived prompt leaves no
          // "sent" row. The row keeps the original submit timestamp and the
          // FINAL session id. The Split Client has no file writer, so the
          // resolver above still ran but this block is skipped.
          const persist = (): void => {
            if (deps.isCleanedUp()) return
            if (submittedAgent !== undefined && !deps.captureMatches(submittedSubject)) return
            if (activeHold !== undefined) activeHold.deferAccepted(() => persistHistory(sessionId))
            else persistHistory(sessionId)
          }
          persist()
        }
        if (deps.isCleanedUp()) return
        const agent = deps.liveAgent()
        if (agent === undefined) {
          // Nothing can be written (degraded resolve after a successful
          // creation): the wait ends here with NO write — the pending
          // row must not outlive the submission.
          settleLocalSubmission(submitRequestId)
          settleLocalSubmitAck('submit resolved without an agent', { token: submitAckToken, terminal: true })
          // RFL013: the attempt must reach a terminal state (the composer would
          // otherwise stay frozen with no write ever coming).
          activeHold?.reject()
          return
        }
        // PR4 §1.3: the REAL-Direct-Agent discriminator for the TUI_BUILTIN
        // route. On Remote `liveAgent()` is the transport-neutral structural
        // projection `{status, session:{id}}`; on Direct it is the in-process
        // Agent. A cheap structural marker separates them: the Direct Agent
        // always carries its mutable `status` string AND an `inbox`-bearing
        // object graph — the projection never does. The Client registry
        // executes the Remote branch (never `ctx.commands.execute` on the
        // projection).
        const directAgent = 'inbox' in (agent as object) ? (agent as ExactAgent) : undefined
        if (submittedAgent !== undefined && !deps.captureMatches(submittedSubject)) {
          // PR3-B §7.3 (round 10 F1): the controller's own async stale exit
          // takes the SAME two-fact policy as the submission runtime — the
          // captured subject's owner must have been genuinely REPLACED on a
          // switch-dropping renderer before the restore is suppressed. The
          // lifetime fence precedes it (round 11): a cancelled gesture writes
          // nothing at all.
          if (!lifetimeOwnsSurface()) return
          const restored = restoreStaleDraft(text, submittedSubject, submitRequestId)
          settleLocalSubmission(submitRequestId)
          settleLocalSubmitAck('submit stale', { token: submitAckToken, terminal: true })
          // RFL013: settle THIS attempt (its exact hold only).
          activeHold?.reject()
          deps.app().notify(restored === 'merged-verbatim'
            ? 'the session changed while waiting for submission — try again'
            : restored === 'merged'
              ? 'the draft changed while waiting for submission — review it before submitting again (the earlier text was preserved below)'
              : 'the session changed while waiting for submission — the draft was cleared by the switch', 'error')
          return
        }
      // Capture THIS agent's session identity so the write below can
      // never target a session a switch already left behind (the async
      // admission below yields). ONE atomic scope capture: the same record
      // fences the write and admits it through `SessionRuntime.withWriter`.
      const generation = deps.ownership.generation()
      const scope = activatedScope ?? deps.scope.captureLive()
      if (scope === undefined) throw new Error('a resolved live submission must carry a live session scope')
      // TOCTOU re-validation: the session must still be the exact one the
      // identity was captured from, or the submission is aborted for a
      // retry against the new session.
      if (!deps.scope.isCurrent(scope)) {
        // PR3-B §7.3 (round 10 F1): the scope-recheck stale exit takes the
        // SAME two-fact policy (the scope superseded because the OWNER was
        // replaced — the submission runtime's own `settleStaleSubmission`
        // behaves identically for the plain-prompt flow). Lifetime fence
        // first (round 11).
        if (!lifetimeOwnsSurface()) return
        const restored = restoreStaleDraft(text, submittedSubject, submitRequestId)
        settleLocalSubmission(submitRequestId)
        settleLocalSubmitAck('submit stale', { token: submitAckToken, terminal: true })
        // RFL013: settle THIS attempt (its exact hold only).
        activeHold?.reject()
        deps.app().notify(restored === 'merged-verbatim'
          ? 'the session changed while sending — try again'
          : restored === 'merged'
            ? 'the draft changed while sending — review it before submitting again (the earlier text was preserved below)'
            : 'the session changed while sending — the draft was cleared by the switch', 'error')
        return
      }
      // From here on the CAPTURED agent is used — never the mutable
      // agentNow(): writing through a re-read closure variable could
      // target a session the identity check did not see (a switch
      // between the check and the write).
      // PR4 §1.3: the command-dispatch window exists on BOTH branches —
      // Direct through the in-process service, Remote through the Client
      // registry + HostCommandPort. `commandPlane.available()` therefore no
      // longer gates the window: the Remote branch supplies its own
      // always-available execution owners.
      {
        // Bare `/plan` toggles: when plan mode is already active it exits
        // instead of re-entering (the official command needs `/plan off`).
        const parsed = parseCommand(text)
        const toggled = parsed?.name === 'plan' && parsed.rawInput.trim() === ''
          && deps.isPlanActive(agent) === true
          ? '/plan off'
          : text
        // PR5 v2 §1C-7: the TUI-owned route is the classifier's
        // client-command (tui) family evaluated against the FINAL catalog — a
        // genuine Host-origin name (mirrors excluded) disqualifies it first.
        // (Distinct question from the line classification: a skill invocation
        // is agent-facing INPUT yet its handler still lives in the TUI's own
        // registry, so the skill/wrapper terms stay OUT of this predicate.)
        const isTuiOwnedCommandLine = (): boolean => parsedAtSubmit !== undefined
          && classifyCommandLine({
            // §1C-5 (whole-PR F1): the sticky submit-time non-invocation.
            hostOriginClaim: effectiveOriginClaim(parsedAtSubmit),
            // §1C-6 (whole-PR F4): the LIVE Client registry claim.
            tuiCommand: deps.command.clientClaimsLine(parsedAtSubmit)
              || deps.command.isSkillWrapperName(parsedAtSubmit.name) === true,
            extensionCommand: false,
            skillInvocation: false,
          }).kind === 'client-command'
        // The HostCommandPort submission + the agent-facing fallback live in
        // the submission runtime; the runner supplies the command-plane and
        // TUI hooks.
        executeHostCommandSubmission({
          isDisposed: () => deps.isCleanedUp(),
          notify: (message, kind) => {
            if (deps.isCleanedUp()) return
            deps.app().notify(message, kind)
          },
          loggerError: (message) => {
            try {
              deps.logError(message)
            } catch {
              // The cordis logger must not block the user notice.
            }
          },
          readDraft: () => deps.app().getDraft(),
          mergeDraftIntoEditor: (value) => {
            const merged = mergeDraft(deps.app().getDraft(), value)
            deps.app().setEditorText(merged)
            return merged === value
          },
          restoreSubmissionDraft: (value, owner, subject) =>
            restoreSubmissionDraft(value, owner, subject as SessionSubject | undefined),
          consumeDraftAttachments: (value) => consumeDraftAttachments(value, deps.drafts.images, deps.drafts.files),
          pinDraftAttachments: (value) => pinDraftAttachments(value, deps.drafts.images, deps.drafts.files),
          settleLocalSubmission: (requestId) => settleLocalSubmission(requestId),
          settleSubmitAck: (reason, options) => settleLocalSubmitAck(reason, options),
          notifySubmissionFailure: (error) => notifySubmissionFailure(error),
          isScopeCurrent: (value) => deps.scope.isCurrent(value),
          refuseByTransitionFence: (value) => refuseByTransitionFence(
            value,
            () => deps.app().getDraft(),
            (t) => deps.app().setEditorText(t),
            (m, k) => deps.app().notify(m, k),
          ),
          // DEFERRED AUTHORITY (§1C-8): re-run the SAME classifier against
          // the FINAL catalog BEFORE the command plane runs, and re-apply
          // the attachment policy from that final classification (the
          // dynamic contribution term stays STICKY to the submit-time
          // route, exactly as the sticky-rules note in §1C-8 records).
          //
          // §1C-5 (review R6-4): the facts come from ONE helper so the
          // deferred sites can never drift from the submit-time decision —
          // in particular the skill-invocation FIRST rule (an argued
          // `/skill <name>` is never absorbed into a Client command by the
          // BARE picker's LOCAL_COMMANDS membership) and the wrapper-outranks-
          // contribution precedence.
          lateAttachmentRefusal: () => {
            if (parsed === undefined) return undefined
            const finalSkillInvocation = deps.command.isSkillInvocation(parsed, text)
            const finalClassification = classifyCommandLine({
              // §1C-5 (whole-PR F1): the sticky submit-time non-invocation
              // survives a final-catalog disappearance.
              hostOriginClaim: effectiveOriginClaim(parsed),
              // §1C-5 (review R6-4): the skill-invocation rule comes FIRST —
              // a Client registration must never absorb an argued
              // `/skill <name>` into a Client command. §1C-6 (whole-PR F4):
              // the TUI term is the LIVE Client registry claim plus the
              // BARE-line contribution, never a static name list.
              // §1C-6 (whole-PR R15-1): the TUI term is the LIVE Client
              // claim ONLY. It must never consult `extensions.isLocal(...,
              // LOCAL_COMMANDS)`: that path ends in `CommandBridge.isLocal`'s
              // `staticLocal.has(name)` first statement, so a BARE name with no
              // live Client definition (`/kill`) re-entered the TUI family from
              // the static list. A live bare-line CONTRIBUTION is the
              // `extensionCommand` term below, not this one.
              tuiCommand: !finalSkillInvocation && deps.command.clientClaimsLine(parsed),
              // The wrapper-outranks-contribution precedence (§1C-5).
              extensionCommand: clientLocalAtSubmit && !finalSkillInvocation
                && isBareCommandLine(parsed)
                && deps.command.isSkillWrapperName(parsed.name) !== true
                && deps.extensions.findContribution(parsed.name) !== undefined,
              skillInvocation: finalSkillInvocation,
            })
            // The FINAL policy reads the gesture's frozen fact, never the
            // mutable live stores: another accepted submission may have
            // consumed a shared draft while this one waited in the FIFO.
            return attachmentRefusal(
              parsed,
              preparedCommandAttachments.segments.some(segment => segment.type !== 'text'),
              finalClassification,
            )
          },
          isTuiOwnedCommand: isTuiOwnedCommandLine,
          commandPlaneOwnsLine,
          beginNavigationIntent: (name) => {
            if (name === undefined || !SESSION_NAVIGATION_COMMANDS.has(name)) return undefined
            const release = deps.ownership.beginNavigationIntent()
            return () => settleNavigationIntent(release)
          },
          submittedHostClaim: () => parsedAtSubmit === undefined ? undefined : deps.command.hostOriginClaimOf(parsedAtSubmit),
          commandSignal: () => deps.signal,
          invokeCommandPlane: ({ toggled: commandLine, commandPlaneLine, tuiOwnedCommand, hostAttachmentsDeclared, preparedAttachments, signal: commandSignal }) =>
            deps.command.withCommandDelivery(delivery, () => {
              if (!commandPlaneLine || parsedAtSubmit === undefined) {
                return Promise.resolve({ kind: 'committed', matched: false } as HostCommandOutcome)
              }
              if (tuiOwnedCommand) {
                // PR4 §1.3 — the explicit TUI_BUILTIN/SKILL_WRAPPER route.
                // A REAL Direct Agent (the branch where the in-process
                // command service owns the dispatch surface) keeps the
                // existing executor path unchanged; the Remote structural
                // projection executes through the CLIENT registry — the
                // projected agent must never reach `ctx.commands.execute`.
                if (directAgent !== undefined) {
                  // A TUI-owned/client line refuses staged attachments in the
                  // composer policy; its command plane never receives a wire.
                  return deps.commandPlane.execute(directAgent, commandLine, [], commandSignal).then((execution: HostCommandExecution | undefined) => {
                    return execution === undefined
                      ? { kind: 'committed', matched: false } as const
                      : { kind: 'committed', matched: true, execution } as const
                  })
                }
                // F1/F4: THIS branch is the card-less route. The Client command
                // registry appends no `command/run` row, so nothing renders the
                // handler's `CommandResult.text` — publish a returned error once,
                // HERE, where the route is already decided. The owner is never
                // re-derived at settlement (the Host-origin catalog is live and
                // may have changed mid-flight). Scope: the B2-A notice set, so
                // sibling TUI commands keep their own refusal notices.
                return deps.command.clientCommands.execute({ line: commandLine, signal: commandSignal }).then((execution) => {
                  // F5: the Client execution can outlive the Session it was
                  // admitted against (an async /resume can publish the
                  // replacement while the handler is still running), so the
                  // notice is fenced by the SAME captured scope the settlement
                  // uses — a replaced owner must not receive the old result.
                  if (execution !== undefined
                    && execution.result.kind === 'error'
                    && execution.result.text !== ''
                    && !deps.isCleanedUp()
                    && deps.scope.isCurrent(scope)
                    && parsedAtSubmit !== undefined
                    && (TSP_B2A_RESULT_NOTICE_COMMANDS.has(parsedAtSubmit.name)
                      // UX PR2: the /keybindings conflicts degraded receipt is
                      // path-specific (its reload/reset siblings own their own
                      // notices), so it joins this sink by its exact receipt
                      // prefix instead of the global name set.
                      || (parsedAtSubmit.name === 'keybindings'
                        && execution.result.text.startsWith('Could not open Keyboard shortcuts:')))) {
                    deps.app().notify(execution.result.text, 'error')
                  }
                  return execution === undefined
                    ? { kind: 'committed', matched: false } as const
                    : { kind: 'committed', matched: true, execution } as const
                })
              }
              // The HOST route: ONE writer-admitted section stages every file
              // receipt and dispatches the command exactly once. The scope and
              // the caller-owned signal are re-checked before serialization,
              // after each staged file and immediately before dispatch, so a
              // replaced Session can never receive the command.
              return deps.submissionRuntime.withWriter(scope, async () => {
                const assertCurrent = (): void => {
                  commandSignal.throwIfAborted()
                  if (!deps.scope.isCurrent(scope)) throw new SessionScopeSupersededError()
                }
                assertCurrent()
                const attachments = hostAttachmentsDeclared
                  ? await serializeCommandAttachments(
                    preparedAttachments,
                    scope.sessionId,
                    deps.backend.hostCommand,
                    commandSignal,
                    assertCurrent,
                  )
                  : []
                assertCurrent()
                return deps.backend.hostCommand.execute({
                  sessionId: scope.sessionId,
                  line: commandLine,
                  attachments,
                  signal: commandSignal,
                  // Local, same-process ordering hint ONLY: the Direct adapter
                  // calls it after proving this exact invocation synchronously
                  // entered the official `/compact` transaction. It opens
                  // ordering for ordinary queued prompts and never releases this
                  // gesture's command/writer/settlement lifetime.
                  onOfficialCompactEntered: () => submitTurn.openAfterOfficialCompactEntered(),
                })
              })
            }),
          beginCommandSettlement: () => deps.session.beginCommandSettlement(),
          abortCommandSettlement: () => deps.session.abortCommandSettlement(),
          settleCommandSettlement: () => deps.session.settleCommandSettlement(),
          trackSettlementWork: (work) => deps.session.trackSettlementWork(work),
          captureCommandHealthRef: () => {
            // RE-CAPTURE at invocation time: the runOwned factory runs
            // SYNCHRONOUSLY right before execute().
            const liveCommandId = parsedAtSubmit === undefined
              ? undefined
              : deps.extensions.commandIdFor(parsedAtSubmit.name)
            return liveCommandId === undefined
              ? undefined
              : deps.extensions.recordHealthRef('command', liveCommandId)
          },
          clearCommandHealthError: (ref) =>
            deps.extensions.clearError(ref as { slot: string; id: string; owner: string }),
          recordCommandHealthError: (ref, error) =>
            deps.extensions.recordError(ref as { slot: string; id: string; owner: string }, error),
          readCommandDraftDisposition: (commandId) => deps.command.takeCommandDraftDisposition(commandId),
          shouldConsumeAdvertisedMiss,
          isIndeterminateSkillWrite: (error) => isIndeterminateSkillWrite(error),
          startArtifactSave: (name) => deps.artifacts.start(name, agent),
          submitPrompt: (submission, options) => deps.submissionRuntime.submitPrompt(
            submission,
            {
              ...options,
              // PR2: an attempt-bound ordinary prompt carries the Host
              // acceptance hooks. The command fallback's nested prompt is
              // the SAME gesture's ordinary delivery, so it inherits them;
              // the hooks themselves are idempotent and fenced to the exact
              // hold.
              ...(activeHold !== undefined
                ? {
                  attempt: {
                    onAccepted: activeHold.accept,
                    onRejected: activeHold.reject,
                    onUnknown: activeHold.markUnknown,
                  } as PromptAttemptHooks,
                }
                : {}),
            },
          ),
          commandSessionId: () => agent.session.id,
          markTurnTransferred: () => { submitTurnTransferred = true },
          settleComposerHold: activeHold === undefined ? undefined : (outcome) => {
            if (outcome === 'unknown') activeHold.markUnknown()
            else activeHold.reject()
          },
          handComposerHoldToLegacyCommand: activeHold === undefined ? undefined : () => { activeHold.handToLegacyCommand() },
          invocationHostClaim: () => parsedAtSubmit === undefined ? undefined : effectiveOriginClaim(parsedAtSubmit),
          commandPlaneLineWillExecute: () => isTuiOwnedCommandLine(),
          diag: deps.diag,
        }, {
          text,
          toggled,
          scope,
          submitRequestId,
          submitAckToken,
          generation,
          localEchoInstalled,
          wasAdvertisedAtSubmit,
          parsedName: parsedAtSubmit?.name,
          submitTurn,
          preparedCommandAttachments,
          // PR3-B §7.3 (F2): the subject pinned at the gesture's admission —
          // the fallback prompt's stale-restore discriminator.
          staleSubject: submittedSubject,
        })
        return
      }
      },
      // PR3-B §7.3 (round 10 F1): this restore fires on a THROW after the
      // flow's awaits, so the owner may have been replaced meanwhile — the
      // same two-fact policy decides (a same-owner invalidation and every
      // retaining renderer still merge). The lifetime fence precedes it
      // (round 11): a cancelled or disposed gesture restores nothing.
      restore: (t) => {
        if (lifetimeOwnsSurface()) restoredDraft = restoreStaleDraft(t, submittedSubject, submitRequestId)
      },
    }, text), {
      diag: deps.diag,
      sessionId: () => deps.liveAgent()?.session.id,
      // The flow restored the editor; this sink settles the gesture's
      // ack (token-scoped) and only notifies.
      onError: (error) => {
        settleLocalSubmission(submitRequestId)
        settleLocalSubmitAck('failure', { token: submitAckToken, terminal: true })
        notifySubmissionFailure(error)
        // PR2: the gesture failed before any acceptance — unlock the editor
        // with the draft intact (the hold-aware restores above already
        // skipped the duplicate merge for the held text).
        activeHold?.reject()
        if (error instanceof WorkspaceSelectionError
          && error.code === 'workspace/not-selected'
          && lifetimeOwnsSurface()
          && deps.liveAgent() === undefined) {
          deps.surface.promptWorkspaceSelection?.()
          return
        }
        const recovery = recoverableWorkspaceSelection(error)
        const restored = restoredDraft
        if (recovery.kind === 'select-workspace'
          && ordinaryPromptAtSubmit
          && (restored === 'merged-verbatim' || restored === 'merged')
          && lifetimeOwnsSurface()
          && deps.liveAgent() === undefined) {
          // Only an authoritative PRE-CREATE refusal of an ORDINARY prompt,
          // whose exact draft really landed back in this live sessionless
          // editor, may open the existing inline Host chooser. A Host command,
          // a skill invocation, a dropped/absent restore, a replaced surface,
          // an unavailable Host or a post-create failure never navigates.
          deps.surface.openWorkspaceChooserAfterRestore?.()
        }
      },
      // runOwned routes cancellations EXCLUSIVELY to onCancel: a
      // cancelled deferred create / image admission / barrier write
      // bypasses onError, so the ack row armed at the gesture must be
      // terminated HERE (the flow already restored the draft — plan D
      // exit enumeration).
      onCancel: () => {
        settleLocalSubmission(submitRequestId)
        settleLocalSubmitAck('submit cancelled', { token: submitAckToken, terminal: true })
        // PR2: the gesture died before any acceptance — unlock the editor
        // with the draft intact (the hold's no-merge rule already applied
        // everywhere above).
        activeHold?.reject()
      },
    })
  }

  /**
   * Run a LOCAL slash command in-process, with or without a live session.
   * The route is chosen by the caller: a sessionless command (no session
   * is created, its history row stays sessionless — Current directory /
   * All directories, never Current session) or a plugin-declared local
   * command whose contribution owns a bridge handler (it runs locally even
   * inside a live session, and its row follows the command's OWN
   * sessionless classification via `historyKind`). The handler comes from
   * the bridge FIRST (rawInput verbatim), then from the commands service's
   * global layer (in-process lookup with no agent is safe: it reads the
   * global layer only). A command with neither falls back to the session
   * dispatch, which reports unknown commands as messages.
   */
  
  const runLocalCommand = (
    parsed: { name: string; rawInput: string },
    text: string,
    persistHistory: (sessionId: string | undefined) => void,
    delivery: SubmitDelivery,
    // The history identity of THIS call site: a sessionless command writes
    // an unscoped row (`undefined`; Current directory / All directories),
    // while a local command submitted inside a live session scopes its row
    // to that session like every other local command (/status).
    sessionId: string | undefined,
  ): void => {
    // M5: a plugin-declared local command with a bridge handler routes
    // to the bridge FIRST (its rawInput is passed verbatim — never
    // re-parsed or rewritten, the skill rawInput regression gate); the
    // CLIENT command registry is the core-commands fallback (PR4 §1.5);
    // the Direct commands service is the LAST fallback and exists only on
    // the Direct branch (a Remote sessionless command must never reach a
    // Host `findHandler` for a TUI callback).
    const bridgeHandler = deps.extensions.handlerFor(parsed.name)
    const bridgeCommandId = deps.extensions.commandIdFor(parsed.name)
    // Captured at INVOCATION START (same generation fence as the
    // session command path).
    const bridgeCommandRef = bridgeCommandId === undefined
      ? undefined
      : deps.extensions.recordHealthRef('command', bridgeCommandId)
    // §1C-6 SINK INVARIANT: the same exact-line admission the registry's
    // `execute` enforces — an argued line of a definition WITHOUT an `input`
    // descriptor is not an invocation, so it falls through instead of running
    // a handler that never claimed the line.
    const clientHandler = deps.command.clientClaimsLine(parsed)
      ? deps.command.clientCommands.get(parsed.name)
      : undefined
    const planeHandler = clientHandler === undefined && deps.backendKind === 'direct'
      ? deps.commandPlane.findHandler(parsed.name)
      : undefined
    if (bridgeHandler === undefined && clientHandler === undefined && planeHandler === undefined) {
      // The "sessionless" command is actually unknown: it falls back to
      // a session dispatch — the history row goes through the
      // deferred-start gate (persist AFTER the session exists, with the
      // final session id), never a sessionless write here.
      dispatchViaSession(text, persistHistory, delivery)
      return
    }
    const invocation = {
      commandId: `cmd-local-${randomUUID()}`,
      agent: undefined as unknown as ExactAgent,
      rawInput: parsed.rawInput,
      signal: deps.signal,
    } as LocalCommandInvocation
    const handler = (bridgeHandler ?? (clientHandler !== undefined
      ? (invocation: LocalCommandInvocation) => clientHandler.handler(invocation as never)
      : planeHandler!)) as LocalCommandHandler
    if (handler === undefined) {
      dispatchViaSession(text, persistHistory, delivery)
      return
    }
    const presetOwnsResultNotice = bridgeHandler === undefined
      && clientHandler?.definitionId === TUI_PRESET_COMMAND_DEFINITION_ID
    // A truly local command: the handler runs in-process, so no session is
    // needed for the EXECUTION. The row follows the call site's identity
    // (sessionless commands write an unscoped row; a local command inside
    // a live session carries that session id).
    persistHistory(sessionId)
    // An owned workflow: the result decides the notify, the failure lands
    // in diagnostics — runOwned (AGENTS.md), never a bare void. The
    // handler may be a SYNC implementation, so the factory must run inside
    // runOwned (a sync throw would otherwise escape before the entry).
    // M4 PR4 external review: an accepted local command that MAY write
    // persisted config holds the accepted-command lifetime for its WHOLE
    // handler (the async preparation before the write included). Read-only
    // commands and `/reload-client` itself stay uncounted, so a refresh never
    // blocks the reload and the reload never blocks itself. The lifetime is
    // released at the same terminal callbacks that already settle the command.
    const endLocalWrite = localCommandMayWrite(parsed.name) ? beginUnsettledClientWrite() : undefined
    // The sessionless route of a navigation command (`/new` before any live
    // Session) is the navigation's own pre-gate workflow: hold the intent for
    // the handler's whole lifetime so the submission fence covers the
    // Workspace pre-selection that precedes the transition gate.
    const endNavigationIntent = SESSION_NAVIGATION_COMMANDS.has(parsed.name)
      ? deps.ownership.beginNavigationIntent()
      : undefined
    runOwned('local command', () => handler(invocation), {
      diag: deps.diag,
      sessionId: () => deps.liveAgent()?.session.id,
      onResult: (result) => {
        settleNavigationIntent(endNavigationIntent)
        endLocalWrite?.()
        if (deps.isCleanedUp()) return
        if (result !== undefined && result.kind === 'error') {
          if (bridgeCommandRef !== undefined) deps.extensions.recordError(bridgeCommandRef, new Error(result.text))
          // A returned refusal IS an error: the renderer must classify it as
          // one. The card-less Client-registry branch above has always passed
          // `'error'`; without it the local route published the same refusal as
          // an ordinary info notice, so a renderer that marks only errors (the
          // TSP Dock's `!` prefix) showed a bare line for a real refusal.
          if (!presetOwnsResultNotice) deps.app().notify(result.text, 'error')
        } else if (bridgeCommandRef !== undefined) {
          deps.extensions.clearError(bridgeCommandRef)
        }
      },
      onError: (error) => {
        settleNavigationIntent(endNavigationIntent)
        endLocalWrite?.()
        if (deps.isCleanedUp()) return
        if (bridgeCommandRef !== undefined) deps.extensions.recordError(bridgeCommandRef, error)
        const message = safeErrorMessage(error)
        try {
          deps.logError(`tui-runner: local command failed: ${message}`)
        } catch {
          // The cordis logger must not block the user notice.
        }
        deps.app().notify(message, 'error')
      },
      onCancel: () => {
        settleNavigationIntent(endNavigationIntent)
        endLocalWrite?.()
      },
    })
  }

  /**
   * Steer into the running turn with re-validation. Shared by
   * Ctrl+S's empty-draft queue sweep and the separate draft prompt, and the
   * busy-Enter preference — Enter while the agent is running with
   * busyEnter=steer steers the DRAFT ONLY (web busyEnter parity): explicitly
   * queued messages stay queued until an empty-draft Ctrl+S sweep, because
   * already-steered input cannot be pulled back.
   * @param text - the submitted draft ('' allowed for Ctrl+S).
   * @param onlyDraft - busy-Enter mode: never read or remove the queue.
   * @param persistHistory - the call site's persist closure (with its
   * submission-time snapshot). Invoked AFTER the session exists with the
   * FINAL session id — the deferred-start gate: Ctrl+S on a deferred
   * start creates the session inside this flow, and a row written
   * before creation would carry no sessionId and vanish from the Ctrl+R
   * `Current session` scope. Absent, the steer persists nothing.
   */
  // Preparation is asynchronous (mention canonicalization can await), so
  // admission must take the shared FIFO turn rather than letting a later
  // gesture deliver first.
  
  const steerNow = (
    text: string,
    onlyDraft = false,
    persistHistory?: (sessionId: string | undefined) => void,
    // PR2: the composer hold an admitted busy-steer gesture opened. The
    // acceptance hooks ride into the draft's own prompt write; the queue
    // sweep occurrences (updateQueue) never fire them.
    activeHold?: {
      readonly accept: () => void
      readonly reject: () => void
      readonly markUnknown: () => void
      deferAccepted: (effect: () => void) => void
      bindRequestId: (requestId: string) => void
      handToLegacyCommand: () => void
    },
  ): void => {
    // The submission runtime owns the gesture's pre-flight gate, FIFO turn,
    // deferred-start persist, admission window and terminal ack/echo/consume
    // settlement; the runner supplies the narrow TUI hooks.
    const steerDeps: SteerSubmissionDeps = {
      isDisposed: () => deps.isCleanedUp(),
      composerHeld: () => composerHoldActive(),
      isViewing: () => deps.viewer.isViewing(),
      currentAgent: () => deps.liveAgent() as unknown as SteerSubmissionAgent | undefined,
      currentGeneration: () => deps.ownership.generation(),
      captureOwnerToken: () => deps.ownership.captureSubject(),
      isOwnerTokenCurrent: (token) => deps.captureMatches(token as SessionSubject | undefined),
      readPendingInput: (sessionId) => deps.backend.pendingInputReader.snapshot(sessionId),
      draftHasAttachments: (value) => draftHasAttachments(value, deps.drafts.images, deps.drafts.files),
      draftHasImages: (value) => draftHasImages(value, deps.drafts.images),
      mergeDraftIntoEditor: (value) => {
        const merged = mergeDraft(deps.app().getDraft(), value)
        deps.app().setEditorText(merged)
        return merged === value
      },
      restoreStaleDraftIntoEditor: (value, capturedSubject, ownerRequestId) =>
        // PR3-B §7.3 (round 10 F1): ONE policy — the steer deps hook, the
        // controller's async stale exits and the submission runtime all
        // route through the same two-fact decision (see
        // `restoreStaleDraft` above). The owner id keeps a FOREIGN hold's
        // frozen document out of the restore.
        restoreStaleDraft(value, capturedSubject as SessionSubject | undefined, ownerRequestId),
      notify: (message, kind) => {
        if (deps.isCleanedUp()) return
        deps.app().notify(message, kind)
      },
      acceptSubmitAck: () => acceptLocalSubmitAck(),
      settleLocalSubmission: (requestId) => settleLocalSubmission(requestId),
      settleSubmitAck: (reason, options) => settleLocalSubmitAck(reason, options),
      beginLocalSteerEcho: ({ requestId, text: echoText, running, sessionId, generation, ackToken }) => {
        installLocalEcho(
          requestId,
          echoText,
          submissionPlacement(running ? 'steer' : 'queue', running),
          sessionId,
          generation,
          ackToken,
        )
      },
      takeSubmitTurn,
      pinDraftAttachments: (value) => pinDraftAttachments(value, deps.drafts.images, deps.drafts.files),
      persistAfterSession: deps.history?.persistAfterSession,
      ensureSession: () => deps.session.ensureSession(),
      ...(deps.session.activateFirstSession === undefined ? {} : { activateFirstSession: deps.session.activateFirstSession }),
      ...(deps.session.capturePendingFirstActivation === undefined ? {} : { capturePendingFirstActivation: deps.session.capturePendingFirstActivation }),
      isLiveScopeCurrent: (scope) => deps.scope.isCurrent(scope),
      withPromptAdmission: (agent, hasImages, task) =>
        deps.direct.withPromptAdmission(agent as unknown as ExactAgent, hasImages, task),
      ...(deps.ackPromptView === undefined ? {} : { ackPromptView: deps.ackPromptView }),
      prepareMessage: (value, requestId) => prepareMessage(value, requestId),
      markDispatch: (sessionId) => submitLatencyTracker.mark(sessionId, 'dispatch'),
      restoreSubmissionDraft: (value, owner, subject) =>
        restoreSubmissionDraft(value, owner, subject as SessionSubject | undefined),
      notifySubmissionFailure: (error) => notifySubmissionFailure(error),
      consumeDraftAttachments: (value) => consumeDraftAttachments(value, deps.drafts.images, deps.drafts.files),
      writerSection: withWriterSection,
      pendingInputReader: deps.backend.pendingInputReader,
      writer: deps.backend.sessionWriter,
      diag: deps.diag,
    }
    const attempt = activeHold === undefined ? undefined : {
      onAccepted: activeHold.accept,
      onRejected: activeHold.reject,
      onUnknown: activeHold.markUnknown,
    } satisfies PromptAttemptHooks
    const deferred = attempt === undefined
      ? {}
      : {
        attempt,
        deferAccepted: (effect: () => void) => activeHold!.deferAccepted(effect),
        onRequestIdentity: (requestId: string) => activeHold!.bindRequestId(requestId),
      }
    if (onlyDraft) deliverBusy(steerDeps, { text, persistHistory, ...deferred })
    else steer(steerDeps, { text, persistHistory, ...deferred })
  }

  /**
   * Build the steer-persist closure for a draft (Ctrl+S, the
   * steer-draft extension action, busy-Enter steer): the submission-time
   * facts — the ts (the row must record the USER's steer time, not the
   * post-creation write time) and the image check (the editor is
   * cleared right after and the steer flow consumes the staged images
   * on success, so a late check would wrongly persist the placeholder
   * text) — are snapshotted NOW. The returned closure writes the row
   * under the session id the steer gate resolved (the FINAL id after
   * session creation on a deferred start). An empty draft (Ctrl+S with
   * only a queue) persists nothing — the queued messages were already
   * persisted when originally submitted.
   */
  
  const makeSteerPersist = (text: string): ((sessionId: string | undefined) => void) => {
    const historyTs = Date.now()
    const historyHasAttachments = draftHasAttachments(text, deps.drafts.images, deps.drafts.files)
    return (sessionId: string | undefined): void => {
      deps.history?.persist({ text, sessionId, hasAttachments: historyHasAttachments, timestamp: historyTs })
    }
  }

  // ── PR2: the Client-local composer submission attempt ─────────────────────
  //
  // One attempt owns the SINGLE-FLIGHT submission gate of the live Composer:
  // from the submit gesture until the Host acceptance (or a proven
  // pre-acceptance refusal / an unknown outcome), the editor keeps the
  // submitted draft and is FROZEN (no second submit, no edits). It is a
  // Client-local gate only — never a second queue, a Host message record or a
  // persistent draft copy; it holds the frozen per-gesture value until its
  // terminal settlement and nothing else.
  //
  // Settlement is strictly one-way and mutually exclusive:
  //   accepted  — the Host accepted the prompt (the ONLY authority that may
  //               clear the composer draft + its attachment consumption);
  //   rejected  — a proven pre-acceptance refusal (the draft stays editable);
  //   unknown   — an indeterminate result (the draft stays, with an explicit
  //               uncertainty notice; a LATE acceptance may still reconcile
  //               the Host echo but must NOT clear the current editor).
  //   disposed/subject-replaced — the surface went away; only the attempt's
  //               own resources settle, never a successor subject's editor.

  interface ComposerHold {
    readonly id: string
    readonly text: string
    readonly subject: SessionSubject | undefined
    phase: 'sending' | 'settled'
    /** The gesture's local-submission identity (the Direct `rpcId`), bound by
     *  the dispatch the moment it is minted: the acceptance publishes THAT
     *  ledger record and settles THIS renderer hold. */
    submissionRequestId: string | undefined
    /** Effects that belong to the ACCEPTANCE boundary (the history row write
     *  and the attachment consumption): registered by the gesture's dispatch
     *  before the write and run exactly once when the Host accepted it. */
    readonly acceptedEffects: (() => void)[]
  }

  let composerHold: ComposerHold | undefined
  let composerHoldSerial = 0

  /** Retire the current hold WITHOUT touching the renderer: the internal
   *  terminal path for disposed/replaced subjects whose editor is gone. */
  const retireComposerHold = (reason: 'disposed'): void => {
    const hold = composerHold
    if (hold === undefined) return
    hold.phase = 'settled'
    hold.acceptedEffects.length = 0
    composerHold = undefined
    // The renderer must be unlocked: a surface cleared under a live attempt
    // would otherwise keep its composer frozen forever. No clear happens —
    // the outcome is not an acceptance. A cleaned-up surface is not
    // repainted at all.
    if (!deps.isCleanedUp()) deps.app().settleSubmission?.(hold.id, 'not-accepted')
    // R6-1B: retirement applies the SAME policy — a renderer that drops stale
    // drafts discards a replaced owner's queued restores; a retaining
    // renderer keeps them (and a same-owner invalidation always keeps them).
    const kept = deferredDraftRestores.filter(entry => deferredRestoreRetained(entry.subject))
    deferredDraftRestores.length = 0
    deferredDraftRestores.push(...kept)
    deps.diag.debug('composer hold retired', { reason })
  }

  /** Begin ONE attempt: refuses a second submit while an attempt is live and
   *  freezes the exact submitted value + subject synchronously. */
  const openComposerHold = (text: string): ComposerHold | undefined => {
    if (composerHold !== undefined && composerHold.phase === 'sending') return undefined
    composerHoldSerial += 1
    const hold: ComposerHold = {
      id: `composer-${composerHoldSerial}-${randomUUID()}`,
      text,
      subject: deps.ownership.captureSubject(),
      phase: 'sending',
      submissionRequestId: undefined,
      acceptedEffects: [],
    }
    composerHold = hold
    return hold
  }

  /** Whether the CURRENT composer is held by a sending attempt (the
   *  renderers' input-lock read; a settled hold is not a lock). */
  const composerHoldActive = (): boolean => composerHold !== undefined && composerHold.phase === 'sending'

  /** The acceptance settlement: exactly once, ONLY for the exact live hold,
   *  and only while the pinned subject is still current. On acceptance the
   *  composer clears its draft and consumes exactly this attempt's frozen
   *  attachments — never before. */
  const acceptComposerHold = (hold: ComposerHold, officialRequestId?: string): void => {
    if (composerHold !== hold || hold.phase !== 'sending') return
    hold.phase = 'settled'
    // The subject fence: a replaced owner never receives the old clear. A
    // hold opened before any subject existed (the deferred start's FIRST
    // prompt) belongs to the Session that same gesture created, so it is not
    // fenced by the adoption.
    if (hold.subject === undefined || deps.captureMatches(hold.subject)) {
      if (hold.submissionRequestId !== undefined) {
        pendingSubmissions.accept(hold.submissionRequestId)
        deps.surface.refreshPendingInput()
      }
      // The attempt state above is the authority; the composer handoff and the
      // accepted-side effects are UI/history work whose failure must be
      // REPORTED, never reclassified into the Host write's own outcome (the
      // writer already committed; a throwing renderer here must not turn it
      // into a refusal). Each step is isolated: a broken renderer clear must
      // not skip the accepted history row or the attachment transfer.
      const reportAcceptanceFailure = (stage: string, error: unknown): void => {
        try {
          deps.logError(`tui-runner: composer acceptance ${stage} failed: ${safeErrorMessage(error)}`)
        } catch {
          // The cordis logger must not block the writer's outcome.
        }
      }
      try {
        deps.app().settleSubmission?.(hold.id, 'accepted', officialRequestId)
      } catch (error) {
        reportAcceptanceFailure('settlement', error)
      }
      for (const effect of hold.acceptedEffects.splice(0)) {
        try {
          effect()
        } catch (error) {
          reportAcceptanceFailure('effect', error)
        }
      }
    } else {
      // The old owner is gone: settle only the attempt's own bookkeeping. The
      // current composer must keep whatever draft its own subject left.
      deps.app().settleSubmission?.(hold.id, 'not-accepted')
      deps.diag.debug('composer acceptance fenced by subject replacement', {})
    }
    if (composerHold === hold) composerHold = undefined
    flushDeferredDraftRestores()
  }

  /** A proven pre-acceptance failure: retire the hold, keep the draft and
   *  its attachments editable, and let the caller's own failure notice run
   *  (this path never duplicates a restore — the draft never left). */
  const rejectComposerHold = (hold: ComposerHold): void => {
    if (composerHold !== hold || hold.phase !== 'sending') return
    hold.phase = 'settled'
    hold.acceptedEffects.length = 0
    deps.app().settleSubmission?.(hold.id, 'not-accepted')
    if (composerHold === hold) composerHold = undefined
    flushDeferredDraftRestores()
  }

  /** An indeterminate result: release the input lock but keep the draft and
   *  attachments; a late acceptance may reconcile the Host-side echo but can
   *  never clear the CURRENT editor (the user may have started editing). */
  const unknownComposerHold = (hold: ComposerHold): void => {
    if (composerHold !== hold || hold.phase !== 'sending') return
    hold.phase = 'settled'
    hold.acceptedEffects.length = 0
    deps.app().settleSubmission?.(hold.id, 'unknown')
    if (composerHold === hold) composerHold = undefined
    flushDeferredDraftRestores()
  }

  /** Hand a held line to the LEGACY command contract: the composer clears
   *  exactly like the pre-PR2 submit (the command path's restore-on-failure
   *  then merges into an emptied editor), but nothing here is a prompt
   *  acceptance — the ledger echo is not published, no prompt history row is
   *  written and the attachments stay the command disposition's business. */
  const handComposerHoldToLegacy = (hold: ComposerHold): void => {
    if (composerHold !== hold || hold.phase !== 'sending') return
    hold.phase = 'settled'
    hold.submissionRequestId = undefined
    // The legacy contract wrote the line's history row at dispatch time; the
    // deferred prompt effects carry exactly that row (never the accepted-only
    // attachment/recall handoff), so run them here and drop the rest.
    const effects = hold.acceptedEffects.splice(0)
    for (const effect of effects) {
      try {
        effect()
      } catch (error) {
        try {
          deps.logError(`tui-runner: command handover history failed: ${safeErrorMessage(error)}`)
        } catch {
          // The logger must not block the handover.
        }
      }
    }
    deps.app().settleSubmission?.(hold.id, 'accepted', undefined, false)
    if (composerHold === hold) composerHold = undefined
    flushDeferredDraftRestores()
  }

  /** The writer-facing acceptance hook for an attempt's write: idempotent,
   *  fenced to the exact hold, and synchronous (Direct fires it while the
   *  writer call is still on the stack). */
  const composerAcceptedCallback = (hold: ComposerHold): ((officialRequestId?: string) => void) | undefined => {
    return (officialRequestId?: string) => { acceptComposerHold(hold, officialRequestId) }
  }

  /** Adapt the controller's ComposerHold into the write-site hooks the
   *  dispatch/steer paths consume (PR2). The hooks route back into the exact
   *  hold's settlement and are idempotent on both sides. */
  const holdOf = (hold: ComposerHold | undefined): {
    readonly accept: (officialRequestId?: string) => void
    readonly reject: () => void
    readonly markUnknown: () => void
    deferAccepted: (effect: () => void) => void
    bindRequestId: (requestId: string) => void
    handToLegacyCommand: () => void
  } | undefined => hold === undefined ? undefined : {
    bindRequestId: (requestId: string) => {
      if (hold.phase === 'sending') hold.submissionRequestId = requestId
    },
    handToLegacyCommand: () => { handComposerHoldToLegacy(hold) },
    accept: (officialRequestId?: string) => { acceptComposerHold(hold, officialRequestId) },
    reject: () => { rejectComposerHold(hold) },
    markUnknown: () => { unknownComposerHold(hold) },
    deferAccepted: (effect: () => void) => {
      if (hold.phase !== 'sending') {
        // The attempt already settled (rejected/unknown): an acceptance-side
        // effect must NOT run later.
        return
      }
      hold.acceptedEffects.push(effect)
    },
  }

  /**
   * Dispatch one user submission end to end: the viewer guard, the input-
   * history persistence, `!` local shells, sessionless commands, the
   * busy-Enter policy, and the session dispatch. The delivery mode is
   * resolved ONCE below (web ComposerSubmissionPolicy parity — the
   * accelerated chord is the OPPOSITE of the preference, and the explicit
   * queue action is a fixed queue).
   * @param text - the submitted draft.
   * @param request - the request the submission was raised by.
   */
  
  const dispatchUserInput = (
    text: string,
    request: ComposerSubmitRequest = 'enter',
    scopeToken?: number,
    // PR2: the composer hold `beginComposerSubmission` opened for this
    // gesture. Present only when the admission predicted an ordinary prompt;
    // every command/shell/local route below that takes the draft AWAY from
    // the composer settles it not-accepted first (the draft is cleared by
    // that route's own legacy contract), and the ordinary-prompt landing
    // sites carry it into the write for the acceptance settlement.
    openedHold?: ComposerHold,
  ): void => {
    // The routes that consume the draft through their OWN legacy contract
    // (the fork's clear, a command disposition, the shell flow) must first
    // retire a hold opened for this gesture: its lock would otherwise freeze
    // a composer whose draft a command path already removed.
    const settleHoldForLegacyRoute = (): void => {
      if (openedHold === undefined) return
      if (composerHold === openedHold && openedHold.phase === 'sending') {
        // The draft stays physically in the editor only on the refusal
        // branches that keep it; the legacy clear paths removed it already.
        // Either way the composer must unlock: settle not-accepted WITHOUT a
        // renderer clear (the legacy path owns the draft's fate).
        openedHold.phase = 'settled'
        deps.app().settleSubmission?.(openedHold.id, 'not-accepted')
        composerHold = undefined
      }
    }
    // Fail-closed pasted-image gate: a caller that bypassed the editor's
    // pre-clear admission must still not deliver a path whose image is being
    // attached. Refuse BEFORE any history/session/command/shell/writer work
    // and hand the user's draft back for a retry.
    if (deps.pendingPastedPath?.(text) === true) {
      // The draft is kept: settle the hold so the editor unlocks for the
      // retry, and skip the merge (the text never left the editor).
      if (openedHold !== undefined) {
        rejectComposerHold(openedHold)
        deps.app().notify(PASTE_PENDING_NOTICE, 'info')
        return
      }
      deps.app().setEditorText(mergeDraft(deps.app().getDraft(), text))
      deps.app().notify(PASTE_PENDING_NOTICE, 'info')
      return
    }
    // P0 (empty-submission semantics): an EMPTY serialized wire form is
    // a silent no-op — no history write, no session creation, no
    // followup/steer, no attachment admission, no queue mutation. Judged on
    // the wire form ONCE here: the editor onSubmit path already
    // swallowed `''`, but plugin-extension submissions (submitDraft via
    // the semantic action) and any future caller must not bypass it.
    // A bare `!` / `!!` shell mode serializes to a non-empty wire form
    // (handle below at the shell branches), and an attachment-bearing draft
    // is non-empty too (the placeholder markers are part of the text —
    // draftHasAttachments).
    if (text.trim() === '' && !draftHasAttachments(text, deps.drafts.images, deps.drafts.files)) {
      settleHoldForLegacyRoute()
      return
    }
    // Plain `exit` quits (shell muscle memory): the exact trimmed word
    // intercepts BEFORE any session creation or submission, so typing
    // `exit` with a deferred start never births a session. `/exit` remains
    // the command form; any other prompt still goes to the model.
    if (isPlainExitPrompt(text)) {
      settleHoldForLegacyRoute()
      deps.requestExit()
      return
    }
    // The subagent viewer is READ-ONLY: submitting while viewing would
    // silently send to the PARENT session. Refuse with a notice instead.
    if (deps.viewer.isViewing()) {
      if (openedHold !== undefined) {
        rejectComposerHold(openedHold)
        deps.app().notify('viewing a subagent — Esc returns before submitting', 'info')
        return
      }
      deps.app().setEditorText(mergeDraft(deps.app().getDraft(), text))
      deps.app().notify('viewing a subagent — Esc returns before submitting', 'info')
      return
    }
    // A fresh submission does NOT dismiss settled shell cards: a `!!` card is
    // the Session-excluded record and stays in its transcript position. Only a
    // real Session switch/hydrate or Alt+K retires it.
    // Persist the submitted line to the LIVE session's cwd input-history
    // file (kimi-style JSONL under $DSH_HOME/user-history — never the
    // settings document). Consecutive repeats are skipped like shell
    // history; a failed write is user-recoverable: notify instead of
    // dropping it. `!` shell lines persist verbatim so ↑ recall re-runs
    // the shell branch.
    // Submission-time facts snapshotted BEFORE any async work: the
    // timestamp (the row must record the USER's submission time, not the
    // disk-write time — an agent-facing write lands after session
    // creation) and the attachment check (an attachment-bearing submission is NOT
    // persisted to the plain-text history: the placeholder dies with its
    // draft on consumeDraftAttachments, so an ↑ recall would re-send the
    // placeholder as ORDINARY TEXT — the attachment would silently vanish
    // from the model input (review finding 3). A late check would miss
    // the already-consumed attachment. Structured attachment history (text +
    // refs, recalled on recall) is a post-v1 extension.)
    const historyTs = Date.now()
    const historyHasAttachments = draftHasAttachments(text, deps.drafts.images, deps.drafts.files)
    /**
     * Persist the submitted line under the given session identity. The
     * sessionId is a PARAMETER, resolved at the CALL SITE — the
     * deferred-start gate (history-persist.ts): an agent-facing
     * submission passes the FINAL session id AFTER the session exists
     * (the first prompt of a deferred start creates the session; a row
     * written before creation would carry no sessionId and vanish from
     * the Ctrl+R `Current session` scope). Sessionless submissions pass
     * undefined and stay visible in `Current directory` / `All
     * directories`. The trim/dedupe and the cwd/file resolution are the
     * input-history owner's write policy.
     */
    const persistHistory = (sessionId: string | undefined): void => {
      deps.history?.persist({
        text,
        sessionId,
        hasAttachments: historyHasAttachments,
        timestamp: historyTs,
        ...(scopeToken === undefined ? {} : { scopeToken }),
      })
    }
    // `!` runs the command on the Host and submits the completed
    // command+output to the session (kimi parity); `!!` runs on the Host
    // with the SAME execution locality but zero Session/model write (pi's
    // excluded-from-context escape hatch). `!!` is Session-EXCLUDED, never
    // sessionless (shell amendment M3-4 PR3): with no current Session the
    // gesture ensures one first and executes in that Session's Host
    // workspace, persisting the history row under that Session identity.
    if (text.startsWith('!')) {
      // The shell family owns its own draft lifecycle (cards / restore /
      // legacy clear): a hold opened for this gesture settles here. The
      // admission's `!` prediction never opens one, but a mis-prediction
      // must still unlock the composer.
      settleHoldForLegacyRoute()
      // PR3-B B2 (§4 B2-5): the TSP renderer presents no shell cards, so a
      // `!`/`!!` line is refused HERE — the ORIGINAL shell-branch admission,
      // before any persistHistory / ensureSession / acceptLocalSubmitAck /
      // shell.run. No Host process, no history row, no Session is created;
      // the submitted text is merged back into the live composer so the user
      // can edit it. PiTui (supportsLocalShellCards = true) is unchanged.
      if (!deps.supportsLocalShellCards) {
        deps.app().setEditorText(mergeDraft(deps.app().getDraft(), text))
        deps.app().notify('User-shell UI is not available in TSP yet', 'error')
        return
      }
      // A user-shell line is a UI control with NO attachment delivery path
      // (the shell owner neither admits nor consumes drafts): a staged
      // attachment must never become shell arguments, and the success path
      // must never consume it. Refuse and hand the draft (placeholder
      // intact) back, exactly like a local command.
      if (draftHasAttachments(text, deps.drafts.images, deps.drafts.files)) {
        deps.app().setEditorText(mergeDraft(deps.app().getDraft(), text))
        deps.app().notify('Attachments cannot be included in a user-shell command.', 'error')
        return
      }
      if (shellCommandOf(text) === '') {
        // A bare `!`/`!!` (no command) is a no-op — sessionless.
        persistHistory(undefined)
        return
      }
      // A composition without a supported Host shell (for example Windows
      // without the official PowerShell capability) is truthful BEFORE any
      // Session creation: refusing here keeps the draft and paints the one
      // notice, instead of starting a deferred Session whose shell result is
      // unavailable and can race the fresh surface.
      if (!deps.shell.isAvailable()) {
        deps.app().setEditorText(mergeDraft(deps.app().getDraft(), text))
        deps.app().notify('Host user shell is unavailable in this composition — nothing was executed', 'error')
        return
      }
      // Local submit acknowledgement (plan D), armed AT THE GESTURE —
      // BEFORE ensureSession: a deferred/slow session create is part
      // of the no-feedback window this row exists to cover. The TOKEN
      // rides into the shell flow: its terminal exits settle only while
      // THIS gesture is still the newest one. Both modes arm it: a
      // sessionless `!!` also creates its execution Session now.
      const shellAckToken = acceptLocalSubmitAck()
      // M4 PR4: the `!`/`!!` gesture owns ONE accepted business-write lifetime
      // from this synchronous acceptance until the shell owner's terminal
      // settlement (the context-mode `!` Session write included). A Client
      // reload must not retire underneath an unsubmitted shell result.
      const endShellWrite = beginUnsettledClientWrite()
      // The display placement is captured at THIS accepted gesture, before the
      // asynchronous session creation: a later Host admission or settle must
      // never move the card to the transcript tail.
      const shellPlacement = deps.shell.capturePlacement()
      const shellActivation = deps.session.capturePendingFirstActivation?.({ joinedByInput: true })
        ?? (deps.liveAgent() === undefined ? deps.session.activateFirstSession?.('input') : undefined)
      // The exact live subject/scope accepted at THIS gesture. The
      // non-activation shell path re-checks it BEFORE and AFTER ensureSession:
      // a captured A that already left must never create a successor, and one
      // that leaves during the deferred create takes the same stale restore.
      const submittedShellAgent = deps.liveAgent()
      const submittedShellScope = deps.scope.captureLive()
      const shellSubjectCurrent = (): boolean => {
        const live = deps.liveAgent()
        return submittedShellScope !== undefined
          ? deps.scope.isCurrent(submittedShellScope)
            && live !== undefined
            && live.session.id === submittedShellScope.sessionId
          : live === submittedShellAgent
      }
      const settleStaleShell = (): void => {
        endShellWrite()
        if (!lifetimeOwnsSurface()) return
        deps.app().setEditorText(mergeDraft(deps.app().getDraft(), text))
        settleLocalSubmitAck('user shell stale', { token: shellAckToken, terminal: true })
        deps.app().notify('the session changed before running the shell command — try again', 'error')
      }
      // An owned workflow: the session creation failure restores the draft
      // (failSubmission) — runOwned (AGENTS.md), never a bare void. The
      // history row is written AFTER the session exists (the
      // deferred-start gate), so a `!`/`!!` line that creates the session
      // carries its id.
      runOwned('user shell', async () => {
        if (shellActivation !== undefined) {
          const settled = await shellActivation.promise
          if (deps.isCleanedUp()) {
            endShellWrite()
            return
          }
          if (settled.kind === 'superseded') {
            endShellWrite()
            if (settled.reason !== 'lifecycle-aborted' && lifetimeOwnsSurface()) {
              deps.app().setEditorText(mergeDraft(deps.app().getDraft(), text))
              settleLocalSubmitAck('user shell superseded', { token: shellAckToken, terminal: true })
              deps.app().notify('the session changed before running the shell command — try again', 'error')
            }
            return
          }
          if (settled.kind !== 'ready') {
            throw settled.kind === 'committed-not-ready'
              ? new Error(settled.message)
              : (settled.error instanceof Error ? settled.error : new Error(settled.message))
          }
          if (!deps.scope.isCurrent(settled.scope)) {
            endShellWrite()
            if (lifetimeOwnsSurface()) {
              deps.app().setEditorText(mergeDraft(deps.app().getDraft(), text))
              settleLocalSubmitAck('user shell stale', { token: shellAckToken, terminal: true })
              deps.app().notify('the session changed before running the shell command — try again', 'error')
            }
            return
          }
          persistHistory(settled.scope.sessionId)
          deps.shell.run(text, shellAckToken, endShellWrite, shellPlacement)
          return
        }
        // The accepted shell runs inside the existing deferred-start gate.
        // The captured subject must still hold BEFORE the deferred create can
        // run (a stale A never creates a successor), and again after
        // ensureSession for the await itself. Only a genuinely sessionless
        // gesture (no captured subject) may create.
        if (submittedShellAgent !== undefined && !shellSubjectCurrent()) {
          settleStaleShell()
          return
        }
        await deps.session.ensureSession()
        if (submittedShellAgent !== undefined && !shellSubjectCurrent()) {
          settleStaleShell()
          return
        }
        persistHistory(submittedShellAgent?.session.id ?? deps.liveAgent()?.session.id)
        deps.shell.run(text, shellAckToken, endShellWrite, shellPlacement)
      }, {
        diag: deps.diag,
        sessionId: () => deps.liveAgent()?.session.id,
        onError: (error) => {
          endShellWrite()
          // The session create failed: nothing will be written — the
          // ack row armed at the gesture is TERMINAL here (plan D).
          settleLocalSubmitAck('session creation failed', { token: shellAckToken, terminal: true })
          failSubmission(text)(error)
        },
        onCancel: () => {
          endShellWrite()
          if (deps.isCleanedUp()) return
          // NOT wrapped in runReservedSubmit: nothing restores the draft
          // here, so a cancelled ensureSession would silently lose the
          // submitted text — merge it back first (no error notice: a
          // cancellation is not a failure), then end the ack row
          // terminally.
          deps.app().setEditorText(mergeDraft(deps.app().getDraft(), text))
          settleLocalSubmitAck('user shell cancelled', { token: shellAckToken, terminal: true })
        },
      })
      return
    }
    // A sessionless slash command runs locally BEFORE any session exists:
    // typing /exit, /settings, ... must not create one (deferred
    // start). Everything else — session-backed commands, core commands
    // like /plan, and plain prompts — creates the session lazily. M5: a
    // plugin-declared sessionless command (CommandBridge) joins the set.
    const parsed = parseCommand(text)
    // PR5 v2 §1C-5/§1C-7: ONE semantic classification drives every sibling
    // gate below (attachment policy, busy delivery, early echo, the
    // namespace order, the deferred re-checks). Its Host term is the
    // GENUINE Host-origin claim (§1C-4 `hostOriginClaimOf`: this TUI's own
    // Direct compatibility mirrors are excluded, so a successfully mirrored
    // /status still classifies CLIENT_COMMAND — the PR4 regression class),
    // its Client terms come from the LIVE sources (the Client registry
    // seam, the extension contribution of a bare line, the skill-wrapper
    // state), never from a reconstructed name list.
    // §1C-5 line semantics FIRST (review R6-4): an argued `/skill <name>
    // ...` and a live dynamic wrapper are SKILL invocations — the static
    // LOCAL_COMMANDS membership of `skill` (the BARE picker) must never
    // absorb the argued form into a Client command.
    const skillInvocation = deps.command.isSkillInvocation(parsed, text)
    const classification = classifyCommandLine({
      hostOriginClaim: parsed === undefined ? undefined : deps.command.hostOriginClaimOf(parsed),
      // §1C-6 source fidelity (whole-PR F4): the TUI term is the LIVE Client
      // registry's EXACT-LINE claim — a registered definition owns the bare
      // token, and an argued line only when it declares an `input` descriptor
      // (the official `matchEnter` semantics). The static name list is not an
      // ownership source, and only a line that is NOT a skill invocation is a
      // Client command.
      tuiCommand: parsed !== undefined
        && !skillInvocation
        && deps.command.clientClaimsLine(parsed),
      // A live skill wrapper outranks a same-name extension contribution
      // (the wrapper route wins everywhere) — the extension term excludes
      // wrapper names.
      extensionCommand: parsed !== undefined
        && !skillInvocation
        && isBareCommandLine(parsed)
        && deps.command.isSkillWrapperName(parsed.name) !== true
        && deps.extensions.findContribution(parsed.name) !== undefined,
      skillInvocation,
    })
    // Command semantics matrix (plan §19.3): slash commands are not LLM
    // prompts — an image-bearing command line is REJECTED explicitly
    // (never a silent drop, never a stray placeholder sent to the model).
    // The draft comes back so the user can re-attach after choosing a
    // plain prompt. LOCAL commands only: agent-facing invocations —
    // plain prompts AND per-skill slash lines, including `/skill <name>
    // [image #N ...]` (`skill` is local only as the bare picker; with
    // arguments it is a loadSkill agent prompt — review finding).
    // The line's attachment classification against the CURRENT catalog.
    // Every local classification refuses NOW: a contribution claims the BARE
    // token only (DSH `matchEnter`), and a bare line can never reference a
    // draft, so there is no attachment to carry across a deferred window —
    // an argued line of a contribution name is an ordinary submission, with
    // its attachments.
    if (parsed !== undefined) {
      // §1C-7: the attachment gate consumes the SAME classification — a
      // Client command (TUI or extension) refuses staged attachments, a
      // Host command follows the HOST descriptor's own declaration, skill
      // invocations and ordinary submissions stay multimodal.
      const refusal = attachmentRefusal(
        parsed,
        draftHasAttachments(text, deps.drafts.images, deps.drafts.files),
        classification,
      )
      if (refusal !== undefined) {
        // PR2: the refused line keeps its draft — settle the hold (no merge:
        // the text never left the editor) and surface the refusal.
        if (openedHold !== undefined) {
          rejectComposerHold(openedHold)
          deps.app().notify(refusal, 'error')
          return
        }
        deps.app().setEditorText(mergeDraft(deps.app().getDraft(), text))
        deps.app().notify(refusal, 'error')
        return
      }
    }
    // PR3-B B2-3: the ONE shared renderer-capability refusal for TUI-owned
    // builtins. It sits at the POST-CLASSIFICATION admission: the winner is
    // already the authoritative classifier's `client-command` + `source:'tui'`
    // result, so a genuine Host-origin command of the same spelling was never
    // captured here and a Host claim keeps its precedence. The exit pair and
    // the mounted native Model/Preset presenters are available; PiTui-only
    // builtins are refused with an actionable notice and the draft restored — no
    // false success, no silent no-op, no session created for a UI that cannot run.
    if (parsed !== undefined) {
      const availability = tspBuiltinAvailability(classification, parsed.name, {
        modelPicker: deps.supportsModelPickerUi?.() === true,
        presetPicker: deps.supportsPresetPickerUi?.() === true,
        acpPicker: deps.supportsAcpPickerUi?.() === true,
        sessionBrowser: deps.supportsSessionBrowserUi?.() === true,
        taskCenter: deps.supportsTaskCenterUi?.() === true,
      }, parsed.rawInput)
      // ONLY the TUI-owned builtin family is this gate's business. A Host
      // command, an extension contribution, a skill invocation or an ordinary
      // submission keeps its OWN routing below — the family decision comes
      // from the predicate's result, never from a guard the caller may forget
      // (the B2 review's F1).
      if (availability.kind === 'unsupported' && !deps.supportsTuiBuiltinUi) {
        // PR2: same as the attachment refusal — the draft stays; settle the
        // hold without a merge and surface the refusal.
        if (openedHold !== undefined) {
          rejectComposerHold(openedHold)
          const transcriptName = parsed.name === 'transcript'
          deps.app().notify(
            transcriptName ? TRANSCRIPT_SAVE_UNAVAILABLE_TEXT : "This command's UI is not available in TSP yet",
            transcriptName ? 'error' : 'info',
          )
          return
        }
        deps.app().setEditorText(mergeDraft(deps.app().getDraft(), text))
        // `/transcript` has a dedicated fixed copy: its typed handler can never
        // run here (no mounted save dialog), so the pre-admission is the ONLY
        // place the user can observe the plan's explicit refusal. Everything
        // else keeps the generic capability notice.
        const transcript = parsed.name === 'transcript'
        deps.app().notify(
          transcript ? TRANSCRIPT_SAVE_UNAVAILABLE_TEXT : "This command's UI is not available in TSP yet",
          transcript ? 'error' : 'info',
        )
        return
      }
    }
    // §1C-7 (whole-PR F4/F5): the sessionless LOCAL route consumes the ONE
    // classification — the TUI client-command family — instead of re-judging a
    // name against `SESSIONLESS_COMMANDS` alone. A genuine Host name whose
    // execute-kind descriptor does not claim the ARGUED form classifies as
    // ordinary-submission and must never be pulled back into the local surface.
    const isSessionless = parsed !== undefined
      && classification.kind === 'client-command'
      && classification.source === 'tui'
      && SESSIONLESS_COMMANDS.has(parsed.name)
    // §1C-7: the delivery gate consumes the SAME classification — every
    // Client command (TUI or extension) takes the local-command placeholder
    // (never steer), skill invocations and ordinary submissions follow the
    // busy queue/steer policy, Host commands ride the command path. A Host
    // -origin name that does not claim this line is an ORDINARY submission
    // (hostNameReserved), so an argued `/export foo` keeps the ordinary
    // prompt policy everywhere.
    const tuiLocalLine = classification.kind === 'client-command'
    // The submission's effective delivery mode — resolved ONCE, here at
    // the boundary (web ComposerSubmissionPolicy parity, DSH
    // 0.1.6): an idle agent queues, plain Enter takes the
    // preference, the accelerated chord takes its OPPOSITE, and the
    // explicit queue action always queues. The resolved mode rides into
    // the command plane (dispatchViaSession → withDelivery → the TUI skill
    // delivery), which never re-derives it from the persisted preference —
    // a one-shot gesture does not survive in settings. Commands that own
    // their own busy semantics (Host commands, client commands) ignore it.
    // A TUI-local line never consults the busy-Enter preference (the
    // resolver returns the local placeholder FIRST). Do not read the settings
    // document for it: a document that throws must reach the command's OWN
    // degraded result (e.g. /keybindings conflicts reports the live runtime
    // records) instead of failing the submission before the handler runs.
    const needsBusyEnter = parsed === undefined
      || (parsed.name === 'skill' && (parsed.rawInput?.trim() ?? '') !== '')
      || !tuiLocalLine
    const delivery: SubmitDelivery = request === 'explicit-queue'
      ? 'queue'
      : resolveSubmitDelivery(parsed, deps.liveAgent()?.status === 'running', request, needsBusyEnter ? deps.tuiSettings?.get().busyEnter : undefined, tuiLocalLine)
    // NAMESPACE ORDER (DSH client command contribution parity):
    //   1. host command claim (the closed host catalog always wins);
    //   2. client command contribution (client-owned behavior);
    //   3. TUI-owned sessionless command;
    //   4. agent-facing input (steer / prompt).
    //
    // 1. HOST AUTHORITY: a line the CURRENT effective host catalog CLAIMS
    // is a host command — a client contribution can never shadow it
    // (upstream: candidate synthesis fails loud, never shadows; the host
    // handler decides the busy outcome). The claim belongs to the LINE, not
    // to the name: a `leadingInput` descriptor claims its argued line
    // (`/goal ship`), an execute-kind one claims the bare token only, so
    // `/compact extra` is an ordinary submission (upstream `matchEnter`
    // parity). TUI-owned LOCAL_COMMANDS execute through their own surface
    // and are excluded here; a TUI skill wrapper is agent-facing input
    // (also excluded from the claim). A claimed command the real session
    // then lacks is consumed by the advertised-miss gate inside
    // dispatchViaSession — never a plain model message.
    if (classification.kind === 'host-command') {
      // A genuine Host command runs through the command plane: its draft
      // disposition (restored/suppressed/consumed) is the command outcome's
      // own contract — the hold never applies.
      settleHoldForLegacyRoute()
      dispatchViaSession(text, persistHistory, delivery)
      return
    }
    // 2. CLIENT-OWNED command contribution: its behavior lives entirely on
    // the client, so it executes locally and never steers — the namespace
    // decision is NOT the generic sessionless branch's to make. A
    // contribution is a slash-MENU entry, so it claims the BARE `/name`
    // token only (DSH `matchEnter`: `if (!bare) return undefined`): an argued
    // line (`/deploy explain`) is an ordinary submission, and the handler
    // never runs for it. A name the host catalog RESOLVES is host territory
    // in both states, so a contribution never runs for such a line either.
    // `sessionless` decides whether it may run before a session exists:
    // true runs immediately (no session is created); false (default)
    // resolves/creates the session FIRST — the host command surface is
    // session-keyed — and then runs the handler. A LIVE skill wrapper is
    // TUI-owned agent-facing input and outranks a contribution of the same
    // name (the contribution may have been registered before the skill
    // catalog loaded).
    // §1C-7: the contribution gate consumes the SAME classification — only
    // the classifier's client-command(extension) family routes here (a
    // genuine Host-origin name, claimed or merely reserved, and a live
    // skill wrapper already outranked it inside the classifier; a TUI-owned
    // registration is the TUI branch below, never this one).
    const contribution = parsed === undefined
      || !(classification.kind === 'client-command' && classification.source === 'extension')
      ? undefined
      : deps.extensions.findContribution(parsed.name)
    if (parsed !== undefined && contribution !== undefined) {
      // A client contribution executes its own local handler: the command
      // contract owns the draft. (The deferred re-dispatch below may still
      // land in `dispatchViaSession` as an ordinary queue prompt, but that
      // decision happens after `ensureSession` against the FINAL catalog —
      // the hold cannot survive there, so it settles as a command here.)
      settleHoldForLegacyRoute()
      if (contribution.sessionless) {
        runLocalCommand(parsed, text, persistHistory, delivery, undefined)
        return
      }
      if (deps.liveAgent() !== undefined
        && deps.session.isFirstActivationPending?.() !== true
        && deps.session.isFirstOwnerDegraded?.() !== true) {
        runLocalCommand(parsed, text, persistHistory, delivery, deps.liveAgent()?.session.id)
        return
      }
      // The captured contribution is a PROVISIONAL authority: it is bound
      // here so the post-await resolution can never run a generation the
      // user did not submit (see the fence inside).
      const submitted = contribution
      // PR3-B §7.3 (round 10 F1): the ownership subject pinned at THIS
      // gesture's admission — the async restores below run after
      // `ensureSession`, so they share the two-fact stale-restore policy.
      const contributionSubject = deps.ownership.captureSubject()
      let contributionActivation = deps.session.capturePendingFirstActivation?.({ joinedByInput: true })
      runOwned('client command session', () => runReservedSubmit({
        // The submit-flow core's ordering contract. A contribution is only
        // ever invoked by its BARE token, so the line references no drafts
        // and this reservation pins nothing — it stays because the failure
        // path (restore the draft when the session cannot be created) is the
        // shared one. No await may precede it.
        reserve: (draft) => {
          const releasePin = pinDraftAttachments(draft, deps.drafts.images, deps.drafts.files)
          if (contributionActivation === undefined
            && deps.session.activateFirstSession !== undefined
            && (deps.liveAgent() === undefined || deps.session.isFirstOwnerDegraded?.() === true)) {
            contributionActivation = deps.session.activateFirstSession('input')
          }
          return releasePin
        },
        run: async () => {
          let resolvedSessionId: string | undefined
          if (contributionActivation !== undefined) {
            const settled = await contributionActivation.promise
            if (deps.isCleanedUp()) return
            if (settled.kind === 'superseded') {
              if (settled.reason !== 'lifecycle-aborted' && lifetimeOwnsSurface()) {
                restoreStaleDraft(text, contributionSubject)
                deps.app().notify(`/${parsed.name} was cancelled because the session changed — try again`, 'error')
              }
              return
            }
            if (settled.kind !== 'ready') {
              throw settled.kind === 'committed-not-ready'
                ? new Error(settled.message)
                : (settled.error instanceof Error ? settled.error : new Error(settled.message))
            }
            if (!deps.scope.isCurrent(settled.scope)) {
              if (lifetimeOwnsSurface()) {
                restoreStaleDraft(text, contributionSubject)
                deps.app().notify(`/${parsed.name} was cancelled because the session changed — try again`, 'error')
              }
              return
            }
            resolvedSessionId = settled.scope.sessionId
          } else {
            await deps.session.ensureSession()
            if (deps.isCleanedUp() || deps.liveAgent() === undefined) return
            resolvedSessionId = deps.liveAgent()?.session.id
          }
          // AUTHORITY RE-CHECK after the session exists (§1C-8): the
          // deferred start commits a session whose scoped catalog the
          // standing view could not see, and the skill catalog may load with
          // it. The SAME origin-aware classifier is re-run against the FINAL
          // catalog: a genuine Host-origin NAME (mirrors excluded) or a TUI
          // skill wrapper outranks the contribution decided before the
          // session existed. The delivery resolved before the session
          // existed, so it is a queue-mode submission: `dispatchViaSession`
          // delivers the line itself.
          if (deps.command.hostCatalogResolves(parsed.name) || deps.command.isSkillWrapperName(parsed.name) === true) {
            dispatchViaSession(text, persistHistory, delivery)
            return
          }
          // IDENTITY + GENERATION FENCE: the client handler runs only while
          // the EXACT registration the user submitted is still live. A
          // dispose + reload (HMR) is a NEW bridge record — possibly under
          // the same owner/id — and a vanished name must never fall through
          // `runLocalCommand`'s name-only lookup (which would either run
          // the new generation's handler or deliver the line to the MODEL).
          if (deps.extensions.findContribution(parsed.name) !== submitted) {
            // Reached AFTER `await ensureSession`: the owner may have been
            // replaced AND the lifetime may have ended meanwhile — the
            // lifetime fence precedes the shared policy (round 11), and the
            // restore comes FIRST so the notice follows its REAL outcome.
            if (!lifetimeOwnsSurface()) return
            const restored = restoreStaleDraft(text, contributionSubject)
            deps.app().notify(restored === 'dropped'
              ? `/${parsed.name} is no longer available — the draft was cleared by the switch`
              : `/${parsed.name} is no longer available — the draft was restored, submit it again`, 'error')
            return
          }
          runLocalCommand(parsed, text, persistHistory, delivery, resolvedSessionId)
        },
        // PR3-B §7.3 (round 10 F1): same async-restore class as the Host
        // command flow above; the lifetime fence precedes it (round 11).
        restore: (draft) => {
          if (lifetimeOwnsSurface()) restoreStaleDraft(draft, contributionSubject)
        },
      }, text), {
        diag: deps.diag,
        sessionId: () => deps.liveAgent()?.session.id,
        onError: (error) => {
          if (deps.isCleanedUp()) return
          // The flow restored the editor BEFORE the reservation released;
          // this sink only notifies (never a second restore).
          deps.app().notify(safeErrorMessage(error), 'error')
        },
      })
      return
    }
    // 3. A recognized TUI-owned sessionless command: its history row is
    // sessionless — it must NEVER appear in Current session, whether or not
    // a session exists. Without a live agent it runs locally (and creates
    // none); with a live agent it dispatches through the session's command
    // service, but the persist closure still supplies undefined.
    // §1C-7: the sessionless LOCAL route (see `isSessionless`: the TUI
    // client-command family, LIVE-registry-derived, intersected with the
    // sessionless name set). Its delivery stays `queue`, so falling through can
    // never steer it.
    if (parsed !== undefined && isSessionless) {
      // The sessionless TUI command family runs its own local surface.
      settleHoldForLegacyRoute()
      const firstActivationPending = deps.session.isFirstActivationPending?.() === true
      // RBS-2: immediate controls (/exit, /quit, /reload-client) and explicit
      // session navigation (/new, /sessions, /resume, /search) bypass
      // first-activation waiting even if commit C just published the owner and
      // hydrate/catalog are still pending. /fork and /rewind require a real
      // source Session and must NOT bypass to a sessionless route.
      const bypassNavOnActivation = SESSION_NAVIGATION_COMMANDS.has(parsed.name)
        && parsed.name !== 'fork'
        && parsed.name !== 'rewind'
      if (firstActivationPending
        && (IMMEDIATE_SESSIONLESS_COMMANDS.has(parsed.name) || bypassNavOnActivation)) {
        runLocalCommand(parsed, text, persistHistory, delivery, undefined)
        return
      }
      // Global / Client-local sessionless commands (e.g. /keybindings,
      // /settings, /plugins, /web, /acp, /schedule, /login, /logout, /reload)
      // open immediately without waiting for first-session activation;
      // session-dependent controls (/model, /preset, /queue, /fork, /rewind)
      // bind to the in-flight activation's exact settlement.
      const sessionDependentOnActivation = parsed.name === 'model'
        || parsed.name === 'preset'
        || parsed.name === 'queue'
        || parsed.name === 'fork'
        || parsed.name === 'rewind'
      if (firstActivationPending && !sessionDependentOnActivation) {
        runLocalCommand(parsed, text, persistHistory, delivery, undefined)
        return
      }
      if (firstActivationPending && sessionDependentOnActivation) {
        const pendingActivation = deps.session.capturePendingFirstActivation?.()
        if (pendingActivation !== undefined) {
          runOwned('activation-fenced session command', async () => {
            const settled = await pendingActivation.promise
            if (deps.isCleanedUp()) return
            if (settled.kind === 'ready') {
              if (!deps.scope.isCurrent(settled.scope)) {
                deps.app().notify(`/${parsed.name} was cancelled because the session changed — try again`, 'error')
                return
              }
              dispatchViaSession(text, () => persistHistory(undefined), delivery)
              return
            }
            if (settled.kind === 'superseded') {
              if (settled.reason !== 'lifecycle-aborted') {
                deps.app().notify(`/${parsed.name} was cancelled because the session changed — try again`, 'error')
              }
              return
            }
            if (settled.kind === 'committed-not-ready') {
              deps.app().notify(settled.message, 'error')
              return
            }
            // Activation failed before a live owner existed. A PROVEN
            // pre-dispatch `refused` may fall back to /model's legitimate
            // sessionless default capability; `/preset` keeps its existing
            // policy. An `unknown` or `published-error` create settlement is
            // NOT proof that no Session exists: a sessionless Save-default
            // could durably overwrite the global default behind an uncertain
            // create, so /model refuses with the activation's own message
            // instead of degrading.
            const modelSessionlessFallback = settled.kind === 'refused' && parsed.name === 'model'
            const presetSessionlessFallback = parsed.name === 'preset'
            if (deps.liveAgent() === undefined && (modelSessionlessFallback || presetSessionlessFallback)) {
              runLocalCommand(parsed, text, persistHistory, delivery, undefined)
              return
            }
            deps.app().notify(settled.message, 'error')
          }, {
            diag: deps.diag,
            sessionId: () => deps.liveAgent()?.session.id,
          })
          return
        }
      }
      const routeSessionless = (): void => {
        if (deps.liveAgent() === undefined) {
          runLocalCommand(parsed, text, persistHistory, delivery, undefined)
        } else {
          dispatchViaSession(text, () => persistHistory(undefined), delivery)
        }
      }
      if (deps.liveAgent() === undefined
        && deps.ownership.transitionPending()
        && !IMMEDIATE_SESSIONLESS_COMMANDS.has(parsed.name)
        && !SESSION_NAVIGATION_COMMANDS.has(parsed.name)) {
        runOwned('transition-fenced sessionless command', async () => {
          await deps.ownership.awaitTransitionSettled()
          if (deps.isCleanedUp()) return
          routeSessionless()
        }, {
          diag: deps.diag,
          sessionId: () => deps.liveAgent()?.session.id,
        })
        return
      }
      routeSessionless()
      return
    }
    // Busy-Enter policy (web parity): agent-facing input steers into the
    // running turn under the resolved 'steer' mode — plain prompts AND
    // non-local commands. The per-skill slash commands steer as the
    // `/name` line the host's pre-step listener (dsh-tool-skill)
    // recognizes — exactly like the web's `session.prompt`, which has no
    // command-execution wire for skills. TUI-owned LOCAL commands
    // (/status, /settings, ...) always execute directly; plugin-declared
    // local commands (M5 CommandBridge) join the same set; `!` shells and
    // sessionless commands returned before this gate.
    if (delivery === 'steer') {
      // Skill delivery belongs to loadSkill in BOTH modes: it builds the
      // NORMALIZED `/<name> <args>` line (the harness gesture recognizes
      // the skill's own slash name — the raw `/skill <name>` form would
      // never match, review finding 2), steers it with this delivery, and
      // injects the body when the host's pre-step listener does not.
      // Image placeholders ride the line untouched; the history row is
      // written by the dispatch AFTER the session exists (the
      // deferred-start gate), with the FINAL session id.
      // §1C-5 (whole-PR F2): the skill-delivery route consumes the semantic
      // family, never the raw predicate alone. A genuine Host name that does
      // NOT claim this argued line is an ORDINARY submission, so it takes the
      // ordinary steer path even while a live skill wrapper shares its name.
      const skillLine = deps.command.isSkillInvocation(parsed, text)
        && (parsed === undefined || deps.command.hostCatalogResolves(parsed.name) === false)
      if (skillLine) {
        dispatchViaSession(text, persistHistory, delivery, holdOf(openedHold))
        return
      }
      steerNow(text, true, persistHistory, holdOf(openedHold))
      return
    }
    dispatchViaSession(text, persistHistory, delivery, holdOf(openedHold))
  }

  const dequeue = (): void => {
      // Alt+↑: on the main surface, run the TUI-only recall-all extension:
      // remove every semantic `queued` occurrence and pull its content back
      // into the editor draft. The gesture is disabled in every viewer so it
      // cannot mutate a hidden main or child queue. The submission runtime
      // owns the ordered removal + recalled-draft settlement; the runner
      // supplies the narrow queue/TUI hooks.
      pullBackQueue({
        isDisposed: () => deps.isCleanedUp(),
        isViewing: () => deps.viewer.isViewing(),
        currentAgent: () => deps.liveAgent(),
        captureOwnerToken: () => deps.ownership.captureSubject(),
        isOwnerTokenCurrent: (token) => deps.captureMatches(token as SessionSubject | undefined),
        requireLiveScope: deps.scope.requireLive,
        readPullableQueue: (sessionId) => {
          const pending = deps.backend.pendingInputReader.snapshot(sessionId)
          if (pending === undefined) return undefined
          return pending.items
            .filter(item => item.placement === 'queued')
            .map(item => ({
              id: item.id,
              content: item.content,
              ...(item.rpcId === undefined ? {} : { rpcId: item.rpcId }),
            }))
        },
        isTransitionPending: () => deps.ownership.transitionPending(),
        withWriter: (scope, task) => deps.submissionRuntime.withWriter(scope, task),
        updateQueue: (sessionId, messageId, operation) =>
          deps.backend.sessionWriter.updateQueue(sessionId, messageId, operation),
        deferQueueRecall: (recall) => deps.submissionRuntime.deferQueueRecall(recall),
        stageRecalledImage: (attachment) => {
          const ref = attachment as ImageAttachmentRefLike
          const draft = deps.drafts.images.add({
            mediaType: ref.mediaType,
            width: ref.width,
            height: ref.height,
            ...(ref.name !== undefined ? { name: ref.name } : {}),
            source: { type: 'recalled' },
            recalledRef: ref,
          })
          return { id: draft.id, placeholder: draft.placeholder }
        },
        discardStagedDraft: (kind, id) => {
          if (kind === 'image') deps.drafts.images.remove(id)
          else deps.drafts.files.remove(id)
        },
        pinRecalledDrafts: (text) => pinDraftAttachments(text, deps.drafts.images, deps.drafts.files),
        dismissLocalSubmission: (rpcId) => settleLocalSubmission(rpcId),
        readDraft: () => deps.app().getDraft(),
        writeDraft: (text) => deps.app().setDraft(text),
        notify: (message, kind) => deps.app().notify(message, kind),
        refreshPendingInput: () => deps.surface.refreshPendingInput(),
        diag: deps.diag,
        beginClientWrite: beginUnsettledClientWrite,
      })
    }


  const submit = (text: string, request: ComposerSubmitRequest = 'enter', scopeToken?: number): void =>
    dispatchUserInput(text, request, scopeToken)

  /**
   * PR2: the renderers' SYNCHRONOUS submit admission. The caller (PiTui's
   * `onMaySubmit`, TSP's `submitComposerDraft`) invokes this BEFORE any
   * draft/undo mutation and MUST honor the verdict:
   *
   * - `'held'` — the line is an ordinary prompt of the live composer. The
   *   attempt is registered, the submission dispatch has STARTED inside this
   *   call, and the renderer keeps its document frozen (the `holdSubmission`
   *   renderer seam fires below) until the application settles the attempt.
   *   The caller must NOT run its legacy submit path.
   * - `'legacy'` — the line belongs to a command/shell/local route. The
   *   caller runs its EXISTING pre-clear path unchanged; the application
   *   never opened an attempt.
   * - `'refused'` — the gesture is a no-op (empty wire form, or a submission
   *   attempt is already sending). Nothing was persisted, cleared or
   *   dispatched; the caller consumes the gesture silently.
   *
   * The prediction below is the SAME classification family the dispatch runs
   * (a plain line, an argued non-invocation, a skill-delivery steer); a
   * mis-prediction self-corrects inside `dispatchUserInput`, which settles a
   * stray hold at every command/shell/local landing before the draft changes
   * hands.
   */
  const beginComposerSubmission = (
    text: string,
    request: ComposerSubmitRequest | 'steer' = 'enter',
    scopeToken?: number,
  ): 'held' | 'legacy' | 'refused' => {
    // A live attempt owns the composer: a second submit gesture is refused
    // (no re-dispatch, no history, no echo). This is the single-flight gate
    // of the live editor — the queue itself is untouched.
    if (deps.isCleanedUp()) return 'refused'
    if (composerHoldActive()) return 'refused'
    // A composition whose renderer cannot present a held submission (no
    // hold/settle on the composer port) keeps the pre-PR2 clear-first path.
    if (deps.app().holdSubmission === undefined || deps.app().settleSubmission === undefined) return 'legacy'
    // A pasted image path still being attached keeps its own fail-closed gate:
    // the legacy path restores the text and explains the refusal.
    if (deps.pendingPastedPath?.(text) === true) return 'legacy'
    // The empty wire form is the dispatch's own silent no-op — EXCEPT for the
    // Ctrl+S steer gesture, whose empty draft IS the queue sweep (a legacy
    // bulk affordance that opens no composer attempt).
    if (text.trim() === '' && !draftHasAttachments(text, deps.drafts.images, deps.drafts.files)) {
      return request === 'steer' ? 'legacy' : 'refused'
    }
    // The routes whose draft lifecycle is NOT the composer's (plain `exit`,
    // the read-only viewer guard, `!`/`!!` shells) keep their legacy
    // pre-clear contract.
    if (isPlainExitPrompt(text) || deps.viewer.isViewing() || text.startsWith('!')) {
      return 'legacy'
    }
    // The command families: a genuine Host command line, a Client command
    // (TUI builtin, extension contribution), and the sessionless local
    // route. The classification mirrors `dispatchUserInput`'s own inputs
    // (the live catalog claims, the skill-first rule, the wrapper
    // precedence); an ordinary slash NON-invocation (`/export foo`) and a
    // skill-delivery steer predict as ordinary prompts.
    const parsed = parseCommand(text)
    if (parsed !== undefined) {
      const skillInvocation = deps.command.isSkillInvocation(parsed, text)
      const classification = classifyCommandLine({
        hostOriginClaim: deps.command.hostOriginClaimOf(parsed),
        tuiCommand: parsed !== undefined && !skillInvocation && deps.command.clientClaimsLine(parsed),
        extensionCommand: parsed !== undefined
          && !skillInvocation
          && isBareCommandLine(parsed)
          && deps.command.isSkillWrapperName(parsed.name) !== true
          && deps.extensions.findContribution(parsed.name) !== undefined,
        skillInvocation,
      })
      // Skills are agent-facing INPUT, but their delivery belongs to
      // loadSkill's own command contract (§5: slash/skill keep their own
      // permission and delivery boundary) — never the Composer acceptance
      // transaction. The SHARED classifier is the authority: a Host line the
      // genuine catalog does NOT claim stays an ordinary submission even when a
      // same-named live Skill Wrapper also exists (the Host-name priority is
      // the dispatch's own rule). Never re-decide from the raw skill flag.
      if (classification.kind === 'host-command'
        || classification.kind === 'client-command'
        || classification.kind === 'skill-invocation') {
        return 'legacy'
      }
    }
    // An ordinary prompt: register the attempt, freeze the renderer, and
    // start the dispatch INSIDE this call (the renderers must never re-run
    // their legacy submit for a held line).
    const hold = openComposerHold(text)
    if (hold === undefined) return 'refused'
    deps.app().holdSubmission?.(hold.id)
    if (request === 'steer') {
      // The Ctrl+S / steer-draft gesture: the SAME attempt gate, delivered
      // through the draft-steer path (the queue sweep occurrences never
      // settle the composer). The draft stays; the renderer already
      // consumed nothing.
      steerNow(text, false, makeSteerPersist(text), holdOf(hold))
      return 'held'
    }
    dispatchUserInput(text, request, scopeToken, hold)
    // A route inside the dispatch may have consumed the line through its own
    // contract and settled the hold already (command fallbacks, refusals);
    // a still-sending hold is the expected ordinary-prompt outcome.
    return 'held'
  }
  /**
   * The surface steer entry (Ctrl+S / steer-draft): snapshot the persist facts
   * BEFORE the draft is consumed, then steer the draft only (explicitly queued
   * messages stay queued until an empty-draft sweep).
   */
  const steerDraft = (text: string, options?: { readonly consumeDraft?: boolean }): void => {
    // The same fail-closed gate, BEFORE the persist facts are consumed and
    // before any queue/inbox write.
    if (deps.pendingPastedPath?.(text) === true) {
      deps.app().setEditorText(mergeDraft(deps.app().getDraft(), text))
      deps.app().notify(PASTE_PENDING_NOTICE, 'info')
      return
    }
    const persist = makeSteerPersist(text)
    // The editor is cleared ONLY when the caller asks this owner to consume the
    // draft — and only AFTER the persist facts are snapshotted (timestamp +
    // attachment state), which is the order the steered-history row relies on.
    // TuiApp's own Ctrl+S path already cleared and notified before `onSteer`, so
    // clearing again there would only add a second editor revision/render.
    if (options?.consumeDraft === true) deps.app().setDraft('')
    steerNow(text, false, persist)
  }
  /** Abort the local shell + interrupt the live Agent (Esc / cancel-activity). */
  const abortLocalShell = (): void => deps.shell.interrupt()
  /** A single idle Escape is consumed only when a real user-shell run can be cancelled. */
  const cancelLocalShellIfRunning = (): boolean => deps.shell.cancelRun()
  /** Prepare one outgoing message through the shared image/draft pipeline.
   *  The Direct branch samples the Client-local request zone HERE, once per
   *  human submit at the send point (never cached, never the Host's zone): it
   *  rides the durable user-message source the Host's time-context reader
   *  consumes. A Remote selection samples nothing — the official
   *  `SessionFace.prompt()` owns that request field. `async` keeps the declared
   *  Promise contract for the sampling throw (a refusal is a rejection, never a
   *  synchronous throw from a Promise-returning entry). */
  const prepareMessage = async (text: string, requestId: string): Promise<unknown> =>
    deps.prepareTransport !== undefined
      ? deps.prepareTransport(text, requestId)
      : prepareUserMessage(text, deps.drafts.images, submitDeps, { requestId, clientTimeZone: clientTimeZone() })

  return {
    submit,
    beginComposerSubmission,
    composerHoldActive: () => composerHold !== undefined && composerHold.phase === 'sending',
    steer: steerDraft,
    ownsComposerHold: (requestId: string) => composerHoldActive()
      && composerHold?.submissionRequestId === requestId,
    restoreSubmissionDraft: (text, ownerRequestId, originSubject) =>
      restoreSubmissionDraft(text, ownerRequestId, originSubject as SessionSubject | undefined),
    replayDeferredDraftRestores: flushDeferredDraftRestores,
    restoreStaleDraftIntoEditor: (text, capturedSubject, ownerRequestId) =>
      restoreStaleDraft(text, capturedSubject as SessionSubject | undefined, ownerRequestId),
    dequeue,
    abortLocalShell,
    cancelLocalShellIfRunning,
    withShellWriterSection,
    withWriterSection,
    settleLocalSubmitAck: (reason, options) => settleLocalSubmitAck(reason, options),
    resetSubmitLatency: () => submitLatencyTracker.reset(),
    clearPending: () => {
      pendingSubmissions.clear()
      // A session SWITCH retires a live hold whose pinned owner was genuinely
      // replaced (its attempt can only settle its own resources from here on).
      // The FIRST prompt's deferred-start publication ADOPTS the hold instead:
      // its subject did not exist when the attempt opened, so the new Session
      // is the one that gesture created.
      if (composerHold !== undefined && composerHold.phase === 'sending'
        && composerHold.subject !== undefined && deps.ownerWasReplaced(composerHold.subject)) {
        retireComposerHold('disposed')
      }
    },
    markLatency: (sessionId, phase) => { submitLatencyTracker.mark(sessionId, phase) },
    observeDurable: (rpcId) => pendingSubmissions.observeDurable(rpcId),
    snapshotEchoes: (sessionId) => submissionPresentation.snapshot(sessionId),
    prepareDeps: () => submitDeps,
    beginLocalSubmission: ({ requestId, text, mode, running, sessionId, generation, ackToken }) =>
      installLocalEcho(requestId, text, submissionPlacement(mode, running), sessionId, generation, ackToken),
    settleLocalSubmission: (requestId) => settleLocalSubmission(requestId),
    observeDirectHostEvent: (event, sessionId) => observeDirectHostEvent(event, sessionId),
    markDispatch: (sessionId) => { submitLatencyTracker.mark(sessionId, 'dispatch') },
    prepareMessage,
    hasUnsettledClientWrite: () => unsettledClientWrites > 0 || deps.submissionRuntime.hasUnsettledClientWrite(),
    beginClientWrite: () => beginUnsettledClientWrite(),
  }
}
