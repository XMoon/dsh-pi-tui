/**
 * The Remote read-authority adapter (M5-U-A): the ONE Remote implementation of
 * `SessionWorkspaceFactsPort` over the SAME official Client session service,
 * generated `session` namespace, `workspace` namespace and Connection
 * generation every other Remote adapter shares.
 *
 * It never mounts, constructs or caches an official Client/Remote, never
 * retains or opens a Session, never refreshes or re-enumerates the Session
 * corpus (the caller's roster is the only one), and it carries no write method:
 * the reads are the official passive `session.state`, the cold-safe
 * `session.projections`, the official observable Session list and the official
 * reconnecting Workspace stream.
 *
 * Two activity paths share the SAME validators and the SAME
 * `deriveAttention` rule set:
 *
 * - `readActivity` is the EXACT precise sample: one fenced answer for an
 *   explicit roster, used by the qualification probe and focused reads.
 * - `observeActivity` is the per-open INCREMENTAL observation the Session
 *   Browser drives. It publishes the official running projection, borrows only
 *   existing bindings for continued-Question witnesses, and performs bounded
 *   targeted exact reads without scanning or retaining cold history.
 *
 * Failure vocabulary (fixed by the U-A contract, no generic catch):
 *   - `remote-access/denied`                  -> `denied`
 *   - `gateway/invocation-unavailable`       -> `unavailable` (the optional read
 *                                              method is genuinely not registered)
 *   - network/Host/codec/timeout/anything else -> `unknown`
 *   - abort or Connection-generation replacement -> the WHOLE exact sample is
 *     discarded (abort / `SupersededReadError`), never published as current;
 *     an incremental observation revokes its positive facts instead.
 *
 * A `session.projections` null, `migration-required` (cache hints included),
 * or a missing `userQuestions` unit is an UNKNOWN answerable fact, never an
 * empty `active` list.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/session-workspace-facts-remote
 */

import { isRemoteCancellation, remoteFailureCode } from './write-failure.ts'
import { questionIntentSubtype } from '../interaction-port.ts'
import { safeErrorMessage } from '../process/errors.ts'
import { SupersededReadError } from '../read-error.ts'
import {
  SessionBrowserStatusView,
  provenDirectChildIds,
  provenRunningChildCount,
  type SessionBrowserStatusIdentity,
} from '../session-browser-status.ts'
import type { SessionSummary } from '../session-reader-port.ts'
import type {
  ActivityObservation,
  ActivityObservationSnapshot,
  FactState,
  InspectorInvalidation,
  SessionActivityFact,
  SessionInspectorReadResult,
  SessionInspectorSource,
  SessionPendingKind,
  SessionWorkspaceFact,
  SessionWorkspaceFactsPort,
  WorkspaceEnvironmentFact,
  WorkspaceEnvironmentResource,
  WorkspaceFactsFrame,
  WorkspaceFactsHandle,
  WorkspaceFollowMode,
  WorkspaceInvalidatedReason,
} from '../session-workspace-facts-port.ts'
import { completeIdList } from '../session-workspace-facts-port.ts'
import { detachSessionInspector, INSPECTOR_PROJECTION_KEYS } from '../session-inspector-projection.ts'
import type {
  RemoteConnectionGeneration,
  RemoteConnectionGenerationSource,
  RemoteProjectionValues,
  RemoteSessionBinding,
  RemoteSessionListRow,
  RemoteSessionProjectionFace,
  RemoteSessionsReadSource,
} from './session-reader-remote.ts'
import type {
  RemoteWorkspaceFollowFrameLike,
  RemoteWorkspaceNamespaceLike,
  RemoteWorkspaceViewLike,
} from './session-lifecycle-remote.ts'

/** One official passive `session.state` answer subset (`SessionState`). */
export interface RemoteSessionStateLike {
  readonly running: boolean
  readonly pendingInput: readonly string[]
}

/** The official generated `session` namespace subset this adapter reads. */
export interface RemoteSessionFactsRemotes {
  readonly session: {
    state(
      request: { readonly sessionId: string },
      signal?: AbortSignal,
    ): Promise<{ readonly ok: true; readonly value: RemoteSessionStateLike } | { readonly ok: false; readonly error: unknown }>
    projections(
      request: { readonly sessionId: string },
      signal?: AbortSignal,
    ): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: unknown }>
  }
}

/** One item of the official reconnecting Gateway `RemoteStream`. */
export interface RemoteStreamItemLike<Item> {
  /** Monotone physical generation number within this logical stream. */
  readonly generation: number
  readonly value: Item
  /** Cancellation lifetime of the generation that delivered this item. */
  readonly signal: AbortSignal
  /** Mark this generation's opening baseline as accepted. */
  accept(): void
}

/** The official Gateway stream factory's narrow structural face. */
export interface RemoteLogicalStreamLike<Item> extends AsyncIterable<RemoteStreamItemLike<Item>> {
  dispose(): Promise<void>
  /** Interrupt the current physical generation and immediately request a
   *  replacement. */
  restart(): void
}

/** The ONE official-stream source a `recovering` Workspace follow needs: the
 *  SAME `ClientRemote.$stream` receiver and the official same-installation
 *  `RemoteStreamCarrierError` constructor (never a foreign instance). */
export interface RemoteWorkspaceStreamSource {
  readonly stream: (options: {
    readonly name: string
    readonly open: (signal: AbortSignal) => AsyncIterable<RemoteWorkspaceFollowFrameLike>
    readonly ended: (accepted: boolean) => Error
    readonly carrierFailed?: (error: Error) => void
  }) => RemoteLogicalStreamLike<RemoteWorkspaceFollowFrameLike>
  /** The captured official Gateway module's OWN `RemoteStreamCarrierError`. */
  readonly carrierError: new (message: string, options?: ErrorOptions) => Error
}

/** The official forwarded `api-session/status` seat: the SAME method-bound
 *  `$on` the other adapters consume, narrowed to the ONE event this port
 *  observes. Two independent `$on` subscribers are allowed; the Client Session
 *  Manager keeps its own store and listener untouched. */
export interface RemoteSessionStatusEventsLike {
  (event: 'api-session/status', listener: (sessionId: string, running: boolean) => void): () => void
}

/** The official `api-session/added` summary DTO (`SessionSummary`): the Host
 *  uses `sessionId`, not the Client list row's `id`, and carries live
 *  availability/running bits. */
export interface RemoteSessionAddedSummary {
  readonly sessionId: string
  readonly running?: boolean
  readonly agentAvailable?: boolean
  readonly origin?: 'subagent' | 'side' | 'rewind'
  readonly parentSessionId?: string
}

function addedStatusIdentity(summary: RemoteSessionAddedSummary): SessionBrowserStatusIdentity {
  return { sessionId: summary.sessionId, main: (summary.origin !== 'subagent' && summary.origin !== 'side') }
}

/** The narrow one-source face the root status view consumes. */
export interface RemoteSessionBrowserStatusSource {
  readonly sessions: RemoteSessionsReadSource
  readonly connection: { readonly generation: RemoteConnectionGenerationSource }
  readonly initialGeneration: RemoteConnectionGeneration | undefined
  readonly events: RemoteSessionWorkspaceFactsSource['events']
}

/** The ONE process-lifetime Remote root status view. It subscribes to the SAME
 *  method-bound official `$on` seat and the same list/generation the per-open
 *  Activity observer uses; it starts no second stream and performs no read. */
export function createRemoteSessionBrowserStatus(source: RemoteSessionBrowserStatusSource): SessionBrowserStatusView {
  const view = new SessionBrowserStatusView({
    generation: source.connection.generation,
    initialGeneration: source.initialGeneration,
    list: {
      getSnapshot: () => {
        const listed = source.sessions.list.getSnapshot()
        return {
          ready: listed.phase === 'ready',
          ids: listed.ids,
          isMain: id => (listed.byId[id]?.origin !== 'subagent' && listed.byId[id]?.origin !== 'side'),
          runningOf: id => listed.byId[id]?.running,
        }
      },
      subscribe: listener => source.sessions.list.subscribe(listener),
    },
    events: {
      onStatus: listener => source.events.onSessionStatus(listener),
      ...(source.events.onSessionAdded === undefined ? {} : {
        onAdded: listener => source.events.onSessionAdded!((summary) => listener(addedStatusIdentity(summary), summary.running)),
      }),
      ...(source.events.onSessionRemoved === undefined ? {} : {
        onRemoved: listener => source.events.onSessionRemoved!(listener),
      }),
    },
  })
  view.initialize()
  return view
}

/** The one-source runtime face this adapter consumes. */
export interface RemoteSessionWorkspaceFactsSource {
  readonly sessions: RemoteSessionsReadSource
  readonly remote: {
    readonly session: RemoteSessionFactsRemotes['session']
    /** The SAME generated official `workspace` namespace the lifecycle reads. */
    readonly workspace: RemoteWorkspaceNamespaceLike
  }
  readonly connection: { readonly generation: RemoteConnectionGenerationSource }
  /** The official forwarded `api-session/status` seat (the SAME method-bound
   *  `$on` the other adapters consume). It is an OBSERVER: the Client Session
   *  Manager remains the one list/projection store. */
  readonly events: {
    readonly onSessionStatus: (listener: (sessionId: string, running: boolean) => void) => () => void
    readonly onSessionAdded?: (listener: (summary: RemoteSessionAddedSummary) => void) => () => void
    readonly onSessionRemoved?: (listener: (sessionId: string) => void) => () => void
  }
  /** The ONE Client-root status projection, when this adapter is assembled in a
   *  real root composition. Fixtures without it report child count unknown. */
  readonly statusView?: SessionBrowserStatusView
  /** The official reconnecting stream for `recovering` Workspace follows. */
  readonly workspaceStream: RemoteWorkspaceStreamSource
  /** The Client domain's FIRST established Connection generation (captured at
   *  domain mount). `undefined` means this composition never proved an initial
   *  generation, so a `phase=ready` list can never be claimed as a fresh
   *  `running` baseline. */
  readonly initialGeneration: RemoteConnectionGeneration | undefined
}

