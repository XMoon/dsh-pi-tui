/**
 * The Session Browser archive and pin action owner (SB-3 / SB-4A).
 *
 * One gesture = ONE dispatch. The owner captures the painted target's
 * observation revision, re-proves it synchronously, applies the current-A
 * unresolved-content pre-check for archive, dispatches the ONE official
 * mutation and reports its outcome. It never writes a second archive/pin
 * store: the Client-root observation remains the only local metadata fact,
 * and the Host reply is reported as THIS operation's result, never as a
 * registry readback.
 *
 * A typed active refusal is the ONLY path that offers a second, explicitly
 * confirmed `stopActivity: true` call. Cancel/Back dispatch nothing.
 *
 * @module @xmoon76/dsh-pi-tui/app/command/session-archive-action
 */

import type { Diag } from '../../runtime/process/diagnostics.ts'
import type {
  SessionArchiveActivity,
  SessionArchiveMutationPort,
  SessionArchiveMutationResult,
  SessionPinMutationResult,
} from '../../runtime/session-archive-mutation-port.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'
import type { SelectedForkResult } from '../session/runtime.ts'
import type { WorkspaceArchiveObservation } from '../session/workspace-archive-observation.ts'
import type {
  SelectedSessionTitleAdmission,
  SelectedSessionTitleAuthority,
  SelectedSessionTitleFormat,
  SelectedSessionTitleOutcome,
  SelectedSessionTitlePort,
} from '../../runtime/selected-session-title-port.ts'

/** The exact painted row a gesture addressed. `viewRevision` is the
 *  observation revision that painted it; a newer accepted view makes the
 *  gesture stale (zero dispatch). */
export interface SessionArchiveTarget {
  readonly sessionId: string
  readonly viewRevision: number
}

/** The exact painted row a selected Session Fork gesture addressed. */
export interface SessionForkTarget extends SessionArchiveTarget {
  readonly formatStatus?: SelectedSessionTitleFormat
  /** The painted surface provenance used for the accepted-row lookup. */
  readonly origin?: 'list' | 'search-results'
}

/** The renderer/read-owner's live proof of the ORIGINAL Fork gesture. */
export type SessionForkLiveAdmission = () => boolean

/** The exact painted row a Rename gesture addressed. */
export interface SessionRenameTarget extends SessionArchiveTarget {
  readonly formatStatus?: SelectedSessionTitleFormat
  /** The painted surface the target came from; the read owner uses it to bind
   *  the original roster/Search row, never to route the write. */
  readonly origin?: 'list' | 'search-results'
}

/** One immutable, opaque original edit intent presented to the UI. It is a
 *  unique token only: no Host Agent/binding or mutable target field crosses
 *  the TUI boundary. The owner keeps the actual target/current/authority
 *  witness in its WeakMap keyed by this object. */
export interface SessionRenameIntent {
  readonly kind: 'selected-session-rename-intent'
}

/** The owner-private witness behind one intent token. It stays in the app/
 *  runtime layer and is handed only to the composition's current-writer
 *  closure or the backend adapter. */
export interface SessionRenameStoredIntent {
  readonly target: SessionRenameTarget
  readonly current: boolean
  readonly authority: SelectedSessionTitleAuthority
}

/** A presenter/read-owner's live proof of the ORIGINAL edit gesture. It is
 *  local to this composition, never crosses into a Host or wire contract. */
export type SessionRenameLiveAdmission = () => boolean

/** The pre-editor admission of one selected Rename gesture. */
export type SessionRenameAdmissionOutcome =
  | { readonly kind: 'editable'; readonly intent: SessionRenameIntent }
  | { readonly kind: 'open-required'; readonly notice: string }
  | { readonly kind: 'stale' }
  | { readonly kind: 'unavailable'; readonly notice: string }
  | { readonly kind: 'busy'; readonly notice: string }

