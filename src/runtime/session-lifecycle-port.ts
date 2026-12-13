/**
 * The session LIFECYCLE domain port: the transport-neutral semantic boundary
 * for ordinary create/open and Host-owned fork operations.
 *
 * D2.3 removed the ordinary `provider`/`model` inputs. D2.4 removes the
 * TUI-owned fork seed, child identity, lineage metadata and model/preset/cwd
 * inheritance from the cross-backend contract. `fork()` carries only the
 * source Session and an optional exact event cut; Host semantics own the
 * boundary (alpha.2: an explicit `atSeq` cuts at exactly that event, an
 * omitted one selects the latest completed prefix), child identity, lineage,
 * workspace and composition.
 *
 * Open is the official Client semantic `select/open this Session` — not
 * `resume a Host Agent`. The Direct adapter still calls `agents.resume()`
 * internally so the in-process TUI has a live Agent; the Remote adapter maps
 * the same operation to an explicit official `ClientSessions.retain()` and
 * hands back a client-owned `SessionHandle`. DSH 0.1.6-alpha.2 retired the
 * Client's own current-selection slot, so the Remote visible owner lives in
 * the TUI (and only in this handle), while `binding()` stays borrow-only.
 *
 * Create carries only ordinary semantic intent. Its lifecycle signal is
 * client-local and never serialized. Fork intentionally has no signal: the
 * official Host operation is not cancelled by navigation supersession; only
 * the visible navigation commit is supersedable.
 *
 * Full contract: docs/architecture/host-client.md + docs/architecture/host-client.md.
 * @module @xmoon76/dsh-pi-tui/runtime/session-lifecycle-port
 */

import type { OperationOwnership, WriteError } from './write-outcome.ts'

/** One ordinary fresh create request. The Host owns the durable header shape;
 * these are the only ordinary semantic inputs the TUI supplies. The durable
 * working directory is NOT a request input: a Session is created in a Host
 * Workspace, and the Host resolves that Workspace's canonical path itself.
 * `signal` is client-local and never serialized. */
export interface FreshCreateSessionRequest {
  /** The pre-generated identity for an ordinary fresh Session. */
  sessionId: string
  /** Official Host Workspace identity the new Session belongs to. Mandatory:
   * the request cannot also carry a `cwd`, and there is no missing-`cwd`
   * fallback. */
  workspaceId: string
  /** Semantic preset intent; the Direct adapter resolves its setup. */
  agentPreset?: string
  /** Client-local creation cancellation; never serialized. */
  signal?: AbortSignal
  /** Discriminant for the Remote explicit-New branch. */
  capture?: undefined
}

/** One Client-local Remote explicit-New operation. The capture pins the official
 * Connection generation at the user gesture; the adapter keeps the matching
 * Workspace/raw-list proof only for this operation. Neither object crosses the
 * wire. */
export interface WorkspaceNewConversationCapture {
  readonly generation: unknown
  /** Client-local recheck of the captured Connection generation. */
  isCurrent?(): boolean
}

/** Remote explicit New asks the official create operation to reuse the first
 * eligible blank Session in the resolved Workspace, or create a fresh Session
 * when none is eligible. The Host's returned identity is authoritative. */
export interface WorkspaceNewConversationRequest {
  workspaceId: string
  agentPreset?: string
  signal?: AbortSignal
  capture: WorkspaceNewConversationCapture
  sessionId?: undefined
}

export type CreateSessionRequest = FreshCreateSessionRequest | WorkspaceNewConversationRequest

/** One CLIENT-LOCAL workspace pre-selection intent. Resolving it never creates
 * a Session and never moves the current surface: it only asks the Host which
 * official Workspace a later create belongs to.
 *
 * - `host-path` is a directory PROPOSAL the Host canonicalizes and validates.
 * - `workspace-id` names an existing official Host Workspace identity.
 * - `source-session` asks for the official membership of a captured Session,
 *   falling back to that Session's persisted immutable header directory. */
export type WorkspaceSelectionIntent =
  | { readonly kind: 'host-path'; readonly path: string }
  | { readonly kind: 'workspace-id'; readonly workspaceId: string }
  | { readonly kind: 'source-session'; readonly sessionId: string }

/** The Host-resolved Workspace a create will name. `workspaceId` is the
 * authoritative membership key; `path` is the Host-verified canonical
 * directory and is a transition/UI hint only — it is never re-sent as a create
 * input. */