/** The fixed per-Session passive-read concurrency of the EXACT sample. */
export const SESSION_FACTS_READ_CONCURRENCY = 6

/** The hard ceiling of ACTUAL concurrent Activity unary requests one observation
 *  may hold. It is backpressure, not a cold-roster queue. */
export const ACTIVITY_READ_CAPACITY = 4

/** How long a `recovering` Workspace follow waits for the resumed official
 *  stream to prove a fresh baseline after an invalidation. A stream that never
 *  resumes is a truthful terminal failure, never an indefinite hang. */
export const WORKSPACE_RESUME_TIMEOUT_MS = 20_000

const PENDING_KINDS: readonly SessionPendingKind[] = ['question', 'approval', 'other']
const USER_QUESTIONS_PROJECTION_KEY = 'userQuestions'
const INBOX_PROJECTION_KEY = 'inbox'
const INBOX_LANES = ['next-step', 'next-turn'] as const

/** One active timed Question as the official `userQuestions` projection carries it. */
export interface ProjectedActiveQuestion {
  readonly callId: string
  readonly state: 'open' | 'continued'
  /** The official `AskUserQuestionItem[]` value, validated only to the plan-review intent. */
  readonly planReview: boolean
}

/** One readable timed-Question projection. `queuedReplyCallIds` is `undefined`
 *  when the inbox lane could not be read: an unreadable inbox cannot confirm
 *  that a `continued` call is still answerable. */
export type QuestionProjectionRead =
  | {
    readonly kind: 'known'
    readonly active: readonly ProjectedActiveQuestion[]
    readonly queuedReplyCallIds: ReadonlySet<string> | undefined
  }
  | { readonly kind: 'denied' | 'unavailable' | 'unknown' }

/** One readable passive Session state. */
export type PendingRead =
  | {
    readonly kind: 'known'
    readonly running: boolean
    readonly pendingKinds: readonly SessionPendingKind[]
  }
  | { readonly kind: 'denied' | 'unavailable' | 'unknown' }

/** The attention classification the port publishes for one sampled Session. */
export interface AttentionDerivation {
  readonly attention: SessionActivityFact['attention']
  readonly attentionSourceState: FactState
  readonly continuedQuestionCallIds: readonly string[] | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Classify one official read failure into the fixed read FactState. */
export function classifyReadFailure(error: unknown): 'denied' | 'unavailable' | 'unknown' {
  const code = remoteFailureCode(error)
  if (code === 'remote-access/denied') return 'denied'
  if (code === 'gateway/invocation-unavailable') return 'unavailable'
  return 'unknown'
}

/**
 * Validate one `session.state` answer. A shape the official contract cannot
 * produce is an unknown state, never an empty pending list.
 */
export function readPending(value: unknown): PendingRead {
  if (!isRecord(value)) return { kind: 'unknown' }
  if (typeof value.running !== 'boolean') return { kind: 'unknown' }
  if (!Array.isArray(value.pendingInput)) return { kind: 'unknown' }
  const pendingKinds: SessionPendingKind[] = []
  for (const kind of value.pendingInput) {
    if (typeof kind !== 'string' || !PENDING_KINDS.includes(kind as SessionPendingKind)) return { kind: 'unknown' }
    pendingKinds.push(kind as SessionPendingKind)
  }
  return { kind: 'known', running: value.running, pendingKinds }
}

/** One active question's `plan-review` tag: the ONLY identification the U-A
 *  contract allows (never a title, snippet, tool name or display text).
 *  `undefined` is a malformed official item: the tag is then NOT provable and
 *  the whole projection stays unknown instead of being read as "not plan-review". */
function isPlanReview(questions: unknown): boolean | undefined {
  const subtype = questionIntentSubtype(questions)
  return subtype === undefined ? undefined : subtype === 'plan-review'
}

/** One inbox lane's `user-question-reply` call ids (the queued late answers). */
function queuedReplyCallIds(value: unknown): Set<string> | undefined {
  if (!isRecord(value)) return undefined
  const queued = new Set<string>()
  for (const lane of INBOX_LANES) {
    const messages = value[lane]
    if (!Array.isArray(messages)) return undefined
    for (const message of messages) {
      if (!isRecord(message)) return undefined
      const source = message.source
      if (!isRecord(source)) continue
      if (source.kind !== 'user-question-reply') continue
      if (typeof source.callId !== 'string') return undefined
      queued.add(source.callId)
    }
  }
  return queued
}

/**
 * Read the official `userQuestions` projection unit. The projection must be
 * `sequenced` (an exact event cut); `null`/`migration-required`/absent units
 * are unknown answerable facts.
 */
export function readQuestionProjection(value: unknown): QuestionProjectionRead {
  if (!isRecord(value)) return { kind: 'unknown' }
  if (value.kind !== 'sequenced') return { kind: 'unknown' }
  const values = value.values
  if (!isRecord(values)) return { kind: 'unknown' }
  if (!Object.prototype.hasOwnProperty.call(values, USER_QUESTIONS_PROJECTION_KEY)) return { kind: 'unknown' }
  const view = values[USER_QUESTIONS_PROJECTION_KEY]
  if (!isRecord(view) || !Array.isArray(view.active)) return { kind: 'unknown' }
  const active: ProjectedActiveQuestion[] = []
  for (const entry of view.active) {
    if (!isRecord(entry)) return { kind: 'unknown' }
    if (typeof entry.callId !== 'string' || entry.callId === '') return { kind: 'unknown' }
    if (entry.state !== 'open' && entry.state !== 'continued') return { kind: 'unknown' }
    if (!Array.isArray(entry.questions)) return { kind: 'unknown' }
    const planReview = isPlanReview(entry.questions)
    if (planReview === undefined) return { kind: 'unknown' }
    active.push({ callId: entry.callId, state: entry.state, planReview })
  }
  // The inbox unit is the only source that says a continued call already has
  // a queued reply; an absent or malformed unit is NOT "no queued reply".
  const queued = Object.prototype.hasOwnProperty.call(values, INBOX_PROJECTION_KEY)
    ? queuedReplyCallIds(values[INBOX_PROJECTION_KEY])
    : undefined
  return { kind: 'known', active, queuedReplyCallIds: queued }
}

/**
 * Derive the ONE attention classification from the two official sources.
 * Fixed rules (no degrees of freedom):
 *   1. an unreadable state is unknown;
 *   2. a pending approval is `approval`; a pending question is `plan-review`
 *      only when an active question carries the official `plan-review` intent,
 *      else `question`; a pending `other` is unknown — never a guessed kind;
 *   3. with no Gateway pending, `none` requires a `sequenced` question
 *      projection whose active records and inbox lane are readable and show no
 *      answerable call; an unreadable source is unknown;
 *   4. a still-answerable `continued` call keeps the Session as `question`
 *      (a real answerable fact wins over a pendingInput sample of `[]`);
 *   5. a timed `open` call with NO Gateway pending input is a genuine
 *      source conflict and fails closed to unknown.
 */
export function deriveAttention(
  pending: PendingRead,
  projection: QuestionProjectionRead,
): AttentionDerivation {
  const continuedQuestionCallIds = projection.kind === 'known' && projection.queuedReplyCallIds !== undefined
    ? projection.active
      .filter(entry => entry.state === 'continued' && !projection.queuedReplyCallIds!.has(entry.callId))
      .map(entry => entry.callId)
    : undefined

  if (pending.kind !== 'known') {
    return { attention: 'unknown', attentionSourceState: pending.kind, continuedQuestionCallIds }
  }
  const { pendingKinds } = pending
  if (pendingKinds.includes('approval')) {
    return { attention: 'approval', attentionSourceState: 'known', continuedQuestionCallIds }
  }
  if (pendingKinds.includes('question')) {
    // Only an `open` timed call can be the CURRENT forwarded question; a
    // `continued` entry is a different (already timed-out) interaction. The
    // plan-review intent is claimed only when EVERY such open candidate carries
    // it and none is already answered by a queued reply; an unreadable inbox
    // keeps the generic `question` label instead of guessing.
    let planReview = false
    if (projection.kind === 'known' && projection.queuedReplyCallIds !== undefined) {
      const openCandidates = projection.active.filter(entry =>
        entry.state === 'open' && !projection.queuedReplyCallIds!.has(entry.callId))
      planReview = openCandidates.length > 0 && openCandidates.every(entry => entry.planReview)
    }
    return {
      attention: planReview ? 'plan-review' : 'question',
      attentionSourceState: 'known',
      continuedQuestionCallIds,
    }
  }
  // `other` is a real pending request of a kind this read cannot classify.
  if (pendingKinds.includes('other')) {
    return { attention: 'unknown', attentionSourceState: 'unknown', continuedQuestionCallIds }
  }
  if (projection.kind !== 'known') {
    return { attention: 'unknown', attentionSourceState: projection.kind, continuedQuestionCallIds }
  }
  const queued = projection.queuedReplyCallIds
  if (queued === undefined) {
    // The active records cannot be confirmed answerable without the inbox.
    return { attention: 'unknown', attentionSourceState: 'unknown', continuedQuestionCallIds }
  }
  // Only a `continued` call is a late-answer candidate; `open` is a Gateway
  // pending clue and cannot stand in for one.
  const lateAnswers = projection.active.filter(entry => entry.state === 'continued' && !queued.has(entry.callId))
  if (lateAnswers.length > 0) {
    const planReview = lateAnswers.every(entry => entry.planReview)
    return {
      attention: planReview ? 'plan-review' : 'question',
      attentionSourceState: 'known',
      continuedQuestionCallIds,
    }
  }
  if (projection.active.some(entry => entry.state === 'open' && !queued.has(entry.callId))) {
    // A timed call still open while the Gateway reports no pending input.
    return { attention: 'unknown', attentionSourceState: 'unknown', continuedQuestionCallIds }
  }
  return { attention: 'none', attentionSourceState: 'known', continuedQuestionCallIds }
}

/** Run `work` over `items` with a fixed concurrency and stable result order. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await work(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

/** Project one official `WorkspaceView` into the detached U-A fact. */
function workspaceFactOf(view: RemoteWorkspaceViewLike): SessionWorkspaceFact {
  return {
    workspaceId: view.workspaceId,
    path: view.path,
    // A Host Workspace can exist without a display title (a fresh create);
    // the TUI fact carries display text, so an absent title is empty and the
    // projection applies its own ONE fallback label.
    title: view.title ?? '',
    sessionIds: view.sessionIds.map(String),
    ...(typeof view.defaultEnvironmentId === 'string' && view.defaultEnvironmentId !== ''
      ? { defaultEnvironmentId: view.defaultEnvironmentId }
      : {}),
  }
}

/** Validate and detach one official `EnvironmentView` projection. A malformed
 *  frame is a protocol violation: never fabricate an empty resource list. */
export function workspaceEnvironmentFactOf(raw: unknown): WorkspaceEnvironmentFact {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('the Host Workspace environment is not an object')
  }
  const record = raw as { readonly environmentId?: unknown; readonly resources?: unknown }
  if (typeof record.environmentId !== 'string' || record.environmentId.length === 0) {
    throw new Error('the Host Workspace environment carries no environment id')
  }
  if (!Array.isArray(record.resources) || record.resources.length === 0) {
    throw new Error('the Host Workspace environment carries no resource list')
  }
  const resources: WorkspaceEnvironmentResource[] = record.resources.map((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error(`the Host Workspace environment resource ${index} is not an object`)
    }
    const resource = item as { readonly kind?: unknown; readonly path?: unknown }
    if (resource.kind !== 'dir' || typeof resource.path !== 'string' || resource.path.length === 0) {
      throw new Error(`the Host Workspace environment resource ${index} is not a directory path`)
    }
    return { kind: 'dir', path: resource.path }
  })
  return { environmentId: record.environmentId, resources }
}