/** The terminal answer of one selected Rename gesture. */
export type SessionRenameActionOutcome =
  | { readonly kind: 'renamed'; readonly title: string; readonly notice: string }
  | { readonly kind: 'open-required'; readonly notice: string }
  | { readonly kind: 'stale' }
  | { readonly kind: 'unavailable'; readonly notice: string }
  | { readonly kind: 'refused'; readonly notice: string }
  | { readonly kind: 'indeterminate'; readonly notice: string }
  | { readonly kind: 'committed-with-cleanup-issue'; readonly title: string; readonly notice: string }
  | { readonly kind: 'busy'; readonly notice: string }

/** The terminal answer of one selected Session Fork gesture. The canonical
 *  child id is carried on every PUBLISHED outcome, independent of whether the
 *  original Actions page is still alive. */
export type SessionForkActionOutcome =
  | { readonly kind: 'forked'; readonly sessionId: string; readonly notice: string }
  | { readonly kind: 'published-with-error'; readonly sessionId: string; readonly notice: string }
  | { readonly kind: 'refused'; readonly notice: string }
  | { readonly kind: 'indeterminate'; readonly notice: string }
  | { readonly kind: 'unavailable'; readonly notice: string }
  | { readonly kind: 'stale' }
  | { readonly kind: 'busy'; readonly notice: string }

/** The terminal answer of one archive/unarchive gesture. */
export type SessionArchiveActionOutcome =
  | { readonly kind: 'archived'; readonly stopRequested: boolean; readonly notice: string }
  | { readonly kind: 'unarchived'; readonly notice: string }
  | { readonly kind: 'pinned'; readonly notice: string }
  | { readonly kind: 'unpinned'; readonly notice: string }
  /** A typed active refusal: the caller may now present the danger
   *  confirmation and, only if the user explicitly confirms, call
   *  {@link SessionArchiveActionOwner.confirmStop}. */
  | { readonly kind: 'needs-confirmation'; readonly activity: readonly SessionArchiveActivity[] }
  /** The current Session still owns unresolved local content (§2.4): nothing
   *  was dispatched and the caller returns to its own seat. */
  | { readonly kind: 'blocked-draft'; readonly notice: string }
  /** The painted target/view changed before dispatch: nothing was dispatched. */
  | { readonly kind: 'stale' }
  /** The local archive view cannot prove the target state (or the mutation
   *  capability is absent): nothing was dispatched. */
  | { readonly kind: 'unavailable'; readonly notice: string }
  /** A proved refusal: nothing was written. */
  | { readonly kind: 'refused'; readonly notice: string }
  /** The mutation was dispatched but its durable result is unprovable. */
  | { readonly kind: 'indeterminate'; readonly notice: string }
  /** This Session already has an archive-family mutation in flight. The
   *  second entry dispatches nothing and joins no operation. */
  | { readonly kind: 'busy'; readonly notice: string }

/** The notices the ONE notice sink receives. These are operation results, not
 *  registry facts. */
export const SESSION_ARCHIVED_NOTICE = 'Session archived'
export const SESSION_ARCHIVE_STOP_REQUESTED_NOTICE = 'Archived · Stop requested'
export const SESSION_UNARCHIVED_NOTICE = 'Session unarchived'
export const SESSION_ARCHIVE_UNKNOWN_NOTICE = 'Archive outcome unknown'
export const SESSION_PINNED_NOTICE = 'Session pinned'
export const SESSION_UNPINNED_NOTICE = 'Session unpinned'
export const SESSION_PIN_UNKNOWN_NOTICE = 'Pin outcome unknown'
export const SESSION_UNPIN_UNKNOWN_NOTICE = 'Unpin outcome unknown'
/** Direct's fixed capability limit: the actual current Session must be left
 *  explicitly; no second retirement or mutation path is created for it. */
export const SESSION_ARCHIVE_DIRECT_CURRENT_NOTICE = 'Leave the current session before archiving (Direct mode)'
export const SESSION_ARCHIVE_STATE_UNKNOWN_NOTICE = 'Archive unavailable — Session archive state is unknown'
/** A human answer/approval reached its commit latch after the archive fact
 *  changed. It is never sent and never settles the official request. */