export interface ResolvedWorkspaceSelection {
  readonly workspaceId: string
  readonly path: string
}

/** Why a workspace pre-selection produced no Workspace. Never used after a
 * Session create has been dispatched. */
export type WorkspaceSelectionErrorKind = 'refused' | 'unavailable' | 'superseded'

/**
 * A workspace pre-selection failure. `refused` is a proven Host business
 * refusal (invalid path, unknown Workspace); `unavailable` means the Host
 * Workspace authority could not be read or the directory could not be
 * confirmed; `superseded` means the caller's generation/lifetime changed while
 * the selection was in flight and the result must not reach a newer surface.
 * In every case ZERO Session creates were dispatched.
 */
export class WorkspaceSelectionError extends Error {
  readonly kind: WorkspaceSelectionErrorKind
  /** Stable machine-readable cause when the Host supplied one. */
  readonly code: string | undefined

  constructor(kind: WorkspaceSelectionErrorKind, message: string, code?: string) {
    super(message)
    this.name = 'WorkspaceSelectionError'
    this.kind = kind
    this.code = code
  }
}

/** The CLIENT-LOCAL intent of one explicitly SELECTED Session Fork (SB-4C).
 * `canDispatch` is a one-shot admission: it is read synchronously immediately
 * before the real Host create/fork invocation and false means zero dispatch.
 * It never crosses the wire and never rolls back an already dispatched fork. */
export interface ForkSessionSelectedIntent {
  readonly canDispatch: () => boolean
}

/** Official Host-owned fork intent. The Host chooses the child identity,
 * boundary (alpha.2: an explicit `atSeq` is the exact inclusive event cut; an
 * omitted one selects the latest completed prefix), inherited prefix, repair,
 * lineage, workspace and model / preset restoration. There is deliberately no
 * signal, seed, child id or caller-owned metadata.
 *
 * The ORDINARY request shape is unchanged. The selected arm triggers the
 * publication-only child-title/preflight responsibility of the Session
 * Workspace action; it is mutually exclusive with an explicit `atSeq`. */
export type ForkSessionRequest =
  | {
      readonly sourceSessionId: string
      /** Canonical non-negative safe event sequence from the TUI event model.
       * Must name an existing canonical event; the Host rejects anything else as
       * `session/fork-unavailable` (never floors or ceils it). */
      readonly atSeq?: number
      readonly selected?: never
    }
  | {
      readonly sourceSessionId: string
      readonly atSeq?: never
      readonly selected: ForkSessionSelectedIntent
    }

/** Host fork settlement, independent from local navigation ownership. */
export type ForkOutcome =
  | { readonly kind: 'forked'; readonly handle: SessionHandle }
  | { readonly kind: 'rejected'; readonly error: WriteError }
  | {
      readonly kind: 'published-with-error'
      readonly sessionId: string
      readonly error: WriteError
      /** Direct-only owner returned when publication succeeded before a later
       * workspace/reconcile step failed; the runner must retain it. */
      readonly handle?: SessionHandle
    }
  | { readonly kind: 'indeterminate'; readonly error: WriteError }
  /** A CLIENT-LOCAL pre-dispatch refusal: nothing reached the Host, so there is
   * no Host settlement to report. Distinct from `rejected`, which is a PROVEN
   * Host/business refusal such as `session/fork-unavailable` (no legal fork
   * boundary — no completed prefix, or an explicit `atSeq` naming no canonical
   * event). Semantic `cancelled` stays removed
   * (v3 §7.2); this is the pre-dispatch state that removal left unnamed. */
  | { readonly kind: 'unavailable'; readonly message: string }

/** A fork settlement paired with whether the caller still owns its visible
 * navigation surface. A superseded successful fork is still a real child. */
export interface ForkResult {
  readonly ownership: OperationOwnership
  readonly outcome: ForkOutcome
}

/** Open a persisted session (the ordinary Client semantic:
 * `select/open this Session`, NOT `resume a Host Agent`). The Direct adapter
 * resolves the persisted preset and activation fallback internally. */
export interface OpenSessionRequest {
  /** The persisted Session identity to open. */
  sessionId: string
  /** Client-local open cancellation; never serialized. */
  signal?: AbortSignal
  /** True ONLY for a real Client reexec child restoring the confirmed exact
   *  Session. The Daemon adapter then performs the private handoff transfer
   *  instead of an ordinary explicit-share reservation; no public
   *  `--session`/`-c`/`--preset` launch may set it. */
  handoffRestore?: true
}

