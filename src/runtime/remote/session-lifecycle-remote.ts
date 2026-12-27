/**
 * Experimental Remote implementation of the semantic SessionLifecycle port
 * (D2.3–D2.4, aligned to the published DSH 0.2.1-rc.2 Client contract).
 *
 * The published Client contract keeps Session lifetime as explicit reference
 * ownership: `retain()` owns one exact generation, `binding()` only borrows, `create()`
 * and `fork()` publish a catalogued identity WITHOUT guaranteeing a binding,
 * and the Client's own current-selection slot is gone (navigation belongs to
 * the view owner). Three consequences shape this adapter:
 *
 * 1. Create delegates ONE atomic Host-side allocation (the private
 *    `piTuiSessionAllocation` authority) which performs the official
 *    `SessionController.create` once, under the Host FIFO that also owns the
 *    per-process occupancy claims. The Client no longer calls
 *    `ClientSessions.create()`: it admits the ACTUAL returned id through the
 *    public official catalogue (at most two sequential refreshes) and THEN
 *    retains it for the TUI's visible main surface. A locally superseded
 *    navigation still reports the real publication but takes no ownership.
 *    Open reserves the exact explicit target first; a real reexec child restore
 *    is the only path that transfers the parent claim instead.
 * 2. Open is the official Client semantic `select/open this Session`, now
 *    expressed as `sessions.retain(id, { source: 'tuiMainView' })`. An explicit
 *    open DOES await the initial history settlement and then reads the official
 *    `openState`/`openError`: `ready` resolves even when the Client recorded a
 *    failed `Session.doOpen`, so returning `opened` on the retain alone would
 *    turn a failed resume into a committed session switch.
 * 3. Host-owned fork maps to the official `ClientSessions.fork()` exactly once
 *    with `allowMigration:false`, so deriving a child never silently migrates
 *    the source record; the user's explicit open/resume remains the only path
 *    that may trigger the official migration. No seed payload or child identity
 *    crosses this adapter.
 *
 * Fork resolution means only "the child is catalogued" — it is NOT a binding
 * and it does NOT retain: publication is deliberately independent from
 * navigation adoption, so a superseded fork leaves a real child that the TUI
 * must not select. Adoption happens on the caller's navigation path through
 * `open()` above.
 *
 * A create error is operation-specific: a post-publication error is never
 * reported as "the Session was never created", its published identity is
 * machine-readable, a Connection generation replaced mid-RPC is indeterminate,
 * and no same-id retry happens.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/session-lifecycle-remote
 */

import type {
  CreateOutcome,
  CreateResult,
  CreateSessionRequest,
  ForkResult,
  ForkSessionRequest,
  OpenResult,
  OpenSessionRequest,
  ResolvedWorkspaceSelection,
  SessionHandle,
  SessionLifecycle,
  WorkspaceSelectionIntent,
  WorkspaceNewConversationCapture,
} from '../session-lifecycle-port.ts'
import { clientOwnerOf, WorkspaceSelectionError } from '../session-lifecycle-port.ts'
import type { SessionArchiveEligibility } from '../session-workspace-facts-port.ts'
import { createDiag } from '../process/diagnostics.ts'
import { runDetached } from '../process/tasks.ts'
import type { OperationOwnership } from '../write-outcome.ts'
import type {
  SessionAllocationAcquisition,
  SessionAllocationClientPort,
  SessionAllocationGrant,
} from './session-allocation-port.ts'
import { GATEWAY_PRE_INVOCATION_CODES } from '../write-outcome.ts'
import type {
  RemoteConnectionGenerationSource,
  RemoteReadResult,
} from './session-reader-remote.ts'
import {
  acquireMainSurfaceReference,
  type MainSurfaceReference,
  type RemoteSessionReferenceLike,
  type RemoteSessionTarget,
  type TuiSessionReferenceSource,
} from './session-reference.ts'
import { remoteFailureCode, remoteFailureMessage } from './write-failure.ts'

/** One official `workspace.follow` frame subset. The first frame of every
 *  generation is a `baseline`; increments only follow it. The U-A read seam
 *  forwards `baseline`/`replace`/`upsert`/`remove`/`order`; `archived`/`pinned`
 *  are registry-global Session sets and stay out of the Workspace facts. */
export interface RemoteWorkspaceFollowFrameLike {
  readonly type: string
  readonly value?: {
    readonly items: readonly RemoteWorkspaceViewLike[]
    readonly environments?: readonly RemoteWorkspaceEnvironmentViewLike[]
    readonly archivedSessionIds?: readonly string[]
    readonly pinnedSessionIds?: readonly string[]
  }
  readonly workspace?: RemoteWorkspaceViewLike
  readonly environment?: RemoteWorkspaceEnvironmentViewLike
  readonly environmentId?: string
  readonly workspaceId?: string
  readonly workspaceIds?: readonly string[]
  readonly archivedSessionIds?: readonly string[]
  readonly pinnedSessionIds?: readonly string[]
}

/** One official Workspace default-environment view (`EnvironmentView`). */
export interface RemoteWorkspaceEnvironmentViewLike {
  readonly environmentId: string
  readonly resources: readonly { readonly kind: string; readonly path: string }[]
}

/** One official Workspace row (`WorkspaceView`): the stable id, the Host
 *  canonical directory, the user-visible title and the header-validated
 *  Session membership. */
export interface RemoteWorkspaceViewLike {
  readonly workspaceId: string
  readonly defaultEnvironmentId?: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
}

/** The official generated `workspace` Remote namespace subset this adapter
 *  consumes: `create` adopts an existing Host directory and `follow` carries
 *  the reconnect-safe state stream. The SAME Client Domain owns it; this
 *  adapter never mounts, constructs or caches it. */
export interface RemoteWorkspaceNamespaceLike {
  create(request: { readonly path: string }): Promise<RemoteReadResult<{
    readonly workspace: RemoteWorkspaceViewLike
    readonly created: boolean
  }>>
  follow(signal?: AbortSignal): AsyncIterable<RemoteWorkspaceFollowFrameLike> & { dispose(): void }
}

/** The official `ClientSessions` subset the lifecycle needs. The generated
 * RemoteResult is already unwrapped by ClientSessions.create/fork, so only the
 * returned identity crosses this boundary. */