export const SESSION_ARCHIVE_ANSWER_REFUSED_NOTICE =
  'Answer not sent — the Session is archived or its archive state is unknown'
export const SESSION_ARCHIVE_UNAVAILABLE_NOTICE = 'Archive unavailable'
export const SESSION_ARCHIVE_BUSY_NOTICE = 'Archive operation already in progress'
export const SESSION_ARCHIVE_RESOLVE_DRAFT_NOTICE = 'Archived · resolve draft'
export const SESSION_PIN_STATE_UNKNOWN_NOTICE = 'Workspace state unavailable'
export const SESSION_PIN_BUSY_NOTICE = 'Session action already in progress'
export const SESSION_PIN_UNAVAILABLE_NOTICE = 'Pin unavailable'
export const SESSION_RENAMED_NOTICE = 'Session renamed'
export const SESSION_RENAME_BUSY_NOTICE = 'Session action already in progress'
export const SESSION_RENAME_UNAVAILABLE_NOTICE = 'Rename unavailable'
export const SESSION_RENAME_UNKNOWN_NOTICE = 'Rename outcome unknown — do not retry automatically'
export const SESSION_RENAME_MIGRATION_NOTICE = 'Rename unavailable — open this session to complete migration'
export const SESSION_RENAMED_CLEANUP_NOTICE = 'Session renamed · cleanup issue'
export const SESSION_RENAME_TITLE_UNAVAILABLE_NOTICE = 'Title unavailable — wait for Session details'
export const SESSION_FORK_BUSY_NOTICE = 'Session action already in progress'
export const SESSION_FORK_UNAVAILABLE_NOTICE = 'Fork unavailable'
export const SESSION_FORK_MIGRATION_NOTICE = 'Fork unavailable — open this session to complete migration'
export const SESSION_FORK_UNKNOWN_NOTICE = 'Fork outcome unknown — refresh before any new operation'

/** The narrow dependencies of the action owner (no Browser/TUI coupling). */
export interface SessionArchiveActionDeps {
  /** The official mutation seam; absent in a composition that cannot prove it
   *  (the action then stays unavailable and dispatches nothing). */
  readonly mutation: SessionArchiveMutationPort | undefined
  /** The ONE Client-root archive/membership observation. */
  readonly observation: WorkspaceArchiveObservation
  /** The §2.4 unresolved-content read for the current Session: draft length,
   *  staged image/file stores (undo retention included) and an unsettled
   *  pending queue recall. Read synchronously at dispatch. */
  readonly hasUnresolvedContent: (sessionId: string) => boolean
  readonly currentSessionId: () => string | undefined
  /** SB-4B: the narrow non-current acquisition/write capability. */
  readonly selectedTitle?: SelectedSessionTitlePort
  /** SB-4B: read-only CURRENT admission; the composition combines the
   *  backend witness with the exact live Session scope. */
  readonly admitCurrent?: (sessionId: string) => SelectedSessionTitleAdmission
  /** SB-4B: the CURRENT owner's write closure. It enters the existing
   *  `withWriter(scope)` admission and re-proves the ORIGINAL intent. */
  readonly currentRename?: (
    intent: SessionRenameStoredIntent,
    title: string,
    liveAdmission?: SessionRenameLiveAdmission,
  ) => Promise<SelectedSessionTitleOutcome>
  /** SB-4C: the ONE publication-only runtime operation. `canDispatch` is the
   *  combined original-gesture + live root-archive predicate read at the real
   *  Host dispatch cut. Absent = no Fork entry is painted. */
  readonly onForkSession?: (
    target: SessionForkTarget,
    canDispatch: () => boolean,
  ) => Promise<SelectedForkResult>
  readonly diag: Diag
}

/** The ONE archive action owner. */
export class SessionArchiveActionOwner {
  private readonly deps: SessionArchiveActionDeps
  /** One operation-lifetime admission per Session. A renderer's local pending
   *  flag is presentation; THIS set is the write admission shared by every
   *  entry (primary, menu, confirmation, TSP and PiTUI). It is cleared on the
   *  real settlement/rejection, so a legal follow-up after settlement still
   *  dispatches. */
  private readonly inFlight = new Set<string>()
  /** The actual original witness behind each opaque UI token. Weak keys mean
   *  a closed editor's token leaves no retained authority. */
  private readonly intents = new WeakMap<SessionRenameIntent, SessionRenameStoredIntent>()