/** A Remote-only Client Session generation owner: one official
 * `SessionReference` held for an exact binding generation. `bindingIdentity`
 * is an identity token for exact-generation comparison only — never a lookup
 * key and never a `ready` gate. `release()` must run exactly once. */
export interface ClientSessionOwner {
  readonly bindingIdentity: object
  release(): void
}

/** The lightweight outcome of a lifecycle operation — the cross-backend
 * session identity. A backend additionally carries its ownership escape:
 * Direct the live Agent and real AgentHandle, Remote the exact Client
 * generation reference. Both are optional and mutually exclusive. */
export interface SessionHandle {
  readonly session: { readonly id: string }
  /** Direct-only ownership escape. The runner disposes the real owner handle
   * on retirement; a Remote backend leaves it undefined. */
  readonly direct?: {
    readonly agent: unknown
    readonly ownerHandle: unknown
  }
  /** Remote-only ownership escape. A composing Remote caller must release
   * exactly this Client generation on retirement; the Direct runner does not
   * take it over, and a Direct backend leaves it undefined. */
  readonly client?: ClientSessionOwner
  /**
   * SB-3: the OPEN OPERATION's own synchronous archive currentness read. The
   * lifecycle adapter that admitted this open owns the exact target/transport
   * proof behind it; the application's final commit calls this immediately
   * before publishing the owner (a newer archived fact or a replaced
   * generation refuses the same operation). Optional: a composition without an
   * archive capability, and non-open handles (create/fork), omit it.
   */
  readonly archiveCurrent?: () => boolean
}

/** The session LIFECYCLE domain port. */
export interface SessionLifecycle {
  /** Capture the Remote explicit-New operation at the user gesture. Direct and
   * other consumers return undefined and keep the ordinary fresh-create path. */
  captureWorkspaceNewConversation?(): WorkspaceNewConversationCapture | undefined
  /** Resolve ONE Host Workspace for a later create. Pre-selection only: it
   * publishes no Session, moves no surface and cancels no owner. When a Remote
   * explicit-New capture is supplied, the same operation also proves the raw
   * roster/membership facts later consumed by create. */
  resolveWorkspace(
    intent: WorkspaceSelectionIntent,
    signal?: AbortSignal,
    capture?: WorkspaceNewConversationCapture,
  ): Promise<ResolvedWorkspaceSelection>
  create(request: CreateSessionRequest): Promise<CreateResult>
  open(request: OpenSessionRequest): Promise<OpenResult>
  fork(request: ForkSessionRequest): Promise<ForkResult>
}

/**
 * The CREATE settlement (v2 §0.3.4/§0.7.3): a lifecycle-specific outcome, NOT a
 * plain `WriteOutcome<void>`. `published-with-error` preserves the identity the
 * Host published even though a later step failed; `indeterminate` keeps the
 * requested id as CORRELATION ONLY (`requestedSessionId` is never publication
 * evidence).
 */
export type CreateOutcome =
  | { readonly kind: 'created'; readonly handle: SessionHandle }
  | { readonly kind: 'rejected'; readonly error: WriteError }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'published-with-error'; readonly sessionId: string; readonly error: WriteError }
  | { readonly kind: 'indeterminate'; readonly error: WriteError; readonly requestedSessionId?: string }

/** The OPEN settlement (v2 §0.3.5/§0.7.4): Client-local selection, never an
 *  indeterminate Host write. */
export type OpenOutcome =
  | { readonly kind: 'opened'; readonly handle: SessionHandle }
  | { readonly kind: 'unavailable'; readonly message: string }
  | { readonly kind: 'cancelled' }

/** A lifecycle settlement paired with its local ownership (v2 §0.2.1). The
 *  axes are independent: `created + superseded` and `rejected + superseded`
 *  are both real and legal. */
export interface CreateResult {
  readonly ownership: OperationOwnership
  readonly outcome: CreateOutcome
}

/** A lifecycle open result paired with its local ownership. */
export interface OpenResult {
  readonly ownership: OperationOwnership
  readonly outcome: OpenOutcome
}

/** Every settlement a lifecycle error can carry (machine-readable, never a
 *  bare message). */
export type LifecycleSettlement = CreateOutcome['kind'] | OpenOutcome['kind'] | ForkOutcome['kind'] | 'superseded'

