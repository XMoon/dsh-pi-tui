/**
 * Read-only Remote implementation of the semantic SessionReader port.
 *
 * The input faces deliberately mirror the official DSH Client contracts without
 * importing the Host packages into the runtime bundle. Production remains on
 * Direct; this adapter is consumed by the diagnostic/integration shadow only.
 * The official Client owns transport recovery, list projection, search policy,
 * and Session activation. This module only maps those detached read facts.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/session-reader-remote
 */

import { cancellationError } from '../process/tasks.ts'
import type {
  SessionSearchArchived,
  SessionSearchFrame,
  SessionSearchStreamRequest,
} from '@deepseek-ai/dsh-api-session-controller/client'
import {
  contextPressureOccupancy,
  type SessionContentSearchField,
  type SessionContentSearchFrame,
  type SessionContentSearchHighlightSpan,
  type SessionContentSearchItem,
  type SessionContentSearchPage,
  type SessionContentSearchProgressState,
  type SessionContentSearchRequestOptions,
  type SessionProjectionSummary,
  type SessionReader,
  type SessionReaderListSnapshot,
  type SessionReaderObservableList,
  type SessionSummary,
} from '../session-reader-port.ts'
import { detachedTurnOutline, type TurnOutlineEntryDto } from '../presentation-read-port.ts'
import { detachedSessionStatus } from '../session-status-projection.ts'
import type { SessionStatusProjection } from '../session-reader-port.ts'

/** The public generation identity exposed by the official Connection client. */
export interface RemoteConnectionGeneration {
  readonly id: string | number
}

/** The official Connection generation read/subscription face. */
export interface RemoteConnectionGenerationSource {
  getSnapshot(): RemoteConnectionGeneration | undefined
  subscribe(listener: () => void): () => void
}

/** The detached projection values retained on an official Client list row.
 *  `userQuestions`/`inbox` are the official summary-facing pending hints: they
 *  are a SCHEDULING clue only (merged cached/sequenced values carry no per-key
 *  provenance here) and are never read as an exact answerable fact. */
export interface RemoteProjectionValues {
  readonly title?: unknown
  readonly agentPreset?: unknown
  readonly userQuestions?: unknown
  readonly inbox?: unknown
  /** Official durable parent→child catalog; activity is NEVER read from it. */
  readonly subagentCatalog?: unknown
  /** Official parent→side conversation list (sidechat plugin projection). */
  readonly sideConversations?: unknown
}

/** One listed Session's retained projection snapshot: the full shared store
 *  view plus its explicit-load lifecycle. Used for the SAME scheduling hints as
 *  the summary values, never as an exact read. */
export interface RemoteSessionProjectionSnapshot {
  readonly values: RemoteProjectionValues
  readonly state: 'idle' | 'loading' | 'ready' | 'migration-required' | 'error'
}

/** The official Client Session list row subset consumed by this adapter. */
export interface RemoteSessionListRow {
  readonly id: string
  /** The official durable Host title, when the Client row carries one. */
  readonly title?: string
  /** The Client-composed display label (durable title, else cwd basename,
   *  else the Session id). It is a DISPLAY fallback, never the durable title:
   *  mapping it as a title would fabricate a Host title for an unnamed Session
   *  and would make the roster semantics depend on a cwd basename. */
  readonly displayTitle?: string
  readonly cwd?: string
  readonly parentId?: string
  readonly origin?: 'subagent' | 'side' | 'rewind'
  readonly running: boolean
  readonly updatedAt: number
  readonly projectionValues?: RemoteProjectionValues
  /** Official Client on-disk format state (rc.2 `SessionListEntry.formatStatus`).
   * Passed through verbatim; this adapter never infers it. */
  readonly formatStatus?: 'current' | 'migration-required'
  /** Official Client host-authoritative blank bit (v2 §0.6). */
  readonly blank?: boolean
}