  constructor(deps: SessionArchiveActionDeps) {
    this.deps = deps
  }

  /** Whether this composition can archive the ACTUAL current Session. */
  get archiveCurrentSupported(): boolean {
    return this.deps.mutation?.archiveCurrentSupported === true
  }

  /** Archive the exact painted target. A typed active refusal returns the
   *  danger-confirmation offer instead of retrying. */
  async archive(target: SessionArchiveTarget): Promise<SessionArchiveActionOutcome> {
    const mutation = this.deps.mutation
    if (mutation === undefined) return { kind: 'unavailable', notice: SESSION_ARCHIVE_UNAVAILABLE_NOTICE }
    if (this.busy(target)) return { kind: 'busy', notice: SESSION_ARCHIVE_BUSY_NOTICE }
    if (this.stale(target)) return { kind: 'stale' }
    const state = this.deps.observation.archiveState(target.sessionId)
    if (state === 'unknown') return { kind: 'unavailable', notice: SESSION_ARCHIVE_STATE_UNKNOWN_NOTICE }
    if (state === 'archived') return { kind: 'stale' }
    if (!mutation.archiveCurrentSupported && this.deps.currentSessionId() === target.sessionId) {
      return { kind: 'refused', notice: SESSION_ARCHIVE_DIRECT_CURRENT_NOTICE }
    }
    if (this.deps.currentSessionId() === target.sessionId && this.deps.hasUnresolvedContent(target.sessionId)) {
      return { kind: 'blocked-draft', notice: SESSION_ARCHIVE_RESOLVE_DRAFT_NOTICE }
    }
    return this.dispatch(target, 'archive', () => mutation.archive(target.sessionId))
  }

  /** The explicitly confirmed Stop-and-Archive: ONE `stopActivity: true`
   *  dispatch for the SAME painted target. */
  async confirmStop(target: SessionArchiveTarget): Promise<SessionArchiveActionOutcome> {
    const mutation = this.deps.mutation
    if (mutation === undefined) return { kind: 'unavailable', notice: SESSION_ARCHIVE_UNAVAILABLE_NOTICE }
    if (this.busy(target)) return { kind: 'busy', notice: SESSION_ARCHIVE_BUSY_NOTICE }
    if (this.stale(target)) return { kind: 'stale' }
    if (this.deps.observation.archiveState(target.sessionId) !== 'current') return { kind: 'stale' }
    if (!mutation.archiveCurrentSupported && this.deps.currentSessionId() === target.sessionId) {
      return { kind: 'refused', notice: SESSION_ARCHIVE_DIRECT_CURRENT_NOTICE }
    }
    // The confirmation is the FINAL admission, not a registry-revision-only
    // authorization: the same current-A unresolved-content precheck used by
    // normal archive still holds at this later synchronous dispatch.
    if (this.deps.currentSessionId() === target.sessionId && this.deps.hasUnresolvedContent(target.sessionId)) {
      return { kind: 'blocked-draft', notice: SESSION_ARCHIVE_RESOLVE_DRAFT_NOTICE }
    }
    return this.dispatch(target, 'archive', () => mutation.archive(target.sessionId, { stopActivity: true }))
  }

  /** Restore one proven archived Session. */
  async unarchive(target: SessionArchiveTarget): Promise<SessionArchiveActionOutcome> {
    const mutation = this.deps.mutation
    if (mutation === undefined) return { kind: 'unavailable', notice: SESSION_ARCHIVE_UNAVAILABLE_NOTICE }
    if (this.busy(target)) return { kind: 'busy', notice: SESSION_ARCHIVE_BUSY_NOTICE }
    if (this.stale(target)) return { kind: 'stale' }
    if (this.deps.observation.archiveState(target.sessionId) !== 'archived') return { kind: 'stale' }
    return this.dispatch(target, 'unarchive', () => mutation.unarchive(target.sessionId))
  }