/** A lifecycle outcome that must ABORT the caller's transition, carrying the
 *  two independent axes so a Remote caller never has to parse a string. */
export class LifecycleError extends Error {
  readonly settlement: LifecycleSettlement
  readonly ownership: OperationOwnership
  readonly publishedSessionId: string | undefined
  /** CORRELATION ONLY for an indeterminate create — never publication proof. */
  readonly requestedSessionId: string | undefined

  constructor(
    settlement: LifecycleSettlement,
    ownership: OperationOwnership,
    message: string,
    publishedSessionId?: string,
    requestedSessionId?: string,
  ) {
    super(message)
    this.name = 'LifecycleError'
    this.settlement = settlement
    this.ownership = ownership
    this.publishedSessionId = publishedSessionId
    this.requestedSessionId = requestedSessionId
  }
}

/** Unwrap a CREATE result for the runner's transition: a `created` result that
 *  still owns the surface yields the handle; everything else aborts with a
 *  machine-readable `LifecycleError` (a superseded create is NOT committed to
 *  the local surface, though its identity stays available). */
export function requireCreated(result: CreateResult): SessionHandle {
  const { ownership, outcome } = result
  switch (outcome.kind) {
    case 'created':
      if (ownership === 'superseded') {
        throw new LifecycleError('superseded', ownership,
          `Session "${outcome.handle.session.id}" was created, but the local surface was superseded — do not retry creation`,
          outcome.handle.session.id)
      }
      return outcome.handle
    case 'published-with-error':
      // The published identity is an AUTHORITATIVE fact, not a maybe.
      throw new LifecycleError(outcome.kind, ownership,
        `Session "${outcome.sessionId}" was published, but workspace attach/reconcile failed: ${outcome.error.message} (${outcome.error.code}) — do not retry creation`,
        outcome.sessionId)
    case 'indeterminate':
      throw new LifecycleError(outcome.kind, ownership,
        `the create is indeterminate — do not retry: ${outcome.error.message} (${outcome.error.code})`,
        undefined, outcome.requestedSessionId)
    case 'rejected':
      throw new LifecycleError(outcome.kind, ownership, `${outcome.error.message} (${outcome.error.code})`, undefined)
    case 'cancelled':
      throw new LifecycleError('cancelled', ownership, 'the Session creation was cancelled before dispatch', undefined)
  }
}

/** Unwrap an OPEN result for the runner's transition. */
export function requireOpened(result: OpenResult): SessionHandle {
  const { ownership, outcome } = result
  switch (outcome.kind) {
    case 'opened':
      if (ownership === 'superseded') {
        throw new LifecycleError('superseded', ownership,
          'the Session was opened but the local surface was superseded', outcome.handle.session.id)
      }
      return outcome.handle
    case 'unavailable':
      throw new LifecycleError('unavailable', ownership, outcome.message, undefined)
    case 'cancelled':
      throw new LifecycleError('cancelled', ownership, 'the Session open was cancelled before selection', undefined)
  }
}

/** Extract the Direct ownership handle (the real AgentHandle with
 * `dispose()`) from a lifecycle result. Accepts both the converged
 * SessionHandle and a legacy AgentHandle so transition code cannot lose the
 * ownership capability. Remote handles lack `direct` and yield undefined. */
export function ownerHandleOf(next: unknown): unknown {
  const handle = next as { dispose?: unknown; direct?: { ownerHandle?: unknown } }
  if (handle.direct?.ownerHandle !== undefined) return handle.direct.ownerHandle
  if (typeof handle.dispose === 'function') return handle
  return undefined
}

/** Extract the live in-process agent from a lifecycle result (the Direct
 * SessionHandle via `direct.agent`, or a legacy AgentHandle's `agent`).
 * Remote handles yield undefined. */
export function directAgentOf(next: unknown): unknown {
  const handle = next as { agent?: unknown; direct?: { agent?: unknown } }
  return handle.direct?.agent ?? handle.agent
}

/** Extract the Remote Client generation owner from a lifecycle result. A
 * Direct handle yields undefined. A composing Remote caller must release it
 * exactly once on retirement — including when a superseded transition discards
 * the handle. The Remote session-owner provider (`app/remote/session-owners.ts`)
 * consumes it as the sole ownership mapping source; the Direct runner never
 * interprets it. */
export function clientOwnerOf(next: unknown): ClientSessionOwner | undefined {
  const handle = next as { client?: ClientSessionOwner }
  return handle.client
}