export interface RemoteLifecycleSessions {
  /** The official Client list catalogue: the ONLY addressability authority for
   * an actual Host-created identity. Membership proves only that this Client
   * can address the Session — never blank, archive or fresh business state. */
  readonly list: { getSnapshot(): { readonly ids: readonly string[] } }
  /** Official Client projection refresh used after the Host declines a named
   * blank candidate, and the bounded catalogue admission of an actual id. The
   * Client owns the best-effort reload and its diagnostics. */
  refresh(): Promise<void>
  /** The official rc.2 `fork()`. `allowMigration:false` refuses source
   * migration; omission preserves the Host default (which may migrate). The
   * selected-Session action additionally asks the OFFICIAL client to increment
   * the child title and reports the created id through `onCreated` BEFORE that
   * rename, so a post-publication failure never loses the child identity.
   *
   * `onCreated` accepts the official structurally-branded child id
   * contravariantly without importing a second `dsh-session` type copy into
   * this Client adapter; the callback only stringifies it. */
  fork(opts: {
    readonly sessionId: string
    readonly atSeq?: number
    readonly allowMigration?: boolean
    readonly increaseTitle?: boolean
    readonly onCreated?: (childId: never) => void
  }): Promise<string>
  retain(
    target: RemoteSessionTarget,
    options: { readonly source: TuiSessionReferenceSource; readonly signal?: AbortSignal },
  ): RemoteSessionReferenceLike
  /** Official Client projection refresh used after the Host declines a named
   * blank candidate. The Client owns the best-effort reload and its diagnostics. */
  refreshProjections(sessionId: string): Promise<void>
}

/** One official Host Session-list row (the `session.list` summary subset). */
export interface RemoteSessionListRowLike {
  readonly sessionId: string
  readonly cwd?: string
  readonly blank?: boolean
  readonly origin?: 'subagent' | 'side' | 'rewind'
  readonly projections?: {
    readonly values?: { readonly agentPreset?: unknown }
  }
}

/**
 * The official generated `session.list` face, read DIRECTLY for the historical
 * header fallback. The Client list STORE deliberately drops the pull's
 * `state`/`error` axis (`projectList` projects only `{ids,byId,phase}`), so a
 * failed Host pull would leave a cached row indistinguishable from a fresh one.
 * A direct official read fails closed: `ok === false` is `unavailable`, never a
 * cached header cwd.
 */
export interface RemoteSessionListSourceLike {
  list(
    request: { readonly cursor?: string },
    signal?: AbortSignal,
  ): Promise<RemoteReadResult<{ readonly items: readonly RemoteSessionListRowLike[] }>>
}

/** Read the caller's cancellation state. Kept behind a call so a re-read after
 * an await is not narrowed away by the pre-dispatch check. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** Exact `session.create` refusal codes the pinned Host proves happen BEFORE a
 *  new ordinary Session is published (v2 §0.7.3). `session/conflict` and
 *  `agent-preset/conflict` name an EXISTING/adopted identity — a rejection, but
 *  never new-publication evidence. `gateway/internal` is deliberately absent:
 *  it is too broad to prove no publication. */
const CREATE_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'gateway/bad-request',
  'workspace/not-found',
  'agent-preset/not-found',
  'agent-preset/invalid',
  'agent-preset/conflict',
  'session/conflict',
  'session/agent-busy',
  // The private allocation service refuses BEFORE dispatching the official
  // create (or before any transfer). A create dispatched through it is never
  // reported as a definite non-existence.
  'session/allocation-owner-invalid',
  'session/allocation-stale',
  'session/allocation-claim-invalid',
  'session/allocation-occupied',
  'session/allocation-handoff-invalid',
])

/**
 * Read a PROVEN published Session identity off an official create error.
 * Only the official post-publication `session/workspace-attach-failed` code
 * (or an explicit `publishedSessionId` field) proves publication: the Client
 * error's `requestedSessionId` is the REQUESTED id, and `session/conflict` /
 * `agent-preset/conflict` details name a conflicting id — neither proves a new
 * Session was published, so they are never reported as such.
 */
function publishedSessionId(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const record = error as {
    readonly code?: unknown
    readonly publishedSessionId?: unknown
    readonly details?: unknown
    readonly rpcError?: unknown
  }
  if (typeof record.publishedSessionId === 'string') return record.publishedSessionId
  if (record.code === 'session/workspace-attach-failed'
    && typeof record.details === 'object' && record.details !== null) {
    const detailId = (record.details as { readonly sessionId?: unknown }).sessionId
    if (typeof detailId === 'string') return detailId
  }
  if (record.rpcError !== undefined) return publishedSessionId(record.rpcError)
  return undefined
}

/** A refusal code preserved across the generated Remote and the Client error. */
function errorCode(error: unknown): string | undefined {
  const direct = remoteFailureCode(error)
  if (direct !== undefined) return direct
  if (typeof error !== 'object' || error === null) return undefined
  // The official Client carrier may nest the generated Remote failure.
  return remoteFailureCode((error as { readonly rpcError?: unknown }).rpcError)
}

/**
 * Classify one failed create WITHOUT losing the settlement (v2 §0.7.3). Only a
 * PROVEN published identity becomes `published-with-error`; only an exact
 * pre-publication refusal code becomes `rejected`; everything else is
 * `indeterminate` with the requested id as CORRELATION ONLY.
 */
function classifyCreateFailure(error: unknown, requestedSessionId?: string): CreateOutcome {
  const code = errorCode(error)
  // `gateway/cancelled` is NOT a definite pre-dispatch refusal: the official
  // Gateway can return it after the Host already completed the call. Only the
  // explicit pre-dispatch signal checks in `create` prove non-execution; a
  // dispatched cancellation stays indeterminate unless publication is proven.
  const published = publishedSessionId(error)
  if (published !== undefined) {
    return {
      kind: 'published-with-error',
      sessionId: published,
      error: { code: code ?? 'session/workspace-attach-failed', message: remoteFailureMessage(error) },
    }
  }
  if (code !== undefined && (CREATE_REFUSAL_CODES.has(code) || GATEWAY_PRE_INVOCATION_CODES.has(code))) {
    return { kind: 'rejected', error: { code, message: remoteFailureMessage(error) } }
  }
  return {
    kind: 'indeterminate',
    error: { code: code ?? 'session/create-indeterminate', message: remoteFailureMessage(error) },
    requestedSessionId,
  }
}

const FORK_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'gateway/bad-request',
  'session/not-found',
  'session/fork-unavailable',
  // rc.2 refuses `allowMigration:false` for a source that needs migration.
  // That is a PROVEN business refusal (no child was produced), so it must
  // never be downgraded to `indeterminate` or retried.
  'session/migration-required',
])

function classifyForkFailure(error: unknown): ForkResult['outcome'] {
  const code = errorCode(error)
  const published = publishedSessionId(error)
  if (published !== undefined) {
    return {
      kind: 'published-with-error',
      sessionId: published,
      error: { code: code ?? 'session/workspace-attach-failed', message: remoteFailureMessage(error) },
    }
  }
  if (code !== undefined && (FORK_REFUSAL_CODES.has(code) || GATEWAY_PRE_INVOCATION_CODES.has(code))) {
    return { kind: 'rejected', error: { code, message: remoteFailureMessage(error) } }
  }
  return {
    kind: 'indeterminate',
    error: { code: code ?? 'session/fork-indeterminate', message: remoteFailureMessage(error) },
  }
}

interface RemoteWorkspaceBaseline {
  readonly items: readonly RemoteWorkspaceViewLike[]
  readonly archivedSessionIds?: readonly string[]
}