  /** Pin one painted Session the accepted view proved unarchived and unpinned.
   *  Pin never consults the current-A draft/active/writer state: it is a
   *  metadata write, not a stop, navigation or archive. */
  async pin(target: SessionArchiveTarget): Promise<SessionArchiveActionOutcome> {
    return this.pinVerb(target, 'pin')
  }

  /** Unpin one painted Session the accepted view proved pinned. */
  async unpin(target: SessionArchiveTarget): Promise<SessionArchiveActionOutcome> {
    return this.pinVerb(target, 'unpin')
  }

  /** Whether this composition has the ONE publication-only Fork operation. */
  get forkAvailable(): boolean {
    return this.deps.onForkSession !== undefined
  }

  /**
   * Fork the exact painted target (publication only). The owner captures the
   * ONE combined local admission — the caller's original gesture/seat/row
   * proof plus the live root archive fact — and hands it to the runtime, which
   * adds its own lifecycle/navigation currentness and reads the combined
   * predicate at the real Host dispatch cut. No current writer, source pin,
   * adoption or draft mutation is involved; the published child is parked by
   * the runtime exactly once.
   */
  async fork(
    target: SessionForkTarget,
    liveAdmission?: SessionForkLiveAdmission,
  ): Promise<SessionForkActionOutcome> {
    const run = this.deps.onForkSession
    if (run === undefined) return { kind: 'unavailable', notice: SESSION_FORK_UNAVAILABLE_NOTICE }
    if (this.busy(target)) return { kind: 'busy', notice: SESSION_FORK_BUSY_NOTICE }
    if (this.stale(target)) return { kind: 'stale' }
    const archive = this.deps.observation.archiveState(target.sessionId)
    if (archive === 'unknown') return { kind: 'unavailable', notice: SESSION_ARCHIVE_STATE_UNKNOWN_NOTICE }
    if (archive === 'archived') return { kind: 'stale' }
    if (target.formatStatus === 'migration-required') {
      return { kind: 'unavailable', notice: SESSION_FORK_MIGRATION_NOTICE }
    }
    // The ONE combined admission: the read owner/renderer's original
    // gesture/seat/row proof plus the live root archive fact. It is forwarded
    // unchanged to the runtime; no layer re-derives the same facts.
    const canDispatch = (): boolean =>
      (liveAdmission?.() ?? false)
      && this.deps.observation.archiveState(target.sessionId) === 'current'
    this.inFlight.add(target.sessionId)
    try {
      return this.settleFork(await run(target, canDispatch))
    } catch (error) {
      // A pre-dispatch failure may arrive after its renderer page was retired;
      // keep the real diagnostic at the shared owner even when no page can show
      // it, then let the renderer's own settlement rejection path decide.
      this.deps.diag.warn('selected fork failed before settlement', {
        sessionId: target.sessionId,
        error: safeErrorMessage(error),
      })
      throw error
    } finally {
      this.inFlight.delete(target.sessionId)
    }
  }

  private settleFork(result: SelectedForkResult): SessionForkActionOutcome {
    const { outcome } = result
    switch (outcome.kind) {
      case 'forked':
        return { kind: 'forked', sessionId: outcome.sessionId, notice: `Forked · ${outcome.sessionId}` }
      case 'published-with-error': {
        // The child is real: the id is always reported. The code separates the
        // existing workspace-attach partial from the selected-only title phase.
        this.deps.diag.warn('selected fork published with error', {
          sessionId: outcome.sessionId,
          code: outcome.error.code,
          error: outcome.error.message,
        })
        const titlePhase = outcome.error.code !== 'session/workspace-attach-failed'
        return {
          kind: 'published-with-error',
          sessionId: outcome.sessionId,
          notice: `Forked · ${outcome.sessionId} — ${titlePhase ? 'title adjustment failed/unknown' : 'workspace attach failed'}`,
        }
      }
      case 'rejected':
        this.deps.diag.warn('selected fork refused', { code: outcome.error.code, error: outcome.error.message })
        return { kind: 'refused', notice: `Not forked · ${outcome.error.message}` }
      case 'indeterminate':
        this.deps.diag.warn('selected fork outcome unknown', { error: outcome.error.message })
        return { kind: 'indeterminate', notice: SESSION_FORK_UNKNOWN_NOTICE }
      case 'unavailable':
        return { kind: 'unavailable', notice: outcome.message }
    }
  }