/** Map one forwarded official frame.
 *
 *  `baseline`/`replace` carry the COMPLETE registry-global archive/pin sets
 *  beside the Workspace items, so an incomplete frame is rejected rather than
 *  silently read as "nothing archived". `archived`/`pinned` are independent
 *  complete-set increments. The official `order` increment is Workspace
 *  display order only and never rewrites either Session set. */
function workspaceFrameOf(frame: RemoteWorkspaceFollowFrameLike): WorkspaceFactsFrame | undefined {
  switch (frame.type) {
    case 'baseline':
    case 'replace': {
      if (!Array.isArray(frame.value?.items)) {
        throw new Error('the Host Workspace frame carries no complete item list')
      }
      let environments: readonly WorkspaceEnvironmentFact[] | undefined
      if (frame.value.environments !== undefined) {
        if (!Array.isArray(frame.value.environments)) {
          throw new Error('the Host Workspace frame carries no complete environment list')
        }
        environments = frame.value.environments.map(workspaceEnvironmentFactOf)
      }
      return {
        type: frame.type,
        items: frame.value.items.map(workspaceFactOf),
        ...(environments === undefined ? {} : { environments }),
        archivedSessionIds: completeIdList(
          frame.value.archivedSessionIds,
          'the Host Workspace baseline archive set',
        ),
        pinnedSessionIds: completeIdList(
          frame.value.pinnedSessionIds,
          'the Host Workspace baseline pin set',
        ),
      }
    }
    case 'upsert':
      if (frame.workspace === undefined) {
        throw new Error('the Host Workspace upsert carries no workspace')
      }
      return { type: 'upsert', workspace: workspaceFactOf(frame.workspace) }
    case 'remove':
      if (typeof frame.workspaceId !== 'string') {
        throw new Error('the Host Workspace remove carries no workspace id')
      }
      return { type: 'remove', workspaceId: frame.workspaceId }
    case 'order':
      if (!Array.isArray(frame.workspaceIds)) {
        throw new Error('the Host Workspace order carries no id list')
      }
      return { type: 'order', workspaceIds: frame.workspaceIds.map(String) }
    case 'archived':
      return {
        type: 'archived',
        archivedSessionIds: completeIdList(frame.archivedSessionIds, 'the Host Workspace archive increment'),
      }
    case 'pinned':
      return {
        type: 'pinned',
        pinnedSessionIds: completeIdList(frame.pinnedSessionIds, 'the Host Workspace pin increment'),
      }
    case 'environment':
      return { type: 'environment', environment: workspaceEnvironmentFactOf(frame.environment) }
    case 'environmentRemoved':
      if (typeof frame.environmentId !== 'string' || frame.environmentId.length === 0) {
        throw new Error('the Host Workspace environment removal carries no environment id')
      }
      return { type: 'environmentRemoved', environmentId: frame.environmentId }
    default:
      throw new Error(`the Host Workspace stream forwarded an unknown frame '${frame.type}'`)
  }
}

/** The semantic identity of one official Session's relevant pending sources:
 *  the SCHEDULING witness only. It answers "did the relevant hint sources
 *  change since this row was read?" and never proves answerability. Unrelated
 *  projection churn (settled history, tokens, todos, title, retention) is
 *  deliberately absent so it cannot requeue Activity. */
/** The continued-only witness of the two public faces: ordinary open records
 *  and unrelated inbox messages cannot invalidate an exact late-answer cut. */
function userQuestionsSignature(value: unknown): string {
  if (value === undefined) return 'absent'
  if (!isRecord(value)) return 'malformed'
  if (!Array.isArray(value.active)) return 'malformed'
  const entries: string[] = []
  for (const entry of value.active) {
    if (!isRecord(entry)) return 'malformed'
    if (typeof entry.callId !== 'string' || typeof entry.state !== 'string') return 'malformed'
    if (entry.state !== 'continued') continue
    const planReview = isPlanReview(entry.questions)
    entries.push(`${entry.callId}:${planReview === undefined ? 'malformed' : String(planReview)}`)
  }
  return `continued(${entries.join(',')})`
}

function inboxSignature(value: unknown): string {
  if (value === undefined) return 'absent'
  if (!isRecord(value)) return 'malformed'
  const callIds: string[] = []
  for (const lane of INBOX_LANES) {
    const messages = value[lane]
    if (!Array.isArray(messages)) return 'malformed'
    for (const message of messages) {
      if (!isRecord(message)) return 'malformed'
      const source = message.source
      if (!isRecord(source)) continue
      if (source.kind !== 'user-question-reply') continue
      if (typeof source.callId !== 'string') return 'malformed'
      callIds.push(source.callId)
    }
  }
  return `queued(${callIds.sort().join(',')})`
}

type RunningSource = 'list' | 'status' | 'state'

interface ActivityRow {
  readonly sessionId: string
  epoch: number
  running: boolean | undefined
  runningSource: RunningSource | undefined
  runningChildren: number | undefined
  listRunning: boolean
  attention: SessionActivityFact['attention']
  attentionSourceState: FactState
  continuedQuestionCallIds: readonly string[] | undefined
  binding: RemoteSessionBinding | undefined
  bindingEpoch: symbol
  questionsFace: RemoteSessionProjectionFace | undefined
  inboxFace: RemoteSessionProjectionFace | undefined
  offQuestions: (() => void) | undefined
  offInbox: (() => void) | undefined
  witness: string | undefined
  projectionPending: boolean
  stateEpoch: number
  statePending: boolean
  stateAttemptGeneration: RemoteConnectionGeneration | undefined
}

interface ActivityWork {
  readonly kind: 'projection' | 'state'
  readonly sessionId: string
  readonly row: ActivityRow
  readonly epoch: number
  readonly generation: RemoteConnectionGeneration
  readonly binding: RemoteSessionBinding | undefined
  readonly witness: string | undefined
  readonly controller: AbortController
  readonly token: symbol
}

/** The ONE per-open event-driven Remote Activity observation.
 *
 * Cold rows own metadata only. A continued candidate exists only while an
 * already-retained official binding is borrowed; its public faces invalidate a
 * cached cut, and the existing passive exact projection RPC proves the current
 * sequenced cut. Running recovery is independent and bounded to current, bound
 * or latest-known-running rows after a generation replacement.
 */
class RemoteActivityObservation implements ActivityObservation {
  private readonly sessions: RemoteSessionsReadSource
  private readonly session: RemoteSessionFactsRemotes['session']
  private readonly generation: RemoteConnectionGenerationSource
  private readonly initialGeneration: RemoteConnectionGeneration | undefined
  private readonly statusView: SessionBrowserStatusView | undefined
  private readonly listeners = new Set<() => void>()
  private readonly offs: Array<() => void> = []
  private readonly rows = new Map<string, ActivityRow>()
  private rosterOrder: readonly string[] = []
  private currentSessionId: string | undefined
  private capturedGeneration: RemoteConnectionGeneration | undefined
  private rosterRevision = 0
  private revision = 0
  private error: string | undefined
  private disposed = false
  private active = 0
  private queue: Array<{ readonly kind: 'projection' | 'state'; readonly sessionId: string }> = []
  private readonly projectionInflight = new Map<string, ActivityWork>()
  private readonly stateInflight = new Map<string, ActivityWork>()