interface WorkspaceNewConversationProof {
  readonly workspace: RemoteWorkspaceViewLike
  readonly rows: readonly RemoteSessionListRowLike[]
  readonly archivedSessionIds: readonly string[]
}

/** The truthful refusal wording of one archive open admission. */
function archiveOpenRefusal(
  sessionId: string,
  state: Exclude<SessionArchiveEligibility, 'current'>,
  afterAcquire: boolean,
): string {
  if (afterAcquire) {
    return state === 'archived'
      ? `session "${sessionId}" became archived while opening; it was not published`
      : `session "${sessionId}" cannot be opened: the archive state became unknown while opening`
  }
  return state === 'archived'
    ? `session "${sessionId}" cannot be opened: it is archived (unarchive it first)`
    : `session "${sessionId}" cannot be opened: the archive state is unknown`
}

/** The experimental Remote session lifecycle. */
/** The existing startup admission budget: ONE bounded root wait. */
const ARCHIVE_READY_TIMEOUT_MS = 5_000

export class RemoteSessionLifecycle implements SessionLifecycle {
  private readonly sessions: RemoteLifecycleSessions
  private readonly generation: RemoteConnectionGenerationSource
  private readonly workspace: RemoteWorkspaceNamespaceLike
  private readonly sessionList: RemoteSessionListSourceLike
  /** SB-3: the Client-root archive fact. The split Client always supplies it;
   *  an omitted capability admits (no archive feature exists without it). */
  private readonly archiveEligibility: (sessionId: string) => SessionArchiveEligibility
  /** The ONE root observation change subscription for an UNKNOWN archive
   *  view. The open admission waits on this SAME root, never a second follow. */
  private readonly archiveSubscribe: ((listener: () => void) => () => void) | undefined
  /** Whether the ONE root follow is terminally unavailable right now: an open
   *  waiting on an unknown view settles immediately instead of burning the
   *  admission budget on a follow that will not produce a proof. */
  private readonly archiveTerminal: (() => boolean) | undefined
  private readonly diag = createDiag()
  private readonly workspaceNewProofs = new WeakMap<WorkspaceNewConversationCapture, WorkspaceNewConversationProof>()
  /** The ONE Client-root process occupancy port. A Remote Daemon composition
   *  without it is a composition defect: creation/open fails closed instead of
   *  silently sharing a blank with another window. */
  private readonly allocation: SessionAllocationClientPort

  constructor(
    sessions: RemoteLifecycleSessions,
    generation: RemoteConnectionGenerationSource,
    workspace: RemoteWorkspaceNamespaceLike,
    sessionList: RemoteSessionListSourceLike,
    allocation: SessionAllocationClientPort,
    archiveEligibility?: (sessionId: string) => SessionArchiveEligibility,
    archiveSubscribe?: (listener: () => void) => () => void,
    archiveTerminal?: () => boolean,
  ) {
    this.sessions = sessions
    this.generation = generation
    this.workspace = workspace
    this.sessionList = sessionList
    this.allocation = allocation
    this.archiveEligibility = archiveEligibility ?? (() => 'current')
    this.archiveSubscribe = archiveSubscribe
    this.archiveTerminal = archiveTerminal
  }

  captureWorkspaceNewConversation(): WorkspaceNewConversationCapture | undefined {
    const generation = this.generation.getSnapshot()
    return generation === undefined ? undefined : {
      generation,
      isCurrent: () => Object.is(generation, this.generation.getSnapshot()),
    }
  }

  /**
   * Resolve ONE Host Workspace before a create (WS-2). Pre-selection only:
   * nothing here publishes a Session, moves the visible surface or consumes a
   * draft. Every await re-checks the Connection generation identity and the
   * caller's signal, so a result is never handed to a newer generation.
   */
  async resolveWorkspace(
    intent: WorkspaceSelectionIntent,
    signal?: AbortSignal,
    capture?: WorkspaceNewConversationCapture,
  ): Promise<ResolvedWorkspaceSelection> {
    const capturedValue = capture?.generation ?? this.generation.getSnapshot()
    if (capturedValue === undefined) {
      throw new WorkspaceSelectionError('unavailable', 'the remote connection is not connected')
    }
    const captured = capturedValue as NonNullable<ReturnType<RemoteConnectionGenerationSource['getSnapshot']>>
    if (capture !== undefined && !Object.is(captured, this.generation.getSnapshot())) {
      throw new WorkspaceSelectionError('superseded', 'the workspace selection was superseded by a newer connection generation')
    }
    if (isAborted(signal)) {
      throw new WorkspaceSelectionError('superseded', 'the workspace selection was superseded before it settled')
    }
    if (capture !== undefined) {
      let baseline: RemoteWorkspaceBaseline & { readonly archivedSessionIds: readonly string[] }
      let workspace: RemoteWorkspaceViewLike | undefined
      let rows: readonly RemoteSessionListRowLike[]
      if (intent.kind === 'host-path') {
        const adopted = await this.adoptHostPath(captured, intent.path, signal)
        baseline = await this.readWorkspaceBaseline(captured, signal, adopted.workspaceId, true)
        workspace = baseline.items.find(item => item.workspaceId === adopted.workspaceId && item.path === adopted.path)
        rows = await this.readSessionList(captured, signal, true)
      } else {
        baseline = await this.readWorkspaceBaseline(captured, signal, undefined, true)
        rows = await this.readSessionList(captured, signal, true)
        if (intent.kind === 'workspace-id') {
          workspace = baseline.items.find(item => item.workspaceId === intent.workspaceId)
          if (workspace === undefined) {
            throw new WorkspaceSelectionError('refused', `workspace "${intent.workspaceId}" is not registered on the Host`, 'workspace/not-found')
          }
        } else {
          workspace = baseline.items.find(item => item.sessionIds.includes(intent.sessionId))
          if (workspace === undefined) {
            const headerPath = rows.find(item => item.sessionId === intent.sessionId)?.cwd
            if (headerPath === undefined || headerPath === '') {
              throw new WorkspaceSelectionError('unavailable', `session "${intent.sessionId}" has no readable Host header directory`)
            }
            const adopted = await this.adoptHostPath(captured, headerPath, signal)
            workspace = baseline.items.find(item => item.workspaceId === adopted.workspaceId && item.path === adopted.path)
            if (workspace === undefined) {
              baseline = await this.readWorkspaceBaseline(captured, signal, adopted.workspaceId, true)
              workspace = baseline.items.find(item => item.workspaceId === adopted.workspaceId && item.path === adopted.path)
            }
          }
        }
      }
      if (workspace === undefined) {
        throw new WorkspaceSelectionError('unavailable', 'the resolved Host Workspace is absent from its baseline', 'workspace/follow-invalid')
      }
      this.workspaceNewProofs.set(capture, {
        workspace,
        rows,
        archivedSessionIds: baseline.archivedSessionIds,
      })
      return { workspaceId: workspace.workspaceId, path: workspace.path }
    }
    switch (intent.kind) {
      case 'host-path':
        return this.adoptHostPath(captured, intent.path, signal)
      case 'workspace-id': {
        const baseline = await this.readWorkspaceBaseline(captured, signal)
        const workspace = baseline.items.find(item => item.workspaceId === intent.workspaceId)
        if (workspace === undefined) {
          throw new WorkspaceSelectionError('refused', `workspace "${intent.workspaceId}" is not registered on the Host`, 'workspace/not-found')
        }
        return { workspaceId: workspace.workspaceId, path: workspace.path }
      }
      case 'source-session': {
        // Membership FIRST: the official Host account of the captured Session,
        // never the Client's launch directory or an effective status cwd.
        const baseline = await this.readWorkspaceBaseline(captured, signal)
        const member = baseline.items.find(item => item.sessionIds.includes(intent.sessionId))
        if (member !== undefined) return { workspaceId: member.workspaceId, path: member.path }
        const headerPath = await this.sourceSessionHeaderPath(captured, intent.sessionId, signal)
        return this.adoptHostPath(captured, headerPath, signal)
      }
    }
  }