  /**
   * Pre-editor admission of the exact painted target. It performs no title
   * write or acquisition; the preceding renderer calls it before opening an
   * editor so a Direct cold target shows the Open-required notice instead of a
   * false writable editor. Save re-proves everything again.
   */
  /** Whether this composition has the ONE selected-title owner. A missing
   *  capability must paint no writable Rename entry at all. */
  get renameAvailable(): boolean {
    return this.deps.selectedTitle !== undefined
      && this.deps.currentRename !== undefined
      && this.deps.admitCurrent !== undefined
  }

  renameAdmission(target: SessionRenameTarget): SessionRenameAdmissionOutcome {
    if (this.busy(target)) return { kind: 'busy', notice: SESSION_RENAME_BUSY_NOTICE }
    if (this.stale(target)) return { kind: 'stale' }
    const archive = this.deps.observation.archiveState(target.sessionId)
    if (archive === 'unknown') return { kind: 'unavailable', notice: SESSION_ARCHIVE_STATE_UNKNOWN_NOTICE }
    if (archive === 'archived') return { kind: 'stale' }
    if (target.formatStatus === 'migration-required') {
      return { kind: 'unavailable', notice: SESSION_RENAME_MIGRATION_NOTICE }
    }
    const isCurrent = this.deps.currentSessionId() === target.sessionId
    if (isCurrent) {
      const admit = this.deps.admitCurrent
      const currentRename = this.deps.currentRename
      const selected = this.deps.selectedTitle
      if (admit === undefined || currentRename === undefined || selected === undefined) {
        return { kind: 'unavailable', notice: SESSION_RENAME_UNAVAILABLE_NOTICE }
      }
      const admission = admit(target.sessionId)
      if (admission.kind !== 'editable') {
        return { kind: 'unavailable', notice: `${SESSION_RENAME_UNAVAILABLE_NOTICE} — ${admission.message}` }
      }
      return this.admittedIntent({ target, current: true, authority: admission.authority })
    }
    if (target.formatStatus === undefined) {
      return { kind: 'unavailable', notice: SESSION_RENAME_MIGRATION_NOTICE }
    }
    const selected = this.deps.selectedTitle
    if (selected === undefined) return { kind: 'unavailable', notice: SESSION_RENAME_UNAVAILABLE_NOTICE }
    const admission = selected.admitNonCurrent({
      sessionId: target.sessionId,
      formatStatus: target.formatStatus,
    })
    if (admission.kind === 'editable') {
      return this.admittedIntent({ target, current: false, authority: admission.authority })
    }
    return admission.kind === 'open-required'
      ? { kind: 'open-required', notice: admission.message }
      : { kind: 'unavailable', notice: `${SESSION_RENAME_UNAVAILABLE_NOTICE} — ${admission.message}` }
  }

  /**
   * Rename the exact painted target. The caller has already captured the
   * target row and its accepted view revision; this method is the ONE write
   * admission shared by every renderer. Current and non-current owners use
   * their one supported mutate path; nothing is retried.
   */
  private admittedIntent(witness: SessionRenameStoredIntent): SessionRenameAdmissionOutcome {
    const intent: SessionRenameIntent = { kind: 'selected-session-rename-intent' }
    this.intents.set(intent, witness)
    return { kind: 'editable', intent }
  }