  constructor(source: RemoteSessionWorkspaceFactsSource, signal: AbortSignal) {
    signal.throwIfAborted()
    this.sessions = source.sessions
    this.session = source.remote.session
    this.generation = source.connection.generation
    this.initialGeneration = source.initialGeneration
    this.statusView = source.statusView
    this.capturedGeneration = this.generation.getSnapshot()
    // Subscribe before reading the current snapshots so a list/generation/status
    // change cannot fall into a subscribe-after-read gap.
    this.offs.push(this.sessions.list.subscribe(() => { this.onListChanged() }))
    this.offs.push(this.generation.subscribe(() => { this.onGenerationChanged() }))
    this.offs.push(source.events.onSessionStatus((sessionId, running) => { this.onStatus(sessionId, running) }))
    if (source.statusView !== undefined) {
      this.offs.push(source.statusView.subscribe(() => { this.onRootStatusChanged() }))
    }
    const onAbort = (): void => { this.dispose() }
    signal.addEventListener('abort', onAbort, { once: true })
    this.offs.push(() => { signal.removeEventListener('abort', onAbort) })
    this.onListChanged()
  }

  setRoster(rows: readonly SessionSummary[], rosterRevision: number, currentSessionId: string | undefined): void {
    if (this.disposed) return
    this.synchronizeGeneration()
    const accepted = rows.filter(row => (row.origin !== 'subagent' && row.origin !== 'side'))
    const ids = new Set(accepted.map(row => row.id))
    for (const [id, row] of [...this.rows]) {
      if (!ids.has(id)) this.retireRow(row)
    }
    this.rosterOrder = accepted.map(row => row.id)
    this.rosterRevision = rosterRevision
    this.currentSessionId = currentSessionId
    const listed = this.sessions.list.getSnapshot()
    for (const summary of accepted) {
      let row = this.rows.get(summary.id)
      if (row === undefined) {
        row = this.newRow(summary.id, listed)
        this.rows.set(summary.id, row)
      } else {
        const listRunning = this.listRunningOf(listed, summary.id)
        const runningChanged = row.listRunning !== listRunning
        row.listRunning = listRunning
        if (runningChanged) this.onListRunningChanged(row, listRunning)
      }
    }
    this.reconcileBindings()
    this.reconcileStateRecovery()
    this.revision += 1
    this.emit()
    this.pump()
  }

  refresh(): void {
    if (this.disposed) return
    this.synchronizeGeneration()
    if (this.capturedGeneration === undefined) return
    for (const row of this.rows.values()) {
      if (row.binding !== undefined) {
        this.removeQueued('projection', row.sessionId)
        row.projectionPending = true
        if (!this.projectionInflight.has(row.sessionId)) this.queue.push({ kind: 'projection', sessionId: row.sessionId })
      }
      if (this.stateCandidate(row) && row.runningSource === undefined) {
        row.stateAttemptGeneration = undefined
        this.removeQueued('state', row.sessionId)
        row.statePending = true
        if (!this.stateInflight.has(row.sessionId)) this.queue.push({ kind: 'state', sessionId: row.sessionId })
      }
    }
    this.pump()
  }

  getSnapshot(): ActivityObservationSnapshot {
    this.synchronizeGeneration()
    return {
      rosterRevision: this.rosterRevision,
      revision: this.revision,
      facts: this.rosterOrder.map(id => this.factOf(this.rows.get(id)!)),
      ...(this.error === undefined ? {} : { error: this.error }),
    }
  }

  subscribe(listener: () => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    let active = true
    return (): void => {
      if (!active) return
      active = false
      this.listeners.delete(listener)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const row of this.rows.values()) this.abortRow(row)
    for (const off of this.offs.splice(0)) off()
    this.rows.clear()
    this.queue = []
    this.projectionInflight.clear()
    this.stateInflight.clear()
    this.listeners.clear()
  }

  private newRow(sessionId: string, listed: ReturnType<RemoteSessionsReadSource['list']['getSnapshot']>): ActivityRow {
    const listRunning = this.listRunningOf(listed, sessionId)
    const initialBaseline = this.capturedGeneration !== undefined
      && Object.is(this.capturedGeneration, this.initialGeneration)
      && listed.phase === 'ready'
    return {
      sessionId,
      epoch: 0,
      running: initialBaseline ? listRunning : undefined,
      runningSource: initialBaseline ? 'list' : undefined,
      runningChildren: this.runningChildrenOf(sessionId),
      listRunning,
      attention: 'unknown',
      attentionSourceState: 'unknown',
      continuedQuestionCallIds: undefined,
      binding: undefined,
      bindingEpoch: Symbol('activity-binding'),
      questionsFace: undefined,
      inboxFace: undefined,
      offQuestions: undefined,
      offInbox: undefined,
      witness: undefined,
      projectionPending: false,
      stateEpoch: 0,
      statePending: false,
      stateAttemptGeneration: undefined,
    }
  }

  private runningChildrenOf(sessionId: string): number | undefined {
    const statusView = this.statusView
    if (statusView === undefined) return undefined
    const listed = this.sessions.list.getSnapshot()
    const projection = listed.projectionsBySession[sessionId]
    // The official Client list snapshot stores real catalog values with
    // state='idle'; 'ready' is only the explicit refresh load phase. Both carry
    // authoritative projection values, so neither may hide a durable relation.
    if (projection?.state !== 'idle' && projection?.state !== 'ready') return undefined
    const values = projection.values as { readonly subagentCatalog?: unknown }
    if (!Object.prototype.hasOwnProperty.call(values, 'subagentCatalog')) return undefined
    const childIds = provenDirectChildIds(values.subagentCatalog)
    if (childIds === undefined) return undefined
    const authorized: string[] = []
    let conflict = false
    for (const childId of childIds) {
      const child = listed.byId[childId]
      if (child?.parentId !== undefined && child.parentId !== sessionId) {
        conflict = true
        continue
      }
      authorized.push(childId)
    }
    const count = provenRunningChildCount(authorized, id => statusView.runningOf(id))
    return count === 0 && conflict ? undefined : count
  }

  private onRootStatusChanged(): void {
    if (this.disposed) return
    let changed = false
    for (const id of this.rosterOrder) {
      const row = this.rows.get(id)
      if (row === undefined) continue
      const count = this.runningChildrenOf(id)
      if (count === row.runningChildren) continue
      row.runningChildren = count
      changed = true
    }
    if (changed) {
      this.revision += 1
      this.emit()
    }
  }

  private factOf(row: ActivityRow): SessionActivityFact {
    return {
      sessionId: row.sessionId,
      running: row.running,
      runningChildren: this.runningChildrenOf(row.sessionId),
      pendingKinds: undefined,
      continuedQuestionCallIds: row.continuedQuestionCallIds,
      attention: row.attention,
      attentionSourceState: row.attentionSourceState,
    }
  }

  private listRunningOf(listed: ReturnType<RemoteSessionsReadSource['list']['getSnapshot']>, id: string): boolean {
    return listed.byId[id]?.running === true
  }

  private hasOfficialId(listed: ReturnType<RemoteSessionsReadSource['list']['getSnapshot']>, id: string): boolean {
    return listed.ids.includes(id) && (listed.byId[id]?.origin !== 'subagent' && listed.byId[id]?.origin !== 'side')
  }

  private synchronizeGeneration(): void {
    if (this.disposed) return
    if (!Object.is(this.generation.getSnapshot(), this.capturedGeneration)) this.onGenerationChanged()
  }

  private onListChanged(): void {
    if (this.disposed) return
    this.synchronizeGeneration()
    const listed = this.sessions.list.getSnapshot()
    let changed = false
    for (const [id, row] of [...this.rows]) {
      if (!this.hasOfficialId(listed, id)) {
        changed = this.revokeRow(row) || changed
        continue
      }
      const listRunning = this.listRunningOf(listed, id)
      const runningChanged = row.listRunning !== listRunning
      row.listRunning = listRunning
      if (runningChanged) changed = this.onListRunningChanged(row, listRunning) || changed
      if (this.capturedGeneration !== undefined
        && Object.is(this.capturedGeneration, this.initialGeneration)
        && listed.phase === 'ready') {
        this.cancelState(row)
        if (row.running !== listRunning || row.runningSource !== 'list') {
          row.running = listRunning
          row.runningSource = 'list'
          changed = true
        }
      }
      // A catalog projection can arrive or disappear without changing list
      // membership or running. Recompute the derived child count here so the
      // affected parent publishes in the SAME per-open revision.
      const childCount = this.runningChildrenOf(id)
      if (childCount !== row.runningChildren) {
        row.runningChildren = childCount
        changed = true
      }
    }
    changed = this.reconcileBindings() || changed
    this.reconcileStateRecovery()
    if (changed) {
      this.revision += 1
      this.emit()
    }
    this.pump()
  }

  private onListRunningChanged(row: ActivityRow, running: boolean): boolean {
    if (this.capturedGeneration !== undefined
      && Object.is(this.capturedGeneration, this.initialGeneration)) return false
    if (!running) {
      const changed = row.running !== undefined || row.runningSource !== undefined
      this.cancelState(row)
      row.running = undefined
      row.runningSource = undefined
      return changed
    }
    if (row.runningSource !== undefined) return false
    // A falling list transition retired the previous attempt. A later rising
    // transition is new work even while that cancelled promise is unsettled.
    this.cancelState(row)
    row.stateAttemptGeneration = undefined
    this.requestState(row)
    return false
  }