/** The official Client Session list snapshot subset consumed by this adapter. */
export interface RemoteSessionListState {
  readonly ids: readonly string[]
  readonly byId: Readonly<Record<string, RemoteSessionListRow>>
  readonly phase: 'pending' | 'ready'
  /** The shared projection store's per-Session values (including Sessions this
   *  Client has not retained) and their explicit-load state. */
  readonly projectionsBySession: Readonly<Record<string, RemoteSessionProjectionSnapshot>>
}

/** Observable list snapshot face from the official Session Controller client. */
export interface RemoteSessionListSnapshot {
  getSnapshot(): RemoteSessionListState
  subscribe(listener: () => void): () => void
}

/** The official Client Session projection face subset used for a fallback read. */
export interface RemoteSessionProjectionFace {
  getSnapshot(): unknown
  subscribe(listener: () => void): () => void
}

/** The official Client Session binding projection subset used by this adapter. */
export interface RemoteSessionBinding {
  readonly session: {
    readonly projections: {
      faceOf(key: string): RemoteSessionProjectionFace
    }
  }
}

/** Structural form of the official RemoteResult. */
export type RemoteReadResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown }

/** The official Client Session service read face. */
export interface RemoteSessionsReadSource {
  readonly list: RemoteSessionListSnapshot
  refresh(): Promise<void>
  searchStream(
    request: SessionSearchStreamRequest,
    signal: AbortSignal,
  ): AsyncIterable<SessionSearchFrame>
  binding(id: string): RemoteSessionBinding | undefined
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function isRemoteAbort(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true
  const code = errorCodeOf(error)
  return code === 'ABORT_ERR' || code === 'gateway/cancelled' || code === 'SESSION_QUERY_ABORTED'
}

/** The authoritative facts one complete official search stream collected. */
export interface CollectedSessionSearchPage {
  readonly items: readonly { readonly sessionId: string; readonly snippet: string }[]
  readonly available: boolean
  readonly complete: boolean
  readonly hasMore: boolean
  readonly progressState?: SessionContentSearchProgressState
}

/**
 * Collect ONE complete official `searchStream` response: ranked `matches`
 * batches in arrival order, terminated by exactly one `done`. A stream that
 * ends without `done` is a protocol failure, never a synthetic empty success.
 */
export async function collectSessionSearchStream(
  frames: AsyncIterable<SessionSearchFrame>,
): Promise<CollectedSessionSearchPage> {
  const items: { readonly sessionId: string; readonly snippet: string }[] = []
  for await (const frame of frames) {
    if (frame.type === 'matches') {
      for (const item of frame.items) items.push({ sessionId: item.sessionId, snippet: item.snippet })
      continue
    }
    if (frame.type === 'done') {
      const progressState = normalizeProgressState(frame.progress)
      return {
        items,
        available: frame.available,
        complete: frame.complete,
        hasMore: frame.hasMore,
        ...(progressState === undefined ? {} : { progressState }),
      }
    }
    throw new Error('session search stream forwarded an unknown frame')
  }
  throw new Error('session search stream ended without done')
}

function buildSearchStreamRequest(
  query: string,
  archived: SessionSearchArchived,
  options: SessionContentSearchRequestOptions | undefined,
): SessionSearchStreamRequest {
  const seen = options?.seen
  return {
    query,
    archived,
    ...(options?.expanded === true ? { expanded: true } : {}),
    ...(seen !== undefined && seen.length > 0
      ? { seen: seen as unknown as NonNullable<SessionSearchStreamRequest['seen']> }
      : {}),
    ...(options?.continuation === true ? { continuation: true } : {}),
  }
}

function normalizeProgressState(progress: unknown): SessionContentSearchProgressState | undefined {
  if (typeof progress !== 'object' || progress === null) return undefined
  const state = (progress as { readonly state?: unknown }).state
  return state === 'indexing' || state === 'settled' || state === 'failed' ? state : undefined
}

function projectionValue(
  values: RemoteProjectionValues | undefined,
  key: 'title' | 'agentPreset',
): unknown {
  return key === 'title' ? values?.title : values?.agentPreset
}

function stringProjection(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * Maps the official DSH Client Session list/projection/search faces to the
 * existing TUI semantic read contract. A generation is required so a lost
 * Connection never becomes an authoritative empty list.
 */
/** The projection keys whose values this adapter presents as a session's
 *  CURRENT facts (the official feature contract exposes per-key faces only, so
 *  a live subscription must name the keys it follows). ONE list: the ingress's
 *  change channel and these reads stay in step. */
const STATUS_PROJECTION_KEYS = [
  'modelSelection',
  'contextPressure',
  'contextBreakdown',
  'tokenUsage',
  'todos',
  'agentPreset',
  'title',
  'goal',
  // The official effective-directory projection (string | null). This is the
  // CURRENT working directory, distinct from the immutable Session-header cwd
  // the list row reports; the status read must follow it so a committed
  // `working-directory/change` reaches the footer/welcome/OSC 0 facts.
  'workingDirectory',
  // M3-4 PR4 §6.1: the committed permission value rides the SAME live
  // channel — a successful permission write is committed by the pushed
  // projection (the footer's preset row repaints from it, never an
  // optimistic local install).
  'permissions',
  // TPS plan PR-2: the bundle's OWN Host performance projection (R5/All/TTFB)
  // rides the SAME live channel and the SAME exact retained binding read, so
  // a pushed frame refreshes the performance facts with every other status
  // key — never a bounded-page re-fold and never `loadOlder()`.
  'piTuiPerformance',
] as const

/** The projection keys the Remote STATUS/WELCOME current facts are read from:
 *  EXACTLY what `sessionStatus()` reads (`STATUS_PROJECTION_KEYS`, the tuple
 *  that drives those reads) plus `plan` (read by the plan source). The
 *  ingress's live refresh follows THIS list, so a key that is read is always
 *  subscribed and a key that is subscribed is always read — no static-read /
 *  stale-UI drift. A projection whose change the status does NOT consume
 *  (e.g. `turnOutline`, `sessionStats`) is deliberately absent: its own
 *  consumer establishes the subscription it needs. */
export const CURRENT_STATUS_PROJECTION_KEYS: readonly string[] = [...STATUS_PROJECTION_KEYS, 'plan']

export class RemoteSessionReader implements SessionReader {
  private readonly sessions: RemoteSessionsReadSource
  private readonly generation: RemoteConnectionGenerationSource
  private readonly listeners = new Set<() => void>()
  private unsubscribeList: (() => void) | undefined
  private unsubscribeGeneration: (() => void) | undefined
  /** The observable list face's own publication counter (see
   *  {@link SessionReaderListSnapshot}). It advances once per official list
   *  notification while the face has a subscriber. */
  private publication = 0

  constructor(sessions: RemoteSessionsReadSource, generation: RemoteConnectionGenerationSource) {
    this.sessions = sessions
    this.generation = generation
  }

  /** The ONE official row mapping shared by the explicit `list()` pull and the
   *  observable snapshot: `ids` is the ordered membership/identity authority and
   *  `byId[id]` only detaches that id's metadata. */
  private rowsOf(snapshot: RemoteSessionListState): SessionSummary[] {
    return snapshot.ids.map(id => {
      const row = snapshot.byId[id]
      return {
        // `ids` is the official ordered membership/identity authority; the
        // keyed row only supplies detached metadata for this id. The durable
        // `title` (when the Host projected one) is the only title authority;
        // the composed `displayTitle` fallback is deliberately not mapped.
        id,
        updatedAt: row.updatedAt,
        ...(row.title === undefined ? {} : { title: row.title }),
        // The official list row carries the shared projection values, so a
        // preset-only change (another Client selects a preset on a blank
        // Session) reaches the accepted roster without any extra read.
        ...(typeof row.projectionValues?.agentPreset === 'string' && row.projectionValues.agentPreset !== ''
          ? { preset: row.projectionValues.agentPreset }
          : {}),
        ...(Object.prototype.hasOwnProperty.call(row.projectionValues ?? {}, 'agentPreset')
          ? { presetKnown: true }
          : {}),
        cwd: row.cwd,
        ...(row.parentId === undefined ? {} : { parentSession: row.parentId }),
        ...(row.origin === undefined ? {} : { origin: row.origin }),
        // Preserve the official tri-state fact from this SAME accepted row.
        // An omitted bit stays unknown; a proven false must not be dropped.
        ...(row.blank === undefined ? {} : { blank: row.blank }),
        // The official Client row's `formatStatus` is passed through VERBATIM:
        // no header parsing, no `cwd`-missing inference, no client-side decoder.
        ...(row.formatStatus === undefined ? {} : { formatStatus: row.formatStatus }),
        // The Client row's `running` bit is not the Direct reader's attached
        // Session-store bit. Keep Remote rows conservatively detached and let
        // shadow parity mark the field non-comparable.
        live: false,
      }
    })
  }

  /** The synchronous observable snapshot: the SAME row mapping `list()` uses,
   *  with the official list arrival phase as availability. A missing
   *  Connection generation is `unavailable`, never an empty roster. */
  private snapshot(): SessionReaderListSnapshot {
    if (this.generation.getSnapshot() === undefined) {
      return { generation: this.publication, availability: 'unavailable', rows: [] }
    }
    const listed = this.sessions.list.getSnapshot()
    if (listed.phase !== 'ready') {
      return { generation: this.publication, availability: 'loading', rows: [] }
    }
    return { generation: this.publication, availability: 'ready', rows: this.rowsOf(listed) }
  }

  /** The push-driven roster face over the official observable list. The
   *  underlying subscription exists only while this face has a subscriber, and
   *  it NEVER triggers an official list refresh: the Client Session Controller
   *  owns list arrival. */
  readonly observableList: SessionReaderObservableList = {
    getSnapshot: () => this.snapshot(),
    subscribe: (listener: () => void): (() => void) => {
      this.listeners.add(listener)
      if (this.unsubscribeList === undefined) {
        const notify = (): void => {
          this.publication += 1
          // Snapshot the listener set: a listener may unsubscribe synchronously.
          for (const registered of [...this.listeners]) registered()
        }
        // The official roster view is not the only source of its availability:
        // a Connection change (loss/replacement) must notify even when the list
        // store publishes nothing.
        this.unsubscribeList = this.sessions.list.subscribe(notify)
        this.unsubscribeGeneration = this.generation.subscribe(notify)
      }
      let active = true
      return (): void => {
        if (!active) return
        active = false
        this.listeners.delete(listener)
        if (this.listeners.size === 0) {
          this.unsubscribeList?.()
          this.unsubscribeList = undefined
          this.unsubscribeGeneration?.()
          this.unsubscribeGeneration = undefined
        }
      }
    },
  }

  async list(currentSessionId: string | undefined, signal?: AbortSignal): Promise<SessionSummary[] | undefined> {
    void currentSessionId
    signal?.throwIfAborted()
    const capturedGeneration = this.generation.getSnapshot()
    if (capturedGeneration === undefined) return undefined

    // The official Client owns refresh single-flight and its failure state. A
    // resolved refresh does not itself promise a new baseline; the snapshot's
    // phase is the only list-arrival fact this adapter consumes.
    await this.sessions.refresh()
    signal?.throwIfAborted()
    if (!Object.is(capturedGeneration, this.generation.getSnapshot())) return undefined

    const snapshot = this.snapshot()
    return snapshot.availability === 'ready' ? [...snapshot.rows] : undefined
  }

  /** Official Client Session-summary blank bit — the Remote mapping of the
   *  semantic read (v2 §0.6). */
  blank(sessionId: string): boolean | undefined {
    if (this.generation.getSnapshot() === undefined) return undefined
    const snapshot = this.sessions.list.getSnapshot()
    if (snapshot.phase !== 'ready') return undefined
    return snapshot.byId[sessionId]?.blank
  }

  async projectionBatch(rows: readonly SessionSummary[], signal?: AbortSignal): Promise<Map<string, SessionProjectionSummary>> {
    signal?.throwIfAborted()
    const capturedGeneration = this.generation.getSnapshot()
    if (capturedGeneration === undefined) return new Map()

    const snapshot = this.sessions.list.getSnapshot()
    const result = new Map<string, SessionProjectionSummary>()
    for (const row of rows) {
      signal?.throwIfAborted()
      const listed = snapshot.byId[row.id]
      if (listed === undefined) continue

      let title = stringProjection(projectionValue(listed.projectionValues, 'title'))
      let preset = stringProjection(projectionValue(listed.projectionValues, 'agentPreset'))
      if (title === undefined || preset === undefined) {
        const binding = this.sessions.binding(row.id)
        if (binding !== undefined) {
          if (title === undefined) {
            title = stringProjection(binding.session.projections.faceOf('title').getSnapshot())
          }
          if (preset === undefined) {
            preset = stringProjection(binding.session.projections.faceOf('agentPreset').getSnapshot())
          }
        }
      }
      if (title !== undefined || preset !== undefined) {
        result.set(row.id, {
          ...(title === undefined ? {} : { title }),
          ...(preset === undefined ? {} : { preset }),
        })
      }
    }
    signal?.throwIfAborted()
    if (!Object.is(capturedGeneration, this.generation.getSnapshot())) return new Map()
    return result
  }

  async *searchStream(
    query: string,
    signal: AbortSignal | undefined,
    archived: SessionSearchArchived,
    options?: SessionContentSearchRequestOptions,
  ): AsyncIterable<SessionContentSearchFrame> {
    signal?.throwIfAborted()
    const capturedGeneration = this.generation.getSnapshot()
    if (capturedGeneration === undefined) {
      yield { type: 'done', available: false, hasMore: false, complete: true }
      return
    }
    const generationAbort = new AbortController()
    const unsubscribeGeneration = this.generation.subscribe(() => {
      if (!Object.is(capturedGeneration, this.generation.getSnapshot())) generationAbort.abort()
    })
    const requestSignal = signal === undefined
      ? generationAbort.signal
      : AbortSignal.any([signal, generationAbort.signal])
    const request = buildSearchStreamRequest(query, archived, options)
    try {
      for await (const frame of this.sessions.searchStream(request, requestSignal)) {
        signal?.throwIfAborted()
        if (!Object.is(capturedGeneration, this.generation.getSnapshot())) {
          yield { type: 'done', available: false, hasMore: false, complete: true }
          return
        }
        if (frame.type === 'matches') {
          const items: SessionContentSearchItem[] = []
          for (const item of frame.items) {
            const highlights: SessionContentSearchHighlightSpan[] = []
            for (const span of item.highlights ?? []) {
              if (span.start >= 0 && span.start < span.end && span.end <= item.snippet.length) {
                highlights.push({ start: span.start, end: span.end })
              }
            }
            items.push({
              sessionId: item.sessionId,
              snippet: item.snippet,
              ...(item.field === undefined ? {} : { field: item.field as SessionContentSearchField }),
              ...(item.highlights === undefined ? {} : { highlights }),
            })
          }
          yield { type: 'matches', items }
          continue
        }
        if (frame.type === 'done') {
          const progressState = normalizeProgressState(frame.progress)
          yield {
            type: 'done',
            available: frame.available,
            hasMore: frame.hasMore,
            complete: frame.complete,
            ...(progressState === undefined ? {} : { progressState }),
          }
          return
        }
        throw new Error('session search stream forwarded an unknown frame')
      }
      signal?.throwIfAborted()
      if (!Object.is(capturedGeneration, this.generation.getSnapshot())) {
        yield { type: 'done', available: false, hasMore: false, complete: true }
        return
      }
      throw new Error('session search stream ended without done')
    } catch (error) {
      signal?.throwIfAborted()
      if (!Object.is(capturedGeneration, this.generation.getSnapshot())) {
        yield { type: 'done', available: false, hasMore: false, complete: true }
        return
      }
      if (isRemoteAbort(error)) throw cancellationError('remote session search was aborted')
      throw error
    } finally {
      unsubscribeGeneration()
    }
  }

  async search(
    query: string,
    signal: AbortSignal | undefined,
    archived: SessionSearchArchived,
    options?: SessionContentSearchRequestOptions,
  ): Promise<SessionContentSearchPage | undefined> {
    const items: { readonly sessionId: string; readonly snippet: string }[] = []
    for await (const frame of this.searchStream(query, signal, archived, options)) {
      if (frame.type === 'matches') {
        for (const item of frame.items) items.push({ sessionId: item.sessionId, snippet: item.snippet })
        continue
      }
      if (!frame.available) return undefined
      return {
        items,
        complete: frame.complete,
        hasMore: frame.hasMore,
        ...(frame.progressState === undefined ? {} : { progressState: frame.progressState }),
      }
    }
    throw new Error('session search stream ended without done')
  }

  measureContext(sessionId: string): number | undefined {
    // The official `contextPressure` Session projection off the EXACT
    // retained binding (M3-3A): no retain/open is performed for a
    // measurement, and an unretained session simply has no value. The
    // mapping is the one shared semantic (`projectedTokens ??
    // pressureTokens`) — no Remote token-meter call exists or is invented.
    if (this.generation.getSnapshot() === undefined) return undefined
    const binding = this.sessions.binding(sessionId)
    if (binding === undefined) return undefined
    return contextPressureOccupancy(
      binding.session.projections.faceOf('contextPressure').getSnapshot(),
    )
  }

  turnOutline(sessionId: string): readonly TurnOutlineEntryDto[] | undefined {
    // The official `turnOutline` projection off the EXACT retained binding
    // (M3-4 /rewind foundation): a projection read only — no history fetch,
    // no client-side fold, no retain for an outline.
    if (this.generation.getSnapshot() === undefined) return undefined
    const binding = this.sessions.binding(sessionId)
    if (binding === undefined) return undefined
    return detachedTurnOutline(
      binding.session.projections.faceOf('turnOutline').getSnapshot(),
    )
  }

  sessionStatus(sessionId: string): SessionStatusProjection | undefined {
    // The official projection values off the EXACT retained binding of THIS
    // session (main or viewed child alike): no retain, no parent fallback,
    // no zero-filled guesses — an unretained session simply has no facts.
    if (this.generation.getSnapshot() === undefined) return undefined
    const binding = this.sessions.binding(sessionId)
    if (binding === undefined) return undefined
    const projections = binding.session.projections
    // The reads are driven by the SAME tuple the live refresh subscribes to:
    // adding a key here (and to the DTO) cannot leave the live channel behind.
    const values: Record<string, unknown> = {}
    for (const key of STATUS_PROJECTION_KEYS) values[key] = projections.faceOf(key).getSnapshot()
    // The effective directory is the official `workingDirectory` projection of
    // THIS retained binding. A legal `null`/absent value means "no recorded
    // value" and keeps the same Session's immutable creation cwd (the list
    // row), never another Session's directory and never the Client cwd.
    const workingDirectory = values.workingDirectory
    const effectiveCwd = typeof workingDirectory === 'string' && workingDirectory !== ''
      ? workingDirectory
      : this.cwdOf(sessionId)
    return detachedSessionStatus(sessionId, values, effectiveCwd)
  }

  /** The official Client list-row cwd fact for one session — the Session's
   *  immutable CREATION directory, used only as the fallback when the
   *  `workingDirectory` projection records no value. Undefined when the row
   *  carries none — never a main-session or client-side guess. */
  private cwdOf(sessionId: string): string | undefined {
    const snapshot = this.sessions.list.getSnapshot()
    if (snapshot.phase !== 'ready') return undefined
    const cwd = snapshot.byId[sessionId]?.cwd
    return typeof cwd === 'string' ? cwd : undefined
  }
}