  async rename(
    intent: SessionRenameIntent,
    rawTitle: string,
    liveAdmission?: SessionRenameLiveAdmission,
    signal?: AbortSignal,
  ): Promise<SessionRenameActionOutcome> {
    const witness = this.intents.get(intent)
    if (witness === undefined) return { kind: 'stale' }
    const target = witness.target
    if (this.busy(target)) return { kind: 'busy', notice: SESSION_RENAME_BUSY_NOTICE }
    if (this.stale(target)) return { kind: 'stale' }
    const archive = this.deps.observation.archiveState(target.sessionId)
    if (archive === 'unknown') return { kind: 'unavailable', notice: SESSION_ARCHIVE_STATE_UNKNOWN_NOTICE }
    if (archive === 'archived') return { kind: 'stale' }
    if (target.formatStatus === 'migration-required') {
      return { kind: 'unavailable', notice: SESSION_RENAME_MIGRATION_NOTICE }
    }
    // The current/non-current route was decided at admission. A scope switch
    // must never re-route an already opened editor to a different authority.
    if (witness.current !== (this.deps.currentSessionId() === target.sessionId)) return { kind: 'stale' }
    const selected = this.deps.selectedTitle
    const currentRename = this.deps.currentRename
    if (selected === undefined || currentRename === undefined) {
      return { kind: 'unavailable', notice: SESSION_RENAME_UNAVAILABLE_NOTICE }
    }
    if (!witness.current && target.formatStatus === undefined) {
      return { kind: 'unavailable', notice: SESSION_RENAME_MIGRATION_NOTICE }
    }
    // Re-check the live original gesture immediately before entering the one
    // write admission. The backend repeats this check at its actual sink cut.
    if (liveAdmission !== undefined && !liveAdmission()) return { kind: 'stale' }
    this.inFlight.add(target.sessionId)
    try {
      const outcome = witness.current
        ? await currentRename(witness, rawTitle, liveAdmission)
        : await selected.renameNonCurrent({
          sessionId: target.sessionId,
          title: rawTitle,
          ...(target.formatStatus === undefined ? {} : { formatStatus: target.formatStatus }),
          ...(liveAdmission === undefined ? {} : { canDispatch: liveAdmission }),
          ...(signal === undefined ? {} : { signal }),
        }, witness.authority)
      return this.settleRename(outcome)
    } finally {
      this.inFlight.delete(target.sessionId)
    }
  }

  private settleRename(outcome: SelectedSessionTitleOutcome): SessionRenameActionOutcome {
    if (outcome.cleanupIssue !== undefined) {
      this.deps.diag.warn('selected session title cleanup issue', { error: outcome.cleanupIssue })
    }
    switch (outcome.kind) {
      case 'committed':
        return { kind: 'renamed', title: outcome.title, notice: SESSION_RENAMED_NOTICE }
      case 'open-required':
        return { kind: 'open-required', notice: outcome.message }
      case 'stale':
        return { kind: 'stale' }
      case 'busy':
        return { kind: 'busy', notice: SESSION_RENAME_BUSY_NOTICE }
      case 'refused':
        this.deps.diag.warn('selected session title refused', { code: outcome.code, error: outcome.message })
        return { kind: 'refused', notice: `Not renamed · ${outcome.message}` }
      case 'unavailable':
        return { kind: 'unavailable', notice: `${SESSION_RENAME_UNAVAILABLE_NOTICE} — ${outcome.message}` }
      case 'indeterminate':
        this.deps.diag.warn('selected session title outcome unknown', { error: outcome.message })
        return { kind: 'indeterminate', notice: SESSION_RENAME_UNKNOWN_NOTICE }
      case 'committed-with-cleanup-issue':
        return { kind: 'committed-with-cleanup-issue', title: outcome.title, notice: SESSION_RENAMED_CLEANUP_NOTICE }
    }
  }

