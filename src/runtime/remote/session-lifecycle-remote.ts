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
 * 1. Create maps to ONE official `ClientSessions.create()` for ordinary and
 *    explicit-preset creates alike: rc.2 takes `{sessionId, cwd, agentPreset}`
 *    and records the published catalog row itself, so there is no raw
 *    `session.create` path, no `sessions.refresh()` reconciliation and no
 *    `create()` + `agentPresets.select()` emulation. The adapter then RETAINS
 *    the returned id for the TUI's visible main surface. A locally superseded
 *    navigation still reports the real publication but takes no ownership.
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
    readonly archivedSessionIds?: readonly string[]
    readonly pinnedSessionIds?: readonly string[]
  }
  readonly workspace?: RemoteWorkspaceViewLike
  readonly workspaceId?: string
  readonly workspaceIds?: readonly string[]
  readonly archivedSessionIds?: readonly string[]
  readonly pinnedSessionIds?: readonly string[]
}

/** One official Workspace row (`WorkspaceView`): the stable id, the Host
 *  canonical directory, the user-visible title and the header-validated
 *  Session membership. */
export interface RemoteWorkspaceViewLike {
  readonly workspaceId: string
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
  /** The official rc.2 `create()`: ordinary and explicit-preset creates are
   * the SAME call — `agentPreset` is a creation-time input the Host consumes
   * atomically, and the Client records the published catalog row before
   * resolving. The optional argument shape mirrors the published `ISessions`.
   * The durable directory is NEVER an input: the Host resolves it from the
   * named official Workspace. */
  create(opts?: {
    workspaceId?: string
    sessionId?: string
    agentPreset?: string
  }): Promise<string>
  /** The official rc.2 `fork()`. `allowMigration:false` refuses source
   * migration; omission preserves the Host default (which may migrate). */
  fork(opts: {
    readonly sessionId: string
    readonly atSeq?: number
    readonly allowMigration?: boolean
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
  readonly origin?: 'subagent'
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
export class RemoteSessionLifecycle implements SessionLifecycle {
  private readonly sessions: RemoteLifecycleSessions
  private readonly generation: RemoteConnectionGenerationSource
  private readonly workspace: RemoteWorkspaceNamespaceLike
  private readonly sessionList: RemoteSessionListSourceLike
  /** SB-3: the Client-root archive fact. The split Client always supplies it;
   *  an omitted capability admits (no archive feature exists without it). */
  private readonly archiveEligibility: (sessionId: string) => SessionArchiveEligibility
  /** The root observation's accepted-view revision, when the composition can
   *  provide it. A bounded archive proof is valid only while this revision is
   *  unchanged (a newer root fact or an invalidation supersedes it). */
  private readonly archiveRevision: (() => number) | undefined
  private readonly diag = createDiag()
  private readonly workspaceNewProofs = new WeakMap<WorkspaceNewConversationCapture, WorkspaceNewConversationProof>()

  constructor(
    sessions: RemoteLifecycleSessions,
    generation: RemoteConnectionGenerationSource,
    workspace: RemoteWorkspaceNamespaceLike,
    sessionList: RemoteSessionListSourceLike,
    archiveEligibility?: (sessionId: string) => SessionArchiveEligibility,
    archiveRevision?: () => number,
  ) {
    this.sessions = sessions
    this.generation = generation
    this.workspace = workspace
    this.sessionList = sessionList
    this.archiveEligibility = archiveEligibility ?? (() => 'current')
    this.archiveRevision = archiveRevision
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
        || (row.origin !== undefined && row.origin !== 'subagent')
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

  private workspaceNewCandidate(
    proof: WorkspaceNewConversationProof,
    agentPreset: string | undefined,
  ): string | undefined {
    const members = new Set(proof.workspace.sessionIds)
    const archived = new Set(proof.archivedSessionIds)
    for (const row of proof.rows) {
      if (row.blank !== true || row.origin === 'subagent' || archived.has(row.sessionId)) continue
      if (row.cwd !== proof.workspace.path || !members.has(row.sessionId)) continue
      const listedPreset = row.projections?.values?.agentPreset
      if (agentPreset !== undefined && typeof listedPreset === 'string' && listedPreset !== agentPreset) continue
      return row.sessionId
    }
    return undefined
  }

  async create(request: CreateSessionRequest): Promise<CreateResult> {
    // A provable PRE-dispatch cancellation is `cancelled` (never a throw).
    if (isAborted(request.signal)) return { ownership: 'current', outcome: { kind: 'cancelled' } }
    const workspaceId = request.workspaceId
    const captured = request.capture?.generation ?? this.generation.getSnapshot()
    // A disconnected client must not dispatch through stale/queued state.
    if (captured === undefined) return { ownership: 'current', outcome: { kind: 'cancelled' } }
    if (request.capture !== undefined && !Object.is(captured, this.generation.getSnapshot())) {
      return { ownership: 'superseded', outcome: { kind: 'cancelled' } }
    }
    // Ownership is a SEPARATE axis (v2 §0.2.1): a reconnect or a post-dispatch
    // abort means this result no longer owns the surface — it does NOT prove
    // the Host did not create the Session.
    const ownership = (): OperationOwnership =>
      !Object.is(captured, this.generation.getSnapshot()) || isAborted(request.signal)
        ? 'superseded'
        : 'current'
    let candidateId: string | undefined
    if (request.capture !== undefined) {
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
      candidateId = this.workspaceNewCandidate(proof, request.agentPreset)
    } else {
      candidateId = request.sessionId
    }
    // ONE official Client create for every create: rc.2 `ClientSessions.create`
    // accepts `agentPreset` as a creation-time input and records the published
    // catalog row before resolving, so `retain()` below is immediately valid.
    // The workspace id is the SINGLE directory authority; `cwd` is never sent.
    let id: unknown
    try {
      id = await this.sessions.create({
        workspaceId,
        ...(candidateId === undefined ? {} : { sessionId: candidateId }),
        ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }),
      })
    } catch (error) {
      return { ownership: ownership(), outcome: classifyCreateFailure(error, candidateId ?? request.sessionId) }
    }
    // The wire envelope parser does not validate the nested payload: a
    // malformed success must not fake a created Session identity.
    if (typeof id !== 'string' || id === '') {
      return {
        ownership: ownership(),
        outcome: {
          kind: 'indeterminate',
          error: { code: 'session/create-result-invalid', message: 'the Host returned an unusable Session id' },
          ...(candidateId === undefined && request.sessionId === undefined ? {} : { requestedSessionId: candidateId ?? request.sessionId }),
        },
      }
    }
    const namedCandidate = candidateId
    if (namedCandidate !== undefined && namedCandidate !== id && ownership() === 'current') {
      runDetached('declined blank Session projection reload', () => this.sessions.refreshProjections(namedCandidate), {
        diag: this.diag,
        sessionId: () => namedCandidate,
      })
    }
    const handle: SessionHandle = { session: { id } }
    // The Host success is the authoritative publication. A navigation that was
    // superseded while the create was in flight must NOT take Client ownership:
    // the child stays real and catalogued for a later explicit open.
    if (ownership() === 'superseded') return { ownership: 'superseded', outcome: { kind: 'created', handle } }
    return this.ownPublishedSession(id, ownership, request.signal)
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
  ): CreateResult {
    let owner: MainSurfaceReference
    try {
      owner = acquireMainSurfaceReference(this.sessions, id, signal)
    } catch (error) {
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
      owner.release()
      return { ownership: 'superseded', outcome: { kind: 'created', handle: { session: { id } } } }
    }
    return { ownership: 'current', outcome: { kind: 'created', handle: { session: { id }, client: owner } } }
  }

  async open(request: OpenSessionRequest): Promise<OpenResult> {
    if (isAborted(request.signal)) return { ownership: 'current', outcome: { kind: 'cancelled' } }
    // v2 §0.5: open is Client-local selection, but it still requires a valid
    // current Client generation; a disconnected Client cannot select.
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      return { ownership: 'current', outcome: { kind: 'unavailable', message: `session "${request.sessionId}" cannot be opened: the remote connection is not connected` } }
    }
    // SB-3: the archive eligibility proof happens BEFORE the irreversible
    // `retain`. A ready root view is SYNCHRONOUS (zero new await, preserving
    // every existing ordering guarantee); an unknown view performs ONE bounded
    // baseline read on the captured generation (never retaining the target).
    // Archived/unknown targets are refused with zero retain.
    // The bounded read that proved this exact target current on the captured
    // generation (only an UNKNOWN root view needs one). The proof records the
    // root revision it was made against: a newer root fact or an invalidation
    // supersedes it, so a historical success is never re-authorised.
    let boundedProof: { readonly revision: number | undefined } | undefined
    const archiveCurrent = (): boolean => {
      if (isAborted(request.signal) || !Object.is(captured, this.generation.getSnapshot())) return false
      const state = this.archiveEligibility(request.sessionId)
      if (state === 'current') return true
      if (state === 'archived') return false
      // A still-unknown root is admissible only on the SAME transport
      // generation whose bounded read proved this exact target current AND
      // whose observed root revision has not moved since that proof.
      if (boundedProof === undefined) return false
      if (this.archiveRevision === undefined) return true
      return this.archiveRevision() === boundedProof.revision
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
    if (knownBefore !== 'unknown') {
      if (knownBefore !== 'current') {
        return { ownership: 'current', outcome: { kind: 'unavailable', message: archiveOpenRefusal(request.sessionId, knownBefore, false) } }
      }
    } else {
      const before = await this.proveArchiveEligibility(captured, request.sessionId, request.signal)
      if (before.kind === 'cancelled') return { ownership: 'current', outcome: { kind: 'cancelled' } }
      if (before.kind === 'superseded') return { ownership: 'superseded', outcome: { kind: 'cancelled' } }
      if (before.kind !== 'current') {
        return { ownership: 'current', outcome: { kind: 'unavailable', message: archiveOpenRefusal(request.sessionId, before.kind, false) } }
      }
      boundedProof = before.proof
    }
    // The SAME operation-local proof is consumed immediately before the
    // irreversible retain: a root fact observed while the bounded read was in
    // flight refuses with zero acquisition.
    const refusedBeforeRetain = refuseArchiveBeforeRetain()
    if (refusedBeforeRetain !== undefined) return refusedBeforeRetain
    // published acquisition IS `retain`: it materializes the exact generation
    // (and starts its initial history open) without moving any Client-global
    // selection. An unknown identity throws instead of silently succeeding.
    let owner: MainSurfaceReference
    try {
      owner = acquireMainSurfaceReference(this.sessions, request.sessionId, request.signal)
    } catch (error) {
      // A mid-acquisition abort is a client-local cancellation; anything else
      // is an unavailable identity (never a fabricated Host outcome).
      if (isAborted(request.signal)) return { ownership: 'current', outcome: { kind: 'cancelled' } }
      return { ownership: 'current', outcome: { kind: 'unavailable', message: `session "${request.sessionId}" is not available in Client state: ${remoteFailureMessage(error)}` } }
    }
    // `retain` publishes local reference counts and can synchronously notify
    // subscribers, so a navigation cancelled from that notification is a real
    // post-acquisition supersession: never leak the new generation's ownership.
    if (!Object.is(captured, this.generation.getSnapshot()) || isAborted(request.signal)) {
      owner.release()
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
      owner.release()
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
      owner.release()
      if (stateAtLoss.openState === 'open') {
        return {
          ownership: 'superseded',
          outcome: { kind: 'opened', handle: { session: { id: request.sessionId } } },
        }
      }
      return { ownership: 'superseded', outcome: { kind: 'cancelled' } }
    }
    // SB-3: re-prove the archive eligibility AFTER the acquisition await. A
    // ready root view is read synchronously here too; only an unknown view
    // pays the ONE bounded proof. The exact reference is released once and the
    // target is never published, even when the official open had already
    // reached `open`.
    const knownAfter = this.archiveEligibility(request.sessionId)
    if (knownAfter !== 'unknown') {
      if (knownAfter !== 'current') {
        owner.release()
        return { ownership: 'current', outcome: { kind: 'unavailable', message: archiveOpenRefusal(request.sessionId, knownAfter, true) } }
      }
    } else {
      const after = await this.proveArchiveEligibility(captured, request.sessionId, request.signal)
      if (after.kind === 'cancelled') {
        owner.release()
        return { ownership: 'superseded', outcome: { kind: 'cancelled' } }
      }
      if (after.kind === 'superseded') {
        const stateAtLoss = owner.openState()
        owner.release()
        if (stateAtLoss.openState === 'open') {
          return {
            ownership: 'superseded',
            outcome: { kind: 'opened', handle: { session: { id: request.sessionId } } },
          }
        }
        return { ownership: 'superseded', outcome: { kind: 'cancelled' } }
      }
      if (after.kind !== 'current') {
        owner.release()
        return { ownership: 'current', outcome: { kind: 'unavailable', message: archiveOpenRefusal(request.sessionId, after.kind, true) } }
      }
      boundedProof = after.proof
    }
    // Final opened cut: consume the SAME proof after the last acquire await and
    // before the opened result is handed to the caller's publication. A lost
    // generation/abort keeps the EXISTING opened-indeterminate classification
    // (the official open may already have reached `open`); only an observed
    // archive fact is a definite refusal.
    if (isAborted(request.signal) || !Object.is(captured, this.generation.getSnapshot())) {
      const stateAtLoss = owner.openState()
      owner.release()
      if (stateAtLoss.openState === 'open') {
        return {
          ownership: 'superseded',
          outcome: { kind: 'opened', handle: { session: { id: request.sessionId } } },
        }
      }
      return { ownership: 'superseded', outcome: { kind: 'cancelled' } }
    }
    if (!archiveCurrent()) {
      owner.release()
      const state = this.archiveEligibility(request.sessionId)
      return {
        ownership: 'current',
        outcome: {
          kind: 'unavailable',
          message: archiveOpenRefusal(request.sessionId, state === 'archived' ? 'archived' : 'unknown', true),
        },
      }
    }
    const opened = owner.openState()
    if (opened.openState !== 'open') {
      owner.release()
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
    return {
      ownership: 'current',
      outcome: {
        kind: 'opened',
        handle: { session: { id: request.sessionId }, client: owner, archiveCurrent },
      },
    }
  }

  /** ONE bounded archive eligibility proof for an UNKNOWN root view: one
   *  baseline read on the captured generation. Cancellation/supersession keep
   *  their own signals. */
  private async proveArchiveEligibility(
    captured: NonNullable<ReturnType<RemoteConnectionGenerationSource['getSnapshot']>>,
    sessionId: string,
    signal: AbortSignal | undefined,
  ): Promise<
    | {
      readonly kind: SessionArchiveEligibility
      /** The root revision the bounded read proved against (present only for
       *  an accepted current proof on a still-unknown root). */
      readonly proof?: { readonly revision: number | undefined }
    }
    | { readonly kind: 'cancelled' }
    | { readonly kind: 'superseded' }
  > {
    const revisionAtStart = this.archiveRevision?.()
    try {
      const baseline = await this.readWorkspaceBaseline(captured, signal, undefined, true)
      const read = baseline.archivedSessionIds.includes(sessionId) ? 'archived' : 'current'
      // A root fact observed while the read was in flight WINS over the
      // historical read; only a still-unknown root at the SAME revision lets
      // the bounded result stand.
      const observed = this.archiveEligibility(sessionId)
      if (observed !== 'unknown') return { kind: observed }
      if (this.archiveRevision !== undefined && this.archiveRevision() !== revisionAtStart) {
        return { kind: 'unknown' }
      }
      return { kind: read, proof: { revision: revisionAtStart } }
    } catch {
      // The bounded read itself is the proof attempt. Its failure does not
      // decide cancellation/ownership: the official generation and the caller
      // signal do, exactly like every other pre-selection await.
      if (isAborted(signal)) return { kind: 'cancelled' }
      if (!Object.is(captured, this.generation.getSnapshot())) return { kind: 'superseded' }
      return { kind: 'unknown' }
    }
  }

  /**
   * SB-3: release the EXACT retained reference of an open the application's
   * final archive cut refused. The Host keeps the Session; this Client only
   * drops its own reference, once.
   */
  async releaseUnpublished(handle: SessionHandle): Promise<void> {
    clientOwnerOf(handle)?.release()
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
    let childId: string
    try {
      // The official ClientSessions fork owns Host dispatch, child identity,
      // cut, lineage, workspace and Client-state reconciliation. This is one
      // call only; no retry is legal for any failure below. `allowMigration:
      // false` is always explicit: deriving a child must never silently migrate
      // the source record — only the user's explicit open/resume may.
      childId = String(await this.sessions.fork({
        sessionId: request.sourceSessionId,
        ...request.atSeq === undefined ? {} : { atSeq: request.atSeq },
        allowMigration: false,
      }))
    } catch (error) {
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