  private onGenerationChanged(): void {
    if (this.disposed) return
    const next = this.generation.getSnapshot()
    if (Object.is(next, this.capturedGeneration)) return
    this.capturedGeneration = next
    let changed = false
    for (const row of this.rows.values()) {
      changed = this.hasVisibleProof(row) || changed
      this.abortRow(row)
      row.epoch += 1
      row.stateEpoch += 1
      row.running = undefined
      row.runningSource = undefined
      row.attention = 'unknown'
      row.attentionSourceState = 'unknown'
      row.continuedQuestionCallIds = undefined
      row.binding = undefined
      row.questionsFace = undefined
      row.inboxFace = undefined
      row.witness = undefined
      row.projectionPending = false
      row.statePending = false
      row.stateAttemptGeneration = undefined
    }
    changed = this.reconcileBindings() || changed
    this.reconcileStateRecovery()
    if (changed) {
      this.revision += 1
      this.emit()
    }
    this.pump()
  }

  private onStatus(sessionId: string, running: boolean): void {
    if (this.disposed) return
    this.synchronizeGeneration()
    if (this.capturedGeneration === undefined) return
    const row = this.rows.get(sessionId)
    if (row === undefined || !this.hasOfficialId(this.sessions.list.getSnapshot(), sessionId)) return
    this.cancelState(row)
    if (row.running === running && row.runningSource === 'status') return
    row.running = running
    row.runningSource = 'status'
    this.revision += 1
    this.emit()
  }

  private reconcileBindings(): boolean {
    if (this.capturedGeneration === undefined) return false
    const listed = this.sessions.list.getSnapshot()
    let changed = false
    for (const id of this.rosterOrder) {
      const row = this.rows.get(id)
      if (row === undefined || !this.hasOfficialId(listed, id)) continue
      const binding = this.sessions.binding(id)
      if (row.binding === binding) continue
      changed = this.hasVisibleProof(row) || changed
      this.detachBinding(row)
      row.epoch += 1
      row.attention = 'unknown'
      row.attentionSourceState = 'unknown'
      row.continuedQuestionCallIds = undefined
      row.binding = binding
      if (binding === undefined) continue
      row.bindingEpoch = Symbol('activity-binding')
      const epoch = row.bindingEpoch
      row.questionsFace = binding.session.projections.faceOf('userQuestions')
      row.inboxFace = binding.session.projections.faceOf('inbox')
      row.offQuestions = row.questionsFace.subscribe(() => { this.onFaceChanged(row, epoch) })
      row.offInbox = row.inboxFace.subscribe(() => { this.onFaceChanged(row, epoch) })
      row.witness = this.witnessOf(row)
      row.projectionPending = true
      this.queue.push({ kind: 'projection', sessionId: row.sessionId })
    }
    return changed
  }

  private hasVisibleProof(row: ActivityRow): boolean {
    return row.running !== undefined
      || row.attention !== 'unknown'
      || row.attentionSourceState !== 'unknown'
      || row.continuedQuestionCallIds !== undefined
  }

  private onFaceChanged(row: ActivityRow, bindingEpoch: symbol): void {
    if (this.disposed) return
    this.synchronizeGeneration()
    if (this.rows.get(row.sessionId) !== row || row.bindingEpoch !== bindingEpoch) return
    const witness = this.witnessOf(row)
    if (witness === row.witness) return
    row.witness = witness
    const changed = this.hasVisibleProof(row)
    this.invalidateProjection(row)
    if (changed) {
      this.revision += 1
      this.emit()
    }
    this.pump()
  }

  private witnessOf(row: ActivityRow): string {
    return `${userQuestionsSignature(row.questionsFace?.getSnapshot())}|${inboxSignature(row.inboxFace?.getSnapshot())}`
  }

  private invalidateProjection(row: ActivityRow): void {
    row.epoch += 1
    row.attention = 'unknown'
    row.attentionSourceState = 'unknown'
    row.continuedQuestionCallIds = undefined
    this.projectionInflight.get(row.sessionId)?.controller.abort()
    this.removeQueued('projection', row.sessionId)
    row.projectionPending = row.binding !== undefined && this.capturedGeneration !== undefined
    if (row.projectionPending && !this.projectionInflight.has(row.sessionId)) {
      this.queue.push({ kind: 'projection', sessionId: row.sessionId })
    }
  }

  private detachBinding(row: ActivityRow): void {
    row.offQuestions?.()
    row.offInbox?.()
    row.offQuestions = undefined
    row.offInbox = undefined
    row.questionsFace = undefined
    row.inboxFace = undefined
    row.witness = undefined
    row.binding = undefined
    row.bindingEpoch = Symbol('activity-binding')
    this.invalidateProjection(row)
    row.projectionPending = false
  }

  private revokeRow(row: ActivityRow): boolean {
    const changed = this.hasVisibleProof(row)
    this.abortRow(row)
    row.epoch += 1
    row.running = undefined
    row.runningSource = undefined
    row.listRunning = false
    row.attention = 'unknown'
    row.attentionSourceState = 'unknown'
    row.continuedQuestionCallIds = undefined
    return changed
  }

  private retireRow(row: ActivityRow): void {
    this.revokeRow(row)
    this.rows.delete(row.sessionId)
  }

  private abortRow(row: ActivityRow): void {
    this.detachBinding(row)
    this.cancelState(row)
    row.projectionPending = false
    row.statePending = false
  }

  private cancelState(row: ActivityRow): void {
    row.stateEpoch += 1
    this.stateInflight.get(row.sessionId)?.controller.abort()
    this.removeQueued('state', row.sessionId)
    row.statePending = false
  }

  private stateCandidate(row: ActivityRow): boolean {
    return row.sessionId === this.currentSessionId || row.binding !== undefined || row.listRunning
  }

  private reconcileStateRecovery(): void {
    for (const row of this.rows.values()) this.requestState(row)
  }

  private requestState(row: ActivityRow): void {
    const generation = this.capturedGeneration
    if (generation === undefined || row.runningSource !== undefined || !this.stateCandidate(row)) return
    if (Object.is(row.stateAttemptGeneration, generation)) return
    this.removeQueued('state', row.sessionId)
    row.statePending = true
    this.queue.push({ kind: 'state', sessionId: row.sessionId })
  }

  private removeQueued(kind: 'projection' | 'state', sessionId: string): void {
    this.queue = this.queue.filter(work => work.kind !== kind || work.sessionId !== sessionId)
  }

  private pump(): void {
    if (this.disposed) return
    while (this.active < ACTIVITY_READ_CAPACITY && this.queue.length > 0) {
      const next = this.queue.shift()!
      const row = this.rows.get(next.sessionId)
      if (row === undefined || !this.hasOfficialId(this.sessions.list.getSnapshot(), row.sessionId)) continue
      if (next.kind === 'projection') {
        if (!row.projectionPending || row.binding === undefined || this.capturedGeneration === undefined) continue
        row.projectionPending = false
        this.startWork('projection', row)
      } else {
        if (!row.statePending || row.runningSource !== undefined || !this.stateCandidate(row) || this.capturedGeneration === undefined) continue
        row.statePending = false
        this.startWork('state', row)
      }
    }
  }

  private startWork(kind: 'projection' | 'state', row: ActivityRow): void {
    const generation = this.capturedGeneration
    if (generation === undefined) return
    const work: ActivityWork = {
      kind,
      sessionId: row.sessionId,
      row,
      epoch: kind === 'projection' ? row.epoch : row.stateEpoch,
      generation,
      binding: kind === 'projection' ? row.binding : undefined,
      witness: kind === 'projection' ? row.witness : undefined,
      controller: new AbortController(),
      token: Symbol(`activity-${kind}`),
    }
    const inflight = kind === 'projection' ? this.projectionInflight : this.stateInflight
    if (inflight.has(row.sessionId)) {
      if (kind === 'projection') row.projectionPending = true
      else row.statePending = true
      return
    }
    inflight.set(row.sessionId, work)
    if (kind === 'state') row.stateAttemptGeneration = generation
    this.active += 1
    this.track((async () => {
      try {
        if (kind === 'projection') await this.readProjection(work)
        else await this.readState(work)
      } finally {
        this.finishWork(work)
      }
    })())
  }

  private finishWork(work: ActivityWork): void {
    this.active -= 1
    const inflight = work.kind === 'projection' ? this.projectionInflight : this.stateInflight
    if (inflight.get(work.sessionId)?.token === work.token) inflight.delete(work.sessionId)
    if (this.disposed) return
    const row = this.rows.get(work.sessionId)
    if (row !== undefined) {
      // The settled operation owns only its old physical slot/result. A removed
      // and re-added id may have a NEW row with pending legal work; hand that
      // intent to the existing admission pump without transferring old proof.
      if (work.kind === 'projection' && row.projectionPending) {
        this.removeQueued('projection', row.sessionId)
        this.queue.push({ kind: 'projection', sessionId: row.sessionId })
      }
      if (work.kind === 'state' && row.statePending) {
        this.removeQueued('state', row.sessionId)
        this.queue.push({ kind: 'state', sessionId: row.sessionId })
      }
    }
    this.pump()
  }

  private committable(work: ActivityWork): boolean {
    const current = this.generation.getSnapshot()
    return !this.disposed
      && current !== undefined
      && Object.is(current, work.generation)
      && Object.is(current, this.capturedGeneration)
      && this.rows.get(work.sessionId) === work.row
      && work.row.epoch === work.epoch
      && this.hasOfficialId(this.sessions.list.getSnapshot(), work.sessionId)
      && (work.kind === 'state'
        || (work.row.binding === work.binding && work.row.witness === work.witness))
  }