  private async pinVerb(
    target: SessionArchiveTarget,
    verb: 'pin' | 'unpin',
  ): Promise<SessionArchiveActionOutcome> {
    const mutation = this.deps.mutation
    if (mutation === undefined) return { kind: 'unavailable', notice: SESSION_PIN_UNAVAILABLE_NOTICE }
    if (this.busy(target)) return { kind: 'busy', notice: SESSION_PIN_BUSY_NOTICE }
    if (this.stale(target)) return { kind: 'stale' }
    // Archive state takes precedence: an archived or unprovable row offers no
    // pin verb even when a stale pin frame still names it.
    const archive = this.deps.observation.archiveState(target.sessionId)
    if (archive === 'unknown') return { kind: 'unavailable', notice: SESSION_PIN_STATE_UNKNOWN_NOTICE }
    if (archive === 'archived') return { kind: 'stale' }
    const state = this.deps.observation.pinState(target.sessionId)
    if (state === 'unknown') return { kind: 'unavailable', notice: SESSION_PIN_STATE_UNKNOWN_NOTICE }
    if ((verb === 'pin') !== (state === 'unpinned')) return { kind: 'stale' }
    return this.dispatchPin(target, verb, () => verb === 'pin'
      ? mutation.pin(target.sessionId)
      : mutation.unpin(target.sessionId))
  }

  private busy(target: SessionArchiveTarget): boolean {
    return this.inFlight.has(target.sessionId)
  }

  private async dispatch(
    target: SessionArchiveTarget,
    operation: 'archive' | 'unarchive',
    run: () => Promise<SessionArchiveMutationResult>,
  ): Promise<SessionArchiveActionOutcome> {
    this.inFlight.add(target.sessionId)
    try {
      return this.settle(await run(), operation)
    } finally {
      this.inFlight.delete(target.sessionId)
    }
  }

  private async dispatchPin(
    target: SessionArchiveTarget,
    verb: 'pin' | 'unpin',
    run: () => Promise<SessionPinMutationResult>,
  ): Promise<SessionArchiveActionOutcome> {
    this.inFlight.add(target.sessionId)
    try {
      return this.settlePin(await run(), verb)
    } finally {
      this.inFlight.delete(target.sessionId)
    }
  }

  private stale(target: SessionArchiveTarget): boolean {
    return this.deps.observation.revision() !== target.viewRevision
  }

  private settle(
    result: SessionArchiveMutationResult,
    operation: 'archive' | 'unarchive',
  ): SessionArchiveActionOutcome {
    const refuseNotice = (message: string): string =>
      operation === 'archive' ? `Not archived · ${message}` : `Not unarchived · ${message}`
    switch (result.kind) {
      case 'archived':
        return {
          kind: 'archived',
          stopRequested: result.stopRequested,
          notice: result.stopRequested ? SESSION_ARCHIVE_STOP_REQUESTED_NOTICE : SESSION_ARCHIVED_NOTICE,
        }
      case 'unarchived':
        return { kind: 'unarchived', notice: SESSION_UNARCHIVED_NOTICE }
      case 'active-refusal':
        return { kind: 'needs-confirmation', activity: result.activity }
      case 'refused':
        this.deps.diag.warn('session archive refused', { code: result.code, error: result.message })
        return { kind: 'refused', notice: refuseNotice(result.message) }
      case 'indeterminate':
        this.deps.diag.warn('session archive outcome unknown', { error: result.message })
        return { kind: 'indeterminate', notice: SESSION_ARCHIVE_UNKNOWN_NOTICE }
    }
  }

  private settlePin(
    result: SessionPinMutationResult,
    verb: 'pin' | 'unpin',
  ): SessionArchiveActionOutcome {
    switch (result.kind) {
      case 'pinned':
        return { kind: 'pinned', notice: SESSION_PINNED_NOTICE }
      case 'unpinned':
        return { kind: 'unpinned', notice: SESSION_UNPINNED_NOTICE }
      case 'refused':
        this.deps.diag.warn('session pin refused', { code: result.code, error: result.message })
        return {
          kind: 'refused',
          notice: `${verb === 'pin' ? 'Pin' : 'Unpin'} refused: ${result.message}`,
        }
      case 'indeterminate':
        this.deps.diag.warn('session pin outcome unknown', { error: result.message })
        return {
          kind: 'indeterminate',
          notice: verb === 'pin' ? SESSION_PIN_UNKNOWN_NOTICE : SESSION_UNPIN_UNKNOWN_NOTICE,
        }
    }
  }
}