  /** The ONE generation/currentness fence for every pre-selection await. */
  private requireCurrent(
    captured: NonNullable<ReturnType<RemoteConnectionGenerationSource['getSnapshot']>>,
    signal: AbortSignal | undefined,
  ): void {
    if (isAborted(signal) || !Object.is(captured, this.generation.getSnapshot())) {
      throw new WorkspaceSelectionError('superseded', 'the workspace selection was superseded by a newer connection generation')
    }
  }

  /** Adopt an existing Host directory as the target Workspace through the
   *  official `workspace.create` (the Host realpaths and validates it). A
   *  create that the Host already committed stays durable if the reply is
   *  lost — the selection then reports `unavailable`, never a fabricated id. */
  private async adoptHostPath(
    captured: NonNullable<ReturnType<RemoteConnectionGenerationSource['getSnapshot']>>,
    path: string,
    signal: AbortSignal | undefined,
  ): Promise<ResolvedWorkspaceSelection> {
    let result: RemoteReadResult<{ readonly workspace: RemoteWorkspaceViewLike; readonly created: boolean }>
    try {
      result = await this.workspace.create({ path })
    } catch (error) {
      this.requireCurrent(captured, signal)
      // The official Host message quotes the proposed directory; it is user
      // data, not something a user-visible failure may echo. The stable code is
      // preserved for the caller.
      throw new WorkspaceSelectionError(
        'unavailable',
        'the Host did not answer the workspace create',
        errorCode(error),
      )
    }
    this.requireCurrent(captured, signal)
    if (!result.ok) {
      const code = errorCode(result.error)
      if (code === 'workspace/invalid-path' || code === 'workspace/name-conflict') {
        throw new WorkspaceSelectionError('refused', 'the Host refused the proposed workspace directory', code)
      }
      throw new WorkspaceSelectionError('unavailable', 'the Host Workspace state is unavailable', code)
    }
    const workspace = result.value.workspace
    if (typeof workspace?.workspaceId !== 'string' || workspace.workspaceId === ''
      || typeof workspace.path !== 'string' || workspace.path === '') {
      throw new WorkspaceSelectionError('unavailable', 'the Host returned an unusable Workspace record', 'workspace/create-result-invalid')
    }
    return { workspaceId: workspace.workspaceId, path: workspace.path }
  }

  /** Open ONE `workspace.follow` generation and read only its baseline. A
   *  stream that fails, ends early or starts with a non-baseline frame never
   *  becomes an empty Workspace set. The handle is disposed exactly once. */
  private async readWorkspaceBaseline(
    captured: NonNullable<ReturnType<RemoteConnectionGenerationSource['getSnapshot']>>,
    signal: AbortSignal | undefined,
    expectedWorkspaceId?: string,
    requireArchivedSessionIds?: false,
  ): Promise<RemoteWorkspaceBaseline>
  private async readWorkspaceBaseline(
    captured: NonNullable<ReturnType<RemoteConnectionGenerationSource['getSnapshot']>>,
    signal: AbortSignal | undefined,
    expectedWorkspaceId: string | undefined,
    requireArchivedSessionIds: true,
  ): Promise<RemoteWorkspaceBaseline & { readonly archivedSessionIds: readonly string[] }>
  private async readWorkspaceBaseline(
    captured: NonNullable<ReturnType<RemoteConnectionGenerationSource['getSnapshot']>>,
    signal: AbortSignal | undefined,
    expectedWorkspaceId?: string,
    requireArchivedSessionIds = false,
  ): Promise<RemoteWorkspaceBaseline> {
    const stream = this.workspace.follow(signal)
    try {
      for await (const frame of stream) {
        if (frame.type !== 'baseline') {
          throw new WorkspaceSelectionError('unavailable', 'the Host Workspace stream did not begin with a baseline', 'workspace/follow-invalid')
        }
        const items = frame.value?.items
        const archivedSessionIds = frame.value?.archivedSessionIds
        if (!Array.isArray(items) || items.some(item =>
          typeof item !== 'object' || item === null
          || typeof item.workspaceId !== 'string' || item.workspaceId === ''
          || typeof item.path !== 'string' || item.path === ''
          || !Array.isArray(item.sessionIds)
          || item.sessionIds.some((sessionId: unknown) => typeof sessionId !== 'string' || sessionId === ''))) {
          throw new WorkspaceSelectionError('unavailable', 'the Host Workspace baseline is incomplete', 'workspace/follow-invalid')
        }
        let archived: readonly string[] | undefined
        if (requireArchivedSessionIds) {
          if (!Array.isArray(archivedSessionIds)
            || archivedSessionIds.some(sessionId => typeof sessionId !== 'string' || sessionId === '')) {
            throw new WorkspaceSelectionError('unavailable', 'the Host Workspace baseline is incomplete', 'workspace/follow-invalid')
          }
          archived = archivedSessionIds
        }
        this.requireCurrent(captured, signal)
        if (expectedWorkspaceId !== undefined && !items.some(item => item.workspaceId === expectedWorkspaceId)) {
          throw new WorkspaceSelectionError('unavailable', 'the resolved Host Workspace is absent from its baseline', 'workspace/follow-invalid')
        }
        return archived === undefined ? { items } : { items, archivedSessionIds: archived }
      }
      throw new WorkspaceSelectionError('unavailable', 'the Host Workspace stream ended before its baseline', 'workspace/follow-unavailable')
    } catch (error) {
      this.requireCurrent(captured, signal)
      if (error instanceof WorkspaceSelectionError) throw error
      throw new WorkspaceSelectionError(
        'unavailable',
        'the Host Workspace state is unavailable',
        errorCode(error),
      )
    } finally {
      stream.dispose()
    }
  }