  private async readProjection(work: ActivityWork): Promise<void> {
    let projection: QuestionProjectionRead
    try {
      const result = await this.session.projections({ sessionId: work.sessionId }, work.controller.signal)
      if (!this.committable(work)) return
      projection = result.ok ? readQuestionProjection(result.value) : { kind: classifyReadFailure(result.error) }
    } catch (error) {
      if (!this.committable(work)) return
      projection = { kind: isRemoteCancellation(error) ? 'unknown' : classifyReadFailure(error) }
    }
    if (!this.committable(work)) return
    const queued = projection.kind === 'known' ? projection.queuedReplyCallIds : undefined
    const candidates = projection.kind === 'known' && queued !== undefined
      ? projection.active.filter(entry => entry.state === 'continued' && !queued.has(entry.callId))
      : []
    const continuedQuestionCallIds = projection.kind === 'known' && queued !== undefined
      ? candidates.map(entry => entry.callId)
      : undefined
    const attention = candidates.length > 0
      ? candidates.every(entry => entry.planReview) ? 'plan-review' : 'question'
      : 'unknown'
    const attentionSourceState: FactState = projection.kind === 'known'
      ? queued === undefined ? 'unknown' : 'known'
      : projection.kind
    if (work.row.attention === attention
      && work.row.attentionSourceState === attentionSourceState
      && sameCallIds(work.row.continuedQuestionCallIds, continuedQuestionCallIds)) return
    work.row.attention = attention
    work.row.attentionSourceState = attentionSourceState
    work.row.continuedQuestionCallIds = continuedQuestionCallIds
    this.revision += 1
    this.emit()
  }

  private async readState(work: ActivityWork): Promise<void> {
    let running: boolean | undefined
    try {
      const result = await this.session.state({ sessionId: work.sessionId }, work.controller.signal)
      if (!this.committableState(work)) return
      const pending = result.ok ? readPending(result.value) : { kind: classifyReadFailure(result.error) } as const
      running = pending.kind === 'known' ? pending.running : undefined
    } catch {
      if (!this.committableState(work)) return
      running = undefined
    }
    if (!this.committableState(work)) return
    if (work.row.running === running && work.row.runningSource === (running === undefined ? undefined : 'state')) return
    work.row.running = running
    work.row.runningSource = running === undefined ? undefined : 'state'
    this.revision += 1
    this.emit()
  }

  private committableState(work: ActivityWork): boolean {
    const current = this.generation.getSnapshot()
    return !this.disposed
      && current !== undefined
      && Object.is(current, work.generation)
      && Object.is(current, this.capturedGeneration)
      && this.rows.get(work.sessionId) === work.row
      && work.row.stateEpoch === work.epoch
      && this.hasOfficialId(this.sessions.list.getSnapshot(), work.sessionId)
  }

  private emit(): void {
    if (this.disposed) return
    for (const listener of [...this.listeners]) listener()
  }

  /** Every operation has a rejection observer. Expected read failures are
   *  classified per row; an unexpected adapter failure is visible, never lost. */
  private track(pending: Promise<void>): void {
    pending.then(undefined, (error: unknown) => {
      if (this.disposed) return
      this.error = `Session activity is unavailable: ${error instanceof Error ? error.message : String(error)}`
      this.revision += 1
      this.emit()
    })
  }
}

function sameCallIds(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  return left.length === right.length && left.every((id, index) => id === right[index])
}

class RemoteWorkspaceFactsHandle implements WorkspaceFactsHandle {
  private readonly workspace: RemoteWorkspaceNamespaceLike
  private readonly mode: WorkspaceFollowMode
  private readonly officialStream: RemoteWorkspaceStreamSource | undefined
  private readonly generation: RemoteConnectionGenerationSource
  /** The adopted Connection generation; undefined while the Connection is
   *  lost (the membership proof is revoked with it). */
  private capturedGeneration: RemoteConnectionGeneration | undefined
  /** The official Connection generation of the LAST PHYSICAL attempt (the real
   *  official supervisor open). Kept on terminal completion even after an
   *  invalidation/disposal, so a failure before baseline still belongs to its
   *  attempt generation. */
  private attemptedPhysicalGeneration: RemoteConnectionGeneration | undefined
  /** The `single-generation` raw official follow (opened exactly once). */
  private raw: (AsyncIterable<RemoteWorkspaceFollowFrameLike> & { dispose(): void }) | undefined
  private logical: RemoteLogicalStreamLike<RemoteWorkspaceFollowFrameLike> | undefined
  private readonly generationOff: (() => void) | undefined
  private readonly invalidations: WorkspaceInvalidatedReason[] = []
  private wake: (() => void) | undefined
  /** When set, the resumed stream must prove a fresh baseline before this
   *  instant or the follow fails truthfully. */
  private resumeDeadline: number | undefined
  private disposed = false

  constructor(
    source: RemoteSessionWorkspaceFactsSource,
    signal: AbortSignal | undefined,
    mode: WorkspaceFollowMode,
  ) {
    signal?.throwIfAborted()
    const captured = source.connection.generation.getSnapshot()
    if (captured === undefined) {
      throw new SupersededReadError('the Host Workspace stream requires a current Connection generation')
    }
    this.workspace = source.remote.workspace
    this.mode = mode
    this.capturedGeneration = captured
    this.generation = source.connection.generation
    this.officialStream = mode === 'recovering' ? source.workspaceStream : undefined
    if (mode === 'single-generation') {
      this.raw = this.workspace.follow(signal)
    } else {
      // The generation subscription only records "the old membership is no
      // longer proven"; it never restarts the stream on its own.
      this.generationOff = this.generation.subscribe(() => {
        this.noteGenerationChange()
      })
    }
  }

  /** The captured Connection generation is the observation's identity; a
   *  replacement makes this baseline unusable for a paired roster read. */
  isCurrent(): boolean {
    if (this.disposed) return false
    return Object.is(this.generation.getSnapshot(), this.capturedGeneration)
  }

  /** The official Connection generation of the last real physical attempt. */
  attemptedGeneration(): RemoteConnectionGeneration | undefined {
    return this.attemptedPhysicalGeneration
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.wake?.()
    this.wake = undefined
    this.invalidations.length = 0
    this.generationOff?.()
    const logical = this.logical
    this.logical = undefined
    if (logical !== undefined) {
      // The SDK's async quiescence is INITIATED here and observed: the port's
      // dispose is synchronous, but the returned promise must not float.
      logical.dispose().then(undefined, () => {})
    }
    this.raw?.dispose()
    this.raw = undefined
  }

  private requireCurrent(): void {
    const current = this.generation.getSnapshot()
    if (current === undefined || !Object.is(current, this.capturedGeneration)) {
      throw new SupersededReadError('the Host Workspace generation was replaced while following')
    }
  }

  /** Record one reason the current membership stopped being proven. */
  private noteInvalidation(reason: WorkspaceInvalidatedReason): void {
    if (this.disposed) return
    if (this.invalidations.length > 0 && this.invalidations[this.invalidations.length - 1] === reason) return
    this.invalidations.push(reason)
    // The attempt identity is NOT cleared here: a physical attempt that fails
    // before its baseline still belongs to the Connection it was opened on.
    this.resumeDeadline ??= Date.now() + WORKSPACE_RESUME_TIMEOUT_MS
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }

  private noteGenerationChange(): void {
    if (this.disposed) return
    const current = this.generation.getSnapshot()
    if (current === undefined) {
      // The Connection is gone: the membership proof is gone with it. Recovery
      // depends on the loss itself, never on when a carrier error is observed.
      this.capturedGeneration = undefined
      this.noteInvalidation('reconnecting')
      return
    }
    if (Object.is(current, this.capturedGeneration)) return
    this.capturedGeneration = current
    this.noteInvalidation('replaced')
    // A replaced Connection can leave the previous physical attempt waiting on
    // a dead carrier: no item arrives to trigger the item-loop restart. The
    // recovering follow therefore retires it EAGERLY through the official
    // supervisor; the next attempt must prove a fresh baseline.
    this.logical?.restart()
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<WorkspaceFactsFrame> {
    try {
      if (this.mode === 'single-generation') yield* this.singleGeneration()
      else yield* this.recovering()
    } finally {
      this.dispose()
    }
  }

  /** The historical one-shot contract (never widened by the recovering mode). */
  private async *singleGeneration(): AsyncGenerator<WorkspaceFactsFrame> {
    const raw = this.raw
    if (raw === undefined) throw new Error('the Host Workspace stream is unavailable')
    let baselined = false
    try {
      for await (const frame of raw) {
        this.requireCurrent()
        const mapped = workspaceFrameOf(frame)
        if (mapped === undefined) {
          if (!baselined) {
            throw new Error('the Host Workspace stream did not begin with a baseline')
          }
          continue
        }
        if (!baselined) {
          if (mapped.type !== 'baseline') {
            throw new Error('the Host Workspace stream did not begin with a baseline')
          }
          baselined = true
        }
        yield this.stampProvenance(mapped)
      }
    } finally {
      raw.dispose()
      this.raw = undefined
    }
    this.requireCurrent()
    if (!baselined) throw new Error('the Host Workspace stream ended before its baseline')
  }

  /** The official reconnecting-stream contract. */
  private async *recovering(): AsyncGenerator<WorkspaceFactsFrame> {
    const official = this.officialStream
    if (official === undefined) throw new Error('the Host Workspace stream source is unavailable')
    for (;;) {
      // A terminal stream failure ends the handle truthfully: the current
      // membership is NOT silently kept and no same-generation retry starts.
      // One replacement Connection generation may open ONE new logical handle
      // (the caller owns that rebind).
      yield* this.generationStream(official)
      if (this.disposed) return
      yield* this.drainInvalidations()
      throw new Error('the Host Workspace stream ended without a terminal result')
    }
  }

  /** Admission of one physical item against the current live Connection:
   *  `admit` when the item's own attempt is the live Connection, `restart` when
   *  a stale attempt must be retired (only while a live Connection exists), and
   *  `skip` when no attempt identity exists or the Connection is lost. */
  private attemptAdmission(current: RemoteConnectionGeneration | undefined): 'admit' | 'restart' | 'skip' {
    if (current === undefined || this.attemptedPhysicalGeneration === undefined) return 'skip'
    return Object.is(current, this.attemptedPhysicalGeneration) ? 'admit' : 'restart'
  }

  /**
   * Bind one yielded frame to the physical Connection generation that produced
   * it. Captured HERE, in the same synchronous stack as the yield: the
   * consumer's async boundary can never relabel an old frame with a newer live
   * generation. An unstarted attempt yields the frame unstamped.
   */
  private stampProvenance(frame: WorkspaceFactsFrame): WorkspaceFactsFrame {
    const generation = this.attemptedPhysicalGeneration
    return generation === undefined ? frame : { ...frame, transportGeneration: generation }
  }

  /** Drain the invalidations recorded by the callbacks. */
  private *drainInvalidations(): Generator<WorkspaceFactsFrame> {
    while (this.invalidations.length > 0) {
      const reason = this.invalidations.shift()!
      yield { type: 'invalidated', reason }
    }
  }

  /** Consume ONE logical `$stream` lifecycle, yielding official frames and the
   *  carrier invalidations recorded while waiting for the next item. */
  private async *generationStream(official: RemoteWorkspaceStreamSource): AsyncGenerator<WorkspaceFactsFrame> {
    const logical = official.stream({
      name: 'Session Workspace membership',
      open: signal => {
        // The attempt identity is the official Connection that owns THIS
        // physical open, captured immediately before the method-bound follow.
        this.attemptedPhysicalGeneration = this.generation.getSnapshot()
        return this.workspace.follow(signal)
      },
      // Upstream's exact classification: an accepted baseline that then ends is
      // a carrier loss (the Gateway retries); an end BEFORE the opening
      // baseline is a real protocol/availability failure.
      ended: accepted => accepted
        ? new official.carrierError('Session Workspace membership stream ended without a terminal result')
        : new Error('Session Workspace membership stream ended before its opening baseline'),
      carrierFailed: () => { this.noteInvalidation('reconnecting') },
    })
    this.logical = logical
    const iterator = logical[Symbol.asyncIterator]()
    let pending: Promise<IteratorResult<RemoteStreamItemLike<RemoteWorkspaceFollowFrameLike>>> | undefined
    let acceptedGeneration: number | undefined
    try {
      for (;;) {
        pending ??= iterator.next()
        // An invalidation recorded by a callback must reach the consumer
        // IMMEDIATELY, not only when the next physical item arrives.
        if (this.invalidations.length > 0) {
          yield* this.drainInvalidations()
          continue
        }
        const deadline = this.resumeDeadline
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined
        const deadlinePromise = deadline === undefined
          ? new Promise<never>(() => {})
          : new Promise<{ readonly kind: 'deadline' }>((resolve) => {
            deadlineTimer = setTimeout(() => resolve({ kind: 'deadline' }), Math.max(0, deadline - Date.now()))
          })
        const raced = await Promise.race([
          pending.then((result): { readonly kind: 'item'; readonly result: IteratorResult<RemoteStreamItemLike<RemoteWorkspaceFollowFrameLike>> } => ({ kind: 'item', result })),
          new Promise<{ readonly kind: 'wake' }>((resolve) => { this.wake = () => resolve({ kind: 'wake' }) }),
          deadlinePromise,
        ])
        clearTimeout(deadlineTimer)
        this.wake = undefined
        if (raced.kind === 'deadline') {
          this.resumeDeadline = undefined
          throw new Error('the Host Workspace stream did not resume on the new Connection generation')
        }
        if (raced.kind === 'wake') continue
        pending = undefined
        if (raced.result.done === true) return
        const item = raced.result.value
        if (this.disposed) return
        const current = this.generation.getSnapshot()
        // A physical generation whose own signal was aborted can never be
        // applied: it belongs to a replaced carrier generation.
        if (item.signal.aborted) continue
        // A pending/queued item can be produced by an attempt opened on a
        // Connection that has since been REPLACED (the supervisor only aborts
        // the attempt later). Its provenance must name the current Connection;
        // otherwise it is never admitted, and the official supervisor is asked
        // to retire that attempt (it remains the sole physical retry owner).
        const admission = this.attemptAdmission(current)
        if (admission === 'skip') continue
        if (admission === 'restart') {
          this.logical?.restart()
          continue
        }
        if (!Object.is(current, this.capturedGeneration)) {
          this.capturedGeneration = current
          this.noteInvalidation('replaced')
          // The new Connection generation must open with its own fresh
          // baseline. The item in hand may BE that baseline (a replacement does
          // not always deliver one stale item first), so it is processed after
          // the invalidation — never dropped. A stale DELTA of the replaced
          // physical generation is already skipped above by its aborted signal.
          acceptedGeneration = undefined
        }
        yield* this.drainInvalidations()
        // The invalidation yield above can let a replacement or a loss land:
        // recheck disposed/aborted/live/attempt with the SAME conditions as the
        // first gate, and only ask the official supervisor to retire a genuinely
        // stale attempt against a still-live Connection.
        if (this.disposed) return
        if (item.signal.aborted) continue
        const admissionAfter = this.attemptAdmission(this.generation.getSnapshot())
        if (admissionAfter === 'skip') continue
        if (admissionAfter === 'restart') {
          this.logical?.restart()
          continue
        }
        const frame = workspaceFrameOf(item.value)
        if (item.generation !== acceptedGeneration) {
          // A new PHYSICAL generation must open with exactly one fresh
          // baseline, validated before it is accepted.
          if (frame === undefined || frame.type !== 'baseline') {
            throw new Error('the Host Workspace stream did not begin with a baseline')
          }
          item.accept()
          acceptedGeneration = item.generation
          this.resumeDeadline = undefined
          yield this.stampProvenance(frame)
          continue
        }
        if (frame === undefined) continue
        if (frame.type === 'baseline') {
          // A second opening baseline inside the SAME physical generation has
          // no protocol meaning: the membership was never invalidated between
          // them, so accepting it would silently rewrite the proven baseline.
          throw new Error('the Host Workspace stream repeated an opening baseline')
        }
        yield this.stampProvenance(frame)
      }
    } finally {
      this.logical = undefined
      await logical.dispose()
    }
  }
}

/** The minimal per-selected-target invalidation witness of one Remote Inspector
 *  source. It is ONLY a change witness: it is never used to construct DTO data. */
interface RemoteInspectorWitness {
  readonly generation: RemoteConnectionGeneration | undefined
  readonly binding: unknown
  readonly authorized: boolean
  readonly running: boolean | undefined
  readonly values: readonly (readonly [string, unknown])[]
}

function sameInspectorValues(
  left: readonly (readonly [string, unknown])[],
  right: readonly (readonly [string, unknown])[],
): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index]![0] !== right[index]![0] || !Object.is(left[index]![1], right[index]![1])) return false
  }
  return true
}

/**
 * One per-selection Remote Inspector source.
 *
 * Construction installs the official list and Connection-generation
 * subscriptions BEFORE reading the current witness; the witness is only a
 * minimal reference/bit set for the SELECTED id (relevant projection value
 * references, the official list-row running bit, the borrowed binding identity
 * and the Connection generation). A real selected-relevant change is
 * `changed`; an identity/authorization replacement is `source-replaced`; every
 * unrelated row or same-value notification is inert. `read` performs ONE
 * passive exact `session.projections` unary at the captured identity and never
 * retains, refreshes or re-enumerates the corpus.
 */
class RemoteInspectorSource implements SessionInspectorSource {
  private readonly source: RemoteSessionWorkspaceFactsSource
  private readonly sessions: RemoteSessionsReadSource
  private readonly sessionId: string
  private readonly onInvalidated: (reason: InspectorInvalidation) => void
  private readonly offs: Array<() => void> = []
  private witness: RemoteInspectorWitness | undefined
  private disposed = false

  constructor(
    source: RemoteSessionWorkspaceFactsSource,
    sessionId: string,
    onInvalidated: (reason: InspectorInvalidation) => void,
  ) {
    this.source = source
    this.sessions = source.sessions
    this.sessionId = sessionId
    this.onInvalidated = onInvalidated
    const onSourcePublication = (): void => { this.invalidateIfChanged() }
    // Subscribe FIRST, then take the actual current identity: an arrival in
    // between is folded into the baseline and never lost.
    this.offs.push(this.sessions.list.subscribe(onSourcePublication))
    this.offs.push(source.connection.generation.subscribe(onSourcePublication))
    this.witness = this.captureWitness()
  }

  private captureWitness(): RemoteInspectorWitness {
    const listed = this.sessions.list.getSnapshot()
    const authorized = listed.phase === 'ready' && listed.ids.includes(this.sessionId)
    const rawValues = listed.projectionsBySession[this.sessionId]?.values as
      | Readonly<Record<string, unknown>>
      | undefined
    return {
      generation: this.source.connection.generation.getSnapshot(),
      binding: this.sessions.binding(this.sessionId),
      authorized,
      running: authorized ? listed.byId[this.sessionId]?.running : undefined,
      values: INSPECTOR_PROJECTION_KEYS.map(key => [key, rawValues?.[key]] as const),
    }
  }

  /** Commit the new witness BEFORE the listener runs; a first publication while
   *  the baseline was not captured yet simply adopts the current identity. */
  private invalidateIfChanged(): void {
    if (this.disposed) return
    const next = this.captureWitness()
    const previous = this.witness
    this.witness = next
    if (previous === undefined) return
    if (!Object.is(previous.generation, next.generation)
      || !Object.is(previous.binding, next.binding)
      || previous.authorized !== next.authorized) {
      this.onInvalidated('source-replaced')
      return
    }
    if (!Object.is(previous.running, next.running)
      || !sameInspectorValues(previous.values, next.values)) {
      this.onInvalidated('changed')
    }
  }

  private unavailable(message = 'Session statistics are unavailable'): SessionInspectorReadResult {
    return { kind: 'unavailable', message }
  }

  private failureOf(error: unknown): SessionInspectorReadResult {
    const failure = classifyReadFailure(error)
    if (failure === 'denied') return { kind: 'denied', message: 'Session statistics are not permitted' }
    if (failure === 'unavailable') return this.unavailable()
    return { kind: 'error', message: safeErrorMessage(error) }
  }

  private detachedOf(value: unknown): SessionInspectorReadResult {
    if (value === null) return this.unavailable()
    if (!isRecord(value)) return this.unavailable()
    if (value.kind === 'migration-required') {
      return { kind: 'migration-required', message: 'Session migration is required' }
    }
    if (value.kind !== 'sequenced') return this.unavailable()
    const asOfSeq = value.asOfSeq
    if (typeof asOfSeq !== 'number' || !Number.isSafeInteger(asOfSeq) || asOfSeq < -1) return this.unavailable()
    const values = value.values
    if (!isRecord(values)) return this.unavailable()
    return { kind: 'ready', data: detachSessionInspector(this.sessionId, asOfSeq, values) }
  }

  private assertCurrent(
    generation: RemoteConnectionGeneration,
    binding: unknown,
  ): void {
    const current = this.source.connection.generation.getSnapshot()
    if (current === undefined || !Object.is(current, generation)) {
      throw new SupersededReadError('the Connection generation was replaced during the Session projections read')
    }
    const listed = this.sessions.list.getSnapshot()
    if (listed.phase !== 'ready' || !listed.ids.includes(this.sessionId)) {
      throw new SupersededReadError('the Session left the authorized roster during the Session projections read')
    }
    if (!Object.is(this.sessions.binding(this.sessionId), binding)) {
      throw new SupersededReadError('the Session binding was replaced during the Session projections read')
    }
  }

  async read(signal: AbortSignal): Promise<SessionInspectorReadResult> {
    signal.throwIfAborted()
    if (this.disposed) throw new SupersededReadError('the Session Inspector source was disposed')
    const generation = this.source.connection.generation.getSnapshot()
    // Without a current Connection generation no exact Remote read may leave.
    if (generation === undefined) return this.unavailable()
    const listed = this.sessions.list.getSnapshot()
    if (listed.phase !== 'ready' || !listed.ids.includes(this.sessionId)) return this.unavailable()
    const row = listed.byId[this.sessionId]
    if ((row?.origin === 'subagent' || row?.origin === 'side')) return this.unavailable()
    // Borrow the current binding identity: a binding-less cold target is legal.
    const binding = this.sessions.binding(this.sessionId)
    let result: Awaited<ReturnType<RemoteSessionFactsRemotes['session']['projections']>>
    try {
      // ONE official passive read; the receiver stays the generated namespace.
      result = await this.source.remote.session.projections({ sessionId: this.sessionId }, signal)
    } catch (error) {
      if (signal.aborted || isRemoteCancellation(error)) {
        throw new SupersededReadError('the Session projections read was cancelled')
      }
      return this.failureOf(error)
    }
    signal.throwIfAborted()
    if (this.disposed) throw new SupersededReadError('the Session Inspector source was disposed')
    this.assertCurrent(generation, binding)
    if (!result.ok) return this.failureOf(result.error)
    return this.detachedOf(result.value)
  }

  dispose(): void {
    if (this.disposed) return
    // Commit disposed BEFORE releasing subscriptions: a synchronous listener
    // fired by the release can never publish into this source.
    this.disposed = true
    for (const off of this.offs.splice(0)) off()
  }
}

/** The Remote read-authority adapter over the ONE shared Client runtime. */
export class RemoteSessionWorkspaceFacts implements SessionWorkspaceFactsPort {
  private readonly source: RemoteSessionWorkspaceFactsSource
  private readonly sessions: RemoteSessionsReadSource
  private readonly remote: RemoteSessionFactsRemotes & { readonly workspace: RemoteWorkspaceNamespaceLike }
  private readonly generation: RemoteConnectionGenerationSource

  constructor(source: RemoteSessionWorkspaceFactsSource) {
    this.source = source
    this.sessions = source.sessions
    this.remote = source.remote
    this.generation = source.connection.generation
  }

  /** Whether the live Connection is still the one captured at domain mount. */
  private isInitialGeneration(): boolean {
    const current = this.generation.getSnapshot()
    return this.source.initialGeneration !== undefined && current !== undefined
      && Object.is(this.source.initialGeneration, current)
  }

  private fence(
    captured: NonNullable<ReturnType<RemoteConnectionGenerationSource['getSnapshot']>>,
    signal: AbortSignal | undefined,
  ): void {
    signal?.throwIfAborted()
    const current = this.generation.getSnapshot()
    if (current === undefined || !Object.is(current, captured)) {
      throw new SupersededReadError('the Connection generation was replaced during the Session facts read')
    }
  }

  /** The EXACT precise sample for an explicit roster (the qualification probe
   *  and focused reads). It keeps the per-row Unknown/Denied retention and the
   *  whole-sample generation fence; the Browser drives `observeActivity`
   *  instead. */
  async readActivity(
    rows: readonly SessionSummary[],
    signal?: AbortSignal,
  ): Promise<readonly SessionActivityFact[]> {
    signal?.throwIfAborted()
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      throw new SupersededReadError('the Session facts read requires a current Connection generation')
    }
    // The caller's roster is the ONLY corpus: a subagent child and any extra id
    // never enter the roster, and no row is added or dropped here.
    const listed = this.sessions.list.getSnapshot()
    const byId = listed.phase === 'ready' ? listed.byId : undefined
    const authorized = rows.filter(row => (row.origin !== 'subagent' && row.origin !== 'side'))

    const facts = await mapWithConcurrency(
      authorized,
      SESSION_FACTS_READ_CONCURRENCY,
      async (row): Promise<SessionActivityFact> => {
        this.fence(captured, signal)
        const [pending, projection] = await Promise.all([
          this.readState(row.id, signal),
          this.readProjections(row.id, signal),
        ])
        this.fence(captured, signal)
        // The official list row OWNS the normal running fact: the Client
        // Session Manager applies the Host status mutations to it. The passive
        // state answers ONLY when the list cannot (a pending/absent list); it
        // is never compared with an arbitrarily older list cut.
        const derivation = deriveAttention(pending, projection)
        // The official list row owns the NORMAL running fact, but only the
        // initial generation's list is a baseline. In a replacement generation
        // the current exact state is the recovery evidence and a possibly stale
        // ready row can never masquerade as it.
        const listRow = byId?.[row.id]
        // Only the INITIAL generation may answer from the ready row. A
        // replacement generation's failed/unavailable precise state is a
        // truthful unknown — the replayed row can never resurrect a stale bit.
        const running = this.isInitialGeneration()
          ? (listRow !== undefined ? listRow.running : (pending.kind === 'known' ? pending.running : undefined))
          : (pending.kind === 'known' ? pending.running : undefined)
        return {
          sessionId: row.id,
          running,
          pendingKinds: pending.kind === 'known' ? pending.pendingKinds : undefined,
          continuedQuestionCallIds: derivation.continuedQuestionCallIds,
          attention: derivation.attention,
          attentionSourceState: derivation.attentionSourceState,
        }
      },
    )
    this.fence(captured, signal)
    return facts
  }

  observeActivity(signal: AbortSignal): ActivityObservation {
    return new RemoteActivityObservation(this.source, signal)
  }

  /** One passive `session.state` read: no retain, no open, no Agent creation. */
  private async readState(sessionId: string, signal: AbortSignal | undefined): Promise<PendingRead> {
    let result: Awaited<ReturnType<RemoteSessionFactsRemotes['session']['state']>>
    try {
      result = await this.remote.session.state({ sessionId }, signal)
    } catch (error) {
      // A caller/transport cancellation is a failed sample, never a zero fact;
      // the outer fence/abort already decided whether this generation is over.
      if (isRemoteCancellation(error)) return { kind: 'unknown' }
      return { kind: classifyReadFailure(error) }
    }
    if (!result.ok) return { kind: classifyReadFailure(result.error) }
    return readPending(result.value)
  }

  /** One cold-safe `session.projections` read: no retain, no open, no Agent. */
  private async readProjections(sessionId: string, signal: AbortSignal | undefined): Promise<QuestionProjectionRead> {
    let result: Awaited<ReturnType<RemoteSessionFactsRemotes['session']['projections']>>
    try {
      result = await this.remote.session.projections({ sessionId }, signal)
    } catch (error) {
      if (isRemoteCancellation(error)) return { kind: 'unknown' }
      return { kind: classifyReadFailure(error) }
    }
    if (!result.ok) return { kind: classifyReadFailure(result.error) }
    return readQuestionProjection(result.value)
  }

  followWorkspaces(signal?: AbortSignal, mode: WorkspaceFollowMode = 'single-generation'): WorkspaceFactsHandle {
    return new RemoteWorkspaceFactsHandle(this.source, signal, mode)
  }

  observeConnectionGeneration(listener: () => void): () => void {
    return this.generation.subscribe(listener)
  }

  connectionGeneration(): RemoteConnectionGeneration | undefined {
    return this.generation.getSnapshot()
  }

  openInspector(sessionId: string, onInvalidated: (reason: InspectorInvalidation) => void): SessionInspectorSource {
    return new RemoteInspectorSource(this.source, sessionId, onInvalidated)
  }
}