  /** Read the raw official Session list. The Client list store is deliberately
   * not consulted here: it cannot distinguish a failed pull from a cached
   * ready snapshot. */
  private async readSessionList(
    captured: NonNullable<ReturnType<RemoteConnectionGenerationSource['getSnapshot']>>,
    signal: AbortSignal | undefined,
    requireCandidateRows = false,
  ): Promise<readonly RemoteSessionListRowLike[]> {
    let result: RemoteReadResult<{ readonly items: readonly RemoteSessionListRowLike[] }>
    try {
      result = await this.sessionList.list({}, signal)
    } catch (error) {
      this.requireCurrent(captured, signal)
      throw new WorkspaceSelectionError(
        'unavailable',
        'the Host Session list is unavailable',
        errorCode(error) ?? 'session/list-unavailable',
      )
    }
    this.requireCurrent(captured, signal)
    if (!result.ok || !Array.isArray(result.value.items)) {
      throw new WorkspaceSelectionError(
        'unavailable',
        'the Host Session list is unavailable',
        result.ok ? 'session/list-result-invalid' : errorCode(result.error) ?? 'session/list-unavailable',
      )
    }
    if (requireCandidateRows && result.value.items.some(row => {
      if (typeof row !== 'object' || row === null
        || typeof row.sessionId !== 'string' || row.sessionId === ''
        || (row.blank !== undefined && typeof row.blank !== 'boolean')
        || (row.origin !== undefined && row.origin !== 'subagent' && row.origin !== 'side' && row.origin !== 'rewind')
        || (row.cwd !== undefined && (typeof row.cwd !== 'string' || row.cwd === ''))) return true
      if (row.projections !== undefined) {
        if (typeof row.projections !== 'object' || row.projections === null
          || Array.isArray(row.projections)) return true
        if (row.projections.values !== undefined
          && (typeof row.projections.values !== 'object' || row.projections.values === null
            || Array.isArray(row.projections.values))) return true
      }
      return false
    })) {
      throw new WorkspaceSelectionError(
        'unavailable',
        'the Host Session list contains an unusable row',
        'session/list-result-invalid',
      )
    }
    return result.value.items
  }

  /** The captured Session's persisted immutable header directory, read from
   *  the OFFICIAL Host Session list. Never the Client's launch directory and
   *  never an effective/runtime status cwd. A failed Host read fails closed:
   *  the Client list store carries no pull-failure bit, so reading its cached
   *  row would silently authorize a stale header. */
  private async sourceSessionHeaderPath(
    captured: NonNullable<ReturnType<RemoteConnectionGenerationSource['getSnapshot']>>,
    sessionId: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const rows = await this.readSessionList(captured, signal)
    const cwd = rows.find(item => item.sessionId === sessionId)?.cwd
    if (typeof cwd !== 'string' || cwd === '') {
      throw new WorkspaceSelectionError('unavailable', `session "${sessionId}" has no Host recorded workspace directory`)
    }
    return cwd
  }

  /** Every original eligible blank Session, in the raw official list order.
   *  The HOST owns the occupancy choice; this adapter never picks the winner
   *  and never re-reads or sorts the roster. */
  private workspaceNewCandidates(
    proof: WorkspaceNewConversationProof,
    agentPreset: string | undefined,
  ): string[] {
    const members = new Set(proof.workspace.sessionIds)
    const archived = new Set(proof.archivedSessionIds)
    const candidates: string[] = []
    for (const row of proof.rows) {
      if (row.blank !== true || (row.origin === 'subagent' || row.origin === 'side') || archived.has(row.sessionId)) continue
      if (row.cwd !== proof.workspace.path || !members.has(row.sessionId)) continue
      const listedPreset = row.projections?.values?.agentPreset
      if (agentPreset !== undefined && typeof listedPreset === 'string' && listedPreset !== agentPreset) continue
      candidates.push(row.sessionId)
    }
    return candidates
  }

  async create(request: CreateSessionRequest): Promise<CreateResult> {
    // A provable PRE-dispatch cancellation is `cancelled` (never a throw).
    if (isAborted(request.signal)) return { ownership: 'current', outcome: { kind: 'cancelled' } }
    const workspaceId = request.workspaceId
    const captured = request.capture.generation
    // A disconnected client must not dispatch through stale/queued state.
    if (captured === undefined) return { ownership: 'current', outcome: { kind: 'cancelled' } }
    if (!Object.is(captured, this.generation.getSnapshot())) {
      return { ownership: 'superseded', outcome: { kind: 'cancelled' } }
    }
    // Ownership is a SEPARATE axis (v2 §0.2.1): a reconnect or a post-dispatch
    // abort means this result no longer owns the surface — it does NOT prove
    // the Host did not create the Session.
    const ownership = (): OperationOwnership =>
      !Object.is(captured, this.generation.getSnapshot()) || isAborted(request.signal)
        ? 'superseded'
        : 'current'
    // The explicit-New branch sends EVERY originally eligible candidate in the
    // raw official order; the Host owns the occupancy choice.
    const proof = this.workspaceNewProofs.get(request.capture)
    if (proof === undefined || proof.workspace.workspaceId !== workspaceId) {
      return {
        ownership: 'current',
        outcome: {
          kind: 'rejected',
          error: { code: 'session/workspace-new-conversation-proof-unavailable', message: 'the explicit New operation has no current Workspace roster proof' },
        },
      }
    }
    const candidateIds = this.workspaceNewCandidates(proof, request.agentPreset)
    const intent: Parameters<SessionAllocationAcquisition['allocate']>[0] = {
      kind: 'workspace-new',
      workspaceId,
      ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }),
      candidateIds,
    }
    const scope = this.allocation.beginAcquisition(request.signal)
    let grant: SessionAllocationGrant
    try {
      // ONE private atomic Host allocation/create; the official
      // `SessionController.create` inside it settles before the FIFO releases.
      grant = await scope.allocate(intent)
    } catch (error) {
      // The acquisition scope must close on EVERY settlement: a lost reply may
      // still have created a Host claim, and holding the scope would suppress
      // the reclaim sync forever.
      scope.end()
      // Host allocation refusals are proven pre-create refusals; official
      // create failures keep their own code/details; a dispatched unknown
      // result stays indeterminate and is never retried.
      return { ownership: ownership(), outcome: classifyCreateFailure(error, undefined) }
    }
    try {
      const actualId = grant.sessionId
      // The Host success is the authoritative publication. A navigation that
      // was superseded while the allocation was in flight must NOT take Client
      // ownership: the child stays real and catalogued for a later open.
      if (ownership() === 'superseded') {
        scope.abort(grant)
        return { ownership: 'superseded', outcome: { kind: 'created', handle: { session: { id: actualId } } } }
      }
      // The Host returned an actual id before it could have been catalogued:
      // admit it through the public official catalogue (at most two sequential
      // refreshes, never polling, never a second create).
      const admission = await this.admitCatalogue(actualId, captured, request.signal)
      if (admission !== 'admitted') {
        scope.abort(grant)
        if (admission === 'superseded') {
          return { ownership: 'superseded', outcome: { kind: 'created', handle: { session: { id: actualId } } } }
        }
        return {
          ownership: 'current',
          outcome: {
            kind: 'published-with-error',
            sessionId: actualId,
            error: {
              code: 'session/reconcile-failed',
              message: 'the published Session could not be admitted into Client state: the official catalogue does not list it',
            },
          },
        }
      }
      // A declined named candidate keeps the existing best-effort projection
      // reload. The actual identity is the only committed one.
      const declined = grant.requestedSessionId
      if (declined !== undefined && declined !== actualId && ownership() === 'current') {
        runDetached('declined blank Session projection reload', () => this.sessions.refreshProjections(declined), {
          diag: this.diag,
          sessionId: () => declined,
        })
      }
      if (ownership() === 'superseded') {
        scope.abort(grant)
        return { ownership: 'superseded', outcome: { kind: 'created', handle: { session: { id: actualId } } } }
      }
      return this.ownPublishedSession(actualId, ownership, request.signal, grant, scope)
    } finally {
      // Success binds the exact retained wrapper before the pending scope ends;
      // failure abandons the provisional token, then sync may revoke it.
      scope.end()
    }
  }

  /**
   * Take Client generation ownership of a just-published Session.
   *
   * A retain failure is POST-PUBLICATION: the identity stays authoritative and
   * creation must never be retried, so it settles `published-with-error`
   * carrying the published id rather than pretending nothing was created.
   *
   * `retain` publishes reference counts and can synchronously notify a
   * subscriber that cancels/supersedes the navigation, so ownership is re-read
   * AFTER acquisition on BOTH paths: a superseded create must release the new
   * generation instead of handing it to a caller that will discard it (a leak),
   * and an acquisition refused by an already-aborted signal is `superseded`,
   * never a fabricated `current`.
   */
  private ownPublishedSession(
    id: string,
    ownership: () => OperationOwnership,
    signal: AbortSignal | undefined,
    grant: SessionAllocationGrant,
    scope: SessionAllocationAcquisition,
  ): CreateResult {
    let owner: MainSurfaceReference
    try {
      owner = acquireMainSurfaceReference(this.sessions, id, signal)
    } catch (error) {
      scope.abort(grant)
      return {
        ownership: ownership(),
        outcome: {
          kind: 'published-with-error',
          sessionId: id,
          error: { code: 'session/reconcile-failed', message: `the created Session could not be retained in Client state: ${remoteFailureMessage(error)}` },
        },
      }
    }
    if (ownership() === 'superseded') {
      this.releaseThenAbort(owner, () => scope.abort(grant), 'published Session supersession')
      return { ownership: 'superseded', outcome: { kind: 'created', handle: { session: { id } } } }
    }
    let bound: MainSurfaceReference
    try {
      bound = scope.bind(grant, owner)
    } catch (error) {
      this.releaseThenAbort(owner, () => scope.abort(grant), 'published Session binding')
      return {
        ownership: ownership(),
        outcome: {
          kind: 'published-with-error',
          sessionId: id,
          error: { code: 'session/reconcile-failed', message: `the created Session ownership could not be bound: ${remoteFailureMessage(error)}` },
        },
      }
    }
    return { ownership: 'current', outcome: { kind: 'created', handle: { session: { id }, client: bound } } }
  }

  /** Release the retained reference FIRST; only a PROVEN release may abandon
   *  the provisional Host claim. A throwing official release keeps the exact
   *  claim conservatively (the reference is not proven retired), so occupancy
   *  is never lost while the reference may still be live. */
  private releaseThenAbort(owner: MainSurfaceReference, abort: () => void, label: string): void {
    try {
      owner.release()
    } catch (error) {
      this.diag.error(`${label}: retained reference release failed; provisional claim kept`, {
        error: remoteFailureMessage(error),
      })
      return
    }
    abort()
  }

  /**
   * Bounded public catalogue admission for an actual Host-created identity:
   * the current membership is authoritative; a missing row triggers at most two
   * sequential official refreshes (the first may JOIN a pre-publication pull).
   * No polling, placeholder write, private store access or second create.
   */
  private async admitCatalogue(
    sessionId: string,
    captured: unknown,
    signal: AbortSignal | undefined,
  ): Promise<'admitted' | 'superseded' | 'failed'> {
    const member = (): boolean => this.sessions.list.getSnapshot().ids.some(id => String(id) === sessionId)
    if (member()) return 'admitted'
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (isAborted(signal) || !Object.is(captured, this.generation.getSnapshot())) return 'superseded'
      try {
        await this.sessions.refresh()
      } catch {
        if (isAborted(signal) || !Object.is(captured, this.generation.getSnapshot())) return 'superseded'
        return 'failed'
      }
      if (isAborted(signal) || !Object.is(captured, this.generation.getSnapshot())) return 'superseded'
      if (member()) return 'admitted'
    }
    return 'failed'
  }

  async open(request: OpenSessionRequest): Promise<OpenResult> {
    if (isAborted(request.signal)) return { ownership: 'current', outcome: { kind: 'cancelled' } }
    // v2 §0.5: open is Client-local selection, but it still requires a valid
    // current Client generation; a disconnected Client cannot select.
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      return { ownership: 'current', outcome: { kind: 'unavailable', message: `session "${request.sessionId}" cannot be opened: the remote connection is not connected` } }
    }
    // SB-3: the archive admission happens BEFORE the irreversible `retain`. A
    // ready root view is synchronous; an UNKNOWN view waits on the SAME root
    // observation (one bounded wait) and never opens a second follow.
    const archiveCurrent = (): boolean => {
      if (isAborted(request.signal) || !Object.is(captured, this.generation.getSnapshot())) return false
      return this.archiveEligibility(request.sessionId) === 'current'
    }
    const refuseArchiveBeforeRetain = (): OpenResult | undefined => {
      if (isAborted(request.signal)) return { ownership: 'current', outcome: { kind: 'cancelled' } }
      if (!Object.is(captured, this.generation.getSnapshot())) {
        return { ownership: 'superseded', outcome: { kind: 'cancelled' } }
      }
      if (archiveCurrent()) return undefined
      const state = this.archiveEligibility(request.sessionId)
      return {
        ownership: 'current',
        outcome: {
          kind: 'unavailable',
          message: archiveOpenRefusal(request.sessionId, state === 'archived' ? 'archived' : 'unknown', false),
        },
      }
    }
    const knownBefore = this.archiveEligibility(request.sessionId)
    if (knownBefore === 'unknown') {
      const resolved = await this.waitForArchiveState(captured, request.sessionId, request.signal)
      if (resolved === 'cancelled') return { ownership: 'current', outcome: { kind: 'cancelled' } }
      if (resolved === 'superseded') return { ownership: 'superseded', outcome: { kind: 'cancelled' } }
      if (resolved !== 'current') {
        return {
          ownership: 'current',
          outcome: { kind: 'unavailable', message: archiveOpenRefusal(request.sessionId, resolved, false) },
        }
      }
    } else if (knownBefore !== 'current') {
      return {
        ownership: 'current',
        outcome: { kind: 'unavailable', message: archiveOpenRefusal(request.sessionId, knownBefore, false) },
      }
    }
    // Explicit main-surface reservation: the Host admits THIS main view before
    // the irreversible retain. The reexec child is the only transfer path.
    const scope = this.allocation.beginAcquisition(request.signal)
    let grant: SessionAllocationGrant
    try {
      grant = await scope.reserve(
        request.sessionId,
        request.handoffRestore === 'same-host-transfer' ? { handoff: true } : undefined,
      )
    } catch (error) {
      scope.end()
      if (isAborted(request.signal)) return { ownership: 'current', outcome: { kind: 'cancelled' } }
      if (!Object.is(captured, this.generation.getSnapshot())) {
        return { ownership: 'superseded', outcome: { kind: 'cancelled' } }
      }
      // A dispatched cancellation is NOT proof the Host refused the
      // reservation; the open taxonomy has no indeterminate outcome, so report
      // it as unavailable rather than claiming a definite client cancellation.
      // A later owned cut revokes any claim the Host committed without a reply.
      // A reserve refusal/unknown never proves the target opened; the explicit
      // open taxonomy stays opened/unavailable/cancelled.
      return {
        ownership: 'current',
        outcome: {
          kind: 'unavailable',
          message: `session "${request.sessionId}" cannot be opened: ${remoteFailureMessage(error)}`,
        },
      }
    }
    let abandoned = false
    const abandonGrant = (): void => {
      if (abandoned) return
      abandoned = true
      scope.abort(grant)
    }
    try {
    // The SAME operation-local admission is consumed immediately before the
    // irreversible retain: a root fact observed while the readiness wait was
    // in flight refuses with zero acquisition.
    const refusedBeforeRetain = refuseArchiveBeforeRetain()
    if (refusedBeforeRetain !== undefined) {
      abandonGrant()
      return refusedBeforeRetain
    }
    // published acquisition IS `retain`: it materializes the exact generation
    // (and starts its initial history open) without moving any Client-global
    // selection. An unknown identity throws instead of silently succeeding.
    let owner: MainSurfaceReference
    try {
      owner = acquireMainSurfaceReference(this.sessions, request.sessionId, request.signal)
    } catch (error) {
      abandonGrant()
      // A mid-acquisition abort is a client-local cancellation; anything else
      // is an unavailable identity (never a fabricated Host outcome).
      if (isAborted(request.signal)) return { ownership: 'current', outcome: { kind: 'cancelled' } }
      return { ownership: 'current', outcome: { kind: 'unavailable', message: `session "${request.sessionId}" is not available in Client state: ${remoteFailureMessage(error)}` } }
    }
    // `retain` publishes local reference counts and can synchronously notify
    // subscribers, so a navigation cancelled from that notification is a real
    // post-acquisition supersession: never leak the new generation's ownership.
    if (!Object.is(captured, this.generation.getSnapshot()) || isAborted(request.signal)) {
      this.releaseThenAbort(owner, abandonGrant, 'open supersession')
      return { ownership: 'superseded', outcome: { kind: 'cancelled' } }
    }
    // The official `Session.doOpen` records a failed initial history open as
    // `openState: 'error'` on the retained generation and RESOLVES the ready
    // promise. An explicit open/resume must therefore wait for the settlement
    // and read the state: `retain` success is NOT a successful history open.
    // Without this check the application would commit B while B's history
    // failed, replacing A and its draft with an unreadable session.
    //
    // The state must be terminal `open`, not merely "not error". The official
    // `Session.resync()` (an address replacement during child-viewer
    // discovery) invalidates the old open and reopens the SAME binding: the
    // old `ready` can resolve while the new generation is `cold`/`loading`.
    // That is also fail-closed — a stale completion must never commit history
    // this reference no longer proves.
    try {
      await owner.ready
    } catch (error) {
      this.releaseThenAbort(owner, abandonGrant, 'open readiness')
      if (!Object.is(captured, this.generation.getSnapshot())) {
        return { ownership: 'superseded', outcome: { kind: 'cancelled' } }
      }
      if (isAborted(request.signal)) {
        return { ownership: 'superseded', outcome: { kind: 'cancelled' } }
      }
      return {
        ownership: 'current',
        outcome: {
          kind: 'unavailable',
          message: `session "${request.sessionId}" failed to open: ${remoteFailureMessage(error)}`,
        },
      }
    }
    // The wait can outlive the navigation/Connection: release the generation
    // exactly once and commit nothing. If the OFFICIAL open already reached
    // `open`, the Host may have opened the target even though this Client lost
    // currentness; report `opened + superseded` so the runtime classifies it
    // indeterminate rather than a proven non-execution.
    if (isAborted(request.signal) || !Object.is(captured, this.generation.getSnapshot())) {
      // Check the OFFICIAL open state BEFORE treating an abort as a proven
      // pre-open cancellation: ready may already have resolved with
      // `openState:'open'`, in which case the Host may have opened the target
      // and the operation is indeterminate, not a definite non-execution.
      const stateAtLoss = owner.openState()
      this.releaseThenAbort(owner, abandonGrant, 'open currentness loss')
      if (stateAtLoss.openState === 'open') {
        return {
          ownership: 'superseded',
          outcome: { kind: 'opened', handle: { session: { id: request.sessionId } } },
        }
      }
      return { ownership: 'superseded', outcome: { kind: 'cancelled' } }
    }
    // SB-3: the post-acquisition admission is synchronous against the SAME
    // root fact. Unknown or archived releases the exact acquired reference
    // once and never publishes it.
    const knownAfter = this.archiveEligibility(request.sessionId)
    if (knownAfter !== 'current') {
      this.releaseThenAbort(owner, abandonGrant, 'open archive refusal')
      return {
        ownership: 'current',
        outcome: { kind: 'unavailable', message: archiveOpenRefusal(request.sessionId, knownAfter, true) },
      }
    }
    // Final opened cut: read the SAME root fact after the last acquire await
    // and before the opened result is handed to the caller's publication.
    // Unknown is not an archive proof, so it refuses exactly like archived.
    // A lost generation/abort keeps the EXISTING opened-indeterminate
    // classification (the official open may already have reached `open`).
    if (isAborted(request.signal) || !Object.is(captured, this.generation.getSnapshot())) {
      const stateAtLoss = owner.openState()
      this.releaseThenAbort(owner, abandonGrant, 'open currentness loss')
      if (stateAtLoss.openState === 'open') {
        return {
          ownership: 'superseded',
          outcome: { kind: 'opened', handle: { session: { id: request.sessionId } } },
        }
      }
      return { ownership: 'superseded', outcome: { kind: 'cancelled' } }
    }
    const finalState = this.archiveEligibility(request.sessionId)
    if (finalState !== 'current') {
      this.releaseThenAbort(owner, abandonGrant, 'open final archive refusal')
      return {
        ownership: 'current',
        outcome: { kind: 'unavailable', message: archiveOpenRefusal(request.sessionId, finalState, true) },
      }
    }
    const opened = owner.openState()
    if (opened.openState !== 'open') {
      this.releaseThenAbort(owner, abandonGrant, 'open history refusal')
      const reason = opened.openState === 'error'
        ? (opened.openError === undefined || opened.openError === null
            ? 'the official initial history open failed'
            : remoteFailureMessage(opened.openError))
        : opened.openState === undefined
          ? 'the official open state is unavailable'
          : `the official history open is not settled (state: ${opened.openState})`
      return {
        ownership: 'current',
        outcome: { kind: 'unavailable', message: `session "${request.sessionId}" failed to open: ${reason}` },
      }
    }
    let bound: MainSurfaceReference
    try {
      bound = scope.bind(grant, owner)
    } catch (error) {
      this.releaseThenAbort(owner, abandonGrant, 'open ownership binding')
      return {
        ownership: 'current',
        outcome: {
          kind: 'unavailable',
          message: `session "${request.sessionId}" could not bind its main-surface ownership: ${remoteFailureMessage(error)}`,
        },
      }
    }
    return {
      ownership: 'current',
      outcome: {
        kind: 'opened',
        handle: { session: { id: request.sessionId }, client: bound, archiveCurrent },
      },
    }
    } finally {
      scope.end()
    }
  }

  /** The single root-readiness wait for an UNKNOWN archive view: subscribe to
   *  the SAME Client-root observation, re-read immediately, and resolve on the
   *  next known state, the SAME captured generation disappearing, a terminal
   *  failure, an abort, or the one bounded deadline. No second follow, no
   *  frame count, no retry. */
  private async waitForArchiveState(
    captured: NonNullable<ReturnType<RemoteConnectionGenerationSource['getSnapshot']>>,
    sessionId: string,
    signal: AbortSignal | undefined,
  ): Promise<SessionArchiveEligibility | 'cancelled' | 'superseded'> {
    if (isAborted(signal)) return 'cancelled'
    const subscribe = this.archiveSubscribe
    if (subscribe === undefined) return 'unknown'
    if (this.archiveTerminal?.() === true) return 'unknown'
    const state = await new Promise<SessionArchiveEligibility | 'cancelled' | 'superseded'>((resolve) => {
      let settled = false
      let off = (): void => {}
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (next: SessionArchiveEligibility | 'cancelled' | 'superseded'): void => {
        if (settled) return
        settled = true
        off()
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(next)
      }
      const onAbort = (): void => finish('cancelled')
      off = subscribe(() => {
        // A Connection rollover during the wait is a supersession: the SAME
        // captured generation can no longer authorize the open.
        if (!Object.is(captured, this.generation.getSnapshot())) {
          finish('superseded')
          return
        }
        const next = this.archiveEligibility(sessionId)
        if (next !== 'unknown') finish(next)
        else if (this.archiveTerminal?.() === true) finish('unknown')
      })
      timer = setTimeout(() => finish('unknown'), ARCHIVE_READY_TIMEOUT_MS)
      signal?.addEventListener('abort', onAbort, { once: true })
      const now = this.archiveEligibility(sessionId)
      if (now !== 'unknown') finish(now)
    })
    if (state === 'cancelled' || state === 'superseded') return state
    if (!Object.is(captured, this.generation.getSnapshot())) return 'superseded'
    return state
  }

  async fork(request: ForkSessionRequest): Promise<ForkResult> {
    // The semantic port accepts only canonical event sequences; the official
    // Host treats an explicit `atSeq` as the EXACT inclusive event cut
    // and rejects a nonexistent one, so this adapter must not create a
    // Remote-only normalization rule on top of it.
    if (request.atSeq !== undefined
      && (!Number.isSafeInteger(request.atSeq) || request.atSeq < 0)) {
      return { ownership: 'current', outcome: { kind: 'rejected', error: { code: 'gateway/bad-request', message: 'atSeq must be a non-negative safe integer' } } }
    }
    const selected = request.selected
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      // CLIENT-LOCAL pre-dispatch refusal: nothing was dispatched, so there is
      // no Host settlement. `session/fork-unavailable` is a PROVEN Host
      // business refusal (no legal fork boundary) and must never be reused for
      // "this client is not connected".
      return { ownership: 'current', outcome: { kind: 'unavailable', message: 'the remote connection is not connected' } }
    }
    const ownership = (): OperationOwnership =>
      Object.is(captured, this.generation.getSnapshot()) ? 'current' : 'superseded'
    if (selected !== undefined && !selected.canDispatch()) {
      return {
        ownership: ownership(),
        outcome: { kind: 'unavailable', message: 'the Session view changed before fork dispatch' },
      }
    }
    // The official callback is the ONE publication proof before its own
    // increaseTitle rename can fail. It is a business receipt only: no UI, no
    // generation discard, no retain/adopt and no extra title RPC.
    let publishedId: string | undefined
    let childId: string
    try {
      // The official ClientSessions fork owns Host dispatch, child identity,
      // cut, lineage, workspace, the optional child title increment and
      // Client-state reconciliation. This is one call only; no retry is legal
      // for any failure below. `allowMigration: false` is always explicit:
      // deriving a child must never silently migrate the source record — only
      // the user's explicit open/resume may.
      childId = String(await this.sessions.fork(selected === undefined
        ? {
            sessionId: request.sourceSessionId,
            ...request.atSeq === undefined ? {} : { atSeq: request.atSeq },
            allowMigration: false,
          }
        : {
            sessionId: request.sourceSessionId,
            allowMigration: false,
            increaseTitle: true,
            onCreated: (id) => { publishedId = String(id) },
          }))
    } catch (error) {
      if (publishedId !== undefined) {
        // The child was really published; the failure is its follow-up title /
        // post-publication step. The exact id stays authoritative and is never
        // reported as a zero-write refusal or retried.
        const attachFailure = publishedSessionId(error) === publishedId
        return {
          ownership: ownership(),
          outcome: {
            kind: 'published-with-error',
            sessionId: publishedId,
            error: {
              code: attachFailure
                ? errorCode(error) ?? 'session/workspace-attach-failed'
                : 'session/fork-child-title-failed',
              message: remoteFailureMessage(error),
            },
          },
        }
      }
      return { ownership: ownership(), outcome: classifyForkFailure(error) }
    }
    if (childId === '') {
      return {
        ownership: ownership(),
        outcome: { kind: 'indeterminate', error: { code: 'session/fork-result-invalid', message: 'the Host returned an unusable fork Session id' } },
      }
    }
    // Publication only (D2.4): a resolved child is catalogued, NOT retained and
    // NOT guaranteed to have a binding. A reconnect after dispatch does not
    // turn a known Host success into an error; the child is real, but the old
    // Client navigation no longer owns it. Retention happens when the caller's
    // navigation adopts the child through `open()`.
    return { ownership: ownership(), outcome: { kind: 'forked', handle: { session: { id: childId } } } }
  }
}
